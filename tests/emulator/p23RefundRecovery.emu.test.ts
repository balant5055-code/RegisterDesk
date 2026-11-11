// P2.3 · WS3 — REPORT-ONLY refund recovery on REAL Firestore (emulator, private namespace), Razorpay MOCKED (no live call).
// Discovery from the authoritative operation maps (via the four pointers), oldest first; evidence recorded once per
// operation (deterministic id); backoff; per-operation leases under concurrent runs; timeouts and the halt; the 25-operation
// limit and the 40 s budget; the Super Admin route (auth, report-only, manual check audit + idempotency) — and that NO
// financial record changes and the gateway's refund API is NEVER called.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const H = 3_600_000
const SUPER = 'p23r-super'

const h = vi.hoisted(() => ({
  admin: 'p23r-super' as string | null,
  lists: {} as Record<string, unknown>, pays: {} as Record<string, unknown>, failPay: new Set<string>(),
  calls: [] as Array<{ m: string; id: string; opts?: unknown }>, forbidden: [] as string[],
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/razorpay/client', () => {
  const payments: Record<string, unknown> = {
    fetchMultipleRefund: async (id: string, opts: unknown) => { h.calls.push({ m: 'list', id, opts }); return h.lists[id] ?? { entity: 'collection', count: 0, items: [] } },
    fetch: async (id: string) => { h.calls.push({ m: 'payment', id }); if (h.failPay.has(id)) throw new Error('gateway 500'); return h.pays[id] ?? { id, amount_refunded: 0 } },
  }
  const guard = (t: Record<string, unknown>, label: string) => new Proxy(t, { get: (o, k) => { if (typeof k === 'string' && k in o) return o[k]; if (typeof k === 'string' && k !== 'then') h.forbidden.push(`${label}.${k}`); return undefined } })
  return { RAZORPAY_KEY_ID: 'rzp_test_p23r', RAZORPAY_KEY_SECRET: 'x', razorpay: guard({ payments: guard(payments, 'payments') }, 'razorpay') }
})
const who = (header: string | null) => (header?.startsWith('Bearer as:') ? header.slice('Bearer as:'.length) : h.admin)
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23r-super' ? u : null },
  resolveSuperAdminUid: async (hd: string | null) => { const u = who(hd); return u === 'p23r-super' ? u : null },
  legacyAdminClaimOnly: async (hd: string | null) => who(hd) === 'p23r-legacy',
}))

type Json = Record<string, unknown>
const FIN = ['paymentIntents', 'registrations', 'platformTransactions', 'registrationRefunds', 'organizerRefundRequests', 'organizerRevenueWallets', 'walletTransactions', 'failedRefunds', 'refundLedgerReconciliation']
const rf = (id: string, amount: number, status = 'processed', opId?: string) => ({ id, entity: 'refund', amount, status, ...(opId ? { notes: { refundOperationId: opId } } : {}) })

