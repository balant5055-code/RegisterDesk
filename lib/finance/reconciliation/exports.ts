// P2.1G · Financial exports — the READ-ONLY dataset builders. Server-only. Writes nothing.
//
// Each dataset reads its authoritative collection(s) with the date range in the QUERY (India-time bounds from
// lib/finance/dateRange), newest first, keyset-paged (EXPORT_PAGE) up to EXPORT_ROW_CAP rows per source — above it the
// export is TRUNCATED and says so in the file and the response headers. Records without the dataset's time field
// cannot be placed in a period: they are counted and disclosed (status INCOMPLETE), never silently dropped.
// A failed read throws (the route answers 500 — never a partial file presented as complete).

import type { Query, QueryDocumentSnapshot } from 'firebase-admin/firestore'
import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { ResolvedRange } from '@/lib/finance/dateRange'
import { readReconciliation } from '@/lib/finance/reconciliation/reconReads'
import { buildCsv, compareRows, maskReference, timeMs, DATASET_LABEL, EXPORT_PAGE, EXPORT_ROW_CAP, FORBIDDEN_KEY, type Column, type Dataset, type ExportStatus, type Row } from '@/lib/finance/reconciliation/exportRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {})
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
const sumMap = (v: unknown): number | null => { let t = 0; for (const x of Object.values(rec(v))) { if (typeof x !== 'number' || !Number.isSafeInteger(x)) return null; t += x } return t }

interface SourceSpec {
  source: string
  collection: string
  timeField: string
  organizerField: string
  map: (id: string, d: Doc) => Row
}
interface SourceRead { rows: Array<{ t: number | null; source: string; id: string; row: Row }>; truncated: boolean; withoutTime: number }

async function readSource(s: SourceSpec, range: ResolvedRange, organizerUid: string | null): Promise<SourceRead> {
  let base: Query = adminDb.collection(s.collection)
  if (organizerUid) base = base.where(s.organizerField, '==', organizerUid)
  let q = base
  if (range.fromMs !== null && range.toMs !== null) q = q.where(s.timeField, '>=', Timestamp.fromMillis(range.fromMs)).where(s.timeField, '<', Timestamp.fromMillis(range.toMs))
  q = q.orderBy(s.timeField, 'desc')
  const rows: SourceRead['rows'] = []
  let last: QueryDocumentSnapshot | null = null, truncated = false
  for (;;) {
    const snap = await (last ? q.startAfter(last) : q).limit(EXPORT_PAGE).get()
    for (const d of snap.docs) {
      if (rows.length >= EXPORT_ROW_CAP) { truncated = true; break }
      const data = d.data() as Doc
      const row = s.map(d.id, data)
      for (const k of Object.keys(row)) if (FORBIDDEN_KEY.test(k)) delete row[k]
      rows.push({ t: timeMs(data[s.timeField]), source: s.source, id: d.id, row })
    }
    if (truncated || snap.size < EXPORT_PAGE) break
    last = snap.docs[snap.docs.length - 1]
    if (rows.length >= EXPORT_ROW_CAP) { truncated = (await q.startAfter(last).limit(1).get()).size > 0; break }
  }
  // records the time-ordered read cannot see (no / non-timestamp time field) — disclosed, never silently dropped
  // (the explicit descending order makes the count use the same (organizer, time DESC) index as the read)
  const [all, timed] = await Promise.all([base.count().get(), base.where(s.timeField, '>=', Timestamp.fromMillis(0)).orderBy(s.timeField, 'desc').count().get()])
  return { rows, truncated, withoutTime: Math.max(0, all.data().count - timed.data().count) }
}

const P = (key: string, label?: string): Column[] => [{ key: `${key}_paise`, label: `${label ?? key}_paise`, kind: 'paise' }, { key: `${key}_inr_src`, label: `${label ?? key}_inr`, kind: 'inr' }]
/** duplicate each paise value into its _inr_src column (the INR cell is derived from the SAME integer) */
const withInr = (r: Row): Row => { for (const k of Object.keys(r)) if (k.endsWith('_paise')) r[`${k.slice(0, -6)}_inr_src`] = r[k]; return r }

