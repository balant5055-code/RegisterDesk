// P2.1D — Holds & Liabilities on REAL Firestore (emulator), through the real routes: an exact zero vs a failed read,
// every hold category at the release-job amount, overlapping holds never double-counted, dispute holds (held + still
// pending), released rows under review (no hold amount), the liability lifecycle (requested / approved / processing /
// failed / unresolved; processed and gateway-confirmed refunds excluded), cancellation liabilities, clawback debt and
// its recoveries, malformed records, missing / failed joins, drill-down paging, lower bounds at both caps, Super Admin
// only, GET only, and ZERO writes. Stubbed: admin identity, Sentry. Seeds its OWN private namespace.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000

const h = vi.hoisted(() => ({ admin: 'p21d-super' as string | null }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => h.admin, resolveSuperAdminUid: async () => h.admin, legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))

type Json = Record<string, unknown>
type M = { valuePaise: number | null; count: number | null; state: string; issues: string[]; currency: string; calculatedAt: string; basis: string }
type Holds = { allHolds: M; categories: Record<string, M>; overlap: { state: string; rowsRead: number | null; multiHoldRows: number | null; capped: boolean | null; issues: string[] }; releasedUnderReview: M; calculatedAt: string }
type Liabs = { lines: Record<string, M>; failedRefunds: Record<string, M>; otherRefundLines: Record<string, M>; coverage: { complete: boolean; gaps: string[] } }
type Rec = { id: string; amountPaise: number | null; status: string | null; ledger: { id: string; link: string } | null; linkNote: string | null; holdCategories?: string[]; amounts: Record<string, number | null>; flags: string[] }
type Records = { state: string; rows: Rec[]; nextCursor: string | null; error: string | null; issues: string[] }

