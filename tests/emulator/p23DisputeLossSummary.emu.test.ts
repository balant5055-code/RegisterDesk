// P2.3 · WS4-D3 — accurate dispute LOSS SUMMARY on REAL Firestore (emulator, private namespace), through the real signed
// webhook, the real reversal, the real release job and the real reconciler. The crash between the committed reversal and
// the dispute's final update is simulated by letting the REAL reversal commit and then throwing (the test wrapper below);
// the retry must reconstruct the summary from the row and its clawback — exactly, or explicitly unknown — and move no money.

import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23d3_emu'

const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0 }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_d3', RAZORPAY_KEY_SECRET: 'd3', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const m = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return { ...m, reversePlatformTransactionAndDebit: async (...a: Parameters<typeof m.reversePlatformTransactionAndDebit>) => {
    if (h.failReverse) throw new Error('UNAVAILABLE: simulated failure BEFORE the reversal commits')
    const r = await m.reversePlatformTransactionAndDebit(...a)                                       // the REAL reversal
    if (r.reversed) h.reversals++
    if (h.crashAfterReverse) throw new Error('UNAVAILABLE: simulated crash AFTER the reversal committed')
    return r
  } }
})

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-D3 · dispute loss summary reconstruction', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let n = 0
  let ts = 1_790_300_000
  const evt = () => `evt_d3_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `d3-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })              // the Communication Wallet
    await db.doc(`walletTransactions/d3-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    await db.doc(`settlementRequests/d3-${uid}`).set({ organizerUid: uid, status: 'paid', amountPaise: 1, createdAt: t })   // an existing payout record
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `d3-${P}-${++n}`, ev = `d3-ev-${P}`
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
    const status = eventType.endsWith('.won') ? 'won' : eventType.endsWith('.lost') ? 'lost' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function send(raw: string, eventId?: string | null) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex') }
    if (eventId) headers['x-razorpay-event-id'] = eventId
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers, body: raw }))).status
  }
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const disputeId = () => `disp_d3_${P}_${++n}`
  /** every financial record of one organizer, plus the Communication Wallet and payout / refund records */
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    const q = async (c: string) => (await db.collection(c).where('organizerUid', '==', uid).get()).docs.map(d => [d.id, JSON.stringify(d.data())]).sort()
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: await q('walletClawbacks'), rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), d.get('netSettlementPaise'), d.get('releaseStatus')]).sort(),
      payouts: await q('settlementRequests'), refunds: await q('registrationRefunds'),
      commsWallet: JSON.stringify((await db.doc(`organizerWallets/${uid}`).get()).data()), commsTx: await q('walletTransactions'),
    }
  }
  /** dispute_loss_summary_mismatch findings: record id → severity */
  const mismatches = async () => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    const r = await readReconciliation(all.range)
    const cat = r.categories.find(c => c.key === 'dispute_holds')!
    expect(cat.state, cat.reason).not.toBe('failed')
    return {
      mismatch: Object.fromEntries(r.exceptions.filter(x => x.kind === 'dispute_loss_summary_mismatch').map(x => [x.record.id, x.severity])),
      pending: r.exceptions.filter(x => x.kind === 'dispute_loss_pending').map(x => x.record.id),
    }
  }
  /** created + won-free path: a released payment with a dispute created, then LOST crashing after the reversal committed */
  async function crashedLoss(tag: string, net: number, o: { available?: number } = {}) {
    const uid = await organizer(tag)
    const a = await paid(uid, net)
    if (o.available !== undefined) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: o.available })   // fixture: paid out
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, net), evt())
    const lost = body('payment.dispute.lost', a, id, net)
    h.crashAfterReverse = true
    try { expect(await send(lost, evt())).toBe(500) } finally { h.crashAfterReverse = false }
    return { uid, a, id, lost }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
  }, T)

  const ids: Record<string, string> = {}

  it('L1 · [1] the reversal fails BEFORE commit: pending; the retry applies it once with its own (accurate) result', async () => {
    const uid = await organizer('l1')
    const a = await paid(uid, 8_000)
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 8_000), evt())
    const lost = body('payment.dispute.lost', a, id, 8_000)
    h.failReverse = true
    try { expect(await send(lost, evt())).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    const r0 = h.reversals
    expect(await send(lost, evt())).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, holdActive: false, loss: { reversed: true, debitedPaise: 8_000, insolvent: false, debitKnown: true, reversedByThisDelivery: true, rowStatus: 'disputed' } })
  }, T)

  it('L2 · [2,3,11,14,15] the reversal COMMITS, the final update fails: reconciliation flags it (high, not "pending"); the retry reconstructs the EXACT solvent summary and moves no money', async () => {
    const { uid, a, id, lost } = await crashedLoss('l2', 10_000)
    ids.l2 = id
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('disputed')
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false, holdActive: true })
    expect((await dispute(id)).loss).toBeUndefined()
    const rec1 = await mismatches()
    expect(rec1.mismatch[id]).toBe('high')
    expect(rec1.pending).not.toContain(id)
    const before = await footprint(uid), r0 = h.reversals
    expect(await send(lost, evt())).toBe(200)                                                            // Razorpay's retry
    expect(h.reversals).toBe(r0)                                                                         // the reversal was a no-op
    expect(await dispute(id)).toMatchObject({ lossApplied: true, holdActive: false, loss: { reversed: true, reversedNetPaise: 10_000, debitedPaise: 10_000, insolvent: false, debitKnown: true, source: 'reconstructed', reversedByThisDelivery: false, rowStatus: 'disputed', evidence: 'no_clawback' } })
    expect(await footprint(uid)).toEqual(before)                                                         // NOTHING financial moved
    expect((await mismatches()).mismatch[id]).toBeUndefined()
  }, T)

  it('L3 · [4] with a SHORTFALL: the untouched clawback proves the exact debit', async () => {
    const { uid, id, lost } = await crashedLoss('l3', 12_000, { available: 3_000 })
    ids.l3 = id
    const c = (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs
    expect(c.map(d => [d.get('reversalAmountPaise'), d.get('recoveredAmountPaise'), d.get('outstandingAmountPaise'), d.get('reason')])).toEqual([[12_000, 3_000, 9_000, 'dispute']])
    const before = await footprint(uid)
    expect(await send(lost, evt())).toBe(200)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, debitedPaise: 3_000, insolvent: true, debitKnown: true, source: 'reconstructed', evidence: 'clawback_untouched' } })
    expect(await footprint(uid)).toEqual(before)
  }, T)

  it('L4 · [5,14] the clawback is RECOVERED by a release before the retry: the debit is recorded as UNKNOWN (null), never guessed; flagged info', async () => {
    const { uid, id, lost } = await crashedLoss('l4', 12_000, { available: 2_000 })
    ids.l4 = id
    await paid(uid, 4_000)                                                                               // new revenue released → the real release-time recovery
    const c = (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs[0]
    expect(c.get('recoveredAmountPaise')).toBeGreaterThan(2_000)
    const before = await footprint(uid)
    expect(await send(lost, evt())).toBe(200)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, reversedNetPaise: 12_000, debitedPaise: null, insolvent: true, debitKnown: false, source: 'reconstructed', evidence: 'clawback_changed_since_reversal' } })
    expect(await footprint(uid)).toEqual(before)
    expect((await mismatches()).mismatch[id]).toBe('info')
  }, T)

  it('L5 · [6] repeated retries change nothing: no second reversal, debit or clawback; the summary is final', async () => {
    const id = ids.l3
    const d0 = await dispute(id)
    const uid = String(d0.organizerUid)
    const before = await footprint(uid), r0 = h.reversals
    const a = { paymentId: String(d0.paymentId), orderId: String(d0.orderId) }
    for (let i = 0; i < 3; i++) expect(await send(body('payment.dispute.lost', a, id, 12_000), evt())).toBe(200)
    expect(h.reversals).toBe(r0)
    expect(await footprint(uid)).toEqual(before)
    expect((await dispute(id)).loss).toEqual(d0.loss)
  }, T)

  it('L6 · [7] concurrent LOST deliveries: the summary is accurate whichever final update commits first', async () => {
    for (let trial = 0; trial < 3; trial++) {
      const uid = await organizer(`l6${trial}`)
      const a = await paid(uid, 7_000)
      const id = disputeId()
      await send(body('payment.dispute.created', a, id, 7_000), evt())
      const r0 = h.reversals
      expect(await Promise.all([send(body('payment.dispute.lost', a, id, 7_000), evt()), send(body('payment.dispute.lost', a, id, 7_000), evt()), send(body('payment.dispute.lost', a, id, 7_000), evt())])).toEqual([200, 200, 200])
      expect(h.reversals).toBe(r0 + 1)
      const d = await dispute(id)
      expect(d.lossApplied).toBe(true)
      expect(d.loss).toMatchObject({ reversed: true, debitedPaise: 7_000, insolvent: false, debitKnown: true })
    }
  }, T)

  it('L7 · [8,9] a refused reversal and a partial dispute are unchanged (no summary, no reconstruction, no money)', async () => {
    const uid = await organizer('l7')
    const a = await paid(uid, 6_000)
    await db.doc(`platformTransactions/${a.ptxId}`).update({ releaseStatus: 'mystery' })                // → REVERSAL_BUCKET_UNKNOWN
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 6_000), evt())
    const before = await footprint(uid)
    expect(await send(body('payment.dispute.lost', a, id, 6_000), evt())).toBe(200)
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false, reviewReasons: expect.arrayContaining(['loss_reversal_refused']), lossError: expect.stringContaining('REVERSAL_BUCKET_UNKNOWN') })
    expect((await dispute(id)).loss).toBeUndefined()
    expect(await footprint(uid)).toEqual(before)
    const b = await paid(uid, 9_000)
    const pid = disputeId()
    await send(body('payment.dispute.created', b, pid, 4_000), evt())
    const before2 = await footprint(uid)
    expect(await send(body('payment.dispute.lost', b, pid, 4_000), evt())).toBe(200)                  // partial: review, protection kept
    // (the existing behaviour: a partial LOST on an open dispute keeps its status, flags the review, keeps the protection)
    expect(await dispute(pid)).toMatchObject({ status: 'open', reviewOpen: true, holdActive: true, reviewReasons: expect.arrayContaining(['partial_or_mismatched_dispute_amount']) })
    expect((await dispute(pid)).lossApplied).toBeUndefined()
    expect(await footprint(uid)).toEqual(before2)
    const rec = await mismatches()
    expect(rec.mismatch[id]).toBeUndefined(); expect(rec.mismatch[pid]).toBeUndefined()
    expect(rec.pending).toContain(id)                                                                     // still honestly "pending" (row completed)
  }, T)

  it('L8 · [10] ambiguous attribution: another dispute already holds this row\'s reversal — summary recorded, lossApplied NOT claimed, review, flagged high', async () => {
    const uid = await organizer('l8')
    const a = await paid(uid, 5_000)
    const x = disputeId()
    await send(body('payment.dispute.created', a, x, 5_000), evt())
    await send(body('payment.dispute.lost', a, x, 5_000), evt())
    expect(await dispute(x)).toMatchObject({ lossApplied: true })
    // a second dispute on the same payment left "lost, not applied" (fixture), then its LOST arrives
    const y = disputeId()
    await db.doc(`paymentDisputes/${y}`).set({ disputeId: y, provider: 'razorpay', paymentId: a.paymentId, orderId: a.orderId, registrationId: a.id, ptxId: a.ptxId, organizerUid: uid, amountPaise: 5_000, status: 'lost', outcome: 'lost', lossApplied: false, holdActive: false, protection: 'none', reviewOpen: false, reviewReasons: [], events: {} })
    const before = await footprint(uid)
    expect(await send(body('payment.dispute.lost', a, y, 5_000), evt())).toBe(200)
    expect(await dispute(y)).toMatchObject({ lossApplied: false, reviewOpen: true, reviewReasons: expect.arrayContaining(['loss_attribution_ambiguous']), loss: { reversed: true, attribution: 'ambiguous', source: 'reconstructed' } })
    expect(await footprint(uid)).toEqual(before)
    expect((await mismatches()).mismatch[y]).toBe('high')
  }, T)

  it('L9 · [12,13] reconciliation: a legacy UNDERSTATED summary is flagged (medium) and left untouched; reconstructed ones are not flagged', async () => {
    const uid = await organizer('l9')
    const a = await paid(uid, 9_000)
    const id = disputeId()
    await send(body('payment.dispute.created', a, id, 9_000), evt())
    await send(body('payment.dispute.lost', a, id, 9_000), evt())
    // the record as the pre-D3 code left it after a retry: reversed false, debited 0
    await db.doc(`paymentDisputes/${id}`).update({ loss: { reversed: false, debitedPaise: 0, insolvent: false, rowStatus: 'disputed' } })
    const legacy = await dispute(id), before = await footprint(uid)
    const rec = await mismatches()
    expect(rec.mismatch[id]).toBe('medium')
    for (const ok of [ids.l2, ids.l3]) expect(rec.mismatch[ok], ok).toBeUndefined()
    expect(await dispute(id)).toEqual(legacy)                                                             // flagged, NOT repaired
    expect(await footprint(uid)).toEqual(before)
  }, T)
})
