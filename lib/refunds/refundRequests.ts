// P1 · ORGANIZER REFUND REQUESTS → Super Admin approval. Server-only.
//
// Approved business rules:
//   • an organizer REQUESTS a refund on behalf of an attendee (attendees have no refund portal);
//   • an organizer never initiates a gateway refund; only a Super Admin approves a request and only a
//     Super Admin initiates the gateway refund — through the EXISTING protected registration refund
//     service (app/api/organizer/registrations/[registrationId]/refund, Super Admin only, idempotent:
//     transactional paid → refund_pending claim + reuse of an existing gateway refund);
//   • completion is confirmed by the existing gateway webhook (refund.processed / refund.failed) and the
//     records it writes (registration paymentStatus, registrationRefunds) — never by the approval itself.
//
// This module NEVER calls a payment gateway, never changes a registration's payment state, never debits a
// wallet and never removes a hold. It records requests and reflects the authoritative refund state onto them.
//
// Collections:
//   organizerRefundRequests/{requestId}        — the request (lifecycle below), with its full status history
//   organizerRefundRequestLocks/{registrationId} — at most ONE open request per registration (transactional)
//
// Lifecycle:  pending_review → approved → processing → processed
//                        ↘ rejected            ↘ failed
//   approved    — a Super Admin approved it and the gateway refund is being initiated (or must be retried)
//   processing  — the gateway accepted the refund (refund id linked); not yet confirmed
//   processed   — the gateway CONFIRMED it (a full refund: the registration is 'refunded'; a partial one: its refund
//                 operation is processed — the registration stays paid)
//   failed      — the gateway refused / reported it failed, or the payment was no longer refundable
//
// Amounts (P1-B): the protected gateway service refunds a stated amount — the full charge, a partial, a later
// partial or the final remainder — against the authoritative balance on the payment intent (refundOperations.ts).
// An approval sends EXACTLY the approved amount with the request's own operation key (rr_{requestId}); an
// approval is refused when another refund changed the balance since the request (BALANCE_CHANGED).

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { refundBalance, readOperations, disputeChargebackGross } from '@/lib/refunds/refundOperations'
import { isConfirmedRefundRecord } from '@/lib/refunds/refundPolicy'
import { readProvider } from '@/lib/payments/providers/types'
import { memberRefundPlan } from '@/lib/refunds/memberRefund'

export const REFUND_REQUESTS = 'organizerRefundRequests'
export const REFUND_REQUEST_LOCKS = 'organizerRefundRequestLocks'

export type RefundRequestStatus = 'pending_review' | 'approved' | 'processing' | 'processed' | 'rejected' | 'failed'
export const OPEN_REQUEST_STATUSES: ReadonlySet<RefundRequestStatus> = new Set(['pending_review', 'approved', 'processing'])
export const REFUND_REQUEST_STATUSES: readonly RefundRequestStatus[] = ['pending_review', 'approved', 'processing', 'processed', 'rejected', 'failed']

export type RefundIneligibleReason =
  | 'not_paid' | 'refund_in_progress' | 'already_refunded' | 'no_payment_record' | 'provider_unsupported'
  | 'no_refundable_balance' | 'open_request'
  | 'chargeback_under_review'   // WS4-G — ambiguous verified LOST evidence on this payment: no refund until it is resolved

export const INELIGIBLE_MESSAGES: Record<RefundIneligibleReason, string> = {
  not_paid:              'Only paid registrations can be refunded.',
  refund_in_progress:    'A refund of this registration is already in progress.',
  already_refunded:      'This registration has already been refunded.',
  no_payment_record:     'No payment record was found for this registration.',
  provider_unsupported:  'Refunds for this payment method are not available yet.',
  no_refundable_balance: 'Nothing is left to refund on this payment.',
  open_request:          'A refund request for this registration is already open.',
  chargeback_under_review: 'A chargeback on this payment is under review and its amount is not established — no refund can be requested until it is resolved.',
}

