// P2.1G · Financial Reconciliation — the READ-ONLY reader. Server-only. Writes nothing (pinned by a source-text test).
//
// It gathers authoritative records with BOUNDED scans and reuses the existing calculations:
//   releasableAmountPaise (the release job's amount) · reconcileWalletBuckets (the wallet bucket reconciler) ·
//   readExceptions (P2.1F payout checks) · readLiabilities (P2.1D figures).
// The comparisons themselves are the pure functions in reconRules.ts. Each category is isolated: one failed read makes
// THAT category failed, never the page. Scope: the payment, release and refund checks cover the selected India-time
// period (by the record's own time); payouts, wallets and liabilities are CURRENT state (all time). Every scan is
// capped (SCAN_CAP); a capped scan makes its categories incomplete — never complete.

import type { DocumentSnapshot, Query } from 'firebase-admin/firestore'
import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { Metric } from '@/lib/finance/metric'
import type { ResolvedRange } from '@/lib/finance/dateRange'
import { releasableAmountPaise } from '@/lib/settlements/releaseAmount'
import { reconcileWalletBuckets } from '@/lib/reconciliation/wallets'
import { readExceptions as readPayoutExceptions } from '@/lib/settlements/payoutManagement'
import { readLiabilities } from '@/lib/finance/holdsLiabilities'
import { EXCEPTION_DEFS as PAYOUT_DEFS, type PayoutException } from '@/lib/settlements/payoutManagementRules'
import {
  exceptionOf, comparisonState, affectedPaise, topSeverity, paymentChecks, duplicateReferences, releaseChecks, reversalChecks,
  intentRefundChecks, uncountedRecordState, requestChecks, liabilityCheck, disputeCheck, clawbackCheck, walletBalanceDefects,
  partialLossRowCheck, chargebackReservationChecks, chargebackReservationMissingCheck, sortExceptions, rec, str, paise, ms,
  type CategoryResult, type ReconException, type ExceptionInput, type Group, type ReconState, type RefRow,
} from '@/lib/finance/reconciliation/reconRules'
// P2.3 · WS4-B step 6 — interrupted dispute-loss processing (pure, server-only; never imported by reconRules / the client)
import { lossProcessingCheck, liveProcessingOwner, lossProcessingAuditIds } from '@/lib/disputes/disputeLossProcessingRecon'

/** records read per source scan; beyond it the scan is capped and its categories incomplete */
export const SCAN_CAP = 2_000
/** wallets reconciled per calculation (each runs the bucket reconciler's own reads) */
export const WALLET_CAP = 100
/** targeted "release record exists?" look-ups for released ledger rows not found in the release scan */
export const TARGETED_CAP = 300
/** the daily reconciliation run is stale after this */
export const RUN_STALE_MS = 36 * 3_600_000

type Doc = Record<string, unknown>
type Snap = { id: string; data: Doc }
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200)

async function scan(q: Query, field: string | null, range: ResolvedRange, cap = SCAN_CAP): Promise<{ docs: Snap[]; capped: boolean }> {
  let x = q
  if (field && range.fromMs !== null && range.toMs !== null) x = x.where(field, '>=', Timestamp.fromMillis(range.fromMs)).where(field, '<', Timestamp.fromMillis(range.toMs))
  if (field) x = x.orderBy(field, 'desc')
  const snap = await x.limit(cap + 1).get()
  return { docs: snap.docs.slice(0, cap).map(d => ({ id: d.id, data: d.data() as Doc })), capped: snap.size > cap }
}
async function getMany(col: string, ids: string[]): Promise<Map<string, Doc | null>> {
  const out = new Map<string, Doc | null>()
  const uniq = [...new Set(ids.filter(i => /^[A-Za-z0-9_.:@-]{1,300}$/.test(i)))]
  for (let i = 0; i < uniq.length; i += 100) {
    const snaps: DocumentSnapshot[] = await adminDb.getAll(...uniq.slice(i, i + 100).map(id => adminDb.collection(col).doc(id)))
    for (const s of snaps) out.set(s.id, s.exists ? s.data() as Doc : null)
  }
  return out
}
async function inBatches<T, R>(xs: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < xs.length; i += n) out.push(...await Promise.all(xs.slice(i, i + n).map(fn)))
  return out
}

export interface ReconciliationResult {
  calculatedAt: string
  scope: { preset: string; fromDay: string | null; toDay: string | null; periodScoped: Group[]; currentState: Group[] }
  categories: CategoryResult[]
  exceptions: ReconException[]
  /** the existing daily reconciliation engine's latest run (lib/reconciliation) — shown, never added */
  dailyRun: { state: 'ok'; finishedAt: string | null; totalMismatches: number | null; totalUnverifiable: number | null; mismatchesByType: Record<string, number>; incompleteScans: string[]; stale: boolean } | { state: 'none' } | { state: 'failed'; error: string }
}

/** builds a category from its exceptions (comparison) — one place, so every category reports the same fields */
function category(group: Group, key: string, label: string, at: string, xs: ExceptionInput[], o: { compared: number; capped: boolean; uncomparable?: number; source: string; rule: string; scope: string; reason?: string }): { c: CategoryResult; xs: ReconException[] } {
  const ex = xs.map(x => exceptionOf(group, key, x, at))
  const state = comparisonState(ex, o)
  const counts = (s: string) => ex.filter(x => x.state === s).length
  const reason = o.reason ?? (state === 'match' ? `${o.compared} record(s) compared — all agree.`
    : state === 'pending' ? `${counts('pending')} record(s) in flight — not a mismatch.`
    : state === 'incomplete' ? `${o.capped ? `The scan stopped at its cap (${SCAN_CAP}); ` : ''}${(o.uncomparable ?? 0) + counts('incomplete')} record(s) could not be compared.`
    : state === 'potential_duplicate' ? `${counts('potential_duplicate')} record(s) share an identifier that should be unique.`
    : `${counts('mismatch')} confirmed mismatch(es).${o.capped ? ' The scan was capped — a lower bound.' : ''}`)
  // the amount is shown only when there ARE findings (pending items are in flight — not an amount in question)
  const findings = ex.filter(x => x.state !== 'pending')
  return { c: { key, group, label, state, count: o.compared, amountPaise: findings.length ? affectedPaise(findings) : null, amountLabel: findings.length ? 'Amount concerned by the exceptions' : null, source: o.source, rule: o.rule, calculatedAt: at, reason, severity: topSeverity(ex), exceptions: ex.length, coverage: { scanned: o.compared, capped: o.capped, scope: o.scope } }, xs: ex }
}
const failedCategory = (group: Group, key: string, label: string, at: string, source: string, rule: string, err: unknown): CategoryResult =>
  ({ key, group, label, state: 'failed', count: null, amountPaise: null, amountLabel: null, source, rule, calculatedAt: at, reason: `The records could not be read (${errText(err)}) — no verdict.`, severity: null, exceptions: 0, coverage: { scanned: null, capped: false, scope: '' } })
