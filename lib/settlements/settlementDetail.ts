// P2.1C · Settlement detail — the drawer's NINE sections, each read INDEPENDENTLY (its own request from the drawer,
// its own state) from the existing authoritative records. Server-only. READ-ONLY: writes nothing, and no section
// offers an action. No new ledger, no payment-to-payout link: payouts are organizer-level and are shown as such.
//
// Section states (the P2.1B Metric vocabulary): exact (a genuine "none recorded" is exact) · lower_bound (a capped read)
// · incomplete (a record is missing — e.g. a released row without its release record — or unreadable) · unavailable
// (no source for this kind of row) · failed (a read failed: no data is shown, never an empty list).

import { adminDb } from '@/lib/firebase/admin'
import type { MetricState } from '@/lib/finance/metric'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'
import { CANCELLATION_LIABILITIES } from '@/lib/registrations/cancellationLiability'
import { MANUAL_REFUNDS_COLLECTION } from '@/lib/refunds/manualRefundRules'
import { RELEASE_ATTEMPTS_COLLECTION } from '@/lib/settlements/releaseAttempts'
import { readQueueRow, type QueueRow } from '@/lib/settlements/settlementQueue'
import { LEDGER, intOrNull, tsMs } from '@/lib/settlements/settlementQueueRules'

/** gatewayRefunds — a local literal: importing lib/payments/gatewayRefunds.ts loads the gateway client. Pinned equal by a unit test. */
const GATEWAY_REFUNDS = 'gatewayRefunds'
/** Records read per source in a section; reaching it makes that section a lower bound (named). */
export const DETAIL_SOURCE_CAP = 50
/** Recent organizer payouts shown for context (not a total). */
export const PAYOUT_CONTEXT_LIMIT = 10
/** Firestore `in` accepts at most 30 values. */
const AUDIT_ID_CAP = 30

export const PAYOUT_CONTEXT_LABEL = 'Organizer payouts — not linked to this payment.'

export const DETAIL_SECTIONS = ['breakdown', 'payment', 'refunds', 'partials', 'liabilities', 'holds', 'releases', 'payouts', 'audit'] as const
export type DetailSectionKey = (typeof DETAIL_SECTIONS)[number]

export interface DetailSection<T = unknown> {
  key: DetailSectionKey
  state: MetricState
  data: T | null
  issues: string[]
  basis: string
  calculatedAt: string
}

type Row = Record<string, unknown>
const rec = (v: unknown): Row => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const iso = (v: unknown): string | null => { const ms = tsMs(v); return ms === null ? null : new Date(ms).toISOString() }
const isDocId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v)
const now = () => new Date().toISOString()

function section<T>(key: DetailSectionKey, basis: string, state: MetricState, data: T | null, issues: string[] = []): DetailSection<T> {
  return { key, state, data, issues, basis, calculatedAt: now() }
}
const weakest = (states: MetricState[]): MetricState =>
  (['failed', 'unavailable', 'incomplete', 'lower_bound', 'exact'] as MetricState[]).find(s => states.includes(s)) ?? 'exact'

/** One capped source read: items + state (lower_bound at the cap; failed on error). */
async function source<T>(label: string, run: () => Promise<FirebaseFirestore.QuerySnapshot>, map: (id: string, d: Row) => T): Promise<{ label: string; state: MetricState; items: T[]; issues: string[] }> {
  try {
    const snap = await run()
    const docs = snap.docs.slice(0, DETAIL_SOURCE_CAP)
    const capped = snap.size > DETAIL_SOURCE_CAP
    return { label, state: capped ? 'lower_bound' : 'exact', items: docs.map(d => map(d.id, d.data() as Row)), issues: capped ? [`more than ${DETAIL_SOURCE_CAP} ${label} — only the first ${DETAIL_SOURCE_CAP} are shown`] : [] }
  } catch (err) {
    console.error(`[settlementDetail] ${label} failed:`, err)
    return { label, state: 'failed', items: [], issues: [`${label} could not be read`] }
  }
}
const capped = (q: FirebaseFirestore.Query) => () => q.limit(DETAIL_SOURCE_CAP + 1).get()

// ─── sections ─────────────────────────────────────────────────────────────────────────────────────────────────────

