// RD-E360-P4 · Event 360 Finance — the PURE rules. Client-safe (no I/O), shared by the reader, the routes and the UI.
//
// ═══ WHAT A STATUS MAY CLAIM ═════════════════════════════════════════════════════════════════
// Every class below is derived from a field the record itself carries. Nothing here re-runs a reconciliation:
//   reconciled             — the record says a human or the gateway closed it (a closed refund review, a resolved
//                            failed-refund / hold record). Never inferred from the absence of a problem.
//   confirmed_discrepancy  — the record says it needs review (an OPEN refund review with its reasons).
//   pending_reconciliation — money moved or is held and the books have not caught up yet (a captured payment parked
//                            without a registration, a refund accepted by the gateway but not confirmed, a hold awaiting
//                            a decision, an unreleased settlement, a credit not yet applied, a refund still in flight).
//   payment_failed / refund_failed — the record says the attempt failed.
//   succeeded / completed  — the payment / refund record says it happened. Deliberately NOT "reconciled".
//   pending                — a checkout that has not completed (it may still complete, or be abandoned).
//   refunded               — a captured payment that was held and then returned in full (lib/payments/heldPayment): nothing
//                            is held any more, and it was never an ordinary payment failure.
//   closed                 — closed without money moving (an ignored failed-refund record).
//   unknown                — a status this code does not recognise: shown as unknown, never guessed.

import { isConfirmedRefundRecord } from '@/lib/refunds/refundPolicy'
import type { HeldPaymentPhase } from '@/lib/payments/heldPayment'   // type only — that module is server-side

export type FinanceClass =
  | 'succeeded' | 'completed' | 'pending' | 'payment_failed' | 'refund_failed'
  | 'pending_reconciliation' | 'confirmed_discrepancy' | 'reconciled' | 'refunded' | 'closed' | 'unknown'

export const CLASS_LABEL: Record<FinanceClass, string> = {
  succeeded: 'Successful', completed: 'Completed', pending: 'Pending', payment_failed: 'Payment failure',
  refund_failed: 'Refund failure', pending_reconciliation: 'Pending reconciliation',
  confirmed_discrepancy: 'Confirmed discrepancy', reconciled: 'Reconciled', refunded: 'Refunded', closed: 'Closed — no money moved', unknown: 'Unknown',
}

type Rec = Record<string, unknown>
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

// ─── Payment attempts (paymentIntents) ────────────────────────────────────────────────────────

export const PAYMENT_STATUSES = ['paid', 'created', 'failed', 'registration_failed'] as const

/**
 * One payment intent → its class. `registration_failed` is the gateway attempt failing (see registrationReconciliation).
 * `phase` is the authoritative held-payment verdict (lib/payments/heldPayment · heldPaymentPhase), read by the server:
 * the hold pointer on the intent is never cleared, so the pointer alone does not say the money is STILL held.
 */
export function classifyPayment(d: Rec, phase: HeldPaymentPhase | null = null): FinanceClass {
  if (phase === 'refunded') return 'refunded'
  if (phase) return 'pending_reconciliation'
  switch (d.status) {
    case 'paid': return 'succeeded'
    case 'created': return 'pending'
    case 'failed': return 'payment_failed'
    // A terminal intent that carries a registration was settled by the recovery path.
    case 'registration_failed': return str(d.registrationId) ? 'succeeded' : 'payment_failed'
    default: return 'unknown'
  }
}

/** The directory's payment filter (a class family, not a raw status). */
export const PAYMENT_FILTERS = ['succeeded', 'pending', 'failed', 'held'] as const
export type PaymentFilter = (typeof PAYMENT_FILTERS)[number]
export function paymentMatches(c: FinanceClass, f: PaymentFilter | null): boolean {
  if (!f) return true
  if (f === 'succeeded') return c === 'succeeded'
  if (f === 'pending') return c === 'pending'
  if (f === 'failed') return c === 'payment_failed'
  return c === 'pending_reconciliation'
}

// ─── Refund ledger (registrationRefunds) ──────────────────────────────────────────────────────

/** The canonical rule (lib/refunds/refundPolicy) — an organizer refund the gateway only ACCEPTED is not yet confirmed. */
export const refundConfirmed = (d: Rec): boolean => isConfirmedRefundRecord(d as Parameters<typeof isConfirmedRefundRecord>[0])

export function classifyRefund(d: Rec): FinanceClass {
  if (d.reviewOpen === true) return 'confirmed_discrepancy'
  if (d.status === 'failed') return 'refund_failed'
  if (d.reviewClosed && typeof d.reviewClosed === 'object') return 'reconciled'
  if (d.status === 'recorded' || d.status === 'unlinked') return 'pending_reconciliation'
  if (d.status === 'processed' || d.status === 'linked') return refundConfirmed(d) ? 'completed' : 'pending_reconciliation'
  return 'unknown'
}

export const REFUND_FILTERS = ['completed', 'pending', 'failed', 'review', 'reconciled'] as const
export type RefundFilter = (typeof REFUND_FILTERS)[number]
export function refundMatches(c: FinanceClass, f: RefundFilter | null): boolean {
  if (!f) return true
  if (f === 'completed') return c === 'completed'
  if (f === 'pending') return c === 'pending_reconciliation'
  if (f === 'failed') return c === 'refund_failed'
  if (f === 'review') return c === 'confirmed_discrepancy'
  return c === 'reconciled'
}

