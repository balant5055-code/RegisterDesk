// F-01 · the APPROVAL HOLD on a registration's settlement transaction — PURE (no Firestore, no network).
//
// A paid registration awaiting organizer approval (registration.status 'pending', manual confirmation
// mode) is credited to the organizer's PENDING bucket like any other, but its ledger row is NOT releasable
// until the registration is approved:
//   platformTransactions/ptx_{registrationId}.releaseStatus = 'held' + approvalHold { registrationId, heldAt }
//
// ═══ WHY A SEPARATE FIELD (not releaseHold) ═══════════════════════════════════
// `releaseHold` belongs to the refund review: partial-refund paths overwrite it, and the Super Admin lift
// deletes it and returns the row to 'pending'. An approval reason stored there could be erased or lifted.
// `approvalHold` is written by the credit (and, for rows credited before F-01, by the release job) and is
// removed ONLY by approveRegistration — in the same transaction that confirms the registration. The two
// holds coexist: the row is releasable only when neither (nor a manual-refund hold) remains.
//
// Unchanged: the settlement clock is paidAt + holdHours (approval does not restart it); a refund of an
// approval-held row reverses it from the pending bucket ('held' ⇒ pending, walletBucketForRelease); a
// registration never approved keeps its funds held — nothing here releases or refunds automatically.

export interface ApprovalHold {
  registrationId: string
  heldAt:         unknown   // FieldValue.serverTimestamp() on write
}

/** The registration status that means "awaiting organizer approval". */
export const AWAITING_APPROVAL_STATUS = 'pending'

/**
 * Is this ledger row a REGISTRATION's own settlement transaction (`ptx_{registrationId}`)? Donations,
 * refund-reversal rows (`parentTransactionId` / negative manual-refund rows, which share sourceType
 * 'registration' but carry their own id) and compensating entries are never approval-held. Licences,
 * service orders, badges and wallet top-ups are not platformTransactions rows at all.
 */
export function isRegistrationSettlementRow(docId: string, row: Record<string, unknown> | null | undefined): row is Record<string, unknown> & { sourceId: string } {
  if (!row) return false
  const sourceId = row.sourceId
  return row.sourceType === 'registration'
    && typeof sourceId === 'string' && sourceId.length > 0
    && docId === `ptx_${sourceId}`
    && row.parentTransactionId === undefined
    && row.entryType === undefined
}

/** Credit time: is the registration awaiting approval (⇒ the new row is written approval-held)? */
export function registrationAwaitsApproval(registration: { exists: boolean; status?: unknown }): boolean {
  return registration.exists && registration.status === AWAITING_APPROVAL_STATUS
}

// ═══ INTEGRITY HOLD — the registration document is MISSING ═══════════════════
// A registration settlement row whose registration cannot be found (event deletion keeps the ledger but
// deletes registrations; a deferred credit can be replayed afterwards; out-of-app deletes) has lost the
// evidence of whether it was ever approved. The payment intent it was paid through still carries the
// approval policy snapshotted at checkout (`approvalMode`, create-order): ONLY a consistent intent saying
// 'auto' proves the registration was confirmed at settlement and keeps ordinary release eligibility.
// Anything else — 'manual', no mode, no intent, an unreadable or conflicting intent — is unverified and
// holds the row: releaseStatus 'held' + integrityHold. Nothing here releases, refunds, reverses or claws
// back; there is deliberately no in-app resolution yet (owner decision), so an integrity hold stays.

export type IntentEvidence =
  | 'intent_auto' | 'intent_manual' | 'intent_approval_mode_missing' | 'intent_approval_mode_unreadable'
  | 'intent_missing' | 'intent_unreadable' | 'intent_identity_mismatch' | 'order_id_missing'

export interface IntegrityHold {
  reason:       'registration_missing'
  detectedAt:   unknown   // FieldValue.serverTimestamp() on write
  detectedBy:   'credit' | 'release'
  /** The approval mode the intent showed ('auto' never holds; null = none / unreadable). */
  approvalMode: 'manual' | 'auto' | null
  evidence:     IntentEvidence
}

/** A Firestore document id that can be read safely (no path separator). */
const isDocId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1500 && !v.includes('/')

/** The payment-intent document id of a ledger row (its gateway order id), or null when it has none usable. */
export function ledgerIntentId(row: Record<string, unknown>): string | null {
  return isDocId(row.gatewayOrderId) ? row.gatewayOrderId : null
}

/**
 * Does the row's payment intent PROVE ordinary release eligibility for a registration that no longer exists?
 * Only an intent that exists, belongs to this registration (and, where both sides record them, this payment and
 * this organizer) and says approvalMode 'auto'. `intent: null` = not read / no usable order id.
 */
export function intentApprovalEvidence(
  row: Record<string, unknown>,
  intent: { exists: boolean; data?: unknown } | null,
): { verdict: 'auto' } | { verdict: 'unverified'; evidence: IntentEvidence; approvalMode: 'manual' | 'auto' | null } {
  const unverified = (evidence: IntentEvidence, approvalMode: 'manual' | 'auto' | null = null) => ({ verdict: 'unverified' as const, evidence, approvalMode })
  if (!ledgerIntentId(row)) return unverified('order_id_missing')
  if (!intent || !intent.exists) return unverified('intent_missing')
  const d = intent.data
  if (!d || typeof d !== 'object' || Array.isArray(d)) return unverified('intent_unreadable')
  const it = d as Record<string, unknown>
  const mode = it.approvalMode === 'auto' || it.approvalMode === 'manual' ? it.approvalMode : null
  const differs = (a: unknown, b: unknown) => typeof a === 'string' && a.length > 0 && typeof b === 'string' && b.length > 0 && a !== b
  if (it.registrationId !== row.sourceId || differs(it.paymentId, row.gatewayPaymentId) || differs(it.organizerUid, row.organizerUid)) {
    return unverified('intent_identity_mismatch', mode)
  }
  if (it.approvalMode === 'auto') return { verdict: 'auto' }
  if (it.approvalMode === 'manual') return unverified('intent_manual', 'manual')
  if (it.approvalMode === undefined || it.approvalMode === null) return unverified('intent_approval_mode_missing')
  return unverified('intent_approval_mode_unreadable')
}