const unavailableCategory = (group: Group, key: string, label: string, at: string, source: string, rule: string, reason: string): CategoryResult =>
  ({ key, group, label, state: 'unavailable', count: null, amountPaise: null, amountLabel: null, source, rule, calculatedAt: at, reason, severity: null, exceptions: 0, coverage: { scanned: null, capped: false, scope: '' } })
const metricState = (m: Metric): ReconState => (m.state === 'exact' ? 'exact' : m.state === 'failed' ? 'failed' : m.state === 'unavailable' ? 'unavailable' : 'incomplete')
const figureCategory = (group: Group, key: string, label: string, amountLabel: string, m: Metric): CategoryResult =>
  ({ key, group, label, state: metricState(m), count: m.count, amountPaise: m.valuePaise, amountLabel, source: m.basis, rule: 'An outstanding figure read in full (aggregate) — not a comparison.', calculatedAt: m.calculatedAt, reason: m.issues.join(' ') || 'Read in full.', severity: null, exceptions: 0, coverage: { scanned: m.count, capped: false, scope: 'current state' } })

export async function readReconciliation(range: ResolvedRange, nowMs = Date.now()): Promise<ReconciliationResult> {
  const at = new Date(nowMs).toISOString()
  const period = range.fromDay ? `${range.fromDay} – ${range.toDay} (India time)` : 'all time'
  const cats: CategoryResult[] = []
  const exc: ReconException[] = []
  const push = (r: { c: CategoryResult; xs: ReconException[] }) => { cats.push(r.c); exc.push(...r.xs) }
  const organizersSeen = new Set<string>()

  // ── A · payments (+ D · the refunds recorded on the same payments) ──────────────────────────────────────────────
  const A_SRC = 'paymentIntents (created in the period) · registrations/{registrationId} · platformTransactions/ptx_{registrationId}'
  try {
    const intents = await scan(adminDb.collection('paymentIntents'), 'createdAt', range)
    const paid = intents.docs.filter(d => d.data.status === 'paid')
    const regIds = paid.map(p => str(p.data.registrationId)).filter((x): x is string => !!x)
    const [regs, ledgers] = await Promise.all([getMany('registrations', regIds), getMany('platformTransactions', regIds.map(r => `ptx_${r}`))])
    const regX: ExceptionInput[] = [], ledX: ExceptionInput[] = []
    let regUnc = 0, ledUnc = 0
    for (const p of paid) {
      const rid = str(p.data.registrationId)
      const r = paymentChecks({ id: p.id, intent: p.data, registration: rid ? regs.get(rid) ?? null : null, ledger: rid ? ledgers.get(`ptx_${rid}`) ?? null : null, nowMs })
      regX.push(...r.registration); ledX.push(...r.ledger); regUnc += r.uncomparable
      const l = rid ? ledgers.get(`ptx_${rid}`) : null
      if (l && str(l.organizerUid)) organizersSeen.add(l.organizerUid as string)
    }
    ledUnc = ledX.filter(x => x.state === 'incomplete').length
    push(category('payments', 'payment_registration', 'Paid payment ↔ registration', at, regX, { compared: paid.length, capped: intents.capped, uncomparable: regUnc, source: A_SRC, scope: period,
      rule: 'For every paid intent: registrations/{registrationId} exists; its amount = intent.amount; its payment order = the intent; its gateway payment id = the intent’s.' }))
    push(category('payments', 'payment_ledger', 'Paid payment ↔ ledger row', at, ledX, { compared: paid.filter(p => (paise(p.data.amount) ?? 0) > 0).length, capped: intents.capped, uncomparable: ledUnc, source: A_SRC, scope: period,
      rule: 'For every paid intent with amount > 0: ptx_{registrationId} exists (pending within 48 h — the ledger sweep window); order and payment ids agree; charged amount (financials.chargeAmountPaise, else grossAmountPaise) = intent.amount; currency INR on both.' }))
    // duplicates: one gateway payment on two paid intents, plus second payments the gateway path parked
    const holds = await adminDb.collection('failedRefunds').where('status', 'in', ['open', 'review']).where('kind', '==', 'duplicate_payment_hold').limit(SCAN_CAP + 1).get()
    const dupX = [
      ...duplicateReferences(paid.map(p => ({ collection: 'paymentIntents', id: p.id, reference: str(p.data.paymentId), organizerUid: p.data.organizerUid, eventSlug: p.data.eventSlug, amountPaise: paise(p.data.amount) })), 'gateway payment id'),
      ...holds.docs.slice(0, SCAN_CAP).map(h => ({ kind: 'second_payment_on_paid_order', severity: 'high' as const, state: 'potential_duplicate' as const, record: { collection: 'failedRefunds', id: h.id }, organizerUid: h.get('organizerUid'), eventSlug: h.get('eventSlug'), observedPaise: paise(h.get('amountPaise')),
        sources: [str(h.get('orderId')) ? `paymentIntents/${h.get('orderId')}` : ''].filter(Boolean), reason: 'A second captured payment on an already-paid order (held for review — it is not credited).' })),
    ]
    push(category('payments', 'payment_duplicates', 'Duplicate payment references', at, dupX, { compared: paid.length + Math.min(holds.size, SCAN_CAP), capped: intents.capped || holds.size > SCAN_CAP, source: `${A_SRC} · failedRefunds kind duplicate_payment_hold (open / review — all time)`, scope: period,
      rule: 'No gateway payment id on more than one paid intent (reversal ledger rows legitimately repeat it and are excluded); every open second-payment hold is listed.' }))
    const pendingIntents = intents.docs.filter(d => d.data.status === 'created' || d.data.status === 'registration_failed')
    const parked = pendingIntents.filter(d => d.data.status === 'registration_failed' && Object.keys(rec(d.data.capturedHold)).length)
    const pend = category('payments', 'payment_pending', 'Payments not completed', at, parked.map(d => ({ kind: 'captured_payment_parked', severity: 'medium' as const, state: 'pending' as const, record: { collection: 'paymentIntents', id: d.id }, organizerUid: d.data.organizerUid, eventSlug: d.data.eventSlug, observedPaise: paise(d.data.amount), sources: [`failedRefunds/${String(rec(d.data.capturedHold).holdId ?? '')}`], reason: 'Captured at the gateway but no registration — parked for review (not credited).' })),
      { compared: pendingIntents.length, capped: intents.capped, source: 'paymentIntents status created / registration_failed (created in the period)', scope: period,
        rule: 'Counted, not compared: a created intent is an open or abandoned checkout; registration_failed can still be recovered. Only a CAPTURED payment parked without a registration is listed.',
        reason: `${pendingIntents.length} intent(s) not completed (${pendingIntents.filter(d => d.data.status === 'created').length} created · ${pendingIntents.filter(d => d.data.status === 'registration_failed').length} registration_failed) — not mismatches.` })
    push({ c: { ...pend.c, state: intents.capped ? 'incomplete' : pendingIntents.length ? 'pending' : 'match' }, xs: pend.xs })

    // D · refunds on these payments
    const withRefunds = intents.docs.filter(d => d.data.status === 'paid')
    const countedIds = withRefunds.flatMap(d => Object.keys(rec(d.data.gatewayRefundsPaise)))
    const records = await getMany('registrationRefunds', countedIds)
    // WS4-H — the disputes and resolution audit rows the payments' chargeback reservations name (bounded by those payments)
    const cbEntries = withRefunds.flatMap(d => Object.entries(rec(d.data.disputeChargebacks)))
    const cbDisputes = await getMany('paymentDisputes', [...new Set(cbEntries.map(([k]) => k))])
    const cbAudits = await getMany('adminAuditLogs', cbEntries.map(([, v]) => str(rec(rec(v).resolution).auditId)).filter((x): x is string => !!x))
    const tot: ExceptionInput[] = [], recX: ExceptionInput[] = [], full: ExceptionInput[] = [], ops: ExceptionInput[] = []
    const opRefs: RefRow[] = []
    let refunded = 0
    for (const d of withRefunds) {
      const rid = str(d.data.registrationId)
      const r = intentRefundChecks({ id: d.id, intent: d.data, registration: rid ? regs.get(rid) ?? null : null, ledger: rid ? ledgers.get(`ptx_${rid}`) ?? null : null, records, nowMs })
      // WS4-G / WS4-H — the payment's chargeback reservations against their evidence (each entry's dispute and, for a resolved
      // one, its audit row — read in bounded batches below)
      tot.push(...chargebackReservationChecks(d.id, d.data, rid ? ledgers.get(`ptx_${rid}`) ?? null : null, { disputes: cbDisputes, audits: cbAudits }))
      if (!r.hasRefunds) continue
      refunded++
      tot.push(...r.totals); recX.push(...r.records); full.push(...r.full); ops.push(...r.operations); opRefs.push(...r.opRefs)
    }
    ops.push(...duplicateReferences(opRefs, 'gateway refund id', 'duplicate_refund_reference'))
    const D_SRC = 'paymentIntents (created in the period): gatewayRefundsPaise (gateway-confirmed), manualRefundsPaise, refundOperations · registrationRefunds/{refundId} · registrations · platformTransactions'
    push(category('refunds', 'refund_totals', 'Refunds ≤ amount charged', at, tot, { compared: refunded, capped: intents.capped, source: D_SRC, scope: period, rule: 'Σ gateway-confirmed refunds + Σ manual refunds ≤ intent.amount (whole paise).' }))
    push(category('refunds', 'refund_confirmed_records', 'Confirmed refund ↔ refund record', at, recX, { compared: countedIds.length, capped: intents.capped, source: D_SRC, scope: period, rule: 'Every refund the payment counts as gateway-confirmed has registrationRefunds/{refundId}, not failed, with the same amount.' }))
    push(category('refunds', 'refund_full_state', 'Full refund ↔ registration and ledger', at, full, { compared: refunded, capped: intents.capped, source: D_SRC, scope: period, rule: 'Σ confirmed = charge ⇒ registration refunded and ledger row refunded (a queued ledger reversal is pending).' }))
    push(category('refunds', 'refund_operations', 'Refund operations (outcome and duplicates)', at, ops, { compared: opRefs.length, capped: intents.capped, source: D_SRC, scope: period, rule: 'An operation attempted at the gateway with no refund linked after 30 min has an UNKNOWN outcome (pending — the amount stays reserved); no gateway refund id on two operations.' }))
  } catch (err) {
    for (const [g, k, l] of [['payments', 'payment_registration', 'Paid payment ↔ registration'], ['payments', 'payment_ledger', 'Paid payment ↔ ledger row'], ['payments', 'payment_duplicates', 'Duplicate payment references'], ['payments', 'payment_pending', 'Payments not completed'],
      ['refunds', 'refund_totals', 'Refunds ≤ amount charged'], ['refunds', 'refund_confirmed_records', 'Confirmed refund ↔ refund record'], ['refunds', 'refund_full_state', 'Full refund ↔ registration and ledger'], ['refunds', 'refund_operations', 'Refund operations (outcome and duplicates)']] as const) cats.push(failedCategory(g, k, l, at, A_SRC, '', err))
  }

  // ── D · refund records and requests created in the period ────────────────────────────────────────────────────────
  try {
    const recs = await scan(adminDb.collection('registrationRefunds'), 'createdAt', range)
    const orderIds = recs.docs.map(r => str(r.data.gatewayOrderId)).filter((x): x is string => !!x)
    const intents = await getMany('paymentIntents', orderIds)
    const xs: ExceptionInput[] = []
    for (const r of recs.docs) {
      const o = str(r.data.gatewayOrderId), it = o ? intents.get(o) ?? null : null
      const counted = new Set(Object.keys(rec(it?.gatewayRefundsPaise)))
      const pre = new Set(Object.keys(rec(it?.preSettlementRefunds)))
      const v = uncountedRecordState({ ...r.data, id: r.id }, counted, nowMs, pre)
      const base = { organizerUid: r.data.organizerUid, eventSlug: r.data.eventSlug, record: { collection: 'registrationRefunds', id: r.id }, observedPaise: paise(r.data.amountPaise), sources: o ? [`paymentIntents/${o}`] : [] }
      if (v.state === 'pending') xs.push({ ...base, kind: 'refund_awaiting_confirmation', severity: 'info', state: 'pending', reason: `Not yet counted by its payment — ${v.why}.` })
      if (v.state === 'beyond_charge') xs.push({ ...base, kind: 'refund_beyond_charge', severity: 'high', state: 'incomplete', reason: `Recorded at the gateway but deliberately not counted because ${v.why} — money beyond the charge, under Super Admin review. Not confirmed, not excluded.` })
      if (v.state === 'unconfirmed') xs.push({ ...base, kind: 'refund_unconfirmed', severity: 'medium', state: 'incomplete', reason: `Not counted by its payment — ${v.why}. Not called a mismatch: it may be a legacy record.` })
    }
    push(category('refunds', 'refund_records_counted', 'Refund record ↔ gateway confirmation', at, xs, { compared: recs.docs.length, capped: recs.capped, source: 'registrationRefunds (created in the period) · paymentIntents/{gatewayOrderId}.gatewayRefundsPaise', scope: period,
      rule: 'A refund record should become counted by its payment once the gateway confirms it. Awaiting confirmation (gateway pending, review open, < 24 h) is PENDING; refunds of another captured payment (duplicatePaymentRefund) and pre-settlement refunds (stamped on the intent) are EXCLUDED by design; refunds beyond the charge (reviewReasons refund_exceeds_charge / refund_after_full) are listed as incomplete, under review; older ones are UNCONFIRMED (incomplete).' }))
  } catch (err) { cats.push(failedCategory('refunds', 'refund_records_counted', 'Refund record ↔ gateway confirmation', at, 'registrationRefunds', '', err)) }

  try {
    const reqs = await scan(adminDb.collection('organizerRefundRequests'), 'createdAt', range)
    const [intents, regs] = await Promise.all([
      getMany('paymentIntents', reqs.docs.map(r => str(r.data.orderId)).filter((x): x is string => !!x)),
      getMany('registrations', reqs.docs.map(r => str(r.data.registrationId)).filter((x): x is string => !!x)),
    ])
    const xs: ExceptionInput[] = []
    for (const r of reqs.docs) xs.push(...requestChecks(r.id, r.data, str(r.data.orderId) ? intents.get(r.data.orderId as string) ?? null : null, str(r.data.registrationId) ? regs.get(r.data.registrationId as string) ?? null : null))
    xs.push(...duplicateReferences(reqs.docs.map(r => ({ collection: 'organizerRefundRequests', id: r.id, reference: str(r.data.gatewayRefundId), organizerUid: r.data.organizerUid, eventSlug: r.data.eventSlug, amountPaise: paise(r.data.approvedPaise) })), 'gateway refund id', 'duplicate_refund_reference'))
    push(category('refunds', 'refund_requests', 'Refund request ↔ gateway operation', at, xs, { compared: reqs.docs.length, capped: reqs.capped, source: 'organizerRefundRequests (created in the period) · paymentIntents.refundOperations.rr_{requestId} · registrations.refundId', scope: period,
      rule: 'processed ⇒ its operation is processed with the same gateway refund id (a full-refund request links through the registration); processing / approved-without-refund are pending; one gateway refund id per request.' }))
  } catch (err) { cats.push(failedCategory('refunds', 'refund_requests', 'Refund request ↔ gateway operation', at, 'organizerRefundRequests', '', err)) }

  try {
    const c = (await adminDb.collection('gatewayRefunds').where('review.state', '==', 'open').count().get()).data().count
    cats.push({ key: 'gateway_refund_reviews', group: 'refunds', label: 'Non-registration gateway refunds under review', state: c ? 'pending' : 'exact', count: c, amountPaise: null, amountLabel: null, source: 'gatewayRefunds review.state open (all time)', rule: 'Counted, not compared: refunds with no registration or payment intent, awaiting a Super Admin review (Finance Console › Gateway refunds).', calculatedAt: at, reason: c ? `${c} awaiting review — not mismatches.` : 'None awaiting review.', severity: null, exceptions: 0, coverage: { scanned: c, capped: false, scope: 'current state' } })
  } catch (err) { cats.push(failedCategory('refunds', 'gateway_refund_reviews', 'Non-registration gateway refunds under review', at, 'gatewayRefunds', '', err)) }
  cats.push(unavailableCategory('refunds', 'refund_gateway_unrecorded', 'Refunded at the gateway, never recorded', at, 'Gateway refund data', 'Gateway refunds with no internal record at all', 'A refund whose webhook never arrived leaves no internal trace, and the gateway is not queried from this page. Only refunds the payment already counts are checked (Confirmed refund ↔ refund record).'))
  cats.push(unavailableCategory('refunds', 'donation_refunds', 'Donation refunds', at, 'donations · donationRefunds', '—', 'Checked by the daily reconciliation run (donation refund and ledger reconcilers) — see its latest run below; not re-derived here.'))

  // ── B · settlements & releases (released in the period) ─────────────────────────────────────────────────────────
  const B_SRC = 'settlementReleases (released in the period) · platformTransactions/{transactionId} · releasableAmountPaise (the release job’s amount)'
  try {
    const rels = await scan(adminDb.collection('settlementReleases'), 'releasedAt', range)
    const ledgers = await getMany('platformTransactions', rels.docs.map(r => str(r.data.transactionId)).filter((x): x is string => !!x))
    const recX: ExceptionInput[] = [], amtX: ExceptionInput[] = [], splitX: ExceptionInput[] = []
    let amtUnc = 0, splitUnc = 0
    for (const r of rels.docs) {
      const tx = str(r.data.transactionId), l = tx ? ledgers.get(tx) ?? null : null
      let rel: number | null = null
      try { rel = l ? releasableAmountPaise(l) : null } catch { rel = null }
      const v = releaseChecks({ id: r.id, release: r.data, ledger: l, releasablePaise: rel })
      recX.push(...v.record); amtX.push(...v.amount); splitX.push(...v.split)
      if (v.amountUncomparable) amtUnc++
      if (v.splitUncomparable) splitUnc++
      if (str(r.data.organizerUid)) organizersSeen.add(r.data.organizerUid as string)
    }
    // released ledger rows in the period must each have exactly one release record
    const released = await scan(adminDb.collection('platformTransactions').where('releaseStatus', '==', 'released'), 'releasedAt', range)
    const byTx = new Map<string, number>()
    for (const r of rels.docs) { const t = str(r.data.transactionId); if (t) byTx.set(t, (byTx.get(t) ?? 0) + 1) }
    const dupX: ExceptionInput[] = [...byTx].filter(([, n]) => n > 1).flatMap(([t, n]) => rels.docs.filter(r => r.data.transactionId === t).map(r => ({
      kind: 'duplicate_release_record', severity: 'high' as const, state: 'potential_duplicate' as const, record: { collection: 'settlementReleases', id: r.id }, organizerUid: r.data.organizerUid, observedPaise: paise(r.data.amountPaise), sources: [`platformTransactions/${t}`], reason: `${n} release records for one ledger row — it may have been credited more than once.` })))
    const missing = released.docs.filter(d => !byTx.has(d.id))
    const checked = missing.slice(0, TARGETED_CAP)
    const found = await inBatches(checked, 10, async d => [d, (await adminDb.collection('settlementReleases').where('transactionId', '==', d.id).limit(3).get()).size] as const)
    for (const [d, n] of found) {
      if (n === 0) recX.push({ kind: 'released_without_release_record', severity: 'high', state: 'mismatch', record: { collection: 'platformTransactions', id: d.id }, organizerUid: d.data.organizerUid, eventSlug: d.data.entityId, observedPaise: paise(d.data.netSettlementPaise), reason: 'The ledger row is released but no release record exists — the credit cannot be evidenced.' })
      if (n > 1) dupX.push({ kind: 'duplicate_release_record', severity: 'high', state: 'potential_duplicate', record: { collection: 'platformTransactions', id: d.id }, organizerUid: d.data.organizerUid, eventSlug: d.data.entityId, observedPaise: paise(d.data.netSettlementPaise), reason: `${n} release records for one ledger row.` })
    }
    const recCapped = rels.capped || released.capped || missing.length > TARGETED_CAP
    push(category('settlements', 'release_records', 'Release record ↔ ledger row', at, recX, { compared: rels.docs.length + released.docs.length, capped: recCapped, source: `${B_SRC} · platformTransactions releaseStatus released (released in the period)`, scope: period,
      rule: 'Every release record’s ledger row exists, is released and names the same organizer; every released ledger row has a release record.' }))
    push(category('settlements', 'release_amounts', 'Released amount ↔ release job amount', at, amtX, { compared: rels.docs.length, capped: rels.capped, uncomparable: amtUnc, source: B_SRC, scope: period,
      rule: 'release.amountPaise = releasableAmountPaise(row) = max(0, net − manual reversals − gateway partial reversals). A row with a recorded reversal is not compared (the amount at release time cannot be reconstructed).' }))
    push(category('settlements', 'release_credit_split', 'Released amount ↔ credited + debt recovered', at, splitX, { compared: rels.docs.length, capped: rels.capped, uncomparable: splitUnc, source: B_SRC, scope: period,
      rule: 'release.amountPaise = recoveredClawbackPaise + creditedAvailablePaise (records from before the split was recorded are not comparable).' }))
    push(category('settlements', 'release_duplicates', 'Duplicate release records', at, dupX, { compared: rels.docs.length, capped: recCapped, source: B_SRC, scope: period, rule: 'At most one release record per ledger row.' }))
    // reversal rows behind every recorded manual / gateway-partial refund on the rows read above
    const rows = new Map<string, Doc>()
    for (const [id, l] of ledgers) if (l) rows.set(id, l)
    for (const d of released.docs) rows.set(d.id, d.data)
    // P2.3 · WS4-C — every row carrying a dispute PARTIAL loss (current state, whatever its release date: a partial loss is
    // applied after release). A range on ONE nested field — the automatic single-field index; bounded.
    const partialLossRows = await adminDb.collection('platformTransactions').where('disputePartialLoss.reversedNetPaise', '>', 0).limit(SCAN_CAP + 1).get()
    for (const d of partialLossRows.docs.slice(0, SCAN_CAP)) rows.set(d.id, d.data() as Doc)
    const wanted: string[] = []
    for (const [, l] of rows) {
      for (const r of (Array.isArray(rec(l.manualRefund).refundIds) ? rec(l.manualRefund).refundIds as unknown[] : [])) if (typeof r === 'string') wanted.push(`ptx_mrefund_${r}`)
      for (const r of (Array.isArray(rec(l.gatewayPartialRefund).refundIds) ? rec(l.gatewayPartialRefund).refundIds as unknown[] : [])) if (typeof r === 'string') wanted.push(`ptx_${str(l.sourceId)}_partial_${r}`)
      for (const r of (Array.isArray(rec(l.disputePartialLoss).disputeIds) ? rec(l.disputePartialLoss).disputeIds as unknown[] : [])) if (typeof r === 'string') wanted.push(`ptx_${str(l.sourceId)}_dsppartial_${r}`)
    }
    const revRows = await getMany('platformTransactions', wanted)
    const revX: ExceptionInput[] = []
    let revCompared = 0
    for (const [id, l] of rows) { const v = reversalChecks(id, l, revRows); revX.push(...v.out, ...partialLossRowCheck(id, l)); revCompared += v.compared }
    push(category('settlements', 'reversal_consistency', 'Refund reversals ↔ reversal rows', at, revX, { compared: revCompared, capped: recCapped || partialLossRows.size > SCAN_CAP, source: 'platformTransactions manualRefund / gatewayPartialRefund / disputePartialLoss on the rows above (+ every row with disputePartialLoss.reversedNetPaise > 0) · ptx_mrefund_{id} · ptx_{registrationId}_partial_{refundId} · ptx_{registrationId}_dsppartial_{disputeId}', scope: period,
      rule: 'Every refund / dispute id recorded on a row has its reversal row, and Σ (−reversal row net) = the reversed net recorded on the row. A row with a dispute partial loss names one dispute, stays within the one cumulative cap (manual + gateway partial + dispute partial ≤ net), keeps the fee shares within its platform fee, and is never also reversed in place by a dispute.' }))
  } catch (err) {
    for (const [k, l] of [['release_records', 'Release record ↔ ledger row'], ['release_amounts', 'Released amount ↔ release job amount'], ['release_credit_split', 'Released amount ↔ credited + debt recovered'], ['release_duplicates', 'Duplicate release records'], ['reversal_consistency', 'Refund reversals ↔ reversal rows']] as const) cats.push(failedCategory('settlements', k, l, at, B_SRC, '', err))
  }

  // ── C · payouts (current state — the P2.1F checks) ───────────────────────────────────────────────────────────────
  const C_MAP: Array<[string, string, string[], string]> = [
    ['payout_reservations', 'Payout request ↔ wallet reservation', ['open_above_reserved', 'reserved_above_open', 'unreserved_open_request'], 'organizerRevenueWallets.inTransitPaise = Σ open reserved payout requests (a reservation left after a payout closed shows as “more reserved than its open payouts”).'],
    ['payout_debits', 'Paid payout ↔ wallet debit', ['settled_below_paid', 'settled_above_paid'], 'organizerRevenueWallets.settledPaise = Σ paid payout amounts (mark-paid adds the full amount).'],
    ['payout_evidence', 'Paid payout ↔ bank reference and confirmation', ['paid_without_reference', 'paid_reference_invalid', 'paid_reference_unreserved', 'paid_without_confirmation', 'paid_without_date'], 'Every paid payout has a recordable bank reference reserved to it and a recorded “transfer completed” confirmation.'],
    ['payout_duplicates', 'Duplicate bank references', ['duplicate_reference'], 'One bank reference per paid payout.'],
    ['payout_unresolved', 'Payouts awaiting a decision', ['review_open', 'exception_pending', 'stale_approval'], 'Open reviews, pending transfer exceptions and stale approvals — pending, not mismatches.'],
    ['payout_data_quality', 'Payout amounts (data quality)', ['malformed_amount'], 'Every payout amount is a positive whole number of paise (rejected payouts included — low severity, no liability implied).'],
  ]
  try {
    const p = await readPayoutExceptions(nowMs)
    const stateOf = (x: PayoutException) => (x.kind === 'duplicate_reference' ? 'potential_duplicate' : ['review_open', 'exception_pending', 'stale_approval'].includes(x.kind) ? 'pending' : x.kind === 'malformed_amount' ? 'incomplete' : 'mismatch') as ExceptionInput['state']
    const toInput = (x: PayoutException): ExceptionInput => {
      const d = x.detail
      const exp = typeof d.paidPayoutsPaise === 'number' ? d.paidPayoutsPaise : typeof d.openReservedPayoutsPaise === 'number' ? d.openReservedPayoutsPaise : null
      const obs = typeof d.walletSettledPaise === 'number' ? d.walletSettledPaise : typeof d.walletReservedPaise === 'number' ? d.walletReservedPaise : typeof d.amountPaise === 'number' ? d.amountPaise : null
      return { kind: x.kind, severity: x.severity, state: stateOf(x), record: { collection: x.subject.type === 'payout' ? 'settlementRequests' : 'organizerRevenueWallets', id: x.subject.id }, organizerUid: x.organizerUid,
        expectedPaise: exp, observedPaise: obs, sources: [`P2.1F: ${PAYOUT_DEFS[x.kind].source}`], reason: `${PAYOUT_DEFS[x.kind].label}.${Object.entries(d).filter(([k]) => !/Paise$/.test(k)).map(([k, v]) => ` ${k}: ${v ?? '—'}`).join(';')}` }
    }
    for (const [key, label, kinds, rule] of C_MAP) {
      const xs = p.exceptions.filter(x => kinds.includes(x.kind)).map(toInput)
      push(category('payouts', key, label, at, xs, { compared: 0, capped: p.state !== 'exact', source: 'settlementRequests · payoutTransferReferences · organizerRevenueWallets · adminAuditLogs settlement.paid (the P2.1F Payout Management checks)', scope: 'current state (all time)', rule,
        reason: undefined }))
      const last = cats[cats.length - 1]
      last.count = null
      last.coverage = { scanned: null, capped: p.state !== 'exact', scope: 'current state (all time)' }
      if (p.state !== 'exact' && last.state === 'match') { last.state = 'incomplete'; last.reason = `No exception found, but ${p.issues.join('; ')}.` }
      else if (last.state === 'match') last.reason = 'No exception found in the payout records.'
    }
  } catch (err) { for (const [k, l] of C_MAP) cats.push(failedCategory('payouts', k, l, at, 'settlementRequests (P2.1F checks)', '', err)) }

  // ── E · wallets (current state) ──────────────────────────────────────────────────────────────────────────────────
  const E_SRC = 'organizerRevenueWallets · reconcileWalletBuckets (the wallet bucket reconciler: Σ ledger nets, releases, payouts, clawbacks)'
  try {
    const ws = await adminDb.collection('organizerRevenueWallets').orderBy('__name__').limit(WALLET_CAP + 1).get()
    const wallets = ws.docs.slice(0, WALLET_CAP)
    const balX: ExceptionInput[] = [], resX: ExceptionInput[] = []
    let unverifiable = 0
    await inBatches(wallets, 5, async w => {
      const d = w.data() as Doc
      const R = { collection: 'organizerRevenueWallets', id: w.id }
      const bad = walletBalanceDefects(d)
      if (bad.length) { balX.push({ kind: 'malformed_balance', severity: 'high', state: 'incomplete', record: R, organizerUid: w.id, reason: `Not whole paise: ${bad.join(', ')} — the wallet cannot be compared.` }); return }
      try {
        const r = await reconcileWalletBuckets(w.id, d as Parameters<typeof reconcileWalletBuckets>[1])
        for (const b of r.buckets) {
          if (b.verdict === 'mismatch') balX.push({ kind: 'wallet_bucket_mismatch', severity: 'high', state: 'mismatch', record: R, organizerUid: w.id, expectedPaise: b.expected, observedPaise: b.stored, reason: `${b.bucket} differs from the balance derived from the ledger, releases, payouts and debts.` })
          if (b.verdict === 'unverifiable') unverifiable++
        }
        if (r.inTransitExcessPaise > 0) resX.push({ kind: 'reservation_exceeds_available', severity: 'high', state: 'mismatch', record: R, organizerUid: w.id, expectedPaise: 0, observedPaise: r.inTransitExcessPaise, reason: 'More is reserved for payouts than the wallet has available.' })
      } catch (err) { balX.push({ kind: 'wallet_check_failed', severity: 'medium', state: 'failed', record: R, organizerUid: w.id, reason: `The wallet could not be reconciled (${errText(err)}).` }) }
    })
    const failedOne = balX.some(x => x.state === 'failed')
    const bal = category('wallets', 'wallet_balances', 'Wallet balances ↔ derived balances', at, balX, { compared: wallets.length, capped: ws.size > WALLET_CAP, uncomparable: unverifiable, source: E_SRC, scope: 'current state', rule: 'pending, available, in transit and settled each equal the value the bucket reconciler derives from the authoritative records (no historical balance is inferred — there are no snapshots).' })
    if (failedOne && bal.c.state === 'failed') { bal.c.state = 'incomplete'; bal.c.reason = `Some wallets could not be reconciled; ${bal.c.reason}` }
    push(bal)
    push(category('wallets', 'wallet_reservations', 'Payout reservations within available', at, resX, { compared: wallets.length, capped: ws.size > WALLET_CAP, source: E_SRC, scope: 'current state', rule: 'inTransitPaise ≤ availablePaise.' }))
    // every organizer credited in the period has a wallet
    const owners = [...organizersSeen]
    const owned = await getMany('organizerRevenueWallets', owners)
    push(category('wallets', 'wallet_presence', 'Credited organizer ↔ wallet', at, owners.filter(o => owned.get(o) === null).map(o => ({ kind: 'wallet_missing', severity: 'high' as const, state: 'mismatch' as const, record: { collection: 'organizerRevenueWallets', id: o }, organizerUid: o, reason: 'Ledger rows or releases credit this organizer, but there is no revenue wallet.' })),
      { compared: owners.length, capped: false, source: 'organizers named by the ledger rows and release records read above · organizerRevenueWallets', scope: period, rule: 'Every organizer credited by a ledger row or a release has a revenue wallet.' }))
    const claws = await adminDb.collection('walletClawbacks').limit(SCAN_CAP + 1).get()
    const cx = claws.docs.slice(0, SCAN_CAP).flatMap(c => clawbackCheck(c.id, c.data() as Doc))
    push(category('wallets', 'clawback_arithmetic', 'Debts: reversal = recovered + outstanding', at, cx, { compared: Math.min(claws.size, SCAN_CAP), capped: claws.size > SCAN_CAP, source: 'walletClawbacks (all)', scope: 'current state', rule: 'reversalAmountPaise = recoveredAmountPaise + outstandingAmountPaise + offPlatformRecoveredAmountPaise (a waiver changes only the status).' }))
  } catch (err) { for (const [k, l] of [['wallet_balances', 'Wallet balances ↔ derived balances'], ['wallet_reservations', 'Payout reservations within available'], ['wallet_presence', 'Credited organizer ↔ wallet'], ['clawback_arithmetic', 'Debts: reversal = recovered + outstanding']] as const) cats.push(failedCategory('wallets', k, l, at, E_SRC, '', err)) }
  cats.push(unavailableCategory('wallets', 'wallet_history', 'Historical wallet balances', at, 'organizerRevenueWallets', '—', 'The wallet keeps current balances only — no per-entry ledger and no snapshots — so a balance at a past date cannot be reconstructed.'))
  cats.push(unavailableCategory('wallets', 'clawback_recovery_history', 'Debt recoveries ↔ releases', at, 'walletClawbacks · settlementReleases.clawbackRecoveries', '—', 'The initial wallet debit of a debt is not stored on its own, so recovered amounts cannot be matched to release-time recoveries exactly.'))

  // ── F · holds & liabilities (current state) ──────────────────────────────────────────────────────────────────────
  try {
    const L = await readLiabilities()
    const f = (key: string, label: string, amountLabel: string, m: Metric | undefined) => { if (m) cats.push(figureCategory('liabilities', key, label, amountLabel, m)) }
    f('cancellation_outstanding_open', 'Cancellation refunds owed (open)', 'Owed to attendees — liability', L.lines.cancellationOpen)
    f('cancellation_outstanding_partial', 'Cancellation refunds owed (partially refunded)', 'Owed to attendees — liability', L.lines.cancellationPartial)
    f('cancellation_exposure', 'Cancellation exposure (organizer already paid)', 'Potential exposure — not debt', L.lines.cancellationExposure)
    f('dispute_exposure', 'Dispute exposure', 'Potential exposure — not debt', L.lines.disputesProtected)
    f('clawback_outstanding_open', 'Organizer debt outstanding (open)', 'Actual debt', L.lines.clawbackOpen)
    f('clawback_outstanding_partial', 'Organizer debt outstanding (partially recovered)', 'Actual debt', L.lines.clawbackPartial)
    f('refunds_in_flight', 'Refunds in flight', 'Unresolved refunds', L.lines.fullRefundsInFlight)
    f('refunds_gateway_pending', 'Refunds pending at the gateway', 'Unresolved refunds', L.lines.gatewayPendingRecorded)
    f('refunds_manual_pending', 'Manual refunds pending', 'Unresolved refunds', L.lines.manualPending)
  } catch (err) { cats.push(failedCategory('liabilities', 'liability_figures', 'Liability figures', at, 'P2.1D readLiabilities', '', err)) }
  try {
    const open = await adminDb.collection('registrationCancellationLiabilities').where('status', 'in', ['open', 'partially_refunded']).limit(SCAN_CAP + 1).get()
    push(category('liabilities', 'cancellation_liabilities', 'Cancellation liability arithmetic', at, open.docs.slice(0, SCAN_CAP).flatMap(d => liabilityCheck(d.id, d.data() as Doc)), { compared: Math.min(open.size, SCAN_CAP), capped: open.size > SCAN_CAP, source: 'registrationCancellationLiabilities status open / partially_refunded', scope: 'current state', rule: 'outstandingRefundPaise = max(0, charged − refunded), as last reconciled.' }))
  } catch (err) { cats.push(failedCategory('liabilities', 'cancellation_liabilities', 'Cancellation liability arithmetic', at, 'registrationCancellationLiabilities', '', err)) }
  try {
    const [held, lost, lostAfterWon, applied, processing] = await Promise.all([
      adminDb.collection('paymentDisputes').where('holdActive', '==', true).limit(SCAN_CAP + 1).get(),
      adminDb.collection('paymentDisputes').where('status', '==', 'lost').where('lossApplied', '==', false).limit(SCAN_CAP + 1).get(),
      // P2.3 · WS4-D1 (D-P3) — won, then reported lost (array-contains: the automatic single-field index; bounded)
      adminDb.collection('paymentDisputes').where('reviewReasons', 'array-contains', 'lost_after_won').limit(SCAN_CAP + 1).get(),
      // P2.3 · WS4-D3 — losses applied: their summaries are checked against the row (bounded; single-field index)
      adminDb.collection('paymentDisputes').where('lossApplied', '==', true).limit(SCAN_CAP + 1).get(),
      // P2.3 · WS4-B step 6 — LIVE dispute-loss requests (resume / confirm), wherever the dispute stands (equality-in on one
      // nested field: the automatic single-field index; bounded)
      adminDb.collection('paymentDisputes').where('lossResume.state', 'in', ['authorized', 'executing']).limit(SCAN_CAP + 1).get(),
    ])
    // P2.3 · WS4-G — disputes with recorded partial LOST evidence: their payment must reserve its gross (array-contains: the
    // automatic single-field index; bounded) — the intents are read by their order ids (getMany, bounded by the scan)
    const partialLost = await adminDb.collection('paymentDisputes').where('reviewReasons', 'array-contains', 'partial_or_mismatched_dispute_amount').limit(SCAN_CAP + 1).get()
    // WS4-H (H3) — full LOSTs awaiting application: lost and not applied (the 'lost' scan above) or recorded while in review
    const lostInReview = await adminDb.collection('paymentDisputes').where('reviewReasons', 'array-contains', 'lost_while_in_review').limit(SCAN_CAP + 1).get()
    const reservationDocs = [...partialLost.docs.slice(0, SCAN_CAP), ...lostInReview.docs.slice(0, SCAN_CAP), ...lost.docs.slice(0, SCAN_CAP)]
      .filter((d, i, all) => all.findIndex(x => x.id === d.id) === i)
    const plIntents = await getMany('paymentIntents', reservationDocs.map(d => str(d.get('orderId'))).filter((x): x is string => !!x))
    const reservationX = reservationDocs.flatMap(d => { const o = str(d.get('orderId')); return chargebackReservationMissingCheck(d.id, d.data() as Doc, o ? plIntents.get(o) ?? null : null) })
    const docs = [...held.docs.slice(0, SCAN_CAP), ...lost.docs.slice(0, SCAN_CAP), ...lostAfterWon.docs.slice(0, SCAN_CAP), ...applied.docs.slice(0, SCAN_CAP), ...processing.docs.slice(0, SCAN_CAP)]
    // how many disputes hold each row's reversal (attribution — over the bounded scan; a capped scan is reported as capped)
    const appliedOnRow = new Map<string, number>()
    for (const d of applied.docs.slice(0, SCAN_CAP)) { const p = str(d.get('ptxId')); if (p) appliedOnRow.set(p, (appliedOnRow.get(p) ?? 0) + 1) }
    const ledgers = await getMany('platformTransactions', docs.map(d => str(d.get('ptxId'))).filter((x): x is string => !!x))
    const seen = new Set<string>()
    const unique = docs.filter(d => (seen.has(d.id) ? false : (seen.add(d.id), true)))
    // WS4-B step 6 — the LIVE requests' own audit rows (authorization + superseded): read only for live records (bounded by them)
    const owners = new Map<string, string>()
    for (const d of unique) { const o = liveProcessingOwner(d.data() as Doc); if (o) owners.set(d.id, o.requestId) }
    const audits = await getMany('adminAuditLogs', [...owners].flatMap(([id, rid]) => { const a = lossProcessingAuditIds(id, rid); return [a.authorized, a.superseded] }))
    // WS4-C — each applied PARTIAL loss's own negative row (bounded by the applied scan)
    const partialRowIdOf = (d: (typeof unique)[number]) => (rec(d.get('loss')).kind === 'partial' && str(d.get('registrationId')) ? `ptx_${str(d.get('registrationId'))}_dsppartial_${d.id}` : null)
    const partialRows = await getMany('platformTransactions', unique.map(partialRowIdOf).filter((x): x is string => !!x))
    const xs = unique.flatMap(d => {
      const data = d.data() as Doc, ptx = str(d.get('ptxId')), ledger = ptx ? ledgers.get(ptx) ?? null : null
      const onRow = appliedOnRow.get(ptx ?? '') ?? 0
      const rid = owners.get(d.id), ids = rid ? lossProcessingAuditIds(d.id, rid) : null
      const pid = partialRowIdOf(d)
      return [
        ...disputeCheck(d.id, data, ledger, { lossAppliedOnRow: onRow, ...(pid ? { partialRow: partialRows.get(pid) ?? null } : {}) }),
        ...lossProcessingCheck(d.id, data, ledger, {
          nowMs, otherDisputesApplied: Math.max(0, onRow - (data.lossApplied === true ? 1 : 0)),
          audits: ids ? { authorized: audits.get(ids.authorized) ?? null, supersededExists: !!audits.get(ids.superseded) } : null,
        }),
      ]
    })
    xs.push(...reservationX)
    push(category('liabilities', 'dispute_holds', 'Dispute hold ↔ ledger row', at, xs, { compared: seen.size + partialLost.size, capped: held.size > SCAN_CAP || lost.size > SCAN_CAP || lostAfterWon.size > SCAN_CAP || applied.size > SCAN_CAP || processing.size > SCAN_CAP || partialLost.size > SCAN_CAP || lostInReview.size > SCAN_CAP, source: 'paymentDisputes holdActive / lost awaiting reversal / lost after won / loss applied / live loss request · platformTransactions.disputeHolds · the live requests\' audit rows', scope: 'current state', rule: 'An active dispute HOLD is on its ledger row (otherwise the funds could be released); a lost dispute awaiting its reversal is pending; a dispute won and then reported lost is protected (hold or reservation) unless its settlement is reversed; a dispute loss summary agrees with its reversed row (dispute_loss_summary_mismatch); an interrupted or inconsistent resume / full-loss confirmation request is reported (dispute_loss_processing_incomplete — report only; it is recovered from the dispute).' }))
  } catch (err) { cats.push(failedCategory('liabilities', 'dispute_holds', 'Dispute hold ↔ ledger row', at, 'paymentDisputes', '', err)) }

  // the existing daily engine's latest run (freshness)
  let dailyRun: ReconciliationResult['dailyRun']
  try {
    const s = await adminDb.collection('reconciliationRuns').orderBy('finishedAt', 'desc').limit(1).get()
    if (s.empty) dailyRun = { state: 'none' }
    else {
      const d = s.docs[0].data() as Doc, fin = ms(d.finishedAt)
      dailyRun = { state: 'ok', finishedAt: fin === null ? null : new Date(fin).toISOString(), totalMismatches: paise(d.totalMismatches), totalUnverifiable: paise(d.totalUnverifiable),
        mismatchesByType: Object.fromEntries(Object.entries(rec(d.mismatchesByType)).filter(([, v]) => typeof v === 'number')) as Record<string, number>,
        incompleteScans: Array.isArray(d.incompleteScans) ? (d.incompleteScans as unknown[]).map(String).slice(0, 20) : [], stale: fin === null || nowMs - fin > RUN_STALE_MS }
    }
  } catch (err) { dailyRun = { state: 'failed', error: errText(err) } }
  const freshness: ExceptionInput[] = dailyRun.state === 'ok' && dailyRun.stale ? [{ kind: 'stale_reconciliation_run', severity: 'medium', state: 'incomplete', record: { collection: 'reconciliationRuns', id: 'latest' }, reason: `The daily reconciliation run last finished ${dailyRun.finishedAt ?? 'at an unknown time'} — older than 36 hours.` }] : []
  if (dailyRun.state === 'failed') cats.push(failedCategory('liabilities', 'reconciliation_freshness', 'Daily reconciliation run', at, 'reconciliationRuns', '', dailyRun.error))
  else if (dailyRun.state === 'none') cats.push(unavailableCategory('liabilities', 'reconciliation_freshness', 'Daily reconciliation run', at, 'reconciliationRuns', 'The latest run finished within 36 hours', 'No daily reconciliation run has been recorded.'))
  else push(category('liabilities', 'reconciliation_freshness', 'Daily reconciliation run', at, freshness, { compared: 1, capped: false, source: 'reconciliationRuns (latest)', scope: 'current state', rule: 'The latest daily run (lib/reconciliation, report-only for money) finished within 36 hours.',
    reason: freshness.length ? undefined : `Finished ${dailyRun.finishedAt} — ${dailyRun.totalMismatches ?? '—'} mismatch(es), ${dailyRun.totalUnverifiable ?? '—'} unverifiable (its own findings; shown, not added).` }))

  return {
    calculatedAt: at,
    scope: { preset: range.preset, fromDay: range.fromDay, toDay: range.toDay, periodScoped: ['payments', 'settlements', 'refunds'], currentState: ['payouts', 'wallets', 'liabilities'] },
    categories: cats, exceptions: sortExceptions(exc), dailyRun,
  }
}
