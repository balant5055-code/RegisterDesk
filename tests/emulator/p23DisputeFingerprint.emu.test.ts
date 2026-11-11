// P2.3 · WS4-D2.3 — dispute body-FINGERPRINT replay protection on REAL Firestore (emulator, private namespace), through the
// real signed webhook with exact raw bodies. A captured body re-sent with a changed / removed / invalid x-razorpay-event-id
// is a replay (WS4-D2.2); historical D2.1 / D2 records are recognised and backfill the fingerprint once; a provider id
// reused with another body is an identity CONFLICT (recorded once, review, never processed); concurrency; the pending-loss
// recovery; D1; the Communication Wallet; failed transactions; client access denied.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac, createHash } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const AUTH_EMULATOR = process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23d23_emu'

const h = vi.hoisted(() => ({ failTouch: false, failReverse: false, reversals: 0 }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_d23', RAZORPAY_KEY_SECRET: 'd23', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/settlements/payoutExposure', async orig => {
  const m = await orig<typeof import('@/lib/settlements/payoutExposure')>()
  return { ...m, touchExposureOnWallet: (tx: FirebaseFirestore.Transaction, ref: FirebaseFirestore.DocumentReference) => { if (h.failTouch) throw new Error('simulated transaction failure'); return m.touchExposureOnWallet(tx, ref) } }
})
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

describeEmu('P2.3 · WS4-D2.3 · body-fingerprint replay protection', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let n = 0
  let ts = 1_790_200_000
  const evt = () => `evt_d23_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `d23-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    // the COMMUNICATION wallet (organizerWallets/{uid} + its walletTransactions) — must never be touched by disputes
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })
    await db.doc(`walletTransactions/d23-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `d23-${P}-${++n}`, ev = `d23-ev-${P}`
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
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number) {
    const status = eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.closed') ? 'closed' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function send(raw: string, eventId?: string | null) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex') }
    if (eventId !== undefined && eventId !== null) headers['x-razorpay-event-id'] = eventId
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers, body: raw }))).status
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const sub = async (id: string, c: string) => (await db.collection(`paymentDisputes/${id}/${c}`).get()).docs.map(d => ({ id: d.id, ...d.data() } as Json & { id: string }))
  const disputeId = () => `disp_d23_${P}_${++n}`
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('outstandingAmountPaise')]),
      rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), d.get('netSettlementPaise'), JSON.stringify(d.get('disputeHolds') ?? {})]).sort(),
      commsWallet: JSON.stringify((await db.doc(`organizerWallets/${uid}`).get()).data()),
      commsTx: (await db.collection('walletTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, JSON.stringify(d.data())]),
    }
  }

  /** Admin Auth bound to the Auth emulator's DEFAULT project (where a client email/password sign-in is resolved) */
  async function defaultProjectAuth() {
    const { initializeApp: adminInit, getApps } = await import('firebase-admin/app')
    const { getAuth } = await import('firebase-admin/auth')
    return getAuth(getApps().find(a => a.name === 'd23-auth-default') ?? adminInit({ projectId: 'demo-registerdesk' }, 'd23-auth-default'))
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)

  it('R1 · [1,2,3,4,5,7] one delivery + one fingerprint; the same body re-sent with the same / another / no / an invalid id is a replay — no record, no metadata change', async () => {
    const uid = await organizer('r1')
    const a = await paid(uid, 10_000, { release: false })
    const id = disputeId(), A = evt()
    const raw = body('payment.dispute.created', a, id, 10_000)
    expect(await send(raw, A)).toBe(200)
    expect((await sub(id, 'deliveries')).map(x => x.id)).toEqual([pkey(A)])
    expect(await sub(id, 'bodyFingerprints')).toEqual([expect.objectContaining({ id: sha(raw), bodySha256: sha(raw), firstDeliveryKey: pkey(A), firstDeliveryKeySource: 'provider_event_id', firstProviderEventId: A, source: 'new_delivery' })])
    const d1 = await dispute(id), before = await footprint(uid)
    expect(d1.lastDeliveredEvent).toMatchObject({ deliveryKey: pkey(A) }); expect(d1.lastOutcomeEvent).toMatchObject({ deliveryKey: pkey(A) })
    for (const hdr of [A, evt(), null, 'has space', '', 'x'.repeat(200)]) expect(await send(raw, hdr), String(hdr)).toBe(200)
    expect((await sub(id, 'deliveries')).map(x => x.id)).toEqual([pkey(A)])
    expect(await sub(id, 'bodyFingerprints')).toHaveLength(1)
    expect(await sub(id, 'deliveryConflicts')).toEqual([])
    expect(await dispute(id)).toEqual(d1)                                                                // lastDeliveredEvent / lastOutcomeEvent included
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('R2 · [6] a re-sent CLOSED (another / no / invalid id) never re-opens a WS4-A acknowledged review', async () => {
    const uid = await organizer('r2')
    const a = await paid(uid, 8_000, { release: false })
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 8_000), evt())
    await send(body('payment.dispute.won', a, id, 8_000), evt())
    const closed = body('payment.dispute.closed', a, id, 8_000)
    await send(closed, evt())
    const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
    expect(await acknowledgeDisputeReview({ disputeId: id, adminUid: 'd23-admin', reason: 'Closed after the win.', requestId: `d23req_${P}_${++n}` })).toMatchObject({ ok: true })
    const acked = await dispute(id)
    for (const hdr of [evt(), null, 'bad id']) expect(await send(closed, hdr)).toBe(200)
    expect(await dispute(id)).toEqual(acked)
    expect((await sub(id, 'deliveries')).filter(x => x.eventType === 'payment.dispute.closed')).toHaveLength(1)
  }, T)

  it('R3 · [8,10,11] a historical D2.1 provider-keyed record with NO fingerprint is recognised (bounded lookup) and backfills ONE fingerprint; the record stays byte-identical', async () => {
    const uid = await organizer('r3')
    const a = await paid(uid, 9_000, { release: false })
    const id = disputeId(), A = evt()
    const raw = body('payment.dispute.created', a, id, 9_000)
    await send(raw, A)
    await db.doc(`paymentDisputes/${id}/bodyFingerprints/${sha(raw)}`).delete()                           // as a D2.1 record: no fingerprint
    const original = await sub(id, 'deliveries'), d1 = await dispute(id)
    expect(await send(raw, evt())).toBe(200)                                                              // another id
    expect(await sub(id, 'bodyFingerprints')).toEqual([expect.objectContaining({ bodySha256: sha(raw), firstDeliveryKey: pkey(A), firstDeliveryKeySource: 'provider_event_id', firstProviderEventId: A, source: 'legacy_record_backfill' })])
    const fp1 = await sub(id, 'bodyFingerprints')
    expect(await send(raw, null)).toBe(200)                                                               // no id
    expect(await send(raw, evt())).toBe(200)
    expect(await sub(id, 'bodyFingerprints')).toEqual(fp1)                                               // at most ONE backfill
    expect(await sub(id, 'deliveries')).toEqual(original)
    expect(await dispute(id)).toEqual(d1)
  }, T)

  it('R4 · [9,10,11] a historical body-hash (D2 / header-less) record with NO fingerprint is recognised and backfills ONE fingerprint', async () => {
    const uid = await organizer('r4')
    const a = await paid(uid, 7_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 7_000)
    await send(raw)                                                                                       // body-hash key
    await db.doc(`paymentDisputes/${id}/bodyFingerprints/${sha(raw)}`).delete()
    const original = await sub(id, 'deliveries'), d1 = await dispute(id)
    expect(original.map(x => [x.id, x.keySource])).toEqual([[sha(raw), 'body_sha256']])
    expect(await send(raw, evt())).toBe(200)
    expect(await sub(id, 'bodyFingerprints')).toEqual([expect.objectContaining({ firstDeliveryKey: sha(raw), firstDeliveryKeySource: 'body_sha256', firstProviderEventId: null, source: 'legacy_record_backfill' })])
    expect(await send(raw, evt())).toBe(200)
    expect(await sub(id, 'bodyFingerprints')).toHaveLength(1)
    expect(await sub(id, 'deliveries')).toEqual(original)
    expect(await dispute(id)).toEqual(d1)
  }, T)

  it('R5 · [12,13,14,15,16] the same provider id with ANOTHER body: one conflict record, delivery_identity_conflict review; never processed; repeats add nothing; outcome / protection / loss / money unchanged', async () => {
    const uid = await organizer('r5')
    const a = await paid(uid, 12_000)
    const id = disputeId(), L = evt()
    await send(body('payment.dispute.created', a, id, 12_000), evt())
    const lostX = body('payment.dispute.lost', a, id, 12_000)
    await send(lostX, L)
    const d0 = await dispute(id)
    expect(d0).toMatchObject({ status: 'lost', lossApplied: true })
    const deliveries0 = await sub(id, 'deliveries'), fps0 = await sub(id, 'bodyFingerprints'), before = await footprint(uid)
    const auditsBefore = (await db.collection('adminAuditLogs').where('entityId', '==', id).get()).size
    const wonY = body('payment.dispute.won', a, id, 12_000)                                                // another body under L
    expect(await send(wonY, L)).toBe(200)
    const conflicts = await sub(id, 'deliveryConflicts')
    expect(conflicts).toEqual([{ id: sha(`razorpay_event_conflict:${L}:${sha(wonY)}`), conflictType: 'provider_event_id_body_mismatch', providerEventId: L, existingDeliveryKey: pkey(L), existingBodySha256: sha(lostX), incomingBodySha256: sha(wonY), eventType: 'payment.dispute.won', processedAt: expect.anything(), reviewReason: 'delivery_identity_conflict' }])
    expect(JSON.stringify(conflicts)).not.toMatch(/payload|attendee|email|phone|amount/i)
    const d1 = await dispute(id)
    expect(d1).toMatchObject({ status: 'lost', outcome: 'lost', lossApplied: true, reviewOpen: true, reviewReasons: expect.arrayContaining(['delivery_identity_conflict']) })
    for (const k of ['loss', 'holdActive', 'protection', 'lastOutcomeEvent', 'lastDeliveredEvent', 'events', 'exposurePaise']) expect(d1[k], k).toEqual(d0[k])
    expect(await sub(id, 'deliveries')).toEqual(deliveries0)                                             // not processed, nothing overwritten
    expect(await sub(id, 'bodyFingerprints')).toEqual(fps0)
    // repeats of the SAME conflict: no new evidence, no dispute write
    for (let i = 0; i < 3; i++) expect(await send(wonY, L)).toBe(200)
    expect(await sub(id, 'deliveryConflicts')).toHaveLength(1)
    expect(await dispute(id)).toEqual(d1)
    expect((await db.collection('adminAuditLogs').where('entityId', '==', id).get()).size).toBe(auditsBefore)
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('R6 · [17] concurrent identical bodies with different / missing provider ids apply ONCE: one delivery, one fingerprint', async () => {
    const uid = await organizer('r6')
    const a = await paid(uid, 6_000, { release: false })
    const id = disputeId()
    const raw = body('payment.dispute.created', a, id, 6_000)
    expect(await Promise.all([send(raw, evt()), send(raw, evt()), send(raw, null), send(raw, evt())])).toEqual([200, 200, 200, 200])
    expect(await sub(id, 'deliveries')).toHaveLength(1)
    expect(await sub(id, 'bodyFingerprints')).toHaveLength(1)
    expect(Object.keys(((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds')) as Json)).toEqual([id])
  }, T)

  it('R7 · [18] concurrent same-provider-id / different-body requests: one processed delivery, at most one conflict per (id, body)', async () => {
    const uid = await organizer('r7')
    const a = await paid(uid, 5_000, { release: false })
    const id = disputeId(), A = evt()
    const x = body('payment.dispute.created', a, id, 5_000), y = body('payment.dispute.under_review', a, id, 5_000)
    expect(await Promise.all([send(x, A), send(y, A), send(y, A), send(x, A)])).toEqual([200, 200, 200, 200])
    const ds = await sub(id, 'deliveries')
    expect(ds.map(d => d.id)).toEqual([pkey(A)])
    const loser = ds[0].bodySha256 === sha(x) ? y : x
    expect(await sub(id, 'deliveryConflicts')).toEqual([expect.objectContaining({ providerEventId: A, incomingBodySha256: sha(loser) })])
    expect(await sub(id, 'bodyFingerprints')).toHaveLength(1)
  }, T)

  it('R8 · [19] a historical record and concurrent new deliveries of the same body never double-process', async () => {
    const uid = await organizer('r8')
    const a = await paid(uid, 4_000, { release: false })
    const id = disputeId(), A = evt()
    const raw = body('payment.dispute.created', a, id, 4_000)
    await send(raw, A)
    await db.doc(`paymentDisputes/${id}/bodyFingerprints/${sha(raw)}`).delete()
    const d1 = await dispute(id), original = await sub(id, 'deliveries')
    expect(await Promise.all([send(raw, evt()), send(raw, null), send(raw, evt())])).toEqual([200, 200, 200])
    expect(await sub(id, 'deliveries')).toEqual(original)
    expect(await sub(id, 'bodyFingerprints')).toEqual([expect.objectContaining({ source: 'legacy_record_backfill', firstProviderEventId: A })])
    expect(await dispute(id)).toEqual(d1)
  }, T)

  it('R9 · [20,22] the pending-loss recovery: resumed ONCE through the fingerprint (another / no id); no second reversal, debit or clawback', async () => {
    const uid = await organizer('r9')
    const a = await paid(uid, 12_000)
    await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 3_000 })                      // fixture: a shortfall → one clawback
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 12_000), evt())
    const lost = body('payment.dispute.lost', a, id, 12_000)
    h.failReverse = true
    try { expect(await send(lost, evt())).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    const r0 = h.reversals
    expect(await send(lost, evt())).toBe(200)                                                              // ANOTHER id → fingerprint replay → resume
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true })
    const after = await footprint(uid)
    expect(after.clawbacks).toHaveLength(1)
    for (const hdr of [evt(), null, 'bad id', evt()]) expect(await send(lost, hdr)).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await footprint(uid)).toEqual(after)
    expect((await sub(id, 'deliveries')).filter(x => x.eventType === 'payment.dispute.lost')).toHaveLength(1)
  }, T)

  it('R10 · [21,23] LOST after WON still re-protects (D1); the Communication Wallet is untouched throughout', async () => {
    const uid = await organizer('r10')
    const a = await paid(uid, 4_000, { release: false })
    const id = disputeId(), L = evt()
    await send(body('payment.dispute.created', a, id, 4_000), evt())
    await send(body('payment.dispute.won', a, id, 4_000), evt())
    const before = await footprint(uid)
    const lost = body('payment.dispute.lost', a, id, 4_000)
    await send(lost, L)
    expect(await dispute(id)).toMatchObject({ status: 'won', holdActive: true, protection: 'hold', reviewReasons: expect.arrayContaining(['lost_after_won']) })
    expect((await sub(id, 'deliveries')).find(x => x.id === pkey(L))).toMatchObject({ effect: 're_protected' })
    await send(lost, evt()); await send(lost, null)                                                       // replays
    const after = await footprint(uid)
    expect(after.balances).toEqual(before.balances)
    expect([after.commsWallet, after.commsTx]).toEqual([before.commsWallet, before.commsTx])
  }, T)

  it('R11 · [24] a failed transaction leaves no delivery, fingerprint, conflict or dispute write; the redelivery applies once', async () => {
    const uid = await organizer('r11')
    const a = await paid(uid, 11_000)
    const id = disputeId(), A = evt()
    const raw = body('payment.dispute.created', a, id, 11_000)
    const before = await footprint(uid)
    h.failTouch = true
    try { expect(await send(raw, A)).toBe(500) } finally { h.failTouch = false }
    for (const c of ['deliveries', 'bodyFingerprints', 'deliveryConflicts']) expect(await sub(id, c), c).toEqual([])
    expect((await db.doc(`paymentDisputes/${id}`).get()).exists).toBe(false)
    expect(await footprint(uid)).toEqual(before)
    expect(await send(raw, A)).toBe(200)
    expect((await sub(id, 'deliveries')).map(x => x.id)).toEqual([pkey(A)])
    expect(await sub(id, 'bodyFingerprints')).toHaveLength(1)
  }, T)

  it('R12 · [25] clients (unauthenticated AND a signed-in organizer) cannot read, list, create, update or delete fingerprints or conflict records', async () => {
    const uid = await organizer('r12')
    const a = await paid(uid, 3_000, { release: false })
    const id = disputeId(), A = evt()
    const raw = body('payment.dispute.created', a, id, 3_000)
    await send(raw, A)
    await send(body('payment.dispute.under_review', a, id, 3_000), A)                                       // → a conflict record
    const fpPath = `paymentDisputes/${id}/bodyFingerprints/${sha(raw)}`
    const conflictId = (await sub(id, 'deliveryConflicts'))[0].id
    const conflictPath = `paymentDisputes/${id}/deliveryConflicts/${conflictId}`
    const { initializeApp, deleteApp } = await import('firebase/app')
    const fs = await import('firebase/firestore')
    const authMod = await import('firebase/auth')
    const clients: Array<{ label: string; app: import('firebase/app').FirebaseApp }> = []
    clients.push({ label: 'unauthenticated', app: initializeApp({ apiKey: 'demo-key', projectId: process.env.GCLOUD_PROJECT! }, `d23-anon-${P}`) })
    if (AUTH_EMULATOR) {
      // the Auth emulator resolves a client email/password sign-in by API key into its DEFAULT project, so the throwaway user
      // is created there (Auth state only — no Firestore data leaves the private namespace; deleted in finally)
      const adminAuth = await defaultProjectAuth()
      const email = `d23-org-${P}@rd.test`
      const old = await adminAuth.getUserByEmail(email).catch(() => null)
      if (old) await adminAuth.deleteUser(old.uid).catch(() => null)
      await adminAuth.createUser({ uid: `${uid}-auth`, email, password: 'RulesPassw0rd!123', emailVerified: true })
      const app = initializeApp({ apiKey: 'demo-key', projectId: process.env.GCLOUD_PROJECT!, authDomain: `${process.env.GCLOUD_PROJECT}.firebaseapp.com` }, `d23-org-${P}`)
      const auth = authMod.getAuth(app)
      authMod.connectAuthEmulator(auth, `http://${AUTH_EMULATOR}`, { disableWarnings: true })
      await authMod.signInWithEmailAndPassword(auth, email, 'RulesPassw0rd!123')
      clients.push({ label: 'signed-in organizer', app })
    }
    const [host, port] = EMULATOR!.split(':')
    try {
      for (const c of clients) {
        const cdb = fs.getFirestore(c.app)
        fs.connectFirestoreEmulator(cdb, host, Number(port))
        for (const p of [fpPath, conflictPath]) {
          await expect(fs.getDoc(fs.doc(cdb, p)), `${c.label} read ${p}`).rejects.toMatchObject({ code: 'permission-denied' })
          await expect(fs.updateDoc(fs.doc(cdb, p), { x: 1 }), `${c.label} update`).rejects.toMatchObject({ code: 'permission-denied' })
          await expect(fs.deleteDoc(fs.doc(cdb, p)), `${c.label} delete`).rejects.toMatchObject({ code: 'permission-denied' })
        }
        for (const col of ['bodyFingerprints', 'deliveryConflicts']) {
          await expect(fs.getDocs(fs.collection(cdb, `paymentDisputes/${id}/${col}`)), `${c.label} list ${col}`).rejects.toMatchObject({ code: 'permission-denied' })
          await expect(fs.setDoc(fs.doc(cdb, `paymentDisputes/${id}/${col}/forged`), { source: 'new_delivery' }), `${c.label} create ${col}`).rejects.toMatchObject({ code: 'permission-denied' })
        }
      }
    } finally {
      for (const c of clients) await deleteApp(c.app).catch(() => null)
      if (AUTH_EMULATOR) await (await defaultProjectAuth()).deleteUser(`${uid}-auth`).catch(() => null)
    }
    expect(clients.length).toBe(AUTH_EMULATOR ? 2 : 1)
    expect((await db.doc(fpPath).get()).exists).toBe(true)
    expect((await db.doc(conflictPath).get()).exists).toBe(true)
    for (const col of ['bodyFingerprints', 'deliveryConflicts']) expect((await db.doc(`paymentDisputes/${id}/${col}/forged`).get()).exists).toBe(false)
  }, T)
})