describeEmu('P2.1D · Holds & Liabilities', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let V_GET: (r: NextRequest) => Promise<Response>
  let R_GET: (r: NextRequest) => Promise<Response>
  let routes: Array<Record<string, unknown>>

  const req = (path: string) => new NextRequest(`http://localhost${path}`, { headers: { authorization: 'Bearer t' } })
  const holds = async () => { const r = await V_GET(req('/api/admin/finance/holds-liabilities?view=holds')); return { status: r.status, cache: r.headers.get('cache-control'), body: (await r.json() as { holds: Holds }).holds } }
  const liabs = async () => { const r = await V_GET(req('/api/admin/finance/holds-liabilities?view=liabilities')); return { status: r.status, body: (await r.json() as { liabilities: Liabs }).liabilities } }
  const records = async (qs: string) => { const r = await R_GET(req(`/api/admin/finance/holds-liabilities/records?${qs}`)); return { status: r.status, body: await r.json() as Records } }
  const walk = async (category: string, limit: number) => {
    const ids: string[] = []; let cursor: string | null = null, pages = 0
    do {
      const r = await records(`category=${category}&limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`)
      expect(r.body.state).not.toBe('failed')
      ids.push(...r.body.rows.map(x => x.id)); cursor = r.body.nextCursor
      if (++pages > 50) throw new Error('runaway')
    } while (cursor)
    return { ids, pages }
  }

  async function writeAll(docs: Array<[string, Json]>) {
    for (let i = 0; i < docs.length; i += 400) {
      const b = db.batch()
      for (const [path, data] of docs.slice(i, i + 400)) b.set(db.doc(path), data)
      await b.commit()
    }
  }
  const ptx = (id: string, o: Json): [string, Json] => [`platformTransactions/ptx_${id}`, {
    id: `ptx_${id}`, organizerUid: 'p21d-org', entityId: 'ev', sourceId: id, sourceType: 'registration', status: 'completed',
    releaseStatus: 'held', netSettlementPaise: 10_000, grossAmountPaise: 11_000, paidAt: FS.Timestamp.fromMillis(Date.UTC(2026, 9, 1)), ...o,
  }]
  const swapFailing = (name: string) => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (n: string) => unknown }).collection = (n: string) => (n === name ? failing : orig(n))
    return () => { (db as unknown as { collection: unknown }).collection = orig }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    const vm = await import('@/app/api/admin/finance/holds-liabilities/route')
    const rm = await import('@/app/api/admin/finance/holds-liabilities/records/route')
    V_GET = vm.GET as never; R_GET = rm.GET as never
    routes = [vm, rm] as never
  }, T)

  it('Z1 · nothing recorded: every hold and liability is an EXACT zero (distinct from failed); unknowable lines say so', async () => {
    const hr = await holds()
    expect(hr.status).toBe(200); expect(hr.cache).toBe('no-store')
    expect(hr.body.allHolds).toMatchObject({ state: 'exact', valuePaise: 0, count: 0, currency: 'INR' })
    for (const [k, m] of Object.entries(hr.body.categories)) expect(m, k).toMatchObject({ state: 'exact', valuePaise: 0, count: 0 })
    expect(hr.body.releasedUnderReview).toMatchObject({ state: 'exact', count: 0 })
    const l = (await liabs()).body
    for (const k of ['cancellationOpen', 'cancellationPartial', 'refundRequested', 'refundApproved', 'refundProcessing', 'refundRequestFailed', 'manualPending', 'clawbackOpen', 'clawbackPartial', 'clawbackRecovered', 'disputesProtected']) {
      expect(l.lines[k], k).toMatchObject({ state: 'exact' })
      expect(l.lines[k].valuePaise ?? l.lines[k].count, k).toBe(0)
    }
    expect(l.lines.gatewayPendingRecorded.state).toBe('incomplete')                         // older pending refunds are unknowable
    expect(l.otherRefundLines.partialOperationsDirect.state).toBe('unavailable')
    expect(l.coverage.complete).toBe(false)
  }, T)

  it('F1 · a failed read is FAILED — no value, never 0 — and the other view is unaffected', async () => {
    const restore = swapFailing('platformTransactions')
    try {
      const hr = await holds()
      expect(hr.status).toBe(200)
      expect(hr.body.allHolds).toMatchObject({ state: 'failed', valuePaise: null })
      for (const [k, m] of Object.entries(hr.body.categories)) expect(m, k).toMatchObject({ state: 'failed', valuePaise: null })
      expect(hr.body.overlap.state).toBe('failed')
      expect((await liabs()).body.lines.clawbackOpen.state).toBe('exact')
    } finally { restore() }
    const restore2 = swapFailing('walletClawbacks')
    try {
      const l = (await liabs()).body
      expect(l.lines.clawbackOpen).toMatchObject({ state: 'failed', valuePaise: null })
      expect(l.lines.clawbackRecovered).toMatchObject({ state: 'failed', valuePaise: null })
      expect(l.lines.cancellationOpen.state).toBe('exact')
    } finally { restore2() }
  }, T)

  it('H1 · every hold category at the release-job amount; overlapping holds counted in each, never added; the all-holds figure each row once', async () => {
    await writeAll([
      ptx('h_rr', { releaseHold: { reason: 'refund_review', refundIds: ['r1'] }, manualRefund: { reversedNetPaise: 2_000 } }),        // 8,000
      ptx('h_rev', { netSettlementPaise: 5_000, releaseHold: { reason: 'refund_reversal_pending', refundIds: ['r2'] } }),             // 5,000
      ptx('h_man', { netSettlementPaise: 4_000, manualRefundHold: { refundId: 'm1' }, manualRefund: { reversedNetPaise: 1_000 } }),  // 3,000
      ptx('h_canc_appr', { netSettlementPaise: 6_000, cancellationHold: { liabilityId: 'h_canc_appr' }, approvalHold: { registrationId: 'h_canc_appr' } }), // 6,000 ×2 categories
      ptx('h_int', { netSettlementPaise: 7_000, integrityHold: { reason: 'registration_missing' }, gatewayPartialRefund: { reversedNetPaise: 7_500 } }), // 0 (never −500)
      ptx('h_disp_rr', { netSettlementPaise: 3_000, releaseHold: { reason: 'refund_review', refundIds: ['r3'] }, disputeHolds: { dA: { amountPaise: 3_000 } } }), // 3,000 ×2
      ptx('h_none', { netSettlementPaise: 1_000 }),                                                                                  // unclassified
      ptx('h_nonet', { netSettlementPaise: null, approvalHold: { registrationId: 'h_nonet' } }),                                      // amount missing
      ptx('p_disp', { releaseStatus: 'pending', netSettlementPaise: 2_000, disputeHolds: { dB: { amountPaise: 2_000 } } }),         // dispute only, still pending
      ptx('p_plain', { releaseStatus: 'pending' }),                                                                                   // not held
      ptx('r_rev', { releaseStatus: 'released', releaseHold: { reason: 'refund_review', refundIds: ['r4'], alreadyReleased: true } }), // released, under review
      ptx('x_ref', { status: 'refunded', releaseHold: { reason: 'refund_review' } }),                                               // reversed — not a hold
      ['paymentDisputes/dA', { disputeId: 'dA', ptxId: 'ptx_h_disp_rr', organizerUid: 'p21d-org', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 3_000, reviewOpen: true }],
      ['paymentDisputes/dB', { disputeId: 'dB', ptxId: 'ptx_p_disp', organizerUid: 'p21d-org', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 2_000 }],
    ])
    const hb = (await holds()).body
    const c = hb.categories
    expect(c.refund_review).toMatchObject({ state: 'exact', count: 2, valuePaise: 11_000 })
    expect(c.pending_reversal).toMatchObject({ state: 'exact', count: 1, valuePaise: 5_000 })
    expect(c.manual_refund).toMatchObject({ state: 'exact', count: 1, valuePaise: 3_000 })
    expect(c.cancellation).toMatchObject({ state: 'exact', count: 1, valuePaise: 6_000 })
    expect(c.approval).toMatchObject({ state: 'incomplete', count: 2, valuePaise: 6_000 })
    expect(c.approval.issues.join(' ')).toMatch(/1 row\(s\) carry no usable organizer net/)
    expect(c.integrity).toMatchObject({ state: 'exact', count: 1, valuePaise: 0 })
    expect(c.dispute).toMatchObject({ state: 'exact', count: 2, valuePaise: 5_000 })               // held h_disp_rr + pending p_disp
    expect(c.unclassified).toMatchObject({ state: 'exact', count: 1, valuePaise: 1_000 })
    // each row once, at the release-job amount: 8,000 + 5,000 + 3,000 + 6,000 + 0 + 3,000 + 1,000 (h_nonet: amount missing)
    expect(hb.allHolds).toMatchObject({ state: 'incomplete', count: 8, valuePaise: 26_000 })
    // the P2.1B aggregate now applies the per-row clamp: 26,000 (the plain Σnet − Σreversals would be 25,500)
    expect(hb.allHolds.issues.join(' ')).toContain('1 record(s) carry no usable amount')                 // h_nonet: net is null (sum() would skip it silently)
    // P2.1C consistency: the Settlement Queue's per-row held amounts over the same rows sum to the same figure
    const { GET: Q_GET } = await import('@/app/api/admin/finance/settlement-queue/route')
    const q = await (await Q_GET(req('/api/admin/finance/settlement-queue?held=held&limit=100'))).json() as { list: { rows: Array<{ ledgerStatus: string | null; amounts: { heldPaise: number | null } }> } }
    const queueHeld = q.list.rows.filter(r => r.ledgerStatus === 'completed').reduce((t, r) => t + (r.amounts.heldPaise ?? 0), 0)
    expect(queueHeld).toBe(hb.allHolds.valuePaise)
    expect(hb.overlap).toMatchObject({ state: 'exact', rowsRead: 8, multiHoldRows: 2, capped: false })
    const categorySum = Object.values(c).reduce((t, m) => t + (m.valuePaise ?? 0), 0)
    expect(categorySum).toBeGreaterThan(hb.allHolds.valuePaise as number)                               // never a total
    expect(hb.releasedUnderReview).toMatchObject({ state: 'exact', count: 1 })
  }, T)

  it('L1 · liabilities by lifecycle stage; processed / confirmed / resolved records excluded; overlapping lines kept apart', async () => {
    const at = FS.Timestamp.fromMillis(Date.UTC(2026, 9, 2))
    await writeAll([
      ['registrationCancellationLiabilities/h_canc_appr', { registrationId: 'h_canc_appr', organizerUid: 'p21d-org', status: 'open', outstandingRefundPaise: 5_000, refundedPaise: 0, settlementAtCancellation: 'already_released', amounts: { chargedPaise: 5_000, platformExposurePaise: 4_000 }, ledger: { txId: 'ptx_h_canc_appr' }, createdAt: at }],
      ['registrationCancellationLiabilities/lc_gone', { registrationId: 'lc_gone', organizerUid: 'p21d-org', status: 'open', outstandingRefundPaise: 3_000, refundedPaise: 0, settlementAtCancellation: 'held', amounts: { chargedPaise: 3_000, platformExposurePaise: 0 }, ledger: { txId: 'ptx_gone' }, createdAt: at }],
      ['registrationCancellationLiabilities/lc_part', { registrationId: 'lc_part', organizerUid: 'p21d-org', status: 'partially_refunded', outstandingRefundPaise: 2_000, refundedPaise: 1_000, settlementAtCancellation: 'held', amounts: { chargedPaise: 3_000, platformExposurePaise: 0 }, createdAt: at }],
      ['registrationCancellationLiabilities/lc_done', { registrationId: 'lc_done', organizerUid: 'p21d-org', status: 'resolved_refunded', outstandingRefundPaise: 0, refundedPaise: 4_000, createdAt: at }],
      ['organizerRefundRequests/rq1', { status: 'pending_review', requestedPaise: 1_500, registrationId: 'h_rr', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['organizerRefundRequests/rq2', { status: 'approved', requestedPaise: 2_500, registrationId: 'nobody', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['organizerRefundRequests/rq3', { status: 'processing', requestedPaise: 3_500, registrationId: 'h_rev', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['organizerRefundRequests/rq4', { status: 'processed', requestedPaise: 9_999, registrationId: 'h_rr', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['organizerRefundRequests/rq5', { status: 'failed', requestedPaise: 700, registrationId: 'h_rr', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['organizerRefundRequests/rq6', { status: 'rejected', requestedPaise: 8_888, registrationId: 'h_rr', organizerUid: 'p21d-org', createdAtMs: Date.UTC(2026, 9, 3) }],
      ['registrationRefunds/g1', { registrationId: 'h_rr', status: 'linked', origin: 'organizer', metadata: { gatewayStatus: 'pending' }, amountPaise: 1_200, createdAt: at }],
      ['registrationRefunds/g2', { registrationId: 'h_rr', status: 'linked', origin: 'organizer', metadata: { gatewayStatus: 'processed' }, amountPaise: 7_777, createdAt: at }],
      ['registrations/rp1', { paymentStatus: 'refund_pending', refundClaim: { amountPaise: 900 } }],
      ['manualRegistrationRefunds/m1', { registrationId: 'h_man', status: 'pending', amountPaise: 800, organizerUid: 'p21d-org', createdAt: at }],
      ['manualRegistrationRefunds/m2', { registrationId: 'h_man', status: 'completed', amountPaise: 6_666, organizerUid: 'p21d-org', createdAt: at }],
      ['failedRefunds/f1', { status: 'open', kind: 'failed_refund', amountPaise: 600, registrationId: 'h_rr', paymentId: 'pay_1', createdAt: at }],
      ['failedRefunds/f2', { status: 'review', kind: 'failed_refund', amountPaise: 400, paymentId: 'pay_2', createdAt: at }],
      ['failedRefunds/f3', { status: 'resolved', kind: 'failed_refund', amountPaise: 5_555, createdAt: at }],
      ['walletClawbacks/k1', { organizerUid: 'p21d-org', status: 'open', reversalAmountPaise: 1_000, recoveredAmountPaise: 0, outstandingAmountPaise: 1_000, transactionId: 'ptx_h_rev', sourceType: 'registration', sourceId: 'h_rev', createdAt: at }],
      ['walletClawbacks/k2', { organizerUid: 'p21d-org', status: 'partially_recovered', reversalAmountPaise: 1_000, recoveredAmountPaise: 500, offPlatformRecoveredAmountPaise: 200, outstandingAmountPaise: 300, transactionId: 'ptx_gone2', sourceType: 'registration', sourceId: 'x', createdAt: at }],
      ['walletClawbacks/k3', { organizerUid: 'p21d-org', status: 'recovered', reversalAmountPaise: 900, recoveredAmountPaise: 900, outstandingAmountPaise: 0, createdAt: at }],
      ['walletClawbacks/k4', { organizerUid: 'p21d-org', status: 'waived', reversalAmountPaise: 800, recoveredAmountPaise: 0, outstandingAmountPaise: 800, createdAt: at }],
    ])
    const l = (await liabs()).body.lines
    expect(l.cancellationOpen).toMatchObject({ state: 'exact', count: 2, valuePaise: 8_000 })
    expect(l.cancellationPartial).toMatchObject({ state: 'exact', count: 1, valuePaise: 2_000 })
    expect(l.cancellationPartialRefunded).toMatchObject({ state: 'exact', valuePaise: 1_000 })
    expect(l.cancellationExposure).toMatchObject({ state: 'exact', count: 1, valuePaise: 4_000 })
    expect(l.refundRequested).toMatchObject({ state: 'exact', count: 1, valuePaise: 1_500 })
    expect(l.refundApproved).toMatchObject({ state: 'exact', count: 1, valuePaise: 2_500 })
    expect(l.refundProcessing).toMatchObject({ state: 'exact', count: 1, valuePaise: 3_500 })        // processed 9,999 / rejected 8,888 excluded
    expect(l.refundRequestFailed).toMatchObject({ state: 'exact', count: 1, valuePaise: 700 })
    expect(l.gatewayPendingRecorded).toMatchObject({ state: 'incomplete', count: 1, valuePaise: 1_200 }) // gateway-confirmed g2 excluded
    expect(l.fullRefundsInFlight).toMatchObject({ state: 'exact', count: 1, valuePaise: 900 })
    expect(l.manualPending).toMatchObject({ state: 'exact', count: 1, valuePaise: 800 })              // completed m2 excluded
    expect(l.clawbackOpen).toMatchObject({ state: 'exact', count: 1, valuePaise: 1_000 })
    expect(l.clawbackPartial).toMatchObject({ state: 'exact', count: 1, valuePaise: 300 })            // already net of recoveries
    expect(l.clawbackRecovered).toMatchObject({ state: 'exact', count: 2, valuePaise: 700 })          // 500 wallet + 200 off-platform; count = clawbacks once
    expect(l.disputesProtected).toMatchObject({ state: 'exact', count: 2, valuePaise: 5_000 })
    expect(l.disputesInReview).toMatchObject({ state: 'exact', count: 1 })
    const f = (await liabs()).body.failedRefunds
    expect(f.failed_refund).toMatchObject({ state: 'exact', count: 2, valuePaise: 1_000 })            // resolved f3 excluded
  }, T)

  it('R1 · drill-down: id-paged records; a ledger link only when named AND existing; missing relationships stated', async () => {
    const appr = await walk('hold_approval', 1)
    expect(appr.ids).toEqual(['ptx_h_canc_appr', 'ptx_h_nonet']); expect(appr.pages).toBe(2)
    const ar = (await records('category=hold_approval')).body.rows
    expect(ar.find(x => x.id === 'ptx_h_nonet')!.amountPaise).toBeNull()                             // missing, not 0
    expect(ar.find(x => x.id === 'ptx_h_canc_appr')!.holdCategories).toEqual(['cancellation', 'approval'])
    expect((await walk('hold_dispute', 25)).ids).toEqual(['ptx_h_disp_rr', 'ptx_p_disp'])

    const co = (await records('category=cancellation_open')).body.rows
    expect(co.find(x => x.id === 'h_canc_appr')!.ledger).toEqual({ id: 'ptx_h_canc_appr', link: 'verified' })
    expect(co.find(x => x.id === 'lc_gone')!.ledger).toEqual({ id: 'ptx_gone', link: 'not_found' })
    expect(co.find(x => x.id === 'h_canc_appr')!.amountPaise).toBe(5_000)
    expect((await records('category=cancellation_partial')).body.rows[0].ledger).toBeNull()             // the liability names no row
    expect((await records('category=cancellation_partial')).body.rows[0].linkNote).toMatch(/names no ledger row/)

    const k = (await records('category=clawback_open')).body.rows[0]
    expect(k).toMatchObject({ id: 'k1', amountPaise: 1_000, ledger: { id: 'ptx_h_rev', link: 'verified' } })
    expect((await records('category=clawback_partial')).body.rows[0]).toMatchObject({ amountPaise: 300, amounts: { reversal: 1_000, recovered: 500, offPlatformRecovered: 200 }, ledger: { id: 'ptx_gone2', link: 'not_found' } })

    const fr = (await records('category=failed_failed_refund')).body.rows
    expect(fr.map(x => x.id)).toEqual(['f1', 'f2'])
    expect(fr[0].ledger).toEqual({ id: 'ptx_h_rr', link: 'verified' })
    expect(fr[1]).toMatchObject({ ledger: null }); expect(fr[1].linkNote).toMatch(/names no registration/)
    expect((await records('category=request_approved')).body.rows[0].ledger).toEqual({ id: 'ptx_nobody', link: 'not_found' })
    expect((await walk('request_processing', 1)).ids).toEqual(['rq3'])
    expect((await records('category=manual_pending')).body.rows.map(x => x.id)).toEqual(['m1'])
    expect((await records('category=gateway_pending')).body.rows.map(x => x.id)).toEqual(['g1'])
  }, T)

  it('R2 · a failed records read is FAILED (no rows); a failed ledger verification leaves links unverified; a genuine empty list is empty', async () => {
    const restore = swapFailing('registrationCancellationLiabilities')
    try {
      const r = await records('category=cancellation_open')
      expect(r.body).toMatchObject({ state: 'failed', rows: [], nextCursor: null })
      expect(r.body.error).toMatch(/FAILED_PRECONDITION/)
    } finally { restore() }
    const restore2 = swapFailing('platformTransactions')
    try {
      const r = await records('category=clawback_open')
      expect(r.body.state).toBe('exact')
      expect(r.body.rows[0].ledger).toEqual({ id: 'ptx_h_rev', link: 'unverified' })
      expect(r.body.issues.join(' ')).toMatch(/could not be verified/)
    } finally { restore2() }
    expect((await records('category=failed_duplicate_hold')).body).toMatchObject({ state: 'exact', rows: [], nextCursor: null, error: null })
  }, T)

  it('M1 · malformed records: a liability without its amount makes the line INCOMPLETE (named), never a silent 0', async () => {
    await writeAll([['registrationCancellationLiabilities/lc_bad', { registrationId: 'lc_bad', status: 'partially_refunded', refundedPaise: 100 }]])
    const l = (await liabs()).body.lines
    expect(l.cancellationPartial).toMatchObject({ state: 'incomplete', count: 2, valuePaise: 2_000 })
    expect(l.cancellationPartial.issues.join(' ')).toMatch(/1 record\(s\) carry no usable amount/)
    expect((await records('category=cancellation_partial')).body.rows.find(x => x.id === 'lc_bad')!.amountPaise).toBeNull()
  }, T)

  it('S1 · Super Admin only; parameters validated; GET only', async () => {
    h.admin = null
    try {
      expect((await V_GET(req('/api/admin/finance/holds-liabilities?view=holds'))).status).toBe(403)
      expect((await R_GET(req('/api/admin/finance/holds-liabilities/records?category=hold_dispute'))).status).toBe(403)
    } finally { h.admin = 'p21d-super' }
    expect((await V_GET(req('/api/admin/finance/holds-liabilities'))).status).toBe(400)
    expect((await V_GET(req('/api/admin/finance/holds-liabilities?view=everything'))).status).toBe(400)
    expect((await records('category=nope')).status).toBe(400)
    expect((await records('category=hold_dispute&limit=101')).status).toBe(400)
    expect((await records('category=hold_dispute&cursor=a%2Fb')).status).toBe(400)
    for (const m of routes) for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(m[verb], verb).toBeUndefined()
  }, T)

  it('W1 · every view and drill-down writes nothing (namespace snapshot before / after)', async () => {
    const cols = ['platformTransactions', 'paymentDisputes', 'registrationCancellationLiabilities', 'organizerRefundRequests', 'registrationRefunds', 'registrations', 'manualRegistrationRefunds', 'failedRefunds', 'walletClawbacks', 'settlementReleases', 'settlementRequests', 'organizerRevenueWallets', 'adminAuditLogs']
    const snap = async () => {
      const out: Record<string, string[]> = {}
      for (const c of cols) out[c] = (await db.collection(c).get()).docs.map(x => `${x.id}@${x.updateTime.toMillis()}`).sort()
      return JSON.stringify(out)
    }
    const before = await snap()
    await holds(); await liabs()
    for (const c of ['hold_refund_review', 'hold_pending_reversal', 'hold_manual_refund', 'hold_cancellation', 'hold_approval', 'hold_integrity', 'hold_dispute', 'hold_unclassified',
      'cancellation_open', 'cancellation_partial', 'request_pending_review', 'request_approved', 'request_processing', 'request_failed', 'gateway_pending', 'manual_pending',
      'clawback_open', 'clawback_partial', 'failed_failed_refund', 'failed_settlement_hold']) await records(`category=${c}`)
    expect(await snap()).toBe(before)
  }, T)

  it('C1 · more than 500 active dispute holds: Dispute holds becomes a LOWER BOUND (propagated through the combined figure)', async () => {
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < 501; i++) docs.push([`paymentDisputes/cap_${String(i).padStart(3, '0')}`, { disputeId: `cap_${i}`, ptxId: 'ptx_p_disp', organizerUid: 'p21d-org', holdActive: true, protection: 'hold', status: 'open', exposurePaise: 1 }])
    await writeAll(docs)
    const c = (await holds()).body.categories
    expect(c.dispute.state).toBe('lower_bound')
    expect(c.dispute.issues.join(' ')).toMatch(/more than 500 active dispute holds/)
    expect(c.refund_review.state).toBe('exact')                                                        // other categories untouched
    expect((await records('category=hold_dispute')).body.state).toBe('lower_bound')
  }, T)

  it('C2 · more than 2,000 held rows: every category becomes a LOWER BOUND (the cap is disclosed); the all-holds figure stays complete', async () => {
    const docs: Array<[string, Json]> = []
    for (let i = 0; i < 2_001; i++) docs.push(ptx(`zcap_${String(i).padStart(4, '0')}`, { netSettlementPaise: 100, approvalHold: { registrationId: `z${i}` } }))
    await writeAll(docs)
    const hb = (await holds()).body
    for (const [k, m] of Object.entries(hb.categories)) {
      // the weakest state wins (the shared P2.1B convention): Approval is capped AND missing an amount → incomplete;
      // either way the cap is disclosed on every category and none reads as exact
      expect(m.state, k).toBe(k === 'approval' ? 'incomplete' : 'lower_bound')
      expect(m.issues.join(' '), k).toMatch(k === 'dispute' ? /lower bound|more than/ : /more than 2,000 held rows/)
    }
    // the all-holds figure does not depend on the held-row read: the corrected aggregate stays complete at any scale
    expect(hb.allHolds).toMatchObject({ state: 'incomplete', count: 8 + 2_001, valuePaise: 26_000 + 2_001 * 100 })   // incomplete only for h_nonet's missing net
    expect(hb.overlap).toMatchObject({ state: 'lower_bound', capped: true, rowsRead: 2_000 })
  }, T)
})
