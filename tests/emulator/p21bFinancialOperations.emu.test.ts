// P2.1B — the Super Admin Financial Operations overview on REAL Firestore (emulator), through the real route:
// every metric against hand-computed fixtures; exact zero vs failed; holds deduplicated (dispute + non-dispute); manual /
// partial reversals; pending vs paid payouts; requested vs confirmed refunds; duplicate release-run audit rows; India-time
// boundaries; deleted records; one failing source isolated; > 500 payouts; > 2,000 eligible rows; Super Admin only; and
// zero writes. Stubbed: admin identity, Sentry. Seeds its OWN private namespace (collection-wide reads).

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const DAY = 86_400_000

const h = vi.hoisted(() => ({ admin: 'p21b-super' as string | null }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))

type Json = Record<string, unknown>
type M = { valuePaise: number | null; upperBoundPaise?: number | null; count: number | null; state: string; issues: string[]; unit?: string; currency: string; calculatedAt: string; basis: string; matchedCount?: number | null; onAlreadyHeldRows?: number }

describeEmu('P2.1B · Financial Operations overview', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let GET: (r: NextRequest) => Promise<Response>
  const call = async (qs = '') => {
    const r = await GET(new NextRequest(`http://localhost/api/admin/finance/operations-overview${qs}`, { headers: { authorization: 'Bearer t' } }))
    return { status: r.status, body: await r.json() as Json }
  }
  const cur = (b: Json) => b.current as { pending: M; held: { total: M; nonDispute: M; disputeOnly: M }; eligible: M; awaitingPayout: { requested: M; walletAvailable: M } }
  const per = (b: Json) => b.period as { released: M; recoveredDebt: M; paidOut: M; range: Json }
  const exc = (b: Json) => b.exceptions as Record<string, M> & { failedRefunds: Record<string, M>; refundRequests: Record<string, M>; lastScheduledRun: Json | null }

  async function writeAll(docs: Array<[string, Json]>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch()
      for (const [path, data] of docs.slice(i, i + 400)) b.set(db.doc(path), data)
      await b.commit()
    }
  }
  const old = () => FS.Timestamp.fromMillis(Date.now() - 10 * DAY)
  const ptx = (id: string, o: Json): [string, Json] => [`platformTransactions/${id}`, {
    id, organizerUid: 'p21b-org', entityId: 'p21b-ev', sourceId: id.replace('ptx_', ''), sourceType: 'registration',
    status: 'completed', releaseStatus: 'pending', netSettlementPaise: 9_000, grossAmountPaise: 10_000, paidAt: old(), ...o,
  }]
  const at = (iso: string) => FS.Timestamp.fromDate(new Date(iso))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    ;({ GET } = await import('@/app/api/admin/finance/operations-overview/route') as never)
  }, T)

  it('Z1 · empty platform: every figure is an EXACT zero (distinct from failed); eligible is not calculated unless asked', async () => {
    const r = await call()
    expect(r.status).toBe(200)
    const c = cur(r.body), p = per(r.body), x = exc(r.body)
    for (const m of [c.pending, c.held.total, c.held.nonDispute, c.held.disputeOnly, c.awaitingPayout.requested, c.awaitingPayout.walletAvailable, p.released, p.paidOut, x.releaseFailures, x.payoutPending, x.clawbacks]) {
      expect(m).toMatchObject({ state: 'exact', currency: 'INR' })
      expect(m.valuePaise ?? m.count).toBe(0)
      expect(typeof m.calculatedAt).toBe('string'); expect(m.basis.length).toBeGreaterThan(10)
    }
    expect(c.eligible.state).toBe('unavailable')
    expect(c.eligible.valuePaise).toBeNull()
    expect((r.body.period as Json).range).toMatchObject({ preset: 'all' })
  }, T)

  it('A1 · pending and held: the release job amount, reversals deducted, holds deduplicated, dispute-held separate', async () => {
    await writeAll([
      ptx('ptx_p1', {}),
      ptx('ptx_p2', { manualRefund: { reversedNetPaise: 2_000 } }),
      ptx('ptx_p3', { gatewayPartialRefund: { reversedNetPaise: 3_600, refundedGrossPaise: 4_000, refundIds: ['r'] } }),
      ptx('ptx_h1', { releaseStatus: 'held', netSettlementPaise: 8_000, releaseHold: { reason: 'refund_review', refundIds: ['x'] }, cancellationHold: { liabilityId: 'h1' } }),
      ptx('ptx_h2', { releaseStatus: 'held', netSettlementPaise: 6_000, releaseHold: { reason: 'refund_review', refundIds: ['y'] }, disputeHolds: { disp_h2: { amountPaise: 6_000 } } }),
      ptx('ptx_d1', { netSettlementPaise: 5_000, disputeHolds: { disp_d1a: { amountPaise: 1 }, disp_d1b: { amountPaise: 1 } } }),
      ptx('ptx_r1', { releaseStatus: 'released', netSettlementPaise: 7_777 }),                        // released — excluded
      ptx('ptx_x1', { status: 'refunded', netSettlementPaise: 4_444 }),                                // reversed — excluded
      ptx('ptx_p3_partial_r', { status: 'refunded', netSettlementPaise: -3_600, parentTransactionId: 'ptx_p3' }), // negative row — excluded
      ['paymentDisputes/disp_d1a', { disputeId: 'disp_d1a', organizerUid: 'p21b-org', ptxId: 'ptx_d1', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 1_000 }],
      ['paymentDisputes/disp_d1b', { disputeId: 'disp_d1b', organizerUid: 'p21b-org', ptxId: 'ptx_d1', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 1_000 }],
      ['paymentDisputes/disp_h2', { disputeId: 'disp_h2', organizerUid: 'p21b-org', ptxId: 'ptx_h2', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 2_000 }],
      ['paymentDisputes/disp_rel', { disputeId: 'disp_rel', organizerUid: 'p21b-org', ptxId: 'ptx_r1', holdActive: true, protection: 'reserve', status: 'open', exposurePaise: 500 }],
      ['paymentDisputes/disp_closed', { disputeId: 'disp_closed', organizerUid: 'p21b-org', ptxId: 'ptx_p1', holdActive: false, protection: 'hold', status: 'won', exposurePaise: 9_999 }],
    ])
    const c = cur((await call()).body)
    // pending part 9,000 + 7,000 + 5,400 + 5,000 ; held part 8,000 + 6,000 — each row once
    expect(c.pending).toMatchObject({ state: 'exact', valuePaise: 40_400, count: 6 })
    expect(c.held.nonDispute).toMatchObject({ state: 'exact', valuePaise: 14_000, count: 2 })
    expect(c.held.disputeOnly).toMatchObject({ state: 'exact', valuePaise: 5_000, count: 1, onAlreadyHeldRows: 1 })   // d1 once despite 2 disputes; h2 not twice
    expect(c.held.total).toMatchObject({ state: 'exact', valuePaise: 19_000, count: 3 })
  }, T)

  it('A2 · a ledger row without a net makes pending INCOMPLETE (named) — never silently exact', async () => {
    await db.doc('platformTransactions/ptx_nonet').set({ id: 'ptx_nonet', organizerUid: 'p21b-org', status: 'completed', releaseStatus: 'pending', paidAt: old() })
    const c = cur((await call()).body)
    expect(c.pending.state).toBe('incomplete')
    expect(c.pending.issues.join(' ')).toMatch(/1 record\(s\) carry no usable amount/)
    expect(c.pending.valuePaise).toBe(40_400)
    await db.doc('platformTransactions/ptx_nonet').delete()
  }, T)

  it('B1 · eligible for release (on demand) is the release preview\'s own figure — exact under the cap', async () => {
    const { computeReleasePreview } = await import('@/lib/settlements/releasePreview')
    const [r, pv] = await Promise.all([call('?include=eligible'), computeReleasePreview()])
    const e = cur(r.body).eligible
    expect(e).toMatchObject({ state: 'exact', valuePaise: pv.eligibleAmountPaise, count: pv.eligibleTransactions, matchedCount: pv.matchedTransactions })
    expect(pv.eligibleState).toBe('exact')
  }, T)

  const payoutIds: Array<{ status: string; amount: number; paidAt: string | null }> = []
  it('D1/F1 · 510 payout requests: requested = pending + approved (exact); paid = paid only, all time and by IST day', async () => {
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < 510; i++) {
      const status = i < 200 ? 'pending' : i < 300 ? 'approved' : i < 500 ? 'paid' : 'rejected'
      const amount = 1_000 + i
      // the boundary day 2026-10-15 IST = [2026-10-14T18:30Z, 2026-10-15T18:30Z)
      const paidAt = i === 300 ? '2026-10-14T18:29:59.999Z' : i === 301 ? '2026-10-14T18:30:00.000Z' : i === 302 ? '2026-10-15T18:29:59.999Z'
        : i === 303 ? '2026-10-15T18:30:00.000Z' : i === 200 ? '2026-10-15T00:00:00.000Z' /* approved, NOT paid */ : status === 'paid' ? '2026-09-01T06:00:00.000Z' : null
      payoutIds.push({ status, amount, paidAt })
      docs.push([`settlementRequests/p21b_pay_${String(i).padStart(3, '0')}`, {
        organizerUid: `p21b-org-${i % 5}`, amountPaise: amount, status, requestedAt: FS.Timestamp.fromMillis(Date.now() - (600 - i) * 60_000),
        approvedAt: null, paidAt: paidAt ? at(paidAt) : null, adminNote: '',
        ...(i < 2 ? { payoutReview: { status: 'open' } } : {}), ...(i === 250 ? { transferException: { status: 'pending_approval' } } : {}),
      }])
    }
    await writeAll(docs)
    const sumOf = (pred: (x: typeof payoutIds[number]) => boolean) => payoutIds.filter(pred).reduce((t, x) => t + x.amount, 0)
    const r = await call()
    const c = cur(r.body), p = per(r.body), x = exc(r.body)
    expect(c.awaitingPayout.requested).toMatchObject({ state: 'exact', count: 300, valuePaise: sumOf(x => x.status === 'pending' || x.status === 'approved') })
    expect(p.paidOut).toMatchObject({ state: 'exact', count: 200, valuePaise: sumOf(x => x.status === 'paid') })
    expect(x.payoutPending).toMatchObject({ count: 200, valuePaise: sumOf(x => x.status === 'pending') })
    expect(x.payoutApproved).toMatchObject({ count: 100, valuePaise: sumOf(x => x.status === 'approved') })
    expect(x.payoutReview).toMatchObject({ unit: 'count', count: 2, state: 'exact' })
    expect(x.transferExceptions).toMatchObject({ unit: 'count', count: 1 })
    const day = await call('?range=custom&from=2026-10-15&to=2026-10-15')
    expect(per(day.body).paidOut).toMatchObject({ state: 'exact', count: 2, valuePaise: (1_000 + 301) + (1_000 + 302) })   // 00:00:00 in, 23:59:59.999 in; the approved one never
    expect(cur(day.body).awaitingPayout.requested.valuePaise).toBe(c.awaitingPayout.requested.valuePaise)                // current: not filtered
  }, T)

  it('E1 · released: settlementReleases only — duplicate release-run audit rows never inflate it; IST boundaries; deleted records drop out', async () => {
    await writeAll([
      ['settlementReleases/rel_a', { transactionId: 'ptx_a', organizerUid: 'p21b-org', amountPaise: 1_000, releasedAt: at('2026-10-14T18:29:59.999Z'), recoveredClawbackPaise: 0 }],
      ['settlementReleases/rel_b', { transactionId: 'ptx_b', organizerUid: 'p21b-org', amountPaise: 2_000, releasedAt: at('2026-10-14T18:30:00.000Z'), recoveredClawbackPaise: 300 }],
      ['settlementReleases/rel_c', { transactionId: 'ptx_c', organizerUid: 'p21b-org', amountPaise: 4_000, releasedAt: at('2026-10-15T18:29:59.999Z') }],   // pre-Phase-3: no recovered field
      ['settlementReleases/rel_d', { transactionId: 'ptx_d', organizerUid: 'p21b-org', amountPaise: 8_000, releasedAt: at('2026-10-15T18:30:00.000Z'), recoveredClawbackPaise: 0 }],
      ...[1, 2, 3].map(i => [`adminAuditLogs/p21b_run_${i}`, { action: 'finance.release_funds', adminUid: 'p21b-super', createdAt: at('2026-10-15T06:00:00.000Z'), metadata: { releasedTransactions: 4, releasedAmountPaise: 15_000 } }] as [string, Json]),
    ])
    const all = per((await call()).body)
    expect(all.released).toMatchObject({ state: 'exact', valuePaise: 15_000, count: 4 })
    expect(all.recoveredDebt).toMatchObject({ state: 'exact', valuePaise: 300 })
    const day = per((await call('?range=custom&from=2026-10-15&to=2026-10-15')).body)
    expect(day.released).toMatchObject({ state: 'exact', valuePaise: 6_000, count: 2 })
    expect(day.range).toMatchObject({ preset: 'custom', fromDay: '2026-10-15', toDay: '2026-10-15' })
    await db.doc('settlementReleases/rel_d').delete()
    expect(per((await call()).body).released.valuePaise).toBe(7_000)                                   // documented: deletion lowers history
  }, T)

  it('G1 · exceptions: separate counts and amounts; resolved records excluded; no grand total', async () => {
    await writeAll([
      ['settlementReleaseAttempts/ptx_p1', { transactionId: 'ptx_p1', status: 'open' }],
      ['settlementReleaseAttempts/ptx_p2', { transactionId: 'ptx_p2', status: 'open' }],
      ['settlementReleaseAttempts/ptx_p3', { transactionId: 'ptx_p3', status: 'resolved' }],
      ['failedRefunds/p21b_fr1', { kind: 'failed_refund', status: 'open', amountPaise: 500 }],
      ['failedRefunds/p21b_fr2', { kind: 'settlement_hold', status: 'review', amountPaise: 700 }],
      ['failedRefunds/p21b_fr3', { kind: 'failed_refund', status: 'resolved', amountPaise: 900 }],
      ['failedRefunds/p21b_fr4', { status: 'open', amountPaise: 300 }],
      ['organizerRefundRequests/p21b_rq1', { status: 'pending_review', requestedPaise: 1_000 }],
      ['organizerRefundRequests/p21b_rq2', { status: 'processing', requestedPaise: 2_000 }],
      ['organizerRefundRequests/p21b_rq3', { status: 'processed', requestedPaise: 3_000 }],
      ['walletClawbacks/p21b_cb1', { organizerUid: 'p21b-org', status: 'open', outstandingAmountPaise: 1_200 }],
      ['walletClawbacks/p21b_cb2', { organizerUid: 'p21b-org', status: 'recovered', outstandingAmountPaise: 0 }],
      ['registrationCancellationLiabilities/p21b_l1', { organizerUid: 'p21b-org', status: 'open', settlementAtCancellation: 'already_released', amounts: { platformExposurePaise: 800 } }],
      ['operationsMetrics/release-funds', { releaseHealth: { lastState: 'ok', lastRunAtMs: Date.UTC(2026, 10, 5, 7, 30) } }],
      ['organizerRevenueWallets/p21b-w1', { availablePaise: 5_000 }],
      ['organizerRevenueWallets/p21b-w2', { availablePaise: 2_500 }],
    ])
    const r = await call()
    const x = exc(r.body), c = cur(r.body)
    expect(x.releaseFailures).toMatchObject({ state: 'exact', count: 2, valuePaise: 9_000 + 7_000 })
    expect(x.lastScheduledRun).toMatchObject({ state: 'ok', lastRunAt: '2026-11-05T07:30:00.000Z' })
    expect(x.failedRefunds.failed_refund).toMatchObject({ count: 1, valuePaise: 500 })
    expect(x.failedRefunds.settlement_hold).toMatchObject({ count: 1, valuePaise: 700 })
    expect(x.failedRefunds.duplicate_hold).toMatchObject({ count: 0, valuePaise: 0, state: 'exact' })
    expect(x.failedRefunds.unclassified).toMatchObject({ unit: 'count', count: 1 })
    expect(x.refundRequests.pending_review).toMatchObject({ count: 1, valuePaise: 1_000 })
    expect(x.refundRequests.processing).toMatchObject({ count: 1, valuePaise: 2_000 })
    expect(x.refundRequests.approved).toMatchObject({ count: 0, valuePaise: 0 })
    expect(x.clawbacks).toMatchObject({ count: 1, valuePaise: 1_200 })
    expect(x.cancellationLiabilities).toMatchObject({ count: 1, valuePaise: 800 })
    expect(x.disputesProtected).toMatchObject({ count: 4, valuePaise: 1_000 + 1_000 + 2_000 + 500 })
    expect(c.awaitingPayout.walletAvailable).toMatchObject({ state: 'exact', valuePaise: 7_500 })   // balance-based, separate
    expect(c.awaitingPayout.requested.valuePaise).not.toBe(c.awaitingPayout.walletAvailable.valuePaise)
    expect(Object.keys(r.body.exceptions as Json)).not.toContain('total')
  }, T)

  it('G2 · refund coverage: every queryable refund source has its own line; the non-queryable gap is reported, never an exact-looking total', async () => {
    await writeAll([
      ['registrations/p21b_reg_rp', { organizerUid: 'p21b-org', paymentStatus: 'refund_pending', refundClaim: { paymentId: 'pay_x', amountPaise: 3_000 } }],
      ['registrations/p21b_reg_paid', { organizerUid: 'p21b-org', paymentStatus: 'paid' }],
      ['registrationRefunds/rfnd_p21b_pend', { status: 'linked', origin: 'organizer', amountPaise: 3_000, metadata: { refundOperationId: 'rop_x', gatewayStatus: 'pending' } }],
      ['registrationRefunds/rfnd_p21b_done', { status: 'processed', origin: 'organizer', amountPaise: 4_000, metadata: { refundOperationId: 'rop_y', gatewayStatus: 'pending' } }],
      ['registrationRefunds/rfnd_p21b_rev', { status: 'linked', origin: 'webhook', amountPaise: 1_500, reviewOpen: true }],
      ['manualRegistrationRefunds/p21b_mr1', { status: 'pending', amountPaise: 2_200 }],
      ['manualRegistrationRefunds/p21b_mr2', { status: 'completed', amountPaise: 9_999 }],
      ['gatewayRefunds/rfnd_p21b_ext', { review: { state: 'open' } }],
      ['refundLedgerReconciliation/p21b_r1', { status: 'pending' }],
      ['refundHoldClosureReconciliation/p21b_c1', { status: 'refused' }],
      ['donations/p21b_don', { hasOpenRefundAttempt: true }],
      ['eventLicenses/p21b_lic', { refundFailure: { status: 'open' } }],
      ['failedRefunds/p21b_lic_fr', { kind: 'license_payment_review', status: 'review', amountPaise: 4_100 }],
    ])
    const x = exc((await call()).body) as ReturnType<typeof exc> & { refundOperations: Record<string, M>; refundCoverage: { complete: boolean; gaps: string[] } }
    const o = x.refundOperations
    expect(o.fullRefundsInFlight).toMatchObject({ count: 1, valuePaise: 3_000, state: 'exact' })
    expect(o.gatewayPendingRecorded).toMatchObject({ count: 1, valuePaise: 3_000, state: 'incomplete' })   // the pre-P1-B gap, named
    expect(o.gatewayPendingRecorded.issues.join(' ')).toMatch(/before P1-B/)
    expect(o.recordsUnderReview).toMatchObject({ count: 1, valuePaise: 1_500 })
    expect(o.manualPending).toMatchObject({ count: 1, valuePaise: 2_200 })
    expect(o.externalUnderReview).toMatchObject({ unit: 'count', count: 1 })
    expect(o.ledgerReversalBacklog).toMatchObject({ count: 1 })
    expect(o.holdClosureUnresolved).toMatchObject({ count: 1 })
    expect(o.donationOpenAttempts).toMatchObject({ count: 1 })
    expect(o.licenceRefundFailures).toMatchObject({ count: 1 })
    expect(o.partialOperationsDirect).toMatchObject({ state: 'unavailable', valuePaise: null, count: null })
    expect(x.refundCoverage).toMatchObject({ complete: false })
    expect(x.failedRefunds.license_payment_review).toMatchObject({ count: 1, valuePaise: 4_100 })
    expect(x.failedRefunds.unclassified).toMatchObject({ count: 1 })                                     // the licence kind is NOT unclassified
  }, T)

  it('C2 · a capped dispute read makes dispute-held a lower bound, and the COMBINED held total inherits it — never exact', async () => {
    const { DISPUTE_SCAN_CAP } = await import('@/lib/finance/operationsOverview')
    const docs: Array<[string, Json]> = []
    for (let i = 0; i <= DISPUTE_SCAN_CAP; i++) docs.push([`paymentDisputes/p21b_cap_${String(i).padStart(4, '0')}`, { ptxId: 'ptx_d1', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 0 }])
    await writeAll(docs)
    const c = cur((await call()).body)
    expect(c.held.disputeOnly.state).toBe('lower_bound')
    expect(c.held.total.state).toBe('lower_bound')
    expect(c.held.nonDispute.state).toBe('exact')
    expect(c.pending.state).toBe('exact')                                                                   // A is a ledger aggregate: unaffected
    for (let i = 0; i < docs.length; i += 400) { const b = db.batch(); for (const [p] of docs.slice(i, i + 400)) b.delete(db.doc(p)); await b.commit() }
  }, T)

  it('I1 · one failing source (a missing index) fails ONLY its metrics — every other figure stays exact', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === 'settlementReleases' ? failing : orig(n))
    try {
      const r = await call()
      expect(r.status).toBe(200)
      const p = per(r.body), c = cur(r.body)
      expect(p.released).toMatchObject({ state: 'failed', valuePaise: null })
      expect(p.recoveredDebt).toMatchObject({ state: 'failed', valuePaise: null })
      expect(c.pending.state).toBe('exact'); expect(c.held.total.state).toBe('exact')
      expect(p.paidOut.state).toBe('exact'); expect(exc(r.body).clawbacks.state).toBe('exact')
    } finally { (db as unknown as { collection: unknown }).collection = orig }
  }, T)

  it('S1 · Super Admin only; invalid parameters are refused', async () => {
    h.admin = null
    expect((await call()).status).toBe(403)
    h.admin = 'p21b-super'
    expect((await call('?range=weekly')).status).toBe(400)
    expect((await call('?range=custom&from=2026-10-16&to=2026-10-15')).status).toBe(400)
    expect((await call('?include=everything')).status).toBe(400)
  }, T)

  it('W1 · the overview writes nothing (namespace snapshot before / after, eligible included)', async () => {
    const cols = ['platformTransactions', 'settlementRequests', 'settlementReleases', 'paymentDisputes', 'settlementReleaseAttempts', 'failedRefunds',
      'organizerRefundRequests', 'walletClawbacks', 'registrationCancellationLiabilities', 'organizerRevenueWallets', 'operationsMetrics', 'adminAuditLogs']
    const snap = async () => JSON.stringify(await Promise.all(cols.map(async c => (await db.collection(c).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))))
    const before = await snap()
    expect((await call('?include=eligible')).status).toBe(200)
    expect(await snap()).toBe(before)
  }, T)

  it('B2 · more than 2,000 eligible rows: a lower bound, an exact upper bound and the exact match count — never exact', async () => {
    const { PREVIEW_SCAN_CAP } = await import('@/lib/settlements/releasePreview')
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < PREVIEW_SCAN_CAP + 1; i++) docs.push(ptx(`ptx_bulk_${String(i).padStart(5, '0')}`, { netSettlementPaise: 1_000, paidAt: FS.Timestamp.fromMillis(Date.now() - 20 * DAY + i * 1000) }))
    await writeAll(docs)
    const e = cur((await call('?include=eligible')).body).eligible
    expect(e.state).toBe('lower_bound')
    // every time-eligible pending row: p1 9,000 + p2 7,000 + p3 5,400 + d1 5,000 + 2,001 × 1,000 (before withholding)
    expect(e.upperBoundPaise).toBe(26_400 + (PREVIEW_SCAN_CAP + 1) * 1_000)
    expect(e.matchedCount).toBe(4 + PREVIEW_SCAN_CAP + 1)
    expect(e.valuePaise as number).toBeLessThanOrEqual(e.upperBoundPaise as number)
    expect(e.issues.join(' ')).toMatch(/lower bound/)
  }, T)

  it('R1 · held, pending and the eligible upper bound use the release job PER ROW — reversals beyond a row’s net count 0, never negative (P2.1D review)', async () => {
    const { releasableAmountPaise } = await import('@/lib/settlements/releaseAmount')
    const before = cur((await call('?include=eligible')).body)
    const rows: Array<[string, Json]> = [
      ptx('ptx_clamp_h1', { releaseStatus: 'held', netSettlementPaise: 7_000, gatewayPartialRefund: { reversedNetPaise: 7_500 }, releaseHold: { reason: 'refund_review' } }), // job 0 (plain: −500)
      ptx('ptx_clamp_h2', { releaseStatus: 'held', netSettlementPaise: 3_000, manualRefund: { reversedNetPaise: 5_000 }, manualRefundHold: { refundId: 'm' } }),           // job 0 (plain: −2,000)
      ptx('ptx_clamp_h3', { releaseStatus: 'held', netSettlementPaise: 4_000, manualRefund: { reversedNetPaise: 1_000 }, approvalHold: { registrationId: 'x' } }),         // 3,000
      ptx('ptx_clamp_p1', { netSettlementPaise: 2_000, manualRefund: { reversedNetPaise: 1_000 }, gatewayPartialRefund: { reversedNetPaise: 1_500 } }),                     // job 0 (plain: −500)
      ptx('ptx_clamp_p2', { netSettlementPaise: 6_000 }),                                                                                                                  // 6,000
    ]
    await writeAll(rows)
    const after = cur((await call('?include=eligible')).body)
    const job = (ids: string[]) => rows.filter(([path]) => ids.some(id => path.endsWith(id))).reduce((t, [, d]) => t + releasableAmountPaise(d), 0)
    // held: exactly the release job's amounts (3,000) — the plain field difference would have moved it by 500
    expect((after.held.nonDispute.valuePaise as number) - (before.held.nonDispute.valuePaise as number)).toBe(job(['clamp_h1', 'clamp_h2', 'clamp_h3']))
    expect(job(['clamp_h1', 'clamp_h2', 'clamp_h3'])).toBe(3_000)
    expect((after.held.total.valuePaise as number) - (before.held.total.valuePaise as number)).toBe(3_000)
    // pending (pending + held): 3,000 + 6,000 — the plain difference would have moved it by 6,500
    expect((after.pending.valuePaise as number) - (before.pending.valuePaise as number)).toBe(9_000)
    expect(after.held.nonDispute.state).toBe(before.held.nonDispute.state)
    // the eligible upper bound (time-eligible pending rows) gains 0 + 6,000, never 5,500
    expect((after.eligible.upperBoundPaise as number) - (before.eligible.upperBoundPaise as number)).toBe(6_000)
  }, T)

  it('R2 · date-ranged released / paid: a null, missing or malformed amount makes the figure INCOMPLETE (never exact); IST boundaries; failed (P2.1D review)', async () => {
    const qs = '?range=custom&from=2026-08-10&to=2026-08-11'                  // [9 Aug 18:30Z, 11 Aug 18:30Z)
    const startMs = Date.UTC(2026, 7, 9, 18, 30), endMs = Date.UTC(2026, 7, 11, 18, 30)
    const at = (ms: number) => FS.Timestamp.fromMillis(ms)
    await writeAll([
      ['settlementReleases/r2_start', { transactionId: 'ptx_r2a', organizerUid: 'p21b-org', amountPaise: 500, releasedAt: at(startMs) }],          // first instant: in
      ['settlementReleases/r2_end', { transactionId: 'ptx_r2b', organizerUid: 'p21b-org', amountPaise: 300, releasedAt: at(endMs - 1) }],         // last ms: in
      ['settlementReleases/r2_before', { transactionId: 'ptx_r2c', organizerUid: 'p21b-org', amountPaise: 8_888, releasedAt: at(startMs - 1) }],  // out
      ['settlementReleases/r2_after', { transactionId: 'ptx_r2d', organizerUid: 'p21b-org', amountPaise: 9_999, releasedAt: at(endMs) }],         // out
      ['settlementRequests/r2p_start', { organizerUid: 'p21b-org', status: 'paid', amountPaise: 1_000, requestedAt: at(startMs - 86_400_000), paidAt: at(startMs) }],
      ['settlementRequests/r2p_end', { organizerUid: 'p21b-org', status: 'paid', amountPaise: 2_000, requestedAt: at(startMs - 86_400_000), paidAt: at(endMs - 1) }],
      ['settlementRequests/r2p_after', { organizerUid: 'p21b-org', status: 'paid', amountPaise: 7_777, requestedAt: at(startMs - 86_400_000), paidAt: at(endMs) }],
      ['settlementRequests/r2p_approved', { organizerUid: 'p21b-org', status: 'approved', amountPaise: 6_666, requestedAt: at(startMs), approvedAt: at(startMs) }],
    ])
    const exact = per((await call(qs)).body)
    expect(exact.released).toMatchObject({ state: 'exact', valuePaise: 800, count: 2 })
    expect(exact.paidOut).toMatchObject({ state: 'exact', valuePaise: 3_000, count: 2 })
    await writeAll([
      ['settlementReleases/r2_null', { transactionId: 'ptx_r2e', organizerUid: 'p21b-org', amountPaise: null, releasedAt: at(startMs + 1_000) }],
      ['settlementReleases/r2_missing', { transactionId: 'ptx_r2f', organizerUid: 'p21b-org', releasedAt: at(startMs + 2_000) }],
      ['settlementReleases/r2_string', { transactionId: 'ptx_r2g', organizerUid: 'p21b-org', amountPaise: '700', releasedAt: at(startMs + 3_000) }],
      ['settlementRequests/r2p_null', { organizerUid: 'p21b-org', status: 'paid', amountPaise: null, paidAt: at(startMs + 1_000) }],
      ['settlementRequests/r2p_missing', { organizerUid: 'p21b-org', status: 'paid', paidAt: at(startMs + 2_000) }],
      ['settlementRequests/r2p_string', { organizerUid: 'p21b-org', status: 'paid', amountPaise: '700', paidAt: at(startMs + 3_000) }],
    ])
    const bad = per((await call(qs)).body)
    for (const m of [bad.released, bad.paidOut]) {
      expect(m.state).toBe('incomplete')
      expect(m.count).toBe(5)
      expect(m.issues.join(' ')).toContain('3 record(s) carry no usable amount')
    }
    expect(bad.released.valuePaise).toBe(800); expect(bad.paidOut.valuePaise).toBe(3_000)   // the valid amounts only — named, not hidden
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === 'settlementRequests' ? failing : orig(n))
    try {
      const f = per((await call(qs)).body)
      expect(f.paidOut).toMatchObject({ state: 'failed', valuePaise: null })
      expect(f.released.state).toBe('incomplete')                                      // unaffected by the other source
    } finally { (db as unknown as { collection: unknown }).collection = orig }
  }, T)
})