const int = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0)
/** WS4-G — the registration's ORIGINAL settlement row (its confirmed dispute chargeback gross), read by the refundability checks */
const ptxRefOf = (registrationId: string) => adminDb.collection('platformTransactions').doc(`ptx_${registrationId}`)
const rowOf = (snap: FirebaseFirestore.DocumentSnapshot): Record<string, unknown> | null => (snap.exists ? snap.data() as Record<string, unknown> : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export interface Refundability {
  chargedPaise: number
  previouslyRefundedPaise: number
  /** P1-B — refunds of this payment already sent to the gateway and not yet confirmed (reserved; not refundable again) */
  inFlightPaise: number
  /** WS4-G — the gross a dispute holds back: confirmed (settlement row) and pending (verified LOST evidence, not yet confirmed) */
  disputeConfirmedPaise: number
  disputePendingPaise: number
  remainingPaise: number
  paymentId: string | null
  orderId: string | null
  provider: string
  reasons: RefundIneligibleReason[]
}

/** PURE — what can still be refunded on this registration's payment, and why a request is not possible. */
export function computeRefundability(reg: Record<string, unknown> | null, intent: Record<string, unknown> | null, openRequest: boolean, ptx: Record<string, unknown> | null = null): Refundability {
  const charged = int(intent?.amount) || int(reg?.amount)
  // P1-B — the SAME authoritative balance the protected refund service reserves against (lib/refunds/refundOperations)
  // WS4-G — including the gross a dispute holds back (the settlement row + the intent's pending LOST evidence): the display
  // never shows more than the reservation transaction would allow. Informational only — the refund service re-proves it.
  const cb = disputeChargebackGross({ row: ptx, chargedPaise: charged, entries: intent?.disputeChargebacks })
  const bal = refundBalance({ chargedPaise: charged, gatewayRefundsPaise: intent?.gatewayRefundsPaise,
    manualRefundedPaise: (reg?.manualRefunds as { refundedPaise?: unknown } | undefined)?.refundedPaise, operations: intent?.refundOperations,
    disputeRecoveredPaise: cb.confirmedPaise, disputePendingPaise: cb.pendingPaise, disputeBlocked: cb.blocked, disputeFullPending: cb.fullPending })
  const previously = bal.refundedPaise
  const inFlight = bal.inFlightPaise
  const remaining = bal.remainingPaise
  const provider = readProvider(intent?.provider)
  const reasons: RefundIneligibleReason[] = []
  const ps = reg?.paymentStatus
  if (ps === 'refunded') reasons.push('already_refunded')
  else if (ps === 'refund_pending' || (ps === 'paid' && inFlight > 0)) reasons.push('refund_in_progress')
  else if (ps !== 'paid') reasons.push('not_paid')
  if (!intent || !str(intent.paymentId)) reasons.push('no_payment_record')
  else if (provider !== 'razorpay') reasons.push('provider_unsupported')
  if (cb.blocked) reasons.push('chargeback_under_review')
  else if (ps === 'paid' && remaining <= 0) reasons.push('no_refundable_balance')
  if (openRequest) reasons.push('open_request')
  return { chargedPaise: charged, previouslyRefundedPaise: previously, inFlightPaise: inFlight, disputeConfirmedPaise: cb.confirmedPaise, disputePendingPaise: cb.pendingPaise, remainingPaise: remaining,
    paymentId: str(intent?.paymentId), orderId: str(intent?.orderId) ?? str(reg?.paymentOrderId) ?? str(reg?.razorpayOrderId), provider, reasons }
}

/**
 * PURE — can this amount be sent to the protected gateway refund service? P1-B: any positive amount up to what was
 * left when it was requested (full, partial, a later partial, the final remainder). Approval re-checks the live balance.
 */
export function gatewayApprovable(r: { requestedPaise: number; chargedPaise: number; previouslyRefundedPaise: number }): boolean {
  return r.chargedPaise > 0 && r.requestedPaise > 0 && r.requestedPaise <= r.chargedPaise - r.previouslyRefundedPaise
}

/** P1-B — the refund operation id of a request: deterministic, so a retry resumes the SAME gateway refund. */
export const requestOperationId = (requestId: string) => `rr_${requestId}`

const intentQuery = (registrationId: string) => adminDb.collection('paymentIntents').where('registrationId', '==', registrationId).limit(1)

/** The registration's pass "Refundable — allow refund requests" setting, for CONTEXT only (it gates nothing here). */
async function passRefundableSetting(reg: Record<string, unknown>): Promise<boolean | null> {
  const slug = str(reg.eventSlug), passId = str(reg.passId)
  if (!slug || !passId) return null
  const ev = await adminDb.doc(`events/${slug}`).get().catch(() => null)
  const passes = ((ev?.get('pricing') as { passes?: Array<Record<string, unknown>> } | undefined)?.passes) ?? []
  const p = passes.find(x => x.id === passId)
  const v = (p?.advancedSettings as { refundable?: unknown } | undefined)?.refundable
  return typeof v === 'boolean' ? v : null
}

export interface RefundRequestView {
  requestId: string; registrationId: string; organizerUid: string; eventSlug: string | null; eventName: string | null
  attendeeName: string | null; attendeeEmail: string | null; paymentId: string | null; orderId: string | null
  chargedPaise: number; previouslyRefundedPaise: number; requestedPaise: number; refundType: 'full' | 'partial'
  reason: string; status: RefundRequestStatus; requestedBy: string; createdAt: string | null
  reviewedBy: string | null; reviewReason: string | null; reviewedAt: string | null
  approvedPaise: number | null; gatewayRefundId: string | null; processingAt: string | null; completedAt: string | null
  failedAt: string | null; failureReason: string | null; gatewayApprovable: boolean; passRefundable: boolean | null
  history: Array<{ status: string; atMs: number; by: string | null; note: string | null }>
}

const iso = (v: unknown): string | null => {
  if (v && typeof (v as { toDate?: () => Date }).toDate === 'function') return (v as { toDate: () => Date }).toDate().toISOString()
  return typeof v === 'number' ? new Date(v).toISOString() : null
}

export function toRefundRequestView(id: string, d: Record<string, unknown>): RefundRequestView {
  const requested = int(d.requestedPaise), charged = int(d.chargedPaise), previously = int(d.previouslyRefundedPaise)
  return {
    requestId: id, registrationId: String(d.registrationId ?? ''), organizerUid: String(d.organizerUid ?? ''),
    eventSlug: str(d.eventSlug), eventName: str(d.eventName), attendeeName: str(d.attendeeName), attendeeEmail: str(d.attendeeEmail),
    paymentId: str(d.paymentId), orderId: str(d.orderId), chargedPaise: charged, previouslyRefundedPaise: previously, requestedPaise: requested,
    refundType: d.refundType === 'partial' ? 'partial' : 'full', reason: String(d.reason ?? ''), status: (d.status as RefundRequestStatus) ?? 'pending_review',
    requestedBy: String(d.requestedBy ?? ''), createdAt: iso(d.createdAt) ?? iso(d.createdAtMs),
    reviewedBy: str(d.reviewedBy), reviewReason: str(d.reviewReason), reviewedAt: iso(d.reviewedAt),
    approvedPaise: typeof d.approvedPaise === 'number' ? d.approvedPaise : null, gatewayRefundId: str(d.gatewayRefundId),
    processingAt: iso(d.processingAt), completedAt: iso(d.completedAt), failedAt: iso(d.failedAt), failureReason: str(d.failureReason),
    gatewayApprovable: gatewayApprovable({ requestedPaise: requested, chargedPaise: charged, previouslyRefundedPaise: previously }),
    passRefundable: typeof d.passRefundable === 'boolean' ? d.passRefundable : null,
    history: Array.isArray(d.history) ? (d.history as Array<Record<string, unknown>>).map(h => ({
      status: String(h.status ?? ''), atMs: typeof h.atMs === 'number' ? h.atMs : 0, by: str(h.by), note: str(h.note),
    })) : [],
  }
}

const historyEntry = (status: RefundRequestStatus, by: string | null, note: string | null) => ({ status, atMs: Date.now(), by, note })

// ─── Organizer: eligibility + create ───────────────────────────────────────────────────────────

/** READ — the organizer's view: eligibility (server-computed) and the request history of one registration. */
export async function readRefundRequestContext(registrationId: string, workspaceUid: string) {
  const regSnap = await adminDb.collection('registrations').doc(registrationId).get()
  if (!regSnap.exists) return { ok: false as const, status: 404, error: 'Registration not found' }
  const reg = regSnap.data() as Record<string, unknown>
  if (reg.organizerUid !== workspaceUid) return { ok: false as const, status: 403, error: 'Forbidden' }
  // reflect any gateway outcome onto open requests first (idempotent, read-mostly)
  await syncRefundRequestsForRegistration(registrationId).catch(() => undefined)
  const [intentSnap, lockSnap, history, passRefundable] = await Promise.all([
    intentQuery(registrationId).get(), adminDb.doc(`${REFUND_REQUEST_LOCKS}/${registrationId}`).get(),
    adminDb.collection(REFUND_REQUESTS).where('registrationId', '==', registrationId).orderBy('createdAtMs', 'desc').limit(20).get(),
    passRefundableSetting(reg),
  ])
  const intent = intentSnap.empty ? null : intentSnap.docs[0].data() as Record<string, unknown>
  const r = computeRefundability(reg, intent, lockSnap.exists, rowOf(await ptxRefOf(registrationId).get()))
  const attendee = (reg.attendee ?? {}) as { name?: unknown; email?: unknown }
  return {
    ok: true as const,
    eligibility: {
      eligible: r.reasons.length === 0, reasons: r.reasons, messages: r.reasons.map(x => INELIGIBLE_MESSAGES[x]),
      chargedPaise: r.chargedPaise, previouslyRefundedPaise: r.previouslyRefundedPaise, remainingPaise: r.remainingPaise,
      attendeeName: str(attendee.name), registrationRef: str(reg.ticketCode) ?? registrationId, eventName: str(reg.eventName),
      passRefundable, inFlightPaise: r.inFlightPaise,
      // P1-B — full and partial refunds are both supported by the protected gateway refund service
      fullRefundOnly: false,
    },
    requests: history.docs.map(d => toRefundRequestView(d.id, d.data())),
  }
}

export type CreateRefundRequestResult =
  | { ok: true; duplicate: boolean; request: RefundRequestView }
  | { ok: false; status: number; code: string; error: string }

/**
 * ORGANIZER — record a refund request (transaction: the lock, the registration, its payment intent).
 * Nothing about money changes. Idempotent by `requestKey`: the same key returns the same open request.
 */
export async function createRefundRequest(input: {
  registrationId: string; workspaceUid: string; callerUid: string; amountPaise: unknown; reason: string; requestKey: string
  /**
   * Team Registration 2.0 · Phase 10 — a request for ONE CANCELLED MEMBER's place. The amount is then NOT taken from
   * the caller: it is computed here, in the transaction, from the booking and its payment (lib/refunds/memberRefund),
   * and refused when the records do not establish it. The request is linked to the member, at most one standing
   * request per member. Everything else (lock, balance, review, gateway) is the ordinary request flow.
   */
  member?: { memberId: string }
}): Promise<CreateRefundRequestResult> {
  const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error })
  if (!input.member && (!Number.isSafeInteger(input.amountPaise) || (input.amountPaise as number) <= 0)) return fail(400, 'INVALID_AMOUNT', 'Enter a refund amount greater than zero.')
  let amount = input.member ? 0 : input.amountPaise as number
  const memberRef = input.member ? adminDb.collection('registrationMembers').doc(input.member.memberId) : null
  const regRef = adminDb.collection('registrations').doc(input.registrationId)
  const lockRef = adminDb.doc(`${REFUND_REQUEST_LOCKS}/${input.registrationId}`)
  const pre = await regRef.get()
  const passRefundable = pre.exists ? await passRefundableSetting(pre.data() as Record<string, unknown>) : null
  return adminDb.runTransaction<CreateRefundRequestResult>(async tx => {
    const [regSnap, lockSnap, intentSnap] = await Promise.all([tx.get(regRef), tx.get(lockRef), tx.get(intentQuery(input.registrationId))])
    if (!regSnap.exists) return fail(404, 'NOT_FOUND', 'Registration not found')
    const reg = regSnap.data() as Record<string, unknown>
    if (reg.organizerUid !== input.workspaceUid) return fail(403, 'FORBIDDEN', 'Forbidden')
    // Phase 10 — the member (read phase): this booking's, cancelled, not replaced, no standing refund of its own.
    const memberSnap = memberRef ? await tx.get(memberRef) : null
    const member = memberSnap?.exists ? memberSnap.data() as Record<string, unknown> : null
    const priorId = (member?.memberRefund as { requestId?: unknown } | undefined)?.requestId
    const priorSnap = typeof priorId === 'string' ? await tx.get(adminDb.doc(`${REFUND_REQUESTS}/${priorId}`)) : null
    // Final-audit H4 — every request of this booking (read phase), to tell refunds made FOR MEMBERS from any other.
    const bookingRequests = input.member ? await tx.get(adminDb.collection(REFUND_REQUESTS).where('registrationId', '==', input.registrationId)) : null
    if (lockSnap.exists) {
      const openId = String(lockSnap.get('requestId') ?? '')
      const openSnap = openId ? await tx.get(adminDb.doc(`${REFUND_REQUESTS}/${openId}`)) : null
      if (openSnap?.exists && openSnap.get('requestKey') === input.requestKey) {
        return { ok: true, duplicate: true, request: toRefundRequestView(openSnap.id, openSnap.data()!) }
      }
      return fail(409, 'OPEN_REQUEST', INELIGIBLE_MESSAGES.open_request)
    }
    const intent = intentSnap.empty ? null : intentSnap.docs[0].data() as Record<string, unknown>
    const r = computeRefundability(reg, intent, false, rowOf(await tx.get(ptxRefOf(input.registrationId))))
    if (input.member) {
      if (!member || member.registrationId !== input.registrationId || member.organizerUid !== input.workspaceUid) return fail(404, 'MEMBER_NOT_FOUND', 'Member not found.')
      if (member.status === 'replaced') return fail(409, 'MEMBER_REPLACED', 'This member’s place was given to a replacement, so it is still in use and cannot be refunded.')
      if (member.status !== 'cancelled') return fail(409, 'MEMBER_NOT_CANCELLED', 'Cancel the member before requesting a refund for their place.')
      const priorStatus = priorSnap?.exists ? String(priorSnap.get('status')) : null
      if (priorStatus && (OPEN_REQUEST_STATUSES.has(priorStatus as RefundRequestStatus) || priorStatus === 'processed')) {
        return fail(409, 'MEMBER_ALREADY_REFUNDED', 'A refund has already been requested for this member.')
      }
      const plan = memberRefundPlan(reg, intent)
      if (!plan.ok) return fail(409, plan.code, plan.error)
      amount = plan.amountPaise
      // Final-audit H4 — money already refunded on this payment that is NOT a processed member-place refund (a
      // booking-level partial refund, a manual refund, one made outside RegisterDesk) cannot be attributed to any
      // member, so a member's place might already have been paid back. Refused — never a second refund of a place.
      const memberRefunded = (bookingRequests?.docs ?? [])
        .map(d => d.data() as Record<string, unknown>)
        .filter(d => typeof d.memberId === 'string' && d.status === 'processed')
        .reduce((s, d) => s + int(typeof d.approvedPaise === 'number' ? d.approvedPaise : d.requestedPaise), 0)
      if (r.previouslyRefundedPaise > memberRefunded || r.inFlightPaise > 0) {
        return fail(409, 'BOOKING_REFUND_NOT_ATTRIBUTED',
          'Part of this payment has already been refunded (or is being refunded) without being linked to a team member, so a member’s place cannot be refunded on its own. Refund it through the booking instead.')
      }
      // The team lead can never be cancelled, so a member's place is never the whole remaining payment: a request that
      // would empty it (and mark the booking fully refunded while the lead is still active) is refused.
      if (amount >= r.remainingPaise) {
        return fail(409, 'MEMBER_REFUND_WOULD_EMPTY_BOOKING', 'This refund would use up everything left on the payment while the team lead is still registered. Refund it through the booking instead.')
      }
    }
    if (r.reasons.length) return fail(409, r.reasons[0].toUpperCase(), INELIGIBLE_MESSAGES[r.reasons[0]])
    if (amount > r.remainingPaise) return fail(422, 'AMOUNT_EXCEEDS_REFUNDABLE', 'The amount is more than what is left to refund on this payment.')
    const ref = adminDb.collection(REFUND_REQUESTS).doc()
    const attendee = (reg.attendee ?? {}) as { name?: unknown; email?: unknown }
    const nowMs = Date.now()
    const doc = {
      requestId: ref.id, registrationId: input.registrationId, organizerUid: input.workspaceUid,
      eventSlug: str(reg.eventSlug), eventName: str(reg.eventName),
      attendeeName: str(attendee.name), attendeeNameLower: str(attendee.name)?.toLowerCase() ?? null,
      attendeeEmail: str(attendee.email), attendeeEmailLower: str(attendee.email)?.toLowerCase() ?? null,
      registrationRef: str(reg.ticketCode) ?? input.registrationId,
      paymentId: r.paymentId, orderId: r.orderId, provider: r.provider,
      chargedPaise: r.chargedPaise, previouslyRefundedPaise: r.previouslyRefundedPaise, remainingAtRequestPaise: r.remainingPaise,
      requestedPaise: amount, refundType: amount === r.chargedPaise && r.previouslyRefundedPaise === 0 ? 'full' : 'partial',
      reason: input.reason, requestKey: input.requestKey, requestedBy: input.callerUid, passRefundable,
      // Phase 10 — a member's place (absent on every booking-level request).
      ...(input.member && member ? { memberId: input.member.memberId, memberName: String(member.name ?? ''), memberIndex: Number(member.memberIndex ?? 0) } : {}),
      status: 'pending_review' as RefundRequestStatus, history: [historyEntry('pending_review', input.callerUid, null)],
      reviewedBy: null, reviewReason: null, reviewedAt: null, approvedPaise: null, gatewayRefundId: null,
      processingAt: null, completedAt: null, failedAt: null, failureReason: null,
      createdAt: FieldValue.serverTimestamp(), createdAtMs: nowMs, updatedAt: FieldValue.serverTimestamp(),
    }
    tx.create(ref, doc)
    tx.create(lockRef, { requestId: ref.id, registrationId: input.registrationId, createdAt: FieldValue.serverTimestamp() })
    if (memberRef && input.member) {
      tx.update(memberRef, { memberRefund: { requestId: ref.id, amountPaise: amount, requestedAt: FieldValue.serverTimestamp(), requestedBy: input.callerUid }, updatedAt: FieldValue.serverTimestamp() })
    }
    stageAdminAudit(tx, {
      adminUid: input.callerUid, actorRole: 'organizer', action: 'registration.refund_request_created', entityType: 'registration',
      entityId: input.registrationId, reason: input.reason, after: { status: 'pending_review', requestedPaise: amount },
      metadata: { requestId: ref.id, organizerUid: input.workspaceUid, requestedPaise: amount, chargedPaise: r.chargedPaise, previouslyRefundedPaise: r.previouslyRefundedPaise, ...(input.member ? { memberId: input.member.memberId } : {}) },
      correlation: { registrationId: input.registrationId, organizerUid: input.workspaceUid, eventId: str(reg.eventSlug) ?? undefined },
    })
    return { ok: true, duplicate: false, request: toRefundRequestView(ref.id, { ...doc, createdAt: Timestamp.fromMillis(nowMs) }) }
  })
}

