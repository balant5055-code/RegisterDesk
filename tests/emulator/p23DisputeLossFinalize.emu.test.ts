// P2.3 · WS4-B step 2 — `finalize_loss_summary` on REAL Firestore (emulator, private namespace) through the real route
// (POST /api/admin/disputes/[disputeId]/loss). The committed-but-unfinalized state is produced exactly as in production:
// the REAL reversal commits, then the webhook "crashes" (test wrapper) before the summary. The action must record the
// reconstructed summary — exact, or explicitly unknown — and move NO money; every refusal must write nothing.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b2_emu'
const SUPER = 'p23b2-super'

const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23b2-super' as string | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b2', RAZORPAY_KEY_SECRET: 'b2', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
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
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b2-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b2-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23b2-legacy',
}))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 2 · finalize_loss_summary', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let ROUTE: { POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let auditIdFor: (d: string, r: string) => string
  const saved = process.env.ADMIN_UIDS
  let n = 0
  let ts = 1_790_500_000
  const evt = () => `evt_b2_${P}_${++n}`
  const rid = () => `b2req_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b2-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: 1, rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })
    await db.doc(`walletTransactions/b2-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    await db.doc(`settlementRequests/b2-${uid}`).set({ organizerUid: uid, status: 'paid', amountPaise: 1, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number, o: { release?: boolean } = {}) {
    const id = `b2-${P}-${++n}`, ev = `b2-ev-${P}`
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
    const status = eventType.endsWith('.lost') ? 'lost' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: status === 'lost' ? amount : 0, reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount, currency: 'INR', status: 'captured' } },
    } })
  }
  async function hook(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': evt() }, body: raw }))).status
  }
  const finalize = async (disputeId: string, b: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}/loss`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(b) }), { params: Promise.resolve({ disputeId }) })
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const req = (o: Json = {}) => ({ action: 'finalize_loss_summary', reason: 'Reversal committed; the webhook never retried.', requestId: rid(), ...o })
  const dispute = async (id: string) => (await db.doc(`paymentDisputes/${id}`).get()).data() as Json
  const audits = async (id: string) => (await db.collection('adminAuditLogs').where('entityId', '==', id).where('action', '==', 'dispute.loss_summary_finalized').get()).docs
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
  const mismatches = async () => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    const r = await readReconciliation(all.range)
    return Object.fromEntries(r.exceptions.filter(x => x.kind === 'dispute_loss_summary_mismatch').map(x => [x.record.id, x.severity]))
  }
  /** a dispute whose REAL reversal committed but whose summary was never finalized (the webhook crashed after the reversal) */
  async function committedUnfinalized(tag: string, net: number, o: { available?: number; release?: boolean } = {}) {
    const uid = await organizer(tag)
    const a = await paid(uid, net, { release: o.release })
    if (o.available !== undefined) await db.doc(`organizerRevenueWallets/${uid}`).update({ availablePaise: o.available })
    const id = `disp_b2_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, net))
    h.crashAfterReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.crashAfterReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    expect((await db.doc(`platformTransactions/${a.ptxId}`).get()).get('status')).toBe('disputed')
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
    ;({ lossFinalizeAuditId: auditIdFor } = await import('@/lib/disputes/disputeLossFinalize'))
  }, T)
  beforeEach(() => { h.admin = SUPER; process.env.ADMIN_UIDS = SUPER })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  it('F1 · [1,12,16,18,19,20] a committed, unfinalized reversal: the EXACT summary is finalized administratively; audit before/after; no money; reconciliation clears', async () => {
    const { uid, a, id } = await committedUnfinalized('f1', 10_000)
    expect((await mismatches())[id]).toBe('high')
    const before = await footprint(uid), c0 = h.calls
    const r1 = req()
    const r = await finalize(id, r1)
    expect(r.status).toBe(200); expect(r.cache).toBe('no-store')
    expect(r.body).toEqual({ ok: true, replayed: false, mode: 'unfinalized', debitKnown: true, debitedPaise: 10_000 })
    expect(h.calls).toBe(c0)                                                                               // the reversal was never called
    const d = await dispute(id)
    expect(d).toMatchObject({ lossApplied: true, holdActive: false, loss: { reversed: true, reversedNetPaise: 10_000, debitedPaise: 10_000, insolvent: false, debitKnown: true, source: 'reconstructed', reversedByThisDelivery: false, finalizedVia: 'super_admin', finalization: expect.objectContaining({ adminUid: SUPER, requestId: r1.requestId, mode: 'unfinalized' }) } })
    const audit = (await db.doc(`adminAuditLogs/${auditIdFor(id, r1.requestId as string)}`).get()).data()!
    expect(audit).toMatchObject({ adminUid: SUPER, action: 'dispute.loss_summary_finalized', entityType: 'dispute', entityId: id, reason: r1.reason, before: { lossApplied: false, loss: null }, after: { lossApplied: true }, metadata: expect.objectContaining({ mode: 'unfinalized', ptxId: a.ptxId, metadataOnly: true, debitKnown: true, debitedPaise: 10_000 }) })
    expect(await footprint(uid)).toEqual(before)                                                           // wallet, clawbacks, rows, payouts, refunds, Communication Wallet
    expect((await mismatches())[id]).toBeUndefined()
  }, T)

  it('F2 · [11] a clawback recovered since the reversal: the debit is finalized as UNKNOWN (null), never 0; reconciliation keeps it as info', async () => {
    const { uid, id } = await committedUnfinalized('f2', 12_000, { available: 2_000 })
    await paid(uid, 4_000)                                                                                 // release-time recovery touches the clawback
    const before = await footprint(uid)
    const r = await finalize(id, req())
    expect(r.body).toEqual({ ok: true, replayed: false, mode: 'unfinalized', debitKnown: false, debitedPaise: null })
    expect(await dispute(id)).toMatchObject({ lossApplied: true, loss: { debitedPaise: null, debitKnown: false, insolvent: true, evidence: 'clawback_changed_since_reversal' } })
    expect(await footprint(uid)).toEqual(before)
    expect((await mismatches())[id]).toBe('info')
  }, T)

  it('F3 · [16] a LEGACY understated summary is re-finalized; the old summary is kept in the audit\'s before', async () => {
    const uid = await organizer('f3')
    const a = await paid(uid, 9_000)
    const id = `disp_b2l_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 9_000))
    await hook(body('payment.dispute.lost', a, id, 9_000))
    const legacy = { reversed: false, debitedPaise: 0, insolvent: false, rowStatus: 'disputed' }
    await db.doc(`paymentDisputes/${id}`).update({ loss: legacy })
    expect((await mismatches())[id]).toBe('medium')
    const before = await footprint(uid)
    const r1 = req()
    expect((await finalize(id, r1)).body).toMatchObject({ ok: true, mode: 'legacy_understated', debitedPaise: 9_000 })
    expect((await db.doc(`adminAuditLogs/${auditIdFor(id, r1.requestId as string)}`).get()).data()).toMatchObject({ before: { lossApplied: true, loss: legacy } })
    expect(await dispute(id)).toMatchObject({ loss: { reversed: true, debitedPaise: 9_000, source: 'reconstructed', finalizedVia: 'super_admin' } })
    expect(await footprint(uid)).toEqual(before)
    expect((await mismatches())[id]).toBeUndefined()
  }, T)

  it('F4 · [17] only THIS dispute\'s hold is deleted; another dispute\'s hold on the same row is untouched', async () => {
    const uid = await organizer('f4')
    const a = await paid(uid, 8_000, { release: false })
    const other = `disp_b2o_${P}_${++n}`
    await hook(body('payment.dispute.created', a, other, 3_000))                                           // another dispute holds part of the row
    const id = `disp_b2h_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 8_000))
    h.crashAfterReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, 8_000))).toBe(500) } finally { h.crashAfterReverse = false }
    const holds0 = (await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds') as Json
    expect(Object.keys(holds0).sort()).toEqual([id, other].sort())
    expect((await finalize(id, req())).status).toBe(200)
    const holds1 = (await db.doc(`platformTransactions/${a.ptxId}`).get()).get('disputeHolds') as Json
    expect(Object.keys(holds1)).toEqual([other]); expect(holds1[other]).toEqual(holds0[other])
  }, T)

  it('F5 · [2,3] Super Admin only: an ordinary user, an organizer and a legacy-claim admin are refused; nothing written', async () => {
    const { uid, id } = await committedUnfinalized('f5', 5_000)
    const d0 = await dispute(id)
    for (const auth of ['Bearer as:someone', `Bearer as:${uid}`, 'Bearer as:p23b2-legacy']) expect((await finalize(id, req(), auth)).status, auth).toBe(403)
    expect((await finalize(id, req(), 'Bearer as:p23b2-legacy')).body.code).toBe('SUPER_ADMIN_REQUIRED')
    expect(await dispute(id)).toEqual(d0); expect(await audits(id)).toHaveLength(0)
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(ROUTE[m], m).toBeUndefined()
    expect(typeof ROUTE.GET).toBe('function')                                                         // step 5: the READ-ONLY loss view
    // client-supplied identity / amounts are refused, never used
    expect(await finalize(id, req({ ptxId: 'ptx_somewhere_else' }))).toMatchObject({ status: 400, body: { code: 'UNEXPECTED_FIELD', field: 'ptxId' } })
    // (steps 3 and 4 made resume_pending_loss and confirm_full_loss real actions with their own parser; an action that does
    // not exist is still refused)
    expect(await finalize(id, req({ action: 'confirm_full_loss' }))).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    expect(await finalize(id, req({ action: 'acknowledge' }))).toMatchObject({ status: 400, body: { code: 'INVALID_ACTION' } })
    expect(await finalize(id, req({ action: 'resume_pending_loss' }))).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    expect(await finalize(id, req({ reason: 'no' }))).toMatchObject({ status: 400, body: { field: 'reason' } })
    expect(await dispute(id)).toEqual(d0)
  }, T)

  it('F6 · [4,5,6,7,8,9,10] refused, named and with NOTHING written: not found, not lost, lossError, row missing, row not disputed, identity mismatch, ambiguous', async () => {
    expect(await finalize(`disp_none_${P}`, req())).toMatchObject({ status: 404, body: { code: 'NOT_FOUND' } })
    const uid = await organizer('f6')
    const blocked = async (id: string, code: string) => {
      const d0 = await dispute(id), c0 = h.calls, a0 = (await audits(id)).length
      const r = await finalize(id, req())
      expect(r.status, `${id} ${code} ${JSON.stringify(r.body)}`).toBe(409)
      expect((r.body.blockers as Array<{ code: string }>).map(b => b.code), id).toContain(code)
      expect(await dispute(id), id).toEqual(d0); expect(await audits(id), id).toHaveLength(a0); expect(h.calls).toBe(c0)   // the refusal wrote nothing
    }
    // not lost: an open dispute
    const a1 = await paid(uid, 4_000); const open = `disp_b2s_${P}_${++n}`; await hook(body('payment.dispute.created', a1, open, 4_000)); await blocked(open, 'status_not_lost')
    // lossError: a refused reversal (unknown bucket)
    const a2 = await paid(uid, 4_000); await db.doc(`platformTransactions/${a2.ptxId}`).update({ releaseStatus: 'mystery' })
    const refused = `disp_b2r_${P}_${++n}`; await hook(body('payment.dispute.created', a2, refused, 4_000)); await hook(body('payment.dispute.lost', a2, refused, 4_000))
    await blocked(refused, 'loss_error_present')
    // row not disputed: a genuinely PENDING loss (the reversal never committed)
    const a3 = await paid(uid, 4_000); const pend = `disp_b2p_${P}_${++n}`; await hook(body('payment.dispute.created', a3, pend, 4_000))
    h.failReverse = true; try { await hook(body('payment.dispute.lost', a3, pend, 4_000)) } finally { h.failReverse = false }
    await blocked(pend, 'row_not_disputed')
    // row missing / identity mismatch: dispute records naming a row that does not exist, or another organizer's reversed row
    const { a: other } = await committedUnfinalized('f6o', 4_000)
    const missing = `disp_b2m_${P}_${++n}`
    await db.doc(`paymentDisputes/${missing}`).set({ disputeId: missing, status: 'lost', lossApplied: false, ptxId: `ptx_nowhere_${P}`, organizerUid: uid, registrationId: `nowhere_${P}`, paymentId: 'p_x', holdActive: false })
    await blocked(missing, 'row_missing')
    const foreign = `disp_b2f_${P}_${++n}`
    await db.doc(`paymentDisputes/${foreign}`).set({ disputeId: foreign, status: 'lost', lossApplied: false, ptxId: other.ptxId, organizerUid: uid, registrationId: other.id, paymentId: other.paymentId, holdActive: false })
    await blocked(foreign, 'row_identity_mismatch')
    // ambiguous: another dispute already holds this row's reversal
    const { uid: u7, a: a7, id: first } = await committedUnfinalized('f6a', 4_000)
    expect((await finalize(first, req())).status).toBe(200)
    const second = `disp_b2y_${P}_${++n}`
    await db.doc(`paymentDisputes/${second}`).set({ disputeId: second, status: 'lost', lossApplied: false, ptxId: a7.ptxId, organizerUid: u7, registrationId: a7.id, paymentId: a7.paymentId, holdActive: false })
    await blocked(second, 'attribution_ambiguous')
    // already final: nothing to finalize
    await blocked(first, 'nothing_to_finalize')
  }, T)

  it('F7 · [13,14] the same request replays (one audit row, no second write); a reused requestId with another reason is refused', async () => {
    const { id } = await committedUnfinalized('f7', 6_000)
    const r1 = req()
    expect((await finalize(id, r1)).body).toMatchObject({ ok: true, replayed: false })
    const d1 = await dispute(id)
    expect((await finalize(id, r1)).body).toEqual({ ok: true, replayed: true, mode: 'unfinalized', debitKnown: true, debitedPaise: 6_000 })
    expect(await dispute(id)).toEqual(d1)
    expect(await audits(id)).toHaveLength(1)
    expect(await finalize(id, { ...r1, reason: 'A different reason entirely.' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(await dispute(id)).toEqual(d1); expect(await audits(id)).toHaveLength(1)
  }, T)

  it('F8 · [15] concurrent requests: exactly ONE finalization and ONE audit row (different requestIds, and identical ones)', async () => {
    const { id } = await committedUnfinalized('f8', 7_000)
    const rs = await Promise.all([finalize(id, req()), finalize(id, req()), finalize(id, req())])
    expect(rs.filter(r => r.status === 200 && r.body.replayed === false)).toHaveLength(1)
    for (const r of rs.filter(x => x.status !== 200)) expect((r.body.blockers as Array<{ code: string }>).map(b => b.code)).toContain('nothing_to_finalize')
    expect(await audits(id)).toHaveLength(1)
    const { id: id2 } = await committedUnfinalized('f8b', 7_000)
    const same = req()
    const rs2 = await Promise.all([finalize(id2, same), finalize(id2, same), finalize(id2, same)])
    expect(rs2.map(r => r.status)).toEqual([200, 200, 200])
    expect(rs2.filter(r => r.body.replayed === false)).toHaveLength(1)
    expect(await audits(id2)).toHaveLength(1)
  }, T)
})
