// PL-A6 — organizer financial UI accuracy, proved on REAL Firestore through the real routes the organizer screens read:
//   GET /api/organizer/finance (balance strip + settlement modal + payout readiness), POST /api/organizer/settlements
//   (the authority on what may be withdrawn), GET /api/organizer/finance/transactions (the ledger table), and the
//   ledger aggregates of the Finance Control Center (getLedgerTotals). Every figure the screens show is compared with
//   what the SERVER accepts / computes — exact integer paise.
// Harness modelled on financialF09PayoutClawback (real credit, release, payout request, admin approve / paid, signed
// dispute webhook). Stubbed: Razorpay SDK (no money moves), auth identity, Sentry, notifications. PRIVATE namespace.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const DAY = 86_400_000
const SUPER = `pla6-super-${P}`
const WHSEC = 'whsec_pla6_emu'

const h = vi.hoisted(() => ({ who: '' as string, admin: '' as string }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pla6', RAZORPAY_KEY_SECRET: 'pla6',
  razorpay: { payments: {
    refund: async () => { throw new Error('no refund may be created in this suite') },
    fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
  } },
}))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin === SUPER ? SUPER : null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? SUPER : null),
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

const req = (body?: unknown, method = 'POST', url = 'http://localhost/api/test') => new NextRequest(url, {
  method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
type Json = Record<string, unknown>

describeEmu('PL-A6 · organizer financial UI accuracy', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let accumulate: typeof import('@/lib/refunds/registrationRefunds').accumulatePaymentRefund
  let ledger: typeof import('@/lib/finance/financeAnalytics').getLedgerTotals
  const saved = process.env.ADMIN_UIDS
  let n = 0

  const PROFILE_MS = Date.parse('2026-09-01T10:00:00.000Z')
  async function organizer(tag: string, profile: 'verified' | 'pending' | 'rejected' | 'missing' = 'verified') {
    const uid = `pla6-org-${tag}-${P}-${++n}`
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    if (profile !== 'missing') {
      await db.doc(`organizerPayoutProfiles/${uid}`).set({
        uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
        upiId: null, panNumber: 'ABCDE1234F', gstNumber: null,
        isVerified: profile === 'verified', verifiedAt: profile === 'verified' ? Timestamp.fromMillis(PROFILE_MS + 1000) : null, verifiedBy: profile === 'verified' ? SUPER : null,
        verifiedVersion: profile === 'verified' ? PROFILE_MS : null, rejectionNote: profile === 'rejected' ? 'IFSC does not match the bank' : null,
        createdAt: Timestamp.fromMillis(PROFILE_MS), updatedAt: Timestamp.fromMillis(PROFILE_MS + 1000),
      })
    }
    return uid
  }
  /** A credited registration payment (real credit path); `customer_pays` = the attendee paid the fees ON TOP. */
  async function paid(uid: string, o: { gross?: number; platform?: number; gw?: number; model?: 'organizer_pays' | 'customer_pays'; release?: boolean } = {}) {
    const gross = o.gross ?? 100_000, platform = o.platform ?? 7_000, gw = o.gw ?? 3_000, model = o.model ?? 'organizer_pays'
    const net = model === 'customer_pays' ? gross : gross - platform - gw
    const id = `pla6-${P}-${++n}`, event = `pla6-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: event, status: 'confirmed', paymentStatus: 'paid', amount: model === 'customer_pays' ? gross + platform + gw : gross,
      passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}`, razorpayOrderId: `o_${id}`, attendee: { name: 'A', email: 'a@x.test' } })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: model === 'customer_pays' ? gross + platform + gw : gross, registrationId: id, eventSlug: event, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: event, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: gross, platformFeeBasePaise: platform, platformFeeGstPaise: 0, platformFeeTotalPaise: platform,
      gatewayFeeEstimatePaise: gw, netSettlementPaise: net, feeModel: model, planTier: 'starter', feeConfigId: 'x', currency: 'INR',
      gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: gross, feesTotalPaise: model === 'customer_pays' ? 0 : platform + gw, netSettlementPaise: net } as never)
    if (o.release !== false) {
      await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
    }
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}`, event, net, gross }
  }

  const overview = async (uid: string) => {
    const { GET } = await import('@/app/api/organizer/finance/route')
    h.who = uid; const r = await json(await GET(req(undefined, 'GET'))); h.who = ''
    expect(r.status).toBe(200)
    return r.body as { wallet: Json; balance: Json & { withdrawablePaise: number; heldBackPaise: number | null }; payoutProfile: Json }
  }
  const request = async (uid: string, amountPaise: number) => {
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = uid; const r = await json(await POST(req({ amountPaise }))); h.who = ''
    return r
  }
  /** The UI's "Available for withdrawal" is EXACTLY what the server accepts: +1 paisa is refused, naming the same figure. */
  async function expectWithdrawableAgrees(uid: string) {
    const b = (await overview(uid)).balance
    const over = await request(uid, b.withdrawablePaise + 1)
    expect(over.status, JSON.stringify(over.body)).toBe(422)
    expect(over.body.availablePaise).toBe(b.withdrawablePaise)
    return b
  }
  const settle = async (id: string, body: Json) => {
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    h.admin = SUPER
    const r = await json(await PATCH(req(body.action === 'paid' ? { ...body, confirmTransferCompleted: true } : body, 'PATCH'), { params: Promise.resolve({ id }) }))
    h.admin = ''
    return r
  }
  async function disputeHook(eventType: string, d: { id: string; paymentId: string; orderId: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const status = eventType.endsWith('.lost') ? 'lost' : 'open'
    const body = JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], payload: {
      dispute: { entity: { id: d.id, entity: 'dispute', payment_id: d.paymentId, amount: d.amount, currency: 'INR', amount_deducted: status === 'lost' ? d.amount : 0, reason_code: 'chargeback_test', respond_by: 1_900_000_000, status, phase: 'chargeback', created_at: 1_800_000_000 } },
      payment: { entity: { id: d.paymentId, order_id: d.orderId, amount: d.amount, currency: 'INR', status: 'captured' } },
    }, created_at: 1_800_000_000 })
    const sig = createHmac('sha256', WHSEC).update(body).digest('hex')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
  }
  const transactions = async (uid: string) => {
    const { GET } = await import('@/app/api/organizer/finance/transactions/route')
    h.who = uid; const r = await json(await GET(req(undefined, 'GET', 'http://localhost/api/organizer/finance/transactions?filter=all&limit=50&eventId=__all__'))); h.who = ''
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return (r.body.transactions as Json[])
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    accumulate = (await import('@/lib/refunds/registrationRefunds')).accumulatePaymentRefund
    ledger = (await import('@/lib/finance/financeAnalytics')).getLedgerTotals
  }, T)
  afterAll(() => { if (saved === undefined) delete process.env.ADMIN_UIDS; else process.env.ADMIN_UIDS = saved })
  beforeEach(() => { h.who = ''; h.admin = '' })

  it('Z1 · zero revenue / empty history (and an older wallet with missing fields): every figure is 0, nothing withdrawable', async () => {
    const uid = await organizer('zero')
    const o = await overview(uid)
    expect(o.balance).toEqual({ pendingPaise: 0, availablePaise: 0, inTransitPaise: 0, heldBackPaise: 0, withdrawablePaise: 0, paidOutPaise: 0,
      heldBackParts: { clawbacksPaise: 0, liabilitiesPaise: 0, disputesPaise: 0, refundsInFlightPaise: 0 }, exposureVerifiable: true })
    expect(await transactions(uid)).toEqual([])
    const old = await organizer('legacy')
    await db.doc(`organizerRevenueWallets/${old}`).set({ organizerUid: old, availablePaise: 12_345 })   // an older schema: no pending / inTransit / settled
    const ob = (await overview(old)).balance
    expect(ob).toMatchObject({ pendingPaise: 0, availablePaise: 12_345, inTransitPaise: 0, paidOutPaise: 0, withdrawablePaise: 12_345 })
  }, T)

  it('B1 · pending → released → in transit → held back → paid out: each figure is the server\'s, and "Available for withdrawal" is exactly what a request may take', async () => {
    const uid = await organizer('flow')
    const a = await paid(uid, { release: false })
    let b = (await overview(uid)).balance
    expect(b).toMatchObject({ pendingPaise: 90_000, availablePaise: 0, withdrawablePaise: 0 })
    expect((await request(uid, 100)).status).toBe(422)                                   // pending money is not withdrawable
    await db.doc(`platformTransactions/${a.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
    b = await expectWithdrawableAgrees(uid)
    expect(b).toMatchObject({ pendingPaise: 0, availablePaise: 90_000, withdrawablePaise: 90_000 })
    // a payout request: in transit, no longer withdrawable
    const r = await request(uid, 30_000)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    expect((await settle(String(r.body.id), { action: 'approve', reason: 'checked for test' })).status).toBe(200)
    b = await expectWithdrawableAgrees(uid)
    expect(b).toMatchObject({ availablePaise: 90_000, inTransitPaise: 30_000, heldBackPaise: 0, withdrawablePaise: 60_000 })
    // an open dispute on the released settlement: held back, not withdrawable
    const second = await paid(uid)
    expect(await disputeHook('payment.dispute.created', { id: `disp_pla6_${P}_${++n}`, paymentId: second.paymentId, orderId: second.orderId, amount: 100_000 })).toBe(200)
    b = await expectWithdrawableAgrees(uid)
    expect(b).toMatchObject({ availablePaise: 180_000, inTransitPaise: 30_000, heldBackPaise: 90_000, withdrawablePaise: 60_000 })
    expect(b.heldBackParts).toMatchObject({ disputesPaise: 90_000 })
    // paid out: the transfer is recorded
    expect((await settle(String(r.body.id), { action: 'paid', reason: 'bank transfer sent', utrNumber: `PLA6UTR${P}${++n}` })).status).toBe(200)
    b = await expectWithdrawableAgrees(uid)
    expect(b).toMatchObject({ availablePaise: 150_000, inTransitPaise: 0, paidOutPaise: 30_000, heldBackPaise: 90_000, withdrawablePaise: 60_000 })
  }, T)

  it('B2 · insufficient available balance: an in-flight refund reserves its share; the screen and the server agree on the smaller figure', async () => {
    const uid = await organizer('insuff')
    const a = await paid(uid)
    await db.doc(`paymentIntents/${a.orderId}`).update({ refundOpsInFlight: true, refundOperations: { op1: { operationId: 'op1', kind: 'partial', amountPaise: 40_000, status: 'initiated', refundId: null, by: SUPER, createdAtMs: Date.now(), leaseUntilMs: 0 } } })
    const b = await expectWithdrawableAgrees(uid)
    expect(b).toMatchObject({ availablePaise: 90_000, heldBackPaise: 36_000, withdrawablePaise: 54_000 })
    expect((b.heldBackParts as Json).refundsInFlightPaise).toBe(36_000)
    expect((await request(uid, 54_000)).status).toBe(201)                                // exactly the shown figure is accepted
  }, T)

  it('P1 · payout profile: missing, pending, rejected and verified are reported exactly; only verified is accepted by the server', async () => {
    for (const state of ['missing', 'pending', 'rejected', 'verified'] as const) {
      const uid = await organizer(`prof${state}`, state)
      await paid(uid)
      const o = await overview(uid)
      expect(o.payoutProfile).toEqual({
        state: state === 'pending' ? 'pending_verification' : state, ready: state === 'verified',
        rejectionNote: state === 'rejected' ? 'IFSC does not match the bank' : null,
      })
      const r = await request(uid, 10_000)
      expect(r.status, `${state}: ${JSON.stringify(r.body)}`).toBe(state === 'verified' ? 201 : 422)
    }
  }, T)

  it('L1 · ledger rows: an organizer-pays fee is deducted; an attendee-pays fee is NOT (net = ticket value) — the server attribution the table renders', async () => {
    const uid = await organizer('fees')
    await paid(uid, { model: 'organizer_pays' })
    await paid(uid, { model: 'customer_pays' })
    const rows = await transactions(uid)
    const org = rows.find(r => r.feeModel === 'organizer_pays')!, att = rows.find(r => r.feeModel === 'customer_pays')!
    expect(org).toMatchObject({ grossAmountPaise: 100_000, totalFeesPaise: 10_000, organizerNetPaise: 90_000, feeBearer: 'organizer', organizerBorneFeePaise: 10_000, attendeeBorneFeePaise: 0 })
    expect(att).toMatchObject({ grossAmountPaise: 100_000, totalFeesPaise: 10_000, organizerNetPaise: 100_000, feeBearer: 'attendee', organizerBorneFeePaise: 0, attendeeBorneFeePaise: 10_000 })
    expect((await overview(uid)).balance).toMatchObject({ availablePaise: 190_000, withdrawablePaise: 190_000 })
  }, T)

  it('K1 · lifetime revenue: the ledger aggregate (Control Center) reflects a partial refund and a full dispute loss; the wallet\'s lifetime counter does NOT (why it is no longer shown)', async () => {
    const uid = await organizer('life')
    const a = await paid(uid), b = await paid(uid)
    const scope = { organizerUid: uid, eventSlug: null, from: null, to: null }
    expect((await ledger(scope)).organizerPayable).toEqual({ ok: true, paise: 180_000 })
    const counterBefore = (await overview(uid)).wallet.lifetimeNetPaise
    // a partial refund (₹400 of ₹1,000) of a released settlement: ₹360 of the net reversed
    expect(await accumulate(a.orderId, `rfnd_pla6_${P}_${++n}`, 40_000)).toMatchObject({ kind: 'partial', partialReversal: { reversalNetPaise: 36_000 } })
    // a full dispute loss of the other: its whole ₹900 net reversed
    const disp = `disp_pla6_${P}_${++n}`
    expect(await disputeHook('payment.dispute.created', { id: disp, paymentId: b.paymentId, orderId: b.orderId, amount: 100_000 })).toBe(200)
    expect(await disputeHook('payment.dispute.lost', { id: disp, paymentId: b.paymentId, orderId: b.orderId, amount: 100_000 })).toBe(200)
    expect((await ledger(scope)).organizerPayable).toEqual({ ok: true, paise: 180_000 - 36_000 - 90_000 })   // ₹540 left
    expect((await overview(uid)).wallet.lifetimeNetPaise).toBe(counterBefore)                                 // increment-only: unchanged
    const bal = await expectWithdrawableAgrees(uid)
    expect(bal).toMatchObject({ availablePaise: 54_000, withdrawablePaise: 54_000 })
  }, T)
})