// ─── Super Admin: review ───────────────────────────────────────────────────────────────────────

export type ReviewResult =
  | { ok: true; request: RefundRequestView }
  | { ok: false; status: number; code: string; error: string }

/** SUPER ADMIN — reject a pending request (transaction + audit). Payment and registration are untouched. */
export async function rejectRefundRequest(requestId: string, adminUid: string, reason: string): Promise<ReviewResult> {
  const ref = adminDb.doc(`${REFUND_REQUESTS}/${requestId}`)
  return adminDb.runTransaction<ReviewResult>(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Refund request not found.' }
    const d = snap.data()!
    if (d.status !== 'pending_review') return { ok: false, status: 409, code: 'ALREADY_REVIEWED', error: `This request is already ${String(d.status)}.` }
    const lockRef = adminDb.doc(`${REFUND_REQUEST_LOCKS}/${String(d.registrationId)}`)
    const lock = await tx.get(lockRef)
    const patch = {
      status: 'rejected', reviewedBy: adminUid, reviewReason: reason, reviewedAt: FieldValue.serverTimestamp(),
      history: FieldValue.arrayUnion(historyEntry('rejected', adminUid, reason)), updatedAt: FieldValue.serverTimestamp(),
    }
    tx.update(ref, patch)
    if (lock.exists && lock.get('requestId') === requestId) tx.delete(lockRef)
    stageAdminAudit(tx, {
      adminUid, actorRole: 'super_admin', action: 'registration.refund_request_rejected', entityType: 'registration',
      entityId: String(d.registrationId), reason, before: { status: 'pending_review' }, after: { status: 'rejected' },
      metadata: { requestId, requestedPaise: d.requestedPaise, organizerUid: d.organizerUid },
      correlation: { registrationId: String(d.registrationId), organizerUid: String(d.organizerUid ?? '') || undefined },
    })
    return { ok: true, request: toRefundRequestView(requestId, { ...d, status: 'rejected', reviewedBy: adminUid, reviewReason: reason }) }
  })
}

