// POST /api/events/[slug]/tickets/lookup
//
// PUBLIC endpoint behind "Download your ticket". An attendee proves who they are with TWO
// identifiers — a ticket code or registration id, AND the mobile number they registered
// with — and receives a short-lived link to their own ticket PDF.
//
// ═══ WHAT COUNTS AS PROOF ════════════════════════════════════════════════════
// EITHER identifier is accepted, and they are not equally strong:
//
//   • Ticket ID / registration id — unguessable. A ticket code is 8 characters of
//     crypto-random from a 29-symbol alphabet (~5x10^11 combinations, lib/registrations/
//     ticketCode.ts) and a registration id is a uuid. Possession IS the proof, which is the
//     same property the signed PDF link already relies on.
//
//   • Mobile number — NOT a secret. Anyone who knows an attendee's number can obtain that
//     attendee's ticket for this event. This is a deliberate product decision: attendees
//     lose the code far more often than they lose their phone number, and the certificate
//     centre already resolves identity the same way. Rate limiting bounds enumeration; it
//     does not make a known number private.
//
// When BOTH are supplied they must resolve to the SAME registration — the strictest mode,
// and the one the UI nudges toward when a number is shared.
//
// ═══ EVENT SCOPING ═══════════════════════════════════════════════════════════
// The slug comes from the URL and is an equality filter on every query. A ticket code from
// another event cannot be redeemed here even with the correct mobile, and there is no code
// path that reads a registration without the eventSlug filter.
//
// ═══ WHAT IS RETURNED ════════════════════════════════════════════════════════
// ALWAYS a LIST of tickets, even when there is one. A shared family number legitimately
// maps to several registrations, and a single-ticket response shape would force this
// route to pick one of them — so the shape itself removes the possibility. Each entry
// carries its own capability, so a family downloads three tickets rather than three
// copies of whichever happened to sort first.
//
// Each entry is a deliberately tiny projection: attendee name, ticket code, pass name,
// event name, and a freshly minted download capability. Email, phone, uid, organizerUid,
// amount, payment status, coupon and the raw document never leave the server — a correct
// guess must not become a way to read somebody's contact details.
//
// ═══ ENUMERATION ═════════════════════════════════════════════════════════════
// Every miss returns the SAME payload. "No such ticket code", "that code belongs to another
// event" and "right code, wrong mobile" are indistinguishable. The one place a specific
// answer IS given is after BOTH identifiers matched — at that point the caller has proved
// who they are, and telling them their registration is cancelled is help, not a leak.
//
// ═══ RATE LIMITS (Phase 7.5 · M-8) ═══════════════════════════════════════════
// The in-process limiter (per instance) is only the first, free filter. The real limits are SHARED across instances
// (lib/tickets/lookupRateLimit): per client, per (event, phone), per (event, ticket id) and — for phone-only lookups —
// per event. The last two layers ignore the IP entirely, so a forged `x-forwarded-for` or a rotating pool of addresses
// cannot sweep an attendee list. All are decided before any registration is read and answer one uniform 429 (503 if the
// shared limiter cannot be read — fail closed).

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { RATE_POLICY, checkPolicy }  from '@/lib/rateLimit/policies'
import { clientKeyOf, consumeClientLookupLimits, consumeTargetLookupLimits, resolveEventPhoneCap, type LookupLimitDecision } from '@/lib/tickets/lookupRateLimit'
import { phoneLookupVariants, samePhone } from '@/lib/tickets/phoneIdentity'
import { signTicketToken }           from '@/lib/tickets/generate'
import { ticketValidity }            from '@/lib/registrations/ticketValidity'
import { memberClaimFor }            from '@/lib/checkin/memberCheckin'
import { loadMemberTicket, signMemberTicketToken, memberTicketLinks } from '@/lib/tickets/memberTickets'
import type { RegistrationDocument } from '@/lib/registrations/types'

export const dynamic = 'force-dynamic'

/** The most registrations one phone lookup returns (a family / team number). */
const IN_CHUNK = 10

type Params = { params: Promise<{ slug: string }> }

export interface TicketLookupResult {
  attendeeName: string
  ticketCode:   string
  passName:     string
  eventName:    string
  eventSlug:    string
  /** Relative URL of the EXISTING ticket PDF route, carrying a signed capability. */
  downloadUrl:  string
}

