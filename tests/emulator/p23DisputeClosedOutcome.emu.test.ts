// P2.3 · WS4-E — CLOSED dispute outcomes (payment.dispute.closed: Razorpay’s end state of a FRAUD dispute, reached after the
// merchant supplies transaction details or refunds the customer — no win / loss is stated; Razorpay documents NO withdrawn or
// cancelled dispute event or status). On REAL Firestore through the real signed webhook, the real ledger, the real release job
// and the real fenced WS4-B pipeline: a closure is recorded as evidence + review and NEVER releases protection, reverses,
// debits, credits, claws back or marks a dispute won / lost — in every state, including during WS4-B processing.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23e_emu'
const SUPER = 'p23e-super'

type Gate = { entered: () => void; wait: Promise<void> }
const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23e-super' as string | null, who: '', gates: [] as Gate[], fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_e', RAZORPAY_KEY_SECRET: 'e', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const m = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return { ...m, reversePlatformTransactionAndDebit: async (...a: Parameters<typeof m.reversePlatformTransactionAndDebit>) => {
    h.calls++
    const g = h.gates.shift(); if (g) { g.entered(); await g.wait }                     // pause BEFORE the reversal transaction
    if (h.fenceSeen) h.fenceSeen.push(!!a[2]?.fence)
    if (h.failReverse) throw new Error('UNAVAILABLE: simulated failure BEFORE the reversal commits')
    let r: Awaited<ReturnType<typeof m.reversePlatformTransactionAndDebit>>
    try { r = await m.reversePlatformTransactionAndDebit(...a) } catch (e) { if (/^EXECUTION_FENCED:/.test(String((e as Error)?.message))) h.fencedRejections++; throw e }
    if (r.reversed) h.reversals++
    if (h.crashAfterReverse) throw new Error('UNAVAILABLE: simulated crash AFTER the reversal committed')
    return r
  } }
})
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23e-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23e-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23e-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-E · closed dispute outcomes', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let ROUTE: { POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let st: typeof import('@/lib/disputes/disputeLossResume')
  let applyLoss: typeof import('@/lib/disputes/paymentDisputes').applyDisputeLoss
  let LOCK = 0
  const saved = process.env.ADMIN_UIDS
  let n = 0
  let ts = 1_791_000_000
  const evt = () => `evt_e_${P}_${++n}`
  const rid = () => `ereq_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `e-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/e-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number) {
    const id = `eo-${P}-${++n}`, ev = `eo-ev-${P}`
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
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number, deducted?: number) {
    const status = eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.won') ? 'won' : eventType.endsWith('.closed') ? 'closed' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: deducted ?? (status === 'lost' ? amount : 0), reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function hook(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': evt() }, body: raw }))).status
  }
  const call = async (disputeId: string, b: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}/loss`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(b) }), { params: Promise.resolve({ disputeId }) })
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const creq = (expected: number, o: Json = {}) => ({ action: 'confirm_full_loss', reason: 'The Dashboard shows this chargeback lost; the LOST arrived while in review.', requestId: rid(), dashboardVerified: true, expectedReversalNetPaise: expected, ...o })
  const rreq = (expected: number, o: Json = {}) => ({ ...creq(expected, o), action: 'resume_pending_loss', ...o })
  const inp = (id: string, b: Json) => ({ disputeId: id, reason: b.reason as string, requestId: b.requestId as string, dashboardVerified: true as const, expectedReversalNetPaise: b.expectedReversalNetPaise as number, evidenceUrl: null, adminUid: SUPER, action: 'confirm_full_loss' as const })
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const lr = async (id: string) => (await dispute(id)).lossResume as Json
  const rowStatus = async (ptxId: string) => (await db.doc(`platformTransactions/${ptxId}`).get()).get('status')
  const claws = async (uid: string) => (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(c => [c.get('reason'), c.get('reversalAmountPaise'), c.get('recoveredAmountPaise'), c.get('outstandingAmountPaise')])
  const footprint = async (uid: string) => {
    const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data() ?? {}
    const q = async (c: string) => (await db.collection(c).where('organizerUid', '==', uid).get()).docs.map(d => [d.id, JSON.stringify(d.data())]).sort()
    return {
      balances: [w.pendingPaise, w.availablePaise, w.inTransitPaise ?? 0, w.settledPaise ?? 0],
      clawbacks: await q('walletClawbacks'), payouts: await q('settlementRequests'), refunds: await q('registrationRefunds'), commsTx: await q('walletTransactions'),
      rows: (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.map(d => [d.id, d.get('status'), d.get('netSettlementPaise'), d.get('releaseStatus')]).sort(),
      comms: JSON.stringify((await db.doc(`organizerWallets/${uid}`).get()).data()),
    }
  }
  const singleReversal = (before: Awaited<ReturnType<typeof footprint>>, after: Awaited<ReturnType<typeof footprint>>, ptxId: string, net: number) => {
    expect(after.balances[1]).toBe((before.balances[1] as number) - net)
    expect([after.balances[0], after.balances[2], after.balances[3]]).toEqual([before.balances[0], before.balances[2], before.balances[3]])
    expect([after.clawbacks, after.payouts, after.refunds, after.commsTx, after.comms]).toEqual([before.clawbacks, before.payouts, before.refunds, before.commsTx, before.comms])
    expect(after.rows.find(x => x[0] === ptxId)?.[1]).toBe('disputed')
    expect(after.rows.filter(x => x[0] !== ptxId)).toEqual(before.rows.filter(x => x[0] !== ptxId))
  }
  const recon = async (id: string) => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    return (await readReconciliation(all.range)).exceptions.filter(x => x.record.id === id).map(x => x.kind)
  }
  const gate = () => { let entered!: () => void, release!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { release = r }); h.gates.push({ entered, wait }); return { entered: e, release } }
  const expire = async (id: string) => {
    const at = Timestamp.fromMillis(Date.now() - LOCK - 60_000)
    await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.authorizedAt': at, ...((await lr(id))?.state === 'executing' ? { 'lossResume.executingAt': at } : {}) })
  }
  /** S5 exactly as production leaves it: a CLOSED event first (record in review), then a clean signed LOST while in review */
  async function s5(tag: string, net: number, o: { beforeDispute?: (uid: string, a: Awaited<ReturnType<typeof paid>>) => Promise<void> } = {}) {
    const uid = await organizer(tag)
    const a = await paid(uid, net)
    if (o.beforeDispute) await o.beforeDispute(uid, a)
    const id = `disp_e_${P}_${++n}`
    expect(await hook(body('payment.dispute.closed', a, id, net))).toBe(200)
    expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: net } } })
    expect(d.lossApplied).not.toBe(true)
    expect(await rowStatus(a.ptxId)).toBe('completed')
    return { uid, a, id }
  }
  /** a PENDING loss (S4) exactly as production leaves it */
  async function pendingLoss(tag: string, net: number) {
    const uid = await organizer(tag)
    const a = await paid(uid, net)
    const id = `disp_e_p_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, net))
    h.failReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.failReverse = false }
    return { uid, a, id }
  }
  /** a paid registration whose settlement is credited but NOT released (still in its hold window) */
  async function paidHeld(uid: string, net: number) {
    const id = `e-${P}-${++n}`, ev = `e-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: ev, status: 'confirmed', paymentStatus: 'paid', amount: net, passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}` })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: net, registrationId: id, eventSlug: ev, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR' })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: ev, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: net, platformFeeBasePaise: 0, platformFeeGstPaise: 0, platformFeeTotalPaise: 0, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: net, feesTotalPaise: 0, netSettlementPaise: net } as never)
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}` }
  }
  /** the same delivery again: the SAME provider event id (a replay), with the given body */
  async function hookWith(raw: string, eventId: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': eventId }, body: raw }))).status
  }
  const closed = (a: { paymentId: string; orderId: string }, id: string, amount: number) => body('payment.dispute.closed', a, id, amount)
  const row = async (ptxId: string) => (await db.doc(`platformTransactions/${ptxId}`).get()).data() as Json
  /** nothing financial moved: wallet buckets, clawbacks, payouts, refunds, ledger rows, Communication Wallet — identical */
  const sameMoney = async (uid: string, f0: Awaited<ReturnType<typeof footprint>>) => expect(await footprint(uid)).toEqual(f0)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    ROUTE = await import('@/app/api/admin/disputes/[disputeId]/loss/route') as never
    st = await import('@/lib/disputes/disputeLossResume')
    applyLoss = (await import('@/lib/disputes/paymentDisputes')).applyDisputeLoss
    LOCK = (await import('@/lib/disputes/disputeLossResumeRules')).RESUME_LOCK_MS
  }, T)
  beforeEach(() => { h.admin = SUPER; h.who = ''; h.gates = []; h.fenceSeen = null; process.env.ADMIN_UIDS = SUPER })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  it('W1 · CLOSED as the first event, unreleased settlement: review, the row HELD, never released, nothing moved', async () => {
    const uid = await organizer('w1'); const a = await paidHeld(uid, 5_000); const id = `disp_e_w1_${P}_${++n}`
    const f0 = await footprint(uid), c0 = h.calls
    expect(await hook(closed(a, id, 5_000))).toBe(200)
    expect(await dispute(id)).toMatchObject({ status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome'], protection: 'hold', holdActive: true })
    expect((await dispute(id)).outcome).toBeUndefined(); expect((await dispute(id)).lossApplied).toBeUndefined()
    expect(((await row(a.ptxId)).disputeHolds as Json)[id]).toBeTruthy()
    await sameMoney(uid, f0); expect(h.calls).toBe(c0)
    // the release job runs after the hold window: the held row is NOT released while the closure is unresolved
    await db.doc(`platformTransactions/${a.ptxId}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
    await release({ limit: 500 })
    expect((await row(a.ptxId)).releaseStatus).not.toBe('released')
    expect((await footprint(uid)).balances[1]).toBe(f0.balances[1])                                          // nothing became available
  }, T)

  it('W2 · CLOSED as the first event, released settlement: the net stays RESERVED against payouts; nothing moved', async () => {
    const uid = await organizer('w2'); const a = await paid(uid, 6_000); const id = `disp_e_w2_${P}_${++n}`
    const f0 = await footprint(uid)
    expect(await hook(closed(a, id, 6_000))).toBe(200)
    expect(await dispute(id)).toMatchObject({ status: 'review', reviewOpen: true, protection: 'reservation', holdActive: true, exposurePaise: 6_000 })
    await sameMoney(uid, f0)
  }, T)

  it('W3 · E-1 · CLOSED on an open, held dispute: open → REVIEW; protection and the hold unchanged; never won / lost; nothing moved', async () => {
    const uid = await organizer('w3'); const a = await paidHeld(uid, 4_000); const id = `disp_e_w3_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 4_000))
    const d0 = await dispute(id), r0 = await row(a.ptxId), f0 = await footprint(uid)
    expect(d0).toMatchObject({ status: 'open', protection: 'hold', holdActive: true })
    expect(await hook(closed(a, id, 4_000))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'review', protection: 'hold', holdActive: true, reviewOpen: true, reviewReasons: ['closed_without_outcome'] })   // E-1: open → review, protection kept
    expect(d.outcome).toBeUndefined(); expect(d.lossApplied).toBeUndefined()
    expect((await row(a.ptxId)).disputeHolds).toEqual(r0.disputeHolds)
    await sameMoney(uid, f0)
  }, T)

  it('W4–W5 · CLOSED after the loss was applied / after a WON: the recorded outcome, loss summary, reversal and clawback are untouched', async () => {
    // after the reversal (an under-funded wallet: a clawback exists)
    { const uid = await organizer('w4'); const a = await paid(uid, 8_000); const id = `disp_e_w4_${P}_${++n}`
      await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 3_000 })
      await hook(body('payment.dispute.created', a, id, 8_000)); await hook(body('payment.dispute.lost', a, id, 8_000))
      const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
      expect(d0).toMatchObject({ status: 'lost', lossApplied: true, loss: { debitedPaise: 3_000, insolvent: true } })
      expect(await claws(uid)).toEqual([['dispute', 8_000, 3_000, 5_000]])
      expect(await hook(closed(a, id, 8_000))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'lost', outcome: 'lost', lossApplied: true, loss: d0.loss, reviewOpen: true, reviewReasons: ['closed_without_outcome'] })
      expect(await rowStatus(a.ptxId)).toBe('disputed'); await sameMoney(uid, f0); expect(h.calls).toBe(c0)
      // the existing WS4-A acknowledgement (metadata only) is the way to close that review
      const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
      expect(await acknowledgeDisputeReview({ disputeId: id, adminUid: SUPER, reason: 'Closed after the loss was applied.', requestId: rid() })).toMatchObject({ ok: true })
      await sameMoney(uid, f0) }
    // after a WON (protection already released)
    { const uid = await organizer('w5'); const a = await paid(uid, 5_000); const id = `disp_e_w5_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 5_000)); await hook(body('payment.dispute.won', a, id, 5_000))
      const f0 = await footprint(uid)
      expect(await hook(closed(a, id, 5_000))).toBe(200)
      expect(await dispute(id)).toMatchObject({ status: 'won', outcome: 'won', holdActive: false, reviewOpen: true, reviewReasons: ['closed_without_outcome'] })
      await sameMoney(uid, f0) }
  }, T)

  it('W6 · CLOSED during each WS4-B processing phase: the fenced request still completes with EXACTLY one reversal; the closure moves nothing', async () => {
    // (a) S4 resume paused before its reversal
    { const { uid, a, id } = await pendingLoss('w6a', 5_000); const f0 = await footprint(uid), r0 = h.reversals
      const g = gate(); const p = call(id, rreq(5_000)); await g.entered
      expect(await hook(closed(a, id, 5_000))).toBe(200)
      g.release(); expect((await p).body).toMatchObject({ ok: true, outcome: 'reversal_completed' })
      expect(h.reversals).toBe(r0 + 1); singleReversal(f0, await footprint(uid), a.ptxId, 5_000) }
    // (b) S5 confirmation paused before its reversal: closed_without_outcome is a resolvable reason (D1) — the review closes
    { const { uid, a, id } = await s5('w6b', 5_000); const f0 = await footprint(uid), r0 = h.reversals
      const b = creq(5_000), g = gate(); const p = call(id, b); await g.entered
      expect(await hook(closed(a, id, 5_000))).toBe(200)
      g.release(); expect((await p).body).toMatchObject({ ok: true, outcome: 'reversal_completed' })
      expect(h.reversals).toBe(r0 + 1); singleReversal(f0, await footprint(uid), a.ptxId, 5_000)
      expect(await dispute(id)).toMatchObject({ status: 'lost', reviewOpen: false }) }
    // (c) after the reversal, before transaction 3 (a crash); then the closure; then the takeover recovers (bookkeeping only)
    { const { uid, a, id } = await pendingLoss('w6c', 6_000); const r0 = h.reversals
      h.crashAfterReverse = true
      try { expect((await call(id, rreq(6_000))).status).toBe(500) } finally { h.crashAfterReverse = false }
      const f1 = await footprint(uid)
      expect(await hook(closed(a, id, 6_000))).toBe(200)
      await sameMoney(uid, f1)
      await expire(id); const c0 = h.calls
      expect((await call(id, rreq(6_000))).body).toMatchObject({ ok: true, outcome: 'recovered_committed_reversal' })
      expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1); await sameMoney(uid, f1) }
    // (d) loss applied, completion pending; then the closure; then the same request completes
    { const { uid, a, id } = await s5('w6d', 4_000)
      const b = creq(4_000), A = inp(id, b)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('w6d')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('w6d claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      const f1 = await footprint(uid), r0 = h.reversals
      expect(await hook(closed(a, id, 4_000))).toBe(200)
      expect((await call(id, b)).body).toMatchObject({ ok: true, outcome: 'already_applied' })
      expect(h.reversals).toBe(r0); await sameMoney(uid, f1) }
  }, T)

  it('W7 · a late WON or LOST after a closure-created review never resolves automatically: protection kept, nothing reversed or released', async () => {
    for (const late of ['won', 'lost'] as const) {
      const uid = await organizer(`w7${late}`); const a = await paidHeld(uid, 4_000); const id = `disp_e_w7${late}_${P}_${++n}`
      await hook(closed(a, id, 4_000))
      const f0 = await footprint(uid), c0 = h.calls, r0 = await row(a.ptxId)
      expect(await hook(body(`payment.dispute.${late}`, a, id, 4_000))).toBe(200)
      const d = await dispute(id)
      expect(d, late).toMatchObject({ status: 'review', holdActive: true, protection: 'hold', reviewOpen: true })
      expect(d.reviewReasons, late).toEqual(expect.arrayContaining(['closed_without_outcome', late === 'won' ? 'won_while_in_review' : 'lost_while_in_review']))
      expect(d.lossApplied, late).not.toBe(true)
      expect((await row(a.ptxId)).disputeHolds, late).toEqual(r0.disputeHolds)
      expect(h.calls, late).toBe(c0); await sameMoney(uid, f0)
    }
  }, T)

  it('W8 · a duplicate closure delivery is a replay; a CHANGED payload under the same provider event id is a recorded identity conflict — nothing moves', async () => {
    const uid = await organizer('w8'); const a = await paidHeld(uid, 3_000); const id = `disp_e_w8_${P}_${++n}`
    const raw = closed(a, id, 3_000), eventId = `evt_e_w8_${P}_${++n}`
    expect(await hookWith(raw, eventId)).toBe(200)
    const d1 = await dispute(id), f0 = await footprint(uid)
    expect(await hookWith(raw, eventId)).toBe(200)                                                            // the same delivery again
    const d2 = await dispute(id)
    expect({ ...d2, updatedAt: null, lastDeliveredEvent: null }).toEqual({ ...d1, updatedAt: null, lastDeliveredEvent: null })
    // a different body under the SAME provider event id
    expect(await hookWith(closed(a, id, 2_000), eventId)).toBe(200)
    const d3 = await dispute(id)
    expect(d3.reviewReasons).toEqual(expect.arrayContaining(['closed_without_outcome', 'delivery_identity_conflict']))
    expect(d3).toMatchObject({ status: 'review', holdActive: true, protection: 'hold', amountPaise: 3_000 })   // the recorded evidence is kept
    await sameMoney(uid, f0)
  }, T)

  it('W9 · a closure for a payment RegisterDesk cannot identify: review, no protection written anywhere, nothing moved', async () => {
    const uid = await organizer('w9'); const a = await paidHeld(uid, 3_000); const id = `disp_e_w9_${P}_${++n}`
    const f0 = await footprint(uid)
    expect(await hook(closed({ paymentId: `pay_unknown_${P}`, orderId: `order_unknown_${P}` }, id, 3_000))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'review', reviewOpen: true, holdActive: false, protection: 'none' })
    expect(d.reviewReasons).toEqual(expect.arrayContaining(['closed_without_outcome']))
    expect((d.reviewReasons as string[]).length).toBeGreaterThan(1)                                            // the identity problem is named too
    expect((await row(a.ptxId)).disputeHolds ?? {}).toEqual({})
    await sameMoney(uid, f0)
  }, T)

  it('W10 · a closure and a LOST processed CONCURRENTLY on an open dispute: at most one reversal, never two; the closure itself moves nothing', async () => {
    const uid = await organizer('w10'); const a = await paid(uid, 7_000); const id = `disp_e_w10_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 7_000))
    const f0 = await footprint(uid), r0 = h.reversals
    const [x, y] = await Promise.all([hook(closed(a, id, 7_000)), hook(body('payment.dispute.lost', a, id, 7_000))])
    expect([x, y]).toEqual([200, 200])
    expect(h.reversals - r0).toBeLessThanOrEqual(1)
    const d = await dispute(id)
    expect(d.reviewReasons).toEqual(expect.arrayContaining(['closed_without_outcome']))
    if (h.reversals - r0 === 1) { expect(d).toMatchObject({ status: 'lost', lossApplied: true }); singleReversal(f0, await footprint(uid), a.ptxId, 7_000) }
    else { expect(d.lossApplied).not.toBe(true); await sameMoney(uid, f0) }
  }, T)

  it('W11 · reconciliation is accurate for closures: the hold is checked, no pending-loss / loss-summary / processing finding is invented', async () => {
    const uid = await organizer('w11'); const a = await paidHeld(uid, 3_000); const id = `disp_e_w11_${P}_${++n}`
    await hook(closed(a, id, 3_000))
    const kinds = await recon(id)
    for (const k of ['dispute_hold_missing', 'dispute_ledger_missing', 'dispute_loss_pending', 'dispute_loss_summary_mismatch', 'dispute_loss_processing_incomplete']) expect(kinds, k).not.toContain(k)
    // remove the row's hold by hand: reconciliation reports it (the funds could otherwise be released)
    await db.doc(`platformTransactions/${a.ptxId}`).update({ [`disputeHolds.${id}`]: (await import('firebase-admin/firestore')).FieldValue.delete() })
    expect(await recon(id)).toContain('dispute_hold_missing')
    void uid
  }, T)
  it('W12 · E-1 · after a closure moved an OPEN dispute to review, a delayed LOST or WON stays in review: no reversal, no release, protection kept', async () => {
    // LOST: lost_while_in_review — NO automatic reversal (it is the S5 case, resolved only by the Super Admin confirm workflow)
    { const uid = await organizer('w12l'); const a = await paid(uid, 5_000); const id = `disp_e_w12l_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 5_000)); await hook(closed(a, id, 5_000))
      expect((await dispute(id)).status).toBe('review')
      const f0 = await footprint(uid), c0 = h.calls
      expect(await hook(body('payment.dispute.lost', a, id, 5_000))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'review', holdActive: true, protection: 'reservation', reviewOpen: true })
      expect(d.reviewReasons).toEqual(['closed_without_outcome', 'lost_while_in_review'])
      expect(d.lossApplied).not.toBe(true); expect(h.calls).toBe(c0); await sameMoney(uid, f0)
      expect(await rowStatus(a.ptxId)).toBe('completed') }
    // WON: won_while_in_review — the hold is NOT released
    { const uid = await organizer('w12w'); const a = await paidHeld(uid, 5_000); const id = `disp_e_w12w_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 5_000)); await hook(closed(a, id, 5_000))
      const f0 = await footprint(uid), r0 = await row(a.ptxId)
      expect(await hook(body('payment.dispute.won', a, id, 5_000))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'review', holdActive: true, protection: 'hold', reviewOpen: true })
      expect(d.reviewReasons).toEqual(['closed_without_outcome', 'won_while_in_review'])
      expect(d.outcome).toBeUndefined()
      expect((await row(a.ptxId)).disputeHolds).toEqual(r0.disputeHolds)
      await sameMoney(uid, f0) }
  }, T)

  it('W13 · E-3 · a CLOSED payload stating another status is flagged; never an outcome; never moves money; never overwrites an outcome', async () => {
    const closedSaying = (a: { paymentId: string; orderId: string }, id: string, amount: number, status: string) => {
      const b = JSON.parse(closed(a, id, amount)) as { payload: { dispute: { entity: Json } } }
      b.payload.dispute.entity.status = status
      return JSON.stringify(b)
    }
    // as the FIRST event: review with both reasons, protected, nothing moved
    { const uid = await organizer('w13a'); const a = await paidHeld(uid, 4_000); const id = `disp_e_w13a_${P}_${++n}`
      const f0 = await footprint(uid), c0 = h.calls
      expect(await hook(closedSaying(a, id, 4_000, 'lost'))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'review', protection: 'hold', holdActive: true, reviewOpen: true })
      expect(d.reviewReasons).toEqual(expect.arrayContaining(['closed_without_outcome', 'status_disagrees_with_event']))
      expect(d.lossApplied).toBeUndefined(); expect(d.outcome).toBeUndefined()
      expect(d).toMatchObject({ events: { payment_dispute_closed: { entityStatus: 'lost' } } })                // the signed evidence as received
      expect(h.calls).toBe(c0); await sameMoney(uid, f0) }
    // on an OPEN dispute saying 'won': review, the hold NOT released
    { const uid = await organizer('w13b'); const a = await paidHeld(uid, 4_000); const id = `disp_e_w13b_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 4_000))
      const f0 = await footprint(uid), r0 = await row(a.ptxId)
      expect(await hook(closedSaying(a, id, 4_000, 'won'))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'review', holdActive: true, protection: 'hold' })
      expect(d.reviewReasons).toEqual(['closed_without_outcome', 'status_disagrees_with_event'])
      expect((await row(a.ptxId)).disputeHolds).toEqual(r0.disputeHolds); await sameMoney(uid, f0) }
    // on an APPLIED loss saying 'won': the outcome, the loss summary and the clawback are untouched
    { const uid = await organizer('w13c'); const a = await paid(uid, 6_000); const id = `disp_e_w13c_${P}_${++n}`
      await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 2_000 })
      await hook(body('payment.dispute.created', a, id, 6_000)); await hook(body('payment.dispute.lost', a, id, 6_000))
      const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
      expect(await hook(closedSaying(a, id, 6_000, 'won'))).toBe(200)
      const d = await dispute(id)
      expect(d).toMatchObject({ status: 'lost', outcome: 'lost', lossApplied: true, loss: d0.loss })
      expect(d.reviewReasons).toEqual(expect.arrayContaining(['closed_without_outcome', 'status_disagrees_with_event']))
      expect(await claws(uid)).toEqual([['dispute', 6_000, 2_000, 4_000]])
      expect(h.calls).toBe(c0); await sameMoney(uid, f0) }
    // a contradictory closure blocks the money workflows' eligibility (it is NOT an evidence-only reason)
    const { RESUME_EVIDENCE_ONLY_REASONS, CONFIRM_RESOLVABLE_REASONS } = await import('@/lib/disputes/disputeLossResumeRules')
    expect(RESUME_EVIDENCE_ONLY_REASONS).not.toContain('status_disagrees_with_event'); expect(CONFIRM_RESOLVABLE_REASONS).not.toContain('status_disagrees_with_event')
  }, T)
})
