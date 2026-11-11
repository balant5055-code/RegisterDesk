// P2.3 · WS4-B step 5 — the Super Admin dispute LOSS VIEW (GET /api/admin/disputes/[disputeId]/loss) on REAL Firestore
// (emulator, private namespace), with the states produced as production produces them (the real webhook, the real fenced
// reversal, the real route). Every GET is proven to create, update and delete NOTHING (document update times before / after,
// across every relevant collection) and to make no reversal call; the GET's eligibility is checked against what the POST then
// does with the same records.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23b5_emu'
const SUPER = 'p23b5-super'

type Gate = { entered: () => void; wait: Promise<void> }
const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23b5-super' as string | null, who: '', gates: [] as Gate[], fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_b5', RAZORPAY_KEY_SECRET: 'b5', razorpay: new Proxy({}, { get: () => { throw new Error('no gateway call is allowed in this suite') } }) }))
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
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b5-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23b5-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23b5-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-B step 5 · dispute loss view', () => {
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
  let ts = 1_790_800_000
  const evt = () => `evt_b5_${P}_${++n}`
  const rid = () => `b5req_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `b5-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/b5-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function paid(uid: string, net: number) {
    const id = `b5-${P}-${++n}`, ev = `b5-ev-${P}`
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
    const id = `disp_b5_${P}_${++n}`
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
    const id = `disp_b5p_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, net))
    h.failReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, net))).toBe(500) } finally { h.failReverse = false }
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    return { uid, a, id }
  }
  const inpR = (id: string, b: Json) => ({ ...inp(id, b), action: undefined })
  // ── the GET and its no-write proof ──
  const COLLS = ['paymentDisputes', 'platformTransactions', 'organizerRevenueWallets', 'walletClawbacks', 'settlementRequests', 'adminAuditLogs', 'organizerWallets', 'walletTransactions', 'registrationRefunds', 'paymentIntents', 'registrations', 'users']
  const snapshotAll = async (ids: string[]) => {
    const out: Record<string, number> = {}
    for (const c of COLLS) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = d.updateTime.toMillis()
    for (const id of ids) for (const d of (await db.collection(`paymentDisputes/${id}/deliveries`).get()).docs) out[`deliveries/${id}/${d.id}`] = d.updateTime.toMillis()
    return out
  }
  const get = async (id: string, auth = 'Bearer t') => {
    const r = await (ROUTE.GET as (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/disputes/${id}/loss`, { headers: { authorization: auth } }), { params: Promise.resolve({ disputeId: id }) })
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  type View = import('@/lib/disputes/disputeLossView').DisputeLossView
  /** GET, proving it created, updated and deleted NOTHING and made no reversal call */
  const view = async (id: string): Promise<View> => {
    const before = await snapshotAll([id]), c0 = h.calls
    const r = await get(id)
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.cache).toBe('no-store')
    expect(await snapshotAll([id])).toEqual(before); expect(h.calls).toBe(c0)
    return r.body.view as View
  }
  const codes = (a: { blockers: Array<{ code: string }> }) => a.blockers.map(b => b.code).sort()
  const recoveryBody = (rv: View['recovery']) => {
    if (!rv || !rv.available) throw new Error('no recovery')
    return { action: rv.action, reason: rv.reason, requestId: rv.requestId, dashboardVerified: true, expectedReversalNetPaise: rv.expectedReversalNetPaise, ...(rv.evidenceUrl ? { evidenceUrl: rv.evidenceUrl } : {}) }
  }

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
    ;({ LOSS_VIEW_KEYS: VIEW_KEYS, LOSS_ACTION_KEYS: ACTION_KEYS } = await import('@/lib/disputes/disputeLossViewRules'))
  }, T)
  let VIEW_KEYS: readonly string[] = []
  let ACTION_KEYS: readonly ('finalize_loss_summary' | 'resume_pending_loss' | 'confirm_full_loss')[] = []
  beforeEach(() => { h.admin = SUPER; h.who = ''; h.gates = []; h.fenceSeen = null; process.env.ADMIN_UIDS = SUPER })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  it('V1 · S5: confirm is the ONE eligible (recommended) action with the exact server figure; no PII; GET writes nothing; the POST with that figure succeeds; the view then shows the completed confirmation', async () => {
    const { uid, a, id } = await s5('v1', 10_000)
    const v = await view(id)
    expect(Object.keys(v).sort()).toEqual([...VIEW_KEYS].sort())
    expect(v).toMatchObject({
      evaluation: 'complete', recommended: 'confirm_full_loss',
      amounts: { disputedPaise: 10_000, chargedPaise: 10_000, remainingChargePaise: 10_000, lostAmountPaise: 10_000, expectedReversalNetPaise: 10_000 },
      dispute: { status: 'review', reviewOpen: true, reviewReasons: ['closed_without_outcome', 'lost_while_in_review'], lossError: null },
      evidence: { lost: { amountPaise: 10_000, entityStatus: 'lost' }, won: null, lostDeliveryCount: 1, lostDeliveriesAgree: true, deliveriesCapped: false },
      identity: { ptxId: a.ptxId, organizerUid: uid, registrationId: a.id, paymentId: a.paymentId, consistent: true },
      settlement: { exists: true, status: 'completed', netSettlementPaise: 10_000 }, processing: { phase: 'idle' }, recovery: null, confirmation: null,
    })
    expect(v.actions.confirm_full_loss).toEqual({ eligible: true, blockers: [], takeover: false, bookkeepingOnly: false, setAsideBlockers: [] })
    expect(codes(v.actions.resume_pending_loss)).toEqual(expect.arrayContaining(['status_not_lost', 'unresolved_reason:lost_while_in_review']))
    expect(codes(v.actions.finalize_loss_summary)).toEqual(expect.arrayContaining(['status_not_lost', 'row_not_disputed']))
    expect(v.evidence!.deliveries.map(x => x.eventType)).toEqual(['payment.dispute.lost', 'payment.dispute.closed'])
    const json = JSON.stringify(v)
    for (const s of ['x@x.test', 'payerEmail', 'payerName', 'Test Holder', '123456789012', 'ABCDE1234F', 'HDFC0001234', 'bodySha256', 'signature']) expect(json, s).not.toContain(s)
    const r = await call(id, creq(v.amounts!.expectedReversalNetPaise!))
    expect(r.body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })
    const after = await view(id)
    expect(after).toMatchObject({
      recommended: null, dispute: { status: 'lost', outcome: 'lost', reviewOpen: false }, processing: { phase: 'completed', generation: 1, action: 'confirm_full_loss' },
      loss: { recorded: { debitedPaise: 10_000, debitKnown: true } }, settlement: { status: 'disputed' },
      confirmation: { adminConfirmation: { adminUid: SUPER, generation: 1, outcome: 'reversal_completed', lostDeliveryKeys: [expect.any(String)] }, reviewResolution: { reviewClosed: true, resolvedReasons: ['closed_without_outcome', 'lost_while_in_review'] } },
    })
    for (const k of ACTION_KEYS) expect(after.actions[k].eligible, k).toBe(false)
    expect(after.history.map(x => x.action)).toEqual(expect.arrayContaining(['dispute.full_loss_confirm_authorized', 'dispute.full_loss_confirmed']))
    expect(after.history.find(x => x.action === 'dispute.full_loss_confirmed')).toMatchObject({ adminUid: SUPER, requestAction: 'confirm_full_loss', outcome: 'reversal_completed', generation: 1, superseded: false })
  }, T)

  it('V2 · S4: resume is the ONE eligible action; confirm and finalize blocked by name; the POST with the view\'s figure succeeds', async () => {
    const { id } = await pendingLoss('v2', 8_000)
    const v = await view(id)
    expect(v.recommended).toBe('resume_pending_loss')
    expect(v.actions.resume_pending_loss.eligible).toBe(true)
    expect(codes(v.actions.confirm_full_loss)).toEqual(expect.arrayContaining(['status_not_review', 'lost_while_in_review_missing']))
    expect(codes(v.actions.finalize_loss_summary)).toContain('row_not_disputed')
    expect((await call(id, rreq(v.amounts!.expectedReversalNetPaise!))).body).toMatchObject({ ok: true, outcome: 'reversal_completed' })
    expect((await view(id)).processing.phase).toBe('completed')
  }, T)

  it('V3 · S2 (the reversal committed, the record not finalized): finalize is the ONE eligible action, with the ledger reconstruction shown; resume never offers a second reversal', async () => {
    const uid = await organizer('v3'); const a = await paid(uid, 6_000); const id = `disp_b5s2_${P}_${++n}`
    await hook(body('payment.dispute.created', a, id, 6_000))
    h.crashAfterReverse = true
    try { expect(await hook(body('payment.dispute.lost', a, id, 6_000))).toBe(500) } finally { h.crashAfterReverse = false }
    const v = await view(id)
    expect(v).toMatchObject({ recommended: 'finalize_loss_summary', settlement: { status: 'disputed' }, loss: { reconstructed: { debitedPaise: 6_000, debitKnown: true } }, processing: { phase: 'idle' } })
    expect(v.actions.finalize_loss_summary.eligible).toBe(true)
    expect(v.actions.resume_pending_loss.eligible).toBe(false)
    expect(codes(v.actions.resume_pending_loss)).toEqual(expect.arrayContaining(['row_not_completed']))
    expect((await call(id, { action: 'finalize_loss_summary', reason: 'Finalize the committed reversal.', requestId: rid() })).body).toMatchObject({ ok: true, mode: 'unfinalized' })
    expect((await view(id)).actions.finalize_loss_summary.eligible).toBe(false)
  }, T)

  it('V4 · blockers (identity, ambiguous attribution, manual refund, partial amount, contradictory WON) — and the GET agrees EXACTLY with what the POST then refuses', async () => {
    const cases: Array<[string, (x: { uid: string; a: Awaited<ReturnType<typeof paid>>; id: string }) => Promise<void>, string]> = [
      ['identity', async x => { await db.doc(`paymentIntents/${x.a.orderId}`).update({ paymentId: 'pay_other' }) }, 'identity_mismatch'],
      ['ambiguous', async x => { await db.doc(`paymentDisputes/disp_b5x_${P}_${++n}`).set({ status: 'lost', lossApplied: true, ptxId: x.a.ptxId, organizerUid: x.uid }) }, 'attribution_ambiguous'],
      ['manual refund', async x => { await db.doc(`platformTransactions/${x.a.ptxId}`).update({ manualRefund: { reversedNetPaise: 1 } }) }, 'manual_refund_present'],
      ['partial', async x => { await db.doc(`paymentIntents/${x.a.orderId}`).update({ gatewayRefundsPaise: { rfnd_1: 1_000 } }) }, 'partial_or_mismatched_dispute_amount'],
      ['WON', async x => { expect(await hook(body('payment.dispute.won', x.a, x.id, 4_000))).toBe(200) }, 'contradictory_won_evidence'],
    ]
    for (const [label, setup, code] of cases) {
      const x = await s5(`v4${label.slice(0, 4).replace(/\W/g, '')}`, 4_000)
      await setup(x)
      const v = await view(x.id)
      expect(v.actions.confirm_full_loss.eligible, label).toBe(false); expect(v.recommended, label).toBeNull()
      expect(codes(v.actions.confirm_full_loss), label).toContain(code)
      if (label === 'identity') expect(v.identity?.consistent).toBe(false)
      if (label === 'WON') expect(v.evidence?.won).not.toBeNull()
      const r = await call(x.id, creq(v.amounts?.expectedReversalNetPaise ?? 1))
      expect(r.status, label).toBe(409)
      expect((r.body.blockers as Array<{ code: string }>).map(b => b.code).sort(), label).toEqual(codes(v.actions.confirm_full_loss))   // GET ≡ POST
    }
  }, T)

  it('V5 · processing: active lease (continue only) · expired lease (takeover may reverse; recovery parameters continue the SAME request) · invalid record', async () => {
    // (a) live: a resume paused before its reversal
    { const { id } = await pendingLoss('v5a', 5_000)
      const b = rreq(5_000), g = gate(); const p = call(id, b); await g.entered
      const v = await view(id)
      expect(v.processing).toMatchObject({ phase: 'executing', generation: 1, action: 'resume_pending_loss', requestIdTail: String(b.requestId).slice(-6), leaseExpired: false, takeoverAllowed: false })
      expect(v.recovery).toEqual({ available: true, action: 'resume_pending_loss', requestId: b.requestId, generation: 1, reason: b.reason, expectedReversalNetPaise: 5_000, evidenceUrl: null, dashboardVerified: true })
      expect(codes(v.actions.resume_pending_loss)).toContain('another_resume_in_progress'); expect(v.recommended).toBeNull()
      g.release(); expect((await p).body).toMatchObject({ ok: true }) }
    // (b) crash before the reversal, lease expired: takeover allowed (NOT bookkeeping-only: the row is unchanged); the recovery parameters continue the same request
    { const { id } = await pendingLoss('v5b', 5_000)
      const b = rreq(5_000)
      h.failReverse = true
      try { expect((await call(id, b)).status).toBe(500) } finally { h.failReverse = false }
      await expire(id)
      const v = await view(id)
      expect(v.processing).toMatchObject({ phase: 'lease_expired', leaseExpired: true, takeoverAllowed: true, takeoverBookkeepingOnly: false })
      expect(v.actions.resume_pending_loss).toMatchObject({ eligible: true, takeover: true, bookkeepingOnly: false })
      const r0 = h.reversals
      expect((await call(id, recoveryBody(v.recovery))).body).toMatchObject({ ok: true, outcome: 'reversal_completed', generation: 1 })   // the SAME request
      expect(h.reversals).toBe(r0 + 1)
      expect((await view(id)).processing).toMatchObject({ phase: 'completed', generation: 1 }) }
    // (c) invalid record: every action blocked by name, no recovery
    { const { id } = await pendingLoss('v5c', 5_000)
      const au = await st.authorizeResume(inpR(id, rreq(5_000))); if (au.kind !== 'proceed') throw new Error('c')
      await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.generation': 'x' })
      const v = await view(id)
      expect(v.processing.phase).toBe('record_invalid'); expect(v.recovery).toBeNull(); expect(v.recommended).toBeNull()
      for (const k of ['resume_pending_loss', 'confirm_full_loss'] as const) expect(codes(v.actions[k]), k).toContain('resume_state_invalid') }
  }, T)

  it('V6 · recovery after money: reversal committed / completion pending (bookkeeping only; never a new reversal) · loss applied / completion pending · completed', async () => {
    // (a) S4 resume crashed AFTER its reversal committed (before transaction 3)
    { const { id } = await pendingLoss('v6a', 7_000)
      const b = rreq(7_000), r0 = h.reversals
      h.crashAfterReverse = true
      try { expect((await call(id, b)).status).toBe(500) } finally { h.crashAfterReverse = false }
      expect(h.reversals).toBe(r0 + 1)
      const live = await view(id)
      expect(live.processing).toMatchObject({ phase: 'reversal_committed_completion_pending', leaseExpired: false, takeoverAllowed: false })
      expect(live.actions.resume_pending_loss.eligible).toBe(false)                                             // a live lease: continue only
      expect(live.actions.finalize_loss_summary.eligible).toBe(true)
      expect(live.recovery).toMatchObject({ available: true, requestId: b.requestId })
      await expire(id)
      const exp = await view(id)
      expect(exp.processing).toMatchObject({ phase: 'reversal_committed_completion_pending', leaseExpired: true, takeoverAllowed: true, takeoverBookkeepingOnly: true })
      expect(exp.actions.resume_pending_loss).toMatchObject({ eligible: true, takeover: true, bookkeepingOnly: true })
      expect(exp.actions.resume_pending_loss.setAsideBlockers.map(x => x.code)).toEqual(expect.arrayContaining(['row_not_completed']))
      expect(exp.recommended).toBeNull()                                                                       // two eligible (finalize + recovery): never guessed
      const c0 = h.calls
      expect((await call(id, recoveryBody(exp.recovery))).body).toMatchObject({ ok: true, outcome: 'recovered_committed_reversal', generation: 1 })
      expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1)                                             // bookkeeping only
      expect((await view(id)).processing.phase).toBe('completed') }
    // (b) S5 confirm: the loss applied (transaction 3 ran) but the completion never did
    { const { id } = await s5('v6b', 6_000)
      const b = creq(6_000), A = inp(id, b), r0 = h.reversals
      const au = await st.authorizeResume(A); if (au.kind !== 'proceed') throw new Error('b')
      if ((await st.claimResume(A, au.ticket)).kind !== 'proceed') throw new Error('b claim')
      await applyLoss(id, au.ticket.ptxId, { fence: st.resumeExecutionFence(A, au.ticket) })
      const v = await view(id)
      expect(v.processing).toMatchObject({ phase: 'loss_applied_completion_pending', action: 'confirm_full_loss' })
      expect(v.dispute).toMatchObject({ status: 'review', lossApplied: true })
      expect(v.recovery).toMatchObject({ available: true, action: 'confirm_full_loss', requestId: b.requestId })
      const c0 = h.calls
      expect((await call(id, recoveryBody(v.recovery))).body).toMatchObject({ ok: true, outcome: 'already_applied', generation: 1 })
      expect(h.calls).toBe(c0); expect(h.reversals).toBe(r0 + 1)
      expect((await view(id))).toMatchObject({ processing: { phase: 'completed' }, dispute: { status: 'lost', reviewOpen: false } }) }
  }, T)

  it('V7 · caps: ≤ 25 deliveries, ≤ 30 audit rows and the LOST-evidence bound are reported as truncated, never silently', async () => {
    const { id } = await s5('v7', 3_000)
    const base = Date.now() - 3_600_000
    for (let i = 0; i < 26; i++) await db.doc(`paymentDisputes/${id}/deliveries/synthetic_${i}`).set({ eventType: 'payment.dispute.lost', entityStatus: 'lost', amountPaise: 3_000, processedAt: Timestamp.fromMillis(base + i * 1000), effect: 'evidence_only' })
    for (let i = 0; i < 31; i++) await db.doc(`adminAuditLogs/b5syn_${P}_${id}_${i}`).set({ entityId: id, entityType: 'dispute', action: 'dispute.review_acknowledged', adminUid: SUPER, createdAt: Timestamp.fromMillis(base + i * 1000) })
    const v = await view(id)
    expect(v.evidence!.deliveries).toHaveLength(25); expect(v.evidence!.deliveriesCapped).toBe(true)
    expect(v.history).toHaveLength(30); expect(v.historyCapped).toBe(true)
    expect(v.evidence!.lostDeliveryCount).toBe(20); expect(v.evidence!.lostDeliveriesCapped).toBe(true)
    expect(v.evidence!.deliveries[0].processedAt! >= v.evidence!.deliveries[24].processedAt!).toBe(true)     // newest first
  }, T)

  it('V8 · access and input: only the Super Admin; invalid id 400; unknown 404; an evaluation failure is UNAVAILABLE with every action blocked — never a guess', async () => {
    const { uid, id } = await s5('v8', 3_000)
    h.admin = null
    expect((await get(id, 'Bearer none')).status).toBe(403)
    h.admin = SUPER
    for (const auth of [`Bearer as:${uid}`, 'Bearer as:p23b5-legacy', 'Bearer as:someone']) expect((await get(id, auth)).status, auth).toBe(403)
    expect(await get('bad id!')).toMatchObject({ status: 400, body: { code: 'INVALID_INPUT' } })
    expect(await get(`disp_missing_${P}`)).toMatchObject({ status: 404 })
    const spy = vi.spyOn(db, 'runTransaction').mockRejectedValueOnce(new Error('simulated read failure'))
    try {
      const v = await view(id)
      expect(v).toMatchObject({ evaluation: 'unavailable', recommended: null, dispute: null, amounts: null, recovery: null })
      for (const k of ACTION_KEYS) expect(v.actions[k], k).toMatchObject({ eligible: false, blockers: [{ code: 'evaluation_unavailable' }] })
    } finally { spy.mockRestore() }
    // the POST actions are unchanged: their own validation still applies
    expect(await call(id, creq(3_000, { ptxId: 'ptx_x' }))).toMatchObject({ status: 400, body: { code: 'UNEXPECTED_FIELD' } })
    expect((await call(id, creq(3_000))).body).toMatchObject({ ok: true })
  }, T)
})
