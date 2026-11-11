// P2.3 · WS4-H (H1) — Super Admin RESOLUTION of ONE chargeback reservation (paymentIntents.disputeChargebacks.{disputeId}):
// the PURE rules (input, fingerprint, eligibility). The server module is lib/disputes/chargebackReservationResolve.ts; the
// route is POST /api/admin/disputes/[disputeId]/loss { action: 'resolve_chargeback_reservation' }.
//
// It only stops a reservation from holding refund gross back. It never debits, credits, reverses, claws back, refunds or pays
// out; it never changes the dispute's status / outcome (a dispute is never marked WON by it); it touches no other dispute's
// entry. The entry becomes { state: 'resolved', … } — history, never deleted — and the decision is an immutable audit row.
//
// A resolution needs a reason, the Razorpay Dashboard attestation, an evidence link or a written justification, the typed
// dispute id and the EXACT reservation being resolved (state, amount, the delivery that recorded it — a changed entry is a
// stale request), and a BASIS the records support:
//   superseded_by_applied_loss — the loss itself is applied (a confirmed partial loss on the row naming the dispute, or the
//                                dispute's loss applied on a row reversed as 'disputed'): the reservation is redundant
//   chargeback_reversed        — a SIGNED WON is recorded for the dispute and an evidence link shows the chargeback reversed
//                                (the loss is not applied)
//   evidence_recorded_in_error — the recorded LOST evidence does not describe a chargeback of this payment: an evidence link
//                                AND a substantial justification (the loss is not applied)
// Nothing else releases a reservation: not its age, not a refund it blocks, not a CLOSED event, not a WON webhook by itself.

import { createHash } from 'node:crypto'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { partialLossDisputeIds } from '@/lib/disputes/disputePartialLossRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})
const str = (v: unknown) => (typeof v === 'string' && v ? v : null)

export const RESOLVE_RESERVATION_ACTION = 'resolve_chargeback_reservation' as const
export const RESOLVE_RESERVATION_AUDIT_ACTION = 'dispute.chargeback_reservation_resolved' as const
export const RESOLUTION_BASES = ['superseded_by_applied_loss', 'chargeback_reversed', 'evidence_recorded_in_error'] as const
export type ResolutionBasis = typeof RESOLUTION_BASES[number]
export const RESOLVABLE_STATES = ['pending', 'full_pending', 'ambiguous'] as const
export const JUSTIFICATION_MIN = 20
export const JUSTIFICATION_MAX = 1000
/** evidence_recorded_in_error is an override of verified evidence: it needs a substantial written justification */
export const ERROR_JUSTIFICATION_MIN = 40

const DISPUTE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,80}$/
const ALLOWED = new Set(['action', 'reason', 'requestId', 'basis', 'dashboardVerified', 'evidenceUrl', 'justification', 'confirmDisputeId', 'expectedState', 'expectedAmountPaise', 'expectedDeliveryKey'])

export interface ResolveRequest {
  disputeId: string; reason: string; requestId: string; basis: ResolutionBasis; dashboardVerified: true
  evidenceUrl: string | null; justification: string | null
  expectedState: typeof RESOLVABLE_STATES[number]; expectedAmountPaise: number | null; expectedDeliveryKey: string | null
}
export type ResolveInput = { ok: true; req: ResolveRequest } | { ok: false; field: string; code: string; error: string }

