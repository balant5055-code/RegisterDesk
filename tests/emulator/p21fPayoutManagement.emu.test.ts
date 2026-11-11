// P2.1F — Payout Management on REAL Firestore (emulator). Every lifecycle record the views read is produced by the
// EXISTING routes — the organizer request (POST /api/organizer/settlements) and the Super Admin workflow
// (PATCH /api/admin/settlements/[id]: approve / paid / reject) — never re-implemented here. Covers: exact zero vs failed;
// the lifecycle and the amounts at each stage; duplicate prevention (a second pending request, a concurrent paid, a
// reused UTR) — the wallet debited once; malformed and missing records; duplicate-reference and wallet-mismatch
// exceptions; server-side filters and paging without duplicates; the nine detail sections with masked data; Super
// Admin only; GET only; and that the views write nothing. Synthetic data, private namespace only. Nothing here makes,
// retries or authorizes a bank transfer.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const DAY = 86_400_000
const SUPER = 'p21f-super', SUPER2 = 'p21f-super2', SUPER3 = 'p21f-super3'

const h = vi.hoisted(() => ({ who: '' as string, admin: 'p21f-super' as string | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p21f', RAZORPAY_KEY_SECRET: 'p21f',
  razorpay: { payments: { refund: async () => { throw new Error('no refund in this suite') }, fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }) } },
}))
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p21f-super', 'p21f-super2', 'p21f-super3'].includes(u) ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p21f-super', 'p21f-super2', 'p21f-super3'].includes(u) ? u : null },
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>
type M = { valuePaise: number | null; count: number | null; state: string; issues: string[] }
const req = (body?: unknown, method = 'POST', auth = 'Bearer t') => new NextRequest('http://localhost/api/test', {
  method, headers: { 'Content-Type': 'application/json', authorization: auth }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })
const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

