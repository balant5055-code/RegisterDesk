// P2.3 · WS4-B step 4 — `confirm_full_loss` (S5) on REAL Firestore (emulator, private namespace) through the real route, the
// real webhook, the real fenced reversal, the real payout request route and the real release job. S5 is produced exactly as
// production does: a CLOSED event creates the record in review, then a clean signed LOST is recorded while in review.
// The confirmation must reverse exactly once through the one fenced pipeline, make the dispute 'lost' ONLY after the reversal
// is proven applied, and leave the dispute in review (with nothing written financially) on every refusal.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b4_emu'
const SUPER = 'p23b4-super'

type Gate = { entered: () => void; wait: Promise<void> }
const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23b4-super' as string | null, who: '', gates: [] as Gate[], fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b4', RAZORPAY_KEY_SECRET: 'b4', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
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
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b4-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b4-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23b4-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 4 · confirm_full_loss', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let FieldValue: typeof import('firebase-admin/firestore').FieldValue
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let ROUTE: { POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let st: typeof import('@/lib/disputes/disputeLossResume')
  let applyLoss: typeof import('@/lib/disputes/paymentDisputes').applyDisputeLoss
  let LOCK = 0
  const saved = process.env.ADMIN_UIDS
  let n = 0
  let ts = 1_790_700_000
  const evt = () => `evt_b4_${P}_${++n}`
  const rid = () => `b4req_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b4-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/b4-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number) {
    const id = `b4-${P}-${++n}`, ev = `b4-ev-${P}`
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
  const actions = async (id: string) => (await db.collection('adminAuditLogs').where('entityId', '==', id).get()).docs.map(d => d.get('action') as string).filter(a => a.startsWith('dispute.')).sort()
  const audit = async (id: string, kind: 'authorized' | 'completed' | 'superseded', requestId: string) => (await db.doc(`adminAuditLogs/${st.resumeAuditIds(id, requestId)[kind]}`).get()).data()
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
    const id = `disp_b4_${P}_${++n}`
    expect(await hook(body('payment.dispute.closed', a, id, net))).toBe(200)
    expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: net } } })
    expect(d.lossApplied).not.toBe(true)
    expect(await rowStatus(a.ptxId)).toBe('completed')
    return { uid, a, id }
  }
  const s5Expect = (d: Json, o: { requestId: string; generation: number; outcome?: string }) => expect(d).toMatchObject({
    status: 'lost', outcome: 'lost', lossApplied: true, holdActive: false, reviewOpen: false,
    reviewReasons: ['closed_without_outcome', 'lost_while_in_review'],                                       // history unchanged
    reviewResolution: { via: 'confirm_full_loss', requestId: o.requestId, generation: o.generation, resolvedReasons: ['closed_without_outcome', 'lost_while_in_review'], unresolvedReasons: [], reviewClosed: true, at: expect.anything() },
    adminConfirmation: { action: 'confirm_full_loss', adminUid: SUPER, requestId: o.requestId, generation: o.generation, dashboardVerified: true, lostDeliveryKeys: expect.arrayContaining([expect.any(String)]), confirmedAt: expect.anything(), ...(o.outcome ? { outcome: o.outcome } : {}) },
    lossResume: { generation: o.generation, requestId: o.requestId, action: 'confirm_full_loss', state: 'completed' },
  })
  /** a refusal / not-completed left the dispute exactly in review: no outcome, no closure, no confirmation */
  const stillInReview = (d: Json) => {
    expect(d.status).toBe('review'); expect(d.reviewOpen).toBe(true); expect(d.outcome).toBeUndefined()
    expect(d).not.toHaveProperty('adminConfirmation'); expect(d).not.toHaveProperty('reviewResolution')
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp, FieldValue } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    ROUTE = await import('@/app/api/admin/disputes/[disputeId]/loss/route') as never
    st = await import('@/lib/disputes/disputeLossResume')
    applyLoss = (await import('@/lib/disputes/paymentDisputes')).applyDisputeLoss
    LOCK = (await import('@/lib/disputes/disputeLossResumeRules')).RESUME_LOCK_MS
  }, T)
  beforeEach(() => { h.admin = SUPER; h.who = ''; h.gates = []; h.fenceSeen = null; process.env.ADMIN_UIDS = SUPER })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  it('C1 · S5 confirmed: ONE fenced reversal, exact debit, status lost only after it, review closed (history kept), confirmation recorded, WS4-A then not_in_review', async () => {
    const { uid, a, id } = await s5('c1', 10_000)
    const f0 = await footprint(uid), r0 = h.reversals
    h.fenceSeen = []
    const b = creq(10_000, { evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/x' })
    const r = await call(id, b)
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.cache).toBe('no-store')
    expect(r.body).toEqual({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 10_000, debitKnown: true })
    expect(h.reversals).toBe(r0 + 1); expect(h.fenceSeen).toEqual([true])
    const d = await dispute(id)
    s5Expect(d, { requestId: b.requestId as string, generation: 1, outcome: 'reversal_completed' })
    expect(d).toMatchObject({ loss: { reversed: true, debitedPaise: 10_000, insolvent: false, debitKnown: true }, adminConfirmation: { evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/x', expectedReversalNetPaise: 10_000, lostAmountPaise: 10_000 } })
    singleReversal(f0, await footprint(uid), a.ptxId, 10_000)
    expect(await actions(id)).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed'])
    expect(await audit(id, 'authorized', b.requestId as string)).toMatchObject({ adminUid: SUPER, entityType: 'dispute', reason: b.reason, before: { status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], rowStatus: 'completed' },
      metadata: expect.objectContaining({ action: 'confirm_full_loss', generation: 1, dashboardVerified: true, dashboardVerifiedBy: SUPER, expectedReversalNetPaise: 10_000, lostEvidence: expect.objectContaining({ amountPaise: 10_000, entityStatus: 'lost' }) }) })
    expect(await audit(id, 'completed', b.requestId as string)).toMatchObject({ action: 'dispute.full_loss_confirmed', after: { lossApplied: true, status: 'lost', reviewOpen: false }, metadata: expect.objectContaining({ action: 'confirm_full_loss', outcome: 'reversal_completed', confirmed: true, reviewClosed: true, authoritative: true }) })
    const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
    const ack = await acknowledgeDisputeReview({ disputeId: id, adminUid: SUPER, reason: 'acknowledge after confirm', requestId: rid() })
    expect(ack.ok).toBe(false)
    expect((ack as { blockers: Array<{ code: string }> }).blockers.map(x => x.code)).toContain('not_in_review')
  }, T)

  it('C2 · an under-funded wallet: the existing clawback and payout review — no duplicate debit or clawback', async () => {
    let h0 = 0
    const { uid, a, id } = await s5('c2', 12_000, { beforeDispute: async u => {
      h.who = u
      const { POST } = await import('@/app/api/organizer/settlements/route')
      const pr = await POST(new NextRequest('http://localhost/api/organizer/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify({ amountPaise: 5_000 }) }))
      h.who = ''
      expect(pr.status).toBe(201)
      h0 = 1
    } })
    expect(h0).toBe(1)
    await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 7_000 })
    const r0 = h.reversals
    const b = creq(12_000)
    const r = await call(id, b)
    expect(r.body).toMatchObject({ ok: true, outcome: 'reversal_completed', debitedPaise: 7_000, debitKnown: true })
    expect(h.reversals).toBe(r0 + 1)
    expect(await claws(uid)).toEqual([['dispute', 12_000, 7_000, 5_000]])
    expect((await db.collection('settlementRequests').where('organizerUid', '==', uid).get()).docs.some(x => x.get('payoutReview.status') === 'open')).toBe(true)
    s5Expect(await dispute(id), { requestId: b.requestId as string, generation: 1 })
    expect(await dispute(id)).toMatchObject({ loss: { insolvent: true, debitedPaise: 7_000 } })
    // a replay and a second confirmation never debit or claw back again
    const f1 = await footprint(uid)
    expect((await call(id, b)).body).toMatchObject({ ok: true, replayed: true })
    expect((await call(id, creq(12_000))).status).toBe(409)
    expect(await footprint(uid)).toEqual(f1); expect(h.reversals).toBe(r0 + 1)
    expect(await rowStatus(a.ptxId)).toBe('disputed')
  }, T)

  it('C3 · access and validation: only the Super Admin, attestation, reason, requestId, no unexpected fields, a stale expected amount — nothing written', async () => {
    const { uid, id } = await s5('c3', 6_000)
    const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
    h.admin = null
    expect((await call(id, creq(6_000), 'Bearer none')).status).toBe(403)                                     // unauthenticated
    h.admin = SUPER
    for (const auth of [`Bearer as:${uid}`, 'Bearer as:p23b4-legacy', 'Bearer as:someone']) expect((await call(id, creq(6_000), auth)).status, auth).toBe(403)
    expect(await call(id, creq(6_000, { dashboardVerified: false }))).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    expect(await call(id, creq(6_000, { reason: 'x' }))).toMatchObject({ status: 400, body: { field: 'reason' } })
    expect(await call(id, creq(6_000, { requestId: 'bad' }))).toMatchObject({ status: 400, body: { field: 'requestId' } })
    for (const k of ['ptxId', 'organizerUid', 'paymentId', 'amountPaise', 'status']) expect(await call(id, creq(6_000, { [k]: 'x' })), k).toMatchObject({ status: 400, body: { code: 'UNEXPECTED_FIELD' } })
    const stale = await call(id, creq(5_999))
    expect(stale.status).toBe(409); expect(stale.body.code).toBe('NOT_CONFIRMABLE')
    expect((stale.body.blockers as Array<{ code: string }>).map(x => x.code)).toEqual(['expected_amount_mismatch'])
    expect(await dispute(id)).toEqual(d0); expect(await footprint(uid)).toEqual(f0); expect(h.calls).toBe(c0); expect(await actions(id)).toEqual([])
    // the valid Super Admin succeeds afterwards
    expect((await call(id, creq(6_000))).body).toMatchObject({ ok: true, outcome: 'reversal_completed' })
  }, T)

  it('C4 · the strict blocker matrix: every S6–S10 / S12 state and any S5 lookalike is refused BY NAME, nothing written, no reversal call', async () => {
    const blocked = async (label: string, id: string, uid: string, expected: number, code: string) => {
      const d0 = await dispute(id), f0 = await footprint(uid), c0 = h.calls
      const r = await call(id, creq(expected))
      expect(r.status, `${label} ${JSON.stringify(r.body)}`).toBe(409)
      expect((r.body.blockers as Array<{ code: string }>).map(x => x.code), label).toContain(code)
      expect(await dispute(id), label).toEqual(d0); expect(await footprint(uid), label).toEqual(f0); expect(h.calls, label).toBe(c0)
      expect(await actions(id), label).toEqual([])
    }
    { const { uid, a, id } = await s5('c4a', 4_000); await db.doc(`paymentIntents/${a.orderId}`).update({ paymentId: 'pay_other' }); await blocked('identity', id, uid, 4_000, 'identity_mismatch') }
    { const { uid, a, id } = await s5('c4b', 4_000); await db.doc(`paymentIntents/${a.orderId}`).update({ gatewayRefundsPaise: { rfnd_1: 1_000 } }); await blocked('partial', id, uid, 4_000, 'partial_or_mismatched_dispute_amount') }
    { const { uid, a, id } = await s5('c4c', 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ manualRefund: { reversedNetPaise: 1 } }); await blocked('manual refund', id, uid, 4_000, 'manual_refund_present') }
    { const { uid, a, id } = await s5('c4d', 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'pending' }); await blocked('unknown state', id, uid, 4_000, 'row_not_completed') }
    { const { uid, a, id } = await s5('c4e', 4_000); await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'refunded' }); await blocked('reversed elsewhere', id, uid, 4_000, 'row_not_completed') }
    { const { uid, a, id } = await s5('c4f', 4_000); expect(await hook(body('payment.dispute.lost', a, id, 4_000, 1_000))).toBe(200); await blocked('changed amount', id, uid, 4_000, 'unresolved_reason:lost_amount_changed') }
    { const { uid, id } = await s5('c4g', 4_000); await db.doc(`paymentDisputes/${id}`).update({ lossError: 'REVERSAL_BUCKET_UNKNOWN:x' }); await blocked('lossError', id, uid, 4_000, 'loss_error_present') }
    { const { uid, a, id } = await s5('c4h', 4_000); await db.doc(`paymentDisputes/disp_b4x_${P}_${++n}`).set({ status: 'lost', lossApplied: true, ptxId: a.ptxId, organizerUid: uid }); await blocked('ambiguous', id, uid, 4_000, 'attribution_ambiguous') }
    { const { uid, a, id } = await s5('c4i', 4_000); expect(await hook(body('payment.dispute.won', a, id, 4_000))).toBe(200); await blocked('WON after LOST (in review)', id, uid, 4_000, 'contradictory_won_evidence') }
    { const { uid, id } = await s5('c4j', 4_000); await db.doc(`paymentDisputes/${id}`).update({ 'events.payment_dispute_lost': FieldValue.delete() }); await blocked('no signed LOST', id, uid, 4_000, 'lost_evidence_missing') }
    { const { uid, id } = await s5('c4k', 4_000); await db.doc(`paymentDisputes/${id}`).update({ reviewReasons: FieldValue.arrayRemove('lost_while_in_review') }); await blocked('no lost_while_in_review', id, uid, 4_000, 'lost_while_in_review_missing') }
    for (const extra of ['settlement_state_unknown', 'payment_intent_missing', 'won_while_in_review', 'lost_after_won', 'delivery_identity_conflict']) {
      const { uid, id } = await s5(`c4l${extra.slice(0, 6)}`, 4_000)
      await db.doc(`paymentDisputes/${id}`).update({ reviewReasons: FieldValue.arrayUnion(extra) })
      await blocked(`lookalike + ${extra}`, id, uid, 4_000, `unresolved_reason:${extra}`)
    }
    // LOST after WON (D1): the dispute stays 'won' — never confirmable
    { const uid = await organizer('c4m'); const a = await paid(uid, 4_000); const id = `disp_b4m_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 4_000)); await hook(body('payment.dispute.won', a, id, 4_000)); await hook(body('payment.dispute.lost', a, id, 4_000))
      expect((await dispute(id)).status).toBe('won'); await blocked('LOST after WON', id, uid, 4_000, 'status_not_review') }
    // an ordinary pending loss (S4, status lost) is resume's — never confirm's
    { const uid = await organizer('c4n'); const a = await paid(uid, 4_000); const id = `disp_b4n_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 4_000)); h.failReverse = true
      try { expect(await hook(body('payment.dispute.lost', a, id, 4_000))).toBe(500) } finally { h.failReverse = false }
      await blocked('S4 pending loss', id, uid, 4_000, 'status_not_review') }
  }, T)

  it('C4b · a reversal REFUSED by the canonical path (unknown bucket): recorded as before, the dispute stays in review, no confirmation', async () => {
    const { uid, a, id } = await s5('c4r', 4_000)
    await db.doc(`platformTransactions/${a.ptxId}`).update({ releaseStatus: 'mystery' })
    const f0 = await footprint(uid), r0 = h.reversals
    const b = creq(4_000)
    const r = await call(id, b)
    expect(r).toMatchObject({ status: 409, body: { code: 'LOSS_REVERSAL_REFUSED', outcome: 'refused' } })
    expect(h.reversals).toBe(r0); expect(await footprint(uid)).toEqual(f0)
    const d = await dispute(id)
    stillInReview(d)
    expect(String(d.lossError)).toMatch(/^REVERSAL_BUCKET_UNKNOWN/)                                          // the existing refusal record
    expect(await actions(id)).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.loss_resume_completed'])   // never full_loss_confirmed
    expect((await audit(id, 'completed', b.requestId as string))?.metadata).toMatchObject({ action: 'confirm_full_loss', outcome: 'refused', confirmed: false })
  }, T)

  it('C5 · fresh eligibility: a WON / changed LOST between the claim and the reversal, a manual or partial refund after authorization — ZERO reversals, no lossError, still in review', async () => {
    for (const [tag, ev] of [['c5w', 'won'], ['c5c', 'lost_changed'], ['c5m', 'manual'], ['c5p', 'partial']] as const) {
      const { uid, a, id } = await s5(tag, 5_000)
      const b = creq(5_000)
      const late = async () => {
        if (ev === 'won') expect(await hook(body('payment.dispute.won', a, id, 5_000))).toBe(200)
        else if (ev === 'lost_changed') expect(await hook(body('payment.dispute.lost', a, id, 5_000, 1_000))).toBe(200)
        else if (ev === 'manual') await db.doc(`platformTransactions/${a.ptxId}`).update({ manualRefund: { reversedNetPaise: 1 } })
        else await db.doc(`paymentIntents/${a.orderId}`).update({ gatewayRefundsPaise: { rfnd_late: 500 } })
      }
      let r: Awaited<ReturnType<typeof call>>
      const r0 = h.reversals, x0 = h.fencedRejections
      if (ev === 'won' || ev === 'lost_changed') {
        const g = gate(); const p = call(id, b); await g.entered                                             // claimed, about to reverse
        expect((await lr(id)).state, tag).toBe('executing')
        await late(); const f0 = await footprint(uid); g.release(); r = await p
        expect(h.fencedRejections, tag).toBe(x0 + 1)                                                         // refused INSIDE the reversal transaction
        expect(await footprint(uid), tag).toEqual(f0)
      } else {
        const A = inp(id, b)
        const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(tag)
        await late(); const f0 = await footprint(uid)
        r = await call(id, b)                                                                                // the same request continues: the claim refuses
        expect(await footprint(uid), tag).toEqual(f0)
      }
      expect(r.status, tag).toBe(409); expect(r.body, tag).toMatchObject({ code: 'NOT_COMPLETED', outcome: 'not_completed' })
      expect(h.reversals, tag).toBe(r0)
      expect(await rowStatus(a.ptxId), tag).toBe('completed')
      const d = await dispute(id)
      stillInReview(d); expect(d, tag).not.toHaveProperty('lossError'); expect(d.lossApplied, tag).not.toBe(true)
      expect(d.lossResume, tag).toMatchObject({ generation: 1, state: 'not_completed', action: 'confirm_full_loss' })
      expect(await actions(id), tag).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.loss_resume_completed'])
    }
  }, T)

  it('C6 · generation and crash recovery: stale generation fenced; crash before the reversal; after it (D3); after transaction 3 — exactly one reversal, lost only at completion', async () => {
    // (a) stale generation after takeover: A paused before its reversal, B takes over and confirms; A is fenced
    { const { uid, a, id } = await s5('c6a', 7_000); const f0 = await footprint(uid), r0 = h.reversals
      const bA = creq(7_000), gA = gate(); const pA = call(id, bA); await gA.entered
      await expire(id)
      const bB = creq(7_000)
      expect((await call(id, bB)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 2 })
      gA.release()
      expect(await pA).toMatchObject({ status: 409, body: { code: 'SUPERSEDED' } })
      expect(h.reversals).toBe(r0 + 1)
      s5Expect(await dispute(id), { requestId: bB.requestId as string, generation: 2 })
      expect((await audit(id, 'superseded', bA.requestId as string))?.metadata).toMatchObject({ action: 'confirm_full_loss', executionFenced: 'superseded', authoritative: false })
      singleReversal(f0, await footprint(uid), a.ptxId, 7_000)
      expect(await actions(id)).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed', 'dispute.loss_resume_superseded']) }
    // (b) crash BEFORE the reversal: still in review; the same request resumes and confirms once
    { const { uid, a, id } = await s5('c6b', 6_000); const f0 = await footprint(uid), r0 = h.reversals
      const b = creq(6_000)
      h.failReverse = true
      try { expect(await call(id, b)).toMatchObject({ status: 500, body: { code: 'RESUME_INTERRUPTED' } }) } finally { h.failReverse = false }
      stillInReview(await dispute(id)); expect((await lr(id)).state).toBe('executing')
      expect((await call(id, creq(6_000))).body).toMatchObject({ code: 'NOT_CONFIRMABLE', blockers: [expect.objectContaining({ code: 'another_resume_in_progress' })] })
      expect((await call(id, b)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })
      expect(h.reversals).toBe(r0 + 1); s5Expect(await dispute(id), { requestId: b.requestId as string, generation: 1 })
      singleReversal(f0, await footprint(uid), a.ptxId, 6_000) }
    // (c) crash AFTER the reversal, before transaction 3: still in review; a takeover recovers through D3 — no reversal call
    for (const shortfall of [false, true]) {
      const { uid, a, id } = await s5(shortfall ? 'c6cs' : 'c6c', 10_000)
      if (shortfall) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: 4_000 })
      const r0 = h.reversals
      h.crashAfterReverse = true
      try { expect((await call(id, creq(10_000))).status).toBe(500) } finally { h.crashAfterReverse = false }
      expect(h.reversals).toBe(r0 + 1); expect(await rowStatus(a.ptxId)).toBe('disputed')
      const mid = await dispute(id); stillInReview(mid); expect(mid.lossApplied).not.toBe(true)               // visible: review open, row reversed
      const f1 = await footprint(uid), c0 = h.calls
      await expire(id)
      const bB = creq(10_000)
      expect((await call(id, bB)).body).toEqual({ ok: true, replayed: false, outcome: 'recovered_committed_reversal', generation: 2, reversalAttribution: 'observed_other_path', initiatedReversal: false, debitedPaise: shortfall ? 4_000 : 10_000, debitKnown: true })
      expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1); expect(await footprint(uid)).toEqual(f1)
      const d = await dispute(id)
      s5Expect(d, { requestId: bB.requestId as string, generation: 2 })
      expect(d).toMatchObject({ loss: { source: 'reconstructed', finalization: expect.objectContaining({ mode: 'confirm_recovery', generation: 2 }) } })
      if (shortfall) expect(await claws(uid)).toEqual([['dispute', 10_000, 4_000, 6_000]])
    }
    // (d) crash AFTER transaction 3, before the completion: lossApplied but still review; the takeover completes the confirmation
    { const { uid, a, id } = await s5('c6d', 8_000); const f0 = await footprint(uid), r0 = h.reversals
      const bA = creq(8_000), A = inp(id, bA)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('A')
      const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error('A claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      const mid = await dispute(id); expect(mid.lossApplied).toBe(true); stillInReview(mid)
      await expire(id)
      const c0 = h.calls, bB = creq(8_000)
      expect((await call(id, bB)).body).toMatchObject({ ok: true, outcome: 'already_applied', generation: 2, reversalAttribution: 'observed_other_path' })
      expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1)
      s5Expect(await dispute(id), { requestId: bB.requestId as string, generation: 2 })
      expect(await st.completeResume(A, au.ticket, cl.claim, false)).toMatchObject({ code: 'SUPERSEDED' })
      s5Expect(await dispute(id), { requestId: bB.requestId as string, generation: 2 })                      // no stale overwrite
      singleReversal(f0, await footprint(uid), a.ptxId, 8_000) }
    // (e) crash after transaction 3: the SAME request's retry completes it
    { const { id } = await s5('c6e', 3_000)
      const b = creq(3_000), A = inp(id, b)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('e')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('e claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      expect((await call(id, b)).body).toMatchObject({ ok: true, outcome: 'already_applied', generation: 1 })
      s5Expect(await dispute(id), { requestId: b.requestId as string, generation: 1 }) }
  }, T)

  it('C7 · concurrency: concurrent confirms, confirm vs resume, confirm vs a webhook LOST redelivery, same-request duplicates', async () => {
    // concurrent different confirmations: one reversal, one success
    { const { uid, a, id } = await s5('c7a', 5_000); const f0 = await footprint(uid), r0 = h.reversals
      const rs = await Promise.all([call(id, creq(5_000)), call(id, creq(5_000)), call(id, creq(5_000))])
      expect(rs.filter(x => x.status === 200)).toHaveLength(1); expect(h.reversals).toBe(r0 + 1)
      for (const x of rs.filter(y => y.status !== 200)) expect((x.body.blockers as Array<{ code: string }>).map(b => b.code).some(c => ['another_resume_in_progress', 'loss_already_applied', 'row_not_completed', 'status_not_review'].includes(c)), JSON.stringify(x.body)).toBe(true)
      singleReversal(f0, await footprint(uid), a.ptxId, 5_000) }
    // confirm against resume on the same S5 dispute: resume is refused; they share one lease
    { const { id } = await s5('c7b', 5_000); const r0 = h.reversals
      const g = gate(); const p = call(id, creq(5_000)); await g.entered
      const rr = await call(id, rreq(5_000))
      expect(rr.status).toBe(409)
      expect((rr.body.blockers as Array<{ code: string }>).map(b => b.code)).toEqual(expect.arrayContaining(['status_not_lost', 'another_resume_in_progress']))
      g.release(); expect((await p).body).toMatchObject({ ok: true }); expect(h.reversals).toBe(r0 + 1) }
    // a webhook LOST redelivery DURING the confirmation: status is still review → evidence only, no independent reversal
    { const { uid, a, id } = await s5('c7c', 5_000); const f0 = await footprint(uid), r0 = h.reversals
      h.fenceSeen = []
      const g = gate(); const b = creq(5_000); const p = call(id, b); await g.entered
      expect(await hook(body('payment.dispute.lost', a, id, 5_000))).toBe(200)
      expect(h.reversals).toBe(r0); expect(h.fenceSeen).toEqual([])                                         // the webhook made NO reversal call (the admin call is still paused)
      expect((await dispute(id)).status).toBe('review')
      g.release(); expect((await p).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })
      expect(h.fenceSeen).toEqual([true])                                                                    // the only reversal call: the admin's, fenced
      expect(h.reversals).toBe(r0 + 1); s5Expect(await dispute(id), { requestId: b.requestId as string, generation: 1 })
      singleReversal(f0, await footprint(uid), a.ptxId, 5_000)
      // and AFTER the confirmation: a redelivery is a duplicate of an applied loss — nothing moves
      expect(await hook(body('payment.dispute.lost', a, id, 5_000))).toBe(200); expect(h.reversals).toBe(r0 + 1) }
    // the same request, concurrently: one reversal, one confirmation fact
    { const { id } = await s5('c7d', 5_000); const r0 = h.reversals, b = creq(5_000)
      const rs = await Promise.all([call(id, b), call(id, b), call(id, b)])
      expect(rs.map(x => x.status)).toEqual([200, 200, 200]); expect(h.reversals).toBe(r0 + 1)
      expect(await actions(id)).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed']) }
  }, T)

  it('C8 · idempotency: exact replay, conflicting replay, the same requestId across confirm and resume — never a second financial operation', async () => {
    const { uid, id } = await s5('c8', 7_000)
    const b = creq(7_000)
    expect((await call(id, b)).body).toMatchObject({ ok: true, replayed: false })
    const f1 = await footprint(uid), d1 = await dispute(id), r0 = h.reversals, c0 = h.calls
    expect((await call(id, b)).body).toEqual({ ok: true, replayed: true, outcome: 'reversal_completed', generation: 1, reversalAttribution: 'unknown', initiatedReversal: null, debitedPaise: 7_000, debitKnown: true })
    for (const changed of [{ reason: 'A different reason for the same requestId.' }, { expectedReversalNetPaise: 6_999 }, { evidenceUrl: 'https://x.test/e' }])
      expect(await call(id, { ...b, ...changed }), JSON.stringify(changed)).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(await call(id, { ...b, action: 'resume_pending_loss' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })   // same id, the other action
    expect(h.reversals).toBe(r0); expect(h.calls).toBe(c0); expect(await footprint(uid)).toEqual(f1); expect(await dispute(id)).toEqual(d1)
    expect(await actions(id)).toEqual(['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed'])
    // a resume requestId reused as a confirmation is a different request too
    const { id: id2 } = await s5('c8b', 7_000)
    const rb = rreq(7_000)
    expect((await call(id2, rb)).status).toBe(409)                                                          // resume refuses S5 (nothing authorized)
    expect((await call(id2, { ...rb, action: 'confirm_full_loss' })).body).toMatchObject({ ok: true })        // nothing was recorded under that id
  }, T)

  it('C9 · reconciliation after a confirmation: no dispute-loss, pending or hold finding remains for the dispute', async () => {
    const { id } = await s5('c9', 9_000)
    expect((await call(id, creq(9_000))).body).toMatchObject({ ok: true })
    const kinds = await recon(id)
    for (const k of ['dispute_loss_pending', 'dispute_loss_summary_mismatch', 'dispute_hold_missing', 'dispute_ledger_missing']) expect(kinds, k).not.toContain(k)
  }, T)
})
