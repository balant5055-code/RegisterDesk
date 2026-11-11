// F-07 · Super Admin review and resolution of paid-cancellation liabilities (lib/registrations/cancellationLiability).
// Server-only. A liability is NOT a gateway refund hold: it has its own record and its own settlement hold
// (`cancellationHold`); this module never touches `releaseHold` (refund review), `approvalHold`, `integrityHold` or
// `manualRefundHold`.
//
//   reconcileCancellationLiabilityRefunds — applies AUTHORITATIVE refund evidence, never a requested refund:
//     • gateway refunds COUNTED on the payment intent (gatewayRefundsPaise — counted only when processed; a failed
//       refund is uncounted) and registrationRefunds records of THIS payment in status 'processed';
//     • completed manual refunds of THIS registration (manualRefunds, status 'completed');
//     deduplicated by refund id. Refunded < charge ⇒ 'partially_refunded' (outstanding = charge − refunded, the
//     hold stays); refunded = charge ⇒ 'resolved_refunded' (the cancellation hold is removed; the refund's own
//     reversal moves the money); refunded > charge ⇒ a CONFLICT is recorded and nothing is resolved. Called by the
//     refund paths (best-effort, system) and by a Super Admin (`reconcile_refunds`).
//   resolveCancellationLiabilityNoRefund — the ONLY way to close a liability without refund evidence: a Super
//     Admin, a 3–500 character reason, an idempotency key; refused while a refund is in flight (REFUND_IN_PROGRESS),
//     while ANY refund is unresolved — created at the gateway, recorded but neither processed nor failed, a pending
//     manual refund, a pending pre-settlement stamp — (REFUND_UNRESOLVED; a refund counts as failed only on a FAILED
//     record, never on a missing processed event), or once refund evidence covers the charge. The cancellation hold
//     is removed and the row returns to 'pending' only when no other hold remains. Decision + audit row commit together.
//   M2 — a refund that becomes authoritative AFTER a liability was resolved is recorded on it as post-resolution
//     evidence (`postResolutionRefunds.{refundId}`, idempotent per refund id, alerted): the status, the original
//     decision and its waived amount are never changed and the liability is never reopened.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { captureFinancialError } from '@/lib/monitoring/sentry'
import { MANUAL_REFUNDS_COLLECTION } from '@/lib/refunds/manualRefundRules'
import { CANCELLATION_LIABILITIES, isOpenLiability, liabilityRef, settlementRowRef } from '@/lib/registrations/cancellationLiability'

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const REG_ID_RE = /^[A-Za-z0-9_-]{1,200}$/
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

export interface RefundEvidence { refunds: Record<string, { amountPaise: number; source: 'gateway' | 'manual' }>; refundedPaise: number }

/** PURE — the refunds that authoritatively returned money for this liability's payment / registration. */
export function refundEvidenceFor(input: {
  paymentId: string | null
  intent: Record<string, unknown> | null
  refundRecords: Array<{ id: string; status?: unknown; amountPaise?: unknown; gatewayPaymentId?: unknown }>
  manualRefunds: Array<{ id: string; status?: unknown; amountPaise?: unknown }>
}): RefundEvidence {
  const refunds: RefundEvidence['refunds'] = {}
  const failed = new Set(input.refundRecords.filter(r => r.status === 'failed').map(r => r.id))
  for (const [id, v] of Object.entries((input.intent?.gatewayRefundsPaise ?? {}) as Record<string, unknown>)) {
    if (failed.has(id)) continue
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) refunds[id] = { amountPaise: v, source: 'gateway' }
  }
  for (const r of input.refundRecords) {
    if (refunds[r.id] || r.status !== 'processed' || !input.paymentId || r.gatewayPaymentId !== input.paymentId) continue
    const a = num(r.amountPaise)
    if (a !== null && Number.isInteger(a) && a > 0) refunds[r.id] = { amountPaise: a, source: 'gateway' }
  }
  for (const m of input.manualRefunds) {
    if (m.status !== 'completed' || refunds[m.id]) continue
    const a = num(m.amountPaise)
    if (a !== null && Number.isInteger(a) && a > 0) refunds[m.id] = { amountPaise: a, source: 'manual' }
  }
  return { refunds, refundedPaise: Object.values(refunds).reduce((s, r) => s + r.amountPaise, 0) }
}

