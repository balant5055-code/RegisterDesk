// OP-A3 · LIC-8 — abandoned licence-family checkouts (lic_ / cap_ / add_) expire after 30 minutes and a payment that
// still lands on one is HELD, never granted — on REAL Firestore through the REAL routes (draft purchase, published
// purchase, checkout/confirm, capacity/confirm, the signed webhook) and the real expiry (lib/licensing/licenceOrderExpiry).
// Covered: report vs enforce, repeated and concurrent runs, money on the order (captured / authorised / unknown ⇒ kept),
// capture-vs-expiry ordering and races, the returning organizer (reuse inside the window, fresh order past it), late
// webhook / duplicate / confirm after expiry, coupon never redeemed, capacity never moved, units never granted (also
// after a cancellation), paid / ₹0 / fresh orders never expired, bounded paging. No refund call is made. Harness: F-04.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_lic8_secret'
const P = process.pid
const UID = `lic8-org-${P}`
const SUPER = `lic8-super-${P}`
const STATE = `system/serviceOrderSweep_lic8_${P}`

const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  captured: new Map<string, { amount: number; id?: string; status?: string }>(),
  coupons: { enabled: true, maxPercentageDiscount: 100, maxFixedDiscountPaise: 0, allowFreeLicense: true, allowStacking: false },
  catalog:  null as unknown,
  refundCalls: 0,
  /** run `fn` once, right after the n-th NON-transactional readDraftCommerceStage call (a lifecycle change between
   *  a route's pre-check and its order transaction) */
  afterPreCheck: null as null | { n: number; fn: () => Promise<void> },
  preChecks: 0,
}))

vi.mock('@/lib/events/eventTypeAvailabilityServer', async orig => ({
  ...(await orig<typeof import('@/lib/events/eventTypeAvailabilityServer')>()),
  getEventTypeAvailability: async () => ({ availability: Object.fromEntries((await import('@/lib/events/eventTypeAvailability')).EVENT_TYPE_IDS.map(t => [t, true])), unavailable: false }),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lic8', RAZORPAY_KEY_SECRET: 'rd_lic8_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic8_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (id: string) => { const c = h.captured.get(id); return { items: c ? [{ id: c.id ?? `pay_cap_${id}`, status: c.status ?? 'captured', amount: c.amount, currency: 'INR', order_id: id }] : [] } },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('LIC-8 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic8-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `lic8-org-${process.pid}`, workspaceUid: `lic8-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `lic8-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `lic8-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_lic8_test_only' }))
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
vi.mock('@/lib/licensing/coupons', async orig => ({ ...(await orig<typeof import('@/lib/licensing/coupons')>()), getLicenseCouponsConfig: async () => ({ ...h.coupons }) }))
vi.mock('@/lib/licensing/mediaAllowance', () => ({ mediaBasePhotoCap: async () => 0, MEDIA_UNLIMITED_MESSAGE: 'no cap' }))
vi.mock('@/lib/licensing/draftSubmission', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftSubmission')>()
  return { ...real, readDraftCommerceStage: async (...a: Parameters<typeof real.readDraftCommerceStage>) => {
    const r = await real.readDraftCommerceStage(...a)
    if (!a[2] && h.afterPreCheck && ++h.preChecks === h.afterPreCheck.n) { const f = h.afterPreCheck.fn; h.afterPreCheck = null; await f() }
    return r
  } }
})

