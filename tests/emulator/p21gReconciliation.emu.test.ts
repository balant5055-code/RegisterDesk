// P2.1G — Financial Reconciliation & Exports on REAL Firestore (emulator). A REAL flow through the existing writers —
// the ledger credit (recordPlatformTransactionAndCredit), the release job (releaseEligibleFunds), the organizer payout
// request and the Super Admin approve / paid routes — must reconcile with NO exception (no false positives). Seeded
// inconsistencies (fixtures in this private namespace) must each be found with the right state: mismatch, pending,
// incomplete, potential duplicate, unavailable, failed. Then: the exception queue's filters and paging, every export
// (filters, India-time boundaries, ordering, escaping, formula injection, masking, limits, incomplete and failed
// sources), Super Admin only, GET only, no-store, and that nothing is written. Private namespace only; nothing here
// moves money outside the emulator.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const DAY = 86_400_000
const SUPER = 'p21g-super', SUPER2 = 'p21g-super2'

const h = vi.hoisted(() => ({ who: '' as string, admin: 'p21g-super' as string | null }))
// small export limits so paging across pages and truncation are exercised with a handful of rows
vi.mock('@/lib/finance/reconciliation/exportRules', async orig => ({ ...(await orig<typeof import('@/lib/finance/reconciliation/exportRules')>()), EXPORT_ROW_CAP: 5, EXPORT_PAGE: 2 }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p21g', RAZORPAY_KEY_SECRET: 'p21g',
  razorpay: { payments: { refund: async () => { throw new Error('no refund in this suite') }, fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }) } },
}))
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p21g-super', 'p21g-super2'].includes(u) ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u && ['p21g-super', 'p21g-super2'].includes(u) ? u : null },
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>
type Cat = { key: string; group: string; state: string; count: number | null; amountPaise: number | null; exceptions: number; reason: string }
type Ex = { ref: string; group: string; category: string; kind: string; severity: string; state: string; record: { collection: string; id: string }; organizerUid: string | null; eventSlug: string | null; expectedPaise: number | null; observedPaise: number | null; differencePaise: number | null }
const req = (body?: unknown, method = 'POST', auth = 'Bearer t') => new NextRequest('http://localhost/api/test', { method, headers: { 'Content-Type': 'application/json', authorization: auth }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Json })