export interface UnresolvedRefund { ref: string; source: string; state: string }

/**
 * PURE — M1: every refund of this payment / registration whose OUTCOME is not yet authoritative. A refund is resolved
 * only by a FAILED record (it failed) or by processed evidence (a 'processed' record, or counted on the intent); the
 * absence of a processed event never means it failed.
 */
export function unresolvedRefundsFor(input: {
  paymentId: string | null
  ptx: Record<string, unknown> | null
  intent: Record<string, unknown> | null
  registration: Record<string, unknown> | null
  refundRecords: Array<{ id: string; status?: unknown; gatewayPaymentId?: unknown }>
  manualRefunds: Array<{ id: string; status?: unknown }>
}): UnresolvedRefund[] {
  const out: UnresolvedRefund[] = []
  const counted = new Set(Object.keys((input.intent?.gatewayRefundsPaise ?? {}) as object))
  const recStatus = new Map(input.refundRecords.map(r => [r.id, r.status]))
  const resolved = (id: string) => recStatus.get(id) === 'failed' || recStatus.get(id) === 'processed' || counted.has(id)
  const seen = new Set<string>()
  const add = (ref: string, source: string, state: string) => { if (!seen.has(ref)) { seen.add(ref); out.push({ ref, source, state }) } }
  // a refund the gateway CREATED after settlement (S-02c), and every refund a settlement refund hold names
  const hold = (input.ptx?.releaseHold ?? null) as { refundIds?: unknown; gatewayRefundsCreated?: Record<string, unknown> } | null
  for (const id of Object.keys(hold?.gatewayRefundsCreated ?? {})) if (!resolved(id)) add(id, 'gateway_refund_created', String(recStatus.get(id) ?? 'pending_at_gateway'))
  for (const id of Array.isArray(hold?.refundIds) ? hold!.refundIds as unknown[] : []) if (typeof id === 'string' && !resolved(id)) add(id, 'settlement_refund_hold', String(recStatus.get(id) ?? 'unconfirmed'))
  // refund records of THIS payment: neither processed nor failed, and not counted
  for (const r of input.refundRecords) {
    if (input.paymentId && r.gatewayPaymentId !== input.paymentId) continue
    if (!resolved(r.id)) add(r.id, 'registration_refund_record', String(r.status ?? 'unknown'))
  }
  // the intent: a refund status still pending, a pre-settlement refund stamp still pending / in conflict
  const rs = input.intent?.refundStatus
  if (rs === 'pending' || rs === 'refund_pending') add(String(input.intent?.refundId ?? 'intent_refund'), 'payment_intent', String(rs))
  for (const [id, v] of Object.entries((input.intent?.preSettlementRefunds ?? {}) as Record<string, { status?: unknown; conflict?: unknown } | null>)) {
    if (v?.conflict === true || (v?.status !== 'failed' && v?.status !== 'processed')) if (!resolved(id)) add(id, 'pre_settlement_refund', String(v?.conflict === true ? 'conflict' : v?.status ?? 'unknown'))
  }
  // manual refunds requested but not completed / cancelled
  for (const m of input.manualRefunds) if (m.status === 'pending') add(m.id, 'manual_refund', 'pending')
  // a refund claim still on the registration (an in-app refund mid-flight)
  const claim = input.registration?.refundClaim as { refundId?: unknown } | undefined
  if (claim) add(String(claim.refundId ?? 'refund_claim'), 'registration_refund_claim', 'claimed')
  return out
}

/** PURE — whether a settlement row carries any hold OTHER than the cancellation hold. */
export const otherHoldsOn = (ptx: Record<string, unknown>): boolean =>
  !!ptx.releaseHold || !!ptx.approvalHold || !!ptx.integrityHold || !!ptx.manualRefundHold