/** PURE — validate the request; nothing financial is ever taken from it (amount and delivery are only a stale-screen check). */
export function parseResolveInput(disputeId: unknown, body: unknown): ResolveInput {
  const fail = (field: string, code: string, error: string): ResolveInput => ({ ok: false, field, code, error })
  if (typeof disputeId !== 'string' || !DISPUTE_ID_RE.test(disputeId)) return fail('disputeId', 'INVALID_INPUT', 'The dispute id is not valid.')
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('body', 'INVALID_INPUT', 'The body must be a JSON object.')
  const b = body as Doc
  const extra = Object.keys(b).filter(k => !ALLOWED.has(k))
  if (extra.length) return fail(extra[0], 'UNEXPECTED_FIELD', `Unexpected field "${extra[0]}".`)
  if (b.action !== RESOLVE_RESERVATION_ACTION) return fail('action', 'INVALID_ACTION', `action must be ${RESOLVE_RESERVATION_ACTION}.`)
  const r = parseFinancialReason(b.reason)
  if (!r.ok) return fail('reason', r.code, r.error)
  if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) return fail('requestId', 'INVALID_INPUT', 'requestId must be 8–80 letters, digits, _ or -.')
  if (!RESOLUTION_BASES.includes(b.basis as ResolutionBasis)) return fail('basis', 'INVALID_INPUT', `basis must be one of ${RESOLUTION_BASES.join(', ')}.`)
  if (b.dashboardVerified !== true) return fail('dashboardVerified', 'DASHBOARD_VERIFICATION_REQUIRED', 'Check the dispute in the Razorpay Dashboard first and confirm what it shows.')
  if (b.confirmDisputeId !== disputeId) return fail('confirmDisputeId', 'CONFIRMATION_MISMATCH', 'Type the dispute id exactly to confirm which reservation is resolved.')
  let evidenceUrl: string | null = null
  if (b.evidenceUrl !== undefined && b.evidenceUrl !== null && b.evidenceUrl !== '') {
    if (typeof b.evidenceUrl !== 'string' || b.evidenceUrl.length > 500) return fail('evidenceUrl', 'INVALID_INPUT', 'evidenceUrl must be an https link of at most 500 characters.')
    let u: URL
    try { u = new URL(b.evidenceUrl) } catch { return fail('evidenceUrl', 'INVALID_INPUT', 'evidenceUrl is not a valid URL.') }
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return fail('evidenceUrl', 'INVALID_INPUT', 'evidenceUrl must be an https link.')
    evidenceUrl = u.toString()
  }
  let justification: string | null = null
  if (b.justification !== undefined && b.justification !== null && b.justification !== '') {
    const j = typeof b.justification === 'string' ? b.justification.trim() : ''
    if (j.length < JUSTIFICATION_MIN || j.length > JUSTIFICATION_MAX) return fail('justification', 'INVALID_INPUT', `justification must be ${JUSTIFICATION_MIN}–${JUSTIFICATION_MAX} characters.`)
    justification = j
  }
  if (!evidenceUrl && !justification) return fail('evidenceUrl', 'EVIDENCE_REQUIRED', 'An evidence link or a written justification is required.')
  if (!RESOLVABLE_STATES.includes(b.expectedState as typeof RESOLVABLE_STATES[number])) return fail('expectedState', 'INVALID_INPUT', `expectedState must be one of ${RESOLVABLE_STATES.join(', ')}.`)
  const amt = b.expectedAmountPaise
  if (b.expectedState === 'ambiguous') { if (amt !== null) return fail('expectedAmountPaise', 'INVALID_INPUT', 'An ambiguous reservation states no amount: expectedAmountPaise must be null.') }
  else if (typeof amt !== 'number' || !Number.isSafeInteger(amt) || amt <= 0) return fail('expectedAmountPaise', 'INVALID_INPUT', 'Type the reserved amount in paise exactly as shown.')
  const dk = b.expectedDeliveryKey
  if (dk !== null && (typeof dk !== 'string' || dk.length > 300)) return fail('expectedDeliveryKey', 'INVALID_INPUT', 'expectedDeliveryKey must be the delivery shown, or null.')
  return { ok: true, req: { disputeId, reason: r.reason, requestId: b.requestId, basis: b.basis as ResolutionBasis, dashboardVerified: true, evidenceUrl, justification, expectedState: b.expectedState as ResolveRequest['expectedState'], expectedAmountPaise: amt as number | null, expectedDeliveryKey: dk as string | null } }
}

/** PURE — the request's identity: a reused requestId must carry exactly this (else REQUEST_ID_REUSED). */
export function resolveFingerprint(r: ResolveRequest): string {
  return createHash('sha256').update(JSON.stringify([RESOLVE_RESERVATION_ACTION, r.disputeId, r.basis, r.reason, r.evidenceUrl, r.justification, r.expectedState, r.expectedAmountPaise, r.expectedDeliveryKey])).digest('hex')
}

