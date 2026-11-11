// P2.3 · WS4-B step 6 — RECONCILIATION VISIBILITY of interrupted dispute-loss processing, on REAL Firestore (emulator,
// private namespace). The states are produced as production produces them (the real webhook, the real route, the real fenced
// reversal, crashes injected around it); the REAL readReconciliation is run and proven to create, update and delete NOTHING
// (document update times before / after, across every relevant collection) and to make no reversal call.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b6_emu'
const SUPER = 'p23b6-super'

type Gate = { entered: () => void; wait: Promise<void> }
const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23b6-super' as string | null, who: '', gates: [] as Gate[], fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b6', RAZORPAY_KEY_SECRET: 'b6', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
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
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b6-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b6-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23b6-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 6 · reconciliation visibility', () => {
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
  let ts = 1_790_900_000
  const evt = () => `evt_b6_${P}_${++n}`
  const rid = () => `b6req_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b6-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/b6-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number) {
    const id = `b6-${P}-${++n}`, ev = `b6-ev-${P}`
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
    const id = `disp_b6_${P}_${++n}`
    expect(await hook(body('payment.dispute.closed', a, id, net))).toBe(200)
    expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], events: { payment_dispute_lost: { entityStatus: 'lost', amountPaise: net } } })
    expect(d.lossApplied).not.toBe(true)
    expect(await rowStatus(a.ptxId)).toBe('completed')
    return { uid, a, id }
  }
  /** a PENDING loss (S4) exactly as production leaves it: a signed LOST whose reversal failed transiently, no retry came */
  async function pendingLoss(tag: string, net: number) {
    const uid = await organizer(tag)
    const a = await paid(uid, net)
    const id = `disp_b6p_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, net))
    h.failReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    return { uid, a, id }
  }
  const inpR = (id: string, b: Json) => ({ ...inp(id, b), action: undefined })
  const KIND = 'dispute_loss_processing_incomplete'
  // ── the reconciliation, and its no-write proof ──
  const COLLS = ['paymentDisputes', 'platformTransactions', 'organizerRevenueWallets', 'walletClawbacks', 'settlementRequests', 'adminAuditLogs', 'organizerWallets', 'walletTransactions', 'registrationRefunds', 'paymentIntents', 'registrations', 'financialExceptionCases', 'settlementReleases']
  const snapshotAll = async () => {
    const out: Record<string, number> = {}
    for (const c of COLLS) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = d.updateTime.toMillis()
    return out
  }
  type Exc = { kind: string; severity: string; state: string; ref: string; reason: string; record: { id: string }; sources: string[]; expectedPaise: number | null; observedPaise: number | null }
  /** the REAL reconciliation, proven to create, update and delete nothing and to make no reversal call */
  const recon = async (id: string, nowMs?: number): Promise<Exc[]> => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    const before = await snapshotAll(), c0 = h.calls
    const r = await readReconciliation(all.range, nowMs)
    expect(await snapshotAll()).toEqual(before); expect(h.calls).toBe(c0)
    return (r.exceptions as unknown as Exc[]).filter(x => x.record.id === id)
  }
  const step6 = (xs: Exc[]) => xs.filter(x => x.kind === KIND)
  const only = (xs: Exc[]) => { const s = step6(xs); expect(s, JSON.stringify(xs.map(x => [x.kind, x.severity]))).toHaveLength(1); return s[0] }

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

  it('E1–E2 · reversal committed, completion pending: CONFIRM → high Step-6 finding (D3 cannot see it); RESUME → WS4-D3 Case A only, no duplicate', async () => {
    { const { id } = await s5('e1', 9_000)
      h.crashAfterReverse = true
      try { expect((await call(id, creq(9_000))).status).toBe(500) } finally { h.crashAfterReverse = false }
      const xs = await recon(id)
      const f = only(xs)
      expect(f).toMatchObject({ severity: 'high', state: 'mismatch', ref: `${KIND}:paymentDisputes/${id}`, expectedPaise: null, observedPaise: null })
      expect(f.reason).toMatch(/still reads "in review"/); expect(f.reason).toMatch(/not provable/); expect(f.reason).not.toMatch(/₹|debited/)
      expect(xs.map(x => x.kind)).not.toContain('dispute_loss_summary_mismatch') }                            // status review: D3 Case A does not apply
    { const { id } = await pendingLoss('e2', 9_000)
      h.crashAfterReverse = true
      try { expect((await call(id, rreq(9_000))).status).toBe(500) } finally { h.crashAfterReverse = false }
      const xs = await recon(id)
      expect(step6(xs)).toEqual([])
      expect(xs.find(x => x.kind === 'dispute_loss_summary_mismatch')).toMatchObject({ severity: 'high' }) }   // D3 Case A, unchanged
  }, T)

  it('E3–E4 · loss applied, completion pending: confirm → medium, resume → low', async () => {
    { const { id } = await s5('e3', 6_000)
      const b = creq(6_000), A = inp(id, b)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('e3')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('e3 claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      expect(only(await recon(id))).toMatchObject({ severity: 'medium', state: 'incomplete' }) }
    { const { id } = await pendingLoss('e4', 6_000)
      const b = rreq(6_000), A = inpR(id, b)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('e4')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('e4 claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      expect(only(await recon(id))).toMatchObject({ severity: 'low', state: 'incomplete' }) }
  }, T)

  it('E5–E7 · active lease → info; expired lease → medium (S6-1: beside dispute_loss_pending); completed → no finding; the same request\'s recovery clears it', async () => {
    // active: a resume paused before its reversal
    { const { id } = await pendingLoss('e5', 5_000)
      const g = gate(); const p = call(id, rreq(5_000)); await g.entered
      expect(only(await recon(id))).toMatchObject({ severity: 'info', state: 'pending' })
      g.release(); expect((await p).body).toMatchObject({ ok: true }) }
    // expired: a resume that stopped before its reversal; then the SAME request recovers it → the finding disappears
    { const { id } = await pendingLoss('e6', 5_000)
      const b = rreq(5_000)
      h.failReverse = true
      try { expect((await call(id, b)).status).toBe(500) } finally { h.failReverse = false }
      await expire(id)
      const xs = await recon(id)
      expect(only(xs)).toMatchObject({ severity: 'medium', state: 'incomplete' })
      expect(xs.find(x => x.kind === 'dispute_loss_pending')).toMatchObject({ severity: 'info' })               // both (S6-1)
      expect((await call(id, b)).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })
      const after = await recon(id)
      expect(step6(after)).toEqual([]); expect(after.map(x => x.kind)).not.toContain('dispute_loss_pending') }
    // completed confirmation → nothing from Step 6
    { const { id } = await s5('e7', 4_000)
      expect((await call(id, creq(4_000))).body).toMatchObject({ ok: true })
      expect(step6(await recon(id))).toEqual([]) }
  }, T)

  it('E8–E11 · invalid generation, missing authorization audit, fingerprint mismatch, generation / row mismatch → high', async () => {
    const live = async (tag: string) => {
      const { id } = await s5(tag, 3_000)
      const b = creq(3_000), A = inp(id, b)
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error(tag)
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error(`${tag} claim`)
      return { id, rid: b.requestId as string }
    }
    const high = async (id: string, re: RegExp) => { const f = only(await recon(id)); expect(f).toMatchObject({ severity: 'high', state: 'mismatch' }); expect(f.reason).toMatch(re) }
    { const { id } = await live('e8'); await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.generation': 'x' }); await high(id, /generation is malformed or missing/) }
    { const { id, rid } = await live('e9'); await db.doc(`adminAuditLogs/${st.resumeAuditIds(id, rid).authorized}`).delete(); await high(id, /no authorization audit record/) }
    { const { id } = await live('e10'); await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.fingerprint': 'f'.repeat(64) }); await high(id, /another request fingerprint/) }
    { const { id, rid } = await live('e11a'); await db.doc(`adminAuditLogs/${st.resumeAuditIds(id, rid).authorized}`).update({ 'metadata.generation': 9 }); await high(id, /another generation/) }
    { const { id } = await live('e11b'); await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.ptxId': 'ptx_somewhere_else' }); await high(id, /different settlement rows/) }
  }, T)

  it('E12–E14 · ambiguous attribution → high, no debit; a row refunded by another workflow is never attributed; several disputes on one row keep D3 Case D unchanged', async () => {
    // E12: this confirm is live; ANOTHER dispute already holds the row's reversal
    { const { uid, a, id } = await s5('e12', 4_000)
      const A = inp(id, creq(4_000))
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('e12')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('e12 claim')
      await db.doc(`paymentDisputes/disp_b6other_${P}_${++n}`).set({ status: 'lost', lossApplied: true, ptxId: a.ptxId, organizerUid: uid })
      await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'disputed' })
      const f = only(await recon(id))
      expect(f).toMatchObject({ severity: 'high', state: 'mismatch', expectedPaise: null, observedPaise: null })
      expect(f.reason).toMatch(/attribution is ambiguous — this request did not make that reversal/) }
    // E13: the row was refunded by another workflow while a request is live
    { const { a, id } = await pendingLoss('e13', 4_000)
      const au = await st.authorizeResume(inpR(id, rreq(4_000))); if (au.kind !== 'proceed') throw new Error('e13')
      await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'refunded' })
      const f = only(await recon(id))
      expect(f.severity).toBe('info'); expect(f.reason).toMatch(/"refunded", so the request cannot reverse it/)
      await expire(id)
      const g = only(await recon(id))
      expect(g.severity).toBe('medium'); expect(g.reason).toMatch(/reversed by another workflow, not by this request/) }
    // E14: two disputes hold one row's reversal — WS4-D3 Case D reports it as before; a completed request adds nothing
    { const { uid, a, id } = await s5('e14', 4_000)
      expect((await call(id, creq(4_000))).body).toMatchObject({ ok: true })
      await db.doc(`paymentDisputes/disp_b6dup_${P}_${++n}`).set({ status: 'lost', lossApplied: true, ptxId: a.ptxId, organizerUid: uid })
      const xs = await recon(id)
      expect(xs.find(x => x.kind === 'dispute_loss_summary_mismatch')).toMatchObject({ severity: 'high' })
      expect(xs.find(x => x.kind === 'dispute_loss_summary_mismatch')!.reason).toMatch(/attribution is ambiguous/i)
      expect(step6(xs)).toEqual([]) }
  }, T)

  it('E15–E16 · legacy disputes without lossResume and pre-fence terminal records produce no Step-6 finding', async () => {
    // a clean LOST applied by the webhook alone (no admin request ever)
    { const uid = await organizer('e15'); const a = await paid(uid, 3_000); const id = `disp_b6l_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 3_000)); await hook(body('payment.dispute.lost', a, id, 3_000))
      expect(await dispute(id)).toMatchObject({ lossApplied: true }); expect((await dispute(id)).lossResume).toBeUndefined()
      expect(step6(await recon(id))).toEqual([]) }
    // pre-fence terminal records (no generation): not completed / completed
    { const { id } = await pendingLoss('e16a', 3_000)
      await db.doc(`paymentDisputes/${id}`).update({ lossResume: { requestId: 'legacy_req_1', state: 'not_completed' } })
      expect(step6(await recon(id))).toEqual([]) }
    { const uid = await organizer('e16b'); const a = await paid(uid, 3_000); const id = `disp_b6m_${P}_${++n}`
      await hook(body('payment.dispute.created', a, id, 3_000)); await hook(body('payment.dispute.lost', a, id, 3_000))
      await db.doc(`paymentDisputes/${id}`).update({ lossResume: { requestId: 'legacy_req_2', state: 'completed' } })
      expect(step6(await recon(id))).toEqual([]) }
  }, T)

  it('E17–E19 · repeated runs: identical deterministic references and ONE case at most; the reconciliation writes nothing', async () => {
    const { id } = await s5('e18', 3_000)
    const A = inp(id, creq(3_000))
    const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('e18')
    const r1 = step6(await recon(id)), r2 = step6(await recon(id))                                          // (recon() proves no write each time)
    expect(r1).toHaveLength(1); expect(r2.map(x => [x.ref, x.severity, x.reason])).toEqual(r1.map(x => [x.ref, x.severity, x.reason]))
    const { caseIdFor } = await import('@/lib/finance/exceptions/caseRules')
    expect(caseIdFor('reconciliation', r1[0].ref)).toBe(caseIdFor('reconciliation', r2[0].ref))
    expect(caseIdFor('reconciliation', r1[0].ref)).toBe(`recon~${KIND}:paymentDisputes~${id}`)
    // the request completes → the finding is no longer reported (nothing is cleared by hand)
    const cl = await st.claimResume(A, au.ticket); if (cl.kind !== 'proceed') throw new Error('e18 claim')
    await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
    expect((await st.completeResume(A, au.ticket, cl.claim, false))).toMatchObject({ ok: true })
    expect(step6(await recon(id))).toEqual([])
  }, T)
})
