// UCR-1 — organizer refunds of UNUSED WhatsApp / certificate / photo credits after a MANUAL closure, the 2% deduction,
// and the server-side Razorpay payout — through the REAL routes (organizer service-requests, Super Admin decide +
// process_gateway_refund, the signed Razorpay webhook) on REAL Firestore. Razorpay is a STATEFUL in-memory mock
// (payments, refund lists, injectable refusal / lost response / pending): no real gateway call is ever made.
//
// Fixture: one closed event, WhatsApp bought twice — 300 on the activation order (₹354) and 200 on an add-on (₹236),
// each paid by its own Razorpay payment; 250 used (FIFO from the oldest line) ⇒ 250 unused = 50 of the first line +
// 200 of the second. Gross ₹295.00 → 2% deduction ₹5.90 → net ₹289.10, paid back as two Razorpay refunds.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `ucr1${process.pid}`

const h = vi.hoisted(() => ({
  who: '', superUid: '', seq: 0,
  payments: new Map<string, { id: string; amount: number; amount_refunded: number; order_id: string; currency: string; status: string }>(),
  refunds: new Map<string, Array<{ id: string; amount: number; status: string; notes: Record<string, string> }>>(),
  refundCalls: 0, next: [] as Array<'refuse' | 'lose' | 'pending'>,
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.who && h.who === h.superUid ? h.who : null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.who && h.who === h.superUid ? h.superUid : null),
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `ucr1_whsec_${process.pid}` }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_ucr1', RAZORPAY_KEY_SECRET: 'ucr1',
  razorpay: {
    orders: { create: async () => { throw new Error('no orders in UCR-1') }, fetchPayments: async () => ({ items: [] }) },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return { ...p } },
      fetchMultipleRefund: async (id: string) => ({ entity: 'collection', count: (h.refunds.get(id) ?? []).length, items: [...(h.refunds.get(id) ?? [])] }),
      refund: async (id: string, o: { amount: number; notes: Record<string, string> }) => {
        h.refundCalls++
        const mode = h.next.shift()
        if (mode === 'refuse') throw Object.assign(new Error('bad request'), { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR' } })
        const p = h.payments.get(id)!
        const r = { id: `rfnd_ucr${++h.seq}x${process.pid}`, amount: o.amount, status: mode === 'pending' ? 'pending' : 'processed', notes: o.notes }
        h.refunds.set(id, [...(h.refunds.get(id) ?? []), r])
        if (r.status === 'processed') p.amount_refunded += o.amount
        if (mode === 'lose') throw new Error('socket hang up')                  // the refund WAS made; the response was lost
        return { ...r, payment_id: id }
      },
    },
  },
}))

type Body = Record<string, unknown>