export type TicketLookupResponse =
  /** One entry per CONFIRMED registration matched. Never empty on success. */
  | { success: true;  tickets: TicketLookupResult[] }
  /** Identity proved, but nothing matched is confirmed, so there is no ticket. */
  | { success: false; found: true;  reason: string }
  /** Uniform miss — deliberately says nothing about which identifier was wrong. */
  | { success: false; found: false; reason: string }

/**
 * The single sentence every miss returns.
 *
 * It must stay identical for "unknown code", "wrong event" and "wrong mobile", because the
 * moment those differ the endpoint becomes an oracle for which ticket codes exist.
 */
const NO_MATCH = 'We could not find a ticket matching those details for this event. Check your ticket ID, or the mobile number you registered with.'

/**
 * Phone identity (Phase 7.6 · M-8) — lib/tickets/phoneIdentity, shared with the rate-limit key.
 *
 * `attendee.phone` is stored AS TYPED (no migration). A supplied number is canonicalised (E.164; a bare 10-digit number
 * is Indian, as everywhere on the platform) and the query asks for the realistic stored spellings of THAT number only —
 * "+91 99168 03664", "99168 03664", "09916803664", "9916803664", "+919916803664", … — never a spelling of a number in
 * another country (the old "last 10 digits" variants could match a US number against an Indian registration).
 * The "ticket id + mobile must agree" check compares canonical numbers.
 */
const phoneVariants = phoneLookupVariants
const phoneMatches = (stored: string | undefined, supplied: string): boolean => samePhone(stored, supplied)

/**
 * Resolves the supplied identifier to ONE registration in this event.
 *
 * Accepts a ticket code ("RD-XXXXXXXX", upper-cased because attendees type it off a printed
 * ticket in any case) or a registration id (the Firestore document id). Both are checked
 * against the slug; the document-id path re-verifies `eventSlug` on the loaded document,
 * since a document id is not scoped by the query.
 */
async function findRegistration(
  slug: string, identifier: string,
): Promise<{ id: string; data: RegistrationDocument } | null> {
  const raw = identifier.trim()
  if (!raw) return null

  const byCode = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug)
    .where('ticketCode', '==', raw.toUpperCase())
    .limit(1)
    .get()
  if (!byCode.empty) {
    const d = byCode.docs[0]
    return { id: d.id, data: d.data() as RegistrationDocument }
  }

  const byId = await adminDb.collection('registrations').doc(raw).get()
  if (byId.exists) {
    const data = byId.data() as RegistrationDocument
    // The slug check is the whole point: a document id from another event must not resolve.
    if (data.eventSlug === slug) return { id: byId.id, data }
  }
  return null
}

/**
 * Every registration in this event whose stored phone is a plausible spelling of `raw`.
 *
 * Returns ALL matches rather than the first: a shared family number legitimately maps to
 * several registrations, and silently taking one would hand over the wrong ticket.
 */
async function findByPhone(
  slug: string, raw: string,
): Promise<Array<{ id: string; data: RegistrationDocument }>> {
  const variants = phoneVariants(raw)
  if (!variants.length) return []

  const snap = await adminDb.collection('registrations')
    .where('eventSlug', '==', slug)
    .where('attendee.phone', 'in', variants)
    .limit(IN_CHUNK)
    .get()

  return snap.docs.map(d => ({ id: d.id, data: d.data() as RegistrationDocument }))
}

/**
 * The ONLY shape that leaves this route.
 *
 * Extracted so a multi-result response cannot accidentally acquire a wider projection
 * than a single one — every ticket returned, however many, is built here.
 */
