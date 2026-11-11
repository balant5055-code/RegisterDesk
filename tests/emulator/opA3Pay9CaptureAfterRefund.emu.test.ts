// OP-A3 · PAY-9 — a licence payment CAPTURED after (or while) it is refunded never (re)activates the entitlement, on REAL
// Firestore through the REAL routes: the purchase route creates a genuine pending activation order; refunds and captures
// arrive through the signed registration webhook; the browser confirm, the self-heal and the sweep's guarded entry run on
// a mocked Razorpay. Covered: refund before capture, capture before refund, delayed capture, duplicate capture, duplicate
// refund, concurrent refund + capture, webhook replay, a pending refund (ambiguous), a partial refund (LIC-1 policy),
// recovery (self-heal + sweep entry), Super Admin review, cross-organizer isolation. No refund / payout call is made.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `pay9_key_${P}`
const WHSEC = `pay9_whsec_${P}`
const UID = `pay9-org-${P}`
const SUPER = `pay9-super-${P}`

const h = vi.hoisted(() => ({
  seq: 0, admin: '' as string, refundCalls: 0, workspace: '' as string,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  orderPayments: new Map<string, Array<Record<string, unknown>>>(),
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `pay9_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pay9', RAZORPAY_KEY_SECRET: `pay9_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_pay9_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (id: string) => ({ items: h.orderPayments.get(id) ?? [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: h.workspace || `pay9-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => { const uid = h.workspace || `pay9-org-${process.pid}`; return { callerUid: uid, workspaceUid: uid, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false } }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin || null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === `pay9-super-${process.pid}` ? h.admin : null),
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('OP-A3 · PAY-9 · capture after refund', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm: (r: NextRequest) => Promise<Response>
  let route: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response> }
  let car: typeof import('@/lib/licensing/captureAfterRefund')
  let selfHeal: typeof import('@/lib/licensing/activationSelfHeal')['settleCapturedActivation']
  let n = 0

  function draftDoc(id: string, uid: string) {
    return {
      id, uid, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
      eventType: 'sports', eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
      visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
      pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{ id: 'pass_0', name: '10K', type: 'paid', price: 1500, unlimited: true, quantity: null, status: 'active', salesStartDate: '2026-01-01', salesEndDate: '2099-12-30' }] },
      eventDetails: { info: { name: `Pay9 ${id}` }, schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' } },
      licenseTier: 'free', publishedAt: null, registrationCapacity: 250, createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })
  /** A genuine PENDING activation order (the real purchase route) and the payment that will be captured on it. */
  async function pending(uid = UID) {
    h.workspace = uid
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true }, { merge: true })
    const id = `pay9-d${++n}-${P}`
    await db.doc(`users/${uid}/eventDrafts/${id}`).set(draftDoc(id, uid))
    const before = h.orders.length
    const r = await purchase(req({ eventId: id, capacity: 250 }))
    expect(r.status).toBe(200)
    const ord = h.orders[before]
    const paymentId = `pay_pay9x${n}x${P}`
    return { uid, id, orderDocId: `lic_${id}`, rzp: ord.id, amount: ord.amount, paymentId }
  }
  const order = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).data()!
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let ev = 0
  const post = (body: string, eventId = `evt_pay9_${P}_${++ev}`) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId } }))
  const captured = (o: { rzp: string; paymentId: string; amount: number }) => JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: 1_790_000_000,
    payload: { payment: { entity: { id: o.paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const refund = (o: { rzp: string; paymentId: string }, refundId: string, amount: number, status: 'processed' | 'created' = 'processed') => JSON.stringify({ entity: 'event', event: `refund.${status}`, created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: o.paymentId, amount, currency: 'INR', status: status === 'created' ? 'pending' : 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: o.paymentId, order_id: o.rzp, amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const browserConfirm = (o: { id: string; rzp: string; paymentId: string }) => confirm(req({ eventId: o.id, razorpay_order_id: o.rzp, razorpay_payment_id: o.paymentId,
    razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${o.rzp}|${o.paymentId}`).digest('hex') }))
  /** never "paid without its reversal": an activated order whose payment was refunded must carry the LIC-1 hold */
  async function invariant(o: { orderDocId: string; paymentId: string }) {
    const d = await order(o.orderDocId)
    if (d.status === 'paid') expect(d.paymentReversal).toMatchObject({ state: 'reversed' })
    else expect(d.captureAfterRefund).toMatchObject({ paymentIds: [o.paymentId] })
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    route = await import('@/app/api/admin/licenses/payment-reversals/route') as never
    car = await import('@/lib/licensing/captureAfterRefund')
    selfHeal = (await import('@/lib/licensing/activationSelfHeal')).settleCapturedActivation
  }, T)

  it('refund completed BEFORE the (delayed) capture webhook: never activated, marked for review; replays and duplicates change nothing', async () => {
    const o = await pending()
    expect((await post(refund(o, `rfnd_pay9a${P}`, o.amount))).status).toBe(200)
    const body = captured(o)
    expect((await post(body, `evt_cap_${P}_a`)).status).toBe(200)
    expect((await post(body, `evt_cap_${P}_a`)).status).toBe(200)      // replay (same event id)
    expect((await post(body)).status).toBe(200)                        // duplicate capture (new event id)
    const d = await order(o.orderDocId)
    expect(d.status).toBe('created')
    expect(d.razorpayPaymentId ?? null).toBeNull()
    expect(d.captureAfterRefund).toMatchObject({ paymentIds: [o.paymentId], refund: 'full', reviewOpen: true })
    expect(d.paymentReversal).toBeUndefined()
    // a duplicate refund delivery changes nothing either
    expect((await post(refund(o, `rfnd_pay9a${P}`, o.amount))).status).toBe(200)
    expect((await order(o.orderDocId)).status).toBe('created')
  }, T)

  it('browser confirm with a payment Razorpay reports REFUNDED: 400 PAYMENT_REFUNDED, nothing activated (no suspicious-payment flag)', async () => {
    const o = await pending()
    h.payments.set(o.paymentId, { id: o.paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'refunded', amount_refunded: o.amount })
    const r = await browserConfirm(o)
    expect(r.status).toBe(400)                                       // the confirm's existing "payment not usable" status
    expect(await r.json()).toMatchObject({ code: 'PAYMENT_REFUNDED' })
    expect((await order(o.orderDocId)).status).toBe('created')
    expect((await order(o.orderDocId)).captureAfterRefund).toMatchObject({ refund: 'full', gatewayStatus: 'refunded' })
    expect((await db.collection('suspiciousPayments').where('paymentId', '==', o.paymentId).get()).size).toBe(0)
  }, T)

  it('capture BEFORE refund: activated; the later refund reaches it through LIC-1 (held, never silently active)', async () => {
    const o = await pending()
    h.payments.set(o.paymentId, { id: o.paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', amount_refunded: 0 })
    expect((await browserConfirm(o)).status).toBe(200)
    expect((await order(o.orderDocId)).status).toBe('paid')
    expect((await post(refund(o, `rfnd_pay9b${P}`, o.amount))).status).toBe(200)
    expect((await order(o.orderDocId)).paymentReversal).toMatchObject({ state: 'reversed', refundedPaise: o.amount })
    // a capture replay afterwards never re-activates anything new
    expect((await post(captured(o))).status).toBe(200)
    await invariant(o)
  }, T)

  it('concurrent refund and capture: whichever commits first, the order is never left paid without its reversal', async () => {
    for (let i = 0; i < 3; i++) {
      const o = await pending()
      const results = await Promise.all([post(refund(o, `rfnd_pay9c${i}x${P}`, o.amount)), post(captured(o))])
      for (const r of results) expect([200, 500]).toContain(r.status)
      // Razorpay redelivers anything not acknowledged; then the invariant must hold
      await post(refund(o, `rfnd_pay9c${i}x${P}`, o.amount)); await post(captured(o))
      await invariant(o)
    }
  }, T)

  it('a PENDING refund that would cover the charge: ambiguous ⇒ not activated, review; a PARTIAL processed refund ⇒ activated under LIC-1 review', async () => {
    const a = await pending()
    expect((await post(refund(a, `rfnd_pay9p${P}`, a.amount, 'created'))).status).toBe(200)
    // refund.created is recorded for a licence payment as a PENDING gateway refund (webhook route): never counted as money
    const pend = await db.doc(`gatewayRefundPayments/${a.paymentId}`).get()
    expect((pend.get('totals') as { pendingPaise?: number; processedPaise?: number })).toMatchObject({ pendingPaise: a.amount, processedPaise: 0 })
    expect((await post(captured(a))).status).toBe(200)
    expect(await order(a.orderDocId)).toMatchObject({ status: 'created', captureAfterRefund: { refund: 'pending_full' } })
    const b = await pending()
    expect((await post(refund(b, `rfnd_pay9q${P}`, 1_000))).status).toBe(200)
    expect((await post(captured(b))).status).toBe(200)
    const d = await order(b.orderDocId)
    expect(d.status).toBe('paid')
    expect(d.paymentReversal).toMatchObject({ state: 'partial', reviewOpen: true, refundedPaise: 1_000 })
  }, T)

  it('recovery: the self-heal and the sweep entry refuse a refunded capture (and record it for review)', async () => {
    const a = await pending()
    await post(refund(a, `rfnd_pay9h${P}`, a.amount))
    h.orderPayments.set(a.rzp, [{ id: a.paymentId, status: 'captured', amount: a.amount, currency: 'INR' }])   // a partial view: still "captured"
    expect(await selfHeal(a.id, a.uid)).toBe('unapplied')
    expect(await order(a.orderDocId)).toMatchObject({ status: 'created', captureAfterRefund: { detectedBy: 'self_heal' } })
    const b = await pending()
    await post(refund(b, `rfnd_pay9s${P}`, b.amount))
    expect(await car.recoverLicensePaymentCapturedGuarded(b.rzp, b.paymentId, b.amount, 'INR', 'sweep')).toBe('handled')
    expect(await order(b.orderDocId)).toMatchObject({ status: 'created', captureAfterRefund: { detectedBy: 'sweep' } })
  }, T)

  it('Super Admin review: listed; acknowledged only by a Super Admin with a reason; audited; idempotent; nothing activates', async () => {
    const o = await pending()
    await post(refund(o, `rfnd_pay9r${P}`, o.amount))
    await post(captured(o))
    h.admin = SUPER
    const list = await (await route.GET(new NextRequest('http://x/x?capturesAfterRefund=1', { headers: { authorization: 'Bearer t' } }))).json() as { items: Array<{ orderId: string }> }
    expect(list.items.map(i => i.orderId)).toContain(o.orderDocId)
    const ack = (body: Record<string, unknown>, as = SUPER) => { h.admin = as; return route.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ confirm: true, action: 'acknowledge_capture_after_refund', orderId: o.orderDocId, ...body }), headers: { authorization: 'Bearer t' } })) }
    expect((await ack({ reason: 'refund confirmed at Razorpay', requestId: `pay9req${P}x0` }, `plain-${P}`)).status).toBe(403)
    expect((await ack({ reason: '', requestId: `pay9req${P}x1` })).status).toBe(400)
    const id = `pay9req${P}x2`
    expect(await (await ack({ reason: 'refund confirmed at Razorpay', requestId: id })).json()).toMatchObject({ ok: true, duplicate: false })
    expect(await (await ack({ reason: 'refund confirmed at Razorpay', requestId: id })).json()).toMatchObject({ ok: true, duplicate: true })
    expect((await db.doc(`adminAuditLogs/lic_capture_after_refund_${id}`).get()).data()).toMatchObject({ action: 'license.capture_after_refund_reviewed', adminUid: SUPER })
    expect(await order(o.orderDocId)).toMatchObject({ status: 'created', captureAfterRefund: { reviewOpen: false } })
  }, T)

  it('cross-organizer isolation: one organizer\'s refund never blocks another organizer\'s capture', async () => {
    const a = await pending(`pay9-orgA-${P}`)
    const b = await pending(`pay9-orgB-${P}`)
    await post(refund(a, `rfnd_pay9x${P}`, a.amount))
    expect((await post(captured(b))).status).toBe(200)
    expect((await order(b.orderDocId)).status).toBe('paid')
    expect((await order(b.orderDocId)).captureAfterRefund).toBeUndefined()
    expect((await post(captured(a))).status).toBe(200)
    expect((await order(a.orderDocId)).status).toBe('created')
    expect(h.refundCalls).toBe(0)
  }, T)
  // ─── PAY-9 final verification · the guard → activation-commit window, made deterministic ───────────────────────
  //
  // The refund is committed at the FIRST Firestore transaction started after arming. A passing PAY-9 guard starts no
  // transaction (it only reads; it writes its marker only when it REFUSES), so that first transaction necessarily
  // belongs to the settlement AFTER the guard passed: the refund lands exactly inside the window.
  function refundLandsAfterGuard(o: { rzp: string; paymentId: string }, refundId: string, amount: number) {
    const real = db.runTransaction.bind(db)
    const state = { fired: false }
    const spy = vi.spyOn(db, 'runTransaction').mockImplementation((async (fn: never, opts?: never) => {
      if (!state.fired) {
        state.fired = true
        spy.mockRestore()
        expect((await post(refund(o, refundId, amount))).status).toBe(200)
      }
      return real(fn, opts)
    }) as never)
    return state
  }
  const nothingGranted = async (o: { orderDocId: string; id: string }) => {
    const d = await order(o.orderDocId)
    expect(d.status).toBe('created')
    expect(d.razorpayPaymentId ?? null).toBeNull()
    expect(d.paymentReversal).toBeUndefined()
    expect((await db.collection('licenseHistory').where('eventId', '==', o.id).get()).size).toBe(0)
  }

  it('window: a refund committed AFTER the guard passed and BEFORE activation commits is refused inside the activation transaction (sweep entry)', async () => {
    const o = await pending()
    const w = refundLandsAfterGuard(o, `rfnd_pay9w${P}`, o.amount)
    expect(await car.recoverLicensePaymentCapturedGuarded(o.rzp, o.paymentId, o.amount, 'INR', 'sweep')).toBe('handled')
    expect(w.fired).toBe(true)
    await nothingGranted(o)
    expect((await order(o.orderDocId)).captureAfterRefund).toMatchObject({ paymentIds: [o.paymentId], refund: 'full', detectedBy: 'sweep', reviewOpen: true })
    // redeliveries and a webhook replay change nothing and never re-mark
    expect((await post(captured(o))).status).toBe(200)
    expect((await post(captured(o))).status).toBe(200)
    await nothingGranted(o)
    expect((await order(o.orderDocId)).captureAfterRefund.paymentIds).toEqual([o.paymentId])
  }, T)

  it('window: the same interleaving through the SIGNED capture webhook is acknowledged with the capture recorded, never activated', async () => {
    const o = await pending()
    const w = refundLandsAfterGuard(o, `rfnd_pay9v${P}`, o.amount)
    expect((await post(captured(o))).status).toBe(200)
    expect(w.fired).toBe(true)
    await nothingGranted(o)
    expect((await order(o.orderDocId)).captureAfterRefund).toMatchObject({ paymentIds: [o.paymentId], refund: 'full' })
  }, T)

  it('window: the self-heal is refused the same way (unapplied, recorded) — no licence, no history', async () => {
    const o = await pending()
    h.orderPayments.set(o.rzp, [{ id: o.paymentId, status: 'captured', amount: o.amount, currency: 'INR' }])
    const w = refundLandsAfterGuard(o, `rfnd_pay9u${P}`, o.amount)
    expect(await selfHeal(o.id, o.uid)).toBe('unapplied')
    expect(w.fired).toBe(true)
    await nothingGranted(o)
    expect((await order(o.orderDocId)).captureAfterRefund).toMatchObject({ detectedBy: 'self_heal' })
  }, T)

  it('the UNGUARDED settlement itself refuses once the refund is recorded (defence in depth): transient retry, nothing written', async () => {
    const { recoverLicensePaymentCaptured } = await import('@/lib/licensing/licencePaymentRecovery')
    const o = await pending()
    expect((await post(refund(o, `rfnd_pay9t${P}`, o.amount))).status).toBe(200)
    expect(await recoverLicensePaymentCaptured(o.rzp, o.paymentId, o.amount, 'INR', 'sweep')).toBe('retry')
    await nothingGranted(o)
    expect((await order(o.orderDocId)).captureAfterRefund).toBeUndefined()   // the bare settlement never records; the guarded entry does
  }, T)

  it('interrupted post-check: activation committed (partial refund recorded) but the process died before the LIC-1 feed — the next delivery completes it', async () => {
    const { recoverLicensePaymentCaptured } = await import('@/lib/licensing/licencePaymentRecovery')
    const o = await pending()
    expect((await post(refund(o, `rfnd_pay9i${P}`, 1_000))).status).toBe(200)
    expect(await recoverLicensePaymentCaptured(o.rzp, o.paymentId, o.amount, 'INR', 'webhook')).toBe('handled')   // = crash before the post-check
    expect((await order(o.orderDocId)).status).toBe('paid')
    expect((await order(o.orderDocId)).paymentReversal).toBeUndefined()
    expect((await post(captured(o))).status).toBe(200)                  // Razorpay redelivery / sweep pass
    expect((await order(o.orderDocId)).paymentReversal).toMatchObject({ state: 'partial', refundedPaise: 1_000, reviewOpen: true })
    expect((await post(captured(o))).status).toBe(200)                  // idempotent
    expect((await order(o.orderDocId)).paymentReversal).toMatchObject({ state: 'partial', refundedPaise: 1_000 })
  }, T)

  it('the in-transaction assertion: full / pending-full throw before any write; partial, none and no payment id pass', async () => {
    const { txnAssertNotRefundedBeforeSettlement, RefundedBeforeSettlementError } = await import('@/lib/licensing/refundBeforeSettlement')
    const pid = (k: string) => `pay_pay9a${k}x${P}`
    await db.doc(`gatewayRefundPayments/${pid('f')}`).set({ totals: { processedPaise: 5_000, pendingPaise: 0 } })
    await db.doc(`gatewayRefundPayments/${pid('p')}`).set({ totals: { processedPaise: 1_000, pendingPaise: 4_000 } })
    await db.doc(`gatewayRefundPayments/${pid('q')}`).set({ totals: { processedPaise: 1_000, pendingPaise: 0 } })
    const run = (id: string | null) => db.runTransaction(t => txnAssertNotRefundedBeforeSettlement(t, id, 5_000))
    await expect(run(pid('f'))).rejects.toBeInstanceOf(RefundedBeforeSettlementError)
    await expect(run(pid('p'))).rejects.toMatchObject({ refund: 'pending_full' })
    await expect(run(pid('q'))).resolves.toBeUndefined()
    await expect(run(pid('none'))).resolves.toBeUndefined()
    await expect(run(null)).resolves.toBeUndefined()
  }, T)
})
