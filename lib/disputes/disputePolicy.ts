// F-09 · Razorpay payment disputes (chargebacks) — PURE rules, no Admin SDK.
//
// Razorpay sends payment.dispute.{created, under_review, action_required, won, lost, closed}. The documented payload
// (and the SDK's Disputes.RazorpayDispute) carries payload.dispute.entity = { id, entity: 'dispute', payment_id, amount,
// currency, amount_deducted, reason_code, respond_by, status, phase, created_at, … } and payload.payment.entity (the
// disputed payment: id, order_id, amount, currency). Nothing here trusts an amount for money movement: the payment and
// its settlement are always resolved from RegisterDesk's own records (paymentIntents → ptx_{registrationId}).

export const PAYMENT_DISPUTES = 'paymentDisputes'

/** What a dispute event asks for. `closed` (no win / loss stated) is never guessed: it goes to review. */
export type DisputeAction = 'open' | 'won' | 'lost' | 'closed'

const EVENT_ACTION: Record<string, DisputeAction> = {
  'payment.dispute.created':         'open',
  'payment.dispute.under_review':    'open',
  'payment.dispute.action_required': 'open',
  'payment.dispute.won':             'won',
  'payment.dispute.lost':            'lost',
  'payment.dispute.closed':          'closed',
}

export const isDisputeEvent = (eventType: unknown): eventType is string =>
  typeof eventType === 'string' && Object.prototype.hasOwnProperty.call(EVENT_ACTION, eventType)

/**
 * The record's lifecycle:
 *   open      — the disputed exposure is protected (an unreleased settlement HELD by disputeHolds.{id}; a released one
 *               RESERVED against payouts). Not a loss.
 *   won       — the hold / reservation of THIS dispute removed; nothing else changed.
 *   lost      — the settlement reversed in place ('disputed') through the existing reversal (debit available / pending,
 *               the shortfall a 'dispute' clawback).
 *   review    — invalid, ambiguous or contradictory evidence: recorded, protection KEPT (a held / reserved amount stays so),
 *               a Super Admin decides. Never auto-resolved.
 */
export type DisputeStatus = 'open' | 'won' | 'lost' | 'review'

export interface ParsedDisputeEvent {
  action: DisputeAction
  eventType: string
  disputeId: string
  paymentId: string
  amountPaise: number
  currency: string | null
  entityStatus: string | null
  phase: string | null
  reasonCode: string | null
  amountDeductedPaise: number | null
  /** the payment entity's own fields, when the event carries it */
  payment: { id: string | null; orderId: string | null; amountPaise: number | null; currency: string | null } | null
  /** evidence problems found in the payload itself (any ⇒ the dispute goes to review) */
  problems: string[]
}

export type ParseDisputeResult = { ok: true; event: ParsedDisputeEvent } | { ok: false; reason: string; disputeId: string | null }

const s = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const n = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)

/** PURE — parse and sanity-check a dispute webhook payload. */
export function parseRazorpayDisputeEvent(eventType: string, payload: unknown): ParseDisputeResult {
  const action = EVENT_ACTION[eventType]
  const p = (payload ?? {}) as Record<string, unknown>
  const d = ((p.dispute as Record<string, unknown> | undefined)?.entity ?? null) as Record<string, unknown> | null
  const pay = ((p.payment as Record<string, unknown> | undefined)?.entity ?? null) as Record<string, unknown> | null
  const disputeId = s(d?.id)
  if (!action) return { ok: false, reason: 'not_a_dispute_event', disputeId }
  if (!d) return { ok: false, reason: 'no_dispute_entity', disputeId: null }
  if (!disputeId || !/^[A-Za-z0-9_-]{1,100}$/.test(disputeId)) return { ok: false, reason: 'dispute_id_invalid', disputeId: null }
  const paymentId = s(d.payment_id)
  const amountPaise = n(d.amount)
  const problems: string[] = []
  if (!paymentId) problems.push('payment_id_missing')
  if (amountPaise === null || amountPaise <= 0) problems.push('amount_invalid')
  if (d.entity !== undefined && d.entity !== 'dispute') problems.push('entity_not_dispute')
  const payment = pay ? { id: s(pay.id), orderId: s(pay.order_id), amountPaise: n(pay.amount), currency: s(pay.currency) } : null
  if (payment?.id && paymentId && payment.id !== paymentId) problems.push('payment_entity_mismatch')
  const entityStatus = s(d.status)
  // the event name and the entity's own status must agree for a terminal outcome
  if (action === 'won' && entityStatus && entityStatus !== 'won') problems.push('status_disagrees_with_event')
  if (action === 'lost' && entityStatus && entityStatus !== 'lost') problems.push('status_disagrees_with_event')
  // P2.3 · WS4-E (E-3) — a CLOSED event stating another status (e.g. 'lost' / 'won') is contradictory: the same review reason,
  // never read as an outcome (a closure never moves money)
  if (action === 'closed' && entityStatus && entityStatus !== 'closed') problems.push('status_disagrees_with_event')
  const currency = s(d.currency)
  if (currency && currency !== 'INR') problems.push('currency_not_inr')
  return {
    ok: true,
    event: {
      action, eventType, disputeId, paymentId: paymentId ?? '', amountPaise: amountPaise ?? 0, currency, entityStatus,
      phase: s(d.phase), reasonCode: s(d.reason_code), amountDeductedPaise: n(d.amount_deducted), payment, problems,
    },
  }
}

/**
 * PURE — the organizer's share of a disputed amount: proportional to the ORIGINAL net (the partial-refund rule),
 * paise-rounded, never above what is left of the net. A dispute of the whole remaining charge takes the whole
 * remaining net exactly.
 */
export function disputeExposurePaise(input: { netPaise: number; chargedPaise: number; disputedPaise: number; remainingNetPaise: number; remainingChargePaise: number }): number {
  const { netPaise, chargedPaise, disputedPaise, remainingNetPaise, remainingChargePaise } = input
  if (remainingNetPaise <= 0 || disputedPaise <= 0 || chargedPaise <= 0) return 0
  if (disputedPaise >= remainingChargePaise) return remainingNetPaise
  return Math.min(remainingNetPaise, Math.round(netPaise * disputedPaise / chargedPaise))
}