/**
 * SUPER ADMIN — claim a pending request for approval (transaction): re-checks the payment and what is left to
 * refund, refuses what the protected gateway service cannot do, and moves it to 'approved' so a concurrent
 * approval loses. The gateway refund itself is initiated by the caller through the existing service.
 */
export async function claimRefundRequestApproval(requestId: string, adminUid: string, reason: string): Promise<ReviewResult> {
  const ref = adminDb.doc(`${REFUND_REQUESTS}/${requestId}`)
  return adminDb.runTransaction<ReviewResult>(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Refund request not found.' }
    const d = snap.data()!
    if (d.status !== 'pending_review') return { ok: false, status: 409, code: 'ALREADY_REVIEWED', error: `This request is already ${String(d.status)}.` }
    const regId = String(d.registrationId)
    const [regSnap, intentSnap] = await Promise.all([tx.get(adminDb.collection('registrations').doc(regId)), tx.get(intentQuery(regId))])
    const reg = regSnap.exists ? regSnap.data() as Record<string, unknown> : null
    const intent = intentSnap.empty ? null : intentSnap.docs[0].data() as Record<string, unknown>
    const r = computeRefundability(reg, intent, false, rowOf(await tx.get(ptxRefOf(regId))))
    if (!reg) return { ok: false, status: 409, code: 'REGISTRATION_MISSING', error: 'The registration no longer exists.' }
    if (reg.organizerUid !== d.organizerUid) return { ok: false, status: 409, code: 'OWNER_CHANGED', error: 'The registration belongs to another organizer.' }
    if (r.reasons.length) return { ok: false, status: 409, code: r.reasons[0].toUpperCase(), error: INELIGIBLE_MESSAGES[r.reasons[0]] }
    const requested = int(d.requestedPaise)
    // P1-B — the gateway refund service refuses a payment with a manual refund (the manual workflow owns the rest)
    if (int((reg.manualRefunds as { refundedPaise?: unknown } | undefined)?.refundedPaise) > 0) {
      return { ok: false, status: 409, code: 'MANUAL_REFUND_PRESENT', error: 'Part of this payment was refunded manually; the remainder must go through the manual refund workflow.' }
    }
    // P1-B — another refund changed the balance since the organizer asked: the request is no longer what was reviewed
    if (r.previouslyRefundedPaise !== int(d.previouslyRefundedPaise) || r.inFlightPaise > 0) {
      return { ok: false, status: 409, code: 'BALANCE_CHANGED',
        error: 'Another refund changed what is left on this payment since the request. Reject it, and ask the organizer for a new request if one is still due.' }
    }
    if (requested > r.remainingPaise) return { ok: false, status: 409, code: 'AMOUNT_EXCEEDS_REFUNDABLE', error: 'The requested amount is more than what is left to refund now.' }
    if (!gatewayApprovable({ requestedPaise: requested, chargedPaise: r.chargedPaise, previouslyRefundedPaise: r.previouslyRefundedPaise })) {
      return { ok: false, status: 409, code: 'AMOUNT_NOT_REFUNDABLE', error: 'This amount cannot be refunded through the gateway.' }
    }
    tx.update(ref, {
      status: 'approved', reviewedBy: adminUid, reviewReason: reason, reviewedAt: FieldValue.serverTimestamp(), approvedPaise: requested,
      history: FieldValue.arrayUnion(historyEntry('approved', adminUid, reason)), updatedAt: FieldValue.serverTimestamp(),
    })
    stageAdminAudit(tx, {
      adminUid, actorRole: 'super_admin', action: 'registration.refund_request_approved', entityType: 'registration',
      entityId: regId, reason, before: { status: 'pending_review' }, after: { status: 'approved', approvedPaise: requested },
      metadata: { requestId, approvedPaise: requested, chargedPaise: r.chargedPaise, organizerUid: d.organizerUid, paymentId: r.paymentId },
      correlation: { registrationId: regId, organizerUid: String(d.organizerUid ?? '') || undefined, paymentId: r.paymentId ?? undefined, orderId: r.orderId ?? undefined },
    })
    return { ok: true, request: toRefundRequestView(requestId, { ...d, status: 'approved', reviewedBy: adminUid, reviewReason: reason, approvedPaise: requested }) }
  })
}