function toResult(id: string, d: RegistrationDocument, slug: string): TicketLookupResult {
  // Final-audit B2 — the booking token now opens a member-model booking's FULL team set (lead's QR, every member's
  // ticket, the receipt). A public lookup — by the lead's code, or by a phone number — must never hand it out: it
  // returns member 1's own ticket, under member 1's own capability, exactly as a member's code returns that member's.
  const lead = (d as { memberModel?: unknown }).memberModel === 'v2'
    ? memberTicketLinks(id, `${id}_m1`, signMemberTicketToken(`${id}_m1`)).pdfUrl
    : null
  return {
    attendeeName: d.attendee?.name ?? '',
    ticketCode:   d.ticketCode ?? '',
    passName:     d.passName ?? '',
    eventName:    d.eventName ?? '',
    eventSlug:    slug,
    // Reuses the EXISTING ticket PDF route and its HMAC capability — no second ticket
    // renderer, and no new authorization path to get wrong. Each ticket gets its OWN
    // capability, scoped to its own registration id.
    downloadUrl:  lead ?? `/api/tickets/${encodeURIComponent(id)}/pdf?token=${signTicketToken(id)}`,
  }
}

/** Statuses that legitimately hold an admission ticket. */
const TICKETED_STATUSES = new Set(['confirmed'])

/**
 * M0 — a confirmed registration holds a ticket only while ticketValidity (the entry gate's own
 * rule) does not void it: a FULLY REFUNDED registration keeps status 'confirmed' but the gate
 * refuses it, so it gets the existing no-ticket 409 and no download capability. Refund in
 * progress and partially refunded registrations keep their ticket, as the gate admits them.
 */
function holdsTicket(d: RegistrationDocument): boolean {
  return TICKETED_STATUSES.has(d.status) && !ticketValidity(d).voided
}

/**
 * The 409 reason for ONE identified registration that holds no ticket.
 *
 * A voided confirmed registration (the gate refuses it — today: fully refunded) gets a NEUTRAL
 * reason. Payment and refund state never leave this route (see the header): a mobile number
 * alone is enough to reach this answer, so naming the refund would disclose payment data to
 * anyone who knows somebody's phone number.
 */
const VOIDED_TICKET_REASON =
  "This registration's ticket is no longer valid, so there is no ticket to download. Please contact the organizer."

function noTicketReason(d: RegistrationDocument): string {
  if (TICKETED_STATUSES.has(d.status) && ticketValidity(d).voided) return VOIDED_TICKET_REASON
  return `This registration is ${d.status}, so there is no ticket to download. Please contact the organizer.`
}

