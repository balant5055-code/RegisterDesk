// P2.3 · WS4-B step 3 — `resume_pending_loss` on REAL Firestore (emulator, private namespace) through the real route, the
// real webhook, the real reversal, the real payout request route and the real release job. A PENDING loss is produced as in
// production (a signed LOST whose reversal failed transiently); crashes are injected around the REAL reversal. The resume
// must move money exactly once, only through the existing applyDisputeLoss — and every refusal must write nothing.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b3_emu'
const SUPER = 'p23b3-super'

const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23b3-super' as string | null, who: '', gates: [] as Array<{ entered: () => void; wait: Promise<void> }>, fenceGates: [] as Array<{ entered: () => void; wait: Promise<void> }>, fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b3', RAZORPAY_KEY_SECRET: 'b3', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
vi.mock('@/lib/firebase/firestore/platformTransactions', async orig => {
  const m = await orig<typeof import('@/lib/firebase/firestore/platformTransactions')>()
  return { ...m, reversePlatformTransactionAndDebit: async (...a: Parameters<typeof m.reversePlatformTransactionAndDebit>) => {
    h.calls++
    const g = h.gates.shift(); if (g) { g.entered(); await g.wait }
    if (h.fenceSeen) h.fenceSeen.push(!!a[2]?.fence)
    const inner = a[2]?.fence
    if (inner && h.fenceGates.length) {                                // pause INSIDE the reversal transaction, after the fence passed, before any write
      const fg = h.fenceGates.shift()!
      let first = true
      a[2] = { ...a[2], fence: async rd => { await inner(rd); if (first) { first = false; fg.entered(); await fg.wait } } }
    }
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
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b3-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b3-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23b3-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 3 · resume_pending_loss', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let ROUTE: { POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let ids: (d: string, r: string) => { authorized: string; completed: string; superseded: string }
  let st: typeof import('@/lib/disputes/disputeLossResume')
  let applyLoss: typeof import('@/lib/disputes/paymentDisputes').applyDisputeLoss
  let LOCK = 0
  const saved = process.env.ADMIN_UIDS
  let n = 0
  let ts = 1_790_600_000
  const evt = () => `evt_b3_${P}_${++n}`
  const rid = () => `b3req_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b3-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/b3-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `b3-${P}-${++n}`, ev = `b3-ev-${P}`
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
  function body(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number, deducted?: number) {
    const status = eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.won') ? 'won' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: deducted ?? (status === 'lost' ? amount : 0), reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function hook(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': evt() }, body: raw }))).status
  }
  const resume = async (disputeId: string, b: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}/loss`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(b) }), { params: Promise.resolve({ disputeId }) })
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const req = (expected: number, o: Json = {}) => ({ action: 'resume_pending_loss', reason: 'Razorpay stopped retrying; the Dashboard shows this loss.', requestId: rid(), dashboardVerified: true, expectedReversalNetPaise: expected, ...o })
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const auditsOf = async (id: string) => (await db.collection('adminAuditLogs').where('entityId', '==', id).get()).docs.filter(d => String(d.get('action')).startsWith('dispute.loss_resume'))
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
  const recon = async () => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    const r = await readReconciliation(all.range)
    return { mismatch: r.exceptions.filter(x => x.kind === 'dispute_loss_summary_mismatch').map(x => x.record.id), pending: r.exceptions.filter(x => x.kind === 'dispute_loss_pending').map(x => x.record.id) }
  }
  /** a PENDING loss exactly as production leaves it: a signed LOST arrived, its reversal failed transiently, no retry came */
  async function pendingLoss(tag: string, net: number, o: { release?: boolean } = {}) {
    const uid = await organizer(tag)
    const a = await paid(uid, net, o)
    const id = `disp_b3_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, net))
    h.failReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('completed')
    return { uid, a, id }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    ROUTE = await import('@/app/api/admin/disputes/[disputeId]/loss/route') as never
    st = await import('@/lib/disputes/disputeLossResume'); ids = st.resumeAuditIds
    applyLoss = (await import('@/lib/disputes/paymentDisputes')).applyDisputeLoss
    LOCK = (await import('@/lib/disputes/disputeLossResumeRules')).RESUME_LOCK_MS
  }, T)
  beforeEach(() => { h.admin = SUPER; h.who = ''; h.gates = []; h.fenceGates = []; h.fenceSeen = null; process.env.ADMIN_UIDS = SUPER })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  it('R1 · [1,2,3,24,25,26] a pending loss resumes: ONE reversal, the exact debit, both audit facts, no Communication Wallet change, reconciliation clean', async () => {
    const { uid, a, id } = await pendingLoss('r1', 10_000)
    expect((await recon()).pending).toContain(id)
    const before = await footprint(uid), r0 = h.reversals
    const r1 = req(10_000, { evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/x' })
    const r = await resume(id, r1)
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.cache).toBe('no-store')
    expect(r.body).toEqual({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 10_000, debitKnown: true })
    expect(h.reversals).toBe(r0 + 1)
    const d = await dispute(id)
    expect(d).toMatchObject({ lossApplied: true, holdActive: false, loss: { reversed: true, debitedPaise: 10_000, insolvent: false }, lossResume: { generation: 1, requestId: r1.requestId, state: 'completed', outcome: 'reversal_completed', ptxId: a.ptxId, claimGeneration: 1, completedGeneration: 1, reversalAttribution: 'unknown', previous: null, takeover: false } })
    const after = await footprint(uid)
    expect(after.balances[1]).toBe((before.balances[1] as number) - 10_000)                               // available debited by the reversed net
    expect(after.rows.find(x => x[0] === a.ptxId)?.[1]).toBe('disputed')
    expect([after.comms, after.commsTx]).toEqual([before.comms, before.commsTx])
    const auth = (await db.doc(`adminAuditLogs/${ids(id, r1.requestId as string).authorized}`).get()).data()!
    expect(auth).toMatchObject({ adminUid: SUPER, action: 'dispute.loss_resume_authorized', entityType: 'dispute', entityId: id, reason: r1.reason, before: { status: 'lost', lossApplied: false, rowStatus: 'completed' },
      metadata: expect.objectContaining({ requestId: r1.requestId, generation: 1, previousRequestId: null, previousGeneration: null, takeover: false, ptxId: a.ptxId, dashboardVerified: true, dashboardVerifiedBy: SUPER, evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/x', expectedReversalNetPaise: 10_000, lostEvidence: expect.objectContaining({ amountPaise: 10_000, entityStatus: 'lost', deliveryKeys: expect.any(Array) }) }) })
    expect((auth.metadata.lostEvidence.deliveryKeys as string[]).length).toBeGreaterThan(0)
    const done = (await db.doc(`adminAuditLogs/${ids(id, r1.requestId as string).completed}`).get()).data()!
    expect(done).toMatchObject({ action: 'dispute.loss_resume_completed', metadata: expect.objectContaining({ outcome: 'reversal_completed', path: 'reversal', generation: 1, authoritative: true, superseded: false, moneyStepRan: true, reversalAttribution: 'unknown', initiatedReversal: null, initiatorKnown: false, recoveredCommittedReversal: false, debitedPaise: 10_000, authorizedAtMs: expect.any(Number), executingAtMs: expect.any(Number) }) })
    const rc = await recon(); expect(rc.pending).not.toContain(id); expect(rc.mismatch).not.toContain(id)
  }, T)

  it('R2 · [3,4] a shortfall becomes the existing dispute clawback; a payout request the debit leaves unbacked goes to the existing payout review', async () => {
    // the payout request exists BEFORE the dispute (an open dispute's reservation would rightly refuse it afterwards)
    const uid = await organizer('r2')
    const a = await paid(uid, 12_000)
    h.who = uid
    const { POST } = await import('@/app/api/organizer/settlements/route')
    const pr = await POST(new NextRequest('http://localhost/api/organizer/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify({ amountPaise: 5_000 }) }))
    h.who = ''
    expect(pr.status).toBe(201)
    const id = `disp_b3pr_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 12_000))
    h.failReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, 12_000))).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    const r = await resume(id, req(12_000))
    expect(r.body).toMatchObject({ ok: true, outcome: 'reversal_completed', debitedPaise: 12_000 })
    const reqs = (await db.collection('settlementRequests').where('organizerUid', '==', uid).get()).docs
    expect(reqs.some(d => d.get('payoutReview.status') === 'open')).toBe(true)
    // shortfall: another organizer whose released net was mostly paid out
    const { uid: u2, id: id2 } = await pendingLoss('r2b', 9_000)
    await db.doc(`organizerRevenueWallets/${u2}`).update({ availablePaise: 2_500 })
    const r2 = await resume(id2, req(9_000))
    expect(r2.body).toMatchObject({ ok: true, outcome: 'reversal_completed', debitedPaise: 2_500, debitKnown: true })
    const claws = (await db.collection('walletClawbacks').where('organizerUid', '==', u2).get()).docs
    expect(claws.map(c => [c.get('reason'), c.get('reversalAmountPaise'), c.get('recoveredAmountPaise'), c.get('outstandingAmountPaise')])).toEqual([['dispute', 9_000, 2_500, 6_500]])
    expect(await dispute(id2)).toMatchObject({ loss: { insolvent: true, debitedPaise: 2_500 } })
    void a
  }, T)

  it('R3 · [5,6,15,16] Super Admin only; attestation required; no client identity / amounts; a stale expected amount is refused — nothing written', async () => {
    const { uid, id } = await pendingLoss('r3', 6_000)
    const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
    for (const auth of ['Bearer as:someone', `Bearer as:${uid}`, 'Bearer as:p23b3-legacy']) expect((await resume(id, req(6_000), auth)).status, auth).toBe(403)
    expect(await resume(id, req(6_000, { dashboardVerified: false }))).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    expect(await resume(id, req(6_000, { ptxId: 'ptx_elsewhere' }))).toMatchObject({ status: 400, body: { code: 'UNEXPECTED_FIELD' } })
    expect(await resume(id, req(6_000, { amountPaise: 1 }))).toMatchObject({ status: 400, body: { code: 'UNEXPECTED_FIELD' } })
    const stale = await resume(id, req(5_999))
    expect(stale.status).toBe(409)
    expect((stale.body.blockers as Array<{ code: string }>).map(b => b.code)).toEqual(['expected_amount_mismatch'])
    expect(await dispute(id)).toEqual(d0); expect(await footprint(uid)).toEqual(f0); expect(h.calls).toBe(c0); expect(await auditsOf(id)).toHaveLength(0)
  }, T)

  it('R4 · [7,8,9,10,11,12,13,14] every ineligible state is refused BY NAME with nothing written and no reversal call', async () => {
    const blocked = async (id: string, uid: string, expected: number, code: string) => {
      const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
      const r = await resume(id, req(expected))
      expect(r.status, `${code} ${JSON.stringify(r.body)}`).toBe(409)
      expect((r.body.blockers as Array<{ code: string }>).map(b => b.code), code).toContain(code)
      expect(await dispute(id), code).toEqual(d0); expect(await footprint(uid), code).toEqual(f0); expect(h.calls, code).toBe(c0); expect(await auditsOf(id), code).toHaveLength(0)
    }
    { const { uid, id } = await pendingLoss('r4a', 4_000); await db.doc(`paymentDisputes/${id}`).update({ 'events.payment_dispute_lost': (await import('firebase-admin/firestore')).FieldValue.delete() }); await blocked(id, uid, 4_000, 'lost_evidence_missing') }
    { const { uid, a, id } = await pendingLoss('r4b', 4_000); await db.doc(`paymentIntents/${a.orderId}`).update({ paymentId: 'pay_other' }); await blocked(id, uid, 4_000, 'identity_mismatch') }
    { const { uid, a, id } = await pendingLoss('r4c', 4_000); await hook(body('payment.dispute.lost', a, id, 4_000, 1_000)); await blocked(id, uid, 4_000, 'unresolved_reason:lost_amount_changed') }
    { const { uid, id } = await pendingLoss('r4d', 4_000); await db.doc(`paymentDisputes/${id}`).update({ amountPaise: 2_000, 'events.payment_dispute_lost.amountPaise': 2_000 }); await blocked(id, uid, 4_000, 'partial_or_mismatched_dispute_amount') }
    { const { uid, a, id } = await pendingLoss('r4e', 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ manualRefund: { reversedNetPaise: 1 } }); await blocked(id, uid, 4_000, 'manual_refund_present') }
    { const { uid, a, id } = await pendingLoss('r4f', 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'refunded' }); await blocked(id, uid, 4_000, 'row_not_completed') }
    { const uid = await organizer('r4g'); const a = await paid(uid, 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ releaseStatus: 'mystery' })
      const id = `disp_b3g_${P}_${++n}`; await hook(body('payment.dispute.created', a, id, 4_000)); await hook(body('payment.dispute.lost', a, id, 4_000))
      await db.doc(`platformTransactions/${a.ptxId}`).update({ releaseStatus: 'released' }); await blocked(id, uid, 4_000, 'loss_error_present') }
    { const { uid, a, id } = await pendingLoss('r4h', 4_000)
      await db.doc(`paymentDisputes/disp_b3x_${P}_${++n}`).set({ status: 'lost', lossApplied: true, ptxId: a.ptxId, organizerUid: uid }); await blocked(id, uid, 4_000, 'attribution_ambiguous') }
  }, T)

  it('R5 · [17,18] the same request replays its stored result (no second reversal, no new audit); a reused requestId with another input is refused', async () => {
    const { uid, id } = await pendingLoss('r5', 7_000)
    const r1 = req(7_000)
    expect((await resume(id, r1)).body).toMatchObject({ ok: true, outcome: 'reversal_completed' })
    const f1 = await footprint(uid), d1 = await dispute(id), r0 = h.reversals, c0 = h.calls
    expect((await resume(id, r1)).body).toEqual({ ok: true, replayed: true, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 7_000, debitKnown: true })
    expect(h.reversals).toBe(r0); expect(h.calls).toBe(c0)
    expect(await footprint(uid)).toEqual(f1); expect(await dispute(id)).toEqual(d1); expect(await auditsOf(id)).toHaveLength(2)
    for (const changed of [{ reason: 'Another reason for the same request.' }, { expectedReversalNetPaise: 6_999 }, { evidenceUrl: 'https://x.test/e' }])
      expect(await resume(id, { ...r1, ...changed }), JSON.stringify(changed)).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(await auditsOf(id)).toHaveLength(2)
  }, T)

  it('R6 · [19] concurrent admin requests (different and identical requestIds): exactly ONE reversal, one completed outcome per request', async () => {
    const { id } = await pendingLoss('r6', 5_000)
    const r0 = h.reversals
    const rs = await Promise.all([resume(id, req(5_000)), resume(id, req(5_000)), resume(id, req(5_000))])
    expect(h.reversals).toBe(r0 + 1)
    expect(rs.filter(r => r.status === 200)).toHaveLength(1)
    for (const r of rs.filter(x => x.status !== 200)) expect((r.body.blockers as Array<{ code: string }>).map(b => b.code).some(c => ['another_resume_in_progress', 'loss_already_applied', 'row_not_completed'].includes(c)), JSON.stringify(r.body)).toBe(true)
    const { id: id2 } = await pendingLoss('r6b', 5_000)
    const same = req(5_000), r1 = h.reversals
    const rs2 = await Promise.all([resume(id2, same), resume(id2, same), resume(id2, same)])
    expect(rs2.map(r => r.status)).toEqual([200, 200, 200])
    expect(h.reversals).toBe(r1 + 1)
    expect((await auditsOf(id2)).map(d => d.get('action')).sort()).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_completed'])
  }, T)

  it('R7 · [20] an admin resume racing the real webhook: exactly ONE effective reversal', async () => {
    const { a, id } = await pendingLoss('r7', 6_000)
    const r0 = h.reversals
    const [adm, web] = await Promise.all([resume(id, req(6_000)), hook(body('payment.dispute.lost', a, id, 6_000))])
    expect(web).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, debitedPaise: 6_000 } })
    expect([200, 409]).toContain(adm.status)
  }, T)

  it('R8 · [21] a crash after authorization, before the reversal commits: the SAME request resumes and reverses once', async () => {
    const { id } = await pendingLoss('r8', 8_000)
    const r1 = req(8_000), r0 = h.reversals
    h.failReverse = true
    try { expect(await resume(id, r1)).toMatchObject({ status: 500, body: { code: 'RESUME_INTERRUPTED' } }) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ lossApplied: false, lossResume: { state: 'executing', requestId: r1.requestId, generation: 1, claimGeneration: 1 } })
    expect((await auditsOf(id)).map(d => d.get('action'))).toEqual(['dispute.loss_resume_authorized'])
    expect(await resume(id, req(8_000))).toMatchObject({ status: 409, body: { blockers: [expect.objectContaining({ code: 'another_resume_in_progress' })] } })   // another request is refused meanwhile
    const r = await resume(id, r1)
    expect(r.body).toMatchObject({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 8_000 })
    expect(h.reversals).toBe(r0 + 1)
  }, T)

  it('R9 · [22,26] a crash AFTER the reversal committed: the same request recovers through the D3 reconstruction — NO reversal call, no second debit', async () => {
    const { uid, a, id } = await pendingLoss('r9', 9_000)
    const r1 = req(9_000)
    h.crashAfterReverse = true
    try { expect((await resume(id, r1)).status).toBe(500) } finally { h.crashAfterReverse = false }
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('disputed')
    expect(await dispute(id)).toMatchObject({ lossApplied: false })
    const f1 = await footprint(uid), c0 = h.calls, r0 = h.reversals
    const r = await resume(id, r1)
    // this request's OWN earlier attempt claimed and may have committed it — or a concurrent caller did: UNKNOWN, never guessed
    expect(r.body).toEqual({ ok: true, replayed: false, outcome: 'recovered_committed_reversal', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 9_000, debitKnown: true })
    expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0)                                                 // the reversal was NOT called
    expect(await footprint(uid)).toEqual(f1)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { source: 'reconstructed', debitedPaise: 9_000, finalizedVia: 'super_admin', finalization: expect.objectContaining({ mode: 'resume_recovery', requestId: r1.requestId }) } })
    expect((await db.doc(`adminAuditLogs/${ids(id, r1.requestId as string).completed}`).get()).data()).toMatchObject({ metadata: expect.objectContaining({ path: 'finalize_only', recoveredCommittedReversal: true, moneyStepRan: false, reversalAttribution: 'unknown', initiatedReversal: null }) })
    const rc = await recon(); expect(rc.mismatch).not.toContain(id); expect(rc.pending).not.toContain(id)
  }, T)

  it('R10 · [23] a clawback recovered by a release before the recovery: the debit is recorded UNKNOWN (null), never guessed', async () => {
    const uid = await organizer('r10')
    const a = await paid(uid, 12_000)
    await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 2_000 })
    const id = `disp_b3k_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 12_000))
    h.failReverse = true
    try { await hook(body('payment.dispute.lost', a, id, 12_000)) } finally { h.failReverse = false }
    const r1 = req(12_000)
    h.crashAfterReverse = true
    try { expect((await resume(id, r1)).status).toBe(500) } finally { h.crashAfterReverse = false }
    await paid(uid, 4_000)                                                                                   // the release-time recovery touches the clawback
    const f1 = await footprint(uid), c0 = h.calls
    const r = await resume(id, r1)
    expect(r.body).toEqual({ ok: true, replayed: false, outcome: 'recovered_committed_reversal', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: null, debitKnown: false })
    expect(h.calls).toBe(c0); expect(await footprint(uid)).toEqual(f1)
  }, T)

  it('R11 · [12 + finalize parity] a row already reversed is NOT resumed (it is finalize_loss_summary\'s case); finalize still works unchanged', async () => {
    const { uid, a, id } = await pendingLoss('r11', 5_000)
    h.crashAfterReverse = true
    try { await hook(body('payment.dispute.lost', a, id, 5_000)) } finally { h.crashAfterReverse = false }
    const f0 = await footprint(uid), c0 = h.calls
    const r = await resume(id, req(5_000))
    expect(r.status).toBe(409); expect((r.body.blockers as Array<{ code: string }>).map(b => b.code)).toContain('row_not_completed')
    expect(h.calls).toBe(c0); expect(await footprint(uid)).toEqual(f0)
    expect((await resume(id, { action: 'finalize_loss_summary', reason: 'Finalize the committed reversal.', requestId: rid() })).body).toMatchObject({ ok: true, mode: 'unfinalized', debitedPaise: 5_000 })
  }, T)

  // ─────────────────────────── the FENCE (step 3 correction): takeover, stale requests, races ───────────────────────────
  const gate = () => { let entered!: () => void, release!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { release = r }); const g = { entered, wait }; h.gates.push(g); return { entered: e, release } }
  const inp = (id: string, b: Json) => ({ disputeId: id, reason: b.reason as string, requestId: b.requestId as string, dashboardVerified: true as const, expectedReversalNetPaise: b.expectedReversalNetPaise as number, evidenceUrl: null, adminUid: SUPER })
  /** the live lease is older than RESUME_LOCK_MS of server time (the emulator's clock is this machine's) */
  const expire = async (id: string, byMs = 60_000) => {
    const at = Timestamp.fromMillis(Date.now() - LOCK - byMs)
    await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.authorizedAt': at, ...((await dispute(id)).lossResume?.state === 'executing' ? { 'lossResume.executingAt': at } : {}) })
  }
  const lr = async (id: string) => (await dispute(id)).lossResume as Json
  const actions = async (id: string) => (await auditsOf(id)).map(d => d.get('action') as string).sort()
  /** the footprint differs from before by EXACTLY the one reversal of ptxId (available − net; row → disputed) — nothing else */
  const singleReversal = (before: Awaited<ReturnType<typeof footprint>>, after: Awaited<ReturnType<typeof footprint>>, ptxId: string, net: number) => {
    expect(after.balances[1]).toBe((before.balances[1] as number) - net)
    expect([after.balances[0], after.balances[2], after.balances[3]]).toEqual([before.balances[0], before.balances[2], before.balances[3]])
    expect([after.clawbacks, after.payouts, after.refunds, after.commsTx, after.comms]).toEqual([before.clawbacks, before.payouts, before.refunds, before.commsTx, before.comms])
    expect(after.rows.find(x => x[0] === ptxId)?.[1]).toBe('disputed')
    expect(after.rows.map(x => [x[0], x[2]])).toEqual(before.rows.map(x => [x[0], x[2]]))
    expect(after.rows.filter(x => x[0] !== ptxId)).toEqual(before.rows.filter(x => x[0] !== ptxId))
  }
  const supersededOf = async (id: string, b: Json) => (await db.doc(`adminAuditLogs/${ids(id, b.requestId as string).superseded}`).get()).data()

  it('T1 · A paused IN stage B; its lease expires; B takes over (generation 2); A resumes: the fence rejects A\'s reversal, B makes the one reversal and the one authoritative completion', async () => {
    const { uid, a, id } = await pendingLoss('t1', 10_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const rA = req(10_000), gA = gate()
    const pA = resume(id, rA)
    await gA.entered
    expect(await lr(id)).toMatchObject({ generation: 1, requestId: rA.requestId, state: 'executing', claimGeneration: 1 })
    expect(await resume(id, req(10_000))).toMatchObject({ status: 409, body: { blockers: [expect.objectContaining({ code: 'another_resume_in_progress' })] } })   // live lease
    await expire(id)
    const rB = req(10_000), gB = gate()
    const pB = resume(id, rB)
    await gB.entered
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: rB.requestId, state: 'executing', claimGeneration: 2, takeover: true, previous: { requestId: rA.requestId, generation: 1, state: 'executing' } })
    expect((await db.doc(`adminAuditLogs/${ids(id, rB.requestId as string).authorized}`).get()).get('metadata')).toMatchObject({ generation: 2, previousRequestId: rA.requestId, previousGeneration: 1, previousState: 'executing', takeover: true, takeoverRecovery: false })
    gA.release()
    const resA = await pA                                                                                     // A's reversal is rejected by the fence INSIDE its transaction
    expect(resA).toMatchObject({ status: 409, body: { code: 'SUPERSEDED', outcome: 'superseded' } })
    expect(h.reversals).toBe(r0)                                                                              // A reversed NOTHING
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('completed')
    expect(await footprint(uid)).toEqual(f0)
    expect(await dispute(id)).not.toHaveProperty('lossError')
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: rB.requestId, state: 'executing' })        // A released nothing, overwrote nothing
    expect(await supersededOf(id, rA)).toMatchObject({ action: 'dispute.loss_resume_superseded', metadata: expect.objectContaining({ generation: 1, stage: 'complete', superseded: true, authoritative: false, moneyStepRan: true, executionFenced: 'superseded', reversalAttribution: 'superseded', initiatedReversal: null, currentOwner: { requestId: rB.requestId, generation: 2, state: 'executing' }, observed: expect.objectContaining({ lossApplied: false, rowStatus: 'completed' }) }) })
    gB.release()
    const resB = await pB                                                                                     // the current generation makes the ONE reversal
    expect(resB.body).toEqual({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 2, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 10_000, debitKnown: true })
    expect(h.reversals).toBe(r0 + 1)
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: rB.requestId, state: 'completed', completedGeneration: 2, outcome: 'reversal_completed' })
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    singleReversal(f0, await footprint(uid), a.ptxId, 10_000)
    expect((await resume(id, rA)).body).toMatchObject({ code: 'SUPERSEDED', replayed: true })                 // A's retry replays its own end
  }, T)

  it('T2 · A paused AFTER its money moved, before completion; B takes over and completes (recovery only); A\'s completion is fenced', async () => {
    const { uid, a, id } = await pendingLoss('t2', 9_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const bA = req(9_000), A = inp(id, bA)
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(JSON.stringify(au))
    const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error(JSON.stringify(cl))
    expect(cl.claim.path).toBe('reversal')
    await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })                   // A's stage B (the canonical path, fenced)
    expect(h.reversals).toBe(r0 + 1)
    await expire(id)
    const c0 = h.calls
    const bB = req(9_000)
    const resB = await resume(id, bB)
    expect(resB.body).toEqual({ ok: true, replayed: false, outcome: 'already_applied', generation: 2, reversalAttribution: 'observed_other_path', initiatedReversal: false, debitedPaise: 9_000, debitKnown: true })
    expect(h.calls).toBe(c0)                                                                                 // the takeover never reached the reversal
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: bB.requestId, state: 'completed', takeover: true, takeoverRecovery: true, previous: { requestId: bA.requestId, generation: 1, state: 'executing' } })
    const resA = await st.completeResume(A, au.ticket, cl.claim, false)
    expect(resA).toMatchObject({ ok: false, status: 409, code: 'SUPERSEDED' })
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: bB.requestId, state: 'completed', outcome: 'already_applied' })
    expect((await resume(id, bA)).body).toMatchObject({ code: 'SUPERSEDED', replayed: true })
    expect(h.reversals).toBe(r0 + 1)
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    singleReversal(f0, await footprint(uid), a.ptxId, 9_000)
  }, T)

  it('T3 · B completes (and makes the reversal) before A\'s stage C: A\'s late reversal is a no-op, its completion fenced', async () => {
    const { uid, a, id } = await pendingLoss('t3', 7_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const rA = req(7_000), gA = gate()
    const pA = resume(id, rA)
    await gA.entered
    await expire(id)
    const rB = req(7_000)
    expect((await resume(id, rB)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2, reversalAttribution: 'unknown' })
    expect(h.reversals).toBe(r0 + 1)
    const done = await lr(id)
    gA.release()
    expect(await pA).toMatchObject({ status: 409, body: { code: 'SUPERSEDED' } })
    expect(h.reversals).toBe(r0 + 1)
    expect(await lr(id)).toEqual(done)                                                                       // no stale overwrite
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    singleReversal(f0, await footprint(uid), a.ptxId, 7_000)
  }, T)

  it('T4 · A completes before any takeover: B is refused (even long after) and writes nothing', async () => {
    const { uid, a, id } = await pendingLoss('t4', 6_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const rA = req(6_000)
    expect((await resume(id, rA)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })
    await expire(id, 3_600_000)                                                                              // a terminal record has no lease to take over
    const d0 = await dispute(id), c0 = h.calls
    const rB = await resume(id, req(6_000))
    expect(rB.status).toBe(409)
    expect((rB.body.blockers as Array<{ code: string }>).map(b => b.code)).toEqual(expect.arrayContaining(['loss_already_applied', 'row_not_completed']))
    expect(await dispute(id)).toEqual(d0); expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1)
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_completed'])
    singleReversal(f0, await footprint(uid), a.ptxId, 6_000)
  }, T)

  it('T5 · the stale and the current owner\'s completion transactions run CONCURRENTLY: exactly one authoritative completion', async () => {
    const { uid, a, id } = await pendingLoss('t5', 8_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const bA = req(8_000), A = inp(id, bA)
    const auA = await st.authorizeResume(A); if (auA.kind !== 'proceed') throw new Error('A')
    const clA = await st.claimResume(A, auA.ticket); if (clA.kind !== 'proceed') throw new Error('A claim')
    await applyLoss(id, auA.ticket.ptxId, { fence: st.resumeExecutionFence(A, auA.ticket) })
    await expire(id)
    const bB = req(8_000), B = inp(id, bB)
    const auB = await st.authorizeResume(B); if (auB.kind !== 'proceed') throw new Error(JSON.stringify(auB))
    expect(auB.ticket.generation).toBe(2)
    const clB = await st.claimResume(B, auB.ticket); if (clB.kind !== 'proceed') throw new Error('B claim')
    expect(clB.claim).toEqual({ path: 'already_applied', blockers: [], priorClaim: false })
    const [ra, rb1, rb2] = await Promise.all([st.completeResume(A, auA.ticket, clA.claim, false), st.completeResume(B, auB.ticket, clB.claim, false), st.completeResume(B, auB.ticket, clB.claim, false)])
    expect(ra).toMatchObject({ ok: false, code: 'SUPERSEDED' })
    expect([rb1, rb2].map(r => r.ok && r.outcome)).toEqual(['already_applied', 'already_applied'])
    expect([rb1, rb2].filter(r => r.ok && r.replayed)).toHaveLength(1)                                     // the same owner twice: one writes, one replays
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: bB.requestId, state: 'completed', completedGeneration: 2 })
    expect(h.reversals).toBe(r0 + 1)
    singleReversal(f0, await footprint(uid), a.ptxId, 8_000)
  }, T)

  it('T6 · a same-request retry after a takeover is SUPERSEDED: no money, no owner change, no lock release; a changed retry is REQUEST_ID_REUSED', async () => {
    const { uid, a, id } = await pendingLoss('t6', 5_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const bA = req(5_000), A = inp(id, bA)
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('A')
    const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error('A claim')            // A crashes before the money
    await expire(id)
    const bB = req(5_000), B = inp(id, bB)
    const auB = await st.authorizeResume(B); if (auB.kind !== 'proceed') throw new Error('B')
    const held = await lr(id), c0 = h.calls
    expect(held).toMatchObject({ generation: 2, requestId: bB.requestId, state: 'authorized' })
    const retry = await resume(id, bA)
    expect(retry).toMatchObject({ status: 409, body: { code: 'SUPERSEDED', outcome: 'superseded', replayed: false } })
    expect(h.calls).toBe(c0); expect(await lr(id)).toEqual(held)                                            // B's live lease untouched
    expect(await supersededOf(id, bA)).toMatchObject({ metadata: expect.objectContaining({ stage: 'retry', generation: 1, moneyStepRan: false, currentOwner: { requestId: bB.requestId, generation: 2, state: 'authorized' } }) })
    expect((await resume(id, bA)).body).toMatchObject({ code: 'SUPERSEDED', replayed: true })
    expect(await resume(id, { ...bA, reason: 'A different reason for the same requestId.' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(await st.claimResume(A, au.ticket)).toMatchObject({ kind: 'done', result: { code: 'SUPERSEDED', replayed: true } })
    const clB = await st.claimResume(B, auB.ticket); if (clB.kind !== 'proceed') throw new Error('B claim')
    await applyLoss(id, auB.ticket.ptxId, { fence: st.resumeExecutionFence(B, auB.ticket) })
    expect(await st.completeResume(B, auB.ticket, clB.claim, false)).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2 })
    expect(h.reversals).toBe(r0 + 1)
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    singleReversal(f0, await footprint(uid), a.ptxId, 5_000)
  }, T)

  it('T7 · A and B both gated in stage B while a REAL webhook LOST arrives: the webhook\'s reversal is the only one; attribution UNKNOWN, never claimed', async () => {
    const { uid, a, id } = await pendingLoss('t7', 6_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const rA = req(6_000), gA = gate(); const pA = resume(id, rA); await gA.entered
    await expire(id)
    const rB = req(6_000), gB = gate(); const pB = resume(id, rB); await gB.entered
    expect(await hook(body('payment.dispute.lost', a, id, 6_000))).toBe(200)                                 // no gate left: the webhook reverses
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, reversedByThisDelivery: true, debitedPaise: 6_000 } })
    gA.release(); gB.release()
    const [resA, resB] = await Promise.all([pA, pB])
    expect(resA).toMatchObject({ status: 409, body: { code: 'SUPERSEDED' } })
    expect(resB.body).toEqual({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 2, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 6_000, debitKnown: true })
    expect(h.reversals).toBe(r0 + 1)
    expect((await db.doc(`adminAuditLogs/${ids(id, rB.requestId as string).completed}`).get()).get('metadata')).toMatchObject({ reversalAttribution: 'unknown', initiatorKnown: false, initiatedReversal: null, authoritative: true })
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
    singleReversal(f0, await footprint(uid), a.ptxId, 6_000)
  }, T)

  it('T8 · A authorized; a WON — or a changed-amount LOST — arrives before the execution claim: ZERO reversals, a named refusal, the owner\'s record closed', async () => {
    for (const [tag, ev, code] of [['t8w', 'won', 'unresolved_reason'], ['t8c', 'lost_changed', 'unresolved_reason:lost_amount_changed']] as const) {
      const { uid, a, id } = await pendingLoss(tag, 4_000)
      const bA = req(4_000), A = inp(id, bA)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(tag)
      expect(await hook(ev === 'won' ? body('payment.dispute.won', a, id, 4_000) : body('payment.dispute.lost', a, id, 4_000, 1_000))).toBe(200)
      const f0 = await footprint(uid), c0 = h.calls, r0 = h.reversals
      const r = await resume(id, bA)                                                                          // the same request continues: claim → refused
      expect(r.status, tag).toBe(409)
      expect(r.body, tag).toMatchObject({ code: 'NOT_COMPLETED', outcome: 'not_completed' })
      const codes = (r.body.blockers as Array<{ code: string }>).map(b => b.code)
      expect(codes.some(c => c.startsWith(code) || (ev === 'won' && c === 'status_not_lost')), `${tag} ${codes}`).toBe(true)
      expect(h.calls, tag).toBe(c0); expect(h.reversals, tag).toBe(r0)
      expect(await footprint(uid), tag).toEqual(f0)
      expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status'), tag).toBe('completed')
      expect(await lr(id), tag).toMatchObject({ generation: 1, requestId: bA.requestId, state: 'not_completed', outcome: 'not_completed', reversalAttribution: 'none' })
      expect(await actions(id), tag).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_completed'])
      expect((await db.doc(`adminAuditLogs/${ids(id, bA.requestId as string).completed}`).get()).get('metadata'), tag).toMatchObject({ moneyStepRan: false, reversalAttribution: 'none', initiatedReversal: false, blockers: expect.any(Array) })
    }
  }, T)

  it('X1 · the lease boundary on SERVER time: just inside the lease → refused; just past it → takeover with generation + 1', async () => {
    const { id } = await pendingLoss('x1', 3_000)
    const bA = req(3_000), A = inp(id, bA)
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('A')
    await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.authorizedAt': Timestamp.fromMillis(Date.now() - LOCK + 30_000) })
    const d0 = await dispute(id)
    expect(await resume(id, req(3_000))).toMatchObject({ status: 409, body: { blockers: [expect.objectContaining({ code: 'another_resume_in_progress' })] } })
    expect(await dispute(id)).toEqual(d0)
    await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.authorizedAt': Timestamp.fromMillis(Date.now() - LOCK - 2_000) })
    const bB = req(3_000)
    expect((await resume(id, bB)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2 })
    expect(await st.claimResume(A, au.ticket)).toMatchObject({ kind: 'done', result: { code: 'SUPERSEDED' } })
    // a client-clock number in place of the server timestamp never proves expiry: fail closed
    const { id: id2 } = await pendingLoss('x1b', 3_000)
    expect((await st.authorizeResume(inp(id2, req(3_000)))).kind).toBe('proceed')
    await db.doc(`paymentDisputes/${id2}`).update({ 'lossResume.authorizedAt': Date.now() - 10 * LOCK })
    expect(await resume(id2, req(3_000))).toMatchObject({ status: 409, body: { blockers: [expect.objectContaining({ code: 'resume_state_invalid' })] } })
  }, T)

  it('X2 · malformed or missing generation: every stage fails CLOSED — no money, no lossResume write, a named 409', async () => {
    for (const bad of ['x', -1, 1.5, 0, null, '__missing__'] as const) {
      const { uid, id } = await pendingLoss(`x2${String(bad).replace(/\W/g, '')}`, 2_000)
      const bA = req(2_000), A = inp(id, bA)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(String(bad))
      const { FieldValue } = await import('firebase-admin/firestore')
      await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.generation': bad === '__missing__' ? FieldValue.delete() : bad })
      const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
      const nb = await resume(id, req(2_000))                                                                 // a NEW request
      expect(nb.status, String(bad)).toBe(409)
      expect((nb.body.blockers as Array<{ code: string }>).map(b => b.code), String(bad)).toContain('resume_state_invalid')
      expect(await resume(id, bA), String(bad)).toMatchObject({ status: 409, body: { code: 'RESUME_STATE_INVALID' } })   // the owner's retry
      expect(await st.completeResume(A, au.ticket, { path: 'reversal', blockers: [], priorClaim: true }, false), String(bad)).toMatchObject({ code: 'RESUME_STATE_INVALID', replayed: true })
      expect(await dispute(id), String(bad)).toEqual(d0); expect(await footprint(uid), String(bad)).toEqual(f0); expect(h.calls, String(bad)).toBe(c0)
      expect(await supersededOf(id, bA), String(bad)).toMatchObject({ metadata: expect.objectContaining({ fence: 'state_invalid', authoritative: false }) })
      expect(await actions(id), String(bad)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_superseded'])
    }
    // a pre-fence TERMINAL record (no generation) is not a live owner: a new request authorizes generation 1
    const { id } = await pendingLoss('x2legacy', 2_000)
    await db.doc(`paymentDisputes/${id}`).update({ lossResume: { requestId: 'legacy_req_1', state: 'not_completed' } })
    expect((await resume(id, req(2_000))).body).toMatchObject({ ok: true, generation: 1 })
    expect(await lr(id)).toMatchObject({ generation: 1, previous: { requestId: 'legacy_req_1', generation: 0, state: 'not_completed' } })
  }, T)


  // ─────────────────── the ATOMIC execution fence (inside the canonical reversal transaction) ───────────────────
  const fenceGate = () => { let entered!: () => void, release!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { release = r }); h.fenceGates.push({ entered, wait }); return { entered: e, release } }
  const pause = (ms: number) => new Promise(r => setTimeout(r, ms))
  const claws = async (uid: string) => (await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).docs.map(c => [c.get('reason'), c.get('reversalAmountPaise'), c.get('recoveredAmountPaise'), c.get('outstandingAmountPaise')])
  const rowStatus = async (ptxId: string) => (await db.doc(`platformTransactions/${ptxId}`).get()).get('status')
  /** A authorized + claimed (generation 1, executing), lease expired, B authorized + claimed (generation 2) — stage-driven */
  async function twoGenerations(id: string, net: number) {
    const bA = req(net), A = inp(id, bA)
    const auA = await st.authorizeResume(A); if (auA.kind !== 'proceed') throw new Error(JSON.stringify(auA))
    const clA = await st.claimResume(A, auA.ticket); if (clA.kind !== 'proceed' || clA.claim.path !== 'reversal') throw new Error(JSON.stringify(clA))
    await expire(id)
    const bB = req(net), B = inp(id, bB)
    const auB = await st.authorizeResume(B); if (auB.kind !== 'proceed') throw new Error(JSON.stringify(auB))
    const clB = await st.claimResume(B, auB.ticket); if (clB.kind !== 'proceed') throw new Error(JSON.stringify(clB))
    return { bA, A, auA, clA, bB, B, auB, clB }
  }
  const fenceOf = (A: ReturnType<typeof inp>, t: { generation: number; ptxId: string; fingerprint: string }) => ({ fence: st.resumeExecutionFence(A, t) })

  it('F1 · [1,7,9] a STALE generation reaches the money and is rejected INSIDE the reversal transaction: nothing written (sufficient and insufficient wallet)', async () => {
    for (const shortfall of [false, true]) {
      const tag = shortfall ? 'f1s' : 'f1'
      const { uid, a, id } = await pendingLoss(tag, 9_000)
      if (shortfall) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 3_000 })
      const g = await twoGenerations(id, 9_000)
      const f0 = await footprint(uid), d0 = await dispute(id), r0 = h.reversals, x0 = h.fencedRejections
      // A resumes after the takeover and calls the canonical reversal with ITS fence
      await expect(applyLoss(id, g.auA.ticket.ptxId, fenceOf(g.A, g.auA.ticket))).rejects.toThrow(/^EXECUTION_FENCED:superseded/)
      expect(h.fencedRejections, tag).toBe(x0 + 1); expect(h.reversals, tag).toBe(r0)
      expect(await footprint(uid), tag).toEqual(f0); expect(await dispute(id), tag).toEqual(d0)                  // no lossError, no transaction 3, no lossResume change
      expect(await rowStatus(a.ptxId), tag).toBe('completed')
      expect(await st.completeResume(g.A, g.auA.ticket, g.clA.claim, false, { kind: 'superseded', blockers: [] }), tag).toMatchObject({ ok: false, code: 'SUPERSEDED' })
      expect((await supersededOf(id, g.bA))?.metadata, tag).toMatchObject({ executionFenced: 'superseded', moneyStepRan: true, observed: expect.objectContaining({ lossApplied: false, rowStatus: 'completed' }), currentOwner: { requestId: g.bB.requestId, generation: 2, state: 'executing' } })
      // the current owner reverses exactly once
      await applyLoss(id, g.auB.ticket.ptxId, fenceOf(g.B, g.auB.ticket))
      const done = await st.completeResume(g.B, g.auB.ticket, g.clB.claim, false)
      expect(h.reversals, tag).toBe(r0 + 1)
      expect(await rowStatus(a.ptxId), tag).toBe('disputed')
      if (shortfall) {
        expect(done, tag).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2, debitedPaise: 3_000, debitKnown: true })
        expect(await claws(uid), tag).toEqual([['dispute', 9_000, 3_000, 6_000]])
        expect((await footprint(uid)).balances[1], tag).toBe(0)
      } else {
        expect(done, tag).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2, debitedPaise: 9_000 })
        singleReversal(f0, await footprint(uid), a.ptxId, 9_000)
      }
      expect(await lr(id), tag).toMatchObject({ generation: 2, requestId: g.bB.requestId, state: 'completed', completedGeneration: 2 })
      expect(await actions(id), tag).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
      expect(await dispute(id), tag).not.toHaveProperty('lossError')
    }
  }, T)

  it('F2 · [2] generation 1\'s FENCED reversal commits before the takeover: generation 2 does bookkeeping only (sufficient and insufficient wallet)', async () => {
    for (const shortfall of [false, true]) {
      const tag = shortfall ? 'f2s' : 'f2'
      const { uid, a, id } = await pendingLoss(tag, 8_000)
      if (shortfall) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 2_000 })
      const f0 = await footprint(uid), r0 = h.reversals
      const bA = req(8_000), A = inp(id, bA)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(tag)
      const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error(tag)
      await applyLoss(id, au.ticket.ptxId, fenceOf(A, au.ticket))                                             // passes the fence, commits
      expect(h.reversals, tag).toBe(r0 + 1)
      await expire(id)
      const c0 = h.calls
      const rB = await resume(id, req(8_000))
      expect(rB.body, tag).toMatchObject({ ok: true, outcome: 'already_applied', generation: 2, reversalAttribution: 'observed_other_path', initiatedReversal: false, debitedPaise: shortfall ? 2_000 : 8_000 })
      expect(h.calls, tag).toBe(c0); expect(h.reversals, tag).toBe(r0 + 1)
      expect(await st.completeResume(A, au.ticket, cl.claim, false), tag).toMatchObject({ code: 'SUPERSEDED' })
      if (shortfall) expect(await claws(uid), tag).toEqual([['dispute', 8_000, 2_000, 6_000]])
      else singleReversal(f0, await footprint(uid), a.ptxId, 8_000)
      expect(await dispute(id), tag).toMatchObject({ lossApplied: true, loss: { reversed: true, reversedByThisDelivery: true } })
    }
  }, T)

  it('F3 · [3] two generations call the fenced reversal CONCURRENTLY: exactly one reversal — the current generation\'s', async () => {
    const { uid, a, id } = await pendingLoss('f3', 7_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const g = await twoGenerations(id, 7_000)
    const [ra, rb] = await Promise.allSettled([applyLoss(id, a.ptxId, fenceOf(g.A, g.auA.ticket)), applyLoss(id, a.ptxId, fenceOf(g.B, g.auB.ticket))])
    expect(ra.status).toBe('rejected'); expect(String((ra as PromiseRejectedResult).reason?.message)).toMatch(/^EXECUTION_FENCED:superseded/)
    expect(rb.status).toBe('fulfilled')
    expect(h.reversals).toBe(r0 + 1)
    const [ca, cb] = await Promise.all([
      st.completeResume(g.A, g.auA.ticket, g.clA.claim, false, { kind: 'superseded', blockers: [] }),
      st.completeResume(g.B, g.auB.ticket, g.clB.claim, false),
    ])
    expect(ca).toMatchObject({ code: 'SUPERSEDED' }); expect(cb).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2 })
    singleReversal(f0, await footprint(uid), a.ptxId, 7_000)
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
  }, T)

  it('F3b · [3] a takeover attempted WHILE generation 1 is inside its fenced reversal transaction: Firestore serializes them — one reversal, never a stale admin write', async () => {
    const { uid, a, id } = await pendingLoss('f3b', 6_000)
    const f0 = await footprint(uid), r0 = h.reversals
    const bA = req(6_000), A = inp(id, bA)
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('A')
    const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error('A claim')
    await expire(id)                                                                                          // A's lease is expired BEFORE it enters the transaction
    const fg = fenceGate()
    const pA = applyLoss(id, a.ptxId, fenceOf(A, au.ticket)).then(() => 'committed', (e: Error) => e.message)
    await fg.entered                                                                                          // A has passed its fence; its transaction is open
    const bB = req(6_000), B = inp(id, bB)
    const pB = st.authorizeResume(B)
    await pause(500)
    fg.release()
    const [aOut, auB] = await Promise.all([pA, pB])
    expect(h.reversals).toBeLessThanOrEqual(r0 + 1)
    if (auB.kind !== 'proceed') throw new Error(JSON.stringify(auB))
    expect(auB.ticket.generation).toBe(2)
    const clB = await st.claimResume(B, auB.ticket); if (clB.kind !== 'proceed') throw new Error('B claim')
    if (aOut === 'committed') {
      // A's reversal won the serialization: B saw the reversed row — bookkeeping only
      expect(clB.claim.path === 'already_applied' || clB.claim.path === 'finalize_only').toBe(true)
    } else {
      // B's takeover won: A's transaction re-ran its fence and was rejected; B reverses
      expect(aOut).toMatch(/^EXECUTION_FENCED:superseded/)
      expect(clB.claim.path).toBe('reversal')
      await applyLoss(id, a.ptxId, fenceOf(B, auB.ticket))
    }
    expect(await st.completeResume(B, auB.ticket, clB.claim, false)).toMatchObject({ ok: true, generation: 2 })
    expect(await st.completeResume(A, au.ticket, cl.claim, false)).toMatchObject({ code: 'SUPERSEDED' })
    expect(h.reversals).toBe(r0 + 1)
    singleReversal(f0, await footprint(uid), a.ptxId, 6_000)
    expect(await lr(id)).toMatchObject({ generation: 2, requestId: bB.requestId, state: 'completed' })
    expect(await actions(id)).toEqual(['dispute.loss_resume_authorized', 'dispute.loss_resume_authorized', 'dispute.loss_resume_completed', 'dispute.loss_resume_superseded'])
  }, T)

  it('F4 · [4,10] a REAL webhook LOST arrives while the admin owner is inside its fenced reversal transaction: one reversal; the webhook passes no fence', async () => {
    const { uid, a, id } = await pendingLoss('f4', 5_000)
    const f0 = await footprint(uid), r0 = h.reversals
    h.fenceSeen = []
    const fg = fenceGate()
    const rA = req(5_000)
    const pA = resume(id, rA)
    await fg.entered
    const pW = hook(body('payment.dispute.lost', a, id, 5_000))
    await pause(500)
    fg.release()
    const [resA, web] = await Promise.all([pA, pW])
    expect(web).toBe(200)
    expect(resA.body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown' })
    expect(h.reversals).toBe(r0 + 1)
    expect(h.fenceSeen[0]).toBe(true)                                                                         // the admin call carried the fence
    expect(h.fenceSeen.slice(1).every(x => x === false)).toBe(true)                                           // the webhook's did not
    singleReversal(f0, await footprint(uid), a.ptxId, 5_000)
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { reversed: true, debitedPaise: 5_000 } })
    h.fenceSeen = null
  }, T)

  it('F5/F6 · [5,6] a WON — or a changed-amount LOST — commits between the execution claim and the reversal: the fence blocks it; the owner records not_completed', async () => {
    for (const [tag, ev] of [['f5', 'won'], ['f6', 'lost_changed']] as const) {
      const { uid, a, id } = await pendingLoss(tag, 4_000)
      const rA = req(4_000), g = gate()
      const pA = resume(id, rA)
      await g.entered                                                                                        // claimed (executing), about to reverse
      expect(await lr(id), tag).toMatchObject({ generation: 1, state: 'executing', claimGeneration: 1 })
      expect(await hook(ev === 'won' ? body('payment.dispute.won', a, id, 4_000) : body('payment.dispute.lost', a, id, 4_000, 1_000)), tag).toBe(200)
      const f0 = await footprint(uid), r0 = h.reversals, x0 = h.fencedRejections
      g.release()
      const r = await pA
      expect(r.status, tag).toBe(409)
      expect(r.body, tag).toMatchObject({ code: 'NOT_COMPLETED', outcome: 'not_completed' })
      const codes = (r.body.blockers as Array<{ code: string }>).map(b => b.code)
      expect(codes.some(c => c === 'status_not_lost' || c.startsWith('unresolved_reason:')), `${tag} ${codes}`).toBe(true)
      expect(h.fencedRejections, tag).toBe(x0 + 1); expect(h.reversals, tag).toBe(r0)
      expect(await rowStatus(a.ptxId), tag).toBe('completed')
      expect(await footprint(uid), tag).toEqual(f0)
      const d = await dispute(id)
      expect(d.lossApplied, tag).not.toBe(true); expect(d, tag).not.toHaveProperty('lossError'); expect(d, tag).not.toHaveProperty('loss')
      expect(d.lossResume, tag).toMatchObject({ generation: 1, requestId: rA.requestId, state: 'not_completed', reversalAttribution: 'none' })
      expect((await db.doc(`adminAuditLogs/${ids(id, rA.requestId as string).completed}`).get()).get('metadata'), tag).toMatchObject({ executionFenced: 'ineligible', moneyStepRan: true, reversalAttribution: 'none', initiatedReversal: false, authoritative: true })
    }
  }, T)

  it('F8 · [8] A\'s fenced reversal commits, A crashes before transaction 3; after expiry B recovers through D3 — no second debit (sufficient and insufficient wallet)', async () => {
    for (const shortfall of [false, true]) {
      const tag = shortfall ? 'f8s' : 'f8'
      const { uid, a, id } = await pendingLoss(tag, 10_000)
      if (shortfall) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 4_000 })
      const r0 = h.reversals
      const rA = req(10_000)
      h.crashAfterReverse = true
      try { expect((await resume(id, rA)).status, tag).toBe(500) } finally { h.crashAfterReverse = false }
      expect(h.reversals, tag).toBe(r0 + 1)
      expect(await rowStatus(a.ptxId), tag).toBe('disputed')
      expect(await dispute(id), tag).toMatchObject({ lossApplied: false, lossResume: { generation: 1, state: 'executing' } })
      const f1 = await footprint(uid), c0 = h.calls
      await expire(id)
      const rB = req(10_000)
      const r = await resume(id, rB)
      expect(r.body, tag).toEqual({ ok: true, replayed: false, outcome: 'recovered_committed_reversal', generation: 2, reversalAttribution: 'observed_other_path', initiatedReversal: false, debitedPaise: shortfall ? 4_000 : 10_000, debitKnown: true })
      expect(h.calls, tag).toBe(c0); expect(h.reversals, tag).toBe(r0 + 1)
      expect(await footprint(uid), tag).toEqual(f1)                                                           // no second debit
      if (shortfall) expect(await claws(uid), tag).toEqual([['dispute', 10_000, 4_000, 6_000]])
      expect(await dispute(id), tag).toMatchObject({ lossApplied: true, loss: { source: 'reconstructed', finalization: expect.objectContaining({ mode: 'resume_recovery', requestId: rB.requestId, generation: 2 }) } })
      expect((await resume(id, rA)).body, tag).toMatchObject({ code: 'SUPERSEDED' })
      const rc = await recon(); expect(rc.mismatch, tag).not.toContain(id); expect(rc.pending, tag).not.toContain(id)
    }
  }, T)

  it('F9 · [9] invalid or missing generation / fingerprint / requestId / claim on the admin path: the reversal transaction fails CLOSED — no write, no lossError', async () => {
    const { FieldValue } = await import('firebase-admin/firestore')
    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ['generation malformed', { 'lossResume.generation': 'x' }, /^EXECUTION_FENCED:state_invalid/],
      ['generation missing', { 'lossResume.generation': FieldValue.delete() }, /^EXECUTION_FENCED:state_invalid/],
      ['generation newer', { 'lossResume.generation': 2 }, /^EXECUTION_FENCED:superseded/],
      ['requestId changed', { 'lossResume.requestId': 'someone_else_1' }, /^EXECUTION_FENCED:superseded/],
      ['fingerprint changed', { 'lossResume.fingerprint': 'f'.repeat(64) }, /^EXECUTION_FENCED:state_invalid/],
      ['fingerprint missing', { 'lossResume.fingerprint': FieldValue.delete() }, /^EXECUTION_FENCED:state_invalid/],
      ['claim generation mismatch', { 'lossResume.claimGeneration': 7 }, /^EXECUTION_FENCED:claim_not_held/],
      ['not executing', { 'lossResume.state': 'authorized' }, /^EXECUTION_FENCED:claim_not_held/],
    ]
    for (const [label, corrupt, expected] of cases) {
      const { uid, a, id } = await pendingLoss(`f9${label.replace(/\W/g, '').slice(0, 10)}`, 3_000)
      const A = inp(id, req(3_000))
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(label)
      const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error(label)
      await db.doc(`paymentDisputes/${id}`).update(corrupt)
      const d0 = await dispute(id), f0 = await footprint(uid), r0 = h.reversals
      await expect(applyLoss(id, a.ptxId, fenceOf(A, au.ticket)), label).rejects.toThrow(expected)
      expect(await dispute(id), label).toEqual(d0); expect(await footprint(uid), label).toEqual(f0); expect(h.reversals, label).toBe(r0)
      expect(await rowStatus(a.ptxId), label).toBe('completed')
      expect(d0, label).not.toHaveProperty('lossError')
    }
    // a forged fence ticket (wrong fingerprint / generation) for an otherwise valid owner also fails closed
    const { a, id } = await pendingLoss('f9ticket', 3_000)
    const A = inp(id, req(3_000))
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('ticket')
    if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('ticket claim')
    for (const t of [{ ...au.ticket, fingerprint: 'e'.repeat(64) }, { ...au.ticket, generation: 9 }]) await expect(applyLoss(id, a.ptxId, fenceOf(A, t))).rejects.toThrow(/^EXECUTION_FENCED:(state_invalid|superseded)/)
    await expect(applyLoss(id, a.ptxId, fenceOf({ ...A, requestId: 'forged_req_1' }, au.ticket))).rejects.toThrow(/^EXECUTION_FENCED:state_invalid/)
    expect(await rowStatus(a.ptxId)).toBe('completed')
  }, T)

  it('F12 · [12] the canonical reversal WITHOUT a fence behaves exactly as before (a non-admin caller on a plain ledger row)', async () => {
    const uid = await organizer('f12')
    const a = await paid(uid, 2_500)
    const f0 = await footprint(uid)
    const { reversePlatformTransactionAndDebit } = await import('@/lib/firebase/firestore/platformTransactions')
    expect(await reversePlatformTransactionAndDebit(a.ptxId)).toEqual({ found: true, reversed: true, debited: 2_500, insolvent: false })
    expect(await reversePlatformTransactionAndDebit(a.ptxId)).toEqual({ found: true, reversed: false, debited: 0, insolvent: false })   // idempotent
    expect(await reversePlatformTransactionAndDebit('ptx_does_not_exist_f12')).toEqual({ found: false, reversed: false, debited: 0, insolvent: false })
    const f1 = await footprint(uid)
    expect(f1.balances[1]).toBe((f0.balances[1] as number) - 2_500)
    expect(f1.rows.find(x => x[0] === a.ptxId)?.[1]).toBe('refunded')
  }, T)

})
