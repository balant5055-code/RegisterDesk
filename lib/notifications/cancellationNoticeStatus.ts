// Phase 5F.3 — how an EVENT CANCELLATION notice (the mandatory email, the optional WhatsApp) is SHOWN. Pure and
// client-safe (no Admin SDK, no crypto): the API routes and the dashboards import the same rules, so a label can never
// drift from what the server decided. Nothing here decides delivery — it only names states the outbox / logs record.
//
// Sources, both existing:
//   • the attendee OUTBOX message (one per registration per cancellation; status + skipReason) — authoritative per
//     message, and the only place gate-blocked skips (platform / event / approval) are recorded;
//   • the WhatsApp LOG rows the sender writes (sent / failed / delivery-unknown / capacity skip / STOP skip), which the
//     organizer's WhatsApp log already lists. Historical rows of other templates are interpreted exactly as before.

/** The templateKey every cancellation row carries (email and WhatsApp). */
export const CANCELLATION_TEMPLATE_KEY = 'event_cancelled'
export const CANCELLATION_EMAIL_NOTIFICATION = 'event_cancelled'
export const CANCELLATION_WHATSAPP_NOTIFICATION = 'event_cancelled_whatsapp'
/** The outbox skip reason a capacity-starved WhatsApp records (= lib/whatsapp/eventCancellation CAPACITY_SKIP_REASON). */
export const CAPACITY_SKIP = 'whatsapp_capacity_required'

// ─── Message kind (WhatsApp log) ─────────────────────────────────────────────────────────────────────────────────────

export type WhatsAppMessageKind = 'event_cancellation' | 'registration_confirmation' | 'certificate' | 'broadcast' | 'other_transactional'

/** DERIVED from templateKey (never stored): the same keys the senders write. */
export function whatsAppMessageKind(templateKey: string | null | undefined): WhatsAppMessageKind {
  switch (templateKey) {
    case CANCELLATION_TEMPLATE_KEY:    return 'event_cancellation'
    case 'registration_confirmation':  return 'registration_confirmation'
    case 'certificate_ready':          return 'certificate'
    case 'broadcast':                  return 'broadcast'
    default:                           return 'other_transactional'
  }
}
export const MESSAGE_KIND_LABEL: Record<WhatsAppMessageKind, string> = {
  event_cancellation: 'Event cancellation', registration_confirmation: 'Registration confirmation',
  certificate: 'Certificate', broadcast: 'Broadcast', other_transactional: 'Transactional',
}

// ─── Outbox message → display state ──────────────────────────────────────────────────────────────────────────────────

export type CancellationNoticeState =
  | 'pending' | 'sent' | 'failed' | 'unconfirmed'
  | 'skipped_capacity' | 'skipped_stop'
  | 'blocked_platform' | 'blocked_event' | 'blocked_approval'
  | 'not_applicable'

export const NOTICE_STATE_LABEL: Record<CancellationNoticeState, string> = {
  pending: 'Pending', sent: 'Sent', failed: 'Failed (retries exhausted)', unconfirmed: 'Unconfirmed — not re-sent',
  skipped_capacity: 'Skipped — no prepaid WhatsApp capacity', skipped_stop: 'Skipped — attendee replied STOP',
  blocked_platform: 'Blocked — cancellation WhatsApp is off for the platform',
  blocked_event: 'Blocked — cancellation WhatsApp is off for this event',
  blocked_approval: 'Blocked — template approval expired or invalid',
  not_applicable: 'Skipped — other reason',
}

/**
 * 5F.3.1 (F5) — skips that are NOT in the named categories (no valid phone number, a registration that is no longer
 * eligible, an event no longer cancelled, an unknown/new reason). They are counted as "Other reasons" — never folded into
 * a named category — so the named figures plus "Other reasons" add up to the skipped total.
 */
export const OTHER_SKIP_EXPLANATION =
  'Other reasons: no valid WhatsApp number, a registration that was no longer eligible, or another reason not listed separately.'

/** The skip reason's group (the delivery code's reason strings — eventCancellationPolicy / eventCancellation). */
export function skipGroup(skipReason: string | null | undefined): CancellationNoticeState {
  const r = skipReason ?? ''
  if (r === CAPACITY_SKIP) return 'skipped_capacity'
  if (r === 'opted_out') return 'skipped_stop'
  if (r.startsWith('platform_') || r === 'whatsapp_disabled' || r === 'whatsapp_not_configured') return 'blocked_platform'
  if (r === 'event_disabled' || r === 'event_whatsapp_disabled') return 'blocked_event'
  if (r.startsWith('template_') || r.startsWith('approval_')) return 'blocked_approval'
  return 'not_applicable'
}

/** An outbox message's state ('sending' and 'pending' are both still on their way). */
export function noticeState(status: string | null | undefined, skipReason?: string | null): CancellationNoticeState {
  switch (status) {
    case 'sent':        return 'sent'
    case 'failed':      return 'failed'
    case 'unconfirmed': return 'unconfirmed'
    case 'skipped':     return skipGroup(skipReason)
    default:            return 'pending'
  }
}

