// P2.3 · WS4-D2 — dispute webhook DELIVERY evidence on REAL Firestore (emulator, private namespace), through the real
// signed webhook with exact raw bodies: one append-only record per delivery (key = SHA-256 of the raw body), exact
// replays change nothing (and never undo a WS4-A acknowledgement), concurrent identical deliveries record once, a
// changed LOST amount goes to review without any financial effect, lastOutcomeEvent vs lastDeliveredEvent, invalid
// timestamps, append-only records, client access denied, and a failed transaction records no delivery.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac, createHash } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23d2_emu'

const h = vi.hoisted(() => ({ failTouch: false }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_d2', RAZORPAY_KEY_SECRET: 'd2', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
// test 14 — make the dispute transaction FAIL on demand (the reservation's wallet touch throws inside it)
vi.mock('@/lib/settlements/payoutExposure', async orig => {
  const m = await orig<typeof import('@/lib/settlements/payoutExposure')>()
  return { ...m, touchExposureOnWallet: (tx: FirebaseFirestore.Transaction, ref: FirebaseFirestore.DocumentReference) => { if (h.failTouch) throw new Error('simulated transaction failure'); return m.touchExposureOnWallet(tx, ref) } }
})

type Json = Record<string, unknown>
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

describeEmu('P2.3 · WS4-D2 · dispute delivery evidence, replay detection', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let n = 0
  let ts = 1_790_000_000

  async function organizer(tag: string) {
    const uid = `d2-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `d2-${P}-${++n}`, ev = `d2-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: ev, status: 'confirmed', paymentStatus: 'paid', amount: net, passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}` })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: net, registrationId: id, eventSlug: ev, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: ev, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    if (o.release !== false) {
      await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
    }
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}` }
  }
  /** an exact raw webhook body (the caller keeps it to replay byte-for-byte) */
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number, o: { deducted?: number | null; createdAt?: unknown } = {}) {
    const status = eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.closed') ? 'closed' : 'open'
    const entity: Json = { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 }
    const deducted = o.deducted === undefined ? (status === 'lost' ? amount : 0) : o.deducted
    if (deducted !== null) entity.amount_deducted = deducted
    const env: Json = { entity: 'event', event: eventType, contains: ['payment', 'dispute'], payload: { dispute: { entity }, payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } } } }
    if (o.createdAt !== 'omit') env.created_at = o.createdAt === undefined ? ++ts : o.createdAt
    return JSON.stringify(env)
  }
  async function send(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const sig = createHmac('sha256', WHSEC).update(raw).digest('hex')
    const r = await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body: raw }))
    return r.status
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const deliveries = async (id: string) => (await db.collection(`paymentDisputes/${id}/deliveries`).get()).docs.map(d => ({ id: d.id, ...d.data() } as Json & { id: string }))
  const disputeId = () => `disp_d2_${P}_${++n}`
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('outstandingAmountPaise'), d.get('status')]),
      rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), d.get('netSettlementPaise'), JSON.stringify(d.get('disputeHolds') ?? {})]).sort(),
    }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)

  it('T1+T2 · the first delivery records exactly ONE delivery (key = SHA-256 of the raw body); an exact replay records none and changes nothing', async () => {
    const uid = await organizer('t1')
    const a = await paid(uid, 10_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 10_000)
    expect(await send(raw)).toBe(200)
    const ds = await deliveries(id)
    expect(ds).toHaveLength(1)
    expect(ds[0]).toMatchObject({ id: sha(raw), deliveryKey: sha(raw), keySource: 'body_sha256', disputeId: id, eventType: 'payment.dispute.created', entityStatus: 'open', phase: 'chargeback', currency: 'INR',
      amountPaise: 10_000, amountDeductedPaise: 0, effect: 'protected', statusBefore: null, statusAfter: 'open', providerCreatedAt: expect.objectContaining({ valid: true, raw: ts, invalidReason: null }) })
    expect(JSON.stringify(ds[0])).not.toMatch(/attendee|payer|email|phone|order_id/i)
    const d1 = await dispute(id)
    expect(d1).toMatchObject({ lastDeliveredEvent: expect.objectContaining({ deliveryKey: sha(raw), eventType: 'payment.dispute.created' }), lastOutcomeEvent: expect.objectContaining({ deliveryKey: sha(raw) }) })
    const before = await footprint(uid)
    expect(await send(raw)).toBe(200)                                                                    // exact replay
    expect(await deliveries(id)).toHaveLength(1)
    expect(await dispute(id)).toEqual(d1)                                                               // not even updatedAt
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('T3 · an exact replay never re-opens a review a Super Admin acknowledged (WS4-A); a NEW delivery still can', async () => {
    const uid = await organizer('t3')
    const a = await paid(uid, 8_000, { release: false })
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 8_000))
    await send(body('payment.dispute.won', a, id, 8_000))
    const closed = body('payment.dispute.closed', a, id, 8_000)
    await send(closed)
    expect(await dispute(id)).toMatchObject({ status: 'won', reviewOpen: true, reviewReasons: ['closed_without_outcome'] })
    const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
    expect(await acknowledgeDisputeReview({ disputeId: id, adminUid: 'd2-admin', reason: 'Closed after the win.', requestId: `d2req_${P}_${++n}` })).toMatchObject({ ok: true })
    const acked = await dispute(id)
    expect(await send(closed)).toBe(200)                                                                 // replay
    expect(await dispute(id)).toEqual(acked)
    expect((await deliveries(id)).filter(x => x.eventType === 'payment.dispute.closed')).toHaveLength(1)
    // a genuinely NEW closed delivery is new evidence and re-opens the review (unchanged behaviour)
    await send(body('payment.dispute.closed', a, id, 8_000))
    expect(await dispute(id)).toMatchObject({ reviewOpen: true })
    expect((await deliveries(id)).filter(x => x.eventType === 'payment.dispute.closed')).toHaveLength(2)
  }, T)

  it('T4 · concurrent identical deliveries record ONE delivery and apply once', async () => {
    const uid = await organizer('t4')
    const a = await paid(uid, 9_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 9_000)
    expect(await Promise.all([send(raw), send(raw), send(raw)])).toEqual([200, 200, 200])
    expect(await deliveries(id)).toHaveLength(1)
    expect(Object.keys(((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds')) as Json)).toEqual([id])
  }, T)

  it('T5 · two DIFFERENT deliveries of the same event type are both preserved (event-type duplicate ≠ delivery replay)', async () => {
    const uid = await organizer('t5')
    const a = await paid(uid, 7_000, { release: false })
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 7_000))
    const r1 = body('payment.dispute.under_review', a, id, 7_000), r2 = body('payment.dispute.under_review', a, id, 7_000)
    expect(r1).not.toBe(r2)
    await send(r1); await send(r2)
    const ur = (await deliveries(id)).filter(x => x.eventType === 'payment.dispute.under_review')
    expect(ur.map(x => x.id).sort()).toEqual([sha(r1), sha(r2)].sort())
    expect(ur.find(x => x.id === sha(r2))).toMatchObject({ effect: 'duplicate' })
    expect((await dispute(id)).lastDeliveredEvent).toMatchObject({ deliveryKey: sha(r2) })
  }, T)

  it('T6–T8 · a LOST with changed amounts → lost_amount_changed review; no second reversal, no second clawback, recorded amount kept', async () => {
    const uid = await organizer('t6')
    const a = await paid(uid, 10_000)
    await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 2_000 })                    // fixture: most of the net already paid out
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 10_000))
    await send(body('payment.dispute.lost', a, id, 10_000))
    const d0 = await dispute(id)
    expect(d0).toMatchObject({ status: 'lost', lossApplied: true })
    const before = await footprint(uid)
    expect(before.clawbacks).toHaveLength(1)                                                             // the first loss's shortfall
    const changed = body('payment.dispute.lost', a, id, 10_000, { deducted: 6_000 })
    expect(await send(changed)).toBe(200)
    const d1 = await dispute(id)
    expect(d1).toMatchObject({ status: 'lost', outcome: 'lost', lossApplied: true, reviewOpen: true, reviewReasons: expect.arrayContaining(['lost_amount_changed']) })
    expect((d1.events as Json).payment_dispute_lost).toEqual((d0.events as Json).payment_dispute_lost)   // the first evidence is not overwritten
    expect(d1.loss).toEqual(d0.loss)
    expect(d1.lastOutcomeEvent).toEqual(d0.lastOutcomeEvent)
    expect((await deliveries(id)).find(x => x.id === sha(changed))).toMatchObject({ amountPaise: 10_000, amountDeductedPaise: 6_000, effect: 'review', reviewReasons: ['lost_amount_changed'] })
    // a LOST with amount_deducted MISSING is ambiguous — never read as 0
    const missing = body('payment.dispute.lost', a, id, 10_000, { deducted: null })
    await send(missing)
    expect((await dispute(id)).reviewReasons).toEqual(expect.arrayContaining(['lost_amount_ambiguous']))
    expect((await deliveries(id)).find(x => x.id === sha(missing))).toMatchObject({ amountDeductedPaise: null })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('T9 · a delayed OPEN after WON: delivery evidence + lastDeliveredEvent only — lastOutcomeEvent kept, no protection (D-P2 not implemented)', async () => {
    const uid = await organizer('t9')
    const a = await paid(uid, 6_000, { release: false })
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 6_000))
    const won = body('payment.dispute.won', a, id, 6_000)
    await send(won)
    const before = await footprint(uid)
    const late = body('payment.dispute.under_review', a, id, 6_000)
    await send(late)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'won', holdActive: false, lastOutcomeEvent: expect.objectContaining({ deliveryKey: sha(won), eventType: 'payment.dispute.won' }), lastDeliveredEvent: expect.objectContaining({ deliveryKey: sha(late), eventType: 'payment.dispute.under_review' }) })
    expect((await deliveries(id)).find(x => x.id === sha(late))).toMatchObject({ effect: 'evidence_only', statusBefore: 'won', statusAfter: 'won' })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('T10 · LOST after WON still restores the D1 protection, recorded as re_protected', async () => {
    const uid = await organizer('t10')
    const a = await paid(uid, 5_000, { release: false })
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 5_000))
    await send(body('payment.dispute.won', a, id, 5_000))
    const balances0 = (await footprint(uid)).balances
    const lost = body('payment.dispute.lost', a, id, 5_000)
    await send(lost)
    expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: true, protection: 'hold', reviewReasons: expect.arrayContaining(['lost_after_won']) })
    expect((await deliveries(id)).find(x => x.id === sha(lost))).toMatchObject({ effect: 're_protected', statusBefore: 'won', statusAfter: 'won' })
    expect(Object.keys(((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds')) as Json)).toEqual([id])
    expect((await footprint(uid)).balances).toEqual(balances0)
  }, T)

  it('T11 · invalid and missing provider timestamps are recorded as invalid evidence; processing is unaffected', async () => {
    const uid = await organizer('t11')
    const a = await paid(uid, 4_000, { release: false })
    const id = disputeId()
    const bad = body('payment.dispute.created', a, id, 4_000, { createdAt: 'yesterday' })
    const none = body('payment.dispute.under_review', a, id, 4_000, { createdAt: 'omit' })
    await send(bad); await send(none)
    const ds = await deliveries(id)
    expect(ds.find(x => x.id === sha(bad))).toMatchObject({ providerCreatedAt: { raw: 'yesterday', valid: false, at: null, invalidReason: 'not_integer_seconds' }, effect: 'protected' })
    expect(ds.find(x => x.id === sha(none))).toMatchObject({ providerCreatedAt: { raw: null, valid: false, at: null, invalidReason: 'absent' } })
    expect(await dispute(id)).toMatchObject({ status: 'open', holdActive: true, lastOutcomeEvent: expect.objectContaining({ providerCreatedAt: null }) })
  }, T)

  it('T12 · an existing delivery record is never overwritten (a record already at the key makes the delivery a replay)', async () => {
    const uid = await organizer('t12')
    const a = await paid(uid, 3_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 3_000)
    await db.doc(`paymentDisputes/${id}/deliveries/${sha(raw)}`).set({ sentinel: true })
    expect(await send(raw)).toBe(200)
    expect((await db.doc(`paymentDisputes/${id}/deliveries/${sha(raw)}`).get()).data()).toEqual({ sentinel: true })
    // the first processed record also stays byte-identical across a replay
    const raw2 = body('payment.dispute.under_review', a, id, 3_000)
    await send(raw2)
    const first = (await db.doc(`paymentDisputes/${id}/deliveries/${sha(raw2)}`).get()).data()
    await send(raw2)
    expect((await db.doc(`paymentDisputes/${id}/deliveries/${sha(raw2)}`).get()).data()).toEqual(first)
  }, T)

  it('T13 · client SDK access to delivery history is denied (read and write)', async () => {
    const uid = await organizer('t13')
    const a = await paid(uid, 2_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 2_000)
    await send(raw)
    const { initializeApp, deleteApp } = await import('firebase/app')
    const fs = await import('firebase/firestore')
    const app = initializeApp({ apiKey: 'demo-key', projectId: process.env.GCLOUD_PROJECT! }, `d2rules-${P}`)
    const cdb = fs.getFirestore(app)
    const [host, port] = EMULATOR!.split(':')
    fs.connectFirestoreEmulator(cdb, host, Number(port))
    try {
      await expect(fs.getDoc(fs.doc(cdb, `paymentDisputes/${id}/deliveries/${sha(raw)}`))).rejects.toMatchObject({ code: 'permission-denied' })
      await expect(fs.getDocs(fs.collection(cdb, `paymentDisputes/${id}/deliveries`))).rejects.toMatchObject({ code: 'permission-denied' })
      await expect(fs.setDoc(fs.doc(cdb, `paymentDisputes/${id}/deliveries/forged`), { effect: 'released' })).rejects.toMatchObject({ code: 'permission-denied' })
      await expect(fs.getDoc(fs.doc(cdb, `paymentDisputes/${id}`))).rejects.toMatchObject({ code: 'permission-denied' })
    } finally { await deleteApp(app).catch(() => null) }
    expect((await db.doc(`paymentDisputes/${id}/deliveries/forged`).get()).exists).toBe(false)
  }, T)

  it('T14 · a failed transaction leaves NO delivery record (and no dispute change); the redelivery then applies once', async () => {
    const uid = await organizer('t14')
    const a = await paid(uid, 11_000)                                                                   // released → the reservation path touches the wallet
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 11_000)
    const before = await footprint(uid)
    h.failTouch = true
    try { expect(await send(raw)).toBe(500) } finally { h.failTouch = false }
    expect(await deliveries(id)).toHaveLength(0)
    expect((await db.doc(`paymentDisputes/${id}`).get()).exists).toBe(false)
    expect(await footprint(uid)).toEqual(before)
    expect(await send(raw)).toBe(200)                                                                    // the redelivery
    const ds = await deliveries(id)
    expect(ds).toHaveLength(1)
    expect(ds[0]).toMatchObject({ effect: 'protected' })
    expect(await dispute(id)).toMatchObject({ status: 'open', protection: 'reservation', holdActive: true })
    expect((await footprint(uid)).balances).toEqual(before.balances)
  }, T)
})
