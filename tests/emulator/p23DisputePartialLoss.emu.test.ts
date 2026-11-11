// P2.3 · WS4-C — PARTIAL dispute loss accounting on REAL Firestore (emulator, private namespace) through the real webhook,
// the real Super Admin route (confirm_partial_loss, the fenced WS4-B pipeline), the real partial-loss ledger transaction, the
// real gateway refund accumulator, the real payout routes, the real release job and the real reconciliation. The audited
// 24-item matrix, with both concurrency serialization orders FORCED (gates) and the resulting state verified each time.
// No gateway call is possible (the Razorpay client throws); the Communication Wallet is checked unchanged in every footprint.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { createHmac } from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const DAY = 86_400_000
const WHSEC = 'whsec_p23pl_emu'
const SUPER = 'p23pl-super'

type Gate = { entered: () => void; wait: Promise<void> }
const h = vi.hoisted(() => ({ failReverse: false, crashAfterReverse: false, reversals: 0, calls: 0, admin: 'p23pl-super' as string | null, who: '', gates: [] as Gate[], fencedRejections: 0, fenceSeen: null as boolean[] | null }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureWebhookError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_pl', RAZORPAY_KEY_SECRET: 'pl', razorpay: { payments: new Proxy({ fetchMultipleRefund: async () => ({ items: [] }) } as Record<string, unknown>, { get: (t, k) => { if (k in t) return t[k as string]; throw new Error('no gateway call is allowed in this suite') } }) } }))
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
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return (u === 'p23pl-super' || u === 'p23pl-super2') ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return (u === 'p23pl-super' || u === 'p23pl-super2') ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23pl-legacy',
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))

const pl = vi.hoisted(() => ({ gates: [] as Array<{ entered: () => void; wait: Promise<void> }>, calls: 0, applied: 0, fenced: 0, failBefore: false, crashAfter: false }))
vi.mock('@/lib/disputes/disputePartialLoss', async orig => {
  const m = await orig<typeof import('@/lib/disputes/disputePartialLoss')>()
  return { ...m, applyDisputePartialLoss: async (...a: Parameters<typeof m.applyDisputePartialLoss>) => {
    pl.calls++
    const g = pl.gates.shift(); if (g) { g.entered(); await g.wait }                    // pause BEFORE the partial-loss transaction
    if (pl.failBefore) throw new Error('UNAVAILABLE: simulated failure BEFORE the partial loss commits')
    let r: Awaited<ReturnType<typeof m.applyDisputePartialLoss>>
    try { r = await m.applyDisputePartialLoss(...a) } catch (e) { if (/^EXECUTION_FENCED:/.test(String((e as Error)?.message))) pl.fenced++; throw e }
    if (r.applied) pl.applied++
    if (pl.crashAfter) throw new Error('UNAVAILABLE: simulated crash AFTER the partial loss committed')
    return r
  } }
})

type Json = Record<string, unknown>