async function readEvidence(tx: FirebaseFirestore.Transaction, registrationId: string, l: Record<string, unknown>) {
  const payment = (l.payment ?? {}) as { paymentId?: unknown; orderId?: unknown }
  const paymentId = str(payment.paymentId)
  const orderId = str(payment.orderId)
  const [intentSnap, recSnap, manualSnap, ptxSnap, regSnap] = await Promise.all([
    orderId ? tx.get(adminDb.collection('paymentIntents').doc(orderId)) : Promise.resolve(null),
    paymentId ? tx.get(adminDb.collection('registrationRefunds').where('gatewayPaymentId', '==', paymentId).limit(50)) : Promise.resolve(null),
    tx.get(adminDb.collection(MANUAL_REFUNDS_COLLECTION).where('registrationId', '==', registrationId).limit(50)),
    tx.get(settlementRowRef(registrationId)),
    tx.get(adminDb.collection('registrations').doc(registrationId)),
  ])
  const intent = intentSnap?.exists ? intentSnap.data() as Record<string, unknown> : null
  const refundRecords = (recSnap?.docs ?? []).map(d => ({ id: d.id, status: d.get('status'), amountPaise: d.get('amountPaise'), gatewayPaymentId: d.get('gatewayPaymentId') }))
  const manualRefunds = manualSnap.docs.map(d => ({ id: d.id, status: d.get('status'), amountPaise: d.get('amountPaise') }))
  const evidence = refundEvidenceFor({ paymentId, intent, refundRecords, manualRefunds })
  return { evidence, ptxSnap, regSnap, intent, refundRecords, manualRefunds, paymentId }
}

export type ReconcileOutcome =
  | { ok: true; status: string; refundedPaise: number; outstandingRefundPaise: number; changed: boolean; conflict?: true; postResolution?: { recorded: string[]; refundedPaise: number } }
  | { ok: false; status: number; code: string; error: string }