/**
 * SUPER ADMIN — withdraw an approval whose gateway refund never started (e.g. the registration was claimed by
 * another workflow, or the outcome stayed unknown): only while the registration is still 'paid', no gateway
 * refund is linked and no new refund has been counted on the payment since the request. Ends as 'failed'.
 */
export async function withdrawRefundRequestApproval(requestId: string, adminUid: string, reason: string): Promise<ReviewResult> {
  const ref = adminDb.doc(`${REFUND_REQUESTS}/${requestId}`)
  return adminDb.runTransaction<ReviewResult>(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Refund request not found.' }
    const d = snap.data()!
    if (d.status !== 'approved') return { ok: false, status: 409, code: 'NOT_APPROVED', error: `Only an approved request whose refund has not started can be withdrawn (it is ${String(d.status)}).` }
    if (str(d.gatewayRefundId)) return { ok: false, status: 409, code: 'REFUND_LINKED', error: 'A gateway refund is linked to this request; it cannot be withdrawn.' }
    const regId = String(d.registrationId)
    const lockRef = adminDb.doc(`${REFUND_REQUEST_LOCKS}/${regId}`)
    const [regSnap, intentSnap, lock] = await Promise.all([tx.get(adminDb.collection('registrations').doc(regId)), tx.get(intentQuery(regId)), tx.get(lockRef)])
    const reg = regSnap.exists ? regSnap.data() as Record<string, unknown> : null
    const intent = intentSnap.empty ? null : intentSnap.docs[0].data() as Record<string, unknown>
    if (reg?.paymentStatus !== 'paid') return { ok: false, status: 409, code: 'REFUND_MAY_HAVE_STARTED', error: 'The registration is no longer simply paid — a refund may be in progress. Refresh to reconcile instead.' }
    // P1-B — this request's own refund operation is still reserved (its gateway outcome is unknown): never withdrawn blind
    const ownOp = readOperations(intent?.refundOperations).find(o => o.operationId === requestOperationId(requestId))
    if (ownOp && ownOp.status !== 'failed') return { ok: false, status: 409, code: 'REFUND_MAY_HAVE_STARTED', error: 'This request\'s refund may have reached the gateway. Retry or Refresh to reconcile instead.' }
    const now = computeRefundability(reg, intent, false)
    if (now.previouslyRefundedPaise !== int(d.previouslyRefundedPaise)) return { ok: false, status: 409, code: 'REFUND_MAY_HAVE_STARTED', error: 'A refund was counted on this payment after the request. Refresh to reconcile instead.' }
    const why = `Approval withdrawn: ${reason}`
    tx.update(ref, {
      status: 'failed', failureReason: why, failedAt: FieldValue.serverTimestamp(),
      history: FieldValue.arrayUnion(historyEntry('failed', adminUid, why)), updatedAt: FieldValue.serverTimestamp(),
    })
    if (lock.exists && lock.get('requestId') === requestId) tx.delete(lockRef)
    stageAdminAudit(tx, {
      adminUid, actorRole: 'super_admin', action: 'registration.refund_request_outcome', entityType: 'registration',
      entityId: regId, reason, before: { status: 'approved' }, after: { status: 'failed' },
      metadata: { requestId, outcome: 'approval_withdrawn' },
      correlation: { registrationId: regId, organizerUid: String(d.organizerUid ?? '') || undefined },
    })
    return { ok: true, request: toRefundRequestView(requestId, { ...d, status: 'failed', failureReason: why }) }
  })
}