describeEmu('P2.1F · Payout Management', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let GET: (r: NextRequest) => Promise<Response>
  let routeModule: Record<string, unknown>
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  const savedAdminUids = process.env.ADMIN_UIDS
  const PROFILE_MS = Date.parse('2026-09-01T10:00:00.000Z')
  let n = 0, k = 0

  const view = async (qs: string, auth = 'Bearer t') => {
    const r = await GET(new NextRequest(`http://localhost/api/admin/finance/payout-management?${qs}`, { headers: { authorization: auth } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const walk = async (qs: string, limit: number) => {
    const ids: string[] = []; let cursor: string | null = null, pages = 0
    do {
      const r = await view(`${qs}&limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      expect(r.status, qs).toBe(200)
      ids.push(...(r.body.rows as Json[]).map(x => (x.id ?? (x.subject as Json).id) as string)); cursor = r.body.nextCursor as string | null
      if (++pages > 60) throw new Error('runaway')
    } while (cursor)
    return { ids, pages }
  }
  async function organizer(tag: string) {
    const uid = `p21f-org-${tag}-${++n}`
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true, organizationName: `P21F ${tag}`, email: `owner.${tag}@example.test` })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({
      uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
      upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: FS.Timestamp.fromMillis(PROFILE_MS + 1000), verifiedBy: SUPER,
      verifiedVersion: PROFILE_MS, rejectionNote: null, createdAt: FS.Timestamp.fromMillis(PROFILE_MS), updatedAt: FS.Timestamp.fromMillis(PROFILE_MS + 1000),
    })
    return uid
  }
  /** funds `uid`'s available balance through the REAL credit + release path */
  async function funded(uid: string, net: number) {
    const id = `p21f-reg-${++n}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: 'p21f-ev', status: 'confirmed', paymentStatus: 'paid', amount: net })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: 'p21f-ev', entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0,
      gatewayFeeEstimatePaise: 0, netSettlementPaise: net, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR',
      gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
  }
  const request = async (uid: string, amountPaise: number) => {
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = uid
    try { return await json(await POST(req({ amountPaise }))) } finally { h.who = '' }
  }
  const settle = async (id: string, body: Json, as = SUPER) => {
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    return json(await PATCH(req(body, 'PATCH', `Bearer as:${as}`), ctx(id)))
  }
  const approve = (id: string) => settle(id, { action: 'approve', reason: 'checked for test' })
  const pay = (id: string, utr: string, as = SUPER2) => settle(id, { action: 'paid', reason: 'bank transfer sent', utrNumber: utr, confirmTransferCompleted: true }, as)
  const reject = (id: string) => settle(id, { action: 'reject', reason: 'organizer asked to cancel' })
  const utr = () => `P21FUTR${process.pid}N${++k}`
  const wallet = async (uid: string) => (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!
  const ov = async () => (await view('view=overview')).body.overview as Record<string, M & Json>
  const ids: Record<string, string> = {}
  const orgs: Record<string, string> = {}

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    process.env.ADMIN_UIDS = `${SUPER},${SUPER2},${SUPER3}`
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    routeModule = await import('@/app/api/admin/finance/payout-management/route') as never
    GET = routeModule.GET as never
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = savedAdminUids })
  beforeEach(() => { h.who = ''; h.admin = SUPER; process.env.ADMIN_UIDS = `${SUPER},${SUPER2},${SUPER3}` })

  it('Z1 · nothing recorded: every figure an EXACT zero, every list a genuine empty list (distinct from failed); failed is Unavailable', async () => {
    const o = await view('view=overview')
    expect(o.status).toBe(200); expect(o.cache).toBe('no-store')
    const v = o.body.overview as Record<string, M & Json>
    for (const key of ['walletAvailable', 'walletReserved', 'pending', 'approved', 'paid', 'rejected', 'reviewOpen', 'exceptionPending', 'staleApproved']) {
      expect(v[key], key).toMatchObject({ state: 'exact', valuePaise: 0 })
    }
    expect(v.failed).toMatchObject({ state: 'unavailable', valuePaise: null })
    expect(v.reconciliation).toMatchObject({ state: 'exact', total: 0, bySeverity: { high: 0, medium: 0, low: 0 } })
    expect((await view('view=queue')).body).toMatchObject({ rows: [], nextCursor: null })
    expect((await view('view=exceptions')).body).toMatchObject({ state: 'exact', rows: [], total: 0, nextCursor: null })
  }, T)

  it('L1 · lifecycle through the REAL routes: requested → approved → paid; rejected; the amounts at each stage', async () => {
    const uid = orgs.a = await organizer('a')
    await funded(uid, 30_000)
    const r1 = await request(uid, 6_000); expect(r1.status).toBe(201); ids.paid = r1.body.id as string
    // requested: reserved inside available
    let row = ((await view(`view=queue&organizer=${uid}`)).body.rows as Json[])[0]
    expect(row).toMatchObject({ id: ids.paid, status: 'pending', amounts: { requestedPaise: 6_000, reservedPaise: 6_000, debitedPaise: 0, confirmedPaidPaise: 0 } })
    expect((await ov()).pending).toMatchObject({ state: 'exact', count: 1, valuePaise: 6_000 })
    expect((await ov()).walletReserved).toMatchObject({ state: 'exact', valuePaise: 6_000 })
    // a second pending request is refused by the existing route (one open request)
    expect((await request(uid, 1_000)).status).toBe(409)
    expect((await approve(ids.paid)).status).toBe(200)
    expect((await ov()).approved).toMatchObject({ count: 1, valuePaise: 6_000 })
    const before = await wallet(uid)
    // CONCURRENT paid by two Super Admins with the same UTR: exactly one records; the wallet is debited once
    const u = ids.utr = utr()
    const both = await Promise.all([pay(ids.paid, u, SUPER2), pay(ids.paid, u, SUPER3)])
    expect(both.map(x => x.status).sort()).toEqual([200, 409])
    const after = await wallet(uid)
    expect(after.availablePaise).toBe(before.availablePaise - 6_000)
    expect(after.settledPaise).toBe(6_000); expect(after.inTransitPaise).toBe(0)
    expect((await db.collection('adminAuditLogs').where('entityId', '==', ids.paid).where('action', '==', 'settlement.paid').get()).size).toBe(1)
    row = ((await view(`view=queue&organizer=${uid}&status=paid`)).body.rows as Json[])[0]
    expect(row).toMatchObject({ id: ids.paid, status: 'paid', amounts: { reservedPaise: 0, debitedPaise: 6_000, debitedSource: 'request', confirmedPaidPaise: 6_000 } })
    expect(String(row.reference)).not.toContain(u.slice(2, -4))                                                    // masked
    // a reused UTR on another payout is refused by the existing route (one UTR, one payout)
    const r2 = await request(uid, 4_000); ids.reuse = r2.body.id as string
    expect((await approve(ids.reuse)).status).toBe(200)
    expect(await pay(ids.reuse, u.toLowerCase())).toMatchObject({ status: 409, body: { code: 'UTR_IN_USE' } })
    // rejected / cancelled releases the reservation — an APPROVED payout only with the explicit "no transfer was made"
    expect((await reject(ids.reuse)).status).toBe(409)
    expect((await settle(ids.reuse, { action: 'reject', reason: 'bank transfer failed — not sent', confirmNoTransfer: true })).status).toBe(200)
    const v = await ov()
    expect(v.paid).toMatchObject({ state: 'exact', count: 1, valuePaise: 6_000 })
    expect(v.rejected).toMatchObject({ state: 'exact', count: 1, valuePaise: 4_000 })
    expect(v.pending).toMatchObject({ count: 0 }); expect(v.approved).toMatchObject({ count: 0 })
    expect(v.walletReserved).toMatchObject({ valuePaise: 0 })
    expect(v.walletAvailable).toMatchObject({ state: 'exact', valuePaise: (await wallet(uid)).availablePaise })
    // a clean lifecycle raises no exception
    const ex = (await view('view=exceptions')).body
    expect((ex.rows as Array<{ organizerUid: string }>).filter(x => x.organizerUid === uid)).toEqual([])
  }, T)

  it('D1 · the nine detail sections load independently; bank reference and e-mail masked; 404 / 400', async () => {
    const sections = ['request', 'organizer', 'wallet_points', 'amounts', 'transfer', 'closure', 'recovery', 'ledger', 'audit']
    const out: Record<string, Json> = {}
    for (const s of sections) {
      const r = await view(`view=detail&id=${ids.paid}&section=${s}`)
      expect(r.status, s).toBe(200); expect(r.cache).toBe('no-store')
      out[s] = (r.body.section as Json)
      expect(out[s].state, s).not.toBe('failed')
    }
    const text = JSON.stringify(out)
    expect(text).not.toContain(ids.utr); expect(text).not.toContain(`owner.a@example.test`); expect(text).not.toContain('123456789012')
    expect((out.organizer.data as Json).email).toMatch(/^o•+@example\.test$/)
    expect(out.transfer).toMatchObject({ state: 'exact', data: { recordable: true, referenceReserved: true, confirmation: { transferConfirmed: true } } })
    expect(out.amounts).toMatchObject({ data: { requestedPaise: 6_000, debitedPaise: 6_000, confirmedPaidPaise: 6_000 } })
    expect((out.wallet_points.data as { points: unknown[] }).points.length).toBeGreaterThan(0)
    expect(out.ledger).toMatchObject({ data: { ledgerEntries: null, walletReconciliation: { inTransitExcessPaise: 0 } } })
    expect((out.audit.data as { entries: Json[] }).entries.map(e => e.action)).toEqual(expect.arrayContaining(['settlement.requested', 'settlement.approved', 'settlement.paid']))
    const closed = (await view(`view=detail&id=${ids.reuse}&section=closure`)).body.section as Json
    expect(closed).toMatchObject({ data: { rejected: true, reasons: [{ reason: 'bank transfer failed — not sent', confirmNoTransfer: true }] } })
    expect((await view('view=detail&id=no_such_payout&section=request')).status).toBe(404)
    expect((await view(`view=detail&id=${ids.paid}&section=everything`)).status).toBe(400)
    expect((await view('view=detail&id=../x&section=request')).status).toBe(400)
  }, T)

  it('X1 · malformed and inconsistent records become named exceptions with a source and severity — nothing repaired', async () => {
    const uid = orgs.x = await organizer('x')
    const now = FS.Timestamp.now()
    const put = (id: string, d: Json) => db.doc(`settlementRequests/${id}`).set({ organizerUid: uid, requestedAt: now, ...d })
    const dup = `P21FDUP${process.pid}`
    await put('p21f_dup_1', { status: 'paid', amountPaise: 1_000, utrNumber: dup, paidAt: now })
    await put('p21f_dup_2', { status: 'paid', amountPaise: 2_000, utrNumber: dup.toLowerCase(), paidAt: now })
    await put('p21f_noref', { status: 'paid', amountPaise: 500, paidAt: now })
    await put('p21f_badamt', { status: 'pending', amountPaise: '700', reserved: true })
    await put('p21f_review', { status: 'approved', amountPaise: 900, reserved: false, payoutReview: { status: 'open' }, approvedAt: now })
    await put('p21f_stale', { status: 'approved', amountPaise: 800, reserved: true, approvedAt: FS.Timestamp.fromMillis(Date.now() - 10 * DAY) })
    // the wallet records neither the paid payouts (settled 0) nor the stale reservation (inTransit 0)
    await db.doc(`organizerRevenueWallets/${uid}`).set({ organizerUid: uid, pendingPaise: 0, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    const before = JSON.stringify((await db.collection('settlementRequests').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))
    const e = (await view('view=exceptions&limit=100')).body
    const mine = (e.rows as Array<{ kind: string; severity: string; subject: { id: string }; organizerUid: string; detail: Json }>).filter(x => x.organizerUid === uid)
    const kinds = mine.map(x => `${x.kind}:${x.subject.id}`).sort()
    expect(kinds).toEqual([
      `duplicate_reference:p21f_dup_1`, `duplicate_reference:p21f_dup_2`,
      `malformed_amount:p21f_badamt`,
      `open_above_reserved:${uid}`,                                   // the stale request holds 800 reserved; the wallet 0
      `paid_reference_unreserved:p21f_dup_1`, `paid_reference_unreserved:p21f_dup_2`,
      `paid_without_reference:p21f_noref`,
      `review_open:p21f_review`,
      `settled_below_paid:${uid}`,
      `stale_approval:p21f_stale`,
    ].sort())
    expect(mine.find(x => x.kind === 'open_above_reserved')!.detail).toMatchObject({ walletReservedPaise: 0, openReservedPayoutsPaise: 800 })   // the malformed amount is not summed
    expect(JSON.stringify(mine)).not.toContain(dup)                                                              // masked
    expect(mine.find(x => x.kind === 'settled_below_paid')!.detail).toMatchObject({ walletSettledPaise: 0, paidPayoutsPaise: 3_500, differencePaise: -3_500 })
    // severity filter + paging over the exceptions without duplicates
    const high = (await view('view=exceptions&severity=high&limit=100')).body.rows as Array<{ severity: string }>
    expect(high.length).toBeGreaterThan(0); expect(high.every(x => x.severity === 'high')).toBe(true)
    const w = await walk('view=exceptions', 2)
    expect(w.ids.length).toBe((await view('view=exceptions&limit=100')).body.total)
    // the malformed amount is shown as unknown — never 0
    const bad = (await view('view=detail&id=p21f_badamt&section=amounts')).body.section as Json
    expect(bad).toMatchObject({ state: 'incomplete', data: { requestedPaise: null, reservedPaise: null } })
    // unresolved filters
    expect(((await view(`view=queue&organizer=${uid}&unresolved=review`)).body.rows as Json[]).map(r => r.id)).toEqual(['p21f_review'])
    expect((await ov()).reviewOpen).toMatchObject({ state: 'exact', count: 1, valuePaise: 900 })
    expect((await ov()).staleApproved).toMatchObject({ state: 'exact', count: 1, valuePaise: 800 })
    // nothing repaired
    expect(JSON.stringify((await db.collection('settlementRequests').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))).toBe(before)
  }, T)

  it('X2 · the malformed amount makes the status total incomplete (numeric completeness) — not a smaller exact figure', async () => {
    const v = await ov()
    expect(v.pending.state).not.toBe('exact')
    expect(v.pending.issues.length).toBeGreaterThan(0)
    expect(v.paid.state).toBe('exact')                                                                          // other stages unaffected
  }, T)

  it('X3 · malformed REJECTED amounts are low-severity data-quality exceptions naming the field — no debit, liability or open state inferred', async () => {
    const uid = orgs.r = await organizer('r')
    const put = (id: string, extra: Json) => db.doc(`settlementRequests/${id}`).set({ organizerUid: uid, status: 'rejected', requestedAt: FS.Timestamp.now(), ...extra })
    await put('p21f_rej_missing', {}); await put('p21f_rej_null', { amountPaise: null }); await put('p21f_rej_text', { amountPaise: '700' })
    await put('p21f_rej_frac', { amountPaise: 10.5 }); await put('p21f_rej_ok', { amountPaise: 5_000 })
    await db.doc(`organizerRevenueWallets/${uid}`).set({ organizerUid: uid, pendingPaise: 0, availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    const all = (await view('view=exceptions&limit=100')).body
    const mine = (all.rows as Array<{ kind: string; severity: string; subject: { id: string }; organizerUid: string; detail: Json }>).filter(x => x.organizerUid === uid)
    expect(mine.map(x => `${x.kind}:${x.subject.id}:${x.severity}`).sort()).toEqual([
      'malformed_amount:p21f_rej_frac:low', 'malformed_amount:p21f_rej_missing:low', 'malformed_amount:p21f_rej_null:low', 'malformed_amount:p21f_rej_text:low',
    ])                                                                          // no wallet, open, reservation or debit exception
    const by = (id: string) => mine.find(x => x.subject.id === id)!.detail
    expect(by('p21f_rej_frac')).toEqual({ status: 'rejected', field: 'amountPaise', defect: 'not a whole number of paise' })
    expect(by('p21f_rej_text')).toMatchObject({ defect: 'stored as text' }); expect(by('p21f_rej_null')).toMatchObject({ defect: 'null' }); expect(by('p21f_rej_missing')).toMatchObject({ defect: 'missing' })
    // severity filter: in "low", not in "high"; paging over all exceptions without duplicates
    const low = (await view('view=exceptions&severity=low&limit=100')).body.rows as Array<{ subject: { id: string }; severity: string }>
    expect(low.every(x => x.severity === 'low')).toBe(true); expect(low.map(x => x.subject.id)).toEqual(expect.arrayContaining(['p21f_rej_frac', 'p21f_rej_text']))
    expect(((await view('view=exceptions&severity=high&limit=100')).body.rows as Array<{ subject: { id: string } }>).some(x => x.subject.id.startsWith('p21f_rej_'))).toBe(false)
    const w = await walk('view=exceptions', 3)
    expect(w.ids.length).toBe(all.total); expect([...w.ids].sort()).toEqual((all.rows as Array<{ subject: { id: string } }>).map(x => x.subject.id).sort())
    const lw = await walk('view=exceptions&severity=low', 2)
    expect(lw.ids.length).toBe((await view('view=exceptions&severity=low&limit=100')).body.total)
    // the rejected tile becomes incomplete; the queue rows show no amount (never ₹0) and no reservation / debit
    expect((await ov()).rejected.state).not.toBe('exact')
    const rows = (await view(`view=queue&organizer=${uid}`)).body.rows as Json[]
    expect(rows.find(r => r.id === 'p21f_rej_frac')).toMatchObject({ status: 'rejected', amounts: { requestedPaise: null, reservedPaise: null, debitedPaise: 0, confirmedPaidPaise: 0 } })
  }, T)

  it('C1 · a fractional amount makes the P2.1F tile and the P2.1A total incomplete alike; both dashboards agree figure for figure', async () => {
    const { readPayoutTotals } = await import('@/lib/settlements/payoutTotals')
    const t0 = await readPayoutTotals(), v0 = await ov()
    // agreement on what both show (P2.1A: pending / approved / paid amounts + rejected count)
    const agree = (t: typeof t0, v: typeof v0) => {
      expect(t.stats).not.toBeNull()
      expect([v.pending.count, v.pending.valuePaise]).toEqual([t.stats!.pendingCount, t.stats!.pendingPaise])
      expect([v.approved.count, v.approved.valuePaise]).toEqual([t.stats!.approvedCount, t.stats!.approvedPaise])
      expect([v.paid.count, v.paid.valuePaise]).toEqual([t.stats!.paidCount, t.stats!.paidPaise])
      expect(v.rejected.count).toBe(t.stats!.rejectedCount)
      for (const s of ['pending', 'approved', 'paid'] as const) expect(v[s].state === 'exact', s).toBe(!t.issues.some(i => i.startsWith(`${s}:`)))
    }
    agree(t0, v0)
    expect(v0.paid.state).toBe('exact')
    // 0.25 + 0.75 = 1: a whole SUM hiding two fractional amounts
    const uid = await organizer('c')
    await db.doc('settlementRequests/p21f_frac_1').set({ organizerUid: uid, status: 'paid', amountPaise: 100.25, utrNumber: 'P21FFRACA1', paidAt: FS.Timestamp.now(), requestedAt: FS.Timestamp.now() })
    await db.doc('settlementRequests/p21f_frac_2').set({ organizerUid: uid, status: 'paid', amountPaise: 99.75, utrNumber: 'P21FFRACA2', paidAt: FS.Timestamp.now(), requestedAt: FS.Timestamp.now() })
    try {
      const t1 = await readPayoutTotals(), v1 = await ov()
      expect(t1.state).toBe('incomplete'); expect(t1.issues).toContain('paid: 2 request(s) have an amountPaise that is not a whole number of paise')
      expect(v1.paid.state).toBe('incomplete'); expect(v1.paid.issues.join(' ')).toMatch(/2 request\(s\) have an amountPaise that is not a whole number of paise/)
      agree(t1, v1)
      const ex = ((await view('view=exceptions&limit=100')).body.rows as Array<{ kind: string; subject: { id: string }; severity: string }>).filter(x => x.subject.id.startsWith('p21f_frac_') && x.kind === 'malformed_amount')
      expect(ex.map(x => `${x.subject.id}:${x.severity}`).sort()).toEqual(['p21f_frac_1:high', 'p21f_frac_2:high'])
    } finally { await Promise.all(['p21f_frac_1', 'p21f_frac_2'].map(id => db.doc(`settlementRequests/${id}`).delete())) }
  }, T)

  it('Q1 · server-side filters and paging without duplicates', async () => {
    const all = await walk('view=queue', 2)
    expect(new Set(all.ids).size).toBe(all.ids.length)
    expect(all.ids).toEqual(expect.arrayContaining([ids.paid, ids.reuse, 'p21f_dup_1', 'p21f_badamt']))
    const byOrg = await walk(`view=queue&organizer=${orgs.x}`, 1)
    expect(byOrg.ids.sort()).toEqual(['p21f_badamt', 'p21f_dup_1', 'p21f_dup_2', 'p21f_noref', 'p21f_review', 'p21f_stale'])
    // amount range (rupees, inclusive), ordered by amount descending
    const amt = (await view(`view=queue&organizer=${orgs.x}&min=8&max=20`)).body.rows as Json[]
    expect(amt.map(r => r.id)).toEqual(['p21f_dup_2', 'p21f_dup_1', 'p21f_review', 'p21f_stale'])
    expect(((await view(`view=queue&status=paid&min=10&max=10`)).body.rows as Json[]).map(r => r.id)).toEqual(['p21f_dup_1'])
    // request-date range (India time)
    expect(((await view(`view=queue&organizer=${orgs.x}&range=7d`)).body.rows as Json[]).length).toBe(6)
    expect(((await view(`view=queue&organizer=${orgs.a}&status=rejected`)).body.rows as Json[]).map(r => r.id)).toEqual([ids.reuse])
    expect((await view('view=queue&cursor=not_a_payout')).status).toBe(400)
  }, T)

  it('F1 · a failed read is FAILED (500 / failed metric) — never an empty list or a zero', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (c: string) => unknown }).collection = (c: string) => (c === 'settlementRequests' ? failing : orig(c))
    try {
      const q = await view('view=queue'); expect(q.status).toBe(500); expect(q.body.rows).toBeUndefined()
      const e = await view('view=exceptions'); expect(e.status).toBe(500); expect(e.body.rows).toBeUndefined()
      const v = await ov()
      for (const key of ['pending', 'approved', 'paid', 'rejected', 'reviewOpen']) expect(v[key], key).toMatchObject({ state: 'failed', valuePaise: null })
      expect(v.reconciliation).toMatchObject({ state: 'failed' })
      expect(v.walletAvailable.state).toBe('exact')                                                               // other figures unaffected
    } finally { (db as unknown as { collection: unknown }).collection = orig }
  }, T)

  it('S1 · Super Admin only; parameters validated; GET only', async () => {
    h.admin = null
    try { expect((await view('view=overview')).status).toBe(403) } finally { h.admin = SUPER }
    for (const qs of ['', 'view=all', 'view=queue&status=failed', 'view=queue&status=paid&unresolved=review', 'view=queue&min=abc', 'view=queue&min=5&max=1',
      'view=queue&range=7d&min=1', 'view=queue&limit=0', 'view=queue&range=weekly', 'view=exceptions&severity=critical', 'view=exceptions&cursor=-1', 'view=detail&id=x']) {
      expect((await view(qs)).status, qs).toBe(400)
    }
    for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(routeModule[verb], verb).toBeUndefined()
  }, T)

  it('W1 · the read views write nothing (namespace snapshot before / after every view and page)', async () => {
    const cols = ['settlementRequests', 'organizerRevenueWallets', 'payoutTransferReferences', 'adminAuditLogs', 'walletClawbacks', 'platformTransactions', 'users', 'notifications', 'notificationOutbox']
    const snap = async () => JSON.stringify(await Promise.all(cols.map(async c => (await db.collection(c).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))))
    const before = await snap()
    for (const qs of ['view=overview', 'view=queue', 'view=queue&status=paid', 'view=queue&unresolved=review', 'view=exceptions', 'view=exceptions&severity=high']) await view(qs)
    for (const s of ['request', 'organizer', 'wallet_points', 'amounts', 'transfer', 'closure', 'recovery', 'ledger', 'audit']) await view(`view=detail&id=${ids.paid}&section=${s}`)
    await walk('view=queue', 1); await walk('view=exceptions', 3)
    expect(await snap()).toBe(before)
  }, T)
})