/** Applies authoritative refund evidence to the registration's liability (no-op when it has none). */
export async function reconcileCancellationLiabilityRefunds(
  registrationId: string, actor: { uid: string; role: 'super_admin' | 'system' },
): Promise<ReconcileOutcome | null> {
  if (!REG_ID_RE.test(registrationId)) return { ok: false, status: 400, code: 'INVALID_ID', error: 'Invalid registration id.' }
  const ref = liabilityRef(registrationId)
  let lateAlert: { status: string; refunds: Record<string, unknown>; refundedPaise: number } | null = null
  const result = await adminDb.runTransaction<ReconcileOutcome | null>(async tx => {
    lateAlert = null   // reset per attempt (a transaction may retry)
    const snap = await tx.get(ref)
    if (!snap.exists) return null
    const l = snap.data() as Record<string, unknown>
    const { evidence, ptxSnap, paymentId } = await readEvidence(tx, registrationId, l)
    const charged = num((l.payment as { chargedPaise?: unknown } | undefined)?.chargedPaise) ?? 0
    const status = String(l.status ?? 'open')
    const now = Timestamp.now()
    if (!isOpenLiability(l)) {
      // M2 — already resolved: a refund that became authoritative AFTER the resolution is recorded SEPARATELY
      // (never reopened; status, decision, refunds-at-resolution and waived amount untouched). Idempotent per id.
      const known = { ...((l.refunds ?? {}) as object), ...((l.postResolutionRefunds ?? {}) as object) } as Record<string, unknown>
      const late = Object.entries(evidence.refunds).filter(([id]) => !(id in known))
      const unchanged = { ok: true as const, status, refundedPaise: num(l.refundedPaise) ?? 0, outstandingRefundPaise: num(l.outstandingRefundPaise) ?? 0, changed: false }
      if (!late.length) return unchanged
      const currency = str((l.payment as { currency?: unknown } | undefined)?.currency) ?? 'INR'
      const entries = Object.fromEntries(late.map(([id, r]) => [id, {
        amountPaise: r.amountPaise, currency, paymentId, evidenceSource: r.source, recordedAt: now,
        liabilityStatusAtRecord: status, recordedBy: actor.uid,
      }]))
      const latePaise = late.reduce((t, [, r]) => t + r.amountPaise, 0)
      tx.set(ref, {
        postResolutionRefunds: entries, postResolutionRefundedPaise: FieldValue.increment(latePaise),
        history: FieldValue.arrayUnion({ type: 'post_resolution_refund', at: now, actorUid: actor.uid, refundIds: late.map(([id]) => id), refundedPaise: latePaise, liabilityStatus: status }),
        updatedAt: FieldValue.serverTimestamp(),
      }, { merge: true })
      stageAdminAudit(tx, {
        adminUid: actor.uid, actorRole: actor.role, action: 'registration.cancellation_liability_reconciled',
        entityType: 'registration', entityId: registrationId, changedFields: ['postResolutionRefunds', 'postResolutionRefundedPaise'],
        before: { status, postResolutionRefundedPaise: num(l.postResolutionRefundedPaise) ?? 0 },
        after: { status, postResolutionRefundedPaise: (num(l.postResolutionRefundedPaise) ?? 0) + latePaise },
        metadata: { postResolution: true, liabilityStatus: status, resolutionDecision: (l.resolution as { decision?: unknown } | undefined)?.decision ?? null,
          refunds: entries, chargedPaise: charged, waivedOutstandingPaise: num((l.resolution as { waivedOutstandingPaise?: unknown } | undefined)?.waivedOutstandingPaise) },
        correlation: { registrationId, paymentId, orderId: str((l.payment as { orderId?: unknown } | undefined)?.orderId) },
      })
      lateAlert = { status, refunds: entries, refundedPaise: latePaise }
      return { ...unchanged, changed: true, postResolution: { recorded: late.map(([id]) => id), refundedPaise: latePaise } }
    }
    if (charged <= 0 || evidence.refundedPaise > charged) {
      // more refunded than charged (or no charge on record): contradictory — recorded, never resolved
      tx.update(ref, {
        evidenceConflict: { refundedPaise: evidence.refundedPaise, chargedPaise: charged, refunds: evidence.refunds, at: now },
        history: FieldValue.arrayUnion({ type: 'refund_evidence_conflict', at: now, actorUid: actor.uid, refundedPaise: evidence.refundedPaise }),
        updatedAt: FieldValue.serverTimestamp(),
      })
      return { ok: true, status, refundedPaise: evidence.refundedPaise, outstandingRefundPaise: num(l.outstandingRefundPaise) ?? 0, changed: true, conflict: true }
    }
    const newStatus = evidence.refundedPaise === charged ? 'resolved_refunded' : evidence.refundedPaise > 0 ? 'partially_refunded' : 'open'
    const outstanding = charged - evidence.refundedPaise
    const prevIds = Object.keys((l.refunds ?? {}) as object).sort().join(',')
    const nextIds = Object.keys(evidence.refunds).sort().join(',')
    if (newStatus === status && prevIds === nextIds && (num(l.refundedPaise) ?? 0) === evidence.refundedPaise) {
      return { ok: true, status, refundedPaise: evidence.refundedPaise, outstandingRefundPaise: outstanding, changed: false }
    }
    tx.update(ref, {
      status: newStatus, refunds: evidence.refunds, refundedPaise: evidence.refundedPaise, outstandingRefundPaise: outstanding,
      ...(newStatus === 'resolved_refunded' ? { resolution: { decision: 'refunded', by: actor.uid, role: actor.role, at: now, refundedPaise: evidence.refundedPaise, refunds: evidence.refunds } } : {}),
      history: FieldValue.arrayUnion({ type: 'refund_evidence', at: now, actorUid: actor.uid, refundedPaise: evidence.refundedPaise, status: newStatus }),
      updatedAt: FieldValue.serverTimestamp(),
    })
    // fully refunded: the cancellation hold has nothing left to protect — removed. The release state is NOT changed
    // here: the refund's own reversal takes the row out of 'completed' (the release job never releases it then).
    const ptx = ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null
    if (newStatus === 'resolved_refunded' && ptx && (ptx.cancellationHold as { liabilityId?: unknown } | undefined)?.liabilityId === registrationId) {
      tx.update(ptxSnap.ref, {
        cancellationHold: FieldValue.delete(),
        cancellationHoldHistory: FieldValue.arrayUnion({ hold: ptx.cancellationHold, outcome: 'resolved_refunded', at: now, by: actor.uid }),
        updatedAt: FieldValue.serverTimestamp(),
      })
    }
    {   // every applied change is audited — a system partial reconciliation included (it changes the outstanding amount)
      stageAdminAudit(tx, {
        adminUid: actor.uid, actorRole: actor.role, action: 'registration.cancellation_liability_reconciled',
        entityType: 'registration', entityId: registrationId, changedFields: ['status', 'refunds', 'refundedPaise', 'outstandingRefundPaise'],
        before: { status, refundedPaise: num(l.refundedPaise) ?? 0 }, after: { status: newStatus, refundedPaise: evidence.refundedPaise },
        metadata: { refunds: evidence.refunds, chargedPaise: charged },
        correlation: { registrationId, paymentId: str((l.payment as { paymentId?: unknown } | undefined)?.paymentId), orderId: str((l.payment as { orderId?: unknown } | undefined)?.orderId) },
      })
    }
    return { ok: true, status: newStatus, refundedPaise: evidence.refundedPaise, outstandingRefundPaise: outstanding, changed: true }
  })
  // M2 — a refund after a resolution (above all after a NO-REFUND decision) is a financial event a human must see
  const alert = lateAlert as { status: string; refunds: Record<string, unknown>; refundedPaise: number } | null
  if (alert) {
    captureFinancialError(new Error(`refund recorded after cancellation liability was ${alert.status}`), {
      scope: 'cancellation_liability.post_resolution_refund', registrationId, liabilityStatus: alert.status,
      refundedPaise: alert.refundedPaise, refundIds: Object.keys(alert.refunds),
    })
  }
  return result
}

