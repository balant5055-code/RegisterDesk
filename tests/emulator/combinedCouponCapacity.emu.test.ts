// RD-COUPON-COMBINED · F4 / F5 / F6 — a COMBINED licence coupon on CAPACITY-CHANGE orders (cap_…), proved on REAL
// Firestore through the REAL routes: the published purchase (capacity + services) and the dashboard capacity order,
// settled by /licensing/capacity/confirm and the signed webhook.
//   • priced INSIDE the order transaction by the one engine; the v2 record re-derives; Razorpay gets the payable
//   • exactly-once redemption (orderType 'cap'); the capacity moves and the service lines are granted once
//   • a coupon ARCHIVED before payment: nothing applied, the order terminal (coupon_exhausted), the payment HELD
//   • a ₹0 free capacity order (allowFreeOrder) is applied with no payment, once
//   • F6 unchanged: a change that costs nothing is applied directly (no order, the coupon unused)
//   • a stale page total is refused before any order exists
// Harness: OP-A3 · LIC-6 suite. No refund call is ever made.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_cc4_secret'
const P = process.pid
const UID = `cc4-org-${P}`

const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  catalog:  null as unknown,
  refundCalls: 0,
  /** HARDENING — when true, orders.fetchPayments shows the captured payments (the recovery sweep's lookup). */
  sweepSees: false,
  cfg: { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false, allowFreeOrder: false },
}))