describeEmu('P2.1G · Reconciliation & exports', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let RECON: Record<string, unknown>, EXPORTS: Record<string, unknown>
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  const savedAdminUids = process.env.ADMIN_UIDS
  const PROFILE_MS = Date.parse('2026-09-01T10:00:00.000Z')
  const REAL = 'p21g-org-real', MIS = 'p21g-org-mis', NOWALLET = 'p21g-org-nowallet'
  let k = 0

  const view = async (qs: string, auth = 'Bearer t') => {
    const r = await (RECON.GET as (r: NextRequest) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/finance/reconciliation?${qs}`, { headers: { authorization: auth } }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const summary = async (range = '30d') => (await view(`view=summary&range=${range}`)).body.result as { categories: Cat[]; scope: Json; dailyRun: Json; exceptionCount: number }
  const cat = (s: { categories: Cat[] }, key: string) => s.categories.find(c => c.key === key)!
  const allEx = async (extra = '') => {
    const out: Ex[] = []; let cursor: string | null = null, pages = 0
    do {
      const r = await view(`view=exceptions&range=30d&limit=100${extra}${cursor ? `&cursor=${cursor}` : ''}`)
      expect(r.status).toBe(200)
      out.push(...(r.body.rows as Ex[])); cursor = r.body.nextCursor as string | null
      if (++pages > 50) throw new Error('runaway')
    } while (cursor)
    return out
  }
  const exp = async (qs: string, auth = 'Bearer t') => {
    const r = await (EXPORTS.GET as (r: NextRequest) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/finance/exports?${qs}`, { headers: { authorization: auth } }))
    return { status: r.status, cache: r.headers.get('cache-control'), type: r.headers.get('content-type'), xs: r.headers.get('x-export-status'), rows: r.headers.get('x-export-rows'), text: await r.text() }
  }
  /** the CSV's data part: header + rows (after the disclosure block and its blank line) */
  const table = (csv: string) => { const body = csv.replace(/^﻿/, '').split('\r\n\r\n')[1].trim().split('\r\n'); return { header: body[0].split(','), rows: body.slice(1) } }

  async function organizer(uid: string) {
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true, organizationName: uid })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({
      uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null,
      isVerified: true, verifiedAt: FS.Timestamp.fromMillis(PROFILE_MS + 1000), verifiedBy: SUPER, verifiedVersion: PROFILE_MS, rejectionNote: null, createdAt: FS.Timestamp.fromMillis(PROFILE_MS), updatedAt: FS.Timestamp.fromMillis(PROFILE_MS + 1000),
    })
  }
  /** a paid registration as the settlement leaves it — intent + registration — then the REAL ledger credit */
  async function paidRegistration(uid: string, amount: number, ageMs: number) {
    const id = `p21g-reg-${++k}`, order = `order_p21g_${k}`, pay = `pay_p21g_${k}`
    await db.doc(`paymentIntents/${order}`).set({ orderId: order, provider: 'razorpay', eventSlug: 'p21g-ev', passId: 'p1', organizerUid: uid, amount, currency: 'INR', status: 'paid', registrationId: id, paymentId: pay, createdAt: FS.Timestamp.fromMillis(Date.now() - ageMs), updatedAt: FS.Timestamp.fromMillis(Date.now() - ageMs) })
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: 'p21g-ev', status: 'confirmed', paymentStatus: 'paid', amount, paymentOrderId: order, paymentProvider: 'razorpay', paymentId: pay })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: 'p21g-ev', entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: amount, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: amount,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: pay, gatewayOrderId: order,
    } as never, { organizerUid: uid, grossAmountPaise: amount, feesTotalPaise: 0, netSettlementPaise: amount } as never)
    return { id, order, pay, ptx: `ptx_${id}` }
  }
  const settle = async (id: string, body: Json, as = SUPER) => {
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    return json(await PATCH(req(body, 'PATCH', `Bearer as:${as}`), { params: Promise.resolve({ id }) }))
  }
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    process.env.ADMIN_UIDS = `${SUPER},${SUPER2}`
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    RECON = await import('@/app/api/admin/finance/reconciliation/route') as never
    EXPORTS = await import('@/app/api/admin/finance/exports/route') as never
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = savedAdminUids })
  beforeEach(() => { h.who = ''; h.admin = SUPER; process.env.ADMIN_UIDS = `${SUPER},${SUPER2}` })

  it('Z1 · nothing recorded: comparisons MATCH on zero records, figures EXACT zero, unavailable ones say why; queue empty; exports COMPLETE with 0 rows', async () => {
    const r = await view('view=summary')
    expect(r.status).toBe(200); expect(r.cache).toBe('no-store')
    const s = r.body.result as { categories: Cat[]; exceptionCount: number; dailyRun: Json }
    expect(s.exceptionCount).toBe(0)
    // refunds_gateway_pending is INCOMPLETE by its own (P2.1D) definition: legacy pending refunds carry no marker
    for (const c of s.categories) expect(c.key === 'refunds_gateway_pending' ? ['incomplete'] : ['match', 'exact', 'unavailable'], `${c.key}: ${c.state} ${c.reason}`).toContain(c.state)
    expect(cat(s, 'refunds_gateway_pending').reason).toMatch(/cannot be told apart/)
    expect(cat(s, 'payment_ledger')).toMatchObject({ state: 'match', count: 0 })
    expect(cat(s, 'clawback_outstanding_open')).toMatchObject({ state: 'exact', amountPaise: 0 })
    expect(cat(s, 'wallet_history').state).toBe('unavailable'); expect(cat(s, 'refund_gateway_unrecorded').state).toBe('unavailable')
    expect(cat(s, 'reconciliation_freshness')).toMatchObject({ state: 'unavailable' }); expect(s.dailyRun).toEqual({ state: 'none' })
    expect((await view('view=exceptions')).body).toMatchObject({ rows: [], total: 0, nextCursor: null })
    for (const d of ['payments', 'settlement_ledger', 'releases', 'payouts', 'refunds', 'holds_liabilities', 'reconciliation_exceptions']) {
      const e = await exp(`dataset=${d}`)
      expect(e.status, d).toBe(200); expect(e.type).toBe('text/csv; charset=utf-8'); expect(e.cache).toBe('no-store'); expect(e.rows, d).toBe('0')
      // the exceptions export carries its categories' coverage: one is incomplete by definition (above) → INCOMPLETE, named
      const want = d === 'reconciliation_exceptions' ? 'INCOMPLETE' : 'COMPLETE'
      expect(e.xs, d).toBe(want); expect(e.text).toContain(`Status,${want}`); expect(table(e.text).header.at(-1)).toBe('data_issues')
      if (want === 'INCOMPLETE') expect(e.text).toMatch(/Note \d+,Refunds pending at the gateway: incomplete/)
    }
  }, T)

  it('R1 · a REAL flow (credit → release job → payout request → approve → paid) reconciles with no exception', async () => {
    await organizer(REAL)
    const a = await paidRegistration(REAL, 30_000, 3 * DAY), b = await paidRegistration(REAL, 20_000, 3 * DAY)
    ids.realPtx = a.ptx; ids.realOrder = a.order
    for (const p of [a.ptx, b.ptx]) await db.doc(`platformTransactions/${p}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    const rel = await release({ limit: 500 })
    expect(rel).toMatchObject({ processed: 2 })
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = REAL
    const pr = await json(await POST(req({ amountPaise: 15_000 }))); h.who = ''
    expect(pr.status).toBe(201)
    ids.realPayout = pr.body.id as string
    expect((await settle(ids.realPayout, { action: 'approve', reason: 'checked for test' })).status).toBe(200)
    expect((await settle(ids.realPayout, { action: 'paid', reason: 'bank transfer sent', utrNumber: `P21GUTR${process.pid}A1`, confirmTransferCompleted: true }, SUPER2)).status).toBe(200)
    const s = await summary()
    const mine = (await allEx()).filter(x => x.organizerUid === REAL)
    expect(mine, JSON.stringify(mine)).toEqual([])
    for (const key of ['payment_registration', 'payment_ledger', 'payment_duplicates', 'release_records', 'release_amounts', 'release_credit_split', 'release_duplicates', 'wallet_balances', 'wallet_reservations', 'wallet_presence',
      'payout_reservations', 'payout_debits', 'payout_evidence', 'payout_duplicates', 'clawback_arithmetic', 'refund_totals']) expect(cat(s, key).state, `${key}: ${cat(s, key).reason}`).toBe('match')
    expect(cat(s, 'payment_ledger').count).toBe(2); expect(cat(s, 'release_records').count).toBe(4)        // 2 release records + 2 released rows
  }, T)

  it('M1 · seeded inconsistencies are each found with the right state — and the real organizer stays clean', async () => {
    const now = Date.now(), t = (ms: number) => FS.Timestamp.fromMillis(ms)
    const put = (p: string, d: Json) => db.doc(p).set(d)
    // payments
    await put('paymentIntents/order_m_amt', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 5_000, currency: 'INR', status: 'paid', registrationId: 'm-reg-amt', paymentId: 'pay_m_amt', createdAt: t(now - 3 * DAY) })
    await put('registrations/m-reg-amt', { organizerUid: MIS, amount: 4_000, paymentOrderId: 'order_m_amt', paymentId: 'pay_m_amt', paymentStatus: 'paid' })
    await put('platformTransactions/ptx_m-reg-amt', { organizerUid: MIS, grossAmountPaise: 5_000, netSettlementPaise: 5_000, gatewayOrderId: 'order_m_amt', gatewayPaymentId: 'pay_m_amt', currency: 'INR', status: 'completed', releaseStatus: 'held', paidAt: t(now - DAY), sourceId: 'm-reg-amt' })
    await put('paymentIntents/order_m_noledger', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 7_000, status: 'paid', registrationId: 'm-reg-nl', paymentId: 'pay_m_nl', createdAt: t(now - 3 * DAY) })
    await put('registrations/m-reg-nl', { organizerUid: MIS, amount: 7_000, paymentOrderId: 'order_m_noledger', paymentId: 'pay_m_nl', paymentStatus: 'paid' })
    await put('paymentIntents/order_m_recent', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 6_000, status: 'paid', registrationId: 'm-reg-rc', paymentId: 'pay_m_rc', createdAt: t(now - 3_600_000) })
    await put('registrations/m-reg-rc', { organizerUid: MIS, amount: 6_000, paymentOrderId: 'order_m_recent', paymentId: 'pay_m_rc', paymentStatus: 'paid' })
    for (const n of ['1', '2']) {
      await put(`paymentIntents/order_m_dup${n}`, { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 0, status: 'paid', registrationId: `m-reg-dup${n}`, paymentId: 'pay_m_SAME', createdAt: t(now - 3 * DAY) })
      await put(`registrations/m-reg-dup${n}`, { organizerUid: MIS, amount: 0, paymentOrderId: `order_m_dup${n}`, paymentId: 'pay_m_SAME', paymentStatus: 'paid' })
    }
    await put('paymentIntents/order_m_bad', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: '500', status: 'paid', registrationId: 'm-reg-bad', createdAt: t(now - 3 * DAY) })
    await put('paymentIntents/order_m_open', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 900, status: 'created', createdAt: t(now - 3 * DAY) })
    // refunds on a paid intent: confirmed without record, failed-but-counted, unknown outcome; over-refunded intent
    await put('paymentIntents/order_m_ref', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 10_000, status: 'paid', registrationId: 'm-reg-ref', paymentId: 'pay_m_ref', createdAt: t(now - 3 * DAY),
      gatewayRefundsPaise: { rfnd_m_norec: 1_000, rfnd_m_failed: 500 }, refundOperations: { rop_unknown01: { status: 'initiating', gatewayAttemptedAtMs: now - 2 * 3_600_000, refundId: null, amountPaise: 2_000 } } })
    await put('registrations/m-reg-ref', { organizerUid: MIS, amount: 10_000, paymentOrderId: 'order_m_ref', paymentId: 'pay_m_ref', paymentStatus: 'paid' })
    await put('platformTransactions/ptx_m-reg-ref', { organizerUid: MIS, grossAmountPaise: 10_000, netSettlementPaise: 10_000, gatewayOrderId: 'order_m_ref', gatewayPaymentId: 'pay_m_ref', currency: 'INR', status: 'completed', releaseStatus: 'held', paidAt: t(now - DAY), sourceId: 'm-reg-ref' })
    await put('registrationRefunds/rfnd_m_failed', { status: 'failed', amountPaise: 500, gatewayOrderId: 'order_m_ref', organizerUid: MIS, createdAt: t(now - 2 * DAY) })
    await put('registrationRefunds/rfnd_m_pending', { status: 'linked', amountPaise: 700, gatewayOrderId: 'order_m_ref', organizerUid: MIS, metadata: { gatewayStatus: 'pending' }, createdAt: t(now - 2 * DAY) })
    await put('paymentIntents/order_m_over', { organizerUid: MIS, eventSlug: 'p21g-mis', amount: 1_000, status: 'paid', registrationId: 'm-reg-over', paymentId: 'pay_m_over', createdAt: t(now - 3 * DAY), gatewayRefundsPaise: { rfnd_m_over: 800 }, manualRefundsPaise: { mr1: 500 } })
    await put('registrations/m-reg-over', { organizerUid: MIS, amount: 1_000, paymentOrderId: 'order_m_over', paymentId: 'pay_m_over', paymentStatus: 'paid' })
    await put('platformTransactions/ptx_m-reg-over', { organizerUid: MIS, grossAmountPaise: 1_000, netSettlementPaise: 1_000, gatewayOrderId: 'order_m_over', currency: 'INR', status: 'completed', releaseStatus: 'held', paidAt: t(now - DAY), sourceId: 'm-reg-over' })
    await put('registrationRefunds/rfnd_m_over', { status: 'processed', amountPaise: 800, gatewayOrderId: 'order_m_over', organizerUid: MIS, createdAt: t(now - 2 * DAY) })
    // settlements: release without ledger row, inconsistent amount, duplicate release, released row without record, missing reversal row
    await put('settlementReleases/m_rel_orphan', { transactionId: 'ptx_m_gone', organizerUid: MIS, amountPaise: 1_000, releasedAt: t(now - DAY) })
    await put('platformTransactions/ptx_m_rel', { organizerUid: NOWALLET, netSettlementPaise: 4_000, status: 'completed', releaseStatus: 'released', releasedAt: t(now - DAY), paidAt: t(now - 20 * DAY), sourceId: 'm-x' })
    await put('settlementReleases/m_rel_a', { transactionId: 'ptx_m_rel', organizerUid: NOWALLET, amountPaise: 4_500, recoveredClawbackPaise: 0, creditedAvailablePaise: 4_500, releasedAt: t(now - DAY) })
    await put('settlementReleases/m_rel_b', { transactionId: 'ptx_m_rel', organizerUid: NOWALLET, amountPaise: 4_000, recoveredClawbackPaise: 0, creditedAvailablePaise: 4_000, releasedAt: t(now - DAY) })
    await put('platformTransactions/ptx_m_norec', { organizerUid: MIS, netSettlementPaise: 3_000, status: 'completed', releaseStatus: 'released', releasedAt: t(now - DAY), paidAt: t(now - 20 * DAY), sourceId: 'm-y',
      manualRefund: { refundIds: ['mrX'], reversedNetPaise: 1_000 } })
    // wallets / liabilities
    await put(`organizerRevenueWallets/${MIS}`, { organizerUid: MIS, pendingPaise: 'oops', availablePaise: 0, inTransitPaise: 0, settledPaise: 0 })
    await put('walletClawbacks/clawback_m', { organizerUid: MIS, reversalAmountPaise: 10_000, recoveredAmountPaise: 4_000, outstandingAmountPaise: 5_000, status: 'partially_recovered', createdAt: t(now - DAY) })
    await put('registrationCancellationLiabilities/m-liab', { organizerUid: MIS, status: 'open', payment: { chargedPaise: 10_000 }, refundedPaise: 4_000, outstandingRefundPaise: 5_000, createdAt: t(now - DAY) })
    await put('paymentDisputes/m_disp', { organizerUid: MIS, status: 'open', holdActive: true, protection: 'hold', ptxId: 'ptx_m-reg-amt', amountPaise: 5_000, exposurePaise: 5_000, createdAt: t(now - DAY) })

    const s = await summary()
    const xs = await allEx()
    const has = (kind: string, id: string, state: string) => expect(xs.some(x => x.kind === kind && x.record.id === id && x.state === state), `${kind} ${id} ${state}`).toBe(true)
    // A
    has('amount_mismatch', 'order_m_amt', 'mismatch')
    expect(xs.find(x => x.kind === 'amount_mismatch' && x.record.id === 'order_m_amt')).toMatchObject({ expectedPaise: 5_000, observedPaise: 4_000, differencePaise: -1_000, severity: 'high' })
    has('ledger_row_missing', 'order_m_noledger', 'mismatch'); has('ledger_row_pending', 'order_m_recent', 'pending')
    has('duplicate_payment_reference', 'order_m_dup1', 'potential_duplicate'); has('duplicate_payment_reference', 'order_m_dup2', 'potential_duplicate')
    has('malformed_amount', 'order_m_bad', 'incomplete')
    expect(cat(s, 'payment_registration').state).toBe('mismatch'); expect(cat(s, 'payment_ledger').state).toBe('mismatch')
    expect(cat(s, 'payment_duplicates').state).toBe('potential_duplicate'); expect(cat(s, 'payment_pending').state).toBe('pending')
    // D
    has('confirmed_refund_without_record', 'order_m_ref', 'mismatch'); has('failed_refund_counted', 'rfnd_m_failed', 'mismatch')
    has('refund_outcome_unknown', 'order_m_ref', 'pending'); has('refund_exceeds_charge', 'order_m_over', 'mismatch'); has('refund_awaiting_confirmation', 'rfnd_m_pending', 'pending')
    expect(xs.some(x => x.record.id === 'rfnd_m_pending' && x.state === 'mismatch')).toBe(false)          // a pending gateway refund is never a mismatch
    expect(cat(s, 'refund_operations').state).toBe('pending'); expect(cat(s, 'refund_records_counted').state).toBe('pending')
    // B
    has('release_without_ledger_row', 'm_rel_orphan', 'mismatch'); has('release_amount_mismatch', 'm_rel_a', 'mismatch')
    has('duplicate_release_record', 'm_rel_a', 'potential_duplicate'); has('released_without_release_record', 'ptx_m_norec', 'mismatch'); has('reversal_row_missing', 'ptx_m_norec', 'mismatch')
    expect(cat(s, 'release_records').state).toBe('mismatch'); expect(cat(s, 'release_duplicates').state).toBe('potential_duplicate')
    // E / F
    has('malformed_balance', MIS, 'incomplete'); has('wallet_missing', NOWALLET, 'mismatch'); has('clawback_arithmetic_mismatch', 'clawback_m', 'mismatch')
    has('liability_outstanding_mismatch', 'm-liab', 'mismatch'); has('dispute_hold_missing', 'm_disp', 'mismatch')
    expect(cat(s, 'wallet_presence').state).toBe('mismatch')
    // the real organizer still has none
    expect(xs.filter(x => x.organizerUid === REAL)).toEqual([])
    ids.misCount = String(xs.filter(x => x.organizerUid === MIS).length)
  }, T)

  it('X1 · the exception queue: server-side filters, amount range, paging without duplicates; invalid parameters named', async () => {
    const all = await allEx()
    expect(new Set(all.map(x => x.ref)).size).toBe(all.length)
    const paged: string[] = []; let cursor: string | null = null
    do { const r = await view(`view=exceptions&range=30d&limit=3${cursor ? `&cursor=${cursor}` : ''}`); paged.push(...(r.body.rows as Ex[]).map(x => x.ref)); cursor = r.body.nextCursor as string | null } while (cursor)
    expect(paged).toEqual(all.map(x => x.ref))                                                                  // deterministic order, no duplicate, nothing skipped
    const f = async (qs: string) => allEx(qs)
    expect((await f(`&organizer=${MIS}`)).every(x => x.organizerUid === MIS)).toBe(true)
    expect((await f('&group=settlements')).every(x => x.group === 'settlements')).toBe(true)
    expect((await f('&severity=high')).every(x => x.severity === 'high')).toBe(true)
    expect((await f('&state=pending')).every(x => x.state === 'pending')).toBe(true)
    expect((await f('&event=p21g-mis')).every(x => x.eventSlug === 'p21g-mis')).toBe(true)
    expect((await f('&category=payment_ledger')).map(x => x.kind).sort()).toEqual(['ledger_row_missing', 'ledger_row_pending'])
    const ten = await f('&min=10&max=10')                                                                   // |difference| when known, else the amount: exactly ₹10
    expect(ten.map(x => x.record.id)).toContain('order_m_amt')
    expect(ten.every(x => (x.differencePaise !== null ? Math.abs(x.differencePaise) : x.expectedPaise ?? x.observedPaise) === 1_000)).toBe(true)
    for (const qs of ['view=x', 'view=exceptions&severity=critical', 'view=exceptions&min=5&max=1', 'view=exceptions&limit=0', 'view=exceptions&cursor=-2', 'view=summary&range=weekly', 'view=exceptions&organizer=a/b'])
      expect((await view(qs)).status, qs).toBe(400)
  }, T)

  it('E1 · exports: filters, India-time boundaries, deterministic order across pages, escaping, formula injection, masking, truncation, incomplete coverage', async () => {
    // payments created exactly around an India-time midnight (2026-10-10 00:00 IST = 2026-10-09 18:30 UTC)
    const mid = Date.UTC(2026, 9, 9, 18, 30)
    const P = (id: string, at: number, extra: Json = {}) => db.doc(`paymentIntents/${id}`).set({ organizerUid: 'p21g-org-exp', eventSlug: 'p21g-exp', amount: 1_000, currency: 'INR', status: 'created', createdAt: FS.Timestamp.fromMillis(at), ...extra })
    await P('order_x_before', mid - 1); await P('order_x_at', mid); await P('order_x_late', mid + DAY - 1); await P('order_x_next', mid + DAY)
    await P('order_x_formula', mid + 1_000, { eventSlug: '=HYPERLINK("http://x","y")', amount: -250 })
    const e = await exp('dataset=payments&range=custom&from=2026-10-10&to=2026-10-10&organizer=p21g-org-exp')
    expect(e.status).toBe(200); expect(e.xs).toBe('COMPLETE')
    const t = table(e.text)
    expect(t.rows.map(r => r.split(',')[0])).toEqual(['order_x_late', 'order_x_formula', 'order_x_at'])          // 00:00:00 in, 23:59:59.999 in, the next midnight out; newest first
    expect(e.text).toContain('Filter: Period (India time),2026-10-10 to 2026-10-10 (inclusive)')
    const fx = t.rows.find(r => r.startsWith('order_x_formula'))!
    expect(fx).toContain(`"'=HYPERLINK(""http://x"",""y"")"`)                                                   // neutralised AND quoted
    expect(fx).toContain(',-250,-2.50,')                                                                         // a negative amount stays numeric
    expect(t.header).toEqual(expect.arrayContaining(['order_id', 'created_at_ist', 'amount_paise', 'amount_inr']))
    expect(t.rows.find(r => r.startsWith('order_x_at'))).toContain('2026-10-10 00:00:00 IST')
    // truncation at the (test) cap of 5, read 2 per page, newest first, no duplicates
    for (let i = 0; i < 4; i++) await P(`order_x_more${i}`, mid + 10_000 + i)
    const tr = await exp('dataset=payments&range=custom&from=2026-10-10&to=2026-10-10&organizer=p21g-org-exp')
    expect(tr.xs).toBe('TRUNCATED'); expect(tr.rows).toBe('5'); expect(tr.text).toContain('Status,TRUNCATED'); expect(tr.text).toMatch(/only the newest 5 are included/)
    const trIds = table(tr.text).rows.map(r => r.split(',')[0])
    expect(new Set(trIds).size).toBe(5); expect(trIds[0]).toBe('order_x_late')
    // a record without its time field is disclosed: INCOMPLETE, never silently dropped
    await db.doc('paymentIntents/order_x_notime').set({ organizerUid: 'p21g-org-exp2', amount: 100, status: 'created' })
    await P('order_x_timed', mid, { organizerUid: 'p21g-org-exp2' })
    const inc = await exp('dataset=payments&range=all&organizer=p21g-org-exp2')
    expect(inc.xs).toBe('INCOMPLETE'); expect(inc.text).toMatch(/1 record\(s\) have no createdAt timestamp/)
    // payouts: bank reference masked; no bank / personal field anywhere
    const po = await exp(`dataset=payouts&range=all&organizer=${REAL}`)
    expect(po.xs).toBe('COMPLETE'); expect(table(po.text).rows).toHaveLength(1)
    expect(po.text).not.toContain(`P21GUTR${process.pid}A1`); expect(po.text).toMatch(/,P2•+[0-9A-Z]{2}A1,/)
    for (const secret of ['123456789012', 'HDFC0001234', 'ABCDE1234F', 'x@x.test']) for (const d of ['payouts', 'settlement_ledger', 'payments']) expect((await exp(`dataset=${d}&range=all&organizer=${REAL}`)).text, `${d} ${secret}`).not.toContain(secret)
    // ledger + releases for the real organizer agree with the records
    const led = await exp(`dataset=settlement_ledger&range=all&organizer=${REAL}`)
    expect(table(led.text).rows).toHaveLength(2); expect(led.text).toContain(',30000,300.00,')
    const rl = await exp(`dataset=releases&range=all&organizer=${REAL}`)
    expect(table(rl.text).rows).toHaveLength(2)
    // holds & liabilities classify exposure vs debt; exceptions export = the queue
    const hl = await exp(`dataset=holds_liabilities&range=all&organizer=${MIS}`)
    expect(hl.text).toContain('potential exposure — not debt'); expect(hl.text).toContain('actual debt'); expect(hl.text).toContain('liability — refund owed to the attendee')
    const xe = await exp(`dataset=reconciliation_exceptions&range=30d&organizer=${MIS}`)
    expect(table(xe.text).rows).toHaveLength(Number(ids.misCount)); expect(xe.text).toContain('not tracked (no resolution record exists)')
    for (const qs of ['dataset=bank', 'dataset=payments&range=weekly', 'dataset=payments&organizer=a;b', 'dataset=payments&range=custom&from=2026-13-01&to=2026-13-02']) {
      const b = await exp(qs); expect(b.status, qs).toBe(400); expect(b.type).toContain('application/json')
    }
  }, T)

  it('F1 · a failed source is FAILED (its categories only; exports 500, no partial file) — never empty or clean', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION: The query requires an index (simulated)') } })
    ;(db as unknown as { collection: (c: string) => unknown }).collection = (c: string) => (c === 'settlementReleases' ? failing : orig(c))
    try {
      const s = await summary()
      for (const key of ['release_records', 'release_amounts', 'release_credit_split', 'release_duplicates', 'reversal_consistency']) expect(cat(s, key).state, key).toBe('failed')
      expect(cat(s, 'payment_registration').state).not.toBe('failed')                                         // other areas unaffected
      const e = await exp('dataset=releases&range=all')
      expect(e.status).toBe(500); expect(e.type).toContain('application/json'); expect(e.text).not.toContain('Dataset,')
    } finally { (db as unknown as { collection: unknown }).collection = orig }
  }, T)

  it('S1 · Super Admin only; GET only; no-store everywhere', async () => {
    h.admin = null
    try {
      expect((await view('view=summary')).status).toBe(403)
      const e = await exp('dataset=payments'); expect(e.status).toBe(403); expect(e.text).not.toContain('order_')
    } finally { h.admin = SUPER }
    for (const m of [RECON, EXPORTS]) for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE']) expect(m[verb], verb).toBeUndefined()
    expect((await view('view=exceptions')).cache).toBe('no-store'); expect((await view('view=x')).cache).toBe('no-store')
  }, T)

  const exportAudits = async () => (await db.collection('adminAuditLogs').where('action', '==', 'finance.export').get()).docs

  it('A1 · every export is AUDITED before the file is delivered: who, dataset, filters, rows, completion, time — never the content', async () => {
    const before = new Set((await exportAudits()).map(d => d.id))
    const e = await exp(`dataset=payouts&range=all&organizer=${REAL}`)
    expect(e.status).toBe(200); expect(e.xs).toBe('COMPLETE')
    const r = await (EXPORTS.GET as (r: NextRequest) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/finance/exports?dataset=releases&range=all&organizer=${REAL}`, { headers: { authorization: 'Bearer t' } }))
    expect(r.headers.get('x-export-audit')).toBe('recorded')
    const rows = (await exportAudits()).filter(d => !before.has(d.id))
    expect(rows).toHaveLength(2)
    const payoutRow = rows.map(d => d.data()).find(d => d.metadata.dataset === 'payouts')!
    expect(payoutRow).toMatchObject({ adminUid: SUPER, actorRole: 'super_admin', action: 'finance.export', entityType: 'finance', entityId: 'export:payouts',
      metadata: { dataset: 'payouts', filters: { period: 'all', fromDay: null, toDay: null, organizerUid: REAL }, rowCount: 1, completionStatus: 'COMPLETE', format: 'csv', fileName: expect.stringMatching(/^registerdesk-payouts-/) } })
    expect(typeof payoutRow.createdAt?.toMillis).toBe('function')                                                  // server timestamp
    // never the content: no CSV text, no amount, no bank reference, no personal / bank data
    const raw = JSON.stringify(payoutRow)
    for (const s of ['Dataset,', 'amount_paise', `P21GUTR${process.pid}A1`, '123456789012', 'HDFC0001234', 'ABCDE1234F', 'x@x.test']) expect(raw, s).not.toContain(s)
  }, T)

  it('A2 · if the audit write FAILS the export is REFUSED (503, no file) — never delivered unaudited, never claimed audited', async () => {
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('14 UNAVAILABLE: audit store unreachable (simulated)') } })
    ;(db as unknown as { collection: (c: string) => unknown }).collection = (c: string) => (c === 'adminAuditLogs' ? failing : orig(c))
    try {
      const r = await (EXPORTS.GET as (r: NextRequest) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/finance/exports?dataset=payouts&range=all&organizer=${REAL}`, { headers: { authorization: 'Bearer t' } }))
      expect(r.status).toBe(503); expect(r.headers.get('x-export-audit')).toBe('failed'); expect(r.headers.get('cache-control')).toBe('no-store')
      expect(r.headers.get('content-type')).toContain('application/json'); expect(r.headers.get('content-disposition')).toBeNull()
      const b = await r.json() as Json
      expect(b).toMatchObject({ code: 'EXPORT_AUDIT_FAILED' }); expect(JSON.stringify(b)).not.toContain('payout_id')
    } finally { (db as unknown as { collection: unknown }).collection = orig }
    // the audit store works again → the same export is delivered and audited
    expect((await exp(`dataset=payouts&range=all&organizer=${REAL}`)).status).toBe(200)
  }, T)

  it('A3 · a failed BUILD is audited too (completion FAILED, no row count) — the 500 says whether it was recorded', async () => {
    const before = new Set((await exportAudits()).map(d => d.id))
    const orig = db.collection.bind(db)
    const failing = new Proxy({}, { get: () => () => { throw new Error('9 FAILED_PRECONDITION (simulated)') } })
    ;(db as unknown as { collection: (c: string) => unknown }).collection = (c: string) => (c === 'settlementReleases' ? failing : orig(c))
    let r: Response
    try { r = await (EXPORTS.GET as (r: NextRequest) => Promise<Response>)(new NextRequest('http://localhost/api/admin/finance/exports?dataset=releases&range=7d', { headers: { authorization: 'Bearer t' } })) }
    finally { (db as unknown as { collection: unknown }).collection = orig }
    expect(r.status).toBe(500); expect(r.headers.get('x-export-audit')).toBe('recorded')
    const rows = (await exportAudits()).filter(d => !before.has(d.id)).map(d => d.data())
    expect(rows).toEqual([expect.objectContaining({ entityId: 'export:releases', metadata: expect.objectContaining({ completionStatus: 'FAILED', rowCount: null, fileName: null, filters: expect.objectContaining({ period: '7d' }) }) })])
  }, T)

  it('W1 · no FINANCIAL write: every financial collection is identical before and after every view, filter, page and export; the only writes are one finance.export audit row per export', async () => {
    const cols = ['paymentIntents', 'registrations', 'platformTransactions', 'settlementReleases', 'settlementReleaseAttempts', 'settlementRequests', 'payoutTransferReferences', 'organizerRevenueWallets',
      'walletClawbacks', 'registrationRefunds', 'organizerRefundRequests', 'registrationCancellationLiabilities', 'paymentDisputes', 'failedRefunds', 'reconciliationReports', 'reconciliationRuns', 'notifications', 'notificationOutbox', 'adminAuditFailures']
    const snap = async () => JSON.stringify(await Promise.all(cols.map(async c => (await db.collection(c).get()).docs.map(d => [d.id, d.updateTime.toMillis()]))))
    const audits = async () => (await db.collection('adminAuditLogs').get()).docs.map(d => ({ id: d.id, action: d.get('action') as string }))
    const before = await snap(), auditBefore = await audits()
    await summary(); await summary('all'); await allEx(); await allEx('&severity=high')
    const datasets = ['payments', 'settlement_ledger', 'releases', 'payouts', 'refunds', 'holds_liabilities', 'reconciliation_exceptions']
    for (const d of datasets) await exp(`dataset=${d}&range=all`)
    expect(await snap()).toBe(before)
    const added = (await audits()).filter(a => !auditBefore.some(b => b.id === a.id))
    expect(added.map(a => a.action)).toEqual(datasets.map(() => 'finance.export'))                                  // views write nothing; each export exactly one row
  }, T)
})