export type NoRefundOutcome =
  | { ok: true; duplicate: boolean; status: 'resolved_no_refund'; releaseStatusAfter: string | null }
  | { ok: false; status: number; code: string; error: string; unresolved?: UnresolvedRefund[] }

/** A Super Admin's explicit, reasoned decision that the outstanding amount is NOT refunded. */
export async function resolveCancellationLiabilityNoRefund(input: {
  registrationId: string; adminUid: string; reason: string; requestId: string
}): Promise<NoRefundOutcome> {
  if (!REG_ID_RE.test(input.registrationId)) return { ok: false, status: 400, code: 'INVALID_ID', error: 'Invalid registration id.' }
  if (!REQUEST_ID_RE.test(input.requestId)) return { ok: false, status: 400, code: 'INVALID_REQUEST_ID', error: 'A requestId (8–64 characters) is required.' }
  const ref = liabilityRef(input.registrationId)
  const auditId = `cancellation_liability_${input.registrationId}_${input.requestId}`.slice(0, 1400)
  const auditRef = adminDb.collection('adminAuditLogs').doc(auditId)
  return adminDb.runTransaction<NoRefundOutcome>(async tx => {
    const [snap, auditSnap] = await Promise.all([tx.get(ref), tx.get(auditRef)])
    if (auditSnap.exists) {
      const m = (auditSnap.data() as { metadata?: { releaseStatusAfter?: unknown } }).metadata
      return { ok: true, duplicate: true, status: 'resolved_no_refund', releaseStatusAfter: str(m?.releaseStatusAfter) }
    }
    if (!snap.exists) return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Cancellation liability not found.' }
    const l = snap.data() as Record<string, unknown>
    if (!isOpenLiability(l)) return { ok: false, status: 409, code: 'ALREADY_RESOLVED', error: `This liability is already ${String(l.status)}.` }
    const { evidence, ptxSnap, regSnap, intent, refundRecords, manualRefunds, paymentId } = await readEvidence(tx, input.registrationId, l)
    const charged = num((l.payment as { chargedPaise?: unknown } | undefined)?.chargedPaise) ?? 0
    if (regSnap.exists && regSnap.get('paymentStatus') === 'refund_pending') {
      return { ok: false, status: 409, code: 'REFUND_IN_PROGRESS', error: 'A refund of this registration is in progress. Wait for it to complete, then reconcile.' }
    }
    // M1 — any refund whose outcome is not yet authoritative (created at the gateway, recorded but neither processed
    // nor failed, a pending manual refund, a pending stamp): a no-refund decision now would rest on incomplete evidence
    const unresolved = unresolvedRefundsFor({
      paymentId, ptx: ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null, intent,
      registration: regSnap.exists ? regSnap.data() as Record<string, unknown> : null, refundRecords, manualRefunds,
    })
    if (unresolved.length) {
      return { ok: false, status: 409, code: 'REFUND_UNRESOLVED', unresolved,
        error: `A refund of this payment is not yet resolved (${unresolved.map(u => `${u.ref}: ${u.source} ${u.state}`).join('; ')}). Wait for it to complete or fail, then reconcile.` }
    }
    if (charged > 0 && evidence.refundedPaise >= charged) {
      return { ok: false, status: 409, code: 'REFUND_EVIDENCE_FOUND', error: 'Refunds covering the charge are recorded. Reconcile the refunds instead.' }
    }
    const now = Timestamp.now()
    const outstanding = Math.max(0, charged - evidence.refundedPaise)
    const ptx = ptxSnap.exists ? ptxSnap.data() as Record<string, unknown> : null
    const ourHold = !!ptx && (ptx.cancellationHold as { liabilityId?: unknown } | undefined)?.liabilityId === input.registrationId
    const backToPending = !!ptx && ourHold && ptx.status === 'completed' && ptx.releaseStatus === 'held' && !otherHoldsOn(ptx)
    const releaseStatusAfter = ptx ? (backToPending ? 'pending' : str(ptx.releaseStatus)) : null
    tx.update(ref, {
      status: 'resolved_no_refund', refunds: evidence.refunds, refundedPaise: evidence.refundedPaise, outstandingRefundPaise: outstanding,
      resolution: { decision: 'no_refund', by: input.adminUid, role: 'super_admin', at: now, reason: input.reason, requestId: input.requestId,
        refundedPaise: evidence.refundedPaise, waivedOutstandingPaise: outstanding, releaseStatusAfter },
      history: FieldValue.arrayUnion({ type: 'resolved_no_refund', at: now, actorUid: input.adminUid, reason: input.reason }),
      updatedAt: FieldValue.serverTimestamp(),
    })
    if (ptx && ourHold) {
      tx.update(ptxSnap.ref, {
        cancellationHold: FieldValue.delete(),
        cancellationHoldHistory: FieldValue.arrayUnion({ hold: ptx.cancellationHold, outcome: 'resolved_no_refund', at: now, by: input.adminUid, reason: input.reason }),
        ...(backToPending ? { releaseStatus: 'pending' } : {}),
        updatedAt: FieldValue.serverTimestamp(),
      })
    }
    stageAdminAudit(tx, {
      adminUid: input.adminUid, actorRole: 'super_admin', action: 'registration.cancellation_liability_resolved',
      entityType: 'registration', entityId: input.registrationId, reason: input.reason,
      changedFields: ['status', 'resolution', ...(ourHold ? ['cancellationHold'] : []), ...(backToPending ? ['releaseStatus'] : [])],
      before: { status: l.status ?? null, releaseStatus: ptx?.releaseStatus ?? null },
      after: { status: 'resolved_no_refund', releaseStatus: releaseStatusAfter },
      metadata: { decision: 'no_refund', requestId: input.requestId, chargedPaise: charged, refundedPaise: evidence.refundedPaise,
        waivedOutstandingPaise: outstanding, organizerNetPaise: num((l.amounts as { organizerNetPaise?: unknown } | undefined)?.organizerNetPaise),
        settlementAtCancellation: l.settlementAtCancellation ?? null, releaseStatusAfter },
      correlation: { registrationId: input.registrationId, eventId: str(l.eventSlug) ?? undefined, organizerUid: str(l.organizerUid) ?? undefined,
        paymentId: str((l.payment as { paymentId?: unknown } | undefined)?.paymentId), orderId: str((l.payment as { orderId?: unknown } | undefined)?.orderId) },
    }, auditId)
    return { ok: true, duplicate: false, status: 'resolved_no_refund', releaseStatusAfter }
  })
}