async function breakdown(id: string, row: Row): Promise<DetailSection> {
  const basis = 'The ledger row (platformTransactions) through readFinanceFromLedger and the release job amount (releasableAmountPaise); release figures from settlementReleases'
  const { row: q, holdKnown } = await readQueueRow(id, row)
  const extra = {
    platformFeeBasePaise: intOrNull(row.platformFeeBasePaise), platformFeeGstPaise: intOrNull(row.platformFeeGstPaise),
    gatewayTaxPaise: intOrNull(row.gatewayTaxPaise),
    manualReversalPaise: row.manualRefund === undefined ? 0 : intOrNull(rec(row.manualRefund).reversedNetPaise),
    partialReversalPaise: row.gatewayPartialRefund === undefined ? 0 : intOrNull(rec(row.gatewayPartialRefund).reversedNetPaise),
    feeModel: str(row.feeModel),
  }
  const issues = [...q.issues, ...(holdKnown ? [] : ['The settlement hold setting could not be read — the past-hold-period status is not derived'])]
  return section('breakdown', basis, q.state === 'failed' ? 'failed' : q.state === 'incomplete' ? 'incomplete' : 'exact', { row: q, ...extra }, issues)
}

async function payment(row: Row): Promise<DetailSection> {
  const basis = 'Ledger row payment fields; the payment intent (paymentIntents/{gatewayOrderId}) when it exists'
  const refs = {
    gatewayPaymentId: str(row.gatewayPaymentId), gatewayOrderId: str(row.gatewayOrderId),
    provider: str(row.provider) ?? str(row.gateway), sourceType: str(row.sourceType), sourceId: str(row.sourceId),
    entityType: str(row.entityType), entityId: str(row.entityId), payerName: str(row.payerName), payerEmail: str(row.payerEmail),
    paidAt: iso(row.paidAt), planTier: str(row.planTier), feeModel: str(row.feeModel),
    intent: null as null | { id: string; exists: boolean; status: string | null; registrationId: string | null },
  }
  const issues: string[] = []
  let state: MetricState = 'exact'
  if (isDocId(row.gatewayOrderId)) {
    try {
      const s = await adminDb.collection('paymentIntents').doc(row.gatewayOrderId).get()
      refs.intent = { id: s.id, exists: s.exists, status: str(s.get('status')), registrationId: str(s.get('registrationId')) }
      if (!s.exists && row.sourceType === 'registration') { issues.push('The payment intent named by the ledger row does not exist'); state = 'incomplete' }
    } catch (err) {
      console.error('[settlementDetail] intent failed:', err)
      issues.push('The payment intent could not be read'); state = 'incomplete'
    }
  }
  return section('payment', basis, state, refs, issues)
}

async function refunds(row: Row): Promise<DetailSection> {
  const basis = 'Refund records for this payment: registrationRefunds and manualRegistrationRefunds (by registration), gatewayRefunds and failedRefunds (by gateway payment), donationRefunds (by donation)'
  const regId = row.sourceType === 'registration' && isDocId(row.sourceId) ? row.sourceId : null
  const donId = row.sourceType === 'donation' && isDocId(row.sourceId) ? row.sourceId : null
  const pay = str(row.gatewayPaymentId)
  const item = (src: string) => (id: string, d: Row) => ({
    source: src, id, status: str(d.status) ?? str(rec(d.review).state) ?? null,
    amountPaise: intOrNull(d.amountPaise) ?? intOrNull(d.refundAmountPaise) ?? null,
    kind: str(d.kind) ?? str(d.origin) ?? str(d.refundType) ?? null,
    createdAt: iso(d.createdAt) ?? iso(d.initiatedAt),
  })
  const runs = await Promise.all([
    regId ? source('registration refund records', capped(adminDb.collection('registrationRefunds').where('registrationId', '==', regId)), item('registrationRefunds')) : null,
    regId ? source('manual refunds', capped(adminDb.collection(MANUAL_REFUNDS_COLLECTION).where('registrationId', '==', regId)), item('manualRegistrationRefunds')) : null,
    pay ? source('gateway refund observations', capped(adminDb.collection(GATEWAY_REFUNDS).where('paymentId', '==', pay)), item('gatewayRefunds')) : null,
    pay ? source('failed or held refunds', capped(adminDb.collection('failedRefunds').where('paymentId', '==', pay)), item('failedRefunds')) : null,
    donId ? source('donation refunds', capped(adminDb.collection('donationRefunds').where('donationId', '==', donId)), item('donationRefunds')) : null,
  ])
  const sources = runs.filter((x): x is NonNullable<typeof x> => !!x)
  const issues = sources.flatMap(s => s.issues)
  if (!pay) issues.push('The ledger row records no gateway payment id — gateway refund records cannot be matched')
  return section('refunds', basis, sources.length ? weakest(sources.map(s => s.state)) : 'unavailable',
    { sources: sources.map(s => ({ label: s.label, state: s.state, items: s.items })) }, issues)
}