const WA = { enabled: true, unitPricePaise: 45, gstRatePercent: 18, minQuantity: 100, maxQuantity: 50_000, presets: [], onExhausted: 'block' as const }
const UNCONFIGURED = { enabled: false, unitPricePaise: null, gstRatePercent: null, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: null }
const sign = (orderId: string, paymentId: string) => crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex')
const req = (body: unknown, auth = 'Bearer test') => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(body) })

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
      info: { name: `LIC8 ${id}`, tagline: 'Lifecycle', description: 'An event used to verify lifecycle purchase eligibility end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'LIC8 Events', email: 'lic8@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('OP-A3 · LIC-8 · abandoned licence-family checkouts expire; late money is held', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let capConfirm:  (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  const drafts = new Set<string>(), slugs = new Set<string>(), rzOrders = new Set<string>()
  const id = (s: string) => `lic8-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_lic8_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_lic8_test_only').update(body).digest('hex')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
  }
  const tr = async (d: string, action: string) => {
    const r = await transition(UID, d, action as never, undefined, action === 'reject' ? { rejectionReason: 'Not acceptable', rejectionCategory: 'content' } as never : undefined, UID)
    expect(r.success, `${action}: ${(r as { error?: string }).error ?? ''}`).toBe(true)
  }
  const seed = async (d: string, extra: Record<string, unknown> = {}) => { drafts.add(d); await adminDb.doc(`users/${UID}/eventDrafts/${d}`).set(draftDoc(d, extra)) }
  async function doPublish(d: string) {
    const p = await json(await publish(req({ draftId: d })))
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const slug = String(p.body.slug); slugs.add(slug)
    return slug
  }
  /** A draft with its activation PAID at `cap` (draft route), never submitted. */
  async function paidDraft(tag: string, cap = 500) {
    const d = id(tag); await seed(d, { registrationCapacity: cap })
    expect((await purchase(req({ eventId: d, capacity: cap }))).status).toBe(200)
    expect((await confirmPay(lastRzp(), d)).status).toBe(200)
    return d
  }
  /** A submitted event in `state`. `free` ⇒ published at 100 with no activation order at all. */
  async function eventIn(tag: string, state: 'published' | 'rejected' | 'archived' | 'restored' | 'unpublished', o: { free?: boolean } = {}) {
    const d = o.free ? id(tag) : await paidDraft(tag)
    if (o.free) await seed(d, { registrationCapacity: 100 })
    const slug = await doPublish(d)
    if (state === 'rejected') { await tr(d, 'reject'); return { d, slug } }
    await tr(d, 'approve')
    if (state === 'archived' || state === 'restored') await tr(d, 'archive')
    if (state === 'restored') await tr(d, 'restore')
    if (state === 'unpublished') await tr(d, 'unpublish')
    return { d, slug }
  }
  const holdsForOrder = async (orderId: string) => (await adminDb.collection('failedRefunds').where('licenseOrderId', '==', orderId).get()).docs
  const orderLevelHolds = async (orderId: string) => (await holdsForOrder(orderId)).filter(x => !x.id.startsWith('license_dup_'))

  async function wipe() {
    for (const d of drafts) {
      await adminDb.doc(`users/${UID}/eventDrafts/${d}`).delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
      for (const o of (await adminDb.collection('licenseOrders').where('eventId', '==', d).get()).docs) await o.ref.delete()
      await adminDb.doc(`publishBaselines/${d}`).delete().catch(() => null)
    }
    for (const s of slugs) {
      for (const c of ['events', 'eventLicenses', 'registrationCounters', 'publishBaselines', 'eventDeletionGates']) await adminDb.recursiveDelete(adminDb.doc(`${c}/${s}`)).catch(() => null)
      for (const o of (await adminDb.collection('licenseOrders').where('eventId', '==', s).get()).docs) await o.ref.delete()
    }
    for (const x of (await adminDb.collection('failedRefunds').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await x.ref.delete()
    await adminDb.doc(STATE).delete().catch(() => null)
    drafts.clear(); slugs.clear(); rzOrders.clear()
    h.orders.length = 0; h.payments.clear(); h.captured.clear(); h.refundCalls = 0
    h.catalog = { whatsapp: WA, certificates: UNCONFIGURED, media: UNCONFIGURED }
    h.afterPreCheck = null; h.preChecks = 0
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    ;({ POST: pubPurchase } = await import('@/app/api/licensing/published/purchase/route'))
    ;({ POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route'))
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)
  // ═══ OP-A3 · LIC-8 ════════════════════════════════════════════════════════════════════════════════════════
  const EXP_STATE = `system/licenceOrderExpiry_lic8_${P}`
  const MIN = 60_000
  let EXP: typeof import('@/lib/licensing/licenceOrderExpiry')
  const coupons = new Set<string>()
  beforeAll(async () => {
    EXP = await import('@/lib/licensing/licenceOrderExpiry')
  }, T)
  afterAll(async () => { for (const c of coupons) await adminDb.recursiveDelete(adminDb.doc(`licenseCoupons/${c}`)).catch(() => null); await adminDb.doc(EXP_STATE).delete().catch(() => null) }, T)

  /** Time passes for an order: its server-written createdAt moves `minutes` into the past. */
  const age = async (orderId: string, minutes: number) => adminDb.doc(`licenseOrders/${orderId}`).update({ createdAt: new Date(Date.now() - minutes * MIN) })
  const expire = (mode: 'report' | 'enforce' = 'enforce', extra: Record<string, unknown> = {}) =>
    EXP.expireAbandonedLicenceOrders({ mode, statePath: EXP_STATE, scope: { organizerUid: UID }, ...extra })
  /** An abandoned activation checkout (draft route): `lic_{d}` created on Razorpay order `rz`. */
  async function abandonedActivation(tag: string, extra: Record<string, unknown> = {}) {
    const d = id(tag); await seed(d, { registrationCapacity: 500 })
    const r = await json(await purchase(req({ eventId: d, capacity: 500, ...extra })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return { d, orderId: `lic_${d}`, rz: lastRzp() }
  }
  async function abandonedCapacity(tag: string) {
    const ev = await eventIn(tag, 'published')
    const r = await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return { ...ev, orderId: String(r.body.orderId), rz: lastRzp() }
  }
  async function abandonedAddon(tag: string) {
    const ev = await eventIn(tag, 'published')
    const r = await json(await pubPurchase(req({ eventId: ev.d, services: { whatsapp: 500 } })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return { ...ev, orderId: String(r.body.orderId), rz: lastRzp() }
  }
  const expiredShape = { status: 'failed', failReason: 'superseded', supersededBy: 'expiry' }
  const wa = async (d: string) => ((await doc(`eventServiceAllowances/${d}`))?.whatsapp as { purchased?: number } | undefined)?.purchased ?? 0

  it('LIC-8 · lic_ · report mode decides only; enforce expires ONCE (archive + cleared singleton); repeated and concurrent runs write nothing more', async () => {
    const a = await abandonedActivation('l8lic')
    await age(a.orderId, 31)
    const rep = await expire('report')
    expect(rep).toMatchObject({ mode: 'report', due: 1, wouldExpire: 1, expired: 0 })
    expect((await doc(`licenseOrders/${a.orderId}`))!.status).toBe('created')       // report writes nothing on the order
    const [r1, r2] = await Promise.all([expire(), expire()])
    expect(r1.expired + r2.expired).toBe(1)
    const lic = (await doc(`licenseOrders/${a.orderId}`))!
    expect(lic).toMatchObject({ ...expiredShape, razorpayOrderId: null, expiry: { ttlMs: 30 * MIN } })
    expect(lic.expiredAt).toBeTruthy()
    const arch = (await doc(`licenseOrders/${a.orderId}__sup_${a.rz.id}`))!
    expect(arch).toMatchObject({ ...expiredShape, razorpayOrderId: a.rz.id, supersededFrom: a.orderId, razorpayAmountPaise: a.rz.amount })
    const again = await expire()
    expect(again).toMatchObject({ due: 0, expired: 0 })
  }, T)

  it('LIC-8 · lic_ · a payment arriving AFTER expiry (late webhook, duplicate, browser confirm) is HELD — never activated; coupon never redeemed', async () => {
    const code = `LIC8C${P}`; coupons.add(code)
    await adminDb.doc(`licenseCoupons/${code}`).set({ code, description: '', type: 'percentage', value: 10, maxDiscountPaise: null, minPurchasePaise: null, maxPurchasePaise: null,
      activatesAt: null, expiresAt: null, usageLimit: 5, perOrganizerLimit: null, currentUses: 0, restrictions: { tiers: [], eventTypes: [] }, enabled: true, paused: false,
      archived: false, priority: 0, stackable: false, visibility: 'private', campaign: '', internalNotes: '', version: 1, createdBy: 't', createdAt: new Date(), updatedAt: new Date() })
    const a = await abandonedActivation('l8late', { couponCode: code })
    await age(a.orderId, 45)
    expect((await expire()).expired).toBe(1)
    const pid = `pay_lic8_late_${P}`
    expect(await webhook({ id: pid, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
    expect(await webhook({ id: pid, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
    const archId = `${a.orderId}__sup_${a.rz.id}`
    expect(await doc(`licenseOrders/${archId}`)).toMatchObject({ status: 'failed', failReason: 'superseded', manualRefundHoldId: `license_hold_${archId}` })
    expect((await doc(`failedRefunds/license_hold_${archId}`))).toMatchObject({ status: 'open', paymentId: pid, amountPaise: a.rz.amount })
    const c = await confirmPay(a.rz, a.d, undefined, pid)
    expect(c.status).toBe(409)
    expect((await doc(`licenseOrders/${a.orderId}`))!.status).toBe('failed')
    expect((await doc(`licenseCoupons/${code}`))!.currentUses).toBe(0)
    expect((await adminDb.collection('licenseHistory').where('eventId', '==', a.d).get()).size).toBe(0)
    expect(h.refundCalls).toBe(0)
  }, T)

  it('LIC-8 · money on the order ⇒ NEVER expired: captured (then settled normally) and authorised-but-uncaptured are kept; unknown gateway status expires nothing', async () => {
    const cap = await abandonedActivation('l8cap')
    const aut = await abandonedActivation('l8aut')
    const unk = await abandonedActivation('l8unk')
    for (const x of [cap, aut, unk]) await age(x.orderId, 40)
    h.captured.set(cap.rz.id, { amount: cap.rz.amount, id: `pay_lic8_cap_${P}` })
    h.captured.set(aut.rz.id, { amount: aut.rz.amount, id: `pay_lic8_aut_${P}`, status: 'authorized' })
    const real = (await import('@/lib/razorpay/client')).razorpay.orders.fetchPayments
    const spy = vi.spyOn((await import('@/lib/razorpay/client')).razorpay.orders, 'fetchPayments').mockImplementation((async (oid: string) => {
      if (oid === unk.rz.id) throw new Error('gateway down')
      return real(oid)
    }) as never)
    try {
      const r = await expire()
      expect(r).toMatchObject({ expired: 0, kept: { captured: 1, authorized: 1, unknown: 1 } })
    } finally { spy.mockRestore() }
    for (const x of [cap, aut, unk]) expect((await doc(`licenseOrders/${x.orderId}`))!.status).toBe('created')
    // the captured one is settled by the delayed webhook exactly as before
    expect(await webhook({ id: `pay_lic8_cap_${P}`, order_id: cap.rz.id, amount: cap.rz.amount })).toBe(200)
    expect((await doc(`licenseOrders/${cap.orderId}`))!.status).toBe('paid')
  }, T)

  it('LIC-8 · capture vs expiry: settled FIRST ⇒ the expiry transaction changes nothing; expiry FIRST ⇒ the payment is held; racing ⇒ never both', async () => {
    const a = await abandonedActivation('l8first')
    await age(a.orderId, 35)
    expect((await confirmPay(a.rz, a.d)).status).toBe(200)
    expect(await EXP.expireLicenceCheckout(a.orderId, a.rz.id, Date.now())).toBe(false)
    expect((await doc(`licenseOrders/${a.orderId}`))!.status).toBe('paid')
    for (let i = 0; i < 3; i++) {
      const x = await abandonedActivation(`l8race${i}`)
      await age(x.orderId, 35)
      const [c, e] = await Promise.all([confirmPay(x.rz, x.d), EXP.expireLicenceCheckout(x.orderId, x.rz.id, Date.now())])
      const o = (await doc(`licenseOrders/${x.orderId}`))!
      if (o.status === 'paid') { expect(e).toBe(false); expect(c.status).toBe(200) }
      else {
        expect(e).toBe(true); expect(c.status).toBe(409)
        expect((await doc(`failedRefunds/license_hold_${x.orderId}__sup_${x.rz.id}`))?.paymentId).toBe(c.paymentId)
      }
    }
  }, T)

  it('LIC-8 · the organizer returns: inside the window the SAME checkout is reused; past it a FRESH order is created (old one archived), never the stale Razorpay order', async () => {
    const a = await abandonedActivation('l8ret')
    const same = await json(await purchase(req({ eventId: a.d, capacity: 500 })))
    expect((same.body.checkout as { razorpayOrderId?: string }).razorpayOrderId).toBe(a.rz.id)
    await age(a.orderId, 26)                                               // < 5 min of its window left ⇒ not handed out again
    const fresh = await json(await purchase(req({ eventId: a.d, capacity: 500 })))
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    const newRz = (fresh.body.checkout as { razorpayOrderId?: string }).razorpayOrderId
    expect(newRz).not.toBe(a.rz.id)
    expect((await doc(`licenseOrders/${a.orderId}`))).toMatchObject({ status: 'created', razorpayOrderId: newRz })
    expect((await doc(`licenseOrders/${a.orderId}__sup_${a.rz.id}`))).toMatchObject({ status: 'failed', failReason: 'superseded' })
  }, T)

  it('LIC-8 · cap_ · expired; late webhook and capacity confirm are HELD; capacity never moves; a fresh change can be bought', async () => {
    const x = await abandonedCapacity('l8cap')
    const capBefore = (await doc(`events/${x.slug}`))!.totalCapacity
    await age(x.orderId, 31)
    expect((await expire()).expired).toBe(1)
    expect(await doc(`licenseOrders/${x.orderId}`)).toMatchObject({ ...expiredShape, razorpayOrderId: x.rz.id })
    const pid = `pay_lic8_capx_${P}`
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    h.payments.set(pid, { id: pid, order_id: x.rz.id, amount: x.rz.amount, currency: 'INR', status: 'captured' })
    const c = await json(await capConfirm(req({ eventId: x.d, orderId: x.orderId, razorpay_order_id: x.rz.id, razorpay_payment_id: pid, razorpay_signature: sign(x.rz.id, pid) })))
    expect([c.status, c.body.code]).toEqual([409, 'PAYMENT_HELD'])
    expect((await orderLevelHolds(x.orderId)).map(d => d.data().paymentId)).toEqual([pid])
    expect((await doc(`events/${x.slug}`))!.totalCapacity).toBe(capBefore)
    const again = await json(await pubPurchase(req({ eventId: x.d, capacity: 700 })))
    expect(again.status).toBe(200)
    expect(String(again.body.orderId)).not.toBe(x.orderId)
  }, T)

  it('LIC-8 · add_ · expired (slot released); late payment HELD, no units; after a CANCELLATION too; a fresh add-on can be bought', async () => {
    const x = await abandonedAddon('l8add')
    const before = await wa(x.d)
    await age(x.orderId, 31)
    expect((await expire()).expired).toBe(1)
    expect(await doc(`licenseOrders/${x.orderId}`)).toMatchObject(expiredShape)
    expect((await doc(`eventServiceAllowances/${x.d}`))?.pendingAddonOrderId ?? null).toBeNull()
    const pid = `pay_lic8_add_${P}`
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    expect((await orderLevelHolds(x.orderId)).map(d => d.data().paymentId)).toEqual([pid])
    expect(await wa(x.d)).toBe(before)
    const again = await json(await pubPurchase(req({ eventId: x.d, services: { whatsapp: 500 } })))
    expect(again.status).toBe(200)
    expect(String(again.body.orderId)).not.toBe(x.orderId)

    const y = await abandonedAddon('l8addc')                              // cancelled AND expired, then paid
    await transition(UID, y.d, 'cancel' as never, 'Venue unavailable', undefined, UID)
    await age(y.orderId, 31)
    expect((await expire()).expired).toBeGreaterThanOrEqual(1)
    const pid2 = `pay_lic8_addc_${P}`
    expect(await webhook({ id: pid2, order_id: y.rz.id, amount: y.rz.amount })).toBe(200)
    expect((await orderLevelHolds(y.orderId)).map(d => d.data().paymentId)).toEqual([pid2])
    expect(await wa(y.d)).toBe(before)
  }, T)

  it('LIC-8 · never expired: paid orders (however old), ₹0 orders with no Razorpay order, fresh checkouts, and orders another organizer owns are out of scope', async () => {
    const paid = await abandonedActivation('l8paid')
    expect((await confirmPay(paid.rz, paid.d)).status).toBe(200)
    await age(paid.orderId, 60 * 24 * 30)
    const fresh = await abandonedActivation('l8fresh')                     // 2 minutes old
    await age(fresh.orderId, 2)
    const zero = id('l8zero')
    await adminDb.doc(`licenseOrders/lic_${zero}`).set({ orderId: `lic_${zero}`, eventId: zero, organizerUid: UID, purpose: 'purchase', tier: 'free', status: 'created',
      amountPaise: 0, razorpayAmountPaise: 0, razorpayOrderId: null, razorpayPaymentId: null, createdAt: new Date(Date.now() - 90 * MIN), updatedAt: new Date() })
    drafts.add(zero)
    const r = await expire()
    expect(r.expired).toBe(0)
    expect((await doc(`licenseOrders/${paid.orderId}`))!.status).toBe('paid')
    expect((await doc(`licenseOrders/${fresh.orderId}`))!.status).toBe('created')
    expect((await doc(`licenseOrders/lic_${zero}`))!.status).toBe('created')
  }, T)

  it('LIC-8 · bounded: with ONE lookup per run, two due orders expire over two runs (persisted cursor), each exactly once', async () => {
    const a = await abandonedActivation('l8b1'), b = await abandonedActivation('l8b2')
    for (const x of [a, b]) await age(x.orderId, 31)
    await adminDb.doc(EXP_STATE).delete().catch(() => null)
    const r1 = await expire('enforce', { maxLookups: 1 })
    expect(r1).toMatchObject({ expired: 1, complete: false })
    const r2 = await expire('enforce', { maxLookups: 1 })
    expect(r2.expired).toBe(1)
    for (const x of [a, b]) expect((await doc(`licenseOrders/${x.orderId}`))!.status).toBe('failed')
  }, T)
  it('LIC-8 · cap_ and add_ · the returning organizer is never handed a checkout past its window (no sweep needed): replaced after the verified-unpaid check', async () => {
    const c = await abandonedCapacity('l8retcap')
    const same = await json(await pubPurchase(req({ eventId: c.d, capacity: 700 })))
    expect(String(same.body.orderId)).toBe(c.orderId)                       // inside the window: reused
    await age(c.orderId, 26)
    const fresh = await json(await pubPurchase(req({ eventId: c.d, capacity: 700 })))
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(String(fresh.body.orderId)).not.toBe(c.orderId)
    expect(await doc(`licenseOrders/${c.orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded' })

    const a = await abandonedAddon('l8retadd')
    const sameA = await json(await pubPurchase(req({ eventId: a.d, services: { whatsapp: 500 } })))
    expect(String(sameA.body.orderId)).toBe(a.orderId)
    await age(a.orderId, 26)
    const freshA = await json(await pubPurchase(req({ eventId: a.d, services: { whatsapp: 500 } })))
    expect(freshA.status, JSON.stringify(freshA.body)).toBe(200)
    expect(String(freshA.body.orderId)).not.toBe(a.orderId)
    expect(await doc(`licenseOrders/${a.orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded' })
  }, T)
})
