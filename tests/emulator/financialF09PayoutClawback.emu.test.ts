// F-09 — organizer payout clawback and negative-balance recovery, on REAL Firestore through the REAL code: the gateway
// refund accumulator, the in-place reversal, the release job, the Razorpay webhook (dispute events), the F-07
// cancellation + liability review, and the organizer / admin settlement routes. Synthetic emulator data only; the
// Razorpay stub can never create a refund and no transfer is ever made.
//
//   S1 partial refund after release — proportional, cumulative, paise-exact; debit available first, clawback the rest
//   S2 payment.dispute.* — created ⇒ hold / reservation; lost ⇒ reversal + 'dispute' clawback; won ⇒ that hold only
//   S3 F-07 already_released liabilities reserve the remaining organizer net against payouts until resolved
//   S4 payout request + mark-paid read clawbacks, liabilities and disputes inside their transactions
//   S5 totals across every record; health amounts beside counts
//   S6 no future revenue ⇒ the debt stays open, flagged, never auto-resolved

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const PAYMENT_ACTIONS = new Set(['paid', 'record_transfer', 'transfer_exception_approve'])
const withTransferConfirmed = (b: Record<string, unknown>) =>
  PAYMENT_ACTIONS.has(String(b.action)) && !('confirmTransferCompleted' in b) ? { ...b, confirmTransferCompleted: true } : b

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const DAY = 86_400_000
const SUPER = `f09-super-${P}`, SUPER2 = `f09-super2-${P}`
const WHSEC = 'whsec_f09_emu'

const h = vi.hoisted(() => ({ who: '' as string, admin: '' as string, captured: [] as Array<{ scope?: unknown }> }))
vi.mock('@/lib/monitoring/sentry', async orig => ({
  ...(await orig<typeof import('@/lib/monitoring/sentry')>()),
  captureFinancialError: (_e: unknown, ctx?: { scope?: unknown }) => { h.captured.push(ctx ?? {}) },
  captureWebhookError: (_e: unknown, ctx?: { scope?: unknown }) => { h.captured.push(ctx ?? {}) },
  captureError: () => undefined,
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f09', RAZORPAY_KEY_SECRET: 'f09',
  razorpay: { payments: {
    refund: async () => { throw new Error('no refund may be created in this suite') },
    fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
  } },
}))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => ([SUPER, SUPER2].includes(h.admin) ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => ([SUPER, SUPER2].includes(h.admin) ? h.admin : null),
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))