/** The ONE answer for every rate-limit refusal (identical whatever was asked for). */
function tooMany(retryAfterSeconds: number): NextResponse<TicketLookupResponse> {
  return NextResponse.json(
    { success: false, found: false, reason: 'Too many attempts. Please wait a minute and try again.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
  )
}
/** M-8 — a shared-limiter refusal: 429, or 503 when the limiter itself could not be read (fail closed). */
function refused(d: Extract<LookupLimitDecision, { allowed: false }>): NextResponse<TicketLookupResponse> {
  if (d.failedClosed) {
    return NextResponse.json(
      { success: false, found: false, reason: 'Ticket lookup is temporarily unavailable. Please try again in a few minutes.' },
      { status: 503, headers: { 'Retry-After': '60' } },
    )
  }
  return tooMany(d.retryAfterSeconds)
}

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse<TicketLookupResponse>> {
  const { slug } = await params

  // Enumeration guard. Tight, because a hit mints a download capability.
  // Phase 7.6 — the client identity comes ONLY from platform-controlled headers (null ⇒ none is trustworthy here, and
  // both per-client layers are skipped; the IP-independent layers below always apply).
  const clientKey = clientKeyOf(req)
  if (clientKey) {
    // 1 · the free per-instance filter (absorbs a flood before any shared-limiter write)
    const rl = checkPolicy(clientKey, RATE_POLICY.ticketLookup)
    if (rl.limited) return tooMany(rl.retryAfter)
  }
  // 2 · M-8 — the SHARED per-client limits (every instance counts together)
  const client = await consumeClientLookupLimits(clientKey)
  if (!client.allowed) return refused(client)

  let body: unknown
  try { body = await req.json() }
  catch { return NextResponse.json({ success: false, found: false, reason: NO_MATCH }, { status: 400 }) }

  const { ticketId, mobile } = (body ?? {}) as Record<string, unknown>
  const idRaw     = typeof ticketId === 'string' ? ticketId.trim() : ''
  const mobileRaw = typeof mobile   === 'string' ? mobile.trim()   : ''

  // AT LEAST ONE identifier. A form error, not an identity answer — saying so reveals
  // nothing about which tickets exist.
  if (!idRaw && !mobileRaw) {
    return NextResponse.json(
      { success: false, found: false, reason: 'Enter your ticket ID or the mobile number you registered with.' },
      { status: 400 },
    )
  }
  if (!slug) {
    return NextResponse.json({ success: false, found: false, reason: NO_MATCH }, { status: 400 })
  }

  // 3 · M-8 — the IP-INDEPENDENT limits (per event + phone / ticket id, and the event-wide phone-only cap), counted
  //     before any registration is read, so a refusal says nothing about whether the number or code exists.
  // Phase 7.6 — the event-wide phone-only cap adapts to the event's size (security config; bounded, never unlimited).
  const eventCap = mobileRaw && !idRaw ? await resolveEventPhoneCap(slug) : undefined
  const target = await consumeTargetLookupLimits({ slug, ticketId: idRaw, mobile: mobileRaw }, undefined, eventCap)
  if (!target.allowed) return refused(target)

  let candidates: Array<{ id: string; data: RegistrationDocument }> = []

  // ── Team Registration 2.0 · Phase 7 — a team MEMBER's own ticket code ────────
  // Possession of the member's own code is the same proof any ticket code is. It returns THAT member's ticket only —
  // never the team, never the booking. A mobile number is NEVER enough on its own for a member (a contact number is
  // not unique to a person, and the leader typed it); supplied alongside the code it must match the member's own.
  // Flag off, or a code that is not a member's: this block does nothing and the lookup below runs as before.
  if (idRaw) {
    const claim = await memberClaimFor(idRaw.toUpperCase())
    const t = claim ? await loadMemberTicket(claim.registrationId, claim.memberId) : null
    // The LEADER's code is the booking's own code (member 1): it keeps resolving to the booking's ticket, as before.
    if (claim && t && !(t.ok && t.member.role === 'leader')) {
      const phoneOk = !mobileRaw || phoneMatches(t.ok ? t.member.phoneNormalized : undefined, mobileRaw)
      if (!t.ok || t.reg.eventSlug !== slug || !phoneOk) {
        return NextResponse.json({ success: false, found: false, reason: NO_MATCH }, { status: 404 })
      }
      if (t.reg.status !== 'confirmed' || !t.view.validity.valid) {
        return NextResponse.json({ success: false, found: true,
          reason: `This ticket is ${t.view.validity.label.toLowerCase()}, so there is no ticket to download. Please contact the organizer.` }, { status: 409 })
      }
      return NextResponse.json({ success: true, tickets: [{
        attendeeName: t.view.name, ticketCode: t.view.ticketCode, passName: t.view.passName, eventName: t.view.eventName, eventSlug: slug,
        downloadUrl: memberTicketLinks(claim.registrationId, claim.memberId, signMemberTicketToken(claim.memberId)).pdfUrl,
      }] })
    }
  }

  if (idRaw) {
    // The identifier is the strong factor, so it decides WHICH registration — at most one.
    // A mobile supplied alongside it must agree: it can narrow, never redirect.
    const match = await findRegistration(slug, idRaw)
    const agrees = !!match && (!mobileRaw || phoneMatches(match.data.attendee?.phone, mobileRaw))
    if (match && agrees) candidates = [match]
  } else {
    // One number may legitimately cover a family or a team. ALL of them are returned
    // below; nothing here picks a winner.
    candidates = await findByPhone(slug, mobileRaw)
  }

  // ONE response for every failure mode below this line.
  if (!candidates.length) {
    return NextResponse.json({ success: false, found: false, reason: NO_MATCH }, { status: 404 })
  }

  // Only a confirmed, non-voided registration holds an admission ticket. Filtering here rather
  // than at the query keeps the status message available for the case below.
  const ticketed = candidates.filter(c => holdsTicket(c.data))

  // Identity is proved from here on, so a specific answer is help rather than a leak.
  if (!ticketed.length) {
    return NextResponse.json(
      {
        success: false, found: true,
        reason: candidates.length === 1
          ? noTicketReason(candidates[0].data)
          : 'None of the registrations for this mobile number are confirmed, so there is no ticket to download. Please contact the organizer.',
      },
      { status: 409 },
    )
  }

  return NextResponse.json({
    success: true,
    tickets: ticketed.map(c => toResult(c.id, c.data, slug)),
  })
}