// ─── Failed refunds and holds (failedRefunds) ─────────────────────────────────────────────────

export function classifyFailedRefund(d: Rec): FinanceClass {
  const kind = str(d.kind) ?? 'failed_refund'
  const s = str(d.status)
  if (s === 'resolved') return 'reconciled'
  if (s === 'ignored') return 'closed'
  if (kind === 'failed_refund') {
    if (s === 'open' || s === 'pending') return 'refund_failed'
    if (s === 'retried') return 'pending_reconciliation'
    return 'unknown'
  }
  // duplicate_hold / duplicate_payment_hold / settlement_hold — captured money held for a decision.
  if (s === 'open' || s === 'review' || s === 'pending' || s === 'retrying' || s === 'retried') return 'pending_reconciliation'
  return 'unknown'
}

export const HELD_PHASE_LABEL: Record<HeldPaymentPhase, string> = {
  awaiting_review: 'On hold — awaiting admin review',
  refund_in_progress: 'Refund in progress',
  refunded: 'Held payment returned in full',
}

export const FAILED_REFUND_KIND_LABEL: Record<string, string> = {
  failed_refund: 'Refund failed at the gateway',
  duplicate_hold: 'Duplicate payment held',
  duplicate_payment_hold: 'Second payment on a paid order held',
  settlement_hold: 'Captured payment held for settlement review',
}

// ─── Outstanding obligations (lib/events/eventDeletionFinancialGuard) ─────────────────────────

export const OBLIGATION_LABEL: Record<string, string> = {
  PAID_REGISTRATIONS_AWAITING_APPROVAL: 'Paid registrations awaiting organizer approval',
  UNRELEASED_REGISTRATION_SETTLEMENTS: 'Ticket settlements not yet released (pending or held)',
  PENDING_REGISTRATION_CREDITS: 'Payments not yet credited to the organizer balance',
  REFUND_IN_PROGRESS: 'Refunds in flight or awaiting ledger reversal',
}

// ─── Cursors ──────────────────────────────────────────────────────────────────────────────────
// A scan cursor is a POSITION (the exact createdAt — seconds + nanoseconds — and the document id), bound to the event it was issued for. It names no
// document the caller could fetch, and a cursor issued for another event is refused (400), never followed.

export interface CursorPos { sec: number; nanos: number; id: string }

export function encodeCursor(slug: string, view: string, pos: CursorPos): string {
  return b64(`${view}|${slug}|${pos.sec}.${pos.nanos}|${pos.id}`)
}

export type CursorParse = { ok: true; pos: CursorPos | null } | { ok: false; error: string }

export function decodeCursor(raw: string | null, slug: string, view: string): CursorParse {
  if (!raw) return { ok: true, pos: null }
  if (raw.length > 600 || !/^[A-Za-z0-9_-]+$/.test(raw)) return { ok: false, error: 'Invalid cursor.' }
  let s: string
  try { s = unb64(raw) } catch { return { ok: false, error: 'Invalid cursor.' } }
  const parts = s.split('|')
  if (parts.length !== 4) return { ok: false, error: 'Invalid cursor.' }
  const [v, sl, at, id] = parts
  if (v !== view || sl !== slug) return { ok: false, error: 'This cursor belongs to another view or event.' }
  const m = /^(\d{1,12})\.(\d{1,9})$/.exec(at)
  if (!m || !/^[A-Za-z0-9_.:@-]{1,300}$/.test(id)) return { ok: false, error: 'Invalid cursor.' }
  return { ok: true, pos: { sec: Number(m[1]), nanos: Number(m[2]), id } }
}

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function unb64(s: string): string {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0)))
}

// ─── Query parameters ─────────────────────────────────────────────────────────────────────────

export interface ListParams { status: string | null; provider: string | null; fromMs: number | null; toMs: number | null }

const DAY = /^\d{4}-\d{2}-\d{2}$/
/** India-time day bounds, as the Finance Console's date filters use (inclusive `to`). */
export function dayMs(v: string | null, end: boolean): number | null | 'bad' {
  if (!v) return null
  if (!DAY.test(v)) return 'bad'
  const ms = Date.parse(`${v}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`)
  return Number.isFinite(ms) ? ms : 'bad'
}

export type ParamsParse = { ok: true; p: ListParams } | { ok: false; error: string; field: string }

export function parseListParams(get: (k: string) => string | null, statuses: readonly string[]): ParamsParse {
  const status = get('status') || null
  if (status && !statuses.includes(status)) return { ok: false, field: 'status', error: `Unknown status — use ${statuses.join(', ')}.` }
  const provider = get('provider') || null
  if (provider && !/^[a-z_]{2,30}$/.test(provider)) return { ok: false, field: 'provider', error: 'Unknown gateway.' }
  const from = dayMs(get('from'), false), to = dayMs(get('to'), true)
  if (from === 'bad') return { ok: false, field: 'from', error: 'From must be YYYY-MM-DD.' }
  if (to === 'bad') return { ok: false, field: 'to', error: 'To must be YYYY-MM-DD.' }
  if (from !== null && to !== null && from > to) return { ok: false, field: 'to', error: 'The date range is reversed.' }
  return { ok: true, p: { status, provider, fromMs: from, toMs: to } }
}