/** Record what the gateway service answered for an approved request (never moves money). */
export async function recordApprovalOutcome(requestId: string, outcome:
  | { kind: 'accepted'; refundId: string | null; pending: boolean }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown' }): Promise<void> {
  const ref = adminDb.doc(`${REFUND_REQUESTS}/${requestId}`)
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return
    const d = snap.data()!
    if (d.status !== 'approved' && d.status !== 'processing') return     // a webhook / sync already concluded it
    if (outcome.kind === 'accepted') {
      tx.update(ref, {
        status: 'processing', ...(outcome.refundId ? { gatewayRefundId: outcome.refundId } : {}), processingAt: FieldValue.serverTimestamp(),
        history: FieldValue.arrayUnion(historyEntry('processing', 'system', outcome.refundId)), updatedAt: FieldValue.serverTimestamp(),
      })
    } else if (outcome.kind === 'failed') {
      const lockRef = adminDb.doc(`${REFUND_REQUEST_LOCKS}/${String(d.registrationId)}`)
      const lock = await tx.get(lockRef)
      tx.update(ref, {
        status: 'failed', failureReason: outcome.reason, failedAt: FieldValue.serverTimestamp(),
        history: FieldValue.arrayUnion(historyEntry('failed', 'system', outcome.reason)), updatedAt: FieldValue.serverTimestamp(),
      })
      if (lock.exists && lock.get('requestId') === requestId) tx.delete(lockRef)
    }
    // 'unknown': leave it 'approved' — syncRefundRequest reconciles it from the registration / refund evidence
  })
  await syncRefundRequest(requestId).catch(() => undefined)
}

// ─── Reconciliation from authoritative records (approval crash, webhook, reads) ───────────────────

/**
 * Reflect the AUTHORITATIVE refund state onto an open (approved / processing) request — idempotent. Sources:
 * the registration (paymentStatus / refundId — finalized only on gateway evidence) and registrationRefunds
 * (keyed by the gateway refund id). Recovers a request whose status update was lost after the gateway call.
 */