async function partials(id: string, row: Row): Promise<DetailSection> {
  const basis = 'Reversal rows recorded against this row (platformTransactions parentTransactionId), the cumulative reversals on the row, and the payment intent refund operations (refundOperations)'
  const children = await source('reversal rows', capped(adminDb.collection(LEDGER).where('parentTransactionId', '==', id)), (cid, d) => ({
    id: cid, refundId: str(d.refundId), method: str(d.refundMethod) ?? str(d.entryType), netPaise: intOrNull(d.netSettlementPaise),
    refundGrossPaise: intOrNull(d.refundGrossPaise), createdAt: iso(d.createdAt) ?? iso(d.paidAt),
  }))
  const issues = [...children.issues]
  let opsState: MetricState = 'exact'
  let operations: Array<{ operationId: string; kind: string | null; amountPaise: number | null; status: string | null; refundId: string | null; createdAt: string | null }> | null = []
  if (isDocId(row.gatewayOrderId)) {
    try {
      const s = await adminDb.collection('paymentIntents').doc(row.gatewayOrderId).get()
      operations = Object.entries(rec(s.get('refundOperations'))).map(([k, v]) => {
        const o = rec(v)
        return { operationId: k, kind: str(o.kind), amountPaise: intOrNull(o.amountPaise), status: str(o.status), refundId: str(o.refundId), createdAt: typeof o.createdAtMs === 'number' ? new Date(o.createdAtMs).toISOString() : null }
      })
    } catch (err) {
      console.error('[settlementDetail] refund operations failed:', err)
      operations = null; opsState = 'failed'; issues.push('Refund operations on the payment intent could not be read')
    }
  }
  const cumulative = {
    manualReversedNetPaise: row.manualRefund === undefined ? 0 : intOrNull(rec(row.manualRefund).reversedNetPaise),
    partialReversedNetPaise: row.gatewayPartialRefund === undefined ? 0 : intOrNull(rec(row.gatewayPartialRefund).reversedNetPaise),
    partialRefundedGrossPaise: row.gatewayPartialRefund === undefined ? 0 : intOrNull(rec(row.gatewayPartialRefund).refundedGrossPaise),
  }
  return section('partials', basis, weakest([children.state, opsState]), { reversalRows: children.items, cumulative, operations }, issues)
}

async function liabilities(row: Row): Promise<DetailSection> {
  const basis = 'registrationCancellationLiabilities/{registrationId} — the F-07 liability for a paid cancellation'
  if (row.sourceType !== 'registration' || !isDocId(row.sourceId)) return section('liabilities', basis, 'unavailable', null, ['Cancellation liabilities exist only for registration payments'])
  try {
    const s = await adminDb.collection(CANCELLATION_LIABILITIES).doc(row.sourceId).get()
    if (!s.exists) return section('liabilities', basis, 'exact', { liability: null })
    const d = s.data() as Row
    return section('liabilities', basis, 'exact', { liability: {
      id: s.id, status: str(d.status), chargedPaise: intOrNull(rec(d.payment).chargedPaise),
      refunds: Object.keys(rec(d.refunds)).length, resolution: str(rec(d.resolution).outcome) ?? str(rec(d.resolution).status),
      createdAt: iso(d.createdAt), updatedAt: iso(d.updatedAt),
    } })
  } catch (err) {
    console.error('[settlementDetail] liability failed:', err)
    return section('liabilities', basis, 'failed', null, ['The cancellation liability could not be read'])
  }
}

