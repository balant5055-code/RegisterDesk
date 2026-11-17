// Phase 7.5 (M-8) — abuse limits for the PUBLIC ticket lookup (POST /api/events/[slug]/tickets/lookup). Server-only.
//
// ═══ WHY ═════════════════════════════════════════════════════════════════════
// The route used only lib/rateLimit's IN-PROCESS Map (10/min per IP). On Vercel every serverless instance has its own
// Map, so the effective limit grew with the number of instances, and the per-IP key came from `x-forwarded-for`'s first
// value — which a client can forge on any host that does not rewrite it. A mobile number is not a secret (see the
// route header), so a sweep over a phone list could harvest names, ticket codes and PDF links.
//
// ═══ WHAT ════════════════════════════════════════════════════════════════════
// Layers, all on the EXISTING Firestore-backed shared limiter (lib/rateLimit/shared · consumeSharedLimit — one counter
// per key across every instance, transactional, keyed-hash ids so no IP / phone / code is stored, FAILS CLOSED). No new
// dependency, no paid service.
//
//   per client     10 / minute and 60 / hour        — the network the request came from
//   per target     5 / hour per (event, phone)      — IP-INDEPENDENT: rotating IPs cannot hammer one person's number
//                  10 / hour per (event, ticket id) — (codes are unguessable; this only bounds noise)
//   per event      PHONE-ONLY lookups / hour        — IP-INDEPENDENT: caps a distributed sweep of one event's attendee
//                                                     list. Ticket-id lookups are not counted here (an unguessable
//                                                     code cannot be swept), so legitimate code holders are never
//                                                     blocked by someone else's sweep.
//                  Phase 7.6 — ADAPTIVE + configurable (security config, Super Admin):
//                    cap = min(5,000, max(base, ⌈registrations × perRegistration⌉))   defaults: base 300, 0.1
//                  so a 20,000-attendee event allows 2,000/hour on ticket day while a small event keeps 300.
// The in-process limiter stays in front as a free first filter (it absorbs a flood before any Firestore write).
//
// Phase 7.6 — the per-phone key is the CANONICAL number (lib/tickets/phoneIdentity): every spelling of one number
// shares one counter, and numbers of different countries never do.
//
// ═══ CLIENT IDENTITY (Phase 7.6 — only PLATFORM-CONTROLLED headers are trusted) ══════════════════════════════
// Vercel documents (docs/headers/request-headers) that it OVERWRITES `x-forwarded-for` and does not forward external IPs
// ("to prevent IP spoofing"), and that `x-vercel-forwarded-for` is identical but is not overwritten by a proxy placed in
// front of Vercel. So:
//   • on Vercel (VERCEL === '1', set by the platform): x-vercel-forwarded-for, else x-forwarded-for — both written by
//     Vercel's edge, never by the client;
//   • elsewhere: ONLY the header an operator declares their own proxy overwrites (TRUSTED_CLIENT_IP_HEADER); without
//     that declaration NO header is trusted (outside Vercel every forwarding header — including x-vercel-forwarded-for
//     and x-real-ip — is client-writable) and the per-client layer is SKIPPED rather than keyed on forgeable data.
// The per-number and per-event layers never use the IP, so forged or rotating IPs cannot bypass them anywhere.
//
// Every refusal is decided BEFORE any registration is read, and every refusal answers the same, so a 429 says nothing
// about whether a number or code exists.

import { consumeSharedLimit, type SharedLimitOptions } from '@/lib/rateLimit/shared'
import { phoneRateLimitKey } from '@/lib/tickets/phoneIdentity'

export interface LookupLimit { scope: string; limit: number; windowSeconds: number }

export const TICKET_LOOKUP_LIMITS = {
  ipMinute:    { scope: 'ticket-lookup-ip-minute',        limit: 10,  windowSeconds: 60 },
  ipHour:      { scope: 'ticket-lookup-ip-hour',          limit: 60,  windowSeconds: 60 * 60 },
  phoneHour:   { scope: 'ticket-lookup-phone-hour',       limit: 5,   windowSeconds: 60 * 60 },
  ticketHour:  { scope: 'ticket-lookup-ticket-hour',      limit: 10,  windowSeconds: 60 * 60 },
  eventPhoneHour: { scope: 'ticket-lookup-event-phone-hour', limit: 300, windowSeconds: 60 * 60 },
} as const satisfies Record<string, LookupLimit>

/** The hard ceiling of the event-wide phone-only cap, whatever the configuration says. */
export const EVENT_PHONE_CAP_CEILING = 5_000

type Headers = { headers: { get(key: string): string | null } }
/** Reads VERCEL and TRUSTED_CLIENT_IP_HEADER (process.env in production; injectable for tests). */
type Env = Record<string, string | undefined>

/**
 * The client identity for the per-client layers, from PLATFORM-CONTROLLED headers only — or null when this deployment
 * has no trustworthy one (then the per-client layer is skipped; the IP-independent layers still apply).
 */