export async function syncRefundRequest(requestId: string): Promise<RefundRequestStatus | null> {
  const ref = adminDb.doc(`${REFUND_REQUESTS}/${requestId}`)
  const pre = await ref.get()
  if (!pre.exists) return null
  const regId = String(pre.get('registrationId') ?? '')
  const known = str(pre.get('gatewayRefundId'))
  // the refund record: the linked one, else the newest one of this registration that did not fail
  let recordId = known
  if (!recordId && regId) {
    const recs = await adminDb.collection('registrationRefunds').where('registrationId', '==', regId).limit(20).get().catch(() => null)
    const live = (recs?.docs ?? []).filter(x => x.get('status') !== 'failed')
    live.sort((a, b) => ((b.get('createdAt') as Timestamp | undefined)?.toMillis?.() ?? 0) - ((a.get('createdAt') as Timestamp | undefined)?.toMillis?.() ?? 0))
    recordId = live[0]?.id ?? null
  }
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return null
    const d = snap.data()!
    const status = d.status as RefundRequestStatus
    if (status !== 'approved' && status !== 'processing') return status
    const [regSnap, recSnap] = await Promise.all([
      tx.get(adminDb.collection('registrations').doc(regId)),
      recordId ? tx.get(adminDb.doc(`registrationRefunds/${recordId}`)) : Promise.resolve(null),
    ])
    const reg = regSnap.exists ? regSnap.data() as Record<string, unknown> : null
    const rec = recSnap?.exists ? recSnap.data() as Record<string, unknown> : null
    const lockRef = adminDb.doc(`${REFUND_REQUEST_LOCKS}/${regId}`)
    const orderId = str(d.orderId)
    const [lock, intentSnap] = await Promise.all([tx.get(lockRef), orderId ? tx.get(adminDb.doc(`paymentIntents/${orderId}`)) : Promise.resolve(null)])
    const close = () => { if (lock.exists && lock.get('requestId') === requestId) tx.delete(lockRef) }
    // P1-B — the request's OWN refund operation (the protected service's in-flight ledger) decides first: a partial
    // refund leaves the registration paid, so only the operation says whether the gateway confirmed it.
    const op = readOperations(intentSnap?.get('refundOperations')).find(o => o.operationId === requestOperationId(requestId))
    if (op?.kind === 'partial') {
      if (op.status === 'processed') {
        tx.update(ref, {
          status: 'processed', gatewayRefundId: op.refundId, completedAt: FieldValue.serverTimestamp(),
          history: FieldValue.arrayUnion(historyEntry('processed', 'gateway', op.refundId)), updatedAt: FieldValue.serverTimestamp(),
        })
        close()
        return 'processed'
      }
      if (op.status === 'failed') {
        const why = op.failureReason ? `The refund did not go through (${op.failureReason}).` : 'The refund did not go through.'
        tx.update(ref, {
          status: 'failed', ...(op.refundId ? { gatewayRefundId: op.refundId } : {}), failureReason: why, failedAt: FieldValue.serverTimestamp(),
          history: FieldValue.arrayUnion(historyEntry('failed', 'gateway', why)), updatedAt: FieldValue.serverTimestamp(),
        })
        close()
        return 'failed'
      }
      if (op.refundId && (status === 'approved' || !known)) {
        tx.update(ref, {
          status: 'processing', gatewayRefundId: op.refundId, processingAt: d.processingAt ?? FieldValue.serverTimestamp(),
          ...(status === 'approved' ? { history: FieldValue.arrayUnion(historyEntry('processing', 'gateway', op.refundId)) } : {}),
          updatedAt: FieldValue.serverTimestamp(),
        })
        return 'processing'
      }
      return status
    }
    const regRefundId = str(reg?.refundId)
    if (reg?.paymentStatus === 'refunded' && (!known || !regRefundId || regRefundId === known)) {
      tx.update(ref, {
        status: 'processed', gatewayRefundId: regRefundId ?? known ?? recordId ?? null, completedAt: reg.refundedAt ?? FieldValue.serverTimestamp(),
        history: FieldValue.arrayUnion(historyEntry('processed', 'gateway', regRefundId ?? known ?? null)), updatedAt: FieldValue.serverTimestamp(),
      })
      close()
      return 'processed'
    }
    if (rec && rec.status === 'failed' && (known ? recordId === known : true) && reg?.paymentStatus !== 'refund_pending') {
      const why = str(rec.failureReason) ?? 'The gateway reported the refund as failed.'
      tx.update(ref, {
        status: 'failed', gatewayRefundId: recordId, failureReason: why, failedAt: FieldValue.serverTimestamp(),
        history: FieldValue.arrayUnion(historyEntry('failed', 'gateway', why)), updatedAt: FieldValue.serverTimestamp(),
      })
      close()
      return 'failed'
    }
    if (rec && rec.status === 'failed' && reg?.paymentStatus === 'refund_pending') {
      // refund.failed while the registration still carries its claim: the existing refund review handles it; the
      // request shows the failure and stays open (the registration is not refundable again until it is reviewed)
      const why = str(rec.failureReason) ?? 'The gateway reported the refund as failed; it is under review.'
      if (d.failureReason !== why) tx.update(ref, { failureReason: why, updatedAt: FieldValue.serverTimestamp() })
      return status
    }
    // a MANUAL refund's claim is another workflow's, never this request's gateway refund
    const manualClaim = (reg?.refundClaim as { kind?: unknown } | undefined)?.kind === 'manual'
    if (reg?.paymentStatus === 'refund_pending' && !manualClaim && (status === 'approved' || (recordId && !known))) {
      tx.update(ref, {
        status: 'processing', ...(recordId ? { gatewayRefundId: recordId } : {}), processingAt: d.processingAt ?? FieldValue.serverTimestamp(),
        ...(status === 'approved' ? { history: FieldValue.arrayUnion(historyEntry('processing', 'gateway', recordId)) } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      })
      return 'processing'
    }
    return status
  })
}

/** Sync the open request of one registration (no-op when there is none). */
export async function syncRefundRequestsForRegistration(registrationId: string): Promise<void> {
  const lock = await adminDb.doc(`${REFUND_REQUEST_LOCKS}/${registrationId}`).get()
  const id = lock.exists ? str(lock.get('requestId')) : null
  if (id) await syncRefundRequest(id)
}

/** WEBHOOK HOOK — after a refund event was applied: sync the request it belongs to. Never throws. */
export async function syncRefundRequestsForGatewayRefund(ev: { orderId: string | null; refundId: string }): Promise<void> {
  try {
    const linked = await adminDb.collection(REFUND_REQUESTS).where('gatewayRefundId', '==', ev.refundId).limit(5).get()
    for (const d of linked.docs) await syncRefundRequest(d.id)
    if (ev.orderId) {
      const intent = await adminDb.doc(`paymentIntents/${ev.orderId}`).get()
      const regId = intent.exists ? str(intent.get('registrationId')) : null
      if (regId) await syncRefundRequestsForRegistration(regId)
    }
  } catch (err) {
    console.error('[refundRequests] webhook sync failed (reads will reconcile):', err instanceof Error ? err.message : err)
  }
}