async function holds(id: string, row: Row): Promise<DetailSection> {
  const basis = 'Hold markers on the ledger row (releaseHold, manualRefundHold, approvalHold, integrityHold, cancellationHold, disputeHolds) and the payment disputes for this row (paymentDisputes by ptxId)'
  const rh = rec(row.releaseHold), mh = rec(row.manualRefundHold), ch = rec(row.cancellationHold)
  const markers = [
    ...(row.releaseHold ? [{ kind: 'releaseHold', reason: str(rh.reason), refs: Array.isArray(rh.refundIds) ? rh.refundIds.filter(x => typeof x === 'string') : [], heldAt: iso(rh.heldAt) }] : []),
    ...(row.manualRefundHold ? [{ kind: 'manualRefundHold', reason: mh.fullyRefunded ? 'fully_refunded' : null, refs: str(mh.refundId) ? [mh.refundId as string] : [], heldAt: iso(mh.heldAt) }] : []),
    ...(row.approvalHold ? [{ kind: 'approvalHold', reason: str(rec(row.approvalHold).reason), refs: [], heldAt: iso(rec(row.approvalHold).heldAt) }] : []),
    ...(row.integrityHold ? [{ kind: 'integrityHold', reason: str(rec(row.integrityHold).reason), refs: [], heldAt: iso(rec(row.integrityHold).heldAt) }] : []),
    ...(row.cancellationHold ? [{ kind: 'cancellationHold', reason: str(ch.reason), refs: str(ch.liabilityId) ? [ch.liabilityId as string] : [], heldAt: iso(ch.heldAt) }] : []),
    ...Object.keys(rec(row.disputeHolds)).map(k => ({ kind: 'disputeHold', reason: null, refs: [k], heldAt: null })),
  ]
  const disputes = await source('payment disputes', capped(adminDb.collection(PAYMENT_DISPUTES).where('ptxId', '==', id)), (did, d) => ({
    id: did, status: str(d.status), holdActive: d.holdActive === true, protection: str(d.protection), amountPaise: intOrNull(d.amountPaise),
    exposurePaise: intOrNull(d.exposurePaise), reasonCode: str(d.reasonCode), reviewOpen: d.reviewOpen === true, createdAt: iso(d.createdAt),
  }))
  const issues = [...disputes.issues]
  if (row.releaseStatus === 'held' && !markers.some(m => m.kind !== 'disputeHold')) issues.push('The row is held but records no hold reason')
  return section('holds', basis, disputes.state, { releaseStatus: str(row.releaseStatus), markers, disputes: disputes.items }, issues)
}

async function releases(id: string, row: Row): Promise<DetailSection> {
  const basis = 'settlementReleases (one record per released row, written by the release job) and settlementReleaseAttempts/{ptxId} (refused or failed release attempts)'
  const recs = await source('release records', capped(adminDb.collection('settlementReleases').where('transactionId', '==', id)), (rid, d) => ({
    id: rid, amountPaise: intOrNull(d.amountPaise), recoveredClawbackPaise: intOrNull(d.recoveredClawbackPaise),
    creditedAvailablePaise: intOrNull(d.creditedAvailablePaise), daysHeld: typeof d.daysHeld === 'number' ? d.daysHeld : null,
    releasedAt: iso(d.releasedAt),
    clawbackRecoveries: Array.isArray(d.clawbackRecoveries) ? d.clawbackRecoveries.map(x => ({ clawbackId: str(rec(x).clawbackId), amountPaise: intOrNull(rec(x).amountPaise) })) : [],
  }))
  const issues = [...recs.issues]
  let state = recs.state
  if (recs.state !== 'failed' && row.releaseStatus === 'released' && recs.items.length === 0) {
    issues.push('Release record missing — deleting an event or organizer removes its release records'); state = weakest([state, 'incomplete'])
  }
  let attempts: Row | null = null
  try {
    const s = await adminDb.collection(RELEASE_ATTEMPTS_COLLECTION).doc(id).get()
    if (s.exists) {
      const d = s.data() as Row
      attempts = { status: str(d.status), attempts: typeof d.attempts === 'number' ? d.attempts : null, lastCode: str(d.lastCode), lastOutcome: str(d.lastOutcome), firstAttemptAt: iso(d.firstAttemptAt), lastAttemptAt: iso(d.lastAttemptAt) }
    }
  } catch (err) {
    console.error('[settlementDetail] attempts failed:', err)
    issues.push('Release attempts could not be read'); state = weakest([state, 'incomplete'])
  }
  return section('releases', basis, state, { releaseStatus: str(row.releaseStatus), releasedAt: iso(row.releasedAt), records: recs.items, attempts }, issues)
}