describeEmu('P2.3 · WS3 · report-only refund recovery', () => {
  let db: import('firebase-admin/firestore').Firestore
  let ROUTE: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response>; [k: string]: unknown }
  let RECON: { GET: (r: NextRequest) => Promise<Response> }
  let M: typeof import('@/lib/refunds/refundRecoveryChecks')
  const saved = process.env.ADMIN_UIDS
  const now = Date.now()
  let n = 0
  const rid = () => `p23rreq_${now}_${++n}`

  const post = async (body: Json, auth = 'Bearer t') => {
    const r = await ROUTE.POST(new NextRequest('http://localhost/api/admin/finance/refund-recovery', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(body) }))
    return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() as Json }
  }
  const snapshot = async () => {
    const out: Record<string, string> = {}
    for (const c of FIN) for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = JSON.stringify(d.data())
    return out
  }
  const checks = async () => Object.fromEntries((await db.collection('refundRecoveryChecks').get()).docs.map(d => [d.id, d.data()]))
  /** one paid intent with refund operations, and the pointer that makes it discoverable */
  async function intent(order: string, ops: Record<string, Json>, pointer: 'reg' | 'ptx' | 'req' | 'rr', extra: Json = {}) {
    const reg = `reg_${order}`, pay = `pay_${order}`
    await db.doc(`paymentIntents/${order}`).set({ orderId: order, provider: 'razorpay', registrationId: reg, paymentId: pay, amount: 2000, status: 'paid', refundOperations: ops, gatewayRefundsPaise: {}, ...extra })
    if (pointer === 'reg') await db.doc(`registrations/${reg}`).set({ paymentStatus: 'refund_pending', paymentOrderId: order, attendeeEmail: 'secret@x.test' })
    if (pointer === 'ptx') await db.doc(`platformTransactions/ptx_${reg}`).set({ gatewayOrderId: order, status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundOperationIds: Object.keys(ops), refundIds: [] } })
    if (pointer === 'req') await db.doc(`organizerRefundRequests/req_${order}`).set({ status: 'processing', orderId: order })
    if (pointer === 'rr') await db.doc(`registrationRefunds/rfnd_${order}`).set({ status: 'linked', origin: 'organizer', metadata: { gatewayStatus: 'pending' }, gatewayOrderId: order, amountPaise: 700 })
    return { reg, pay }
  }
  const attempted = (id: string, ageMs: number, amount = 500, kind = 'partial') => ({ [id]: { kind, amountPaise: amount, status: 'initiating', refundId: null, by: 'u', createdAtMs: now - ageMs - 60_000, leaseUntilMs: now - ageMs + 120_000, gatewayAttemptedAtMs: now - ageMs } })
  const initiated = (id: string, refundId: string, ageMs: number, amount = 500, kind = 'partial') => ({ [id]: { kind, amountPaise: amount, status: 'initiated', refundId, by: 'u', createdAtMs: now - ageMs, leaseUntilMs: now - ageMs + 120_000, gatewayAttemptedAtMs: now - ageMs } })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('private demo namespace only (collection-wide reads)')
    process.env.ADMIN_UIDS = SUPER
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ROUTE = await import('@/app/api/admin/finance/refund-recovery/route') as never
    RECON = await import('@/app/api/admin/finance/reconciliation/route') as never
    M = await import('@/lib/refunds/refundRecoveryChecks')
    // A  attempted 2 h ago, unlinked, partial 500 — the gateway lists a refund naming it (pending), counters agree → match
    const A = await intent('order_p23r_A', attempted('rop_p23rA0001', 2 * H), 'ptx')
    h.lists[A.pay] = { entity: 'collection', count: 1, items: [rf('rfnd_gA', 500, 'pending', 'rop_p23rA0001')] }; h.pays[A.pay] = { id: A.pay, amount_refunded: 500 }
    // B  initiated (refund id known) 30 h ago, FINAL, unconfirmed; the gateway lists nothing → no match (still unknown)
    await intent('order_p23r_B', initiated('rop_p23rB0001', 'rfnd_gB', 30 * H, 2000, 'final'), 'reg')
    // C  initiated 48 h ago via a refund request; the gateway returns a FULL page of 100 → possibly truncated
    const C = await intent('order_p23r_C', initiated('rr_p23rC0001', 'rfnd_gC', 48 * H), 'req')
    h.lists[C.pay] = { entity: 'collection', count: 100, items: Array.from({ length: 100 }, (_, i) => rf(`rfnd_c${i}`, 1)) }; h.pays[C.pay] = { id: C.pay, amount_refunded: 100 }
    // G  initiated 25 h ago; its refund is listed for 700 but the payment says 900 refunded → counter mismatch
    const G = await intent('order_p23r_G', initiated('rop_p23rG0001', 'rfnd_gG', 25 * H, 700), 'rr')
    h.lists[G.pay] = { entity: 'collection', count: 1, items: [rf('rfnd_gG', 700, 'processed')] }; h.pays[G.pay] = { id: G.pay, amount_refunded: 900 }
    // K  attempted 3 h ago (the OLDEST attempt); the payment read FAILS → gateway read failed (inconclusive)
    const K = await intent('order_p23r_K', attempted('rop_p23rK0001', 3 * H), 'ptx')
    h.failPay.add(K.pay)
    // D  attempted 10 min ago → not yet eligible (deferred) ; E never sent ; F processed (done) — never looked up
    await intent('order_p23r_D', attempted('rop_p23rD0001', 10 * 60_000), 'reg')
    await intent('order_p23r_E', { rop_p23rE0001: { kind: 'partial', amountPaise: 300, status: 'initiating', refundId: null, by: 'u', createdAtMs: now - 5 * H, leaseUntilMs: now - 5 * H } }, 'reg')
    await intent('order_p23r_F', { rop_p23rF0001: { kind: 'partial', amountPaise: 300, status: 'processed', refundId: 'rfnd_gF', by: 'u', createdAtMs: now - 50 * H, leaseUntilMs: 0, gatewayAttemptedAtMs: now - 50 * H } }, 'reg', { gatewayRefundsPaise: { rfnd_gF: 300 } })
  }, T)
  afterAll(() => { process.env.ADMIN_UIDS = saved })
  beforeEach(() => { h.admin = SUPER; process.env.ADMIN_UIDS = SUPER })

  it('R1 · a Super Admin run: candidates discovered, oldest first, each classified and recorded ONCE; read-only; queues show them', async () => {
    const before = await snapshot()
    h.calls.length = 0
    const r = await post({ action: 'run' })
    expect(r.status).toBe(200); expect(r.cache).toBe('no-store'); expect(r.body.auditRecorded).toBe(true)
    const s = r.body.summary as import('@/lib/refunds/refundRecoveryChecks').RecoveryRunSummary
    expect(s).toMatchObject({ mode: 'report', discovered: 5, checked: 5, recorded: 5, notYetEligible: 1, gatewayHalted: false, stoppedByBudget: false, stoppedByLimit: false, discoveryCapped: false, pointerErrors: [] })
    // oldest first: C (48 h), B (30 h), G (25 h), K (3 h), A (2 h)
    expect(s.entries.map(e => e.checkId)).toEqual(['order_p23r_C:rr_p23rC0001', 'order_p23r_B:rop_p23rB0001', 'order_p23r_G:rop_p23rG0001', 'order_p23r_K:rop_p23rK0001', 'order_p23r_A:rop_p23rA0001'])
    expect(s.byClassification).toMatchObject({ match_found: 1, no_match: 1, possibly_truncated: 1, counter_mismatch: 1, gateway_read_failed: 1, conflicting_match: 0 })
    expect(s.deferredEntries).toEqual([expect.objectContaining({ checkId: 'order_p23r_D:rop_p23rD0001', reason: 'too_recent' })])
    // only READS, each with the maximum page size; never the refund API (or anything else)
    expect(h.forbidden).toEqual([])
    expect(new Set(h.calls.map(c => c.m))).toEqual(new Set(['list', 'payment']))
    for (const c of h.calls.filter(x => x.m === 'list')) expect(c.opts).toEqual({ count: 100 })
    expect(h.calls.filter(c => c.m === 'list').map(c => c.id).sort()).toEqual(['pay_order_p23r_A', 'pay_order_p23r_B', 'pay_order_p23r_C', 'pay_order_p23r_G', 'pay_order_p23r_K'])
    // evidence records: deterministic ids, queue, evidence only
    const ck = await checks()
    expect(Object.keys(ck).sort()).toEqual(['order_p23r_A:rop_p23rA0001', 'order_p23r_B:rop_p23rB0001', 'order_p23r_C:rr_p23rC0001', 'order_p23r_G:rop_p23rG0001', 'order_p23r_K:rop_p23rK0001'])
    expect(ck['order_p23r_A:rop_p23rA0001']).toMatchObject({ classification: 'match_found', conclusive: true, queue: 'match', matchedRefundId: 'rfnd_gA', matchedGatewayStatus: 'pending', operationStatus: 'initiating', localRefundId: null, checks: 1, evidenceSource: 'gateway_read_only' })
    expect(ck['order_p23r_B:rop_p23rB0001']).toMatchObject({ classification: 'no_match', conclusive: false, queue: 'inconclusive', candidateType: 'initiated_unconfirmed' })
    expect(ck['order_p23r_C:rr_p23rC0001']).toMatchObject({ classification: 'possibly_truncated', possiblyTruncated: true, queue: 'inconclusive' })
    expect(ck['order_p23r_G:rop_p23rG0001']).toMatchObject({ classification: 'counter_mismatch', matchedRefundId: 'rfnd_gG', gatewayAmountRefundedPaise: 900, listedLiveRefundsPaise: 700 })
    expect(ck['order_p23r_K:rop_p23rK0001']).toMatchObject({ classification: 'gateway_read_failed', detail: 'payment_unreadable' })
    for (const d of Object.values(ck)) { expect(d.lease).toBeUndefined(); expect(JSON.stringify(d)).not.toMatch(/secret|items|notes/) }
    // the run's audit row
    const audits = await db.collection('adminAuditLogs').where('action', '==', 'finance.refund_recovery_run').get()
    expect(audits.size).toBe(1); expect(audits.docs[0].data()).toMatchObject({ adminUid: SUPER, entityType: 'refund_recovery', metadata: expect.objectContaining({ mode: 'report', readOnly: true, checked: 5 }) })
    // the Exception Inbox counts and lists them
    const q = await RECON.GET(new NextRequest('http://localhost/api/admin/finance/reconciliation?view=queues', { headers: { authorization: 'Bearer t' } }))
    const qs = (await q.json() as { queues: Array<{ key: string; count: { count: number } }> }).queues
    expect(qs.find(x => x.key === 'refund_recovery_match')!.count.count).toBe(1); expect(qs.find(x => x.key === 'refund_recovery_inconclusive')!.count.count).toBe(4)
    const l = await RECON.GET(new NextRequest('http://localhost/api/admin/finance/reconciliation?view=listing&listing=refund_recovery&filter=all', { headers: { authorization: 'Bearer t' } }))
    expect(((await l.json()) as { rows: Json[] }).rows).toHaveLength(5)
    // NOTHING financial changed (the matched refund did not complete anything locally)
    expect(await snapshot()).toEqual(before)
  }, T)

  it('R2 · an immediate re-run: every candidate is in back-off — no gateway call, no duplicate record', async () => {
    h.calls.length = 0
    const r = await post({ action: 'run', mode: 'report' })
    expect(r.body.summary).toMatchObject({ discovered: 5, checked: 0, deferredBackoff: 5 })
    expect(h.calls).toEqual([])
    const ck = await checks()
    expect(Object.keys(ck)).toHaveLength(5)
    for (const d of Object.values(ck)) expect(d.checks).toBe(1)
    const next = (ck['order_p23r_A:rop_p23rA0001'].nextCheckAt as { toMillis: () => number }).toMillis() - (ck['order_p23r_A:rop_p23rA0001'].lastCheckedAt as { toMillis: () => number }).toMillis()
    expect(next).toBe(2 * 60_000)
  }, T)

  it('R3 · the route: Super Admin only, report-only on the server, manual check audited + idempotent, deferred / not-a-candidate refused without a gateway call', async () => {
    for (const auth of ['Bearer as:p23r-nobody', 'Bearer as:p23r-legacy']) {
      expect((await post({ action: 'run' }, auth)).status).toBe(403)
      expect((await post({ action: 'check', orderId: 'order_p23r_A', operationId: 'rop_p23rA0001', requestId: rid() }, auth)).status).toBe(403)
    }
    for (const mode of ['enforce', 'repair', 'live', null]) expect(await post({ action: 'run', mode }), String(mode)).toMatchObject({ status: 400, body: { code: 'REPORT_ONLY' } })
    for (const m of ['PUT', 'PATCH', 'DELETE']) expect(ROUTE[m]).toBeUndefined()
    expect(await post({ action: 'retry' })).toMatchObject({ status: 400, body: { field: 'action' } })
    h.calls.length = 0
    expect(await post({ action: 'check', orderId: 'order_p23r_G', operationId: 'rop_p23rG0001', requestId: rid() })).toMatchObject({ status: 429, body: { code: 'CHECKED_RECENTLY' } })
    expect(await post({ action: 'check', orderId: 'order_p23r_D', operationId: 'rop_p23rD0001', requestId: rid() })).toMatchObject({ status: 200, body: { outcome: 'deferred', reason: 'too_recent' } })
    for (const [o, op] of [['order_p23r_E', 'rop_p23rE0001'], ['order_p23r_F', 'rop_p23rF0001']]) expect(await post({ action: 'check', orderId: o, operationId: op, requestId: rid() })).toMatchObject({ status: 409, body: { code: 'NOT_A_CANDIDATE' } })
    expect(h.calls).toEqual([])
    // two minutes later (simulated): the manual check reads the gateway, records the evidence AND its audit row together
    const before = await snapshot()
    await db.doc('refundRecoveryChecks/order_p23r_G:rop_p23rG0001').update({ lastCheckedAt: new Date(now - 3 * 60_000) })
    h.pays.pay_order_p23r_G = { id: 'pay_order_p23r_G', amount_refunded: 700 }        // the counters agree now
    const req1 = rid()
    const c1 = await post({ action: 'check', orderId: 'order_p23r_G', operationId: 'rop_p23rG0001', requestId: req1 })
    expect(c1.status).toBe(200)
    expect(c1.body).toMatchObject({ mode: 'report', outcome: 'checked', replayed: false, check: { classification: 'match_found', matchedRefundId: 'rfnd_gG', checks: 2, operationStatus: 'initiated' } })
    expect(h.calls.map(c => c.m)).toEqual(['list', 'payment'])
    const audit = await db.doc(`adminAuditLogs/${M.recoveryAuditIdFor('order_p23r_G:rop_p23rG0001', req1)}`).get()
    expect(audit.data()).toMatchObject({ adminUid: SUPER, action: 'finance.refund_recovery_checked', entityType: 'refund_recovery', entityId: 'order_p23r_G:rop_p23rG0001', metadata: expect.objectContaining({ classification: 'match_found', readOnly: true }) })
    // replay: same requestId → no gateway call, no second audit row
    h.calls.length = 0
    expect((await post({ action: 'check', orderId: 'order_p23r_G', operationId: 'rop_p23rG0001', requestId: req1 })).body).toMatchObject({ outcome: 'checked', replayed: true })
    expect(h.calls).toEqual([])
    expect((await db.collection('adminAuditLogs').where('action', '==', 'finance.refund_recovery_checked').get()).size).toBe(1)
    // the idempotency key is (operation, requestId): the same requestId on ANOTHER operation is a separate request (A was checked < 2 min ago)
    expect(await post({ action: 'check', orderId: 'order_p23r_A', operationId: 'rop_p23rA0001', requestId: req1 })).toMatchObject({ status: 429, body: { code: 'CHECKED_RECENTLY' } })
    expect(h.calls).toEqual([])
    // the local operation is untouched: still 'initiated', the refund still uncounted — only the webhook completes it
    expect(await snapshot()).toEqual(before)
    expect((await db.doc('paymentIntents/order_p23r_G').get()).get('refundOperations.rop_p23rG0001.status')).toBe('initiated')
    expect((await ROUTE.GET(new NextRequest('http://localhost/x?view=check&id=order_p23r_G:rop_p23rG0001', { headers: { authorization: 'Bearer t' } }))).status).toBe(200)
  }, T)

  it('R4 · concurrent runs never read the gateway twice for the same operation (per-operation lease + back-off)', async () => {
    // three fresh operations (never checked); two runs at once, each with a slow gateway
    for (const k of ['X', 'Y', 'Z']) await intent(`order_p23r_${k}`, attempted(`rop_p23r${k}0001`, 4 * H), 'ptx')
    const seen: string[] = []
    const slow = { fetchRefunds: async (id: string) => { seen.push(id); await new Promise(r => setTimeout(r, 150)); return { items: [] } }, fetchPayment: async () => ({ amount_refunded: 0 }) }
    const [r1, r2] = await Promise.all([M.runRefundRecoveryCheck({ by: 'test:1', gateway: slow }), M.runRefundRecoveryCheck({ by: 'test:2', gateway: slow })])
    expect(r1.checked + r2.checked).toBe(3)
    expect(seen.sort()).toEqual(['pay_order_p23r_X', 'pay_order_p23r_Y', 'pay_order_p23r_Z'])
    expect(r1.skippedBusy + r2.skippedBusy + r1.deferredBackoff + r2.deferredBackoff).toBeGreaterThanOrEqual(3 + 10)   // the other run's view of X/Y/Z + both runs' back-off of the 5 earlier records
    const ck = await checks()
    for (const k of ['X', 'Y', 'Z']) expect(ck[`order_p23r_${k}:rop_p23r${k}0001`]).toMatchObject({ checks: 1, classification: 'no_match' })
  }, T)

  it('R5 · timeouts: each read is bounded; two in a row halt the run; the halted check is recorded inconclusive, nothing else is read', async () => {
    const before = await snapshot()
    const hang = { fetchRefunds: () => new Promise<unknown>(() => {}), fetchPayment: () => new Promise<unknown>(() => {}) }
    const t0 = Date.now()
    const r = await M.runRefundRecoveryCheck({ by: 'test:timeouts', gateway: hang, lookupTimeoutMs: 60, nowMs: Date.now() + 2 * H })
    expect(Date.now() - t0).toBeLessThan(5_000)
    expect(r).toMatchObject({ checked: 2, recorded: 2, lookupTimeouts: 2, gatewayHalted: true })
    expect(r.byClassification.gateway_read_failed).toBe(2)
    expect(r.entries.map(e => e.detail)).toEqual(['refund_list_timeout', 'refund_list_timeout'])
    for (const d of Object.values(await checks())) expect(d.lease).toBeUndefined()
    expect(await snapshot()).toEqual(before)
  }, T)

  it('R6 · at most 25 operations per run, and the 40 s budget stops the run before a check that might not fit', async () => {
    // 30 more eligible operations on one payment (one pointer)
    const ops: Record<string, Json> = {}
    for (let i = 0; i < 30; i++) Object.assign(ops, attempted(`rop_p23rM${String(i).padStart(4, '0')}`, 5 * H + i * 60_000, 10))
    await intent('order_p23r_M', ops, 'ptx')
    const fast = { fetchRefunds: async () => ({ items: [] }), fetchPayment: async () => ({ amount_refunded: 0 }) }
    const lim = await M.runRefundRecoveryCheck({ by: 'test:limit', gateway: fast, nowMs: Date.now() + 3 * H })
    expect(lim).toMatchObject({ checked: 25, stoppedByLimit: true })
    expect(lim.discovered).toBeGreaterThan(25)
    // a clock that advances 10 s per look: the 3rd check would start at 30 s + 2 × 8 s > 40 s → stopped by the budget
    let t = 0
    const bud = await M.runRefundRecoveryCheck({ by: 'test:budget', gateway: fast, nowMs: Date.now() + 6 * H, clock: () => (t += 10_000) - 10_000 })
    expect(bud).toMatchObject({ checked: 2, stoppedByBudget: true })
    // options cannot widen the bounds
    const wide = await M.runRefundRecoveryCheck({ by: 'test:wide', gateway: fast, nowMs: Date.now() + 9 * H, limit: 500, budgetMs: 10 * 60_000 })
    expect(wide.checked).toBeLessThanOrEqual(25)
    expect(h.forbidden).toEqual([])
  }, T)
})