const PAYMENTS: Column[] = [
  { key: 'order_id', label: 'order_id', kind: 'text' }, { key: 'created_at', label: 'created_at_ist', kind: 'time' }, { key: 'status', label: 'status', kind: 'text' },
  { key: 'provider', label: 'provider', kind: 'text' }, { key: 'event_slug', label: 'event_slug', kind: 'text' }, { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' },
  { key: 'registration_id', label: 'registration_id', kind: 'text' }, { key: 'gateway_payment_id', label: 'gateway_payment_id', kind: 'text' },
  ...P('amount'), { key: 'currency', label: 'currency', kind: 'text' }, ...P('gateway_refunded', 'gateway_confirmed_refunds'), ...P('manual_refunded', 'manual_refunds'),
]
const LEDGER: Column[] = [
  { key: 'transaction_id', label: 'transaction_id', kind: 'text' }, { key: 'paid_at', label: 'paid_at_ist', kind: 'time' }, { key: 'type', label: 'type', kind: 'text' },
  { key: 'source_type', label: 'source_type', kind: 'text' }, { key: 'source_id', label: 'source_id', kind: 'text' }, { key: 'parent_transaction_id', label: 'parent_transaction_id', kind: 'text' },
  { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' }, { key: 'entity_id', label: 'event_or_campaign', kind: 'text' }, { key: 'status', label: 'status', kind: 'text' },
  { key: 'release_status', label: 'release_status', kind: 'text' }, { key: 'released_at', label: 'released_at_ist', kind: 'time' },
  ...P('gross'), ...P('platform_fee', 'platform_fee_total'), ...P('gateway_fee_estimate'), ...P('gateway_fee_actual'), ...P('net'),
  ...P('manual_reversed_net'), ...P('partial_reversed_net'), { key: 'fee_model', label: 'fee_model', kind: 'text' }, { key: 'currency', label: 'currency', kind: 'text' },
  { key: 'gateway_order_id', label: 'gateway_order_id', kind: 'text' }, { key: 'gateway_payment_id', label: 'gateway_payment_id', kind: 'text' },
]
const RELEASES: Column[] = [
  { key: 'release_id', label: 'release_id', kind: 'text' }, { key: 'released_at', label: 'released_at_ist', kind: 'time' }, { key: 'transaction_id', label: 'transaction_id', kind: 'text' },
  { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' }, ...P('amount', 'released'), ...P('recovered_clawback', 'debt_recovered'), ...P('credited_available'),
  { key: 'days_held', label: 'days_held', kind: 'int' },
]
const PAYOUTS: Column[] = [
  { key: 'payout_id', label: 'payout_id', kind: 'text' }, { key: 'requested_at', label: 'requested_at_ist', kind: 'time' }, { key: 'status', label: 'status', kind: 'text' },
  { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' }, ...P('amount'), { key: 'reserved', label: 'reserved', kind: 'bool' },
  { key: 'approved_at', label: 'approved_at_ist', kind: 'time' }, { key: 'paid_at', label: 'paid_at_ist', kind: 'time' },
  { key: 'bank_reference', label: 'bank_reference_masked', kind: 'text' }, { key: 'destination', label: 'destination_masked', kind: 'text' },
  { key: 'review_status', label: 'review_status', kind: 'text' }, { key: 'transfer_exception_status', label: 'transfer_exception_status', kind: 'text' },
]
const REFUNDS: Column[] = [
  { key: 'source', label: 'source', kind: 'text' }, { key: 'record_id', label: 'record_id', kind: 'text' }, { key: 'created_at', label: 'created_at_ist', kind: 'time' },
  { key: 'status', label: 'status', kind: 'text' }, { key: 'refund_kind', label: 'refund_kind', kind: 'text' }, { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' },
  { key: 'event_slug', label: 'event_slug', kind: 'text' }, { key: 'registration_id', label: 'registration_id', kind: 'text' }, { key: 'order_id', label: 'order_id', kind: 'text' },
  { key: 'gateway_payment_id', label: 'gateway_payment_id', kind: 'text' }, { key: 'gateway_refund_id', label: 'gateway_refund_id', kind: 'text' }, ...P('amount'),
]
const HOLDS: Column[] = [
  { key: 'source', label: 'source', kind: 'text' }, { key: 'record_id', label: 'record_id', kind: 'text' }, { key: 'created_at', label: 'created_at_ist', kind: 'time' },
  { key: 'status', label: 'status', kind: 'text' }, { key: 'classification', label: 'classification', kind: 'text' }, { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' },
  { key: 'reference', label: 'related_record', kind: 'text' }, ...P('amount', 'amount_basis'), ...P('settled_part', 'refunded_or_recovered'), ...P('outstanding'), ...P('exposure'),
]
const EXCEPTIONS: Column[] = [
  { key: 'ref', label: 'reference', kind: 'text' }, { key: 'group', label: 'group', kind: 'text' }, { key: 'category', label: 'category', kind: 'text' }, { key: 'kind', label: 'exception_type', kind: 'text' },
  { key: 'severity', label: 'severity', kind: 'text' }, { key: 'state', label: 'state', kind: 'text' }, { key: 'record', label: 'affected_record', kind: 'text' },
  { key: 'organizer_uid', label: 'organizer_uid', kind: 'text' }, { key: 'event_slug', label: 'event_slug', kind: 'text' }, ...P('expected'), ...P('observed'), ...P('difference'),
  { key: 'sources', label: 'source_records', kind: 'text' }, { key: 'reason', label: 'reason', kind: 'text' }, { key: 'detected_at', label: 'calculated_at_ist', kind: 'time' },
  { key: 'resolution', label: 'resolution_state', kind: 'text' },
]

const SPECS: Record<Exclude<Dataset, 'reconciliation_exceptions'>, { columns: Column[]; sources: SourceSpec[] }> = {
  payments: { columns: PAYMENTS, sources: [{ source: 'paymentIntents', collection: 'paymentIntents', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
    order_id: id, created_at: d.createdAt, status: d.status, provider: d.provider ?? 'razorpay', event_slug: d.eventSlug, organizer_uid: d.organizerUid, registration_id: d.registrationId,
    gateway_payment_id: d.paymentId, amount_paise: d.amount, currency: d.currency, gateway_refunded_paise: sumMap(d.gatewayRefundsPaise), manual_refunded_paise: sumMap(d.manualRefundsPaise),
    data_issues: sumMap(d.gatewayRefundsPaise) === null || sumMap(d.manualRefundsPaise) === null ? ['a refund amount on the payment is not whole paise'] : [] }) }] },
  settlement_ledger: { columns: LEDGER, sources: [{ source: 'platformTransactions', collection: 'platformTransactions', timeField: 'paidAt', organizerField: 'organizerUid', map: (id, d) => withInr({
    transaction_id: id, paid_at: d.paidAt, type: d.type, source_type: d.sourceType, source_id: d.sourceId, parent_transaction_id: d.parentTransactionId, organizer_uid: d.organizerUid,
    entity_id: d.entityId, status: d.status, release_status: d.releaseStatus, released_at: d.releasedAt, gross_paise: d.grossAmountPaise, platform_fee_paise: d.platformFeeTotalPaise,
    gateway_fee_estimate_paise: d.gatewayFeeEstimatePaise, gateway_fee_actual_paise: d.gatewayFeeActualPaise, net_paise: d.netSettlementPaise,
    manual_reversed_net_paise: rec(d.manualRefund).reversedNetPaise, partial_reversed_net_paise: rec(d.gatewayPartialRefund).reversedNetPaise,
    fee_model: d.feeModel, currency: d.currency, gateway_order_id: d.gatewayOrderId, gateway_payment_id: d.gatewayPaymentId }) }] },
  releases: { columns: RELEASES, sources: [{ source: 'settlementReleases', collection: 'settlementReleases', timeField: 'releasedAt', organizerField: 'organizerUid', map: (id, d) => withInr({
    release_id: id, released_at: d.releasedAt, transaction_id: d.transactionId, organizer_uid: d.organizerUid, amount_paise: d.amountPaise,
    recovered_clawback_paise: d.recoveredClawbackPaise, credited_available_paise: d.creditedAvailablePaise, days_held: d.daysHeld }) }] },
  payouts: { columns: PAYOUTS, sources: [{ source: 'settlementRequests', collection: 'settlementRequests', timeField: 'requestedAt', organizerField: 'organizerUid', map: (id, d) => withInr({
    payout_id: id, requested_at: d.requestedAt, status: d.status, organizer_uid: d.organizerUid, amount_paise: d.amountPaise, reserved: d.reserved,
    approved_at: d.approvedAt, paid_at: d.paidAt, bank_reference: maskReference(d.utrNumber), destination: str(rec(d.payoutDestination).label),
    review_status: rec(d.payoutReview).status, transfer_exception_status: rec(d.transferException).status }) }] },
  refunds: { columns: REFUNDS, sources: [
    { source: 'registrationRefunds', collection: 'registrationRefunds', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'gateway refund (registration)', record_id: id, created_at: d.createdAt, status: d.status, refund_kind: str(rec(d.metadata).kind) ?? 'gateway', organizer_uid: d.organizerUid, event_slug: d.eventSlug,
      registration_id: d.registrationId, order_id: d.gatewayOrderId, gateway_payment_id: d.gatewayPaymentId, gateway_refund_id: id, amount_paise: d.amountPaise }) },
    { source: 'manualRegistrationRefunds', collection: 'manualRegistrationRefunds', timeField: 'requestedAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'manual refund', record_id: id, created_at: d.requestedAt, status: d.status, refund_kind: `manual (${String(d.method ?? '—')})`, organizer_uid: d.organizerUid, event_slug: d.eventSlug,
      registration_id: d.registrationId, order_id: d.orderId, gateway_payment_id: d.paymentId, gateway_refund_id: null, amount_paise: d.amountPaise }) },
    { source: 'organizerRefundRequests', collection: 'organizerRefundRequests', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'organizer refund request', record_id: id, created_at: d.createdAt, status: d.status, refund_kind: 'request', organizer_uid: d.organizerUid, event_slug: d.eventSlug,
      registration_id: d.registrationId, order_id: d.orderId, gateway_payment_id: d.paymentId, gateway_refund_id: d.gatewayRefundId, amount_paise: typeof d.approvedPaise === 'number' ? d.approvedPaise : d.requestedPaise }) },
  ] },
  holds_liabilities: { columns: HOLDS, sources: [
    { source: 'registrationCancellationLiabilities', collection: 'registrationCancellationLiabilities', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'cancellation liability', record_id: id, created_at: d.createdAt, status: d.status, classification: String(d.status).startsWith('resolved') ? 'resolved' : 'liability — refund owed to the attendee',
      organizer_uid: d.organizerUid, reference: str(rec(d.ledger).txId), amount_paise: rec(d.payment).chargedPaise ?? rec(d.amounts).chargedPaise, settled_part_paise: d.refundedPaise,
      outstanding_paise: d.outstandingRefundPaise, exposure_paise: rec(d.amounts).platformExposurePaise }) },
    { source: 'paymentDisputes', collection: 'paymentDisputes', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'payment dispute', record_id: id, created_at: d.createdAt, status: d.status, classification: d.status === 'won' || d.status === 'lost' ? `closed (${String(d.status)})` : 'potential exposure — not debt',
      organizer_uid: d.organizerUid, reference: d.ptxId, amount_paise: d.amountPaise, settled_part_paise: null, outstanding_paise: null, exposure_paise: d.exposurePaise }) },
    { source: 'walletClawbacks', collection: 'walletClawbacks', timeField: 'createdAt', organizerField: 'organizerUid', map: (id, d) => withInr({
      source: 'organizer debt', record_id: id, created_at: d.createdAt, status: d.status, classification: d.status === 'waived' ? 'waived — not owed' : d.status === 'recovered' ? 'recovered' : 'actual debt',
      organizer_uid: d.organizerUid, reference: d.transactionId, amount_paise: d.reversalAmountPaise,
      settled_part_paise: typeof d.recoveredAmountPaise === 'number' && typeof (d.offPlatformRecoveredAmountPaise ?? 0) === 'number' ? (d.recoveredAmountPaise as number) + ((d.offPlatformRecoveredAmountPaise as number | undefined) ?? 0) : null,
      outstanding_paise: d.status === 'waived' ? 0 : d.outstandingAmountPaise, exposure_paise: null }) },
  ] },
}

