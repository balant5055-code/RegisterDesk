// P2.3 · WS4-D2.1 — x-razorpay-event-id as the PRIMARY dispute delivery key, on REAL Firestore (emulator, private
// namespace) through the real signed webhook: one record per provider event, exact replays (and legacy body-hash records)
// recognised before any logic, concurrent deliveries applied once, different ids never collapsed, the body-hash fallback,
// WS4-A acknowledgement preserved, the pending-loss recovery idempotent, D1 still re-protecting, failed transactions
// leaving nothing.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac, createHash } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23d21_emu'

const h = vi.hoisted(() => ({ failTouch: false, failReverse: false, reversals: 0 }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_d21', RAZORPAY_KEY_SECRET: 'd21', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/settlements/payoutExposure', async orig => {
  const m = await orig<typeof import('@/lib/settlements/payoutExposure')>()
  return { ...m, touchExposureOnWallet: (tx: FirebaseFirestore.Transaction, ref: FirebaseFirestore.DocumentReference) => { if (h.failTouch) throw new Error('simulated transaction failure'); return m.touchExposureOnWallet(tx, ref) } }
})
// scenario 8 — the FIRST reversal attempt fails transiently (the real reversal otherwise; counted)
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const m = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return { ...m, reversePlatformTransactionAndDebit: async (...a: Parameters<typeof m.reversePlatformTransactionAndDebit>) => {
    if (h.failReverse) throw new Error('UNAVAILABLE: simulated transient failure')
    const r = await m.reversePlatformTransactionAndDebit(...a)
    if (r.reversed) h.reversals++
    return r
  } }
})

type Json = Record<string, unknown>
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const pkey = (id: string) => sha(`razorpay_event_id:${id}`)