const req = (body?: unknown, method = 'POST', url = 'http://localhost/api/test') => new NextRequest(url, {
  method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

describeEmu('F-09 · payout clawback and negative-balance recovery', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reverse: typeof import('@/lib/firebase/firestore/platformTransactions').reversePlatformTransactionAndDebit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let accumulate: typeof import('@/lib/refunds/registrationRefunds').accumulatePaymentRefund
  let reconcileWallet: typeof import('@/lib/reconciliation/wallets').reconcileOneWallet
  const savedAdminUids = process.env.ADMIN_UIDS
  let n = 0

  // ── fixtures ──────────────────────────────────────────────────────────────────────────────
  const PROFILE_MS = Date.parse('2026-09-01T10:00:00.000Z')
  async function organizer(tag: string) {
    const uid = `f09-org-${tag}-${P}-${++n}`
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({
      uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234',
      upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: Timestamp.fromMillis(PROFILE_MS + 1000), verifiedBy: SUPER,
      verifiedVersion: PROFILE_MS, rejectionNote: null, createdAt: Timestamp.fromMillis(PROFILE_MS), updatedAt: Timestamp.fromMillis(PROFILE_MS + 1000),
    })
    return uid
  }
  /** A credited registration payment (real credit path) with its payment intent; released through the real job unless `held`. */
  async function paid(uid: string, net: number, o: { gross?: number; release?: boolean; event?: string } = {}) {
    const gross = o.gross ?? net
    const id = `f09-${P}-${++n}`
    const event = o.event ?? `f09-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: event, status: 'confirmed', paymentStatus: 'paid', amount: gross,
      passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}`, razorpayOrderId: `o_${id}`, attendee: { name: 'A', email: 'a@x.test' } })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: gross, registrationId: id, eventSlug: event, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed',
      organizerUid: uid, entityId: event, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: gross, platformFeeBasePaise: gross - net, platformFeeGstPaise: 0, platformFeeTotalPaise: gross - net,
      gatewayFeeEstimatePaise: 0, netSettlementPaise: net, feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR',
      gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: gross, feesTotalPaise: gross - net, netSettlementPaise: net } as never)
    if (o.release !== false) {
      await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
      expect((await db.doc(`platformTransactions/ptx_${id}`).get()).get('releaseStatus')).toBe('released')
    }
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}`, event }
  }
  const request = async (uid: string, amountPaise: number) => {
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = uid
    const r = await json(await POST(req({ amountPaise })))
    h.who = ''
    return r
  }
  const settle = async (id: string, body: Record<string, unknown>, as = SUPER) => {
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    h.admin = as
    return json(await PATCH(req(withTransferConfirmed(body), 'PATCH'), ctx(id)))
  }
  const utr = () => `F09UTR${P}${++n}`
  const open = async (uid: string, amountPaise: number, approve = true) => {
    const r = await request(uid, amountPaise)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const id = r.body.id as string
    if (approve) expect((await settle(id, { action: 'approve', reason: 'checked for test' })).status).toBe(200)
    return id
  }
  const markPaid = (id: string) => settle(id, { action: 'paid', reason: 'bank transfer sent', utrNumber: utr() }, SUPER2)
  const payOut = async (uid: string, amountPaise: number) => {
    const id = await open(uid, amountPaise)
    const r = await markPaid(id)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return id
  }
  const wallet = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!
    return { pending: w.pendingPaise as number, available: w.availablePaise as number, inTransit: (w.inTransitPaise ?? 0) as number, settled: (w.settledPaise ?? 0) as number }
  }
  const claws = async (uid: string) => (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs
    .map(d => ({ id: d.id, status: d.get('status'), reversal: d.get('reversalAmountPaise'), recovered: d.get('recoveredAmountPaise'), outstanding: d.get('outstandingAmountPaise'), reason: d.get('reason') }))
    .sort((a, b) => a.id.localeCompare(b.id))
  const ptx = async (id: string) => (await db.doc(`platformTransactions/${id}`).get()).data() ?? null
  const check = async (uid: string) =>
    (await reconcileWallet(uid, (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!)).map(m => [m.field, m.expected, m.actual])
  const refundId = () => `rfnd_f09_${P}_${++n}`

  // ── dispute webhook ──
  async function disputeHook(eventType: string, d: { id: string; paymentId: string; amount: number; status?: string; orderId?: string | null; entityPaymentId?: string }, opts: { badSig?: boolean; noDispute?: boolean } = {}) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const status = d.status ?? (eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.closed') ? 'closed' : 'open')
    const payload: Record<string, unknown> = {
      ...(opts.noDispute ? {} : { dispute: { entity: { id: d.id, entity: 'dispute', payment_id: d.paymentId, amount: d.amount, currency: 'INR', amount_deducted: status === 'lost' ? d.amount : 0, reason_code: 'chargeback_test', respond_by: 1_900_000_000, status, phase: 'chargeback', created_at: 1_800_000_000 } } }),
      ...(d.orderId === null ? {} : { payment: { entity: { id: d.entityPaymentId ?? d.paymentId, order_id: d.orderId, amount: d.amount, currency: 'INR', status: 'captured' } } }),
    }
    const body = JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], payload, created_at: 1_800_000_000 })
    const sig = createHmac('sha256', opts.badSig ? 'wrong' : WHSEC).update(body).digest('hex')
    return json(await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body })))
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() ?? null
  const disputeId = () => `disp_f09_${P}_${++n}`
  const D = (a: { paymentId: string; orderId: string }, id: string, amount: number) => ({ id, paymentId: a.paymentId, orderId: a.orderId, amount })

  // ── F-07 ──
  async function cancel(a: { id: string; event: string }, uid: string) {
    await db.doc(`events/${a.event}`).set({ uid, slug: a.event, status: 'published', lifecycleStatus: 'published', totalCapacity: 100, pricing: { eventType: 'paid', passes: [{ id: 'p1', name: 'X', quantity: 100 }] } }, { merge: true })
    const R = await import('@/lib/firebase/firestore/registrations')
    await R.cancelRegistration(a.id, uid)
    return (await db.doc(`registrationCancellationLiabilities/${a.id}`).get()).data() ?? null
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    process.env.ADMIN_UIDS = `${SUPER},${SUPER2}`
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit, reversePlatformTransactionAndDebit: reverse } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    accumulate = (await import('@/lib/refunds/registrationRefunds')).accumulatePaymentRefund
    reconcileWallet = (await import('@/lib/reconciliation/wallets')).reconcileOneWallet
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = savedAdminUids })
  beforeEach(() => { h.who = ''; h.admin = ''; h.captured.length = 0 })

  // ═══ S1 · partial refunds after release ═════════════════════════════════════════════════════
  describe('S1 · partial gateway refund of a released settlement', () => {
    it('S1.1 sufficient funds: the proportional share (round(net × refund ÷ gross)) is debited from available; a negative reversal row; no clawback; wallet reconciles', async () => {
      const uid = await organizer('s11')
      const a = await paid(uid, 9_000, { gross: 10_000 })
      const rf = refundId()
      const acc = await accumulate(a.orderId, rf, 3_333)
      expect(acc).toMatchObject({ kind: 'partial', settlementAlreadyReleased: true, partialReversal: { reversalNetPaise: 3_000, debitedPaise: 3_000, clawbackId: null, reversalRowId: `ptx_${a.id}_partial_${rf}` } })
      expect(await wallet(uid)).toMatchObject({ available: 6_000, pending: 0 })
      expect(await ptx(`ptx_${a.id}_partial_${rf}`)).toMatchObject({ status: 'refunded', parentTransactionId: a.ptxId, netSettlementPaise: -3_000, grossAmountPaise: 0, refundGrossPaise: 3_333, refundMethod: 'gateway_partial', refundId: rf })
      expect(await ptx(a.ptxId)).toMatchObject({ status: 'completed', releaseStatus: 'released', gatewayPartialRefund: { reversedNetPaise: 3_000, refundedGrossPaise: 3_333, refundIds: [rf] } })
      expect(await claws(uid)).toEqual([])
      // the review stays (an operator still sees the partial refund), now with its accounting
      expect((await db.doc(`registrationRefunds/${rf}`).get()).data()).toMatchObject({ reviewOpen: true, reviewDetails: { partial_refund: { partialReversal: { reversalNetPaise: 3_000 } } } })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.2 insufficient funds (already paid out): the uncovered share becomes clawback_ptx_{reg}_partial_{refundId}; recovered from a later release; wallet reconciles', async () => {
      const uid = await organizer('s12')
      const a = await paid(uid, 60_000)
      await payOut(uid, 60_000)
      const rf = refundId()
      const acc = await accumulate(a.orderId, rf, 20_000)
      expect(acc).toMatchObject({ kind: 'partial', partialReversal: { reversalNetPaise: 20_000, debitedPaise: 0, clawbackId: `clawback_ptx_${a.id}_partial_${rf}`, outstandingPaise: 20_000 } })
      expect(await wallet(uid)).toMatchObject({ available: 0, settled: 60_000 })
      expect(await claws(uid)).toEqual([{ id: `clawback_ptx_${a.id}_partial_${rf}`, status: 'open', reversal: 20_000, recovered: 0, outstanding: 20_000, reason: 'refund' }])
      expect((await db.collection('adminAuditLogs').where('entityId', '==', `clawback_ptx_${a.id}_partial_${rf}`).get()).size).toBeGreaterThanOrEqual(1)
      expect(await check(uid)).toEqual([])
      await paid(uid, 30_000)                                                     // future revenue
      expect(await claws(uid)).toMatchObject([{ status: 'recovered', recovered: 20_000, outstanding: 0 }])
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.3 partly covered: available is debited first, only the rest is a clawback (partially_recovered)', async () => {
      const uid = await organizer('s13')
      const a = await paid(uid, 50_000)
      await paid(uid, 10_000)
      await payOut(uid, 55_000)                                                   // available 5,000
      const rf = refundId()
      expect(await accumulate(a.orderId, rf, 25_000)).toMatchObject({ partialReversal: { reversalNetPaise: 25_000, debitedPaise: 5_000, outstandingPaise: 20_000 } })
      expect(await wallet(uid)).toMatchObject({ available: 0 })
      expect(await claws(uid)).toMatchObject([{ status: 'partially_recovered', reversal: 25_000, recovered: 5_000, outstanding: 20_000 }])
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.4 repeated delivery of the same refund: duplicate — no second debit, row or clawback', async () => {
      const uid = await organizer('s14')
      const a = await paid(uid, 10_000)
      const rf = refundId()
      await accumulate(a.orderId, rf, 4_000)
      expect(await accumulate(a.orderId, rf, 4_000)).toMatchObject({ kind: 'duplicate' })
      expect(await wallet(uid)).toMatchObject({ available: 6_000 })
      expect((await db.collection('platformTransactions').where('parentTransactionId', '==', a.ptxId).get()).size).toBe(1)
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.5 concurrent deliveries: the same refund twice + two different refunds at once ⇒ each applied exactly once, cumulative share exact', async () => {
      const uid = await organizer('s15')
      const a = await paid(uid, 9_000, { gross: 10_000 })
      const r1 = refundId(), r2 = refundId()
      const out = await Promise.all([accumulate(a.orderId, r1, 2_000), accumulate(a.orderId, r1, 2_000), accumulate(a.orderId, r2, 3_000)])
      expect(out.filter(o => o.kind === 'duplicate')).toHaveLength(1)
      // cumulative: round(9000×2000/10000)=1800 and round(9000×5000/10000)=4500 ⇒ the shares sum to 4,500 in either order
      expect((await ptx(a.ptxId))?.gatewayPartialRefund).toMatchObject({ reversedNetPaise: 4_500, refundedGrossPaise: 5_000 })
      expect(await wallet(uid)).toMatchObject({ available: 4_500 })
      expect((await db.collection('platformTransactions').where('parentTransactionId', '==', a.ptxId).get()).size).toBe(2)
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.6 partials summing to the full charge: the completing refund reverses EXACTLY the remainder in place (rounding: 3,000 + 3,000 + remainder 3,000 = 9,000)', async () => {
      const uid = await organizer('s16')
      const a = await paid(uid, 9_000, { gross: 10_000 })
      expect(await accumulate(a.orderId, refundId(), 3_333)).toMatchObject({ partialReversal: { reversalNetPaise: 3_000 } })   // round(9000×3333/10000) = round(2999.7)
      expect(await accumulate(a.orderId, refundId(), 3_333)).toMatchObject({ partialReversal: { reversalNetPaise: 3_000 } })   // its own share, capped at the 6,000 left
      const last = refundId()
      expect(await accumulate(a.orderId, last, 3_334)).toMatchObject({ kind: 'full', fullBy: last })                             // the webhook's full path follows
      expect(await reverse(a.ptxId)).toMatchObject({ reversed: true, debited: 3_000, insolvent: false })                        // the exact remainder 9000 − 6000
      expect(await wallet(uid)).toMatchObject({ available: 0 })
      expect((await ptx(a.ptxId))?.status).toBe('refunded')
      expect(await claws(uid)).toEqual([])
      expect(await check(uid)).toEqual([])                                        // the in-place reversal counts only the remainder
      expect(await reverse(a.ptxId)).toMatchObject({ reversed: false, debited: 0 })   // never twice
    }, T)

    it('S1.7 partial then full after payout: the full refund claws back only what the partial did not (no double debit)', async () => {
      const uid = await organizer('s17')
      const a = await paid(uid, 9_000, { gross: 10_000 })
      await payOut(uid, 9_000)
      const rf = refundId()
      expect(await accumulate(a.orderId, rf, 2_500)).toMatchObject({ partialReversal: { reversalNetPaise: 2_250, outstandingPaise: 2_250 } })
      expect(await reverse(a.ptxId)).toMatchObject({ reversed: true, debited: 0, insolvent: true })
      const c = await claws(uid)
      expect(c).toEqual([
        { id: `clawback_ptx_${a.id}`, status: 'open', reversal: 6_750, recovered: 0, outstanding: 6_750, reason: 'refund' },
        { id: `clawback_ptx_${a.id}_partial_${rf}`, status: 'open', reversal: 2_250, recovered: 0, outstanding: 2_250, reason: 'refund' },
      ].sort((x, y) => x.id.localeCompare(y.id)))
      expect(c.reduce((t, x) => t + (x.reversal as number), 0)).toBe(9_000)    // never more than the attributable net
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.8 rounding with an odd net: 1,001 over three equal partials = 334 + 334 + remainder 333', async () => {
      const uid = await organizer('s18')
      const a = await paid(uid, 1_001, { gross: 3_000 })
      expect(await accumulate(a.orderId, refundId(), 1_000)).toMatchObject({ partialReversal: { reversalNetPaise: 334 } })   // round(333.67)
      expect(await accumulate(a.orderId, refundId(), 1_000)).toMatchObject({ partialReversal: { reversalNetPaise: 334 } })   // its own share again
      expect(await accumulate(a.orderId, refundId(), 1_000)).toMatchObject({ kind: 'full' })
      expect(await reverse(a.ptxId)).toMatchObject({ debited: 333 })   // 1001 − 668: never a residue
      expect(await wallet(uid)).toMatchObject({ available: 0 })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.9 an UNRELEASED settlement keeps the existing protection: held for review, nothing debited', async () => {
      const uid = await organizer('s19')
      const a = await paid(uid, 10_000, { release: false })
      expect(await accumulate(a.orderId, refundId(), 4_000)).toMatchObject({ kind: 'partial', settlementHeld: true, partialReversal: null })
      expect(await ptx(a.ptxId)).toMatchObject({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } })
      expect(await wallet(uid)).toMatchObject({ pending: 10_000, available: 0 })
      expect(await claws(uid)).toEqual([])
    }, T)

    it('S1.10 a payout request the debit leaves unbacked goes to payout review (reservation protection preserved)', async () => {
      const uid = await organizer('s110')
      const a = await paid(uid, 10_000)
      const r = await open(uid, 8_000)
      expect(await accumulate(a.orderId, refundId(), 5_000)).toMatchObject({ partialReversal: { debitedPaise: 5_000, reviewedPayoutIds: [r] } })
      expect((await db.doc(`settlementRequests/${r}`).get()).data()).toMatchObject({ status: 'approved', reserved: false, payoutReview: { status: 'open' } })
      expect(await wallet(uid)).toMatchObject({ available: 5_000, inTransit: 0 })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S1.12 the registration no longer exists: nothing is accounted (the F-01 missing-registration escalation decides)', async () => {
      const uid = await organizer('s112')
      const a = await paid(uid, 10_000)
      await db.doc(`registrations/${a.id}`).delete()
      expect(await accumulate(a.orderId, refundId(), 4_000)).toMatchObject({ kind: 'partial', partialReversal: null, partialReversalSkipped: 'registration_missing' })
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
      expect(await claws(uid)).toEqual([])
    }, T)

    it('S1.11 a payment with a MANUAL refund recorded: the gateway partial is held for review, never accounted', async () => {
      const uid = await organizer('s111')
      const a = await paid(uid, 10_000)
      await db.doc(`paymentIntents/${a.orderId}`).update({ manualRefundsPaise: { mr1: 1_000 } })
      expect(await accumulate(a.orderId, refundId(), 2_000)).toMatchObject({ kind: 'manual_conflict' })
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
    }, T)
  })

  // ═══ S2 · disputes ═══════════════════════════════════════════════════════════════════════════
  describe('S2 · payment.dispute.*', () => {
    it('S2.1 created on a RELEASED settlement: recorded, reserved against payouts (not a loss) — the full amount cannot be withdrawn', async () => {
      const uid = await organizer('s21')
      const a = await paid(uid, 40_000)
      await paid(uid, 10_000)
      const id = disputeId()
      expect((await disputeHook('payment.dispute.created', D(a, id, 40_000))).status).toBe(200)
      expect(await dispute(id)).toMatchObject({ status: 'open', holdActive: true, protection: 'reservation', exposurePaise: 40_000, registrationId: a.id, organizerUid: uid })
      expect(await wallet(uid)).toMatchObject({ available: 50_000 })             // nothing debited
      expect(await claws(uid)).toEqual([])
      expect(await request(uid, 10_001)).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })
      expect((await request(uid, 10_000)).status).toBe(201)
    }, T)

    it('S2.2 created on an UNRELEASED settlement: held (disputeHolds) — the release job refuses it; won removes ONLY that hold and the row releases', async () => {
      const uid = await organizer('s22')
      const a = await paid(uid, 20_000, { release: false })
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 20_000))
      expect(await dispute(id)).toMatchObject({ status: 'open', holdActive: true, protection: 'hold' })
      expect((await ptx(a.ptxId))?.disputeHolds?.[id]).toMatchObject({ amountPaise: 20_000, exposurePaise: 20_000 })
      expect((await ptx(a.ptxId))?.releaseStatus).toBe('pending')               // releaseStatus untouched
      await db.doc(`platformTransactions/${a.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
      expect((await ptx(a.ptxId))?.releaseStatus).toBe('pending')
      expect((await disputeHook('payment.dispute.won', D(a, id, 20_000))).status).toBe(200)
      expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: false })
      expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})
      await release({ limit: 500 })
      expect((await ptx(a.ptxId))?.releaseStatus).toBe('released')
      expect(await wallet(uid)).toMatchObject({ available: 20_000 })
    }, T)

    it('S2.3 won never removes another hold (approvalHold / integrityHold / releaseHold / cancellationHold) or changes releaseStatus', async () => {
      const uid = await organizer('s23')
      const a = await paid(uid, 20_000, { release: false })
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 20_000))
      const other = { releaseStatus: 'held', integrityHold: { reason: 'x' }, releaseHold: { reason: 'refund_review', refundIds: ['r'] }, cancellationHold: { liabilityId: 'l' }, approvalHold: { registrationId: a.id } }
      await db.doc(`platformTransactions/${a.ptxId}`).update(other)
      await disputeHook('payment.dispute.won', D(a, id, 20_000))
      const row = await ptx(a.ptxId)
      expect(row).toMatchObject(other)
      expect(row?.disputeHolds ?? {}).toEqual({})
    }, T)

    it('S2.4 lost after payout: reversed in place (\'disputed\') through the existing reversal; the shortfall is a \'dispute\' clawback; a duplicate lost changes nothing', async () => {
      const uid = await organizer('s24')
      const a = await paid(uid, 40_000)
      await payOut(uid, 40_000)
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 40_000))
      expect((await disputeHook('payment.dispute.lost', D(a, id, 40_000))).status).toBe(200)
      expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true, holdActive: false, loss: { reversed: true, debitedPaise: 0, insolvent: true } })
      expect((await ptx(a.ptxId))?.status).toBe('disputed')
      expect(await claws(uid)).toEqual([{ id: `clawback_${a.ptxId}`, status: 'open', reversal: 40_000, recovered: 0, outstanding: 40_000, reason: 'dispute' }])
      await disputeHook('payment.dispute.lost', D(a, id, 40_000))
      expect(await claws(uid)).toHaveLength(1)
      expect(await wallet(uid)).toMatchObject({ available: 0, settled: 40_000 })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S2.5 lost on an unreleased, held row: the pending net is debited and the hold removed', async () => {
      const uid = await organizer('s25')
      const a = await paid(uid, 15_000, { release: false })
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 15_000))
      await disputeHook('payment.dispute.lost', D(a, id, 15_000))
      expect(await wallet(uid)).toMatchObject({ pending: 0, available: 0 })
      expect(await ptx(a.ptxId)).toMatchObject({ status: 'disputed' })
      expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})
      expect(await claws(uid)).toEqual([])
      expect(await check(uid)).toEqual([])
    }, T)

    it('S2.6 duplicate created: one record, one hold, one event entry', async () => {
      const uid = await organizer('s26')
      const a = await paid(uid, 5_000, { release: false })
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 5_000))
      await disputeHook('payment.dispute.created', D(a, id, 5_000))
      const rec = await dispute(id)
      expect(rec).toMatchObject({ status: 'open', holdActive: true })
      expect(Object.keys(rec?.events ?? {})).toEqual(['payment_dispute_created'])
      expect(Object.keys((await ptx(a.ptxId))?.disputeHolds ?? {})).toEqual([id])
    }, T)

    it('S2.7 out of order: lost BEFORE created is applied (validated); the late created adds evidence only', async () => {
      const uid = await organizer('s27')
      const a = await paid(uid, 12_000)
      const id = disputeId()
      await disputeHook('payment.dispute.lost', D(a, id, 12_000))
      expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true, holdActive: false })
      expect(await wallet(uid)).toMatchObject({ available: 0 })
      await disputeHook('payment.dispute.created', D(a, id, 12_000))
      expect(await dispute(id)).toMatchObject({ status: 'lost', holdActive: false })
      expect(Object.keys((await dispute(id))?.events ?? {}).sort()).toEqual(['payment_dispute_created', 'payment_dispute_lost'])
      expect(await check(uid)).toEqual([])
    }, T)

    it('S2.8 out of order: won BEFORE created — settled record, the late created never holds', async () => {
      const uid = await organizer('s28')
      const a = await paid(uid, 12_000, { release: false })
      const id = disputeId()
      await disputeHook('payment.dispute.won', D(a, id, 12_000))
      await disputeHook('payment.dispute.created', D(a, id, 12_000))
      expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: false })
      expect((await ptx(a.ptxId))?.disputeHolds ?? {}).toEqual({})
    }, T)

    it('S2.9 contradictory outcomes go to review: won after lost (no re-credit), lost after won (no debit)', async () => {
      const uid = await organizer('s29')
      const a = await paid(uid, 10_000), b = await paid(uid, 10_000)
      const x = disputeId(), y = disputeId()
      await disputeHook('payment.dispute.lost', D(a, x, 10_000))
      await disputeHook('payment.dispute.won', D(a, x, 10_000))
      expect(await dispute(x)).toMatchObject({ status: 'lost', reviewOpen: true, reviewReasons: expect.arrayContaining(['won_after_lost']) })
      await disputeHook('payment.dispute.won', D(b, y, 10_000))
      await disputeHook('payment.dispute.lost', D(b, y, 10_000))
      expect(await dispute(y)).toMatchObject({ status: 'won', reviewOpen: true, reviewReasons: expect.arrayContaining(['lost_after_won']) })
      expect((await ptx(b.ptxId))?.status).toBe('completed')
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
    }, T)

    it('S2.10 multiple disputes on one payment: each protects its share; one won leaves the other in place', async () => {
      const uid = await organizer('s210')
      const a = await paid(uid, 9_000, { gross: 10_000 })
      const x = disputeId(), y = disputeId()
      await disputeHook('payment.dispute.created', D(a, x, 3_000))
      await disputeHook('payment.dispute.created', D(a, y, 2_000))
      expect(await dispute(x)).toMatchObject({ exposurePaise: 2_700, holdActive: true })
      expect(await dispute(y)).toMatchObject({ exposurePaise: 1_800, holdActive: true })
      expect(await request(uid, 4_501)).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })   // 9000 − 4500
      await disputeHook('payment.dispute.won', D(a, x, 3_000))
      expect(await dispute(y)).toMatchObject({ status: 'open', holdActive: true })
      expect(await request(uid, 7_201)).toMatchObject({ status: 422 })
      expect((await request(uid, 7_200)).status).toBe(201)
    }, T)

    it('S2.10b two disputes holding one UNRELEASED row: winning one removes only its own hold; the row stays unreleasable', async () => {
      const uid = await organizer('s210b')
      const a = await paid(uid, 10_000, { release: false })
      const x = disputeId(), y = disputeId()
      await disputeHook('payment.dispute.created', D(a, x, 4_000))
      await disputeHook('payment.dispute.created', D(a, y, 3_000))
      await disputeHook('payment.dispute.won', D(a, x, 4_000))
      expect(Object.keys((await ptx(a.ptxId))?.disputeHolds ?? {})).toEqual([y])
      await db.doc(`platformTransactions/${a.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
      expect((await ptx(a.ptxId))?.releaseStatus).toBe('pending')
    }, T)

    it('S2.11 a PARTIAL dispute lost is ambiguous: review, protection kept, nothing debited', async () => {
      const uid = await organizer('s211')
      const a = await paid(uid, 10_000)
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 4_000))
      await disputeHook('payment.dispute.lost', D(a, id, 4_000))
      expect(await dispute(id)).toMatchObject({ holdActive: true, reviewOpen: true, reviewReasons: expect.arrayContaining(['partial_or_mismatched_dispute_amount']) })
      expect((await ptx(a.ptxId))?.status).toBe('completed')
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
      expect(await request(uid, 6_001)).toMatchObject({ status: 422 })
    }, T)

    it('S2.12 closed (no outcome) goes to review and keeps the protection', async () => {
      const uid = await organizer('s212')
      const a = await paid(uid, 10_000)
      const id = disputeId()
      await disputeHook('payment.dispute.created', D(a, id, 10_000))
      await disputeHook('payment.dispute.closed', D(a, id, 10_000))
      // P2.3 · WS4-E (E-1): a closure of a still-OPEN dispute moves it to review (a later WON / LOST then goes to review too)
      expect(await dispute(id)).toMatchObject({ status: 'review', holdActive: true, reviewOpen: true, reviewReasons: expect.arrayContaining(['closed_without_outcome']) })
    }, T)

    it('S2.13 invalid identity: payment-entity mismatch, an unknown payment, a missing dispute entity ⇒ durable review records, nothing held or debited', async () => {
      const uid = await organizer('s213')
      const a = await paid(uid, 10_000)
      const x = disputeId(), y = disputeId()
      await disputeHook('payment.dispute.created', { ...D(a, x, 10_000), entityPaymentId: 'pay_someone_else' })
      expect(await dispute(x)).toMatchObject({ status: 'review', holdActive: false, reviewReasons: expect.arrayContaining(['payment_entity_mismatch']) })
      await disputeHook('payment.dispute.lost', { id: y, paymentId: 'pay_unknown_f09', orderId: null, amount: 10_000 })
      expect(await dispute(y)).toMatchObject({ status: 'review', holdActive: false, reviewReasons: expect.arrayContaining(['payment_unknown']) })
      const before = (await db.collection('paymentDisputes').where('unkeyed', '==', true).get()).size
      expect((await disputeHook('payment.dispute.created', D(a, 'ignored', 1), { noDispute: true })).status).toBe(200)
      expect((await db.collection('paymentDisputes').where('unkeyed', '==', true).get()).size).toBe(before + 1)
      expect(await wallet(uid)).toMatchObject({ available: 10_000 })
      expect((await ptx(a.ptxId))?.status).toBe('completed')
    }, T)

    it('S2.14 the signature is still verified: a bad signature is rejected and nothing is recorded', async () => {
      const uid = await organizer('s214')
      const a = await paid(uid, 1_000, { release: false })
      const id = disputeId()
      expect((await disputeHook('payment.dispute.created', D(a, id, 1_000), { badSig: true })).status).toBe(400)
      expect(await dispute(id)).toBeNull()
    }, T)

    it('S2.15 racing the release job: the row ends either held (not released) or released AND reserved — never released unprotected', async () => {
      for (let i = 0; i < 3; i++) {
        const uid = await organizer(`s215${i}`)
        const a = await paid(uid, 8_000, { release: false })
        await db.doc(`platformTransactions/${a.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
        const id = disputeId()
        await Promise.all([release({ limit: 500 }), disputeHook('payment.dispute.created', D(a, id, 8_000))])
        const row = await ptx(a.ptxId), rec = await dispute(id)
        if (row?.releaseStatus === 'released') expect(rec).toMatchObject({ protection: 'reservation', holdActive: true })
        else expect(rec).toMatchObject({ protection: 'hold', holdActive: true })
        expect(await request(uid, 1)).toMatchObject({ status: 422 })
      }
    }, T)

    it('S2.16 racing a payout request: a reservation the request did not see can never be paid out (mark-paid revalidates)', async () => {
      for (let i = 0; i < 3; i++) {
        const uid = await organizer(`s216${i}`)
        const a = await paid(uid, 8_000)
        const id = disputeId()
        const [r] = await Promise.all([request(uid, 8_000), disputeHook('payment.dispute.created', D(a, id, 8_000))])
        expect(await dispute(id)).toMatchObject({ holdActive: true })
        if (r.status === 201) {
          expect((await settle(r.body.id as string, { action: 'approve', reason: 'checked for test' })).status).toBe(200)
          expect(await markPaid(r.body.id as string)).toMatchObject({ status: 409, body: { code: 'EXPOSURE_HELD' } })
        } else expect(r).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })
        expect(await wallet(uid)).toMatchObject({ available: 8_000, settled: 0 })
      }
    }, T)
  })

  // ═══ S3 · F-07 already_released liabilities ═══════════════════════════════════════════════════
  describe('S3 · F-07 already_released liability reservation', () => {
    it('S3.1 a cancellation after release reserves the organizer net: the full payout is refused, the rest allowed', async () => {
      const uid = await organizer('s31')
      const a = await paid(uid, 50_000)
      await paid(uid, 30_000)
      expect(await cancel(a, uid)).toMatchObject({ status: 'open', settlementAtCancellation: 'already_released', amounts: { platformExposurePaise: 50_000 } })
      expect(await wallet(uid)).toMatchObject({ available: 80_000 })            // no debit — not a confirmed loss
      expect(await request(uid, 30_001)).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })
      expect((await request(uid, 30_000)).status).toBe(201)
    }, T)

    it('S3.2 insufficient funds: the liability is preserved and later revenue stays reserved until it is covered', async () => {
      const uid = await organizer('s32')
      const a = await paid(uid, 50_000)
      await payOut(uid, 50_000)
      await cancel(a, uid)
      expect(await claws(uid)).toEqual([])                                       // not a clawback — no double count
      await paid(uid, 30_000)
      expect(await request(uid, 1)).toMatchObject({ status: 422 })              // 30,000 available < 50,000 reserved
      await paid(uid, 30_000)                                                    // 60,000 available: 10,000 above the reservation
      expect(await request(uid, 10_001)).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })
      expect((await request(uid, 10_000)).status).toBe(201)
      expect((await db.doc(`registrationCancellationLiabilities/${a.id}`).get()).get('status')).toBe('open')
      expect(await check(uid)).toEqual([])
    }, T)

    it('S3.3 a Super Admin no-refund resolution releases the reservation; a later refund is recorded post-resolution and debits once', async () => {
      const uid = await organizer('s33')
      const a = await paid(uid, 20_000)
      await paid(uid, 5_000)
      await cancel(a, uid)
      expect(await request(uid, 5_001)).toMatchObject({ status: 422 })
      const { resolveCancellationLiabilityNoRefund, reconcileCancellationLiabilityRefunds } = await import('@/lib/settlements/cancellationLiabilityReview')
      expect(await resolveCancellationLiabilityNoRefund({ registrationId: a.id, adminUid: SUPER, reason: 'organizer kept the fee by policy', requestId: `req_${P}_${++n}` })).toMatchObject({ ok: true })
      expect((await request(uid, 25_000)).status).toBe(201)
      // a refund that becomes authoritative AFTER the resolution (M2): recorded, never reopened; the reversal debits once
      const rf = refundId()
      await accumulate(a.orderId, rf, 20_000)
      expect(await reverse(a.ptxId)).toMatchObject({ reversed: true, debited: 20_000 })
      await reconcileCancellationLiabilityRefunds(a.id, { uid: 'system:test', role: 'system' })
      const l = (await db.doc(`registrationCancellationLiabilities/${a.id}`).get()).data()
      expect(l).toMatchObject({ status: 'resolved_no_refund', postResolutionRefunds: { [rf]: { amountPaise: 20_000 } } })
      expect(await check(uid)).toEqual([])
    }, T)

    it('S3.4 a full refund of the cancelled registration ends the reservation (the reversal debited it — no double count)', async () => {
      const uid = await organizer('s34')
      const a = await paid(uid, 20_000)
      await paid(uid, 5_000)
      await cancel(a, uid)
      const rf = refundId()
      await accumulate(a.orderId, rf, 20_000)
      await reverse(a.ptxId)
      const { reconcileCancellationLiabilityRefunds } = await import('@/lib/settlements/cancellationLiabilityReview')
      await reconcileCancellationLiabilityRefunds(a.id, { uid: 'system:test', role: 'system' })
      expect((await db.doc(`registrationCancellationLiabilities/${a.id}`).get()).get('status')).toBe('resolved_refunded')
      expect(await wallet(uid)).toMatchObject({ available: 5_000 })
      expect((await request(uid, 5_000)).status).toBe(201)
    }, T)

    it('S3.5 a partial refund on the cancelled registration: the reservation shrinks by exactly the share already debited', async () => {
      const uid = await organizer('s35')
      const a = await paid(uid, 20_000)
      await paid(uid, 10_000)
      await cancel(a, uid)
      await accumulate(a.orderId, refundId(), 5_000)                             // debits 5,000 of the released net
      expect(await wallet(uid)).toMatchObject({ available: 25_000 })
      expect(await request(uid, 10_001)).toMatchObject({ status: 422 })          // 25,000 − 15,000 reserved
      expect((await request(uid, 10_000)).status).toBe(201)
    }, T)

    it('S3.6 concurrent cancellation and payout request: never a paid payout that ignores the liability', async () => {
      for (let i = 0; i < 3; i++) {
        const uid = await organizer(`s36${i}`)
        const a = await paid(uid, 10_000)
        const [, r] = await Promise.all([cancel(a, uid), request(uid, 10_000)])
        if (r.status === 201) {
          expect((await settle(r.body.id as string, { action: 'approve', reason: 'checked for test' })).status).toBe(200)
          expect(await markPaid(r.body.id as string)).toMatchObject({ status: 409, body: { code: 'EXPOSURE_HELD' } })
        } else expect(r.status).toBe(422)
        expect(await wallet(uid)).toMatchObject({ available: 10_000, settled: 0 })
      }
    }, T)
  })

  // ═══ S4 · payout defence in depth ════════════════════════════════════════════════════════════
  describe('S4 · payout guards', () => {
    const debt = async (uid: string, outstanding: number, status = 'open') => {
      const id = `clawback_f09_manual_${P}_${++n}`
      await db.doc(`walletClawbacks/${id}`).set({ clawbackId: id, organizerUid: uid, sourceType: 'registration', sourceId: 'x', transactionId: `x_${n}`,
        reversalAmountPaise: outstanding, recoveredAmountPaise: 0, outstandingAmountPaise: outstanding, status, reason: 'refund', createdAt: new Date(), updatedAt: new Date(), resolvedAt: null, resolvedBy: null })
      return id
    }
    it('S4.1 an outstanding clawback is held back from a payout request', async () => {
      const uid = await organizer('s41')
      await paid(uid, 10_000)
      await debt(uid, 4_000)
      expect(await request(uid, 6_001)).toMatchObject({ status: 422, body: { code: 'EXPOSURE_HELD' } })
      expect((await request(uid, 6_000)).status).toBe(201)
    }, T)

    it('S4.2 mark-paid revalidates: a debt recorded after approval refuses the payment; nothing is written (no UTR reserved)', async () => {
      const uid = await organizer('s42')
      await paid(uid, 10_000)
      const r = await open(uid, 10_000)
      await debt(uid, 1)
      const u = utr()
      expect(await settle(r, { action: 'paid', reason: 'bank transfer sent', utrNumber: u }, SUPER2)).toMatchObject({ status: 409, body: { code: 'EXPOSURE_HELD' } })
      expect((await db.doc(`settlementRequests/${r}`).get()).get('status')).toBe('approved')
      expect(await wallet(uid)).toMatchObject({ available: 10_000, inTransit: 10_000, settled: 0 })
      expect((await db.collection('payoutTransferReferences').where('settlementId', '==', r).get()).size).toBe(0)
    }, T)

    it('S4.3 allowed again after a waiver, or after recovery from future revenue', async () => {
      const uid = await organizer('s43')
      await paid(uid, 10_000)
      const c = await debt(uid, 10_000)
      expect(await request(uid, 1)).toMatchObject({ status: 422 })
      const { waiveClawback } = await import('@/lib/clawbacks/clawbackService')
      expect(await waiveClawback(c, SUPER, 'forgiven by owner decision')).toMatchObject({ ok: true })
      expect((await request(uid, 10_000)).status).toBe(201)
      // recovery: a real paid-out partial refund debt, recovered by a release
      const uid2 = await organizer('s43b')
      const a = await paid(uid2, 6_000)
      await payOut(uid2, 6_000)
      await accumulate(a.orderId, refundId(), 3_000)
      await paid(uid2, 5_000)                                                    // repays 3,000 first
      expect(await claws(uid2)).toMatchObject([{ status: 'recovered' }])
      expect((await request(uid2, 2_000)).status).toBe(201)
      expect(await check(uid2)).toEqual([])
    }, T)

    it('S4.4 no cross-organizer contamination: one organizer\'s debt / liability / dispute never affects another', async () => {
      const a = await organizer('s44a'), b = await organizer('s44b')
      const ra = await paid(a, 10_000)
      await paid(b, 10_000)
      await debt(a, 2_000)
      await disputeHook('payment.dispute.created', D(ra, disputeId(), 5_000))
      expect((await request(b, 10_000)).status).toBe(201)
      expect(await request(a, 3_001)).toMatchObject({ status: 422 })
    }, T)

    it('S4.5 one pending request at a time, destination binding and UTR uniqueness are unchanged', async () => {
      const uid = await organizer('s45')
      await paid(uid, 10_000)
      const r = await open(uid, 2_000, false)
      expect((await request(uid, 1_000)).status).toBe(409)                      // pending blocks
      expect((await settle(r, { action: 'approve', reason: 'checked for test' })).status).toBe(200)
      const u = utr()
      expect((await settle(r, { action: 'paid', reason: 'bank transfer sent', utrNumber: u }, SUPER2)).status).toBe(200)
      const r2 = await open(uid, 1_000)
      expect((await settle(r2, { action: 'paid', reason: 'bank transfer sent', utrNumber: u }, SUPER2)).status).toBe(409)   // UTR in use
    }, T)
  })

  // ═══ S5 / S6 · visibility, no future revenue ═══════════════════════════════════════════════════
  describe('S5 · visibility · S6 · no future revenue', () => {
    it('S5.1 totals across ALL pages, organizers and events; health reconciles amounts and counts', async () => {
      const { readDebtTotals } = await import('@/lib/settlements/debtTotals')
      const before = await readDebtTotals()
      const o1 = await organizer('s51a'), o2 = await organizer('s51b')
      const a = await paid(o1, 10_000, { event: `f09-ev-a-${P}` }), b = await paid(o1, 7_000, { event: `f09-ev-b-${P}` }), c = await paid(o2, 4_000)
      await payOut(o1, 17_000); await payOut(o2, 4_000)
      await reverse(a.ptxId)                                                    // o1 owes 10,000
      await accumulate(b.orderId, refundId(), 3_000)                            // o1 owes 3,000 more
      await reverse(c.ptxId)                                                    // o2 owes 4,000
      const after = await readDebtTotals()
      expect(after.clawbackOutstandingPaise - before.clawbackOutstandingPaise).toBe(17_000)
      expect(after.clawbackOutstandingCount - before.clawbackOutstandingCount).toBe(3)
      expect(await readDebtTotals(o1)).toMatchObject({ clawbackOutstandingPaise: 13_000, clawbackOutstandingCount: 2 })
      // the admin list: ONE row per page, the totals cover every page
      const { GET } = await import('@/app/api/admin/clawbacks/route')
      h.admin = SUPER
      const page = await json(await GET(req(undefined, 'GET', `http://localhost/api/admin/clawbacks?organizer=${o1}&limit=1`)))
      expect((page.body.clawbacks as unknown[]).length).toBe(1)
      expect(page.body.totals).toMatchObject({ clawbackOutstandingPaise: 13_000, clawbackOutstandingCount: 2 })
      // S6 — no unreleased revenue: flagged, and nothing is auto-resolved by later runs
      expect(page.body.organizerPendingPaise).toMatchObject({ [o1]: 0 })
      await release({ limit: 500 })
      expect((await readDebtTotals(o1)).clawbackOutstandingPaise).toBe(13_000)
      // health — the amount beside the count, both from the same records
      const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')
      const hm = await getOperationsHealth()
      const t = await readDebtTotals()
      expect(hm.financial.outstandingClawbackPaise).toBe(t.clawbackOutstandingPaise)
      expect(hm.financial.outstandingClawbacks).toBe(t.clawbackOutstandingCount)
    }, T)

    it('S5.2 F-07 exposure and dispute exposure totals; the settlement review screen shows the organizer\'s debt and reservations', async () => {
      const { readDebtTotals } = await import('@/lib/settlements/debtTotals')
      const uid = await organizer('s52')
      const a = await paid(uid, 20_000), b = await paid(uid, 8_000)
      await paid(uid, 30_000)
      await cancel(a, uid)
      await disputeHook('payment.dispute.created', D(b, disputeId(), 8_000))
      expect(await readDebtTotals(uid)).toMatchObject({ cancellationExposureCount: 1, cancellationExposurePaise: 20_000, disputesProtectedCount: 1, disputeExposurePaise: 8_000, clawbackOutstandingPaise: 0 })
      const r = await open(uid, 10_000, false)
      const { GET } = await import('@/app/api/admin/settlements/route')
      h.admin = SUPER
      const list = await json(await GET(req(undefined, 'GET')))
      const row = (list.body.settlements as Array<Record<string, unknown>>).find(s => s.id === r)
      expect(row?.organizerExposure).toEqual({ clawbackOutstandingPaise: 0, liabilityReservedPaise: 20_000, disputeReservedPaise: 8_000, totalPaise: 28_000 })
      const { GET: disputesGET } = await import('@/app/api/admin/disputes/route')
      const d = await json(await disputesGET(req(undefined, 'GET', 'http://localhost/api/admin/disputes?status=open')))
      expect((d.body.items as Array<{ organizerUid: string }>).some(x => x.organizerUid === uid)).toBe(true)
      expect((d.body.totals as { disputesProtectedCount: number }).disputesProtectedCount).toBeGreaterThanOrEqual(1)
    }, T)
  })
})