const iso = (v: unknown): string | null => v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null
const jsonSafe = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && typeof (x as { toDate?: unknown }).toDate === 'function') ? iso(x) : x))

/** One page of liabilities (document-id order, cursor), optionally by status. */
export async function listCancellationLiabilities(opts: { status?: string | null; limit?: number; cursor?: string | null } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  let q: FirebaseFirestore.Query = adminDb.collection(CANCELLATION_LIABILITIES)
  if (opts.status) q = q.where('status', '==', opts.status)
  q = q.orderBy('__name__').limit(limit + 1)
  if (opts.cursor) q = q.startAfter(opts.cursor)
  const snap = await q.get()
  const docs = snap.docs.slice(0, limit)
  return { items: docs.map(d => ({ id: d.id, ...(jsonSafe(d.data()) as Record<string, unknown>) })), nextCursor: snap.size > limit ? docs[docs.length - 1].id : null }
}

/** Everything a Super Admin needs to decide one liability. */
export async function getCancellationLiability(registrationId: string) {
  if (!REG_ID_RE.test(registrationId)) return null
  const snap = await liabilityRef(registrationId).get()
  if (!snap.exists) return null
  const l = snap.data() as Record<string, unknown>
  const paymentId = str((l.payment as { paymentId?: unknown } | undefined)?.paymentId)
  const orgUid = str(l.organizerUid)
  const [reg, ptx, refunds, manual, wallet, audit, regAudit] = await Promise.all([
    adminDb.collection('registrations').doc(registrationId).get(),
    settlementRowRef(registrationId).get(),
    paymentId ? adminDb.collection('registrationRefunds').where('gatewayPaymentId', '==', paymentId).limit(50).get() : Promise.resolve(null),
    adminDb.collection(MANUAL_REFUNDS_COLLECTION).where('registrationId', '==', registrationId).limit(50).get(),
    orgUid ? adminDb.collection('organizerRevenueWallets').doc(orgUid).get() : Promise.resolve(null),
    adminDb.collection('adminAuditLogs').where('entityId', '==', registrationId).limit(50).get(),
    adminDb.collection('registrations').doc(registrationId).collection('auditLog').limit(50).get(),
  ])
  const r = reg.exists ? reg.data() as Record<string, unknown> : null
  const p = ptx.exists ? ptx.data() as Record<string, unknown> : null
  return jsonSafe({
    liability: { id: snap.id, ...l },
    registration: r ? { exists: true, status: r.status ?? null, paymentStatus: r.paymentStatus ?? null, amount: r.amount ?? null, eventSlug: r.eventSlug ?? null,
      attendeeName: (r.attendee as { name?: unknown } | undefined)?.name ?? null, cancellation: r.cancellation ?? null } : { exists: false },
    settlement: p ? { status: p.status ?? null, releaseStatus: p.releaseStatus ?? null, netSettlementPaise: p.netSettlementPaise ?? null,
      cancellationHold: p.cancellationHold ?? null, releaseHold: p.releaseHold ?? null, approvalHold: p.approvalHold ?? null, integrityHold: p.integrityHold ?? null,
      manualRefundHold: p.manualRefundHold ?? null, releasedAt: p.releasedAt ?? null } : null,
    refunds: (refunds?.docs ?? []).map(d => ({ id: d.id, status: d.get('status') ?? null, amountPaise: d.get('amountPaise') ?? null, registrationId: d.get('registrationId') ?? null })),
    manualRefunds: manual.docs.map(d => ({ id: d.id, status: d.get('status') ?? null, amountPaise: d.get('amountPaise') ?? null })),
    organizerWallet: wallet?.exists ? { pendingPaise: wallet.get('pendingPaise') ?? 0, availablePaise: wallet.get('availablePaise') ?? 0, inTransitPaise: wallet.get('inTransitPaise') ?? 0 } : null,
    audit: audit.docs.map(d => ({ id: d.id, action: d.get('action') ?? null, adminUid: d.get('adminUid') ?? null, reason: d.get('reason') ?? null, createdAt: d.get('createdAt') ?? null })),
    registrationAudit: regAudit.docs.map(d => ({ action: d.get('action') ?? null, actor: d.get('actor') ?? null, actorType: d.get('actorType') ?? null, reason: d.get('reason') ?? null, timestamp: d.get('timestamp') ?? null })),
  })
}