describeEmu('P2.3 · WS4-D2.1 · provider event id as the delivery key', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let n = 0
  let ts = 1_790_100_000
  const evt = () => `evt_d21_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `d21-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `d21-${P}-${++n}`, ev = `d21-ev-${P}`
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
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number, createdAt = ++ts) {
    const status = eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.closed') ? 'closed' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: createdAt, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  /** a signed delivery of the exact raw body, with (or without) the provider event id header — header NAME casing varied */
  async function send(raw: string, eventId?: string | null, headerName = 'x-razorpay-event-id') {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const sig = createHmac('sha256', WHSEC).update(raw).digest('hex')
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }
    if (eventId !== undefined && eventId !== null) headers[headerName] = eventId
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers, body: raw }))).status
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const deliveries = async (id: string) => (await db.collection(`paymentDisputes/${id}/deliveries`).get()).docs.map(d => ({ id: d.id, ...d.data() } as Json & { id: string }))
  const disputeId = () => `disp_d21_${P}_${++n}`
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('outstandingAmountPaise')]),
      rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), JSON.stringify(d.get('disputeHolds') ?? {})]).sort(),
    }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)

  it('S1+S2 · a provider-id delivery creates ONE record at the provider key; its exact replay creates none and changes nothing (other body bytes under the same id: a D2.3 identity CONFLICT)', async () => {
    const uid = await organizer('s1')
    const a = await paid(uid, 10_000, { release: false })
    const id = disputeId(), e = evt()
    const raw = body('payment.dispute.created', a, id, 10_000)
    expect(await send(raw, e, 'X-Razorpay-Event-Id')).toBe(200)                                         // header name casing
    const ds = await deliveries(id)
    expect(ds).toHaveLength(1)
    expect(ds[0]).toMatchObject({ id: pkey(e), deliveryKey: pkey(e), keySource: 'provider_event_id', providerEventId: e, bodySha256: sha(raw), effect: 'protected' })
    const d1 = await dispute(id), before = await footprint(uid)
    expect(d1.lastDeliveredEvent).toMatchObject({ deliveryKey: pkey(e) })
    expect(await send(raw, e)).toBe(200)                                                                // exact replay
    expect(await deliveries(id)).toHaveLength(1)
    expect(await dispute(id)).toEqual(d1)
    expect(await footprint(uid)).toEqual(before)
    // WS4-D2.3 (Case D) — the same id with OTHER body bytes is never processed: one conflict record, review; nothing else
    const other = raw.replace('"entity":"event"', '"entity": "event"')
    expect(await send(other, e)).toBe(200)
    expect(await deliveries(id)).toEqual(ds)
    expect((await db.collection(`paymentDisputes/${id}/deliveryConflicts`).get()).docs.map(d => d.data())).toEqual([expect.objectContaining({ providerEventId: e, existingBodySha256: sha(raw), incomingBodySha256: sha(other) })])
    expect(await dispute(id)).toMatchObject({ status: d1.status, holdActive: d1.holdActive, lastDeliveredEvent: d1.lastDeliveredEvent, reviewOpen: true, reviewReasons: expect.arrayContaining(['delivery_identity_conflict']) })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('S3 · a delivery processed BEFORE D2.1 (body-hash record) is recognised when it is redelivered WITH the provider id', async () => {
    const uid = await organizer('s3')
    const a = await paid(uid, 9_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 9_000)
    expect(await send(raw)).toBe(200)                                                                   // as before D2.1: no header → body-hash key
    expect((await deliveries(id)).map(x => [x.id, x.keySource])).toEqual([[sha(raw), 'body_sha256']])
    const d1 = await dispute(id), legacy = (await deliveries(id))[0]
    expect(await send(raw, evt())).toBe(200)                                                            // the same bytes, now with the header
    expect(await deliveries(id)).toEqual([legacy])                                                      // no second record, the legacy one untouched
    expect(await dispute(id)).toEqual(d1)
  }, T)

  it('S4 · concurrent identical provider-id deliveries are applied once', async () => {
    const uid = await organizer('s4')
    const a = await paid(uid, 8_000, { release: false })
    const id = disputeId(), e = evt()
    const raw = body('payment.dispute.created', a, id, 8_000)
    expect(await Promise.all([send(raw, e), send(raw, e), send(raw, e)])).toEqual([200, 200, 200])
    expect(await deliveries(id)).toHaveLength(1)
    expect(Object.keys(((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds')) as Json)).toEqual([id])
  }, T)

  it('S5 · (WS4-D2.3 Case B) a byte-identical body under ANOTHER provider id is a replay of the body — different ids with different bodies stay separate', async () => {
    const uid = await organizer('s5')
    const a = await paid(uid, 7_000, { release: false })
    const id = disputeId(), e1 = evt(), e2 = evt(), e3 = evt()
    await send(body('payment.dispute.created', a, id, 7_000), evt())
    const raw = body('payment.dispute.under_review', a, id, 7_000)
    await send(raw, e1)
    const d1 = await dispute(id)
    await send(raw, e2)                                                                                  // same bytes, another id
    const ur = (await deliveries(id)).filter(x => x.eventType === 'payment.dispute.under_review')
    expect(ur.map(x => x.id)).toEqual([pkey(e1)])
    expect(await dispute(id)).toEqual(d1)
    // a genuinely different body under a different id is a separate delivery
    const raw3 = body('payment.dispute.under_review', a, id, 7_000)
    await send(raw3, e3)
    expect((await deliveries(id)).filter(x => x.eventType === 'payment.dispute.under_review').map(x => x.id).sort()).toEqual([pkey(e1), pkey(e3)].sort())
  }, T)

  it('S6 · a missing or unusable provider id uses the exact-body SHA-256 fallback', async () => {
    const uid = await organizer('s6')
    const a = await paid(uid, 6_000, { release: false })
    const id = disputeId()
    const r1 = body('payment.dispute.created', a, id, 6_000), r2 = body('payment.dispute.under_review', a, id, 6_000)
    await send(r1); await send(r2, 'has space')
    const ds = await deliveries(id)
    expect(ds.find(x => x.id === sha(r1))).toMatchObject({ keySource: 'body_sha256', providerEventId: null, bodySha256: sha(r1) })
    expect(ds.find(x => x.id === sha(r2))).toMatchObject({ keySource: 'body_sha256', providerEventId: null })
  }, T)

  it('S7 · a provider-id replay never re-opens a review acknowledged in WS4-A', async () => {
    const uid = await organizer('s7')
    const a = await paid(uid, 5_000, { release: false })
    const id = disputeId(), ce = evt()
    await send(body('payment.dispute.created', a, id, 5_000), evt())
    await send(body('payment.dispute.won', a, id, 5_000), evt())
    const closed = body('payment.dispute.closed', a, id, 5_000)
    await send(closed, ce)
    expect(await dispute(id)).toMatchObject({ status: 'won', reviewOpen: true })
    const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
    expect(await acknowledgeDisputeReview({ disputeId: id, adminUid: 'd21-admin', reason: 'Closed after the win.', requestId: `d21req_${P}_${++n}` })).toMatchObject({ ok: true })
    const acked = await dispute(id)
    expect(await send(closed, ce)).toBe(200)
    expect(await dispute(id)).toEqual(acked)
  }, T)

  it('S8 · the pending-loss recovery: a transient reversal failure is resumed ONCE by the provider-id replay; further replays change nothing', async () => {
    const uid = await organizer('s8')
    const a = await paid(uid, 12_000)
    const id = disputeId(), le = evt()
    await send(body('payment.dispute.created', a, id, 12_000), evt())
    const lost = body('payment.dispute.lost', a, id, 12_000)
    h.failReverse = true
    try { expect(await send(lost, le)).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    expect((await deliveries(id)).find(x => x.id === pkey(le))).toMatchObject({ effect: 'loss_pending' })
    const r0 = h.reversals
    expect(await send(lost, le)).toBe(200)                                                               // Razorpay's redelivery
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true })
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('disputed')
    const after = await footprint(uid), n0 = (await deliveries(id)).length
    expect(await send(lost, le)).toBe(200)
    expect(await send(lost, le)).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await footprint(uid)).toEqual(after)
    expect(await deliveries(id)).toHaveLength(n0)
  }, T)

  it('S9 · LOST after WON still restores the D1 protection (provider-keyed, re_protected)', async () => {
    const uid = await organizer('s9')
    const a = await paid(uid, 4_000, { release: false })
    const id = disputeId(), le = evt()
    await send(body('payment.dispute.created', a, id, 4_000), evt())
    await send(body('payment.dispute.won', a, id, 4_000), evt())
    const balances0 = (await footprint(uid)).balances
    await send(body('payment.dispute.lost', a, id, 4_000), le)
    expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: true, protection: 'hold', reviewReasons: expect.arrayContaining(['lost_after_won']) })
    expect((await deliveries(id)).find(x => x.id === pkey(le))).toMatchObject({ effect: 're_protected', keySource: 'provider_event_id' })
    expect((await footprint(uid)).balances).toEqual(balances0)
  }, T)

  it('S10 · a failed transaction leaves no delivery record (at either key) and no dispute write; the redelivery applies once', async () => {
    const uid = await organizer('s10')
    const a = await paid(uid, 11_000)                                                                   // released → the wallet touch runs in the transaction
    const id = disputeId(), e = evt()
    const raw = body('payment.dispute.created', a, id, 11_000)
    const before = await footprint(uid)
    h.failTouch = true
    try { expect(await send(raw, e)).toBe(500) } finally { h.failTouch = false }
    expect((await db.collection(`paymentDisputes/${id}/deliveries`).get()).size).toBe(0)
    expect((await db.doc(`paymentDisputes/${id}`).get()).exists).toBe(false)
    expect(await footprint(uid)).toEqual(before)
    expect(await send(raw, e)).toBe(200)
    expect((await deliveries(id)).map(x => x.id)).toEqual([pkey(e)])
    expect(await dispute(id)).toMatchObject({ status: 'open', protection: 'reservation', holdActive: true })
    expect((await footprint(uid)).balances).toEqual(before.balances)
  }, T)
})