// ─── Super Admin: list + detail ───────────────────────────────────────────────────────────────

export const SEARCH_FIELDS = { registration: 'registrationId', event: 'eventSlug', organizer: 'organizerUid', attendeeEmail: 'attendeeEmailLower', attendeeName: 'attendeeNameLower' } as const
export type RefundRequestSearchField = keyof typeof SEARCH_FIELDS

export async function listRefundRequests(f: {
  status?: RefundRequestStatus | null; field?: RefundRequestSearchField | null; q?: string | null
  fromMs?: number | null; toMs?: number | null; cursor?: string | null; limit?: number
}) {
  const limit = Math.min(Math.max(f.limit ?? 25, 1), 100)
  let q: FirebaseFirestore.Query = adminDb.collection(REFUND_REQUESTS)
  if (f.status) q = q.where('status', '==', f.status)
  if (f.field && f.q?.trim()) {
    const value = f.field === 'attendeeEmail' || f.field === 'attendeeName' ? f.q.trim().toLowerCase() : f.q.trim()
    q = q.where(SEARCH_FIELDS[f.field], '==', value)
  }
  if (typeof f.fromMs === 'number') q = q.where('createdAtMs', '>=', f.fromMs)
  if (typeof f.toMs === 'number') q = q.where('createdAtMs', '<=', f.toMs)
  q = q.orderBy('createdAtMs', 'desc')
  if (f.cursor) {
    const c = await adminDb.doc(`${REFUND_REQUESTS}/${f.cursor}`).get()
    if (c.exists) q = q.startAfter(c)
  }
  const snap = await q.limit(limit + 1).get()
  const docs = snap.docs.slice(0, limit)
  const pendingReview = await adminDb.collection(REFUND_REQUESTS).where('status', '==', 'pending_review').count().get().then(s => s.data().count, () => -1)
  return { items: docs.map(d => toRefundRequestView(d.id, d.data())), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null, pendingReview }
}

/** Everything a Super Admin needs to decide one request (after reconciling it). READ-ONLY apart from the sync. */
export async function getRefundRequestDetail(requestId: string) {
  await syncRefundRequest(requestId).catch(() => undefined)
  const snap = await adminDb.doc(`${REFUND_REQUESTS}/${requestId}`).get()
  if (!snap.exists) return null
  const d = snap.data()!
  const regId = String(d.registrationId ?? '')
  const [regSnap, intentSnap, refundsSnap, liabilitySnap, ptxSnap, orgSnap, auditSnap] = await Promise.all([
    adminDb.collection('registrations').doc(regId).get(),
    intentQuery(regId).get(),
    adminDb.collection('registrationRefunds').where('registrationId', '==', regId).limit(20).get(),
    adminDb.doc(`registrationCancellationLiabilities/${regId}`).get(),
    adminDb.doc(`platformTransactions/ptx_${regId}`).get(),
    adminDb.doc(`users/${String(d.organizerUid ?? '')}`).get(),
    adminDb.collection('adminAuditLogs').where('entityId', '==', regId).limit(50).get(),
  ])
  const reg = regSnap.exists ? regSnap.data() as Record<string, unknown> : null
  const intent = intentSnap.empty ? null : intentSnap.docs[0].data() as Record<string, unknown>
  const ptx = ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null
  const now = computeRefundability(reg, intent, false, ptx)
  return {
    request: toRefundRequestView(snap.id, d),
    current: { chargedPaise: now.chargedPaise, previouslyRefundedPaise: now.previouslyRefundedPaise, inFlightPaise: now.inFlightPaise, remainingPaise: now.remainingPaise, reasons: now.reasons },
    registration: reg ? { status: str(reg.status), paymentStatus: str(reg.paymentStatus), amountPaise: int(reg.amount) || null, refundId: str(reg.refundId),
      ticketCode: str(reg.ticketCode), passName: str(reg.passName), eventName: str(reg.eventName) } : null,
    payment: { paymentId: now.paymentId, orderId: now.orderId, provider: now.provider, gatewayRefundsPaise: intent?.gatewayRefundsPaise ?? {},
      manualRefundedPaise: int((reg?.manualRefunds as { refundedPaise?: unknown } | undefined)?.refundedPaise) },
    refunds: refundsSnap.docs.map(x => ({ id: x.id, status: str(x.get('status')), amountPaise: int(x.get('amountPaise')), origin: str(x.get('origin')),
      createdAt: iso(x.get('createdAt')), reviewOpen: x.get('reviewOpen') === true,
      // P1 final review — confirmed money out vs a refund the gateway has only accepted (the same rule as every total)
      confirmed: isConfirmedRefundRecord({ status: x.get('status'), origin: x.get('origin'), metadata: x.get('metadata') }) })),
    liability: liabilitySnap.exists ? { status: str(liabilitySnap.get('status')), settlementAtCancellation: str(liabilitySnap.get('settlementAtCancellation')),
      outstandingRefundPaise: int(liabilitySnap.get('outstandingRefundPaise')) } : null,
    settlement: ptx ? { status: str(ptx.status), releaseStatus: str(ptx.releaseStatus), netSettlementPaise: int(ptx.netSettlementPaise),
      holds: ['releaseHold', 'approvalHold', 'integrityHold', 'cancellationHold', 'manualRefundHold'].filter(k => !!ptx[k]).concat(Object.keys((ptx.disputeHolds ?? {}) as object).length ? ['disputeHolds'] : []) } : null,
    organizer: { uid: String(d.organizerUid ?? ''), name: orgSnap.exists ? str(orgSnap.get('name')) : null, email: orgSnap.exists ? str(orgSnap.get('email')) : null },
    audit: auditSnap.docs.map(x => ({ id: x.id, action: str(x.get('action')), adminUid: str(x.get('adminUid')), actorRole: str(x.get('actorRole')),
      reason: str(x.get('reason')), createdAt: iso(x.get('createdAt')) }))
      .filter(a => (a.action ?? '').startsWith('registration.refund')).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  }
}