export interface NoticeCounts { total: number; pending: number; sent: number; failed: number; unconfirmed: number; skipped: number }
export interface WhatsAppNoticeCounts extends NoticeCounts {
  skippedCapacity: number; skippedStop: number; blockedPlatform: number; blockedEvent: number; blockedApproval: number; notApplicable: number
}
export const emptyNoticeCounts = (): NoticeCounts => ({ total: 0, pending: 0, sent: 0, failed: 0, unconfirmed: 0, skipped: 0 })
export const emptyWhatsAppNoticeCounts = (): WhatsAppNoticeCounts => ({
  ...emptyNoticeCounts(), skippedCapacity: 0, skippedStop: 0, blockedPlatform: 0, blockedEvent: 0, blockedApproval: 0, notApplicable: 0,
})

/** Folds outbox messages into counts. One message = one count (messages are create-once: replays never add one). */
export function tallyNotices(rows: Array<{ status?: unknown; skipReason?: unknown }>): WhatsAppNoticeCounts {
  const c = emptyWhatsAppNoticeCounts()
  for (const r of rows) {
    c.total++
    const s = noticeState(typeof r.status === 'string' ? r.status : null, typeof r.skipReason === 'string' ? r.skipReason : null)
    switch (s) {
      case 'pending': c.pending++; break
      case 'sent': c.sent++; break
      case 'failed': c.failed++; break
      case 'unconfirmed': c.unconfirmed++; break
      default:
        c.skipped++
        if (s === 'skipped_capacity') c.skippedCapacity++
        else if (s === 'skipped_stop') c.skippedStop++
        else if (s === 'blocked_platform') c.blockedPlatform++
        else if (s === 'blocked_event') c.blockedEvent++
        else if (s === 'blocked_approval') c.blockedApproval++
        else c.notApplicable++
    }
  }
  return c
}

// ─── WhatsApp LOG row (cancellation template only) → state + retry visibility ────────────────────────────────────────

export interface LogRowFacts {
  templateKey?: string | null; status?: string | null; waStatus?: string | null; deliveryUnknown?: boolean | null
  error?: string | null; providerMessageId?: string | null; registrationId?: string | null; eventSlug?: string | null
  retryOutcome?: string | null
}

/** The log-row error the capacity skip records (= lib/communications/capacity WHATSAPP_CAPACITY_REQUIRED, compared by
 *  the retry route through isWalletSkippedWhatsAppLog). Passed in by the server so this module stays dependency-free. */
export type CancellationLogState = 'pending' | 'sent' | 'delivered' | 'read' | 'failed' | 'unconfirmed' | 'skipped_capacity' | 'skipped_stop' | 'skipped_other'

export function cancellationLogState(r: LogRowFacts, isCapacitySkip: boolean, isStopSkip: boolean): CancellationLogState {
  if (r.deliveryUnknown) return 'unconfirmed'
  if (r.status === 'skipped') return isCapacitySkip ? 'skipped_capacity' : isStopSkip ? 'skipped_stop' : 'skipped_other'
  if (r.status === 'failed' || r.waStatus === 'failed') return 'failed'
  if (r.waStatus === 'read') return 'read'
  if (r.waStatus === 'delivered') return 'delivered'
  if (r.status === 'sent' || r.status === 'delivered' || r.waStatus === 'sent') return 'sent'
  return 'pending'
}
export const LOG_STATE_LABEL: Record<CancellationLogState, string> = {
  pending: 'Pending', sent: 'Sent', delivered: 'Delivered', read: 'Read', failed: 'Failed', unconfirmed: 'Unconfirmed',
  skipped_capacity: 'Skipped — no prepaid capacity', skipped_stop: 'Skipped — STOP', skipped_other: 'Skipped',
}

/** Why a cancellation row can or cannot be retried by the organizer — mirrors the retry route's claim exactly. */
export type CancellationRetryVisibility =
  | { available: true; reason: 'capacity_skipped' }
  | { available: false; reason: 'delivery_unknown' | 'already_accepted' | 'in_progress' | 'not_capacity_skip' | 'missing_reference' | 'not_cancellation' }

export function cancellationRetryVisibility(r: LogRowFacts, isCapacitySkip: boolean): CancellationRetryVisibility {
  if (r.templateKey !== CANCELLATION_TEMPLATE_KEY) return { available: false, reason: 'not_cancellation' }
  if (r.deliveryUnknown) return { available: false, reason: 'delivery_unknown' }
  if (r.providerMessageId || r.status === 'sent' || r.status === 'delivered' || r.waStatus) return { available: false, reason: 'already_accepted' }
  if (r.status === 'queued') return { available: false, reason: 'in_progress' }
  if (!isCapacitySkip) return { available: false, reason: 'not_capacity_skip' }
  if (!r.registrationId || !r.eventSlug) return { available: false, reason: 'missing_reference' }
  return { available: true, reason: 'capacity_skipped' }
}
export const RETRY_VISIBILITY_LABEL: Record<CancellationRetryVisibility['reason'], string> = {
  capacity_skipped: 'Retry available after adding capacity',
  delivery_unknown: 'Retry not allowed — the delivery is uncertain (it may have arrived)',
  already_accepted: 'Retry not needed — WhatsApp accepted this message',
  in_progress: 'Retry in progress',
  not_capacity_skip: 'Retry not available for this outcome',
  missing_reference: 'Retry not available — the message has no registration reference',
  not_cancellation: 'Not a cancellation message',
}