describeEmu('UCR-1 · unused-credit refunds: manual closure, 2% deduction, server-side Razorpay payout', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const cleanup: string[] = []
  const U = `${P}_org`, SUPER = `${P}_super`
  const REASON = 'Verified the unused units against the paid orders.'
  const hoursAgo = (n: number) => FS.Timestamp.fromMillis(Date.now() - n * 3_600_000)
  const put = async (path: string, data: Body) => { await adminDb.doc(path).set(data); cleanup.push(path) }
  const waItem = (quantity: number, totalPaise: number) => ({
    service: 'whatsapp', quantity, unitPricePaise: 100, basePaise: quantity * 100, gstRatePercent: 18, gstPaise: totalPaise - quantity * 100, totalPaise, onExhausted: 'block',
  })
  let n = 0
  /** A closed event (stamps on the draft AND its live event, as the lifecycle writer sets them) with the two-payment fixture. */
  async function closedEvent(life: Body = { lifecycleStatus: 'completed', completedAt: hoursAgo(3) }, opts: { consumed?: number } = {}) {
    const d = `${P}_e${++n}`, consumed = opts.consumed ?? 250
    await put(`users/${U}/eventDrafts/${d}`, { eventDetails: { info: { name: `UCR1 ${n}` }, seo: { urlSlug: d } }, status: 'published', ...life })
    await put(`events/${d}`, { uid: U, draftId: d, ...life })
    const rz1 = `order_ucr1_${n}a_${P}`, rz2 = `order_ucr1_${n}b_${P}`, p1 = `pay_ucr1${n}a${P}`, p2 = `pay_ucr1${n}b${P}`
    await put(`licenseOrders/lic_${d}`, { orderId: `lic_${d}`, eventId: d, organizerUid: U, purpose: 'purchase', status: 'paid', amountPaise: 35_400, razorpayAmountPaise: 35_400,
      razorpayOrderId: rz1, razorpayPaymentId: p1, serviceItems: [waItem(300, 35_400)], servicesTotalPaise: 35_400, createdAt: hoursAgo(100), paidAt: hoursAgo(100) })
    await put(`licenseOrders/add_${d}_1`, { orderId: `add_${d}_1`, eventId: d, organizerUid: U, purpose: 'addon', status: 'paid', amountPaise: 23_600, razorpayAmountPaise: 23_600,
      razorpayOrderId: rz2, razorpayPaymentId: p2, serviceItems: [waItem(200, 23_600)], servicesTotalPaise: 23_600, createdAt: hoursAgo(90), paidAt: hoursAgo(90) })
    h.payments.set(p1, { id: p1, amount: 35_400, amount_refunded: 0, order_id: rz1, currency: 'INR', status: 'captured' })
    h.payments.set(p2, { id: p2, amount: 23_600, amount_refunded: 0, order_id: rz2, currency: 'INR', status: 'captured' })
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: U, whatsapp: { purchased: 500, consumed, onExhausted: 'block' }, appliedOrders: { [`lic_${d}`]: true, [`add_${d}_1`]: true } })
    if (consumed) await adminDb.doc(`eventServiceAllowances/${d}/usage/seed`).set({ service: 'whatsapp', quantity: consumed, source: 'seed', createdAt: hoursAgo(10) })
    cleanup.push(`eventServiceAllowances/${d}`)
    return { d, p1, p2, rz1, rz2 }
  }

  const json = async (res: Response) => ({ status: res.status, body: await res.json() as Body })
  const req = (url: string, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${url}`, {
    method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const view = async (d: string) => { h.who = U; const { GET } = await import('@/app/api/organizer/wallet/service-requests/route'); return json(await GET(req(`/api/organizer/wallet/service-requests?event=${d}`))) }
  const submit = async (d: string) => { h.who = U; const { POST } = await import('@/app/api/organizer/wallet/service-requests/route'); return json(await POST(req('/api/organizer/wallet/service-requests', 'POST', { kind: 'refund', draftId: d, service: 'whatsapp' }))) }
  const decide = async (id: string, body: Body) => {
    h.who = SUPER
    const { POST } = await import('@/app/api/admin/wallet-service-requests/[id]/route')
    return json(await POST(req(`/api/admin/wallet-service-requests/${id}`, 'POST', body), { params: Promise.resolve({ id }) }))
  }
  const pay = (id: string) => decide(id, { action: 'process_gateway_refund', reason: REASON })
  const reqDoc = async (id: string) => (await adminDb.doc(`walletServiceRequests/${id}`).get()).data()!
  const wa = async (d: string) => ((await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()!.whatsapp) as Body
  const refundsOf = (p: string) => h.refunds.get(p) ?? []
  const refundRecord = async (rf: string) => (await adminDb.doc(`gatewayRefunds/${rf}`).get()).data()
  const WHSEC = `ucr1_whsec_${process.pid}`
  const webhook = async (event: string, refund: { id: string; amount: number; status: string }, paymentId: string, rzp: string) => {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ entity: 'event', event, created_at: 1_790_000_000, payload: {
      refund: { entity: { id: refund.id, payment_id: paymentId, amount: refund.amount, currency: 'INR', status: refund.status, created_at: 1_790_000_000 } },
      payment: { entity: { id: paymentId, order_id: rzp, amount: refund.amount, currency: 'INR', status: 'captured', notes: [] } } } })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return (await POST(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': `evt_ucr1_${++h.seq}` } }))).status
  }
  /** submit + approve the net: returns the request id */
  async function approved(x: { d: string }) {
    const s = await submit(x.d)
    expect(s.status, JSON.stringify(s.body)).toBe(201)
    const id = String(((s.body.requests as Body[])?.[0] ?? s.body.request as Body)?.id ?? (s.body as { id?: string }).id)
    const a = await decide(id, { action: 'approve', reason: REASON, approvedAmountPaise: 28_910 })
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    return id
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    h.superUid = SUPER
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    await put(`users/${U}`, { uid: U, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
  }, T)
  afterAll(async () => {
    for (const p of cleanup) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    for (const c of ['walletServiceRequests', 'walletServiceRequestsLocks']) {
      for (const d of (await adminDb.collection(c).where('organizerUid', '==', U).get().catch(() => null))?.docs ?? []) await d.ref.delete().catch(() => null)
    }
  }, T)
  afterEach(() => { h.who = ''; h.next = [] })

  it('calculation: 250 unused of 500 (FIFO across two purchases) ⇒ gross ₹295.00, 2% deduction ₹5.90, net ₹289.10 — shown, then FROZEN on the request', async () => {
    const x = await closedEvent()
    const v = await view(x.d)
    expect(v.status).toBe(200)
    const s = (v.body.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!
    expect(s.state).toMatchObject({ purchased: 500, used: 250, ownUnused: 250 })
    expect(s.refund).toMatchObject({ eligible: true, quantity: 250, upperBoundPaise: 29_500, deduction: { percent: 2, grossPaise: 29_500, deductionPaise: 590, netPaise: 28_910 } })
    const sub = await submit(x.d)
    expect(sub.status).toBe(201)
    const id = String(((sub.body.requests as Body[])?.[0] ?? sub.body.request as Body)?.id)
    expect(await reqDoc(id)).toMatchObject({ status: 'submitted', quantity: 250, refundUpperBoundPaise: 29_500, deduction: { grossPaise: 29_500, deductionPaise: 590, netPaise: 28_910 } })
    expect((await submit(x.d)).status).toBe(409)                                   // the same units: never a second request
    // approval: never above the NET; the net applies once and retires exactly the units
    expect((await decide(id, { action: 'approve', reason: REASON, approvedAmountPaise: 29_500 })).body.code).toBe('AMOUNT_ABOVE_LIMIT')
    const [a, b] = await Promise.all([
      decide(id, { action: 'approve', reason: REASON, approvedAmountPaise: 28_910 }),
      decide(id, { action: 'approve', reason: REASON, approvedAmountPaise: 28_910 }),
    ])
    expect([a.status, b.status]).toEqual([200, 200])
    expect(await wa(x.d)).toMatchObject({ refunded: 250, consumed: 250 })
    const r = await reqDoc(id)
    expect(r).toMatchObject({ status: 'approved', approvedAmountPaise: 28_910 })
    expect((r.gatewayAllocation as Array<{ orderId: string; netPaise: number; grossPaise: number }>).map(p => [p.orderId, p.grossPaise, p.netPaise]))
      .toEqual([[`lic_${x.d}`, 5_900, 5_782], [`add_${x.d}_1`, 23_600, 23_128]])
    expect(h.refundCalls).toBe(0)                                                 // approval moves no money
  }, T)

  it('eligibility: an ACTIVE event and an AUTOMATIC review-expiry cancellation are refused; after the organizer archives it, it is eligible and the window starts then', async () => {
    const open = await closedEvent({ lifecycleStatus: 'published' })
    expect(((await view(open.d)).body.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!.refund).toMatchObject({ eligible: false, code: 'EVENT_NOT_CLOSED' })
    const auto = await closedEvent({ lifecycleStatus: 'cancelled', cancelledAt: hoursAgo(72), reviewClosure: { source: 'deadline_expired', closedAt: hoursAgo(72) } })
    const r1 = ((await view(auto.d)).body.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!.refund
    expect(r1).toMatchObject({ eligible: false, code: 'CLOSURE_NOT_MANUAL' })
    expect((await submit(auto.d)).status).toBe(409)
    const archived = { lifecycleStatus: 'archived', archivedAt: hoursAgo(1) }
    await adminDb.doc(`users/${U}/eventDrafts/${auto.d}`).update(archived)
    await adminDb.doc(`events/${auto.d}`).update(archived)
    const r2 = ((await view(auto.d)).body.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!.refund
    expect(r2).toMatchObject({ eligible: true, quantity: 250 })                  // 72h-old automatic cancellation never started the window
  }, T)

  it('server-side payout: one Razorpay refund per ORIGINAL payment, exact net split; completes only on the gateway answer; recorded INTERNAL — never a LIC-1 reversal; re-sending refunds nothing more', async () => {
    const x = await closedEvent()
    const id = await approved(x)
    const res = await pay(id)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.gateway).toMatchObject({ status: 'processed', pending: 0 })
    expect(refundsOf(x.p1).map(r => r.amount)).toEqual([5_782])
    expect(refundsOf(x.p2).map(r => r.amount)).toEqual([23_128])
    const r = await reqDoc(id)
    expect(r).toMatchObject({ status: 'processed', refundedAmountPaise: 28_910, processed: { payoutMethod: 'razorpay_refund' } })
    for (const rf of [...refundsOf(x.p1), ...refundsOf(x.p2)]) {
      expect(await refundRecord(rf.id)).toMatchObject({ status: 'processed', link: { classification: 'internal_echo' } })
    }
    // the signed webhook echo of both refunds: internal, applied to nothing else
    expect(await webhook('refund.processed', refundsOf(x.p1)[0], x.p1, x.rz1)).toBe(200)
    expect(await webhook('refund.processed', refundsOf(x.p2)[0], x.p2, x.rz2)).toBe(200)
    expect((await adminDb.doc(`licenseOrders/lic_${x.d}`).get()).get('paymentReversal')).toBeUndefined()
    expect((await adminDb.doc(`licenseOrders/add_${x.d}_1`).get()).get('paymentReversal')).toBeUndefined()
    const calls = h.refundCalls
    expect((await pay(id)).status).toBe(409)                                     // processed: nothing to pay
    expect(h.refundCalls).toBe(calls)
    // a manual record on the completed payout is a no-op replay or refused — never a second money record
    const manual = await decide(id, { action: 'mark_processed', reason: REASON, externalReference: 'manual-ref', refundedAmountPaise: 28_910 })
    expect([200, 409]).toContain(manual.status)
    expect((await reqDoc(id)).refundedAmountPaise).toBe(28_910)
  }, T)

  it('a LOST response (refund made, reply never arrived) is ADOPTED on the next run — never refunded twice', async () => {
    const x = await closedEvent()
    const id = await approved(x)
    h.next = ['lose']                                                           // first entry: made at Razorpay, response lost
    const first = await pay(id)
    expect(first.body.gateway).toMatchObject({ status: 'payout_initiated', pending: 1 })
    expect(refundsOf(x.p1)).toHaveLength(1)
    const calls = h.refundCalls
    const second = await pay(id)                                                // resume: adopts by key, issues nothing for it
    expect(second.body.gateway).toMatchObject({ status: 'processed' })
    expect(h.refundCalls).toBe(calls)
    expect(refundsOf(x.p1)).toHaveLength(1)
    expect((await reqDoc(id)).refundedAmountPaise).toBe(28_910)
  }, T)

  it('a PENDING gateway refund stays payout_initiated (manual "processed" refused) until the signed webhook confirms it', async () => {
    const x = await closedEvent()
    const id = await approved(x)
    h.next = ['pending', 'pending']
    expect((await pay(id)).body.gateway).toMatchObject({ status: 'payout_initiated', pending: 2 })
    expect((await decide(id, { action: 'mark_processed', reason: REASON, externalReference: 'bank-1', refundedAmountPaise: 28_910 })).body.code).toBe('GATEWAY_PAYOUT_ACTIVE')
    const [a, b] = [refundsOf(x.p1)[0], refundsOf(x.p2)[0]]
    expect(await webhook('refund.processed', { ...a, status: 'processed' }, x.p1, x.rz1)).toBe(200)
    expect((await reqDoc(id)).status).toBe('payout_initiated')
    expect(await webhook('refund.processed', { ...b, status: 'processed' }, x.p2, x.rz2)).toBe(200)
    expect(await webhook('refund.processed', { ...b, status: 'processed' }, x.p2, x.rz2)).toBe(200)   // duplicate delivery
    expect(await reqDoc(id)).toMatchObject({ status: 'processed', refundedAmountPaise: 28_910 })
    expect((await adminDb.doc(`licenseOrders/add_${x.d}_1`).get()).get('paymentReversal')).toBeUndefined()
  }, T)

  it('a REFUSED refund ⇒ payout_failed (units stay retired); a retry re-issues ONLY the failed payment under a new key', async () => {
    const x = await closedEvent()
    const id = await approved(x)
    h.next = ['refuse']                                                         // first payment refused, second processed
    expect((await pay(id)).body.gateway).toMatchObject({ status: 'payout_failed' })
    expect(await wa(x.d)).toMatchObject({ refunded: 250 })
    expect(refundsOf(x.p1)).toHaveLength(0)
    expect(refundsOf(x.p2)).toHaveLength(1)
    const retry = await pay(id)
    expect(retry.body.gateway).toMatchObject({ status: 'processed' })
    expect(refundsOf(x.p1)).toHaveLength(1)
    expect(refundsOf(x.p2)).toHaveLength(1)                                      // never refunded twice
    const r = await reqDoc(id)
    expect(r).toMatchObject({ status: 'processed', refundedAmountPaise: 28_910 })
    expect((r.gateway as { attempt: number }).attempt).toBe(2)
  }, T)

  it('never more than the payment still holds: an already-refunded payment fails its entry instead of over-refunding', async () => {
    const x = await closedEvent()
    const id = await approved(x)
    h.payments.get(x.p2)!.amount_refunded = 23_600 - 1_000                       // refunded elsewhere meanwhile
    expect((await pay(id)).body.gateway).toMatchObject({ status: 'payout_failed' })
    expect(refundsOf(x.p2)).toHaveLength(0)
    const e = ((await reqDoc(id)).gateway as { entries: Array<{ paymentId: string; status: string; failure: string }> }).entries.find(z => z.paymentId === x.p2)!
    expect(e).toMatchObject({ status: 'failed' })
    expect(e.failure).toMatch(/still refundable/)
  }, T)

  it('rejection releases the units (nothing retired, the organizer can request again); a request from before UCR-1 keeps its old (gross) terms', async () => {
    const x = await closedEvent()
    const s = await submit(x.d)
    const id = String(((s.body.requests as Body[])?.[0] ?? s.body.request as Body)?.id)
    expect((await decide(id, { action: 'reject', reason: 'Please resubmit after the reconciliation.' })).status).toBe(200)
    expect(await wa(x.d)).toMatchObject({ consumed: 250 })
    expect((await wa(x.d)).refunded ?? 0).toBe(0)
    expect((await submit(x.d)).status).toBe(201)
    // an older request (no frozen deduction) is approved on the gross bound, as before
    const y = await closedEvent()
    const s2 = await submit(y.d)
    const id2 = String(((s2.body.requests as Body[])?.[0] ?? s2.body.request as Body)?.id)
    await adminDb.doc(`walletServiceRequests/${id2}`).update({ deduction: FS.FieldValue.delete() })
    expect((await decide(id2, { action: 'approve', reason: REASON, approvedAmountPaise: 29_500 })).status).toBe(200)
    expect((await pay(id2)).body.code).toBe('NO_ALLOCATION')                    // the server payout is for UCR-1 requests; manual stays
  }, T)

  it('consumption racing the approval: units used after submission refuse the approval; nothing retired, no money', async () => {
    const x = await closedEvent()
    const calls = h.refundCalls
    const s = await submit(x.d)
    const id = String(((s.body.requests as Body[])?.[0] ?? s.body.request as Body)?.id)
    const { reserveServiceUnits } = await import('@/lib/licensing/serviceAllowanceLedger')
    expect(await reserveServiceUnits({ draftId: x.d, service: 'whatsapp', unitKey: `${P}_late`, quantity: 5, source: 'ucr1' })).toMatchObject({ mode: 'allowance' })
    const a = await decide(id, { action: 'approve', reason: REASON, approvedAmountPaise: 28_910 })
    expect(a.status).toBe(409)
    expect(await wa(x.d)).toMatchObject({ consumed: 255 })
    expect((await wa(x.d)).refunded ?? 0).toBe(0)
    expect(h.refundCalls).toBe(calls)
  }, T)
  it('UCR-1C · the organizer journey: closed for registration → Mark Complete (real route) → Wallet → refund WhatsApp, certificates AND photos → approve → Razorpay → webhook', async () => {
    // one live event: WhatsApp 300 + certificates 100 + photos 50 on the activation order, WhatsApp 200 on an add-on
    const d = `${P}_journey`
    const life = { lifecycleStatus: 'published' }
    await put(`users/${U}/eventDrafts/${d}`, { eventDetails: { info: { name: 'UCR1C Journey' }, seo: { urlSlug: d } }, status: 'published', eventType: 'sports', ...life })
    await put(`events/${d}`, { uid: U, draftId: d, eventType: 'sports', ...life })
    const certItem = { ...waItem(100, 11_800), service: 'certificates' }
    const mediaItem = { ...waItem(50, 5_900), service: 'media' }
    const [rz1, rz2, p1, p2] = [`order_ucr1c_a_${P}`, `order_ucr1c_b_${P}`, `pay_ucr1ca${P}`, `pay_ucr1cb${P}`]
    await put(`licenseOrders/lic_${d}`, { orderId: `lic_${d}`, eventId: d, organizerUid: U, purpose: 'purchase', status: 'paid', amountPaise: 53_100, razorpayAmountPaise: 53_100,
      razorpayOrderId: rz1, razorpayPaymentId: p1, serviceItems: [waItem(300, 35_400), certItem, mediaItem], servicesTotalPaise: 53_100, createdAt: hoursAgo(100), paidAt: hoursAgo(100) })
    await put(`licenseOrders/add_${d}_1`, { orderId: `add_${d}_1`, eventId: d, organizerUid: U, purpose: 'addon', status: 'paid', amountPaise: 23_600, razorpayAmountPaise: 23_600,
      razorpayOrderId: rz2, razorpayPaymentId: p2, serviceItems: [waItem(200, 23_600)], servicesTotalPaise: 23_600, createdAt: hoursAgo(90), paidAt: hoursAgo(90) })
    h.payments.set(p1, { id: p1, amount: 53_100, amount_refunded: 0, order_id: rz1, currency: 'INR', status: 'captured' })
    h.payments.set(p2, { id: p2, amount: 23_600, amount_refunded: 0, order_id: rz2, currency: 'INR', status: 'captured' })
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: U,
      whatsapp: { purchased: 500, consumed: 250, onExhausted: 'block' }, certificates: { purchased: 100, consumed: 40, onExhausted: 'block' }, media: { purchased: 50, consumed: 0 },
      appliedOrders: { [`lic_${d}`]: true, [`add_${d}_1`]: true } })
    await adminDb.doc(`eventServiceAllowances/${d}/usage/wa`).set({ service: 'whatsapp', quantity: 250, source: 'seed', createdAt: hoursAgo(10) })
    await adminDb.doc(`eventServiceAllowances/${d}/usage/cert`).set({ service: 'certificates', quantity: 40, source: 'seed', createdAt: hoursAgo(10) })
    cleanup.push(`eventServiceAllowances/${d}`)

    // while LIVE: nothing refundable, and the Wallet says WHERE to close the event
    const open = ((await view(d)).body.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!.refund
    expect(open).toMatchObject({ eligible: false, code: 'EVENT_NOT_CLOSED' })
    expect(String(open.reason)).toMatch(/Actions › Mark Complete/)

    // the organizer closes registrations, then marks the event complete — the REAL organizer status route
    const status = async (action: string) => {
      h.who = U
      const { POST } = await import('@/app/api/organizer/events/[eventId]/status/route')
      return json(await POST(req(`/api/organizer/events/${d}/status`, 'POST', { action }), { params: Promise.resolve({ eventId: d }) }))
    }
    expect((await status('close_registrations')).status).toBe(200)
    const done = await status('complete')                                          // registration_closed → completed (UCR-1C)
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    const ev = (await adminDb.doc(`events/${d}`).get()).data()!
    expect(ev.lifecycleStatus).toBe('completed')
    expect(ev.completedAt).toBeTruthy()
    expect((await adminDb.doc(`users/${U}/eventDrafts/${d}`).get()).get('lifecycleStatus')).toBe('completed')

    // the Wallet: purchased / used / unused per service, gross − 2% = net
    const w = (await view(d)).body.services as Array<{ state: Body; refund: Body }>
    const by = (s: string) => w.find(e => e.state.service === s)!
    expect(by('whatsapp').state).toMatchObject({ purchased: 500, used: 250, ownUnused: 250 })
    expect(by('whatsapp').refund).toMatchObject({ eligible: true, deduction: { grossPaise: 29_500, deductionPaise: 590, netPaise: 28_910 } })
    expect(by('certificates').state).toMatchObject({ purchased: 100, used: 40, ownUnused: 60 })
    expect(by('certificates').refund).toMatchObject({ eligible: true, deduction: { grossPaise: 7_080, deductionPaise: 142, netPaise: 6_938 } })
    expect(by('media').state).toMatchObject({ purchased: 50, ownUnused: 50 })
    expect(by('media').refund).toMatchObject({ eligible: true, deduction: { grossPaise: 5_900, deductionPaise: 118, netPaise: 5_782 } })

    // "refund all eligible" → one request per service, each with its own frozen deduction
    h.who = U
    const { POST } = await import('@/app/api/organizer/wallet/service-requests/route')
    const all = await json(await POST(req('/api/organizer/wallet/service-requests', 'POST', { kind: 'refund', draftId: d, services: 'all' })))
    expect(all.status, JSON.stringify(all.body)).toBe(201)
    const reqs = all.body.requests as Array<{ id: string; service: string; deduction: { netPaise: number } }>
    expect(reqs.map(r => r.service).sort()).toEqual(['certificates', 'media', 'whatsapp'])

    // Super Admin approves each at its net, then pays it through Razorpay; WhatsApp is confirmed by the webhook
    h.next = []
    for (const r of reqs) {
      expect((await decide(r.id, { action: 'approve', reason: REASON, approvedAmountPaise: r.deduction.netPaise })).status).toBe(200)
      if (r.service === 'whatsapp') h.next = ['pending', 'pending']
      const paid = await pay(r.id)
      expect(paid.status, JSON.stringify(paid.body)).toBe(200)
    }
    const waReq = reqs.find(r => r.service === 'whatsapp')!
    expect((await reqDoc(waReq.id)).status).toBe('payout_initiated')
    for (const [p, rz] of [[p1, rz1], [p2, rz2]] as const) {
      const pending = refundsOf(p).filter(x => x.status === 'pending')
      for (const x of pending) expect(await webhook('refund.processed', { ...x, status: 'processed' }, p, rz)).toBe(200)
    }
    for (const r of reqs) expect(await reqDoc(r.id)).toMatchObject({ status: 'processed', refundedAmountPaise: r.deduction.netPaise })
    // the ledger: exactly the unused units retired; the original payments refunded exactly the nets
    const l = (await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()!
    expect([l.whatsapp.refunded, l.certificates.refunded, l.media.refunded]).toEqual([250, 60, 50])
    const sum = (p: string) => refundsOf(p).reduce((n, x) => n + x.amount, 0)
    expect(sum(p1) + sum(p2)).toBe(28_910 + 6_938 + 5_782)
    expect(sum(p2)).toBe(23_128)
    for (const id of [`lic_${d}`, `add_${d}_1`]) expect((await adminDb.doc(`licenseOrders/${id}`).get()).get('paymentReversal')).toBeUndefined()
  }, T)
  // ── RBC-1 Task 4 · the organizer's screenshot (/dashboard/wallet): "Completed 31 Oct 2026", Refundable now ₹0.00,
  // Refund window "Not open", WhatsApp 5 bought / 2 used / 3 available, "Usage could not be verified right now", no
  // Request Refund button. Root cause: the event's DATES passed (the Wallet tab derives "Completed" from the end date)
  // but nobody closed it — the live event is still `published`, and the refund window opens only on a MANUAL closure
  // (UCR-1). The usage warning is the per-event `usage` sum failing; in production that query needs the
  // usage(service, quantity) composite index, which the emulator never enforces — injected here as FAILED_PRECONDITION.
  async function endedNotClosedEvent() {
    const d = `${P}_shot`
    const sched = { startDate: '2026-10-31', endDate: '2026-10-31', timezone: 'Asia/Kolkata' }
    await put(`users/${U}/eventDrafts/${d}`, { eventDetails: { info: { name: 'RBC1 Screenshot' }, seo: { urlSlug: d }, schedule: sched }, status: 'published', eventType: 'sports', lifecycleStatus: 'published' })
    await put(`events/${d}`, { uid: U, draftId: d, eventType: 'sports', lifecycleStatus: 'published' })
    const rz = `order_rbc1_${P}`, p = `pay_rbc1${P}`
    await put(`licenseOrders/lic_${d}`, { orderId: `lic_${d}`, eventId: d, organizerUid: U, purpose: 'purchase', status: 'paid', amountPaise: 590, razorpayAmountPaise: 590,
      razorpayOrderId: rz, razorpayPaymentId: p, serviceItems: [waItem(5, 590)], servicesTotalPaise: 590, createdAt: hoursAgo(400), paidAt: hoursAgo(400) })
    h.payments.set(p, { id: p, amount: 590, amount_refunded: 0, order_id: rz, currency: 'INR', status: 'captured' })
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: U, whatsapp: { purchased: 5, consumed: 2, onExhausted: 'block' }, appliedOrders: { [`lic_${d}`]: true } })
    await adminDb.doc(`eventServiceAllowances/${d}/usage/seed`).set({ service: 'whatsapp', quantity: 2, source: 'seed', createdAt: hoursAgo(300) })
    cleanup.push(`eventServiceAllowances/${d}`)
    return { d, p, rz }
  }
  const detailOf = async (d: string) => {
    h.who = U
    const { GET } = await import('@/app/api/organizer/wallet/events/[draftId]/route')
    return json(await GET(req(`/api/organizer/wallet/events/${d}`), { params: Promise.resolve({ draftId: d }) }))
  }
  /** Production's missing-index failure, only for the per-event `usage` sum (every other query runs for real). */
  const failUsageSum = () => {
    const orig = FS.Query.prototype.aggregate
    return vi.spyOn(FS.Query.prototype, 'aggregate').mockImplementation(function (this: import('firebase-admin/firestore').Query, spec: never) {
      const q = orig.call(this, spec)
      const collectionId = (this as unknown as { _queryOptions?: { collectionId?: string } })._queryOptions?.collectionId
      if (collectionId !== 'usage') return q
      return Object.assign(Object.create(Object.getPrototypeOf(q)), q, {
        get: async () => { throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 }) },
      })
    })
  }

  it('RBC-1 · fixture 1 — the screenshot: dates passed, never closed, usage unverifiable → not refundable, and the Wallet says why', async () => {
    const { d } = await endedNotClosedEvent()
    // the header: the Wallet tab says Completed (by date) while the lifecycle is still published
    const det = await detailOf(d)
    expect(det.status, JSON.stringify(det.body)).toBe(200)
    expect((det.body as { event: Body }).event).toMatchObject({ phase: 'completed', lifecycle: 'published', startDate: '2026-10-31' })

    const spy = failUsageSum()
    try {
      const v = (await view(d)).body
      expect(v).toMatchObject({ closed: false, refundDeadline: null })                     // → "Refund window: Not open"
      const w = (v.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!
      expect(w.state).toMatchObject({ purchased: 5, problem: { code: 'USAGE_UNVERIFIABLE', reason: 'Usage could not be verified right now. Try again later.' } })
      expect(w.refund.eligible).toBe(false)                                                // → ₹0.00, no Request Refund button
      expect(['EVENT_NOT_CLOSED', 'USAGE_UNVERIFIABLE']).toContain(w.refund.code)
      // a refund request cannot be forced past the server either
      const s = await submit(d)
      expect(s.status).toBeGreaterThanOrEqual(400)
    } finally { spy.mockRestore() }

    // with the index in place the usage reads exactly (2 used, 3 unused); still not refundable — the event is open
    const ok = (await view(d)).body
    const w2 = (ok.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!
    expect(w2.state).toMatchObject({ purchased: 5, used: 2, ownUnused: 3 })
    expect(w2.state.problem ?? null).toBeNull()
    expect(w2.refund).toMatchObject({ eligible: false, code: 'EVENT_NOT_CLOSED' })
    expect(String(w2.refund.reason)).toMatch(/Actions › Mark Complete/)
  }, T)

  it('RBC-1 · fixture 2 — the same event once the organizer marks it complete: eligible, request submitted, Super Admin sees it', async () => {
    const { d } = await endedNotClosedEvent()
    h.who = U
    const { POST: STATUS } = await import('@/app/api/organizer/events/[eventId]/status/route')
    const done = await json(await STATUS(req(`/api/organizer/events/${d}/status`, 'POST', { action: 'complete' }), { params: Promise.resolve({ eventId: d }) }))
    expect(done.status, JSON.stringify(done.body)).toBe(200)
    // who closed it is kept (the closure opens the refund window) — the fire-and-forget audit row
    let audit: FirebaseFirestore.QuerySnapshot | null = null
    for (let i = 0; i < 20 && !audit?.size; i++) {
      audit = await adminDb.collection('teamAuditLogs').where('entityId', '==', d).where('action', '==', 'event.completed').get()
      if (!audit.size) await new Promise(r => setTimeout(r, 100))
    }
    expect(audit!.size).toBe(1)
    expect(audit!.docs[0].data()).toMatchObject({ organizerUid: U, actorUid: U, entityType: 'event', metadata: { slug: d, lifecycleStatus: 'completed' } })
    cleanup.push(audit!.docs[0].ref.path)
    const live = (await adminDb.doc(`events/${d}`).get()).data()!
    expect(live.lifecycleStatus).toBe('completed')
    expect(live.completedAt).toBeTruthy()

    const v = (await view(d)).body
    expect(v.closed).toBe(true)
    expect(typeof v.refundDeadline).toBe('string')                                          // → the 24-hour window, with its date
    const w = (v.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!
    expect(w.state).toMatchObject({ purchased: 5, used: 2, ownUnused: 3 })
    // 3 unused × ₹1.18 = ₹3.54 gross − 2% (₹0.07, half-up) = ₹3.47 net
    expect(w.refund).toMatchObject({ eligible: true, deduction: { grossPaise: 354, deductionPaise: 7, netPaise: 347 } })

    const s = await submit(d)
    expect(s.status, JSON.stringify(s.body)).toBe(201)
    const id = String((s.body.request as Body | undefined)?.id ?? (s.body.requests as Body[] | undefined)?.[0]?.id)
    expect(await reqDoc(id)).toMatchObject({ status: 'submitted', kind: 'refund', service: 'whatsapp', deduction: { netPaise: 347 } })
    h.who = SUPER
    const { GET: QUEUE } = await import('@/app/api/admin/wallet-service-requests/route')
    const q = await json(await QUEUE(req('/api/admin/wallet-service-requests')))
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    expect(JSON.stringify(q.body)).toContain(id)
  }, T)

  it('RBC-1 · a manual closure older than 24 hours: the window shows its date and is closed; no request is accepted', async () => {
    const { d } = await closedEvent({ lifecycleStatus: 'completed', completedAt: hoursAgo(30) })
    const v = (await view(d)).body
    expect(v).toMatchObject({ closed: true, refundWindowOpen: false })
    expect(typeof v.refundDeadline).toBe('string')
    const w = (v.services as Array<{ state: Body; refund: Body }>).find(e => e.state.service === 'whatsapp')!
    expect(w.refund).toMatchObject({ eligible: false, code: 'REFUND_WINDOW_CLOSED' })
    expect((await submit(d)).status).toBeGreaterThanOrEqual(400)
  }, T)
})
