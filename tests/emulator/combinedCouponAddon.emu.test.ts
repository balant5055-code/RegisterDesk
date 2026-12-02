// RD-COUPON-COMBINED · F2 / F3 — a COMBINED licence coupon on ADD-ON orders (`add_…`), proved on REAL Firestore
// through the REAL routes: draft add-on (activation already paid) via /licensing/purchase, published services-only
// purchase via /licensing/published/purchase; settlement by checkout/confirm and the signed webhook.
//   • the add-on is priced by the one engine; the v2 record re-derives; Razorpay gets exactly the payable
//   • exactly-once redemption across confirm + webhook; redemption record orderType 'add'
//   • a coupon paused before the capture webhook: nothing granted, the payment HELD (coupon_exhausted), slot released
//   • ₹0 free add-on (allowFreeOrder) settles with no payment, once; D14 expiry closes an abandoned one
//   • an ACTIVATION (legacy) coupon is refused on any add-on; a stale page total is refused
// Harness: OP-A3 · LIC-6 suite. No refund call is ever made.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_cc2_secret'
const P = process.pid
const UID = `cc2-org-${P}`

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
  RAZORPAY_KEY_ID: 'rzp_test_cc2', RAZORPAY_KEY_SECRET: 'rd_cc2_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_cc2_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (oid: string) => ({ items: h.sweepSees ? [...h.payments.values()].filter(p => p.order_id === oid) : [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('CC2 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/licensing/coupons/store', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons/store')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/licensing/coupons', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons')>()), getLicenseCouponsConfig: async () => ({ ...h.cfg }) }))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `cc2-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `cc2-org-${process.pid}`, workspaceUid: `cc2-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_cc2_test_only' }))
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
      info: { name: `CC2 ${id}`, tagline: 'Coupons', description: 'An event used to verify combined coupons on add-on purchases end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'CC2 Events', email: 'cc2@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('RD-COUPON-COMBINED · F2 / F3 · combined coupons on add-on orders', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let expiry: typeof import('@/lib/licensing/licenceOrderExpiry')
  const drafts = new Set<string>(), slugs = new Set<string>(), codes = new Set<string>()
  let n = 0
  const id = (s: string) => `cc2-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function seedCoupon(over: Record<string, unknown> = {}) {
    const code = `CC2C${++n}X${P}`; codes.add(code)
    await adminDb.doc(`licenseCoupons/${code}`).set({
      code, scope: 'combined', description: 'four-service', type: 'percentage', value: 20, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
      activatesAt: null, expiresAt: null, usageLimit: null, perOrganizerLimit: null, currentUses: 0,
      restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false, archived: false, priority: 0, stackable: false,
      visibility: 'private', campaign: 'cc2', internalNotes: '', version: 1, createdBy: 'cc2-admin', createdAt: new Date(), updatedAt: new Date(), ...over,
    })
    return code
  }
  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_cc2_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_cc2_test_only').update(body).digest('hex')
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
    expiry = await import('@/lib/licensing/licenceOrderExpiry')
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  it('F2 · a DRAFT add-on (activation already paid) is discounted; the v2 record re-derives; redeemed once', async () => {
    const code = await seedCoupon()
    const d = await paidDraft('f2')
    // 500 WhatsApp (₹225) + 100 certificates (₹190) on top of the paid activation; capacity unchanged.
    const r = await json(await purchase(req({ eventId: d, capacity: 500, services: { whatsapp: 500, certificates: 100 }, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(r.body.purpose).toBe('addon')
    const addId = String(r.body.orderId)
    const o = await doc(`licenseOrders/${addId}`)
    // S = 22,500 + 19,000 = 41,500 → D = 8,300 → net 18,000 + 15,200 → GST 3,240 + 2,736 → payable 39,176
    expect(o).toMatchObject({ pricingVersion: 2, amountPaise: 39176, razorpayAmountPaise: 39176, couponCode: code, settlementMode: 'razorpay' })
    expect(lastRzp().amount).toBe(39176)
    const pay = await confirmPay(lastRzp(), d, addId)
    expect(pay.status, JSON.stringify(pay.body)).toBe(200)
    expect(await webhook({ id: pay.paymentId, order_id: lastRzp().id, amount: 39176 })).toBe(200)
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'paid', pricingVersion: 2 })
    expect(await uses(code)).toBe(1)
    expect(await redemptions(addId)).toEqual([expect.objectContaining({ orderType: 'add', scope: 'combined', payablePaise: 39176, discountTaxablePaise: 8300 })])
    expect(await ledger(d)).toMatchObject({ wa: 500, certs: 100, pending: null })
  }, T)

  it('F3 · a PUBLISHED services-only purchase is discounted and settled by the WEBHOOK once', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('f3')
    const r = await json(await pubPurchase(req({ eventId: d, services: { whatsapp: 1000 }, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const addId = String(r.body.orderId)
    // 1,000 × ₹0.45 = ₹450 → D = ₹90 → ₹360 + ₹64.80 = ₹424.80
    expect(r.body.pricePaise).toBe(42480)
    const rz = lastRzp()
    const pid = `pay_cc2_wh_${++h.seq}`
    h.payments.set(pid, { id: pid, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'paid', amountPaise: 42480 })
    expect(await uses(code)).toBe(1)
    expect(await redemptions(addId)).toHaveLength(1)
  }, T)

  it('coupon PAUSED before the capture webhook → nothing granted, the payment HELD, the slot released (D13)', async () => {
    const code = await seedCoupon()
    const d = await liveEvent('pause')
    const before = await ledger(d)
    const r = await json(await pubPurchase(req({ eventId: d, services: { whatsapp: 1000 }, couponCode: code })))
    const addId = String(r.body.orderId)
    await adminDb.doc(`licenseCoupons/${code}`).update({ paused: true })
    const rz = lastRzp()
    const pid = `pay_cc2_p_${++h.seq}`
    h.payments.set(pid, { id: pid, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'failed', failReason: 'coupon_exhausted', failDetail: 'coupon_not_active', manualRefundHoldId: `license_hold_${addId}` })
    expect(await doc(`failedRefunds/license_hold_${addId}`)).toMatchObject({ status: 'open', paymentId: pid, amountPaise: rz.amount })
    expect(await ledger(d)).toMatchObject({ wa: before.wa, pending: null })
    expect(await uses(code)).toBe(0)
    // the browser confirm afterwards answers with the hold
    const c = await confirmPay(rz, d, addId, pid)
    expect(c.status).toBe(409)
    expect(c.body.code).toBe('COUPON_NOT_REDEEMABLE')
    expect(h.refundCalls).toBe(0)
  }, T)

  it('₹0 FREE add-on: settles with no payment, once; refused while allowFreeOrder is OFF', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    const d = await liveEvent('free')
    const off = await json(await pubPurchase(req({ eventId: d, services: { certificates: 50 }, couponCode: code })))
    expect(off.status).toBe(422)
    expect(off.body.couponFailure).toBe('free_not_allowed')
    h.cfg.allowFreeOrder = true
    const before = h.orders.length
    const on = await json(await pubPurchase(req({ eventId: d, services: { certificates: 50 }, couponCode: code })))
    expect(on.status, JSON.stringify(on.body)).toBe(200)
    expect(on.body).toMatchObject({ checkout: null, pricePaise: 0, settlementMode: 'free_coupon' })
    expect(h.orders.length).toBe(before)
    const addId = String(on.body.orderId)
    expect((await json(await confirm(req({ eventId: d, orderId: addId })))).status).toBe(200)
    expect((await json(await confirm(req({ eventId: d, orderId: addId })))).status).toBe(200)
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'paid', amountPaise: 0, settlementMode: 'free_coupon' })
    expect(await uses(code)).toBe(1)
    expect((await ledger(d)).certs).toBe(50)
  }, T)

  it('D14 · an abandoned ₹0 free add-on expires after 30 minutes (any mode); it can never be confirmed afterwards', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    h.cfg.allowFreeOrder = true
    const d = await liveEvent('d14')
    const on = await json(await pubPurchase(req({ eventId: d, services: { certificates: 50 }, couponCode: code })))
    const addId = String(on.body.orderId)
    const rep = await expiry.expireAbandonedLicenceOrders({ mode: 'report', nowMs: Date.now() + 31 * 60_000, scope: { organizerUid: UID }, statePath: `system/cc2_expiry_${P}` })
    expect(rep.freeCouponExpired).toBe(1)
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'failed', failReason: 'superseded', supersededBy: 'expiry' })
    expect((await ledger(d)).pending).toBeNull()
    expect((await json(await confirm(req({ eventId: d, orderId: addId })))).status).toBe(409)
    expect(await uses(code)).toBe(0)
    await adminDb.doc(`system/cc2_expiry_${P}`).delete().catch(() => null)
  }, T)

  it('an ACTIVATION (legacy) coupon is refused on any add-on; a stale page total is refused before any order', async () => {
    const legacy = await seedCoupon()
    await adminDb.doc(`licenseCoupons/${legacy}`).update({ scope: (await import('firebase-admin/firestore')).FieldValue.delete() })
    const d = await liveEvent('scope')
    const r1 = await json(await pubPurchase(req({ eventId: d, services: { whatsapp: 1000 }, couponCode: legacy })))
    expect([r1.status, r1.body.couponFailure]).toEqual([422, 'scope_not_applicable'])
    const code = await seedCoupon()
    const before = h.orders.length
    const r2 = await json(await pubPurchase(req({ eventId: d, services: { whatsapp: 1000 }, couponCode: code, expectedTotalPaise: 53100 })))   // the LIST total
    expect([r2.status, r2.body.code, r2.body.currentTotalPaise]).toEqual([409, 'QUOTE_CHANGED', 42480])
    expect(h.orders.length).toBe(before)
  }, T)

  // ── Final hardening (post Stage 9) ──────────────────────────────────────────────────────────────────────────

  it('HARDENING · add-on: browser confirm ‖ capture webhook ‖ recovery sweep of ONE payment, then replays — exactly one redemption, usage +1 once', async () => {
    const code = await seedCoupon()
    const d = await paidDraft('race')
    const r = await json(await purchase(req({ eventId: d, capacity: 500, services: { whatsapp: 500, certificates: 100 }, couponCode: code })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const addId = String(r.body.orderId)
    const rz = lastRzp()
    const pid = `pay_cc2_race_${++h.seq}`
    h.payments.set(pid, { id: pid, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    h.sweepSees = true
    const { sweepServiceOrders } = await import('@/lib/licensing/serviceOrderSweep')
    const statePath = `system/cc2_sweep_${P}`
    const sweep = () => sweepServiceOrders({ mode: 'enforce', nowMs: Date.now() + 31 * 60_000, budgetMs: 120_000, activation: false, scope: { organizerUid: UID, statePath } })
    const confirmIt = () => confirm(req({ eventId: d, orderId: addId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) })).then(json)
    const [c, w] = await Promise.all([confirmIt(), webhook({ id: pid, order_id: rz.id, amount: rz.amount }), sweep()])
    expect([c.status, w]).toEqual([200, 200])
    // every path again, concurrently
    const [c2, w2] = await Promise.all([confirmIt(), webhook({ id: pid, order_id: rz.id, amount: rz.amount }), sweep()])
    expect([c2.status, w2]).toEqual([200, 200])
    expect(await doc(`licenseOrders/${addId}`)).toMatchObject({ status: 'paid', pricingVersion: 2, amountPaise: 39176 })
    expect(await uses(code)).toBe(1)
    const red = await redemptions(addId)
    expect(red).toHaveLength(1)
    expect(red[0]).toMatchObject({ redemptionId: `${addId}__${rz.id}`, orderType: 'add', razorpayPaymentId: pid })
    expect(await ledger(d)).toMatchObject({ wa: 500, certs: 100, pending: null })   // units granted once
    expect(await doc(`failedRefunds/license_hold_${addId}`)).toBeUndefined()
    expect(h.refundCalls).toBe(0)
    await adminDb.doc(statePath).delete().catch(() => null)
  }, T)

  it('HARDENING · D14 at confirmation (no cron run): a ₹0 add-on 31 min old is refused — nothing granted, redeemed or counted; 29 min settles', async () => {
    const code = await seedCoupon({ type: 'free', value: 0 })
    h.cfg.allowFreeOrder = true
    const d = await liveEvent('d14c')
    const freeOrder = async (ageMs: number) => {
      const on = await json(await pubPurchase(req({ eventId: d, services: { certificates: 50 }, couponCode: code })))
      expect(on.status, JSON.stringify(on.body)).toBe(200)
      const addId = String(on.body.orderId)
      const ref = adminDb.doc(`licenseOrders/${addId}`)
      const created = ((await ref.get()).get('createdAt') as import('firebase-admin/firestore').Timestamp).toMillis()
      await ref.update({ createdAt: new Date(created - ageMs) })
      return addId
    }
    const old = await freeOrder(31 * 60_000)
    const c = await json(await confirm(req({ eventId: d, orderId: old })))
    expect(c.status, JSON.stringify(c.body)).toBe(409)
    expect((await doc(`licenseOrders/${old}`))?.status).not.toBe('paid')
    expect(await doc(`failedRefunds/license_hold_${old}`)).toBeUndefined()   // nothing charged ⇒ nothing held
    expect(await ledger(d)).toMatchObject({ certs: 0, pending: null })     // no units; the add-on slot is free again
    expect(await uses(code)).toBe(0)
    expect(await redemptions(old)).toHaveLength(0)
    expect((await json(await confirm(req({ eventId: d, orderId: old })))).status).toBe(409)
    // the boundary's other side: 29 minutes old still settles, once
    const young = await freeOrder(29 * 60_000)
    expect((await json(await confirm(req({ eventId: d, orderId: young })))).status).toBe(200)
    expect(await doc(`licenseOrders/${young}`)).toMatchObject({ status: 'paid', settlementMode: 'free_coupon' })
    expect(await uses(code)).toBe(1)
    expect(await redemptions(young)).toHaveLength(1)
    expect((await ledger(d)).certs).toBe(50)
    expect(h.refundCalls).toBe(0)
  }, T)
})
