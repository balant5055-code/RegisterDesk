// Delivering certificates: the states, who can be reached, what a confirmed run will send, and the recipient filters.
// PURE, client-safe. The server (deliveryPlan.ts, deliveryJob.ts) and the screens read the same rules from here.
//
// Generating a certificate never sends it. Email and WhatsApp are two independent channels of one certificate: each has
// its own state, attempts and history, and a message goes out only for a run the organizer confirmed.

import { certificateStands } from './types'
import type { Certificate, EmailHistoryEntry, WhatsAppHistoryEntry } from './types'

export const DELIVERY_CHANNELS = ['email', 'whatsapp'] as const
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number]
export const CHANNEL_LABEL: Record<DeliveryChannel, string> = { email: 'Email', whatsapp: 'WhatsApp' }

/**
 * `unknown` — the provider may have accepted the message but that was never confirmed. Sending again could deliver it
 * twice, so nothing does that until the organizer says so.
 */
export const DELIVERY_STATES = ['not_sent', 'queued', 'sending', 'sent', 'delivered', 'failed', 'unknown', 'skipped'] as const
export type DeliveryState = (typeof DELIVERY_STATES)[number]
export const DELIVERY_STATE_LABEL: Record<DeliveryState, string> = {
  not_sent: 'Not sent', queued: 'Queued', sending: 'Sending', sent: 'Sent', delivered: 'Delivered',
  failed: 'Failed', unknown: 'Unknown', skipped: 'Skipped',
}

// ─── One status for both channels ────────────────────────────────────────────
// Each channel keeps its own state (above): that is the record. This only says what the two add up to for one person,
// and the same rule is used by the recipient list, its filter and the event's summary, so they always agree.

export const OVERALL_DELIVERY = ['sent', 'partly_sent', 'not_sent', 'failed', 'unconfirmed'] as const
export type OverallDelivery = (typeof OVERALL_DELIVERY)[number]
export const OVERALL_DELIVERY_LABEL: Record<OverallDelivery, string> = {
  sent: 'Sent', partly_sent: 'Partly sent', not_sent: 'Not sent', failed: 'Failed', unconfirmed: 'Not confirmed',
}
const wentOut = (s: DeliveryState) => s === 'sent' || s === 'delivered'
const unconfirmed = (s: DeliveryState) => s === 'unknown' || s === 'sending'

/**
 * Sent — at least one channel reached them, and nothing went wrong on the other.
 * Partly sent — one channel reached them; the other failed or was never confirmed.
 * Not confirmed — nothing is confirmed sent, and a message may have gone out (or is going out now).
 * Failed — nothing went out, and at least one attempt failed.
 * Not sent — no channel was tried (a message skipped because a switch was off was not sent either).
 * "Not sent" is therefore never shown for someone a channel reached.
 */
export function overallDelivery(email: DeliveryState, whatsapp: DeliveryState): OverallDelivery {
  const states = [email, whatsapp]
  const wrong = states.some(s => unconfirmed(s) || s === 'failed')
  if (states.some(wentOut)) return wrong ? 'partly_sent' : 'sent'
  if (states.some(unconfirmed)) return 'unconfirmed'
  return states.includes('failed') ? 'failed' : 'not_sent'
}

/** One channel's last attempt, as the summary counts it. */
export const CHANNEL_OUTCOMES = ['sent', 'failed', 'unconfirmed', 'not_sent'] as const
export type ChannelOutcome = (typeof CHANNEL_OUTCOMES)[number]
export const channelOutcome = (s: DeliveryState): ChannelOutcome =>
  wentOut(s) ? 'sent' : s === 'failed' ? 'failed' : unconfirmed(s) ? 'unconfirmed' : 'not_sent'

export interface DeliverySummary {
  /** Valid certificates: revoked and replaced ones are not delivered. */
  certificates: number
  overall:  Record<OverallDelivery, number>
  email:    Record<ChannelOutcome, number>
  whatsapp: Record<ChannelOutcome, number>
  /** More certificates than one summary reads: the figures are for the newest. */
  truncated?: boolean
}
const zeros = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map(k => [k, 0])) as Record<K, number>
export const emptyDeliverySummary = (): DeliverySummary =>
  ({ certificates: 0, overall: zeros(OVERALL_DELIVERY), email: zeros(CHANNEL_OUTCOMES), whatsapp: zeros(CHANNEL_OUTCOMES) })
export function addToDeliverySummary(s: DeliverySummary, email: DeliveryState, whatsapp: DeliveryState): void {
  s.certificates++
  s.overall[overallDelivery(email, whatsapp)]++
  s.email[channelOutcome(email)]++
  s.whatsapp[channelOutcome(whatsapp)]++
}

/** More than this many attempts on one channel of one certificate is not a delivery problem any more. */
export const MAX_DELIVERY_ATTEMPTS = 10
/** The most certificates one confirmed run (or one "select all matching") covers. */
export const MAX_DELIVERY_TARGETS = 50_000