async function payouts(row: Row): Promise<DetailSection> {
  const basis = `The organizer's ${PAYOUT_CONTEXT_LIMIT} most recent payout requests (settlementRequests by organizerUid). Payouts are paid from the organizer's wallet balance, not per payment — none of these is linked to this payment.`
  const uid = str(row.organizerUid)
  if (!uid) return section('payouts', basis, 'unavailable', null, ['The ledger row records no organizer'])
  try {
    const snap = await adminDb.collection('settlementRequests').where('organizerUid', '==', uid).orderBy('requestedAt', 'desc').limit(PAYOUT_CONTEXT_LIMIT).get()
    return section('payouts', basis, 'exact', {
      label: PAYOUT_CONTEXT_LABEL,
      requests: snap.docs.map(d => ({
        id: d.id, status: str(d.get('status')), amountPaise: intOrNull(d.get('amountPaise')), requestedAt: iso(d.get('requestedAt')),
        approvedAt: iso(d.get('approvedAt')), paidAt: iso(d.get('paidAt')), utrNumber: str(d.get('utrNumber')),
      })),
    })
  } catch (err) {
    console.error('[settlementDetail] payouts failed:', err)
    return section('payouts', basis, 'failed', { label: PAYOUT_CONTEXT_LABEL, requests: [] }, ['Organizer payouts could not be read'])
  }
}

async function audit(id: string, row: Row): Promise<DetailSection> {
  const basis = 'adminAuditLogs whose entity is this row, its registration / donation, its disputes or its refunds (newest first)'
  const refundIds = [
    ...(Array.isArray(rec(row.releaseHold).refundIds) ? (rec(row.releaseHold).refundIds as unknown[]) : []),
    ...(Array.isArray(rec(row.gatewayPartialRefund).refundIds) ? (rec(row.gatewayPartialRefund).refundIds as unknown[]) : []),
    rec(row.manualRefundHold).refundId,
  ]
  const all = [...new Set([id, row.sourceId, ...Object.keys(rec(row.disputeHolds)), ...refundIds].filter(isDocId))]
  const ids = all.slice(0, AUDIT_ID_CAP)
  const r = await source('audit entries', capped(adminDb.collection('adminAuditLogs').where('entityId', 'in', ids).orderBy('createdAt', 'desc')), (aid, d) => ({
    id: aid, action: str(d.action), entityType: str(d.entityType), entityId: str(d.entityId), adminUid: str(d.adminUid),
    actorRole: str(d.actorRole), reason: str(d.reason), createdAt: iso(d.createdAt),
  }))
  const issues = [...r.issues]
  let state = r.state
  if (all.length > ids.length) { issues.push(`${all.length - ids.length} related id(s) beyond ${AUDIT_ID_CAP} were not searched`); state = weakest([state, 'lower_bound']) }
  return section('audit', basis, state, { entityIds: ids, entries: r.items }, issues)
}

// ─── entry ────────────────────────────────────────────────────────────────────────────────────────────────────────

export type DetailResult = { found: false } | { found: true; section: DetailSection; row: { id: string; organizerUid: string | null; entityId: string | null } }

/** Read ONE section for one ledger row. A read failure of the row itself throws (the route answers 500). */
export async function readSettlementDetailSection(ptxId: string, key: DetailSectionKey): Promise<DetailResult> {
  const snap = await adminDb.collection(LEDGER).doc(ptxId).get()
  if (!snap.exists) return { found: false }
  const row = snap.data() as Row
  let s: DetailSection
  try {
    s = key === 'breakdown' ? await breakdown(ptxId, row)
      : key === 'payment' ? await payment(row)
      : key === 'refunds' ? await refunds(row)
      : key === 'partials' ? await partials(ptxId, row)
      : key === 'liabilities' ? await liabilities(row)
      : key === 'holds' ? await holds(ptxId, row)
      : key === 'releases' ? await releases(ptxId, row)
      : key === 'payouts' ? await payouts(row)
      : await audit(ptxId, row)
  } catch (err) {
    console.error(`[settlementDetail] ${key} failed:`, err)
    s = section(key, 'The section could not be read', 'failed', null, [(err instanceof Error ? err.message : String(err)).slice(0, 200)])
  }
  return { found: true, section: s, row: { id: ptxId, organizerUid: str(row.organizerUid), entityId: str(row.entityId) } }
}

export type { QueueRow }