export interface ExportResult { csv: string; filename: string; status: ExportStatus; rows: number }

export async function buildExport(dataset: Dataset, range: ResolvedRange, organizerUid: string | null, nowMs = Date.now()): Promise<ExportResult> {
  const filters: Array<[string, string]> = [['Period (India time)', range.fromDay ? `${range.fromDay} to ${range.toDay} (inclusive)` : 'all time'], ['Organizer', organizerUid ?? 'all']]
  const notes: string[] = []
  let status: ExportStatus = 'COMPLETE'
  let columns: Column[], rows: Row[]
  if (dataset === 'reconciliation_exceptions') {
    const r = await readReconciliation(range, nowMs)
    columns = EXCEPTIONS
    rows = r.exceptions.filter(x => !organizerUid || x.organizerUid === organizerUid).map(x => withInr({
      ref: x.ref, group: x.group, category: x.category, kind: x.kind, severity: x.severity, state: x.state, record: `${x.record.collection}/${x.record.id}`,
      organizer_uid: x.organizerUid, event_slug: x.eventSlug, expected_paise: x.expectedPaise, observed_paise: x.observedPaise, difference_paise: x.differencePaise,
      sources: x.sources.join(' | '), reason: x.reason, detected_at: Date.parse(x.detectedAt), resolution: 'not tracked (no resolution record exists)' }))
    const partial = r.categories.filter(c => ['incomplete', 'failed', 'unavailable'].includes(c.state))
    if (partial.some(c => c.state !== 'unavailable')) status = 'INCOMPLETE'
    for (const c of partial) notes.push(`${c.label}: ${c.state} — ${c.reason}`)
    notes.push('Times are CALCULATION times: there is no persistent per-exception history, so no first-detected time exists.')
  } else {
    const spec = SPECS[dataset]
    columns = spec.columns
    const reads = await Promise.all(spec.sources.map(s => readSource(s, range, organizerUid)))
    const merged = reads.flatMap(r => r.rows).sort(compareRows)
    rows = merged.map(m => m.row)
    spec.sources.forEach((s, k) => {
      if (reads[k].truncated) { status = 'TRUNCATED'; notes.push(`${s.source}: more than ${EXPORT_ROW_CAP} records — only the newest ${EXPORT_ROW_CAP} are included. Narrow the period or filter by organizer.`) }
      if (reads[k].withoutTime > 0) { if (status === 'COMPLETE') status = 'INCOMPLETE'; notes.push(`${s.source}: ${reads[k].withoutTime} record(s) have no ${s.timeField} timestamp and cannot be placed in a period — not included.`) }
    })
  }
  const csv = buildCsv({ dataset: DATASET_LABEL[dataset], exportedAtMs: nowMs, filters, status, notes, columns, rows })
  const filename = `registerdesk-${dataset}-${range.fromDay ?? 'all'}_${range.toDay ?? 'now'}${organizerUid ? `-${organizerUid}` : ''}.csv`
  return { csv, filename, status, rows: rows.length }
}