const ms = (v: unknown): number => {
  if (typeof v === 'string') return Date.parse(v) || 0
  const t = v as { toMillis?: () => number } | null | undefined
  return typeof t?.toMillis === 'function' ? t.toMillis() : 0
}

type EmailFields = Pick<Certificate, 'emailStatus' | 'emailLeaseExpiresAt'>
type WhatsAppFields = Pick<Certificate, 'whatsappStatus' | 'whatsappLeaseExpiresAt'>

/** A send that began and never reported back within its lease is `unknown`, not `sending`. */
const stateOf = (status: unknown, lease: unknown, nowMs: number): DeliveryState =>
  status === 'processing' ? (ms(lease) > nowMs ? 'sending' : 'unknown')
    : status === 'sent' || status === 'delivered' || status === 'failed' || status === 'unknown' || status === 'skipped' ? status
    : 'not_sent'

export const emailState = (c: EmailFields, nowMs = Date.now()): DeliveryState => stateOf(c.emailStatus, c.emailLeaseExpiresAt, nowMs)
export const whatsappState = (c: WhatsAppFields, nowMs = Date.now()): DeliveryState => stateOf(c.whatsappStatus, c.whatsappLeaseExpiresAt, nowMs)

/** The reason recorded with the latest attempt, for a state that needs one. */
export function lastProblem(history: readonly (EmailHistoryEntry | WhatsAppHistoryEntry)[] | undefined, state: DeliveryState): string | null {
  if (state !== 'failed' && state !== 'unknown' && state !== 'skipped') return null
  for (let i = (history?.length ?? 0) - 1; i >= 0; i--) if (history![i].error) return history![i].error!
  return null
}

// ─── Who can be reached ──────────────────────────────────────────────────────

export interface ChannelContact {
  ok: boolean
  /** Why not. `missing` ⇒ there is no usable address; otherwise there is one that must not be used. */
  missing?: boolean
  problem?: string
}
export interface RecipientContact {
  /** The registration no longer qualifies (cancelled, refunded, …): nothing is sent on any channel. */
  excluded: string | null
  email:    ChannelContact
  whatsapp: ChannelContact & { masked?: string }
}

export interface RecipientDelivery {
  contact:  RecipientContact
  email:    { state: DeliveryState; at: string | null; problem: string | null; attempts: number }
  whatsapp: { state: DeliveryState; at: string | null; problem: string | null; attempts: number }
}

// ─── What a confirmed run sends ──────────────────────────────────────────────

/** The same words the claims use: a retry is refused unless the last attempt failed, a resend is always explicit. */
export type DeliveryIntent = 'send' | 'retry_failed' | 'resend' | 'resend_after_review'

export interface DeliveryOptions {
  channels:       Record<DeliveryChannel, boolean>
  /** The organizer accepted that a message whose outcome is unknown may arrive twice. */
  includeUnknown: boolean
  /** The organizer asked to send again to people who already have it. */
  includeSent:    boolean
}

export function deliveryIntent(state: DeliveryState, o: Pick<DeliveryOptions, 'includeUnknown' | 'includeSent'>): DeliveryIntent | null {
  switch (state) {
    case 'not_sent': case 'skipped':  return 'send'
    case 'failed':                    return 'retry_failed'
    case 'unknown':                   return o.includeUnknown ? 'resend_after_review' : null
    case 'sent': case 'delivered':    return o.includeSent ? 'resend' : null
    case 'queued': case 'sending':    return null
  }
}

export interface ChannelPlan {
  /** Recipients of this run who have a usable address. */
  reachable:  number
  missing:    number
  /** An address that must not be used: opted out, bounced, or a team member's unverified one. */
  blocked:    number
  toSend:     number
  /** Of `toSend`. */
  retries:    number
  resends:    number
  /** Left out of `toSend` unless the organizer includes them. */
  unknown:    number
  alreadySent: number
  inProgress: number
  tooMany:    number
}

export interface DeliveryPlan {
  /** Certificates looked at. */
  selected:   number
  /** Revoked, replaced, or deleted since. */
  notValid:   number
  /** The registration no longer qualifies. */
  ineligible: number
  eligible:   number
  /** People who get at least one message. */
  recipients: number
  messages:   number
  email:      ChannelPlan
  whatsapp:   ChannelPlan
}

const emptyChannel = (): ChannelPlan => ({ reachable: 0, missing: 0, blocked: 0, toSend: 0, retries: 0, resends: 0, unknown: 0, alreadySent: 0, inProgress: 0, tooMany: 0 })
export const emptyPlan = (): DeliveryPlan => ({ selected: 0, notValid: 0, ineligible: 0, eligible: 0, recipients: 0, messages: 0, email: emptyChannel(), whatsapp: emptyChannel() })

export type DeliveryTargetIntents = Partial<Record<DeliveryChannel, DeliveryIntent>>