export const resolveAuditId = (disputeId: string, requestId: string) => `dspcbr_${createHash('sha256').update(disputeId).digest('hex').slice(0, 24)}_${requestId}`

/**
 * PURE — why THIS reservation may NOT be resolved now (empty ⇒ it may), from the dispute, the payment intent's entry and the
 * settlement row read in the resolution transaction.
 */
export function resolveBlockers(input: { disputeId: string; dispute: Doc | null; entry: unknown; row: Doc | null; req: ResolveRequest }): string[] {
  const { dispute: d, req } = input
  if (!d) return ['not_found']
  const e = rec(input.entry)
  if (!Object.keys(e).length) return ['no_reservation']
  if (e.state === 'resolved') return ['already_resolved']
  const b: string[] = []
  if (!RESOLVABLE_STATES.includes(e.state as typeof RESOLVABLE_STATES[number])) b.push('reservation_unreadable')
  // the exact reservation the administrator saw (a new delivery may have changed it since): else stale
  const amount = e.state === 'ambiguous' ? null : e.amountPaise
  if (e.state !== req.expectedState || amount !== req.expectedAmountPaise || (str(e.deliveryKey) ?? null) !== req.expectedDeliveryKey) b.push('stale_reservation')
  // a WS4-B confirmation running on this dispute owns its money decision: no resolution under it (serialization)
  const lr = rec(d.lossResume)
  if (lr.state === 'authorized' || lr.state === 'executing') b.push('confirmation_in_progress')
  // the BASIS must be supported by the records
  const row = input.row
  const appliedPartial = !!row && partialLossDisputeIds(row).includes(input.disputeId)
  const appliedFull = d.lossApplied === true && rec(d.loss).kind !== 'partial' && row?.status === 'disputed'
  const applied = appliedPartial || appliedFull || d.lossApplied === true
  if (req.basis === 'superseded_by_applied_loss') {
    if (!(appliedPartial || appliedFull)) b.push('loss_not_applied')
  } else {
    if (applied) b.push('loss_applied_use_superseded_basis')
    if (req.basis === 'chargeback_reversed') {
      if (!Object.keys(rec(rec(d.events).payment_dispute_won)).length) b.push('no_signed_won_evidence')
      if (!req.evidenceUrl) b.push('evidence_link_required')
    }
    if (req.basis === 'evidence_recorded_in_error') {
      if (!req.evidenceUrl) b.push('evidence_link_required')
      if (!req.justification || req.justification.length < ERROR_JUSTIFICATION_MIN) b.push('justification_required')
    }
  }
  return [...new Set(b)]
}

export const RESOLVE_BLOCKER_LABEL: Record<string, string> = {
  not_found: 'No such dispute.',
  no_reservation: 'This dispute holds no chargeback reservation on its payment.',
  already_resolved: 'This reservation was already resolved.',
  reservation_unreadable: 'The reservation is unreadable — it must be inspected; it stays fail-closed.',
  stale_reservation: 'The reservation changed since it was shown (state, amount or recording delivery) — reload and check again.',
  confirmation_in_progress: 'A loss confirmation is running on this dispute — wait for it to finish.',
  loss_not_applied: 'The loss is not applied — a reservation is only superseded by an applied loss.',
  loss_applied_use_superseded_basis: 'The loss is applied — resolve it as superseded by the applied loss.',
  no_signed_won_evidence: 'No signed WON is recorded for this dispute — a reversed chargeback must be evidenced by the gateway.',
  evidence_link_required: 'An evidence link (the Razorpay Dashboard / correspondence) is required for this basis.',
  justification_required: `A written justification of at least ${ERROR_JUSTIFICATION_MIN} characters is required for this basis.`,
}
export const resolveBlockerLabel = (c: string) => RESOLVE_BLOCKER_LABEL[c] ?? c