export function clientKeyOf(req: Headers, env: Env = process.env): string | null {
  const first = (name: string) => (req.headers.get(name) ?? '').split(',')[0].trim() || null
  if (env.VERCEL === '1') return first('x-vercel-forwarded-for') ?? first('x-forwarded-for')
  const declared = (env.TRUSTED_CLIENT_IP_HEADER ?? '').trim().toLowerCase()
  return /^[a-z0-9-]{1,64}$/.test(declared) ? first(declared) : null
}

/** The per-phone limit key: the CANONICAL number (never "last 10 digits" — that merged different countries). */
export function phoneLimitKey(raw: string): string {
  return phoneRateLimitKey(raw)
}

/**
 * PURE — the event-wide phone-only cap: min(ceiling, max(base, ⌈registrations × perRegistration⌉)). Unusable inputs fall
 * back to the code defaults (never to "unlimited").
 */
export function eventPhoneCap(base: unknown, perRegistration: unknown, registrations: unknown): number {
  const b = typeof base === 'number' && Number.isInteger(base) && base >= 10 ? Math.min(base, EVENT_PHONE_CAP_CEILING) : TICKET_LOOKUP_LIMITS.eventPhoneHour.limit
  const r = typeof perRegistration === 'number' && Number.isFinite(perRegistration) && perRegistration >= 0 && perRegistration <= 1 ? perRegistration : 0.1
  const n = typeof registrations === 'number' && Number.isFinite(registrations) && registrations > 0 ? registrations : 0
  return Math.min(EVENT_PHONE_CAP_CEILING, Math.max(b, Math.ceil(n * r)))
}

/**
 * The event's cap now: the security configuration + the event's registration count. A failed read uses the base
 * (or the code default) — a bounded cap, never an unbounded one.
 */
export async function resolveEventPhoneCap(slug: string): Promise<number> {
  const [{ getSecurityConfig }, { adminDb }] = await Promise.all([import('@/lib/config/resolveSecurityConfig'), import('@/lib/firebase/admin')])
  const sec = await getSecurityConfig().catch(() => null)
  const base = sec?.ticketLookupEventPhoneBasePerHour
  const ratio = sec?.ticketLookupEventPhonePerRegistration
  let registrations: unknown = 0
  try { registrations = (await adminDb.doc(`registrationCounters/${slug}`).get()).get('totalCount') } catch { registrations = 0 }
  return eventPhoneCap(base, ratio, registrations)
}

export type LookupLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number; failedClosed: boolean }

async function consume(limit: LookupLimit, key: string): Promise<LookupLimitDecision> {
  const r = await consumeSharedLimit({ ...limit, key } satisfies SharedLimitOptions)
  if (r.allowed) return { allowed: true }
  return { allowed: false, failedClosed: r.failedClosed === true, retryAfterSeconds: Math.max(1, Math.ceil((r.resetAt - Date.now()) / 1000)) }
}

/** The per-CLIENT layers (before the body is read). No trustworthy client identity ⇒ skipped (see clientKeyOf). */
export async function consumeClientLookupLimits(clientKey: string | null, limits = TICKET_LOOKUP_LIMITS): Promise<LookupLimitDecision> {
  if (!clientKey) return { allowed: true }
  for (const l of [limits.ipMinute, limits.ipHour]) {
    const d = await consume(l, clientKey)
    if (!d.allowed) return d
  }
  return { allowed: true }
}

/** The IP-INDEPENDENT layers (after the identifiers are known, before any registration is read). */
export async function consumeTargetLookupLimits(
  input: { slug: string; ticketId: string; mobile: string },
  limits = TICKET_LOOKUP_LIMITS,
  /** Phase 7.6 — the event's adaptive cap (resolveEventPhoneCap); omitted ⇒ `limits.eventPhoneHour.limit`. */
  eventCap?: number,
): Promise<LookupLimitDecision> {
  const checks: Array<[LookupLimit, string]> = []
  if (input.ticketId) checks.push([limits.ticketHour, `${input.slug}\u0000${input.ticketId.toUpperCase()}`])
  if (input.mobile)   checks.push([limits.phoneHour,  `${input.slug}\u0000${phoneLimitKey(input.mobile)}`])
  // only a PHONE-ONLY lookup can sweep an attendee list — that is what the event-wide cap counts
  if (input.mobile && !input.ticketId) {
    const cap = typeof eventCap === 'number' && Number.isInteger(eventCap) && eventCap > 0 ? Math.min(eventCap, EVENT_PHONE_CAP_CEILING) : limits.eventPhoneHour.limit
    checks.push([{ ...limits.eventPhoneHour, limit: cap }, input.slug])
  }
  for (const [l, key] of checks) {
    const d = await consume(l, key)
    if (!d.allowed) return d
  }
  return { allowed: true }
}