/**
 * Credit time: the integrity hold to write for a registration settlement row whose registration is MISSING
 * (null ⇒ none: not a registration settlement row, the registration exists, or the intent proves 'auto').
 */
export function integrityHoldAtCredit(input: {
  docId: string
  row: Record<string, unknown>
  registrationExists: boolean
  intent: { exists: boolean; data?: unknown } | null
}): Omit<IntegrityHold, 'detectedAt' | 'detectedBy'> | null {
  if (!isRegistrationSettlementRow(input.docId, input.row) || input.registrationExists) return null
  const ev = intentApprovalEvidence(input.row, input.intent)
  return ev.verdict === 'auto' ? null : { reason: 'registration_missing', approvalMode: ev.approvalMode, evidence: ev.evidence }
}

export type ApprovalReleaseDecision =
  | { action: 'release' }
  /** Hold the row for approval (write releaseStatus 'held' + approvalHold, keeping an existing one). */
  | { action: 'hold'; reason: 'approval_hold_present' | 'legacy_awaiting_approval' }
  /** Hold the row for integrity review (write releaseStatus 'held' + integrityHold, keeping an existing one). */
  | { action: 'integrity_hold'; reason: 'integrity_hold_present' | 'registration_missing'; approvalMode: 'manual' | 'auto' | null; evidence: IntentEvidence | null }

/**
 * Release time, on the release transaction's own reads. A row carrying `approvalHold` or `integrityHold` is
 * never released (whatever its releaseStatus says); a registration row whose registration is still awaiting
 * approval (a row credited before F-01) is converted to approval-held; a registration row whose registration
 * is MISSING is released only when its intent proves 'auto' (intentApprovalEvidence), otherwise it is
 * converted to integrity-held. `registration: null` for a registration row = not read ⇒ treated as missing
 * (never as present). Donations and every other row type are decided by the release job exactly as before.
 */
export function decideApprovalAtRelease(input: {
  docId: string
  row: Record<string, unknown>
  registration: { exists: boolean; status?: unknown } | null
  /** The row's payment intent — read only when the registration is missing (null = not read / no order id). */
  intent?: { exists: boolean; data?: unknown } | null
}): ApprovalReleaseDecision {
  if (input.row.approvalHold) return { action: 'hold', reason: 'approval_hold_present' }
  if (input.row.integrityHold) {
    const h = input.row.integrityHold as { approvalMode?: unknown; evidence?: unknown }
    return { action: 'integrity_hold', reason: 'integrity_hold_present',
      approvalMode: h.approvalMode === 'manual' || h.approvalMode === 'auto' ? h.approvalMode : null,
      evidence: typeof h.evidence === 'string' ? h.evidence as IntentEvidence : null }
  }
  if (!isRegistrationSettlementRow(input.docId, input.row)) return { action: 'release' }
  if (input.registration?.exists) {
    return registrationAwaitsApproval(input.registration) ? { action: 'hold', reason: 'legacy_awaiting_approval' } : { action: 'release' }
  }
  const ev = intentApprovalEvidence(input.row, input.intent ?? null)
  return ev.verdict === 'auto'
    ? { action: 'release' }
    : { action: 'integrity_hold', reason: 'registration_missing', approvalMode: ev.approvalMode, evidence: ev.evidence }
}

/** Which holds a HELD, completed settlement row carries (a row can carry several). For reporting only. */
export function heldRowKinds(row: Record<string, unknown>): { refundReview: boolean; awaitingApproval: boolean; integrity: boolean; other: boolean } {
  const refundReview = (row.releaseHold as { reason?: unknown } | undefined)?.reason === 'refund_review'
  const awaitingApproval = !!row.approvalHold
  const integrity = !!row.integrityHold
  return { refundReview, awaitingApproval, integrity, other: !refundReview && !awaitingApproval && !integrity }
}

/**
 * Approval time: what happens to the row's release state when its approval hold is removed. The row
 * returns to 'pending' (the normal T+2 release on the original paidAt) ONLY when it is still a completed
 * row held for nothing else: an open refund review (`releaseHold`), a manual-refund hold or an integrity
 * hold keeps it held (approval never removes an integrity hold).
 * `null` ⇒ no approval hold on the row: nothing to change (an auto-approved / already-approved row, or
 * none written yet — a credit after the approval sees 'confirmed' and writes a normal row).
 */
export function releaseStateOnApproval(row: Record<string, unknown> | null | undefined):
  | null
  | { removeApprovalHold: true; releaseStatus: 'pending' | null } {
  if (!row || !row.approvalHold) return null
  const otherHold = !!row.releaseHold || !!row.manualRefundHold || !!row.integrityHold || !!row.cancellationHold   // F-07
  const backToPending = row.status === 'completed' && row.releaseStatus === 'held' && !otherHold
  return { removeApprovalHold: true, releaseStatus: backToPending ? 'pending' : null }
}

/** A refund-hold lift: the row returns to 'pending' only when neither an approval nor an integrity hold remains on it. */
export function releaseStatusAfterRefundHoldLift(row: Record<string, unknown>): 'pending' | 'held' {
  return row.approvalHold || row.integrityHold || row.cancellationHold ? 'held' : 'pending'   // F-07: a cancellation liability's hold stays too
}