/** The last manual retry's outcome, as the retry route records it on the row (`retryOutcome`). */
export const RETRY_OUTCOMES = ['sent', 'still_no_capacity', 'not_sent', 'queued', 'unconfirmed', 'refused', 'error'] as const
export type RetryOutcome = typeof RETRY_OUTCOMES[number]
export const RETRY_OUTCOME_LABEL: Record<RetryOutcome, string> = {
  sent: 'Retried — sent', still_no_capacity: 'Retried — still no capacity', not_sent: 'Retried — blocked by a check (e.g. STOP)',
  queued: 'Retried — WhatsApp will keep trying', unconfirmed: 'Retried — delivery uncertain', refused: 'Retry refused', error: 'Retry could not start',
}
export function readRetryOutcome(v: unknown): RetryOutcome | null {
  return typeof v === 'string' && (RETRY_OUTCOMES as readonly string[]).includes(v) ? v as RetryOutcome : null
}

// ─── 5F.3.1 (F9) · ONE current state per cancellation log row ───────────────────────────────────────────────────────
//
// A capacity-skipped row that was retried keeps its own log row (the retry route settles it); the row's CURRENT meaning is
// the retry outcome, not its original "skipped". So a row shows ONE pill (its current state) and, only when it adds
// something, ONE short note — never the same word twice. Pure presentation: nothing here changes what can be retried
// (the retry route's claim stays the authority; retryAvailable comes from the API).

export type RowTone = 'success' | 'info' | 'warning' | 'danger' | 'neutral'
export interface RowPresentation { pill: string; tone: RowTone; note: string | null }

export function cancellationRowPresentation(r: { cancellationState: CancellationLogState | null; retryOutcome: RetryOutcome | null; retryNote?: CancellationRetryVisibility['reason'] | null }): RowPresentation | null {
  if (!r.cancellationState) return null
  // the last manual retry decides what a capacity row means now
  switch (r.retryOutcome) {
    case 'sent':        return { pill: 'Sent on retry', tone: 'success', note: 'Re-sent after WhatsApp capacity was added' }
    case 'unconfirmed': return { pill: 'Retried — unconfirmed', tone: 'warning', note: 'May have arrived, so it is never re-sent' }
    case 'not_sent':    return { pill: 'Retried — not sent', tone: 'neutral', note: 'A check blocked it on retry (for example STOP)' }
    case 'queued':      return { pill: 'Retried — in progress', tone: 'info', note: 'WhatsApp will keep trying automatically' }
    case 'refused':     return { pill: 'Not retryable', tone: 'neutral', note: null }
    case 'error':       // the retry could not start: the row is exactly as it was
    case 'still_no_capacity':
    case null:
    default:            break
  }
  switch (r.cancellationState) {
    case 'skipped_capacity':
      return { pill: 'No capacity', tone: 'warning', note: r.retryOutcome === 'still_no_capacity' ? 'Retried — capacity still missing; add capacity, then retry' : RETRY_VISIBILITY_LABEL.capacity_skipped }
    case 'skipped_stop':  return { pill: 'STOP — not sent', tone: 'neutral', note: null }
    case 'skipped_other': return { pill: 'Skipped', tone: 'neutral', note: null }
    case 'unconfirmed':   return { pill: 'Unconfirmed', tone: 'warning', note: 'May have arrived, so it is never re-sent' }
    case 'failed':        return { pill: 'Failed', tone: 'danger', note: null }
    case 'read':          return { pill: 'Read', tone: 'success', note: null }
    case 'delivered':     return { pill: 'Delivered', tone: 'success', note: null }
    case 'sent':          return { pill: 'Sent', tone: 'success', note: null }
    case 'pending':
    default:              return { pill: 'Pending', tone: 'info', note: null }
  }
}

// ─── 5F.3.1 (F1) · exact counts vs the bounded reason breakdown ──────────────────────────────────────────────────────

/** The reason breakdown read at most `limit` skipped messages; it is PARTIAL when the exact skipped total is larger. */
export interface SkipBreakdownCoverage { scanned: number; limit: number; skippedTotal: number; partial: boolean }
export function skipBreakdownCoverage(scanned: number, limit: number, skippedTotal: number): SkipBreakdownCoverage {
  return { scanned, limit, skippedTotal, partial: skippedTotal > scanned }
}
/** A reason figure as it must be shown: exact, or "≥ n" (a lower bound) when the breakdown is partial. */
export function reasonFigure(n: number, partial: boolean): string {
  const v = n.toLocaleString('en-IN')
  return partial ? `≥ ${v}` : v
}