vi.mock('@/lib/events/eventTypeAvailabilityServer', async orig => ({
  ...(await orig<typeof import('@/lib/events/eventTypeAvailabilityServer')>()),
  getEventTypeAvailability: async () => ({ availability: Object.fromEntries((await import('@/lib/events/eventTypeAvailability')).EVENT_TYPE_IDS.map(t => [t, true])), unavailable: false }),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_cc4', RAZORPAY_KEY_SECRET: 'rd_cc4_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_cc4_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (oid: string) => ({ items: h.sweepSees ? [...h.payments.values()].filter(p => p.order_id === oid) : [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('CC4 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/licensing/coupons/store', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons/store')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/licensing/coupons', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `cc4-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `cc4-org-${process.pid}`, workspaceUid: `cc4-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_cc4_test_only' }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: { listEvent: async () => ({ objects: [], nextCursor: null }), delete: async () => undefined },
}))
vi.mock('@/lib/licensing/serviceAllowanceConfig', async () => {
  const { serviceSaleState, SERVICE_KINDS } = await import('@/lib/licensing/serviceAllowances')
  return {
    getServiceAllowancesConfig: async () => h.catalog,
    getServiceCatalog: async () => ({ config: h.catalog, state: Object.fromEntries(SERVICE_KINDS.map(k => [k, serviceSaleState((h.catalog as never)[k])])) }),
  }
})
vi.mock('@/lib/licensing/mediaAllowance', () => ({ mediaBasePhotoCap: async () => 0, MEDIA_UNLIMITED_MESSAGE: 'no cap' }))

const WA = { enabled: true, unitPricePaise: 45, gstRatePercent: 18, minQuantity: 100, maxQuantity: 50_000, presets: [], onExhausted: 'block' as const }
const CERT = { enabled: true, unitPricePaise: 190, gstRatePercent: 18, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: 'block' as const }
const UNCONFIGURED = { enabled: false, unitPricePaise: null, gstRatePercent: null, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: null }
const sign = (orderId: string, paymentId: string) => crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex')
const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })

function draftDoc(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, uid: UID, status: 'draft', lifecycleStatus: 'draft', currentStep: 6, completedValues: Array(9).fill(null),
    eventType: 'conference', eventSubtype: 'tech', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
    visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
    pricing: { eventType: 'paid', feeModel: 'organizer_pays', whatsappEnabled: true, passes: [{
      id: 'pass_0', name: 'Standard', code: 'STD', description: 'General admission.', type: 'paid', price: 1500,
      earlyBirdEnabled: false, earlyBirdPrice: null, earlyBirdEndDate: '', unlimited: true, quantity: null,
      minPurchase: 1, maxPurchase: 5, hideWhenSoldOut: false, salesStartDate: '2026-01-01', salesEndDate: '2099-12-30',
      showRemainingSeats: true, visibility: 'public', featured: false, benefits: ['Entry'], customBenefits: [],
      raceDetails: null, eventType: 'conference', eventSubtype: 'tech',
      advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] }, status: 'active' }] },
    registrationForm: { template: 'standard', fields: [{ id: 'f0', label: 'Company', type: 'text', required: false, placeholder: '', helpText: '', options: [], linkedPassIds: [] }] },
    eventDetails: {
      info: { name: `CC4 ${id}`, tagline: 'Coupons', description: 'An event used to verify combined coupons on add-on purchases end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'CC4 Events', email: 'cc4@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('RD-COUPON-COMBINED · F4 / F5 / F6 · combined coupons on capacity-change orders', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let capOrder: (r: NextRequest) => Promise<Response>
  let capConfirm: (r: NextRequest) => Promise<Response>
  const drafts = new Set<string>(), slugs = new Set<string>(), codes = new Set<string>()
  let n = 0
  const id = (s: string) => `cc4-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function seedCoupon(over: Record<string, unknown> = {}) {
    const code = `CC4C${++n}X${P}`; codes.add(code)
    await adminDb.doc(`licenseCoupons/${code}`).set({
      code, scope: 'combined', description: 'four-service', type: 'percentage', value: 20, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
      activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0,
      restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false, archived: false, priority: 0, stackable: false,
      visibility: 'private', campaign: 'cc4', internalNotes: '', version: 1, createdBy: 'cc4-admin', createdAt: new Date(), updatedAt: new Date(), ...over,
    })
    return code
  }
  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_cc4_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_cc4_test_only').update(body).digest('hex')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
  }
  const tr = async (d: string, action: string) => {
    const r = await transition(UID, d, action as never, undefined, undefined, UID)
    expect(r.success, `${action}: ${(r as { error?: string }).error ?? ''}`).toBe(true)
  }
  const seed = async (d: string, extra: Record<string, unknown> = {}) => { drafts.add(d); await adminDb.doc(`users/${UID}/eventDrafts/${d}`).set(draftDoc(d, extra)) }
  async function paidDraft(tag: string, cap = 500) {
    const d = id(tag); await seed(d, { registrationCapacity: cap })
    expect((await purchase(req({ eventId: d, capacity: cap }))).status).toBe(200)
    expect((await confirmPay(lastRzp(), d)).status).toBe(200)
    return d
  }
  async function liveEvent(tag: string) {
    const d = await paidDraft(tag)
    const p = await json(await publish(req({ draftId: d })))
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    slugs.add(String(p.body.slug))
    await tr(d, 'approve')
    return d
  }
  const uses = async (code: string) => (await doc(`licenseCoupons/${code}`))?.currentUses as number | undefined
  const redemptions = async (orderId: string) => (await adminDb.collection('licenseCouponRedemptions').where('orderId', '==', orderId).get()).docs.map(x => x.data())
  const ledger = async (d: string) => {
    const l = await doc(`eventServiceAllowances/${d}`)
    return { wa: ((l?.whatsapp ?? {}) as { purchased?: number }).purchased ?? 0, certs: ((l?.certificates ?? {}) as { purchased?: number }).purchased ?? 0, pending: l?.pendingAddonOrderId ?? null }
  }

  async function wipe() {
    for (const d of drafts) {
      await adminDb.doc(`users/${UID}/eventDrafts/${d}`).delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      for (const o of (await adminDb.collection('licenseOrders').where('eventId', '==', d).get()).docs) await o.ref.delete()
      await adminDb.doc(`publishBaselines/${d}`).delete().catch(() => null)
    }
    for (const s of slugs) {
      for (const c of ['events', 'eventLicenses', 'registrationCounters', 'publishBaselines', 'eventDeletionGates']) await adminDb.recursiveDelete(adminDb.doc(`${c}/${s}`)).catch(() => null)
    }
    for (const c of codes) await adminDb.recursiveDelete(adminDb.doc(`licenseCoupons/${c}`)).catch(() => null)
    for (const x of (await adminDb.collection('licenseCouponRedemptions').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('failedRefunds').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    drafts.clear(); slugs.clear(); codes.clear()
    h.orders.length = 0; h.payments.clear(); h.refundCalls = 0; h.sweepSees = false
    h.catalog = { whatsapp: WA, certificates: CERT, media: UNCONFIGURED }
    h.cfg = { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false, allowFreeOrder: false }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    ;({ POST: pubPurchase } = await import('@/app/api/licensing/published/purchase/route'))
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    ;({ POST: capOrder } = await import('@/app/api/licensing/capacity/order/route'))
    ;({ POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route'))
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  async function capPay(o: { id: string; amount: number }, d: string, orderId: string, paymentId = `pay_cc4_c_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: o.id, amount: o.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await capConfirm(req({ eventId: d, orderId, razorpay_order_id: o.id, razorpay_payment_id: paymentId, razorpay_signature: sign(o.id, paymentId) })))), paymentId }
  }
  const eventCap = async (d: string) => {
    const s = (await adminDb.collection('events').where('draftId', '==', d).get()).docs[0]
    return s?.get('totalCapacity') as number | undefined
  }

  it('F4 · published capacity INCREASE + services is discounted inside the order transaction; settled once (confirm + webhook)', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('f4')
    // 500 → 1,000: 500 × ₹1.50 = ₹750 + 100 certificates ₹190 → S = 94,000 → D = 18,800 → net 60,000 + 15,200 → GST 10,800 + 2,736
    const r = await json(await pubPurchase(req({ eventId: d, capacity: 1000, services: { certificates: 100 }, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.confirmVia).toBe('capacity')
    expect(r.body.pricePaise).toBe(88736)
    const orderId = String(r.body.orderId)
    expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ pricingVersion: 2, amountPaise: 88736, razorpayAmountPaise: 88736, couponCode: code })
    const rz = lastRzp()
    expect(rz.amount).toBe(88736)
    const pay = await capPay(rz, d, orderId)
    expect(pay.status, JSON.stringify(pay.body)).toBe(200)
    expect(await webhook({ id: pay.paymentId, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'paid', pricingVersion: 2 })
    expect(await eventCap(d)).toBe(1000)
    expect(await uses(code)).toBe(1)
    expect(await redemptions(orderId)).toEqual([expect.objectContaining({ orderType: 'cap', scope: 'combined', payablePaise: 88736, discountTaxablePaise: 18800 })])
    expect((await ledger(d)).certs).toBe(100)
  }, T)

  it('F5 · the DASHBOARD capacity order takes the coupon too (capacity only, fixed ₹100 pre-GST)', async () => {
    const code = await seedCoupon({ type: 'fixed', value: 10000 })
    const d = await liveEvent('f5')
    const r = await json(await capOrder(req({ eventId: d, capacity: 700, couponCode: code })))
    // 200 × ₹1.50 = ₹300 → ₹200 net → GST ₹36 → ₹236
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ paymentRequired: true, razorpayAmountPaise: 23600, couponCode: code })
    const pay = await capPay(lastRzp(), d, String(r.body.orderId))
    expect(pay.status, JSON.stringify(pay.body)).toBe(200)
    expect(await eventCap(d)).toBe(700)
    expect(await uses(code)).toBe(1)
  }, T)

  it('coupon ARCHIVED before payment: nothing applied, the order terminal, the payment HELD (D13)', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('arch')
    const r = await json(await capOrder(req({ eventId: d, capacity: 700, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    await adminDb.doc(`licenseCoupons/${code}`).update({ archived: true })
    const pay = await capPay(lastRzp(), d, orderId)
    expect([pay.status, pay.body.code]).toEqual([409, 'COUPON_NOT_REDEEMABLE'])
    expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'failed', failReason: 'coupon_exhausted', failDetail: 'coupon_not_active' })
    expect(await doc(`failedRefunds/license_hold_${orderId}`)).toMatchObject({ status: 'open', paymentId: pay.paymentId, amountPaise: lastRzp().amount })
    expect(await eventCap(d)).toBe(500)
    expect(await uses(code)).toBe(0)
    expect(await webhook({ id: pay.paymentId, order_id: lastRzp().id, amount: lastRzp().amount })).toBe(200)
    expect(h.refundCalls).toBe(0)
  }, T)

  it('₹0 free capacity order: applied with no payment, once (allowFreeOrder ON)', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    h.cfg.allowFreeOrder = true
    const d = await liveEvent('free')
    const before = h.orders.length
    const r = await json(await capOrder(req({ eventId: d, capacity: 800, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ paymentRequired: false, freeCoupon: true, checkout: null })
    expect(h.orders.length).toBe(before)
    const orderId = String(r.body.orderId)
    const c1 = await json(await capConfirm(req({ eventId: d, orderId })))
    expect(c1.status, JSON.stringify(c1.body)).toBe(200)
    expect((await json(await capConfirm(req({ eventId: d, orderId })))).status).toBe(200)
    expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'paid', amountPaise: 0, settlementMode: 'free_coupon' })
    expect(await eventCap(d)).toBe(800)
    expect(await uses(code)).toBe(1)
  }, T)

  it('F6 unchanged · an unchanged capacity is applied directly with no order; the coupon is not used', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('f6')
    const before = h.orders.length
    const r = await json(await capOrder(req({ eventId: d, capacity: 500, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body).toMatchObject({ paymentRequired: false, checkout: null })
    expect(r.body.freeCoupon).toBeUndefined()
    expect(h.orders.length).toBe(before)
    expect(await eventCap(d)).toBe(500)
    expect(await uses(code)).toBe(0)
  }, T)

  it('a stale page total is refused before any order exists', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('stale')
    const before = h.orders.length
    const r = await json(await capOrder(req({ eventId: d, capacity: 700, couponCode: code, expectedTotalPaise: 35400 })))   // the LIST total
    expect([r.status, r.body.code, r.body.currentTotalPaise]).toEqual([409, 'QUOTE_CHANGED', 28320])
    expect(h.orders.length).toBe(before)
  }, T)

  // ── Final hardening (post Stage 9) ──────────────────────────────────────────────────────────────────────────

  it('HARDENING · capacity: browser confirm ‖ capture webhook ‖ recovery sweep of ONE payment, then replays — exactly one redemption, usage +1 once', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('race')
    const r = await json(await pubPurchase(req({ eventId: d, capacity: 1000, services: { certificates: 100 }, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const orderId = String(r.body.orderId)
    const rz = lastRzp()
    const pid = `pay_cc4_race_${++h.seq}`
    h.payments.set(pid, { id: pid, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    h.sweepSees = true
    const { sweepServiceOrders } = await import('@/lib/licensing/serviceOrderSweep')
    const statePath = `system/cc4_sweep_${P}`
    const sweep = () => sweepServiceOrders({ mode: 'enforce', nowMs: Date.now() + 31 * 60_000, budgetMs: 120_000, activation: false, scope: { organizerUid: UID, statePath } })
    const confirmIt = () => capConfirm(req({ eventId: d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) })).then(json)
    const [c, w] = await Promise.all([confirmIt(), webhook({ id: pid, order_id: rz.id, amount: rz.amount }), sweep()])
    expect([c.status, w], JSON.stringify(c.body)).toEqual([200, 200])
    const [c2, w2] = await Promise.all([confirmIt(), webhook({ id: pid, order_id: rz.id, amount: rz.amount }), sweep()])
    expect([c2.status, w2]).toEqual([200, 200])
    expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'paid', pricingVersion: 2, amountPaise: 88736 })
    expect(await eventCap(d)).toBe(1000)
    expect(await uses(code)).toBe(1)
    const red = await redemptions(orderId)
    expect(red).toHaveLength(1)
    expect(red[0]).toMatchObject({ redemptionId: `${orderId}__${rz.id}`, orderType: 'cap', razorpayPaymentId: pid })
    expect((await ledger(d)).certs).toBe(100)                                // units granted once
    expect(await doc(`failedRefunds/license_hold_${orderId}`)).toBeUndefined()
    expect(h.refundCalls).toBe(0)
    await adminDb.doc(statePath).delete().catch(() => null)
  }, T)

  it('HARDENING · D14 at confirmation (no cron run): a ₹0 capacity order 31 min old is refused — no capacity, redemption or usage; 29 min settles', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    h.cfg.allowFreeOrder = true
    const d = await liveEvent('d14c')
    const freeOrder = async (capacity: number, ageMs: number) => {
      const r = await json(await capOrder(req({ eventId: d, capacity, couponCode: code })))
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body).toMatchObject({ paymentRequired: false, freeCoupon: true })
      const orderId = String(r.body.orderId)
      const ref = adminDb.doc(`licenseOrders/${orderId}`)
      const created = ((await ref.get()).get('createdAt') as import('firebase-admin/firestore').Timestamp).toMillis()
      await ref.update({ createdAt: new Date(created - ageMs) })
      return orderId
    }
    const old = await freeOrder(800, 31 * 60_000)
    const c = await json(await capConfirm(req({ eventId: d, orderId: old })))
    expect(c.status, JSON.stringify(c.body)).toBe(409)
    expect((await doc(`licenseOrders/${old}`))?.status).not.toBe('paid')
    expect(await doc(`failedRefunds/license_hold_${old}`)).toBeUndefined()
    expect(await eventCap(d)).toBe(500)
    expect(await uses(code)).toBe(0)
    expect(await redemptions(old)).toHaveLength(0)
    expect((await json(await capConfirm(req({ eventId: d, orderId: old })))).status).toBe(409)
    const young = await freeOrder(800, 29 * 60_000)
    expect((await json(await capConfirm(req({ eventId: d, orderId: young })))).status).toBe(200)
    expect(await doc(`licenseOrders/${young}`)).toMatchObject({ status: 'paid', settlementMode: 'free_coupon' })
    expect(await eventCap(d)).toBe(800)
    expect(await uses(code)).toBe(1)
    expect(await redemptions(young)).toHaveLength(1)
    expect(h.refundCalls).toBe(0)
  }, T)
})
