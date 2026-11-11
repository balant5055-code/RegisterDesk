// OP-A3 · LIC-1 — an EXTERNAL refund / chargeback of a licence-family payment reaches the entitlement it bought, on
// REAL Firestore, through the REAL registration webhook (/api/webhooks/razorpay: refund.processed + payment.dispute.*):
//   full refund ⇒ new seats blocked, the order's unused units held; seats sold / capacity / consumed units untouched
//   partial refund ⇒ nothing held, Super Admin review opened, service requests refused meanwhile
//   dispute opened ⇒ blocked; won ⇒ released; lost ⇒ blocked (final); a dispute never clears refunded money
//   duplicate / concurrent / out-of-order deliveries apply once; a failed write is retried by the redelivery
//   Super Admin review: authorised, reason required, audited, idempotent per requestId
//   isolation: another organizer's event / order is never touched
// Synthetic data only; the Razorpay client is a stub that refuses every call.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const WHSEC = `lic1_whsec_${P}`
const SUPER = `lic1-super-${P}`
const PASS = 'pass-a'

const h = vi.hoisted(() => ({ admin: '' as string, gatewayCalls: 0, failReversalWrites: 0 }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic1_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => {
  const refuse = async () => { h.gatewayCalls++; throw new Error('gateway disabled in this suite') }
  return { RAZORPAY_KEY_ID: 'rzp_test_lic1', RAZORPAY_KEY_SECRET: 'lic1', razorpay: { payments: { fetch: refuse, refund: refuse, fetchMultipleRefund: refuse }, orders: { fetch: refuse, fetchPayments: refuse } } }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin || null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === `lic1-super-${process.pid}` ? h.admin : null),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => {} }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('OP-A3 · LIC-1 · external refund / chargeback → licence entitlement', () => {
  let db: import('firebase-admin/firestore').Firestore
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let gate: typeof import('@/lib/registrations/gate')['checkRegistrationGate']
  let ledger: typeof import('@/lib/licensing/serviceAllowanceLedger')
  let certCap: typeof import('@/lib/certificates/capacity')['readCertificateCapacity']
  let reversal: typeof import('@/lib/licensing/licencePaymentReversal')
  let block: typeof import('@/lib/licensing/licenceRegistrationBlock')['licenceRegistrationBlock']
  let webhook: (r: NextRequest) => Promise<Response>
  let reviewRoute: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response> }
  let n = 0

  /** A published capacity event: activation order (150 paid seats + WhatsApp 100 + certificates 50), 40 seats sold. */
  async function event(o: { sold?: number; addon?: boolean } = {}) {
    const k = ++n
    const uid = `lic1-org-${k}-${P}`, d = `lic1-d${k}-${P}`, slug = `lic1-ev${k}-${P}`, orderId = `lic_${d}`
    const paymentId = `pay_lic1${k}x${P}`, rzpOrderId = `order_lic1${k}x${P}`
    await db.doc(`events/${slug}`).set({
      slug, uid, draftId: d, lifecycleStatus: 'published', totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name: 'LIC1 Event' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [{ id: PASS, name: 'Pass A', price: 100, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: o.sold ?? 40, passCounts: { [PASS]: o.sold ?? 40 }, revenuePaise: 0, statsVersion: 3 })
    await db.doc(`eventLicenses/${slug}`).set({ eventId: slug, organizerUid: uid, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    const items = [
      { service: 'whatsapp', quantity: 100, unitPricePaise: 45, basePaise: 4500, gstRatePercent: 18, gstPaise: 810, totalPaise: 5310, onExhausted: 'block' },
      { service: 'certificates', quantity: 50, unitPricePaise: 100, basePaise: 5000, gstRatePercent: 18, gstPaise: 900, totalPaise: 5900, onExhausted: 'block' },
    ]
    await db.doc(`licenseOrders/${orderId}`).set({
      orderId, eventId: d, organizerUid: uid, status: 'paid', purpose: 'purchase', commercialModel: 'capacity',
      amountPaise: 28_910, razorpayAmountPaise: 28_910, razorpayOrderId: rzpOrderId, razorpayPaymentId: paymentId, consumed: true, eventSlug: slug,
      serviceItems: items, capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    const led: Record<string, unknown> = {
      draftId: d, organizerUid: uid, appliedOrders: { [orderId]: true },
      whatsapp: { purchased: 100, consumed: 30, onExhausted: 'block' }, certificates: { purchased: 50, consumed: 0, onExhausted: 'block' },
    }
    let addon: { orderId: string; paymentId: string; rzpOrderId: string } | null = null
    if (o.addon) {
      addon = { orderId: `add_${d}_1`, paymentId: `pay_lic1a${k}x${P}`, rzpOrderId: `order_lic1a${k}x${P}` }
      await db.doc(`licenseOrders/${addon.orderId}`).set({
        orderId: addon.orderId, eventId: d, organizerUid: uid, status: 'paid', purpose: 'addon', amountPaise: 10_620, razorpayAmountPaise: 10_620,
        razorpayOrderId: addon.rzpOrderId, razorpayPaymentId: addon.paymentId,
        serviceItems: [{ service: 'whatsapp', quantity: 200, unitPricePaise: 45, basePaise: 9000, gstRatePercent: 18, gstPaise: 1620, totalPaise: 10_620, onExhausted: 'block' }],
      })
      led.appliedOrders = { [orderId]: true, [addon.orderId]: true }
      led.whatsapp = { purchased: 300, consumed: 30, onExhausted: 'block' }
    }
    await db.doc(`eventServiceAllowances/${d}`).set(led)
    return { uid, d, slug, orderId, paymentId, rzpOrderId, addon }
  }

  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let ev = 0
  const post = (body: string, eventId = `evt_lic1_${P}_${++ev}`) => webhook(new NextRequest('http://x/api/webhooks/razorpay', {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId },
  }))
  const refundEvent = (refundId: string, paymentId: string, rzpOrderId: string, amount: number, status = 'processed') => JSON.stringify({
    entity: 'event', event: `refund.${status}`, created_at: 1_790_000_000, payload: {
      refund: { entity: { id: refundId, payment_id: paymentId, amount, currency: 'INR', status, created_at: 1_790_000_000 } },
      payment: { entity: { id: paymentId, order_id: rzpOrderId, amount: 28_910, currency: 'INR', status: 'captured', notes: [] } },
    } })
  const disputeEvent = (action: 'created' | 'won' | 'lost' | 'closed', disputeId: string, paymentId: string, rzpOrderId: string, amount: number) => JSON.stringify({
    entity: 'event', event: `payment.dispute.${action}`, created_at: 1_790_000_000, payload: {
      dispute: { entity: { id: disputeId, entity: 'dispute', payment_id: paymentId, amount, currency: 'INR', status: action === 'created' ? 'open' : action, phase: 'chargeback', reason_code: 'fraud' } },
      payment: { entity: { id: paymentId, order_id: rzpOrderId, amount: 28_910, currency: 'INR', status: 'captured' } },
    } })

  const licence = async (slug: string) => (await db.doc(`eventLicenses/${slug}`).get()).data() ?? {}
  const led = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).data() ?? {}
  const orderRev = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).get('paymentReversal') as Record<string, unknown> | undefined
  const register = (slug: string, uid: string, i: number) => regs.createRegistration({
    eventSlug: slug, passId: PASS, passName: 'Pass A', passCapacity: null, eventName: 'LIC1 Event', organizerUid: uid,
    attendee: { name: `A${i}`, email: `lic1-${slug}-${i}@example.com` },
  } as never)
  const review = (body: Record<string, unknown>, as = SUPER) => { h.admin = as; return reviewRoute.POST(new NextRequest('http://x/api/admin/licenses/payment-reversals', { method: 'POST', body: JSON.stringify({ confirm: true, ...body }), headers: { 'content-type': 'application/json', authorization: 'Bearer t' } })) }
  let rq = 0
  const reqId = () => `lic1req${P}x${++rq}`

  /** Everything a reversal must NEVER touch. */
  async function untouched(e: Awaited<ReturnType<typeof event>>, sold: number) {
    expect((await db.doc(`events/${e.slug}`).get()).get('totalCapacity')).toBe(250)
    expect((await licence(e.slug)).capacity).toBe(250)
    expect((await db.doc(`registrationCounters/${e.slug}`).get()).get('totalCount')).toBe(sold)
    const l = await led(e.d)
    expect((l.whatsapp as { consumed: number }).consumed).toBeGreaterThanOrEqual(30)
    expect((await db.doc(`licenseOrders/${e.orderId}`).get()).get('status')).toBe('paid')
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    regs = await import('@/lib/firebase/firestore/registrations')
    gate = (await import('@/lib/registrations/gate')).checkRegistrationGate
    ledger = await import('@/lib/licensing/serviceAllowanceLedger')
    certCap = (await import('@/lib/certificates/capacity')).readCertificateCapacity
    reversal = await import('@/lib/licensing/licencePaymentReversal')
    block = (await import('@/lib/licensing/licenceRegistrationBlock')).licenceRegistrationBlock
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    reviewRoute = await import('@/app/api/admin/licenses/payment-reversals/route') as never
  }, T)

  it('FULL external refund: new seats blocked, the order\'s unused units held; seats sold, capacity and consumed units untouched', async () => {
    const e = await event()
    expect(await gate(e.slug, PASS)).toMatchObject({ allowed: true })
    const r = await post(refundEvent(`rfnd_lic1f${P}`, e.paymentId, e.rzpOrderId, 28_910))
    expect(r.status).toBe(200)
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    expect(await gate(e.slug, PASS)).toMatchObject({ allowed: false, reason: 'LICENCE_INACTIVE' })
    await expect(register(e.slug, e.uid, 1)).rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
    // units: the order's 100 WhatsApp (30 consumed ⇒ 70 left) and 50 certificates are all held
    const l = await led(e.d)
    expect(ledger.spendableUnits(l as never, 'whatsapp')).toBe(0)
    expect(await ledger.reserveServiceUnits({ draftId: e.d, service: 'whatsapp', unitKey: `wa_${P}_1`, source: 'test' })).toMatchObject({ mode: 'exhausted' })
    expect(await certCap(e.d)).toMatchObject({ available: 0 })
    await untouched(e, 40)
    expect(await orderRev(e.orderId)).toMatchObject({ state: 'reversed', refundedPaise: 28_910, reviewOpen: true })
  }, T)

  it('PARTIAL external refund: nothing held or blocked; Super Admin review opened; review decides', async () => {
    const e = await event()
    expect((await post(refundEvent(`rfnd_lic1p${P}`, e.paymentId, e.rzpOrderId, 5_000))).status).toBe(200)
    expect(block(await licence(e.slug))).toBeNull()
    expect(await gate(e.slug, PASS)).toMatchObject({ allowed: true })
    expect(ledger.spendableUnits(await led(e.d) as never, 'whatsapp')).toBe(70)
    expect(await orderRev(e.orderId)).toMatchObject({ state: 'partial', refundedPaise: 5_000, reviewOpen: true })
    // listed for review
    h.admin = SUPER
    const list = await (await reviewRoute.GET(new NextRequest('http://x/api/admin/licenses/payment-reversals', { headers: { authorization: 'Bearer t' } }))).json() as { items: Array<{ orderId: string }> }
    expect(list.items.map(i => i.orderId)).toContain(e.orderId)
    // keep_reversal escalates the partial to a full hold
    const k = await review({ orderId: e.orderId, decision: 'keep_reversal', reason: 'partial refund confirmed with the organizer', requestId: reqId() })
    expect(k.status).toBe(200)
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    expect(ledger.spendableUnits(await led(e.d) as never, 'whatsapp')).toBe(0)
    await untouched(e, 40)
  }, T)

  it('dispute OPENED blocks; WON releases; a second dispute LOST blocks for good; a late "created" never re-opens a decided dispute', async () => {
    const e = await event()
    const dsp = `disp_lic1a${P}`, dsp2 = `disp_lic1b${P}`
    expect((await post(disputeEvent('created', dsp, e.paymentId, e.rzpOrderId, 28_910))).status).toBe(200)
    expect(block(await licence(e.slug))).toBe('payment_disputed')
    expect(ledger.spendableUnits(await led(e.d) as never, 'certificates')).toBe(0)
    expect((await post(disputeEvent('won', dsp, e.paymentId, e.rzpOrderId, 28_910))).status).toBe(200)
    expect(block(await licence(e.slug))).toBeNull()
    expect(ledger.spendableUnits(await led(e.d) as never, 'certificates')).toBe(50)
    // a delayed / redelivered "created" of the WON dispute (a new event id): ignored
    expect((await post(disputeEvent('created', dsp, e.paymentId, e.rzpOrderId, 28_910))).status).toBe(200)
    expect(block(await licence(e.slug))).toBeNull()
    // a DIFFERENT dispute, then lost: blocked, and a later "won" of it cannot clear it
    await post(disputeEvent('created', dsp2, e.paymentId, e.rzpOrderId, 28_910))
    await post(disputeEvent('lost', dsp2, e.paymentId, e.rzpOrderId, 28_910))
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    await post(disputeEvent('won', dsp2, e.paymentId, e.rzpOrderId, 28_910))
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    expect(await orderRev(e.orderId)).toMatchObject({ dispute: 'lost', disputes: { [dsp]: 'won', [dsp2]: 'lost' } })
    await untouched(e, 40)
  }, T)

  it('a WON dispute never clears REFUNDED money (an unrelated refund hold stays)', async () => {
    const e = await event()
    await post(refundEvent(`rfnd_lic1w${P}`, e.paymentId, e.rzpOrderId, 28_910))
    await post(disputeEvent('created', `disp_lic1w${P}`, e.paymentId, e.rzpOrderId, 28_910))
    await post(disputeEvent('won', `disp_lic1w${P}`, e.paymentId, e.rzpOrderId, 28_910))
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    expect(await orderRev(e.orderId)).toMatchObject({ state: 'reversed', dispute: 'won', refundedPaise: 28_910 })
  }, T)

  it('a closed dispute with no stated outcome keeps the hold (never released on an ambiguous event)', async () => {
    const e = await event()
    await post(disputeEvent('created', `disp_lic1c${P}`, e.paymentId, e.rzpOrderId, 28_910))
    expect((await post(disputeEvent('closed', `disp_lic1c${P}`, e.paymentId, e.rzpOrderId, 28_910))).status).toBe(200)
    expect(block(await licence(e.slug))).toBe('payment_disputed')
  }, T)

  it('duplicate and concurrent deliveries apply once; a refund.created (a request, not money) changes nothing', async () => {
    const e = await event()
    expect((await post(refundEvent(`rfnd_lic1q${P}`, e.paymentId, e.rzpOrderId, 28_910, 'created'))).status).toBe(200)
    expect(await orderRev(e.orderId)).toBeUndefined()
    expect(block(await licence(e.slug))).toBeNull()
    const body = refundEvent(`rfnd_lic1d${P}`, e.paymentId, e.rzpOrderId, 28_910)
    const res = await Promise.all([1, 2, 3, 4].map(() => post(body)))
    for (const r of res) expect([200, 500]).toContain(r.status)   // a lost transaction race is released and redelivered
    await post(body)
    const rev = await orderRev(e.orderId) as { refundIds: string[]; seen: string[]; history: unknown[] }
    expect(rev.refundIds).toEqual([`rfnd_lic1d${P}`])
    expect(rev.seen.filter(s => s.startsWith('refund:'))).toEqual([`refund:rfnd_lic1d${P}:processed`])
    expect(rev.history.length).toBe(1)
  }, T)

  it('an interrupted reversal write is not acknowledged; the redelivery records it (recovery)', async () => {
    const e = await event()
    const orig = db.runTransaction.bind(db)
    let failed = false
    const spy = vi.spyOn(db, 'runTransaction').mockImplementation((async (fn: (tx: FirebaseFirestore.Transaction) => unknown, opts?: never) =>
      orig(async tx => {
        const get = tx.get.bind(tx) as (q: unknown) => unknown
        ;(tx as unknown as { get: unknown }).get = (q: { path?: string }) => {
          if (!failed && typeof q?.path === 'string' && q.path.startsWith('gatewayRefundPayments/') && new Error().stack?.includes('licencePaymentReversal')) { failed = true; return Promise.reject(new Error('simulated outage')) }
          return get(q)
        }
        return fn(tx)
      }, opts)) as never)
    const body = refundEvent(`rfnd_lic1i${P}`, e.paymentId, e.rzpOrderId, 28_910)
    try {
      expect((await post(body)).status).toBeGreaterThanOrEqual(500)
      expect(await orderRev(e.orderId)).toBeUndefined()
    } finally { spy.mockRestore() }
    expect(failed).toBe(true)
    expect((await post(body)).status).toBe(200)
    expect(block(await licence(e.slug))).toBe('payment_reversed')
  }, T)

  it('a services-only add-on reversal holds ONLY its own units, never seats; service refunds are refused meanwhile', async () => {
    const e = await event({ addon: true })
    await post(refundEvent(`rfnd_lic1s${P}`, e.addon!.paymentId, e.addon!.rzpOrderId, 10_620))
    expect(block(await licence(e.slug))).toBeNull()                       // the activation is untouched: seats still sell
    expect(await gate(e.slug, PASS)).toMatchObject({ allowed: true })
    // WhatsApp: 300 bought − 30 used = 270 available, minus the add-on's 200 held ⇒ 70
    expect(ledger.spendableUnits(await led(e.d) as never, 'whatsapp')).toBe(70)
    expect(ledger.spendableUnits(await led(e.d) as never, 'certificates')).toBe(50)
    // a service refund of the event's units: refused BECAUSE of the reversal (the money already left once). The fixture
    // is made otherwise eligible (the organizer's draft exists; usage reconciles with no recorded consumption).
    await db.doc(`users/${e.uid}/eventDrafts/${e.d}`).set({ eventDetails: { info: { name: 'LIC1 Event' }, seo: { urlSlug: e.slug }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02' } }, lifecycleStatus: 'published' })
    await db.doc(`eventServiceAllowances/${e.d}`).update({ 'whatsapp.consumed': 0 })
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc(`events/${e.slug}`).update({ lifecycleStatus: 'completed', completedAt: Timestamp.now() })   // unit refunds open once the event ends
    const svc = await import('@/lib/wallet/serviceRequests')
    await expect(svc.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'refund', draftId: e.d, service: 'whatsapp', note: 'refund unused please' }))
      .rejects.toMatchObject({ status: 409, code: 'PAYMENT_REVERSAL_REVIEW' })
  }, T)

  it('Super Admin review: authorised, reason required, audited, idempotent per requestId; restore covers only what it saw', async () => {
    const e = await event()
    await post(refundEvent(`rfnd_lic1r${P}`, e.paymentId, e.rzpOrderId, 10_000))   // partial
    // not a Super Admin / no reason / no confirm
    expect((await review({ orderId: e.orderId, decision: 'restore_entitlement', reason: 'x'.repeat(10), requestId: reqId() }, `plain-${P}`)).status).toBe(403)
    expect((await review({ orderId: e.orderId, decision: 'restore_entitlement', reason: '', requestId: reqId() })).status).toBe(400)
    h.admin = SUPER
    expect((await reviewRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ orderId: e.orderId, decision: 'restore_entitlement', reason: 'paid again by bank transfer', requestId: reqId() }), headers: { authorization: 'Bearer t' } }))).status).toBe(400)
    // restore (approval of the entitlement)
    const id = reqId()
    const ok = await review({ orderId: e.orderId, decision: 'restore_entitlement', reason: 'organizer paid the refunded amount again', requestId: id })
    expect(ok.status).toBe(200)
    expect(await ok.json()).toMatchObject({ ok: true, duplicate: false, state: 'cleared', reviewOpen: false })
    // the same request again: duplicate, nothing changes; the same id for a different decision: refused
    expect(await (await review({ orderId: e.orderId, decision: 'restore_entitlement', reason: 'organizer paid the refunded amount again', requestId: id })).json()).toMatchObject({ duplicate: true })
    expect((await review({ orderId: e.orderId, decision: 'keep_reversal', reason: 'changed my mind here', requestId: id })).status).toBe(409)
    const audit = await db.doc(`adminAuditLogs/lic_reversal_${id}`).get()
    expect(audit.data()).toMatchObject({ action: 'license.payment_reversal_reviewed', adminUid: SUPER, reason: 'organizer paid the refunded amount again' })
    // NEWER evidence the restore did not see re-activates (the rest refunded ⇒ full)
    await post(refundEvent(`rfnd_lic1r2${P}`, e.paymentId, e.rzpOrderId, 18_910))
    expect(block(await licence(e.slug))).toBe('payment_reversed')
    expect(await orderRev(e.orderId)).toMatchObject({ state: 'reversed', reviewOpen: true })
    // rejection path (keep_reversal) on the new evidence: confirmed, review closed, still blocked
    expect((await review({ orderId: e.orderId, decision: 'keep_reversal', reason: 'full refund confirmed with Razorpay', requestId: reqId() })).status).toBe(200)
    expect(await orderRev(e.orderId)).toMatchObject({ state: 'reversed', reviewOpen: false })
    expect(block(await licence(e.slug))).toBe('payment_reversed')
  }, T)

  it('cross-organizer isolation: evidence for one organizer\'s payment never touches another\'s event; an order-id mismatch is refused', async () => {
    const a = await event(), b = await event()
    await post(refundEvent(`rfnd_lic1x${P}`, a.paymentId, a.rzpOrderId, 28_910))
    expect(block(await licence(a.slug))).toBe('payment_reversed')
    expect(block(await licence(b.slug))).toBeNull()
    expect(ledger.spendableUnits(await led(b.d) as never, 'whatsapp')).toBe(70)
    // a payload whose payment entity names ANOTHER order than the paid order recorded: no attribution
    expect(await reversal.recordLicencePaymentReversal({ paymentId: b.paymentId, razorpayOrderId: a.rzpOrderId, source: 'refund', refundId: `rfnd_lic1y${P}` })).toEqual({ kind: 'order_mismatch' })
    expect(await orderRev(b.orderId)).toBeUndefined()
    // a licence whose owner differs from the order's organizer is never mirrored
    await db.doc(`eventLicenses/${b.slug}`).update({ organizerUid: `someone-else-${P}` })
    await post(refundEvent(`rfnd_lic1z${P}`, b.paymentId, b.rzpOrderId, 28_910))
    expect((await licence(b.slug)).paymentReversals).toBeUndefined()
  }, T)

  it('a reversal recorded BEFORE publish travels onto the licence the publish creates', async () => {
    const { publishedPaymentReversals } = await import('@/lib/licensing/paymentReversalRules')
    const e = await event()
    await post(refundEvent(`rfnd_lic1u${P}`, e.paymentId, e.rzpOrderId, 28_910))
    const order = (await db.doc(`licenseOrders/${e.orderId}`).get()).data()!
    const copied = publishedPaymentReversals([order], 'new-slug')
    expect(block({ ...copied })).toBe('payment_reversed')
    expect(copied.paymentReversals![e.orderId]).toMatchObject({ licenceEventId: 'new-slug', seatBearing: true })
  }, T)

  it('no Razorpay call was made by any path in this suite', () => { expect(h.gatewayCalls).toBe(0) })
})
