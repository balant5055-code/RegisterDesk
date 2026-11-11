// P2.3 · WS4-B step 1 — the extracted applyDisputeLoss(disputeId, ptxId), called DIRECTLY and through the webhook, on REAL
// Firestore (emulator, private namespace): its own successful reversal, the reconstruction of an already-committed one, the
// idempotency of an applied loss, ambiguous attribution, the pending (transient) path, the refusal path, and exactly one
// effective reversal under concurrency. No behaviour is new: these are the webhook's existing outcomes, through the one path.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b1_emu'

const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0 }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b1', RAZORPAY_KEY_SECRET: 'b1', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const m = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return { ...m, reversePlatformTransactionAndDebit: async (...a: Parameters<typeof m.reversePlatformTransactionAndDebit>) => {
    h.calls++
    if (h.failReverse) throw new Error('UNAVAILABLE: simulated failure BEFORE the reversal commits')
    const r = await m.reversePlatformTransactionAndDebit(...a)
    if (r.reversed) h.reversals++
    if (h.crashAfterReverse) throw new Error('UNAVAILABLE: simulated crash AFTER the reversal committed')
    return r
  } }
})

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 1 · applyDisputeLoss (extracted, behaviour-preserving)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let applyDisputeLoss: typeof import('@/lib/disputes/paymentDisputes').applyDisputeLoss
  let n = 0
  let ts = 1_790_400_000
  const evt = () => `evt_b1_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b1-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })
    return uid
  }
  async function paid(uid: string, net: number) {
    const id = `b1-${P}-${++n}`, ev = `b1-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: ev, status: 'confirmed', paymentStatus: 'paid', amount: net, passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}` })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: net, registrationId: id, eventSlug: ev, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: ev, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}` }
  }
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number) {
    const status = eventType.endsWith('.lost') ? 'lost' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function send(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': evt() }, body: raw }))).status
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, JSON.stringify(d.data())]),
      rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status')]).sort(),
      comms: JSON.stringify((await db.doc(`organizerWallets/${uid}`).get()).data()),
    }
  }
  /** a released payment with an open dispute, then a LOST whose reversal fails (pending) or commits and crashes */
  async function lostDispute(tag: string, net: number, mode: 'pending' | 'committed') {
    const uid = await organizer(tag)
    const a = await paid(uid, net)
    const id = `disp_b1_${P}_${++n}`
    await send(body('payment.dispute.created', a, id, net))
    if (mode === 'pending') h.failReverse = true; else h.crashAfterReverse = true
    try { expect(await send(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.failReverse = false; h.crashAfterReverse = false }
    return { uid, a, id }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    ;({ applyDisputeLoss } = await import('@/lib/disputes/paymentDisputes'))
  }, T)

  it('B1 · [1,5] a PENDING loss: applyDisputeLoss makes the one reversal call and records its own exact result', async () => {
    const { uid, a, id } = await lostDispute('b1', 9_000, 'pending')
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })                      // the pending state is unchanged
    const r0 = h.reversals, c0 = h.calls
    expect(await applyDisputeLoss(id, a.ptxId)).toEqual({ refused: false })
    expect(h.calls).toBe(c0 + 1); expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, holdActive: false, loss: { reversed: true, debitedPaise: 9_000, insolvent: false, debitKnown: true, reversedByThisDelivery: true, rowStatus: 'disputed' } })
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('disputed')
    expect((await footprint(uid)).comms).toContain('"balancePaise":5000')
  }, T)

  it('B2 · [2] an ALREADY-COMMITTED reversal: applyDisputeLoss reconstructs the summary (no second reversal, no money)', async () => {
    const { uid, a, id } = await lostDispute('b2', 10_000, 'committed')
    const before = await footprint(uid), r0 = h.reversals
    expect(await applyDisputeLoss(id, a.ptxId)).toEqual({ refused: false })
    expect(h.reversals).toBe(r0)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, debitedPaise: 10_000, debitKnown: true, source: 'reconstructed', reversedByThisDelivery: false } })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('B3 · [3] an APPLIED loss is idempotent: repeated calls change nothing', async () => {
    const { uid, a, id } = await lostDispute('b3', 8_000, 'pending')
    await applyDisputeLoss(id, a.ptxId)
    const d1 = await dispute(id), before = await footprint(uid), r0 = h.reversals
    for (let i = 0; i < 3; i++) expect(await applyDisputeLoss(id, a.ptxId)).toEqual({ refused: false })
    expect(h.reversals).toBe(r0)
    expect(await dispute(id)).toEqual(d1)
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('B4 · [4] AMBIGUOUS attribution stays blocked: summary recorded, lossApplied NOT claimed, review', async () => {
    const { uid, a, id } = await lostDispute('b4', 7_000, 'pending')
    await applyDisputeLoss(id, a.ptxId)                                                                   // the first dispute holds the reversal
    const y = `disp_b1y_${P}_${++n}`
    await db.doc(`paymentDisputes/${y}`).set({ disputeId: y, provider: 'razorpay', paymentId: a.paymentId, orderId: a.orderId, registrationId: a.id, ptxId: a.ptxId, organizerUid: uid, amountPaise: 7_000, status: 'lost', outcome: 'lost', lossApplied: false, holdActive: false, protection: 'none', reviewOpen: false, reviewReasons: [], events: {} })
    const before = await footprint(uid)
    expect(await applyDisputeLoss(y, a.ptxId)).toEqual({ refused: false })
    expect(await dispute(y)).toMatchObject({ lossApplied: false, reviewOpen: true, reviewReasons: expect.arrayContaining(['loss_attribution_ambiguous']), loss: { attribution: 'ambiguous', reversed: true } })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('B5 · [6] a REFUSED reversal: { refused: true } with exactly the webhook\'s existing record (lossError, loss_reversal_refused), nothing moved', async () => {
    const uid = await organizer('b5')
    const a = await paid(uid, 6_000)
    await db.doc(`platformTransactions/${a.ptxId}`).update({ releaseStatus: 'mystery' })                   // → REVERSAL_BUCKET_UNKNOWN
    const id = `disp_b1r_${P}_${++n}`
    await send(body('payment.dispute.created', a, id, 6_000))
    const before = await footprint(uid)
    // the webhook's own path: the same refusal record
    expect(await send(body('payment.dispute.lost', a, id, 6_000))).toBe(200)
    const viaWebhook = await dispute(id)
    expect(viaWebhook).toMatchObject({ status: 'lost', lossApplied: false, reviewReasons: expect.arrayContaining(['loss_reversal_refused']), lossError: expect.stringContaining('REVERSAL_BUCKET_UNKNOWN') })
    // the extracted function directly: refused again, the same fields
    expect(await applyDisputeLoss(id, a.ptxId)).toEqual({ refused: true })
    const viaDirect = await dispute(id)
    for (const k of ['status', 'lossApplied', 'lossError', 'reviewOpen', 'reviewReasons', 'loss']) expect(viaDirect[k], k).toEqual(viaWebhook[k])
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('B6 · [7] concurrent: three direct calls + a webhook LOST → exactly ONE effective reversal and an exact summary', async () => {
    const { a, id } = await lostDispute('b6', 5_000, 'pending')
    const r0 = h.reversals
    const results = await Promise.all([applyDisputeLoss(id, a.ptxId), applyDisputeLoss(id, a.ptxId), applyDisputeLoss(id, a.ptxId), send(body('payment.dispute.lost', a, id, 5_000))])
    expect(results.slice(0, 3)).toEqual([{ refused: false }, { refused: false }, { refused: false }])
    expect(results[3]).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect((await dispute(id))).toMatchObject({ lossApplied: true, loss: { reversed: true, debitedPaise: 5_000, insolvent: false, debitKnown: true } })
  }, T)
})