/** Adds one certificate to the plan. Returns what would be sent for it, or null for nothing. */
export function planCertificate(plan: DeliveryPlan, c: Pick<Certificate, 'status'>, d: RecipientDelivery, o: DeliveryOptions): DeliveryTargetIntents | null {
  plan.selected++
  if (!certificateStands(c)) { plan.notValid++; return null }
  if (d.contact.excluded) { plan.ineligible++; return null }
  plan.eligible++
  const intents: DeliveryTargetIntents = {}
  for (const channel of DELIVERY_CHANNELS) {
    const p = plan[channel], contact = d.contact[channel], { state, attempts } = d[channel]
    if (contact.ok) p.reachable++
    else if (contact.missing) p.missing++
    else p.blocked++
    if (state === 'unknown') p.unknown++
    if (state === 'sent' || state === 'delivered') p.alreadySent++
    if (state === 'queued' || state === 'sending') p.inProgress++
    if (!o.channels[channel] || !contact.ok) continue
    const intent = deliveryIntent(state, o)
    if (!intent) continue
    if (attempts >= MAX_DELIVERY_ATTEMPTS) { p.tooMany++; continue }
    intents[channel] = intent
    p.toSend++
    if (intent === 'retry_failed') p.retries++
    if (intent === 'resend' || intent === 'resend_after_review') p.resends++
  }
  const n = Object.keys(intents).length
  if (!n) return null
  plan.recipients++
  plan.messages += n
  return intents
}

// ─── Is the channel usable at all ────────────────────────────────────────────

export interface ChannelStatus {
  /** The organizer's own switch. On = may be used for a confirmed delivery; it never sends by itself. */
  on:      boolean
  /** Why it cannot be used even when it is on; null ⇒ it can. */
  problem: string | null
}
export interface DeliveryChannelsStatus {
  email:    ChannelStatus
  /** `remaining` — WhatsApp messages left on the event; null when that could not be read. */
  whatsapp: ChannelStatus & { remaining: number | null }
}
export const channelUsable = (s: ChannelStatus): boolean => s.on && !s.problem

// ─── Filters (over the whole event, on the server) ───────────────────────────

export const RECORD_FILTERS = ['valid', 'revoked', 'replaced'] as const
export interface RecipientFilter {
  q?:        string
  email?:    DeliveryState
  whatsapp?: DeliveryState
  record?:   (typeof RECORD_FILTERS)[number]
  /** People with no usable email address / WhatsApp number. */
  missing?:  DeliveryChannel
  /** What email and WhatsApp add up to (overallDelivery). */
  overall?:  OverallDelivery
}

const norm = (s: unknown) => String(s ?? '').normalize('NFKC').toLowerCase()
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined => (list as readonly unknown[]).includes(v) ? v as T : undefined

export function parseRecipientFilter(p: { get(name: string): string | null }): RecipientFilter {
  const q = (p.get('q') ?? '').trim().slice(0, 100)
  return {
    ...(q ? { q } : {}),
    email:    oneOf(DELIVERY_STATES, p.get('email')),
    whatsapp: oneOf(DELIVERY_STATES, p.get('whatsapp')),
    record:   oneOf(RECORD_FILTERS, p.get('record')),
    missing:  oneOf(DELIVERY_CHANNELS, p.get('missing')),
    overall:  oneOf(OVERALL_DELIVERY, p.get('overall')),
  }
}
export function recipientFilterParams(f: RecipientFilter): URLSearchParams {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v)
  return p
}
export const isFiltering = (f: RecipientFilter): boolean => Object.values(f).some(Boolean)
/** The contact details are read only for a filter that needs them. */
export const filterNeedsContact = (f: RecipientFilter): boolean => !!f.missing

/** Every word has to be found in the name, the email, the certificate number or the ticket code. */
export function matchesSearch(c: Pick<Certificate, 'attendeeName' | 'attendeeEmail' | 'certificateId' | 'data'>, q: string | undefined): boolean {
  if (!q) return true
  const hay = [c.attendeeName, c.attendeeEmail, c.certificateId, c.data?.ticketCode, c.data?.bibNumber].map(norm).join('\n')
  return norm(q).split(/\s+/).filter(Boolean).every(w => hay.includes(w))
}

export function matchesRecipient(
  c: Pick<Certificate, 'attendeeName' | 'attendeeEmail' | 'certificateId' | 'data' | 'status'>, states: Record<DeliveryChannel, DeliveryState>,
  f: RecipientFilter, contact?: RecipientContact,
): boolean {
  if (f.record && f.record !== (c.status === 'revoked' ? 'revoked' : c.status === 'replaced' ? 'replaced' : 'valid')) return false
  // A delivery state is about something that can be delivered: revoked and replaced certificates are not.
  if ((f.email || f.whatsapp || f.missing || f.overall) && !certificateStands(c)) return false
  if (f.overall && overallDelivery(states.email, states.whatsapp) !== f.overall) return false
  if (f.email && states.email !== f.email) return false
  if (f.whatsapp && states.whatsapp !== f.whatsapp) return false
  if (f.missing && (!contact || contact[f.missing].ok || !contact[f.missing].missing)) return false
  return matchesSearch(c, f.q)
}