describeEmu('P2.3 · WS4-C · partial dispute loss', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let release: typeof import('@/lib/settlements/releaseFunds').releaseEligibleFunds
  let ROUTE: { POST: (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>; [k: string]: unknown }
  let st: typeof import('@/lib/disputes/disputeLossResume')
  let LOCK = 0
  const saved = process.env.ADMIN_UIDS
  let n = 0
  let ts = 1_791_300_000
  const evt = () => `evt_pl_${P}_${++n}`
  const rid = () => `plreq_${P}_${++n}`

  async function organizer(tag: string) {
    const uid = `pl-org-${tag}-${P}-${++n}`
    const t = Timestamp.fromMillis(Date.parse('2026-09-01T10:00:00.000Z'))
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await db.doc(`organizerPayoutProfiles/${uid}`).set({ uid, accountHolderName: 'Test Holder', payoutMethod: 'bank', bankName: 'HDFC Bank', accountNumber: '123456789012', ifscCode: 'HDFC0001234', upiId: null, panNumber: 'ABCDE1234F', gstNumber: null, isVerified: true, verifiedAt: t, verifiedBy: 'x', verifiedVersion: Date.parse('2026-09-01T10:00:00.000Z'), rejectionNote: null, createdAt: t, updatedAt: t })
    await db.doc(`organizerWallets/${uid}`).set({ organizerUid: uid, balancePaise: 5_000, updatedAt: t })                 // Communication Wallet
    await db.doc(`walletTransactions/pl-${uid}`).set({ organizerUid: uid, type: 'topup', amountPaise: 5_000, createdAt: t })
    return uid
  }
  async function hook(raw: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': evt() }, body: raw }))).status
  }
  const call = async (disputeId: string, b: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest(`http://localhost/api/admin/disputes/${disputeId}/loss`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(b) }), { params: Promise.resolve({ disputeId }) })
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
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
  const recon = async (id: string) => {
    const { readReconciliation } = await import('@/lib/finance/reconciliation/reconReads')
    const { resolveRange } = await import('@/lib/finance/dateRange')
    const all = resolveRange({ preset: 'all' }); if (!all.ok) throw new Error('range')
    return (await readReconciliation(all.range)).exceptions.filter(x => x.record.id === id).map(x => x.kind)
  }
  const expire = async (id: string) => {
    const at = Timestamp.fromMillis(Date.now() - LOCK - 60_000)
    await db.doc(`paymentDisputes/${id}`).update({ 'lossResume.authorizedAt': at, ...((await lr(id))?.state === 'executing' ? { 'lossResume.executingAt': at } : {}) })
  }
  const SUPER2 = 'p23pl-super2'
  const PAYMENT_ACTIONS = new Set(['paid', 'record_transfer', 'transfer_exception_approve'])
  /** a credited registration payment WITH a platform fee (gross = charged; net = gross − fee), released through the real job */
  async function paidFee(uid: string, gross: number, net: number, o: { release?: boolean } = {}) {
    const id = `pl-${P}-${++n}`, ev = `pl-ev-${P}`
    await db.doc(`registrations/${id}`).set({ organizerUid: uid, eventSlug: ev, status: 'confirmed', paymentStatus: 'paid', amount: gross, passId: 'p1', paymentId: `p_${id}`, orderId: `o_${id}`, razorpayOrderId: `o_${id}`, attendee: { name: 'A', email: 'a@x.test' } })
    await db.doc(`paymentIntents/o_${id}`).set({ amount: gross, registrationId: id, eventSlug: ev, organizerUid: uid, status: 'paid', paymentId: `p_${id}`, currency: 'INR', createdAt: Timestamp.now() })
    await credit({
      id: `ptx_${id}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: ev, entityType: 'event', sourceId: id, sourceType: 'registration',
      payerName: 'x', payerEmail: 'x@x.test', grossAmountPaise: gross, platformFeeBasePaise: gross - net, platformFeeGstPaise: 0, platformFeeTotalPaise: gross - net, gatewayFeeEstimatePaise: 0, netSettlementPaise: net,
      feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: `p_${id}`, gatewayOrderId: `o_${id}`,
    } as never, { organizerUid: uid, grossAmountPaise: gross, feesTotalPaise: gross - net, netSettlementPaise: net } as never)
    if (o.release !== false) {
      await db.doc(`platformTransactions/ptx_${id}`).update({ paidAt: new Date(Date.now() - 30 * DAY) })
      await release({ limit: 500 })
      expect(await db.doc(`platformTransactions/ptx_${id}`).get().then(s => s.get('releaseStatus'))).toBe('released')
    }
    return { id, ptxId: `ptx_${id}`, orderId: `o_${id}`, paymentId: `p_${id}` }
  }
  /** a dispute event whose PAYMENT is the whole charge and whose dispute is `amount` (a partial dispute when amount < charge) */
  function pbody(eventType: string, a: { paymentId: string; orderId: string }, id: string, amount: number, charge: number, deducted?: number) {
    const status = eventType.endsWith('.lost') ? 'lost' : eventType.endsWith('.won') ? 'won' : eventType.endsWith('.closed') ? 'closed' : 'open'
    return JSON.stringify({ entity: 'event', event: eventType, contains: ['payment', 'dispute'], created_at: ++ts, payload: {
      dispute: { entity: { id, entity: 'dispute', payment_id: a.paymentId, amount, currency: 'INR', amount_deducted: deducted ?? (status === 'lost' ? amount : 0), reason_code: 'chargeback_test', status, phase: 'chargeback', created_at: 1_789_000_000 } },
      payment: { entity: { id: a.paymentId, order_id: a.orderId, amount: charge, currency: 'INR', status: 'captured' } },
    } })
  }
  /** a webhook delivery under an EXPLICIT provider event id (D2: same id + changed body / same body + new id) */
  async function hookAs(raw: string, eventId: string) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': createHmac('sha256', WHSEC).update(raw).digest('hex'), 'x-razorpay-event-id': eventId }, body: raw }))).status
  }
  /** a PARTIAL LOST exactly as production leaves it: a CREATED (open, protected) then a signed partial LOST → review */
  async function partial(tag: string, o: { gross?: number; net?: number; loss?: number; uid?: string; a?: Awaited<ReturnType<typeof paidFee>>; beforeDispute?: (uid: string, a: Awaited<ReturnType<typeof paidFee>>) => Promise<void> } = {}) {
    const gross = o.gross ?? 10_000, net = o.net ?? 9_000, loss = o.loss ?? 3_333
    const uid = o.uid ?? await organizer(tag)
    const a = o.a ?? await paidFee(uid, gross, net)
    if (o.beforeDispute) await o.beforeDispute(uid, a)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, loss, gross))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, id, loss, gross))).toBe(200)
    const d = await dispute(id)
    // the webhook records a partial LOST as review EVIDENCE on the open record (status stays 'open', review opened)
    expect(d.status).toBe('open'); expect(d.reviewOpen).toBe(true)
    expect(d.reviewReasons).toEqual(['partial_or_mismatched_dispute_amount'])
    expect(d.events).toMatchObject({ payment_dispute_lost: { entityStatus: 'lost', amountPaise: loss, amountDeductedPaise: loss } })
    expect(d.lossApplied).not.toBe(true)
    return { uid, a, id }
  }
  const getView = async (id: string) => {
    const r = await (ROUTE.GET as (r: NextRequest, c: { params: Promise<{ disputeId: string }> }) => Promise<Response>)(new NextRequest(`http://localhost/api/admin/disputes/${id}/loss`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ disputeId: id }) })
    expect(r.status).toBe(200)
    return (await r.json() as { view: Json }).view as Json & { actions: Record<string, { eligible: boolean; blockers: Array<{ code: string }> }>; amounts: Json & { partial: Json | null } }
  }
  const preq = (expected: number, o: Json = {}) => ({ action: 'confirm_partial_loss', reason: 'The Dashboard shows a PARTIAL chargeback lost for this payment.', requestId: rid(), dashboardVerified: true, expectedReversalNetPaise: expected, ...o })
  const ptxDoc = async (id: string) => (await db.doc(`platformTransactions/${id}`).get()).data() ?? null
  const wal = async (uid: string) => { const w = (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!; return { pending: w.pendingPaise as number, available: w.availablePaise as number, inTransit: (w.inTransitPaise ?? 0) as number, settled: (w.settledPaise ?? 0) as number } }
  const walletCheck = async (uid: string) => {
    const { reconcileOneWallet } = await import('@/lib/reconciliation/wallets')
    return (await reconcileOneWallet(uid, (await db.doc(`organizerRevenueWallets/${uid}`).get()).data()!)).map(m => [m.field, m.expected, m.actual])
  }
  const blockerCodes = (r: { body: Json }) => ((r.body.blockers ?? []) as Array<{ code: string }>).map(b => b.code)
  const prow = (a: { id: string }, disputeId: string) => `ptx_${a.id}_dsppartial_${disputeId}`
  const json2 = async (r: Response) => ({ status: r.status, body: await r.json() as Json })
  const settleReq = (b?: unknown, method = 'POST') => new NextRequest('http://localhost/api/test', { method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, ...(b === undefined ? {} : { body: JSON.stringify(b) }) })
  /** the real payout flow: organizer request → approve (SUPER) → mark paid (SUPER2) */
  async function payOut(uid: string, amountPaise: number) {
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = uid
    const r = await json2(await POST(settleReq({ amountPaise })))
    h.who = ''
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const sid = r.body.id as string
    const { PATCH } = await import('@/app/api/admin/settlements/[id]/route')
    const patch = async (b: Json, as: string) => { h.admin = as; const x = await json2(await PATCH(settleReq(PAYMENT_ACTIONS.has(String(b.action)) ? { ...b, confirmTransferCompleted: true } : b, 'PATCH'), { params: Promise.resolve({ id: sid }) })); h.admin = SUPER; return x }
    expect((await patch({ action: 'approve', reason: 'checked for test' }, SUPER)).status).toBe(200)
    const p = await patch({ action: 'paid', reason: 'bank transfer sent', utrNumber: `PLUTR${P}${++n}` }, SUPER2)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return sid
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only')
    process.env.ADMIN_UIDS = `${SUPER},${SUPER2}`
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    release = (await import('@/lib/settlements/releaseFunds')).releaseEligibleFunds
    ROUTE = await import('@/app/api/admin/disputes/[disputeId]/loss/route') as never
    st = await import('@/lib/disputes/disputeLossResume')
    LOCK = (await import('@/lib/disputes/disputeLossResumeRules')).RESUME_LOCK_MS
  }, T)
  beforeEach(() => { h.admin = SUPER; h.who = ''; h.gates = []; h.fenceSeen = null; pl.gates = []; pl.failBefore = false; pl.crashAfter = false; h.failReverse = false; h.crashAfterReverse = false; process.env.ADMIN_UIDS = `${SUPER},${SUPER2}` })
  afterAll(() => { process.env.ADMIN_UIDS = saved })

  // ═══ 1 · single partial loss ═══════════════════════════════════════════════════════════════════════════════════════════
  it('M1 · single partial loss: the proportional share is debited ONCE from available; its own negative row; the row stays completed; the dispute is lost with loss.partial; protection released; recon clean; Communication Wallet unchanged', async () => {
    const { uid, a, id } = await partial('m1')
    const v = await getView(id)
    expect(v.actions.confirm_partial_loss.eligible, JSON.stringify(v.actions.confirm_partial_loss)).toBe(true)
    // round(9000 × 3333 ÷ 10000) = round(2999.7) = 3000 · fee round(1000 × 3333 ÷ 10000) = 333
    expect(v.amounts.partial).toMatchObject({ expectedReversalNetPaise: 3_000, feeSharePaise: 333, completesGross: false, netPaise: 9_000, priorReversedNetPaise: 0, remainingNetBeforePaise: 9_000, applied: false, existingDisputeIds: [], walletAvailablePaise: 9_000, shortfallPaise: 0 })
    expect(v.actions.confirm_full_loss.eligible).toBe(false); expect(v.actions.resume_pending_loss.eligible).toBe(false)
    const f0 = await footprint(uid), w0 = await wal(uid), c0 = pl.calls
    const b = preq(3_000)
    const r = await call(id, b)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ ok: true, replayed: false, outcome: 'reversal_completed', generation: 1, debitedPaise: 3_000, debitKnown: true })
    expect(pl.calls).toBe(c0 + 1); expect(h.calls).toBe(0)                              // the full reversal is never reached
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 3_000 })
    expect(await ptxDoc(prow(a, id))).toMatchObject({ status: 'disputed', parentTransactionId: a.ptxId, disputeId: id, netSettlementPaise: -3_000, grossAmountPaise: 0, lossGrossPaise: 3_333, platformFeeReversalPaise: 333, reversalMethod: 'dispute_partial_loss', organizerUid: uid })
    expect(await ptxDoc(a.ptxId)).toMatchObject({ status: 'completed', releaseStatus: 'released', netSettlementPaise: 9_000, disputePartialLoss: { lostGrossPaise: 3_333, reversedNetPaise: 3_000, disputeIds: [id], platformFeeReversedPaise: 333 } })
    const d = await dispute(id)
    expect(d).toMatchObject({
      status: 'lost', outcome: 'lost', lossApplied: true, holdActive: false, reviewOpen: false,
      loss: { kind: 'partial', reversed: true, rowStatus: 'completed', debitedPaise: 3_000, insolvent: false, debitKnown: true, partial: { partialRowId: prow(a, id), lossGrossPaise: 3_333, reversalNetPaise: 3_000, feeSharePaise: 333, chargedPaise: 10_000, netPaise: 9_000, clawbackId: null, outstandingPaise: 0 } },
      reviewResolution: { via: 'confirm_partial_loss', resolvedReasons: expect.arrayContaining(['partial_or_mismatched_dispute_amount']), unresolvedReasons: [], reviewClosed: true },
      adminConfirmation: { action: 'confirm_partial_loss', adminUid: SUPER, requestId: b.requestId, generation: 1, dashboardVerified: true, outcome: 'reversal_completed', partial: { partialRowId: prow(a, id), lossGrossPaise: 3_333, reversalNetPaise: 3_000, feeSharePaise: 333 } },
      lossResume: { generation: 1, requestId: b.requestId, action: 'confirm_partial_loss', state: 'completed' },
    })
    expect(d.reviewReasons).toContain('partial_or_mismatched_dispute_amount')          // history kept
    const f1 = await footprint(uid)
    expect([f1.clawbacks, f1.payouts, f1.refunds, f1.commsTx, f1.comms]).toEqual([f0.clawbacks, f0.payouts, f0.refunds, f0.commsTx, f0.comms])
    expect(f1.rows.filter(x => x[0] !== prow(a, id))).toEqual(f0.rows)
    expect(await actions(id)).toEqual(['dispute.partial_loss_confirm_authorized', 'dispute.partial_loss_confirmed'])
    expect(await walletCheck(uid)).toEqual([])
    expect(await recon(id)).toEqual([]); expect(await recon(a.ptxId)).toEqual([])
    // the view afterwards: nothing is available any more, the recorded partial is shown
    const v2 = await getView(id)
    for (const k of ['confirm_partial_loss', 'confirm_full_loss', 'resume_pending_loss']) expect(v2.actions[k].eligible, k).toBe(false)
    expect(v2.amounts.partial).toMatchObject({ applied: true, expectedReversalNetPaise: 3_000, existingDisputeIds: [id] })
  }, T)

  /** confirm a partial loss through the real route with the server's own figure (from the GET) — returns the POST result */
  const confirmPartial = async (id: string, o: Json = {}) => {
    const v = await getView(id)
    const exp = v.amounts.partial?.expectedReversalNetPaise as number
    const b = preq(exp, o)
    return { b, r: await call(id, b), exp }
  }
  const negRows = async (uid: string) => (await db.collection('platformTransactions').where('organizerUid', '==', uid).get()).docs.filter(d => typeof d.get('parentTransactionId') === 'string').map(d => [d.id, d.get('netSettlementPaise')]).sort()
  const partialState = async (ptxId: string) => (await ptxDoc(ptxId))?.disputePartialLoss as Json | undefined
  /** Σ organizer net reversed on a row by every partial kind + an in-place remainder — never above the net (C5) */
  const reversedTotal = async (uid: string, a: { ptxId: string }) => {
    const r = (await ptxDoc(a.ptxId))!
    const neg = (await negRows(uid)).filter(x => String(x[0]).startsWith(`${a.ptxId}_`)).reduce((s, x) => s - (x[1] as number), 0)
    const inPlace = r.status === 'refunded' || r.status === 'disputed' ? (r.netSettlementPaise as number) - neg : 0
    return neg + inPlace
  }

  // ═══ 2 · 6 · 7 · arithmetic, rounding, platform-fee exclusion ═════════════════════════════════════════════════════════
  it('M6 · proportional rounding (.5 rounds up — Math.round, positive paise) and M7 · the platform fee is never debited (share of NET only; fee share recorded for information)', async () => {
    const { uid, a, id } = await partial('m6', { gross: 10_000, net: 9_000, loss: 5 })      // 9000×5÷10000 = 4.5 → 5 · fee 1000×5÷10000 = 0.5 → 1
    const w0 = await wal(uid)
    const { r } = await confirmPartial(id)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 5 })
    expect(await ptxDoc(prow(a, id))).toMatchObject({ netSettlementPaise: -5, platformFeeReversalPaise: 1, platformFeeTotalPaise: 0, platformFeeBasePaise: 0, grossAmountPaise: 0, lossGrossPaise: 5 })
    // no fee on the row: the share is the lost amount itself and the fee share is 0
    const z = await partial('m7', { gross: 6_000, net: 6_000, loss: 1_234 })
    const w1 = await wal(z.uid)
    expect((await confirmPartial(z.id)).r.status).toBe(200)
    expect(await wal(z.uid)).toEqual({ ...w1, available: w1.available - 1_234 })
    expect(await partialState(z.a.ptxId)).toMatchObject({ reversedNetPaise: 1_234, lostGrossPaise: 1_234, platformFeeReversedPaise: 0 })
    expect(await walletCheck(uid)).toEqual([]); expect(await walletCheck(z.uid)).toEqual([])
  }, T)

  it('M2 · M8 · M9 · M10 · M15 · gateway partial refunds before AND after the partial loss share ONE cap; the completing event takes EXACTLY the remainder; Σ reversed = net', async () => {
    const { accumulatePaymentRefund: acc } = await import('@/lib/refunds/registrationRefunds')
    const { uid, a, id } = await partial('m2', { beforeDispute: async (_u, x) => {
      // M8 / M10 — two partial gateway refunds BEFORE the dispute: round(9000×2000÷10000) = 1800 each
      expect(await acc(x.orderId, `rfnd_pl_${P}_${++n}`, 2_000)).toMatchObject({ partialReversal: { reversalNetPaise: 1_800 } })
      expect(await acc(x.orderId, `rfnd_pl_${P}_${++n}`, 2_000)).toMatchObject({ partialReversal: { reversalNetPaise: 1_800 } })
    } })
    const v = await getView(id)
    // charge left 10000 − 4000 = 6000 > 3333 (partial) · share round(9000×3333÷10000) = 3000 ≤ the net left 5400
    expect(v.amounts).toMatchObject({ remainingChargePaise: 6_000, partial: { expectedReversalNetPaise: 3_000, priorReversedNetPaise: 3_600, remainingNetBeforePaise: 5_400, feeSharePaise: 333 } })
    const w0 = await wal(uid)
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 3_000 })
    expect(await ptxDoc(a.ptxId)).toMatchObject({ status: 'completed', gatewayPartialRefund: { reversedNetPaise: 3_600, refundedGrossPaise: 4_000 }, disputePartialLoss: { reversedNetPaise: 3_000, lostGrossPaise: 3_333 } })
    // M9 — a gateway partial refund AFTER the partial loss counts the dispute's gross and net (shared cap): 2000 → 1800
    const r3 = `rfnd_pl_${P}_${++n}`
    expect(await acc(a.orderId, r3, 2_000)).toMatchObject({ partialReversal: { reversalNetPaise: 1_800 } })
    // the gross is now 4000 + 3333 + 2000 = 9333: the refund of the last 667 COMPLETES it → EXACTLY the remaining net 9000 − 3600 − 3000 − 1800 = 600
    const r4 = `rfnd_pl_${P}_${++n}`
    expect(await acc(a.orderId, r4, 667)).toMatchObject({ partialReversal: { reversalNetPaise: 600 } })
    expect(await reversedTotal(uid, a)).toBe(9_000)                                       // M15 — never more, never less, than the net
    // gateway 1800 + 1800 + 1800 + 600 = 6000 · dispute 3000 · together EXACTLY the net 9000; the row stays completed
    expect(await ptxDoc(a.ptxId)).toMatchObject({ status: 'completed', gatewayPartialRefund: { reversedNetPaise: 6_000, refundedGrossPaise: 6_667 }, disputePartialLoss: { reversedNetPaise: 3_000, lostGrossPaise: 3_333 } })
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 3_000 - 1_800 - 600 })
    expect(await walletCheck(uid)).toEqual([])
    expect(await recon(a.ptxId)).toEqual([]); expect(await recon(id)).toEqual([])
  }, T)

  // ═══ 3 · 4 · 5 · deliveries (D2 / D2.1 / D2.3 unchanged) ══════════════════════════════════════════════════════════════
  it('M3 · M4 · M5 · duplicate / same-id-changed-body / same-body-new-id LOST deliveries never move money, before or after the confirmation', async () => {
    const uid = await organizer('m3')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, 3_333, 10_000))).toBe(200)
    const lostRaw = pbody('payment.dispute.lost', a, id, 3_333, 10_000)
    const eid = `evt_pl_${P}_${++n}`
    expect(await hookAs(lostRaw, eid)).toBe(200)
    const f0 = await footprint(uid), d0 = await dispute(id)
    // M3 — the SAME delivery again: a replay; nothing changes
    expect(await hookAs(lostRaw, eid)).toBe(200)
    // M5 — the same body under a NEW provider event id: an already processed body; nothing changes
    expect(await hookAs(lostRaw, `evt_pl_${P}_${++n}`)).toBe(200)
    const d1 = await dispute(id)
    expect([d1.status, d1.reviewReasons, d1.lossApplied, d1.events]).toEqual([d0.status, d0.reviewReasons, d0.lossApplied, d0.events])
    expect(await footprint(uid)).toEqual(f0)
    // still confirmable with the SAME figure
    const v = await getView(id)
    expect(v.actions.confirm_partial_loss.eligible).toBe(true); expect(v.amounts.partial?.expectedReversalNetPaise).toBe(3_000)
    // M4 — the same provider event id with a CHANGED body: never processed; a delivery-identity conflict sends it to review …
    const changed = pbody('payment.dispute.lost', a, id, 3_500, 10_000)
    expect(await hookAs(changed, eid)).toBe(200)
    const d2 = await dispute(id)
    expect(d2.reviewReasons).toContain('delivery_identity_conflict')
    expect(d2.events).toEqual(d0.events)                                                   // the changed amount was NOT recorded
    expect(await footprint(uid)).toEqual(f0)
    // … which a partial confirmation does NOT resolve: refused, nothing written
    const c0 = pl.calls
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(r.body.code).toBe('NOT_CONFIRMABLE')
    expect(blockerCodes(r)).toContain('unresolved_reason:delivery_identity_conflict')
    expect(pl.calls).toBe(c0); expect(await footprint(uid)).toEqual(f0)
    // after a confirmation (a fresh dispute), every redelivery is a duplicate: no second debit, row or clawback
    const z = await partial('m3b')
    expect((await confirmPartial(z.id)).r.status).toBe(200)
    const fz = await footprint(z.uid), dz = await dispute(z.id)
    expect(await hook(pbody('payment.dispute.lost', z.a, z.id, 3_333, 10_000))).toBe(200)
    expect(await footprint(z.uid)).toEqual(fz)
    expect((await dispute(z.id)).loss).toEqual(dz.loss)
    expect(await negRows(z.uid)).toEqual([[prow(z.a, z.id), -3_000]])
  }, T)

  // ═══ 11 · 12 · 20 · C7 and attribution ═══════════════════════════════════════════════════════════════════════════════
  it('M11 · M20 · a FULL or a second PARTIAL loss on a row already carrying a dispute partial loss goes to review — no money; attribution is ambiguous', async () => {
    const { uid, a, id } = await partial('m11')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const f0 = await footprint(uid), c0 = h.calls
    // another dispute on the SAME payment, for the whole charge left (10000 − 3333): the webhook's full-loss rule would accept
    // it — C7 sends it to review instead (no reversal)
    const B = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, B, 6_667, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, B, 6_667, 10_000))).toBe(200)
    const db2 = await dispute(B)
    expect(db2.reviewReasons).toContain('dispute_partial_loss_present')
    expect(db2.lossApplied).not.toBe(true); expect(h.calls).toBe(c0)
    expect(await footprint(uid)).toEqual(f0)
    const vb = await getView(B)
    for (const k of ['confirm_partial_loss', 'confirm_full_loss', 'resume_pending_loss']) {
      expect(vb.actions[k].eligible, k).toBe(false)
      expect(vb.actions[k].blockers.map(x => x.code), k).toEqual(expect.arrayContaining(['dispute_partial_loss_present', 'attribution_ambiguous']))
    }
    const r = await call(B, preq(1))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toEqual(expect.arrayContaining(['dispute_partial_loss_present', 'attribution_ambiguous']))
    // a second PARTIAL dispute is refused the same way
    const C = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, C, 1_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, C, 1_000, 10_000))).toBe(200)
    expect(blockerCodes(await call(C, preq(900)))).toEqual(expect.arrayContaining(['dispute_partial_loss_present']))
    // the first dispute's own retry with a NEW request is refused (already applied) — never a second partial loss
    expect(blockerCodes(await call(id, preq(3_000)))).toContain('loss_already_applied')
    expect(await footprint(uid)).toEqual(f0)
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
  }, T)

  it('M12 · a partial loss after a FULL loss of the same row is refused (row reversed; attribution ambiguous) — no money', async () => {
    const uid = await organizer('m12')
    const a = await paidFee(uid, 10_000, 9_000)
    const F = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, F, 10_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, F, 10_000, 10_000))).toBe(200)
    expect(await rowStatus(a.ptxId)).toBe('disputed')
    expect((await dispute(F)).lossApplied).toBe(true)
    const f0 = await footprint(uid)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, 3_333, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, id, 3_333, 10_000))).toBe(200)
    const v = await getView(id)
    expect(v.actions.confirm_partial_loss.eligible).toBe(false)
    expect(v.actions.confirm_partial_loss.blockers.map(x => x.code)).toEqual(expect.arrayContaining(['row_not_completed', 'attribution_ambiguous']))
    const c0 = pl.calls
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toContain('row_not_completed')
    expect(pl.calls).toBe(c0); expect(await footprint(uid)).toEqual(f0)
  }, T)

  // ═══ 13 · 14 · insufficient balance, clawback, payout review, recovery ═══════════════════════════════════════════════
  it('M13 · M14 · insufficient available: debit what is there, the rest is ONE clawback (reason dispute) on the partial row; the open payout request goes to review; a later release recovers it; wallet reconciles', async () => {
    const uid = await organizer('m13')
    const a = await paidFee(uid, 10_000, 9_000)
    await payOut(uid, 8_000)                                                               // available 9000 → 1000
    // an open payout request reserving 600 of what is left (inTransit 600)
    const { POST } = await import('@/app/api/organizer/settlements/route')
    h.who = uid; const req2 = await json2(await POST(settleReq({ amountPaise: 600 }))); h.who = ''
    expect(req2.status, JSON.stringify(req2.body)).toBe(201)
    const { id } = await partial('m13', { uid, a })
    const v = await getView(id)
    expect(v.amounts.partial).toMatchObject({ expectedReversalNetPaise: 3_000, walletAvailablePaise: 1_000, shortfallPaise: 2_000 })
    const r = await confirmPartial(id)
    expect(r.r.status, JSON.stringify(r.r.body)).toBe(200)
    expect(r.r.body).toMatchObject({ debitedPaise: 1_000, debitKnown: true })
    expect(await wal(uid)).toMatchObject({ available: 0, inTransit: 0 })
    const cid = `clawback_${prow(a, id)}`
    expect(await claws(uid)).toEqual([['dispute', 3_000, 1_000, 2_000]])
    expect((await db.doc(`walletClawbacks/${cid}`).get()).data()).toMatchObject({ transactionId: prow(a, id), reason: 'dispute', status: 'partially_recovered', sourceType: 'registration', sourceId: a.id })
    expect((await dispute(id)).loss).toMatchObject({ kind: 'partial', debitedPaise: 1_000, insolvent: true, debitKnown: true, partial: { clawbackId: cid, outstandingPaise: 2_000, reversalNetPaise: 3_000 } })
    expect((await db.doc(`settlementRequests/${req2.body.id as string}`).get()).data()).toMatchObject({ reserved: false, payoutReview: { status: 'open', reason: 'available_below_reservations', trigger: { kind: 'registration_refund', ref: prow(a, id) } } })
    expect(await walletCheck(uid)).toEqual([])
    expect(await recon(id)).toEqual([]); expect(await recon(a.ptxId)).toEqual([])
    // M14 — recovery: a later release pays the debt first (the existing release-time recovery; no second mechanism)
    await paidFee(uid, 5_000, 4_500)
    expect(await claws(uid)).toEqual([['dispute', 3_000, 3_000, 0]])
    expect(await wal(uid)).toMatchObject({ available: 2_500 })
    expect(await walletCheck(uid)).toEqual([])
    expect((await db.collection('walletClawbacks').where('organizerUid', '==', uid).get()).size).toBe(1)
  }, T)

  // ═══ 16 · concurrent partial-loss attempts ═══════════════════════════════════════════════════════════════════════════
  it('M16a · two requests for the SAME dispute: the second is refused while the first holds the lease; the first applies ONCE', async () => {
    const { uid, a, id } = await partial('m16a')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const a0 = pl.applied
    const first = call(id, preq(3_000))
    await g.entered
    const second = await call(id, preq(3_000))
    expect(second.status).toBe(409); expect(blockerCodes(second)).toContain('another_resume_in_progress')
    g.release()
    expect((await first).status).toBe(200)
    expect(pl.applied).toBe(a0 + 1)
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('M16b · the SAME request sent twice at once (a client retry while in flight): ONE partial loss; the slower call is the idempotent no-op; one completion', async () => {
    const { uid, a, id } = await partial('m16b')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const a0 = pl.applied, w0 = await wal(uid)
    const b = preq(3_000)
    const first = call(id, b)
    await g.entered
    const second = await call(id, b)                                                       // same requestId: continues, applies
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    g.release()
    const r1 = await first
    expect(r1.status, JSON.stringify(r1.body)).toBe(200)
    expect(pl.applied).toBe(a0 + 1)                                                        // the gated call met the row naming the dispute
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 3_000 })
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
    expect(await actions(id)).toEqual(['dispute.partial_loss_confirm_authorized', 'dispute.partial_loss_confirmed'])
  }, T)

  for (const order of ['A first', 'B first'] as const) {
    it(`M16c · two DIFFERENT partial disputes on ONE row, forced order (${order} commits): exactly one partial loss; the other is fenced (C7) with nothing written`, async () => {
      const uid = await organizer('m16c')
      const a = await paidFee(uid, 10_000, 9_000)
      const A = (await partial('m16c', { uid, a, loss: 2_000 })).id
      const B = (await partial('m16c', { uid, a, loss: 1_000 })).id
      const [winner, loser, winExp, loseExp] = order === 'A first' ? [A, B, 1_800, 900] : [B, A, 900, 1_800]
      const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
      const w0 = await wal(uid), f0 = pl.fenced
      const slow = call(loser, preq(loseExp))                                              // authorized + claimed, paused before its transaction
      await g.entered
      const fast = await call(winner, preq(winExp))
      expect(fast.status, JSON.stringify(fast.body)).toBe(200)
      g.release()
      const s = await slow
      expect(s.status).toBe(409); expect(s.body.code).toBe('NOT_COMPLETED')
      expect(blockerCodes(s)).toContain('dispute_partial_loss_present')
      expect(pl.fenced).toBe(f0 + 1)
      expect(await partialState(a.ptxId)).toMatchObject({ disputeIds: [winner], reversedNetPaise: winExp })
      expect(await negRows(uid)).toEqual([[prow(a, winner), -winExp]])
      expect(await wal(uid)).toEqual({ ...w0, available: w0.available - winExp })
      const l = await dispute(loser)
      expect(l.lossApplied).not.toBe(true); expect(l.status).toBe('open'); expect((l.lossResume as Json).state).toBe('not_completed')
      expect(await walletCheck(uid)).toEqual([])
    }, T)
  }

  // ═══ 17 · concurrent refund and partial loss ═════════════════════════════════════════════════════════════════════════
  it('M17a · a gateway partial refund commits WHILE the partial loss waits before its transaction: both apply, the loss counts the refund (one cap)', async () => {
    const { accumulatePaymentRefund: acc } = await import('@/lib/refunds/registrationRefunds')
    const { uid, a, id } = await partial('m17a')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const w0 = await wal(uid)
    const p = call(id, preq(3_000))
    await g.entered
    expect(await acc(a.orderId, `rfnd_pl_${P}_${++n}`, 3_333)).toMatchObject({ partialReversal: { reversalNetPaise: 3_000 } })
    g.release()
    expect((await p).status).toBe(200)
    expect(await ptxDoc(a.ptxId)).toMatchObject({ gatewayPartialRefund: { reversedNetPaise: 3_000, refundedGrossPaise: 3_333 }, disputePartialLoss: { reversedNetPaise: 3_000, lostGrossPaise: 3_333 } })
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 6_000 })
    expect(await reversedTotal(uid, a)).toBe(6_000)
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('M17b · the partial loss commits FIRST, then the refund: the refund counts the dispute (gross + net) — same totals', async () => {
    const { accumulatePaymentRefund: acc } = await import('@/lib/refunds/registrationRefunds')
    const { uid, a, id } = await partial('m17b')
    const w0 = await wal(uid)
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await acc(a.orderId, `rfnd_pl_${P}_${++n}`, 3_333)).toMatchObject({ partialReversal: { reversalNetPaise: 3_000 } })
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 6_000 })
    expect(await reversedTotal(uid, a)).toBe(6_000)
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('M17c · a refund (counted from the gateway, beyond the reserved remainder) that leaves the loss NO LONGER partial commits while the loss waits: the fence refuses it — nothing written by the loss', async () => {
    const { accumulatePaymentRefund: acc } = await import('@/lib/refunds/registrationRefunds')
    const { uid, a, id } = await partial('m17c')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const p = call(id, preq(3_000))
    await g.entered
    // (WS4-G: ₹66.67 is now exactly what the pending reservation leaves refundable — the loss may equal it; ₹70 goes beyond)
    await acc(a.orderId, `rfnd_pl_${P}_${++n}`, 7_000)                                    // charge left 3000: the 3333 loss does not fit
    const w1 = await wal(uid), f1 = await negRows(uid)
    g.release()
    const r = await p
    expect(r.status).toBe(409); expect(blockerCodes(r)).toContain('loss_not_partial')
    expect(await wal(uid)).toEqual(w1); expect(await negRows(uid)).toEqual(f1)
    expect(await partialState(a.ptxId)).toBeUndefined()
    expect((await dispute(id)).lossApplied).not.toBe(true)
  }, T)

  // ═══ 18 · concurrent partial and full loss ═══════════════════════════════════════════════════════════════════════════
  it('M18a · a FULL loss commits while the partial loss waits: the full reversal stands, the partial is fenced (row reversed) — one outcome', async () => {
    const { uid, a, id } = await partial('m18a')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const w0 = await wal(uid)
    const p = call(id, preq(3_000))
    await g.entered
    const F = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, F, 10_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, F, 10_000, 10_000))).toBe(200)
    expect(await rowStatus(a.ptxId)).toBe('disputed')
    g.release()
    const r = await p
    expect(r.status).toBe(409); expect(blockerCodes(r)).toContain('row_not_completed')
    expect(await negRows(uid)).toEqual([])
    expect(await partialState(a.ptxId)).toBeUndefined()
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 9_000 })
    expect(await reversedTotal(uid, a)).toBe(9_000)
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('M18b · the partial loss commits FIRST: a later full LOST on the row goes to review (C7) — one outcome, no second debit', async () => {
    const { uid, a, id } = await partial('m18b')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const f0 = await footprint(uid), c0 = h.calls
    const F = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, F, 10_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, F, 10_000, 10_000))).toBe(200)
    expect((await dispute(F)).reviewReasons).toContain('dispute_partial_loss_present')
    expect(h.calls).toBe(c0); expect(await footprint(uid)).toEqual(f0)
    expect(await rowStatus(a.ptxId)).toBe('completed')
  }, T)

  // ═══ 19 · changed loss amount ═════════════════════════════════════════════════════════════════════════════════════════
  it('M19 · a CHANGED LOST amount is review only — before authorization (refused) and between the claim and the money (fenced)', async () => {
    const { uid, a, id } = await partial('m19')
    expect(await hook(pbody('payment.dispute.lost', a, id, 3_500, 10_000))).toBe(200)
    expect((await dispute(id)).reviewReasons).toContain('lost_amount_changed')
    const f0 = await footprint(uid)
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toEqual(expect.arrayContaining(['unresolved_reason:lost_amount_changed']))
    expect(await footprint(uid)).toEqual(f0)
    // between the claim and the money
    const z = await partial('m19b')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const fz = await footprint(z.uid)
    const p = call(z.id, preq(3_000))
    await g.entered
    expect(await hook(pbody('payment.dispute.lost', z.a, z.id, 3_500, 10_000))).toBe(200)
    g.release()
    const rz = await p
    expect(rz.status).toBe(409); expect(blockerCodes(rz)).toEqual(expect.arrayContaining(['unresolved_reason:lost_amount_changed']))
    expect(await footprint(z.uid)).toEqual(fz)
  }, T)

  // ═══ 21 · WON after a partial loss ════════════════════════════════════════════════════════════════════════════════════
  it('M21 · WON after the partial loss: review only (won_after_lost) — no credit, the loss stands', async () => {
    const { uid, a, id } = await partial('m21')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const f0 = await footprint(uid), d0 = await dispute(id)
    expect(await hook(pbody('payment.dispute.won', a, id, 3_333, 10_000))).toBe(200)
    const d = await dispute(id)
    expect(d).toMatchObject({ status: 'lost', lossApplied: true, reviewOpen: true }); expect(d.reviewReasons).toContain('won_after_lost')
    expect(d.loss).toEqual(d0.loss)
    expect(await footprint(uid)).toEqual(f0)
    expect(await partialState(a.ptxId)).toMatchObject({ disputeIds: [id], reversedNetPaise: 3_000 })
  }, T)

  // ═══ 24 · recovery: crashes, takeover, stale generation — no duplicate ledger or clawback writes ═══════════════════════
  it('M24a · a crash AFTER the partial loss committed: the SAME request completes the bookkeeping only (one row, one clawback, one debit)', async () => {
    const uid = await organizer('m24a')
    const a = await paidFee(uid, 10_000, 9_000)
    await payOut(uid, 8_000)                                                               // a shortfall: a clawback is written
    const { id } = await partial('m24a', { uid, a })
    const a0 = pl.applied
    const b = preq(3_000)
    pl.crashAfter = true
    const r1 = await call(id, b)
    expect(r1.status).toBe(500); expect(r1.body.code).toBe('RESUME_INTERRUPTED')
    pl.crashAfter = false
    expect(pl.applied).toBe(a0 + 1)
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true, loss: { kind: 'partial' }, lossResume: { state: 'executing' } })
    const v = await getView(id)
    expect(v.processing).toMatchObject({ phase: 'loss_applied_completion_pending' })
    const f1 = await footprint(uid)
    const r2 = await call(id, b)
    // the partial loss and its summary committed TOGETHER, so the retry finds the loss applied: bookkeeping only
    expect(r2.status, JSON.stringify(r2.body)).toBe(200); expect(r2.body).toMatchObject({ ok: true, outcome: 'already_applied', generation: 1, reversalAttribution: 'unknown' })
    expect(pl.applied).toBe(a0 + 1)
    expect(await footprint(uid)).toEqual(f1)
    expect(await claws(uid)).toEqual([['dispute', 3_000, 1_000, 2_000]])
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
    expect(await dispute(id)).toMatchObject({ reviewOpen: false, adminConfirmation: { action: 'confirm_partial_loss' }, lossResume: { state: 'completed' } })
    expect(await recon(id)).toEqual([])
  }, T)

  it('M24b · a failure BEFORE the transaction: nothing written; the SAME request then applies once', async () => {
    const { uid, a, id } = await partial('m24b')
    const f0 = await footprint(uid), a0 = pl.applied
    const b = preq(3_000)
    pl.failBefore = true
    expect((await call(id, b)).status).toBe(500)
    pl.failBefore = false
    expect(await footprint(uid)).toEqual(f0); expect((await dispute(id)).lossApplied).not.toBe(true)
    expect((await call(id, b)).status).toBe(200)
    expect(pl.applied).toBe(a0 + 1)
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
  }, T)

  it('M24c · an ABANDONED request (committed, lease expired): a NEW request takes over for the bookkeeping only — never the money', async () => {
    const { uid, a, id } = await partial('m24c')
    const b = preq(3_000)
    pl.crashAfter = true
    expect((await call(id, b)).status).toBe(500)
    pl.crashAfter = false
    await expire(id)
    const f1 = await footprint(uid), c1 = pl.calls
    const v = await getView(id)
    expect(v.actions.confirm_partial_loss).toMatchObject({ eligible: true })
    const b2 = preq(3_000)
    const r = await call(id, b2)
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.body).toMatchObject({ outcome: 'already_applied', generation: 2 })
    expect(pl.calls).toBe(c1)                                                              // the money step never ran
    expect(await footprint(uid)).toEqual(f1)
    expect(await audit(id, 'authorized', b2.requestId as string)).toMatchObject({ metadata: expect.objectContaining({ takeover: true, takeoverRecovery: true, path: 'takeover_recovery', setAsideBlockers: ['loss_already_applied'] }) })
    expect(await dispute(id)).toMatchObject({ reviewOpen: false, adminConfirmation: { requestId: b2.requestId }, lossResume: { generation: 2, state: 'completed' } })
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
  }, T)

  it('M24d · a STALE generation stays fenced: an expired request waiting before its transaction is superseded by a takeover; one partial loss', async () => {
    const { uid, a, id } = await partial('m24d')
    const g = (() => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } })()
    const a0 = pl.applied, f0 = pl.fenced
    const old = call(id, preq(3_000))
    await g.entered
    await expire(id)
    const nw = await call(id, preq(3_000))
    expect(nw.status, JSON.stringify(nw.body)).toBe(200); expect(nw.body.generation).toBe(2)
    g.release()
    const o = await old
    expect(o.status).toBe(409); expect(o.body.code).toBe('SUPERSEDED')
    expect(pl.applied).toBe(a0 + 1); expect(pl.fenced).toBe(f0 + 1)
    expect(await negRows(uid)).toEqual([[prow(a, id), -3_000]])
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  // ═══ WS4-F (F1) · review acknowledgement after a partial loss ════════════════════════════════════════════════════════
  it('M25 · a review opened AFTER a partial loss (a CLOSED delivery) is acknowledgeable — metadata only; refused when the evidence disagrees', async () => {
    const { acknowledgeDisputeReview, readDisputeDetail } = await import('@/lib/disputes/disputeReview')
    const { uid, a, id } = await partial('m25')
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await hook(pbody('payment.dispute.closed', a, id, 3_333, 10_000))).toBe(200)
    const d0 = await dispute(id)
    expect(d0).toMatchObject({ status: 'lost', lossApplied: true, reviewOpen: true }); expect(d0.reviewReasons).toContain('closed_without_outcome')
    expect((await readDisputeDetail(id))?.acknowledgement).toEqual({ eligible: true, blockers: [] })
    const f0 = await footprint(uid)
    const ack = await acknowledgeDisputeReview({ disputeId: id, adminUid: SUPER, reason: 'Closed after the confirmed partial loss.', requestId: rid() })
    expect(ack).toMatchObject({ ok: true, replayed: false })
    const d1 = await dispute(id)
    expect(d1).toMatchObject({ reviewOpen: false, status: 'lost', lossApplied: true }); expect(d1.loss).toEqual(d0.loss)
    expect(await footprint(uid)).toEqual(f0)
    // inconsistent evidence (another dispute id on the row) ⇒ refused inside the transaction, nothing written
    const z = await partial('m25b')
    expect((await confirmPartial(z.id)).r.status).toBe(200)
    expect(await hook(pbody('payment.dispute.closed', z.a, z.id, 3_333, 10_000))).toBe(200)
    await db.doc(`platformTransactions/${z.a.ptxId}`).update({ 'disputePartialLoss.disputeIds': [z.id, 'disp_other'] })
    const r = await acknowledgeDisputeReview({ disputeId: z.id, adminUid: SUPER, reason: 'Should be refused.', requestId: rid() })
    expect(r).toMatchObject({ ok: false, status: 409, code: 'NOT_ACKNOWLEDGEABLE' })
    expect((r as { blockers: Array<{ code: string }> }).blockers.map(x => x.code)).toContain('partial_loss_ambiguous')
    expect((await dispute(z.id)).reviewOpen).toBe(true)
    // the negative row missing ⇒ refused
    await db.doc(`platformTransactions/${z.a.ptxId}`).update({ 'disputePartialLoss.disputeIds': [z.id] })
    await db.doc(`platformTransactions/${prow(z.a, z.id)}`).delete()
    const r2 = await acknowledgeDisputeReview({ disputeId: z.id, adminUid: SUPER, reason: 'Should be refused.', requestId: rid() })
    expect((r2 as { blockers: Array<{ code: string }> }).blockers.map(x => x.code)).toContain('partial_loss_row_missing')
  }, T)

  // ═══ WS4-F helpers: the REAL refund functions (reservation transaction, gateway accumulator, manual maker / checker) ════
  const claimRefund = async (a: { id: string; orderId: string; paymentId: string }, amount: number | undefined, key: string | null = null) => {
    const { claimRefundOperation } = await import('@/lib/refunds/refundOperationStore')
    return claimRefundOperation({ registrationId: a.id, orderId: a.orderId, paymentId: a.paymentId, callerUid: SUPER, requestedPaise: amount, operationKey: key })
  }
  /** the gateway confirms a claimed operation (refund.processed naming the operation in its notes) */
  const processRefund = async (a: { orderId: string }, operationId: string, amount: number) => {
    const { accumulatePaymentRefund } = await import('@/lib/refunds/registrationRefunds')
    return accumulatePaymentRefund(a.orderId, `rfnd_pl_${P}_${++n}`, amount, { noteOperationId: operationId })
  }
  const manualRequest = async (a: { id: string }, amount: number) => {
    const { requestManualRefund } = await import('@/lib/refunds/manualRefunds')
    return requestManualRefund({ registrationId: a.id, requestKey: `plmr${P}k${String(++n).padStart(6, '0')}`, amountPaise: amount, method: 'bank_transfer', recipientName: 'Synthetic Attendee', recipientDetail: '123456789012', reason: 'Goodwill refund for the attendee', adminUid: SUPER })
  }
  const manualComplete = async (id: string) => {
    const { completeManualRefund } = await import('@/lib/refunds/manualRefunds')
    return completeManualRefund({ id, adminUid: SUPER2, reference: `PLUTR${P}${++n}`, transferredOn: '2026-10-20', note: 'Transfer confirmed on bank statement' })
  }
  /** a gate on the FULL reversal (the head's wrapper of reversePlatformTransactionAndDebit) */
  const hgate = () => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); h.gates.push({ entered, wait }); return { entered: e, release: rel } }
  const plgate = () => { let entered!: () => void, rel!: () => void; const e = new Promise<void>(r => { entered = r }); const wait = new Promise<void>(r => { rel = r }); pl.gates.push({ entered, wait }); return { entered: e, release: rel } }
  const opsOf = async (a: { orderId: string }) => Object.values(((await db.doc(`paymentIntents/${a.orderId}`).get()).get('refundOperations') ?? {}) as Record<string, Json>)
  /** Σ organizer net reversed for a settlement: every child reversal row (parentTransactionId) + an in-place remainder */
  const organizerReversed = async (a: { ptxId: string }) => {
    const kids = (await db.collection('platformTransactions').where('parentTransactionId', '==', a.ptxId).get()).docs.reduce((s, d) => s - (d.get('netSettlementPaise') as number), 0)
    const r = (await ptxDoc(a.ptxId))!
    return kids + (r.status === 'refunded' || r.status === 'disputed' ? (r.netSettlementPaise as number) - kids : 0)
  }

  // ═══ WS4-F (F1) · confirmed FULL loss acknowledgement ═════════════════════════════════════════════════════════════════
  it('M27 · F1 full: a review opened after confirm_full_loss is acknowledgeable (row disputed, historical reasons resolved by the server); a new WON reason or tampered metadata still blocks', async () => {
    const { acknowledgeDisputeReview } = await import('@/lib/disputes/disputeReview')
    const setup = async (tag: string) => {
      const uid = await organizer(tag)
      const a = await paidFee(uid, 10_000, 9_000)
      const id = `disp_pl_${P}_${++n}`
      expect(await hook(pbody('payment.dispute.closed', a, id, 10_000, 10_000))).toBe(200)            // S5: in review first
      expect(await hook(pbody('payment.dispute.lost', a, id, 10_000, 10_000))).toBe(200)              // then the clean LOST
      const r = await call(id, { action: 'confirm_full_loss', reason: 'The Dashboard shows this chargeback lost.', requestId: rid(), dashboardVerified: true, expectedReversalNetPaise: 9_000 })
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: true, reviewOpen: false, reviewResolution: { via: 'confirm_full_loss' }, adminConfirmation: { action: 'confirm_full_loss' } })
      expect(await rowStatus(a.ptxId)).toBe('disputed')
      expect(await hook(pbody('payment.dispute.closed', a, id, 10_000, 10_000))).toBe(200)            // a LATER closed delivery
      expect((await dispute(id)).reviewOpen).toBe(true)
      return { uid, a, id }
    }
    const ack = (id: string) => acknowledgeDisputeReview({ disputeId: id, adminUid: SUPER, reason: 'Closed after the confirmed full loss.', requestId: rid() })
    const x = await setup('m27')
    const f0 = await footprint(x.uid)
    expect(await ack(x.id)).toMatchObject({ ok: true, replayed: false })
    expect((await dispute(x.id)).reviewOpen).toBe(false); expect(await footprint(x.uid)).toEqual(f0)
    // a NEW reason (WON after the loss) blocks
    expect(await hook(pbody('payment.dispute.won', x.a, x.id, 10_000, 10_000))).toBe(200)
    const w = await ack(x.id)
    expect(w).toMatchObject({ ok: false, code: 'NOT_ACKNOWLEDGEABLE' }); expect((w as { blockers: Array<{ code: string }> }).blockers.map(b => b.code)).toContain('unresolved_reason:won_after_lost')
    // tampered resolution metadata (the confirmation's action) ⇒ the historical reason is unresolved again
    const y = await setup('m27b')
    await db.doc(`paymentDisputes/${y.id}`).update({ 'adminConfirmation.action': 'confirm_partial_loss' })
    const t = await ack(y.id)
    expect((t as { blockers: Array<{ code: string }> }).blockers.map(b => b.code)).toContain('unresolved_reason:lost_while_in_review')
    // the full-loss evidence is still required: the row no longer 'disputed' ⇒ refused
    await db.doc(`paymentDisputes/${y.id}`).update({ 'adminConfirmation.action': 'confirm_full_loss' })
    await db.doc(`platformTransactions/${y.a.ptxId}`).update({ status: 'completed' })
    const e = await ack(y.id)
    expect((e as { blockers: Array<{ code: string }> }).blockers.map(b => b.code)).toContain('ledger_not_reversed_by_this_dispute')
    expect((await dispute(y.id)).reviewOpen).toBe(true)
  }, T)

  // ═══ WS4-F (F2) · the refundable GROSS after a dispute chargeback (paise; ₹100 = 10,000) ══════════════════════════════
  it('F2.1 · F2.2 · F2.8 · partial loss ₹33.33 on ₹100: a ₹66.67 refund is allowed (partial kind), ₹66.68 is refused; the chargeback is counted once', async () => {
    const { a, id } = await partial('f21')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const over = await claimRefund(a, 6_668)
    expect(over).toMatchObject({ ok: false, status: 422, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(await opsOf(a)).toEqual([])                                                     // nothing reserved
    expect(await claimRefund(a, undefined)).toMatchObject({ ok: false, code: 'AMOUNT_REQUIRED' })   // the legacy "whole charge" is gone
    const ok = await claimRefund(a, 6_667)
    expect(ok).toMatchObject({ ok: true, resumed: false, operation: { kind: 'partial', amountPaise: 6_667, status: 'initiating' }, balance: { chargedPaise: 10_000, refundedPaise: 0, inFlightPaise: 0, disputeRecoveredPaise: 3_333, remainingPaise: 6_667 } })
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'NOTHING_LEFT_TO_REFUND' })
  }, T)

  it('F2.3 · F2.5 · F2.6 · partial loss + a ₹40 gateway refund leaves ₹26.67; concurrent reservations can never jointly exceed it; a retried operation is never reserved twice', async () => {
    const { uid, a, id } = await partial('f23')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const c = await claimRefund(a, 4_000)
    expect(c.ok).toBe(true)
    const opId = (c as { operation: { operationId: string } }).operation.operationId
    // F2.6 — the same operation retried: never a second reservation
    expect(await claimRefund(a, 4_000, opId)).toMatchObject({ ok: false, code: 'REFUND_IN_PROGRESS' })
    expect(await claimRefund(a, 4_001, opId)).toMatchObject({ ok: false, code: 'OPERATION_CONFLICT' })
    expect((await opsOf(a)).length).toBe(1)
    // F2.5 — while ₹40 is in flight, ₹30 more does not fit in the ₹26.67 left
    expect(await claimRefund(a, 3_000)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    // the gateway confirms the ₹40: the organizer's share through the SHARED cap (round(9000×4000÷10000) = 3600)
    expect(await processRefund(a, opId, 4_000)).toMatchObject({ kind: 'partial', partialReversal: { reversalNetPaise: 3_600 } })
    expect(await claimRefund(a, 2_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    // F2.11 — two reservations racing for the ₹26.67 left: exactly one wins (they serialize on the payment intent)
    const both = await Promise.all([claimRefund(a, 2_000), claimRefund(a, 2_000)])
    expect(both.filter(x => x.ok).length).toBe(1)
    expect(both.find(x => !x.ok)).toMatchObject({ code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    const winner = both.find(x => x.ok) as { operation: { operationId: string } }
    expect(await claimRefund(a, 668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    // the exact remainder while ₹20 is in flight: the EXISTING rule — completing what is left waits for the in-flight refund
    expect(await claimRefund(a, 667)).toMatchObject({ ok: false, code: 'REFUND_IN_PROGRESS' })
    await processRefund(a, winner.operation.operationId, 2_000)
    // confirmed: now the ₹6.67 left is refundable (a PARTIAL refund — after a chargeback, refunds alone never complete the charge)
    expect(await claimRefund(a, 667)).toMatchObject({ ok: true, operation: { kind: 'partial' }, balance: { refundedPaise: 6_000, inFlightPaise: 0, disputeRecoveredPaise: 3_333, remainingPaise: 667 } })
    expect(await organizerReversed(a)).toBeLessThanOrEqual(9_000)
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('F2.4 · partial loss + manual refunds: the manual request is capped by the same refundable gross (₹66.68 refused, ₹66.67 allowed)', async () => {
    const { uid, a, id } = await partial('f24')
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await manualRequest(a, 6_668)).toMatchObject({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    const m = await manualRequest(a, 6_667)
    expect(m.ok, JSON.stringify(m)).toBe(true)
    const done = await manualComplete((m as { record: { id: string } }).record.id)
    expect(done.ok, JSON.stringify(done)).toBe(true)
    // the organizer's share of the manual refund completes the gross: EXACTLY the net left (9000 − 3000 = 6000)
    expect(await organizerReversed(a)).toBe(9_000)
    expect(await walletCheck(uid)).toEqual([])
    expect(await manualRequest(a, 1)).toMatchObject({ ok: false })
  }, T)

  it('F2.7 · F2.9 · a FULL dispute loss leaves nothing refundable (gateway: NOTHING_LEFT_TO_REFUND; manual: LEDGER_REVERSED); an ordinary payment is unchanged (the legacy full refund is FINAL)', async () => {
    const uid = await organizer('f27')
    const a = await paidFee(uid, 10_000, 9_000)
    const F = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, F, 10_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, F, 10_000, 10_000))).toBe(200)
    expect(await rowStatus(a.ptxId)).toBe('disputed')
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'NOTHING_LEFT_TO_REFUND' })
    expect(await manualRequest(a, 1)).toMatchObject({ ok: false, code: 'LEDGER_REVERSED' })
    // an ordinary payment (no dispute): unchanged — the whole charge, kind final
    const b = await paidFee(uid, 10_000, 9_000)
    expect(await claimRefund(b, undefined)).toMatchObject({ ok: true, operation: { kind: 'final', amountPaise: 10_000 }, balance: { disputeRecoveredPaise: 0, remainingPaise: 10_000 } })
  }, T)

  it('F2.12 · G1 · a refund reserved while the partial loss waits: the PENDING reservation already caps it (₹70 refused, ₹66.67 allowed); the loss then still applies — total recovery is exactly the charge', async () => {
    const { uid, a, id } = await partial('f212')
    const w0 = await wal(uid)
    const g = plgate()
    const p = call(id, preq(3_000))
    await g.entered
    expect(await claimRefund(a, 7_000)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })   // WS4-G: ₹33.33 is reserved
    const c = await claimRefund(a, 6_667)
    expect(c).toMatchObject({ ok: true, operation: { kind: 'partial' }, balance: { disputePendingPaise: 3_333, disputeRecoveredPaise: 0, remainingPaise: 6_667 } })
    g.release()
    const r = await p
    expect(r.status, JSON.stringify(r.body)).toBe(200)                                        // reserved ⇒ the loss may equal the charge left
    expect(await intentEntries(a)).toEqual({})                                               // converted: pending → confirmed
    await processRefund(a, (c as { operation: { operationId: string } }).operation.operationId, 6_667)
    expect(await organizerReversed(a)).toBe(9_000)                                           // 3000 (loss) + 6000 (refund) — exactly the net
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 9_000 })
    expect(await walletCheck(uid)).toEqual([])
    expect(await recon(a.orderId)).not.toContain('refund_exceeds_charge')
    // the reverse order (loss first): the refund is capped by the chargeback
    const z = await partial('f212b')
    expect((await confirmPartial(z.id)).r.status).toBe(200)
    expect(await claimRefund(z.a, 7_000)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
  }, T)

  it('F2.10 · reconciliation: refunds + the dispute partial chargeback above the charge ⇒ refund_exceeds_charge (read-only, nothing repaired); a clean payment reports nothing', async () => {
    const { a, id } = await partial('f210')
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await recon(a.orderId)).not.toContain('refund_exceeds_charge')
    // corrupted: a counted refund of ₹70 (only ₹66.67 was refundable)
    await db.doc(`paymentIntents/${a.orderId}`).update({ 'gatewayRefundsPaise.rfnd_corrupt': 7_000 })
    expect(await recon(a.orderId)).toContain('refund_exceeds_charge')
    expect((await db.doc(`paymentIntents/${a.orderId}`).get()).get('gatewayRefundsPaise')).toEqual({ rfnd_corrupt: 7_000 })   // never repaired
  }, T)

  // ═══ WS4-F (F3.1) · manual refund versus partial dispute loss — both orders, at the transaction boundary ════════════════
  it('F3.1-A · manual refund FIRST (completed, and merely requested): the partial-loss confirmation is refused (C6) — no organizer debit by the loss', async () => {
    const { uid, a, id } = await partial('f31a')
    const m = await manualRequest(a, 2_000)
    expect(m.ok).toBe(true)
    // requested, not yet completed: C6 already blocks (the intent records it)
    const r1 = await call(id, preq(3_000))
    expect(r1.status).toBe(409); expect(blockerCodes(r1)).toContain('manual_refund_present')
    expect((await manualComplete((m as { record: { id: string } }).record.id)).ok).toBe(true)
    const w0 = await wal(uid), c0 = pl.calls
    const r2 = await call(id, preq(3_000))
    expect(r2.status).toBe(409); expect(blockerCodes(r2)).toContain('manual_refund_present')
    expect(pl.calls).toBe(c0); expect(await wal(uid)).toEqual(w0)
    expect(await partialState(a.ptxId)).toBeUndefined()
    const d = await dispute(id)
    expect(d.lossApplied).not.toBe(true); expect(d.reviewOpen).toBe(true)
    expect(await actions(id)).toEqual([])                                                  // refused at authorization: no audit fact
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('F3.1-A′ · a manual refund REQUESTED while the partial loss waits before its transaction: the fence refuses the loss (C6), nothing written', async () => {
    const { uid, a, id } = await partial('f31a2')
    const g = plgate()
    const p = call(id, preq(3_000))
    await g.entered
    expect((await manualRequest(a, 2_000)).ok).toBe(true)
    const w1 = await wal(uid), f1 = pl.fenced
    g.release()
    const r = await p
    expect(r.status).toBe(409); expect(r.body.code).toBe('NOT_COMPLETED'); expect(blockerCodes(r)).toContain('manual_refund_present')
    expect(pl.fenced).toBe(f1 + 1); expect(await wal(uid)).toEqual(w1); expect(await partialState(a.ptxId)).toBeUndefined()
    expect((await dispute(id)).lossResume).toMatchObject({ state: 'not_completed' })
  }, T)

  it('F3.1-B · partial loss FIRST: the manual refund is capped by the refundable gross and the shared net cap — no excess attendee recovery, no duplicate debit', async () => {
    const { uid, a, id } = await partial('f31b')
    expect((await confirmPartial(id)).r.status).toBe(200)
    const w0 = await wal(uid)
    expect(await manualRequest(a, 7_000)).toMatchObject({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    const m = await manualRequest(a, 6_667)
    expect(m.ok).toBe(true)
    expect((await manualComplete((m as { record: { id: string } }).record.id)).ok).toBe(true)
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 6_000 })              // only the net left: 9000 − 3000
    expect(await organizerReversed(a)).toBe(9_000)
    expect((await db.collection('platformTransactions').where('parentTransactionId', '==', a.ptxId).get()).size).toBe(2)   // the loss row + ONE manual row
    expect(await walletCheck(uid)).toEqual([])
    expect(await recon(a.orderId)).not.toContain('refund_exceeds_charge')
  }, T)

  // ═══ WS4-F (F3.2) · webhook-PENDING full loss versus partial-loss confirmation (the real two-transaction webhook) ══════
  it('F3.2-a · a second dispute\'s full LOST is recorded and its reversal is PAUSED: the partial confirmation is refused (competing_pending_loss); the full reversal then applies once', async () => {
    const { uid, a, id } = await partial('f32a')
    const w0 = await wal(uid), r0 = h.reversals
    const B = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, B, 10_000, 10_000))).toBe(200)
    const g = hgate()
    const webhook = hook(pbody('payment.dispute.lost', a, B, 10_000, 10_000))
    await g.entered                                                                        // transaction 1 committed; the reversal waits
    expect(await dispute(B)).toMatchObject({ status: 'lost', lossApplied: false })
    const c0 = pl.calls
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toContain('competing_pending_loss')
    expect(pl.calls).toBe(c0)
    g.release()
    expect(await webhook).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await dispute(B)).toMatchObject({ status: 'lost', lossApplied: true })
    expect(await rowStatus(a.ptxId)).toBe('disputed'); expect(await partialState(a.ptxId)).toBeUndefined()
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 9_000 })
    expect(await organizerReversed(a)).toBe(9_000)
    expect((await dispute(id)).lossApplied).not.toBe(true)
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  it('F3.2-b · the partial confirmation waits before its transaction, the full LOST commits transaction 1 and its reversal is paused: the partial is FENCED (competing_pending_loss); the full reversal then applies once', async () => {
    const { uid, a, id } = await partial('f32b')
    const w0 = await wal(uid), r0 = h.reversals, f0 = pl.fenced
    const B = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, B, 10_000, 10_000))).toBe(200)
    const pg = plgate()
    const p = call(id, preq(3_000))
    await pg.entered                                                                       // A authorized + claimed, before its transaction
    const g = hgate()
    const webhook = hook(pbody('payment.dispute.lost', a, B, 10_000, 10_000))
    await g.entered                                                                        // B: lost, not applied; its reversal waits
    pg.release()
    const r = await p
    expect(r.status).toBe(409); expect(r.body.code).toBe('NOT_COMPLETED'); expect(blockerCodes(r)).toContain('competing_pending_loss')
    expect(pl.fenced).toBe(f0 + 1); expect(await partialState(a.ptxId)).toBeUndefined()
    g.release()
    expect(await webhook).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 9_000 })
    expect(await organizerReversed(a)).toBe(9_000)
    expect(await dispute(id)).toMatchObject({ lossResume: { state: 'not_completed' } })
    expect(await walletCheck(uid)).toEqual([])
  }, T)

  // ═══ WS4-G · PENDING partial chargeback reservations (the verified LOST webhook reserves gross; never a debit) ══════════
  const intentEntries = async (a: { orderId: string }) => ((await db.doc(`paymentIntents/${a.orderId}`).get()).get('disputeChargebacks') ?? {}) as Record<string, Json>
  /** a partial LOST recorded through the real webhook WITHOUT confirming it */
  const lostOnly = async (a: Awaited<ReturnType<typeof paidFee>>, loss: number, o: { deducted?: number; gross?: number } = {}) => {
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, loss, o.gross ?? 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, id, loss, o.gross ?? 10_000, o.deducted))).toBe(200)
    return id
  }

  it('G0 · the webhook reserves ONLY validated partial evidence — no organizer debit, row, clawback or wallet movement; nothing for a merely opened dispute', async () => {
    const uid = await organizer('g0')
    const a = await paidFee(uid, 10_000, 9_000)
    const f0 = await footprint(uid)
    const opened = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, opened, 3_333, 10_000))).toBe(200)
    expect(await intentEntries(a)).toEqual({})                                               // opened only: nothing reserved
    const id = await lostOnly(a, 3_333)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'pending', amountPaise: 3_333, reason: null, eventType: 'payment.dispute.lost', deliveryKey: expect.any(String) }) })
    const f1 = await footprint(uid)
    expect([f1.balances, f1.clawbacks, f1.payouts, f1.refunds, f1.commsTx, f1.comms, f1.rows]).toEqual([f0.balances, f0.clawbacks, f0.payouts, f0.refunds, f0.commsTx, f0.comms, f0.rows])
    expect((await dispute(id)).lossApplied).not.toBe(true)
  }, T)

  it('G1′ · ₹33.33 pending: a gateway reservation of ₹66.68 is refused, ₹66.67 allowed; a manual request is capped the same way (G3); the display matches the server', async () => {
    const { computeRefundability } = await import('@/lib/refunds/refundRequests')
    const uid = await organizer('g1')
    const a = await paidFee(uid, 10_000, 9_000)
    await lostOnly(a, 3_333)
    const reg = (await db.doc(`registrations/${a.id}`).get()).data()!, intent = (await db.doc(`paymentIntents/${a.orderId}`).get()).data()!, row = (await ptxDoc(a.ptxId))!
    expect(computeRefundability(reg, intent, false, row)).toMatchObject({ remainingPaise: 6_667, disputePendingPaise: 3_333, disputeConfirmedPaise: 0, reasons: [] })
    expect(await claimRefund(a, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(await manualRequest(a, 6_668)).toMatchObject({ ok: false, code: 'EXCEEDS_REFUNDABLE' })
    expect(await manualRequest(a, 6_667)).toMatchObject({ ok: true })
  }, T)

  it('G2 · a gateway refund reserved BEFORE the LOST: the LOST no longer fits ⇒ the evidence is ambiguous (refunds fail closed) and the confirmation refuses — the earlier refund is not undone', async () => {
    const uid = await organizer('g2')
    const a = await paidFee(uid, 10_000, 9_000)
    expect((await claimRefund(a, 7_000)).ok).toBe(true)                                     // ₹70 in flight first
    const id = await lostOnly(a, 3_333)                                                      // ₹33.33 > the ₹30 still refundable
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'ambiguous', reason: 'loss_exceeds_refundable_charge', amountPaise: null }) })
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toEqual(expect.arrayContaining(['dispute_chargeback_ambiguous', 'loss_not_partial']))
    expect(await partialState(a.ptxId)).toBeUndefined()
  }, T)

  it('G4 · a manual refund BEFORE the LOST: the reservation is recorded within what is left, and the confirmation refuses (C6) — no organizer debit by the loss', async () => {
    const uid = await organizer('g4')
    const a = await paidFee(uid, 10_000, 9_000)
    const m1 = await manualRequest(a, 2_000)
    expect(m1.ok).toBe(true)
    // (a pending manual refund puts the registration in refund_pending — any further request is NOT_PAID until it completes)
    expect((await manualComplete((m1 as { record: { id: string } }).record.id)).ok).toBe(true)
    const id = await lostOnly(a, 3_333)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'pending', amountPaise: 3_333 }) })
    const w0 = await wal(uid)
    const r = await call(id, preq(3_000))
    expect(r.status).toBe(409); expect(blockerCodes(r)).toContain('manual_refund_present')
    expect(await wal(uid)).toEqual(w0)
    expect(await manualRequest(a, 4_668)).toMatchObject({ ok: false, code: 'EXCEEDS_REFUNDABLE' })   // 10000 − 2000 − 3333 = 4667
    expect(await manualRequest(a, 4_667)).toMatchObject({ ok: true })
    // a manual request blocked by an AMBIGUOUS LOST
    const b = await paidFee(uid, 10_000, 9_000)
    const m2 = await manualRequest(b, 7_000)
    expect(m2.ok).toBe(true)
    expect((await manualComplete((m2 as { record: { id: string } }).record.id)).ok).toBe(true)
    await lostOnly(b, 3_333)                                                                // > the 3000 left ⇒ ambiguous
    expect(await manualRequest(b, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
  }, T)

  it('G5 · G7 · the pending reservation converts to the CONFIRMED partial loss exactly once (never both); a retried confirmation never debits twice; the cap is unchanged by the conversion', async () => {
    const uid = await organizer('g5')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333)
    const before = await claimRefund(a, 6_668)
    expect(before).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    const w0 = await wal(uid)
    const { b, r } = await confirmPartial(id)
    expect(r.status).toBe(200)
    expect(await intentEntries(a)).toEqual({})
    expect(await partialState(a.ptxId)).toMatchObject({ disputeIds: [id], lostGrossPaise: 3_333 })
    expect(await call(id, b)).toMatchObject({ status: 200, body: { replayed: true } })
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 3_000 })
    expect(await claimRefund(a, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })   // still ₹66.67: counted once
    expect(await claimRefund(a, 6_667)).toMatchObject({ ok: true, balance: { disputeRecoveredPaise: 3_333, disputePendingPaise: 0 } })
  }, T)

  it('G6 · a duplicate LOST (same delivery, same body under a new id) never duplicates or changes the reservation; a changed amount makes it ambiguous (fail closed)', async () => {
    const uid = await organizer('g6')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, 3_333, 10_000))).toBe(200)
    const raw = pbody('payment.dispute.lost', a, id, 3_333, 10_000)
    const eid = `evt_pl_${P}_${++n}`
    expect(await hookAs(raw, eid)).toBe(200)
    const e0 = await intentEntries(a)
    expect(await hookAs(raw, eid)).toBe(200)
    expect(await hookAs(raw, `evt_pl_${P}_${++n}`)).toBe(200)
    expect(await intentEntries(a)).toEqual(e0)
    expect(await hook(pbody('payment.dispute.lost', a, id, 3_500, 10_000))).toBe(200)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'ambiguous', reason: 'lost_amount_changed' }) })
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
  }, T)

  it('G-amb · mismatched amount / amount_deducted evidence is never reserved as an amount: ambiguous ⇒ every refund path refuses; the display says so', async () => {
    const { computeRefundability } = await import('@/lib/refunds/refundRequests')
    const uid = await organizer('gamb')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333, { deducted: 3_000 })
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'ambiguous', reason: 'partial_amount_disagrees', amountPaise: null }) })
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, status: 409, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    expect(await manualRequest(a, 1)).toMatchObject({ ok: false, status: 409, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    const reg = (await db.doc(`registrations/${a.id}`).get()).data()!, intent = (await db.doc(`paymentIntents/${a.orderId}`).get()).data()!
    expect(computeRefundability(reg, intent, false, await ptxDoc(a.ptxId))).toMatchObject({ remainingPaise: 0, reasons: ['chargeback_under_review'] })
  }, T)

  it('G8 · two refund reservations racing for the gross left after a PENDING chargeback: exactly one wins', async () => {
    const uid = await organizer('g8')
    const a = await paidFee(uid, 10_000, 9_000)
    await lostOnly(a, 3_333)
    const both = await Promise.all([claimRefund(a, 4_000), claimRefund(a, 4_000)])
    expect(both.filter(x => x.ok).length).toBe(1)
    expect(both.find(x => !x.ok)).toMatchObject({ code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
  }, T)

  it('G9 · G11 · two disputes reserve side by side (never overwritten); confirming one converts ONLY its own entry; the other stays reserved (C7 refuses it — fail closed)', async () => {
    const uid = await organizer('g9')
    const a = await paidFee(uid, 10_000, 9_000)
    const A = await lostOnly(a, 2_000), B = await lostOnly(a, 1_000)
    expect(await intentEntries(a)).toEqual({ [A]: expect.objectContaining({ state: 'pending', amountPaise: 2_000 }), [B]: expect.objectContaining({ state: 'pending', amountPaise: 1_000 }) })
    expect(await claimRefund(a, 7_001)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect((await confirmPartial(A)).r.status).toBe(200)
    expect(await intentEntries(a)).toEqual({ [B]: expect.objectContaining({ state: 'pending', amountPaise: 1_000 }) })
    expect(await claimRefund(a, 7_001)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })   // 2000 confirmed + 1000 pending
    expect(blockerCodes(await call(B, preq(900)))).toContain('dispute_partial_loss_present')
    expect(await intentEntries(a)).toEqual({ [B]: expect.objectContaining({ state: 'pending' }) })
  }, T)

  it('G10 · CLOSED and WON never release a pending reservation (no automatic release; no time expiry)', async () => {
    const uid = await organizer('g10')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333)
    expect(await hook(pbody('payment.dispute.closed', a, id, 3_333, 10_000))).toBe(200)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'pending', amountPaise: 3_333 }) })
    expect(await hook(pbody('payment.dispute.won', a, id, 3_333, 10_000))).toBe(200)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'pending', amountPaise: 3_333 }) })
    expect(await claimRefund(a, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
  }, T)

  it('G12 · reconciliation: a stale (pending + confirmed) reservation, ambiguous evidence and a MISSING reservation are reported — nothing repaired', async () => {
    const uid = await organizer('g12')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333)
    expect(await recon(a.orderId)).toEqual([]); expect(await recon(id)).toEqual([])
    // missing: the reservation deleted (as for a LOST recorded before WS4-G)
    await db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: (await import('firebase-admin/firestore')).FieldValue.delete() })
    expect(await recon(id)).toContain('dispute_chargeback_reservation_missing')
    expect(await intentEntries(a)).toEqual({})                                               // not repaired
    // confirm, then re-insert the pending entry: stale (pending + confirmed) — counted once by the cap
    await db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: { state: 'pending', amountPaise: 3_333 } })
    expect((await confirmPartial(id)).r.status).toBe(200)
    await db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: { state: 'pending', amountPaise: 3_333 } })
    expect(await recon(a.orderId)).toContain('dispute_chargeback_reservation_stale')
    expect(await claimRefund(a, 6_667)).toMatchObject({ ok: true, balance: { disputePendingPaise: 0, disputeRecoveredPaise: 3_333 } })
    // an unreadable entry ⇒ refunds blocked, reported
    const b = await paidFee(uid, 10_000, 9_000)
    await db.doc(`paymentIntents/${b.orderId}`).update({ 'disputeChargebacks.disp_garbage': { state: 'weird' } })
    expect(await recon(b.orderId)).toContain('refund_blocked_dispute_evidence')
    expect(await claimRefund(b, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    expect((await intentEntries(b)).disp_garbage).toEqual({ state: 'weird' })
  }, T)

  // ═══ WS4-H (H3) · FULL-amount LOST: the whole remaining refundable gross is reserved until the loss applies ═════════════
  it('H3a · a verified full LOST reserves the WHOLE remaining gross while its reversal waits — every refund path refuses, nothing moves; the applied loss converts it exactly once', async () => {
    const { computeRefundability } = await import('@/lib/refunds/refundRequests')
    const uid = await organizer('h3a')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, 10_000, 10_000))).toBe(200)
    const f0 = await footprint(uid), r0 = h.reversals
    const g = hgate()
    const webhook = hook(pbody('payment.dispute.lost', a, id, 10_000, 10_000))
    await g.entered                                                                       // LOST recorded; the reversal waits
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'full_pending', amountPaise: 10_000 }) })
    expect(await dispute(id)).toMatchObject({ status: 'lost', lossApplied: false })
    expect(await rowStatus(a.ptxId)).toBe('completed')                                     // the reservation never flips the row
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'FULL_CHARGEBACK_PENDING' })
    expect(await manualRequest(a, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })
    const reg = (await db.doc(`registrations/${a.id}`).get()).data()!, intent = (await db.doc(`paymentIntents/${a.orderId}`).get()).data()!
    expect(computeRefundability(reg, intent, false, await ptxDoc(a.ptxId))).toMatchObject({ remainingPaise: 0 })
    expect(await footprint(uid)).toEqual(f0)                                               // no organizer money moved by the webhook
    g.release()
    expect(await webhook).toBe(200)
    expect(h.reversals).toBe(r0 + 1)
    expect(await intentEntries(a)).toEqual({})                                             // converted with the applied loss
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'NOTHING_LEFT_TO_REFUND' })   // the applied full loss holds it now
    expect(await recon(a.orderId)).toEqual([])
  }, T)

  it('H3b · S5 (full LOST while in review): reserved; confirm_full_loss converts it exactly once; a retried confirmation never debits twice; a duplicate LOST changes nothing', async () => {
    const uid = await organizer('h3b')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.closed', a, id, 10_000, 10_000))).toBe(200)
    const lostRaw = pbody('payment.dispute.lost', a, id, 10_000, 10_000), eid = `evt_pl_${P}_${++n}`
    expect(await hookAs(lostRaw, eid)).toBe(200)
    expect(await intentEntries(a)).toEqual({ [id]: expect.objectContaining({ state: 'full_pending', amountPaise: 10_000 }) })
    const e0 = await intentEntries(a)
    expect(await hookAs(lostRaw, eid)).toBe(200); expect(await hookAs(lostRaw, `evt_pl_${P}_${++n}`)).toBe(200)
    expect(await intentEntries(a)).toEqual(e0)
    expect(await hook(pbody('payment.dispute.closed', a, id, 10_000, 10_000))).toBe(200)     // CLOSED never releases
    expect(await intentEntries(a)).toEqual(e0)
    const w0 = await wal(uid)
    const b = { action: 'confirm_full_loss', reason: 'The Dashboard shows this chargeback lost.', requestId: rid(), dashboardVerified: true, expectedReversalNetPaise: 9_000 }
    expect((await call(id, b)).status).toBe(200)
    expect(await intentEntries(a)).toEqual({})
    expect(await call(id, b)).toMatchObject({ status: 200, body: { replayed: true } })
    expect(await wal(uid)).toEqual({ ...w0, available: w0.available - 9_000 })
  }, T)

  it('H3c · conflicting evidence fails closed: a changed full LOST becomes ambiguous; another dispute\'s reservation is never touched; WON after it stays reserved', async () => {
    const uid = await organizer('h3c')
    const a = await paidFee(uid, 10_000, 9_000)
    const A = await lostOnly(a, 2_000)                                                      // a partial reservation of another dispute
    const id = `disp_pl_${P}_${++n}`
    expect(await hook(pbody('payment.dispute.created', a, id, 8_000, 10_000))).toBe(200)
    expect(await hook(pbody('payment.dispute.lost', a, id, 8_000, 10_000))).toBe(200)     // = everything still refundable ⇒ full pending
    expect(await intentEntries(a)).toEqual({ [A]: expect.objectContaining({ state: 'pending', amountPaise: 2_000 }), [id]: expect.objectContaining({ state: 'full_pending', amountPaise: 8_000 }) })
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'FULL_CHARGEBACK_PENDING' })
    expect(await hook(pbody('payment.dispute.won', a, id, 8_000, 10_000))).toBe(200)
    expect((await intentEntries(a))[id]).toMatchObject({ state: 'full_pending' })
    expect(await hook(pbody('payment.dispute.lost', a, id, 7_000, 10_000))).toBe(200)     // a changed amount
    expect(await intentEntries(a)).toEqual({ [A]: expect.objectContaining({ state: 'pending', amountPaise: 2_000 }), [id]: expect.objectContaining({ state: 'ambiguous', reason: 'lost_amount_changed' }) })
  }, T)

  // ═══ WS4-H (H1) · Super Admin resolution of ONE reservation ═══════════════════════════════════════════════════════════
  const resolveReq = (disputeId: string, e: Json, o: Json = {}) => ({
    action: 'resolve_chargeback_reservation', reason: 'Dashboard shows the chargeback was reversed in the merchant\'s favour.', requestId: rid(), basis: 'chargeback_reversed', dashboardVerified: true,
    evidenceUrl: 'https://dashboard.razorpay.com/app/disputes/x', confirmDisputeId: disputeId, expectedState: e.state, expectedAmountPaise: e.state === 'ambiguous' ? null : e.amountPaise, expectedDeliveryKey: e.deliveryKey ?? null, ...o,
  })

  it('H1a · a pending reservation resolved on a signed WON with evidence: refunds free again; exactly the one entry; no money, no outcome change; idempotent; audited', async () => {
    const uid = await organizer('h1a')
    const a = await paidFee(uid, 10_000, 9_000)
    const A = await lostOnly(a, 2_000), B = await lostOnly(a, 1_000)
    expect(await hook(pbody('payment.dispute.won', a, A, 2_000, 10_000))).toBe(200)
    const dA0 = await dispute(A), f0 = await footprint(uid)
    const e = (await intentEntries(a))[A]
    // CLOSED alone / a WON alone never released it
    expect(e).toMatchObject({ state: 'pending', amountPaise: 2_000 })
    const body = resolveReq(A, e)
    const r = await call(A, body)
    expect(r.status, JSON.stringify(r.body)).toBe(200); expect(r.body).toMatchObject({ ok: true, replayed: false, basis: 'chargeback_reversed', previousState: 'pending', previousAmountPaise: 2_000 })
    const after = await intentEntries(a)
    expect(after[A]).toMatchObject({ state: 'resolved', resolution: { basis: 'chargeback_reversed', by: SUPER, requestId: body.requestId }, previous: { state: 'pending', amountPaise: 2_000 } })
    expect(after[B]).toMatchObject({ state: 'pending', amountPaise: 1_000 })                 // another dispute's entry untouched
    expect(await claimRefund(a, 9_001)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })
    expect(await claimRefund(a, 9_000)).toMatchObject({ ok: true, balance: { disputePendingPaise: 1_000 } })
    const dA1 = await dispute(A)
    expect([dA1.status, dA1.outcome, dA1.lossApplied, dA1.reviewReasons]).toEqual([dA0.status, dA0.outcome, dA0.lossApplied, dA0.reviewReasons])
    const f1 = await footprint(uid)
    expect([f1.balances, f1.clawbacks, f1.payouts, f1.rows, f1.comms, f1.commsTx]).toEqual([f0.balances, f0.clawbacks, f0.payouts, f0.rows, f0.comms, f0.commsTx])
    expect(await call(A, body)).toMatchObject({ status: 200, body: { replayed: true } })     // the same request: replayed
    expect(await call(A, { ...body, reason: 'A different reason for the same request id.' })).toMatchObject({ status: 409, body: { code: 'REQUEST_ID_REUSED' } })
    expect(blockerCodes(await call(A, resolveReq(A, e)))).toContain('already_resolved')     // a new request: never twice
    expect(await actions(A)).toEqual(['dispute.chargeback_reservation_resolved'])
    expect(await recon(a.orderId)).toEqual([]); expect(await recon(A)).toEqual([])
  }, T)

  it('H1b · an AMBIGUOUS reservation resolved as recorded in error (link + justification): refunds unblocked; validation and stale checks refuse everything else', async () => {
    const uid = await organizer('h1b')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333, { deducted: 3_000 })
    const e = (await intentEntries(a))[id]
    expect(e).toMatchObject({ state: 'ambiguous' })
    const just = 'The deduction on the dashboard belongs to a different payment; this LOST was matched in error.'
    // input validation (400) — nothing written
    expect(await call(id, resolveReq(id, e, { reason: '' }))).toMatchObject({ status: 400, body: { field: 'reason' } })
    expect(await call(id, resolveReq(id, e, { evidenceUrl: undefined }))).toMatchObject({ status: 400, body: { code: 'EVIDENCE_REQUIRED' } })
    expect(await call(id, resolveReq(id, e, { confirmDisputeId: 'disp_other' }))).toMatchObject({ status: 400, body: { code: 'CONFIRMATION_MISMATCH' } })
    expect(await call(id, resolveReq(id, e, { expectedAmountPaise: 3_333 }))).toMatchObject({ status: 400, body: { field: 'expectedAmountPaise' } })
    expect(await call(id, resolveReq(id, e, { dashboardVerified: false }))).toMatchObject({ status: 400, body: { code: 'DASHBOARD_VERIFICATION_REQUIRED' } })
    // records-level refusals (409) — basis not supported, stale screen
    expect(blockerCodes(await call(id, resolveReq(id, e)))).toContain('no_signed_won_evidence')                            // no WON recorded
    expect(blockerCodes(await call(id, resolveReq(id, e, { basis: 'evidence_recorded_in_error' })))).toContain('justification_required')
    expect(blockerCodes(await call(id, resolveReq(id, e, { basis: 'superseded_by_applied_loss' })))).toContain('loss_not_applied')
    expect(blockerCodes(await call(id, resolveReq(id, e, { basis: 'evidence_recorded_in_error', justification: just, expectedState: 'pending', expectedAmountPaise: 3_333 })))).toContain('stale_reservation')
    expect(await claimRefund(a, 1)).toMatchObject({ ok: false, code: 'DISPUTE_CHARGEBACK_UNDER_REVIEW' })                   // still fail closed
    const r = await call(id, resolveReq(id, e, { basis: 'evidence_recorded_in_error', justification: just }))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect((await intentEntries(a))[id]).toMatchObject({ state: 'resolved', previous: { state: 'ambiguous' } })
    expect(await claimRefund(a, 10_000)).toMatchObject({ ok: true })
  }, T)

  it('H1c · stale generation / running confirmation: a reservation that changed since it was shown is refused; a resolution under a live confirmation lease is refused', async () => {
    const uid = await organizer('h1c')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333)
    const e = (await intentEntries(a))[id]
    expect(await hook(pbody('payment.dispute.lost', a, id, 3_500, 10_000))).toBe(200)     // the entry becomes ambiguous
    expect(blockerCodes(await call(id, resolveReq(id, e, { basis: 'evidence_recorded_in_error', justification: 'A written justification long enough to satisfy the rule here.' })))).toContain('stale_reservation')
    // a confirmation holding its lease on another dispute's payment
    const z = await partial('h1c2')
    const ez = (await intentEntries(z.a))[z.id]
    const g = plgate()
    const p = call(z.id, preq(3_000))
    await g.entered
    expect(blockerCodes(await call(z.id, resolveReq(z.id, ez, { basis: 'evidence_recorded_in_error', justification: 'A written justification long enough to satisfy the rule here.' })))).toContain('confirmation_in_progress')
    g.release()
    expect((await p).status).toBe(200)
    // the confirmation converted it; a stale pending re-inserted is then resolvable as superseded by the applied loss
    await db.doc(`paymentIntents/${z.a.orderId}`).update({ [`disputeChargebacks.${z.id}`]: ez })
    expect(await recon(z.a.orderId)).toContain('dispute_chargeback_reservation_stale')
    expect((await call(z.id, resolveReq(z.id, ez, { basis: 'superseded_by_applied_loss', evidenceUrl: undefined, justification: 'The partial loss of this dispute is confirmed and applied on the row.' }))).status).toBe(200)
    expect(await recon(z.a.orderId)).toEqual([])
  }, T)

  it('H1d · reconciliation flags a resolved entry without valid resolution evidence (tampered / missing audit) — nothing repaired', async () => {
    const uid = await organizer('h1d')
    const a = await paidFee(uid, 10_000, 9_000)
    const id = await lostOnly(a, 3_333)
    await db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: { state: 'resolved', resolution: { basis: 'chargeback_reversed', by: 'someone' } } })
    expect(await recon(a.orderId)).toContain('chargeback_resolution_invalid')
    expect((await intentEntries(a))[id]).toMatchObject({ state: 'resolved' })
  }, T)

  // ═══ WS4-H (H2) · historical partial LOSTs — inventory (dry-run) and the controlled backfill ════════════════════════
  it('H2 · the inventory classifies from IMMUTABLE deliveries; dry-run writes nothing; the backfill writes only missing entries, idempotently, never over a confirmed loss', async () => {
    const { backfillChargebackReservations } = await import('@/lib/disputes/chargebackReservationBackfill')
    const { FieldValue: FV } = await import('firebase-admin/firestore')
    const uid = await organizer('h2')
    const forget = async (a: { orderId: string }, id: string) => db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: FV.delete() })   // as if recorded before WS4-G
    // 1 safe
    const s1 = await paidFee(uid, 10_000, 9_000); const safe = await lostOnly(s1, 3_333); await forget(s1, safe)
    // 2 confirmed
    const s2 = await paidFee(uid, 10_000, 9_000); const conf = await lostOnly(s2, 3_333); expect((await confirmPartial(conf)).r.status).toBe(200)
    // 3 already reserved
    const s3 = await paidFee(uid, 10_000, 9_000); const kept = await lostOnly(s3, 3_333)
    // 4 ambiguous: two LOST deliveries stating different amounts
    const s4 = await paidFee(uid, 10_000, 9_000); const amb = await lostOnly(s4, 3_333)
    expect(await hook(pbody('payment.dispute.lost', s4, amb, 3_500, 10_000))).toBe(200); await forget(s4, amb)
    // 5 insufficient: only the mutable summary (its immutable LOST deliveries are gone)
    const s5 = await paidFee(uid, 10_000, 9_000); const ins = await lostOnly(s5, 3_333); await forget(s5, ins)
    for (const d of (await db.collection(`paymentDisputes/${ins}/deliveries`).where('eventType', '==', 'payment.dispute.lost').get()).docs) await d.ref.delete()
    const ids = [safe, conf, kept, amb, ins]
    const before = await Promise.all([s1, s2, s3, s4, s5].map(intentEntries))
    const dry = await backfillChargebackReservations({ disputeIds: ids })
    expect(dry).toMatchObject({ dryRun: true, candidates: 5, written: 0 })
    const cls = Object.fromEntries(dry.items.map(i => [i.disputeId, i.class]))
    expect(cls).toEqual({ [safe]: 'safe_to_backfill', [conf]: 'already_confirmed', [kept]: 'already_reserved', [amb]: 'ambiguous', [ins]: 'insufficient_evidence' })
    expect(dry.counts).toMatchObject({ safe_to_backfill: 1, already_confirmed: 1, already_reserved: 1, ambiguous: 1, insufficient_evidence: 1 })
    expect(await Promise.all([s1, s2, s3, s4, s5].map(intentEntries))).toEqual(before)    // dry-run: NOTHING written
    const w0 = await wal(uid), f0 = await footprint(uid)
    const run = await backfillChargebackReservations({ dryRun: false, disputeIds: ids })
    expect(run).toMatchObject({ dryRun: false, written: 2 })
    expect((await intentEntries(s1))[safe]).toMatchObject({ state: 'pending', amountPaise: 3_333, source: 'ws4h_backfill' })
    expect((await intentEntries(s4))[amb]).toMatchObject({ state: 'ambiguous', reason: 'lost_amount_changed', source: 'ws4h_backfill' })
    expect(await intentEntries(s5)).toEqual({})                                             // insufficient evidence: nothing invented
    expect(await intentEntries(s3)).toEqual(before[2])                                      // an existing entry is never overwritten
    expect(await intentEntries(s2)).toEqual({})                                             // a confirmed loss gets no reservation
    expect(await wal(uid)).toEqual(w0)
    const f1 = await footprint(uid)
    expect([f1.balances, f1.clawbacks, f1.payouts, f1.rows, f1.refunds, f1.comms, f1.commsTx]).toEqual([f0.balances, f0.clawbacks, f0.payouts, f0.rows, f0.refunds, f0.comms, f0.commsTx])
    expect(await backfillChargebackReservations({ dryRun: false, disputeIds: ids })).toMatchObject({ written: 0 })   // re-run: nothing new
    expect(await claimRefund(s1, 6_668)).toMatchObject({ ok: false, code: 'AMOUNT_EXCEEDS_REFUNDABLE' })            // now protected
    expect(await recon(safe)).not.toContain('dispute_chargeback_reservation_missing')
    expect(await recon(ins)).toContain('dispute_chargeback_reservation_missing')                                   // still reported for review
  }, T)

  it('H2 · the backfill and a refund reservation serialize on the payment intent: either order leaves a consistent state (never both a ₹70 refund and a ₹33.33 pending reservation)', async () => {
    const { backfillChargebackReservations } = await import('@/lib/disputes/chargebackReservationBackfill')
    const { FieldValue: FV } = await import('firebase-admin/firestore')
    const uid = await organizer('h2c')
    for (const order of ['backfill first', 'refund first', 'concurrent'] as const) {
      const a = await paidFee(uid, 10_000, 9_000)
      const id = await lostOnly(a, 3_333)
      await db.doc(`paymentIntents/${a.orderId}`).update({ [`disputeChargebacks.${id}`]: FV.delete() })
      let claim: Awaited<ReturnType<typeof claimRefund>>
      if (order === 'backfill first') { await backfillChargebackReservations({ dryRun: false, disputeIds: [id] }); claim = await claimRefund(a, 7_000) }
      else if (order === 'refund first') { claim = await claimRefund(a, 7_000); await backfillChargebackReservations({ dryRun: false, disputeIds: [id] }) }
      else { [claim] = await Promise.all([claimRefund(a, 7_000), backfillChargebackReservations({ dryRun: false, disputeIds: [id] })]) }
      const e = (await intentEntries(a))[id]
      if (claim.ok) expect(e, order).toMatchObject({ state: 'ambiguous', reason: 'loss_exceeds_refundable_charge' })   // the refund came first: fail closed
      else { expect(claim, order).toMatchObject({ code: 'AMOUNT_EXCEEDS_REFUNDABLE' }); expect(e, order).toMatchObject({ state: 'pending', amountPaise: 3_333 }) }
      if (order === 'backfill first') expect(claim.ok).toBe(false)
      if (order === 'refund first') expect(claim.ok).toBe(true)
    }
  }, T)

  // ═══ 22 · reconciliation detects (read-only) — injected corruption, never repaired ═══════════════════════════════════
  it('M22 · reconciliation reports a partial summary / reversal-row mismatch, a cap violation, a fee-share excess, ambiguity and a partial/full conflict — and repairs nothing', async () => {
    const { uid, a, id } = await partial('m22')
    expect((await confirmPartial(id)).r.status).toBe(200)
    expect(await recon(id)).toEqual([]); expect(await recon(a.ptxId)).toEqual([])
    // the negative row altered → reversal row mismatch (row) + summary mismatch (dispute)
    await db.doc(`platformTransactions/${prow(a, id)}`).update({ netSettlementPaise: -2_999 })
    expect(await recon(a.ptxId)).toContain('reversal_amount_mismatch')
    expect(await recon(id)).toContain('dispute_loss_summary_mismatch')
    expect((await ptxDoc(prow(a, id)))?.netSettlementPaise).toBe(-2_999)                   // nothing repaired
    await db.doc(`platformTransactions/${prow(a, id)}`).update({ netSettlementPaise: -3_000 })
    // cap exceeded + fee share above the fee + ambiguity + partial/full conflict
    await db.doc(`platformTransactions/${a.ptxId}`).update({ 'gatewayPartialRefund.reversedNetPaise': 6_500, 'gatewayPartialRefund.platformFeeReversedPaise': 900, 'disputePartialLoss.disputeIds': [id, 'disp_other'] })
    const k = await recon(a.ptxId)
    for (const x of ['partial_reversal_cap_exceeded', 'partial_fee_share_exceeds_fee', 'dispute_partial_loss_ambiguous']) expect(k, x).toContain(x)
    await db.doc(`platformTransactions/${a.ptxId}`).update({ status: 'disputed' })
    expect(await recon(a.ptxId)).toContain('dispute_partial_full_conflict')
    expect(await recon(id)).toContain('dispute_loss_summary_mismatch')
    void uid
  }, T)
})
