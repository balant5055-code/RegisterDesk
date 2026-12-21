// F-04 follow-up — the orphaned-payment backstop, on REAL Firestore through the REAL Razorpay webhook route.
//
// A Razorpay order created outside the transaction that persists its licence order can be left referenced by no
// document (activation / add-on: the F-04 lifecycle transaction refused; capacity / badge: the id attach failed). If
// such an order is ever paid, the captured payment must be recorded durably for Super Admin review BEFORE the webhook
// acknowledges it — never granted, never refunded automatically. Proved here:
//
//   • all four orphan categories (activation and add-on through the real F-04 race, capacity through a real failed
//     attach, badge from its exact Razorpay order shape): payment-keyed review 'order_missing', ownership verified
//     against authoritative documents, no licence order / capacity / ledger / service change;
//   • duplicate and CONCURRENT deliveries ⇒ one record, one suspicious-payment flag;
//   • order lookup failure, malformed order, an order that is not the payment's ⇒ 500, nothing recorded, notes unread;
//   • amount / currency mismatch ⇒ held with that reason, captured and order figures recorded separately;
//   • missing, malformed, conflicting and foreign-owner metadata ⇒ held with NULL ownership + truncated claims;
//   • a recording failure ⇒ 500, the redelivery records exactly once;
//   • an EXISTING review record keeps its reason and evidence; the orphan detection is added once;
//   • unrelated unknown orders (registration / donation shapes) ⇒ unchanged 200, nothing written;
//   • Super Admin: listed under Review, counted by operations health; approval opens a refund decision and grants
//     nothing; the refund retry is Super Admin only, needs a reason, finds an existing gateway refund instead of
//     refunding twice, and cannot run twice.
//
// Razorpay is an in-memory stub (no request leaves the process); its refund stub throws, so any automatic refund
// fails the suite. Isolated pid-suffixed ids.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_orph_secret'
const P = process.pid
const UID = `orph-org-${P}`
const OTHER = `orph-other-${P}`
const SUPER = `orph-super-${P}`

type RzOrder = { id: string; amount: number; currency: string; receipt?: string; notes?: Record<string, unknown> }
const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string; receipt?: string; notes?: Record<string, unknown> }>,
  payments: new Map<string, Record<string, unknown>>(),
  catalog:  null as unknown,
  refundCalls: 0,
  /** Razorpay orders.fetch behaviour, consumed per call ('ok' when empty). 'reject:<key>' throws fetchErrors[key]. */
  fetchPlan: [] as string[],
  fetchErrors: {} as Record<string, unknown>,
  fetchCalls: 0,
  gatewayRefunds: new Map<string, Array<{ id: string; amount: number; status: string }>>(),
  failRecord: 0, failAttach: 0,
  afterPreCheck: null as null | { n: number; fn: () => Promise<void> },
  preChecks: 0,
  /** Runs once while a Razorpay order is being created (after it exists at Razorpay, before our record is written). */
  duringOrderCreate: null as null | (() => Promise<void>),
}))

vi.mock('@/lib/events/eventTypeAvailabilityServer', async orig => ({
  ...(await orig<typeof import('@/lib/events/eventTypeAvailabilityServer')>()),
  getEventTypeAvailability: async () => ({ availability: Object.fromEntries((await import('@/lib/events/eventTypeAvailability')).EVENT_TYPE_IDS.map(t => [t, true])), unavailable: false }),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_orph', RAZORPAY_KEY_SECRET: 'rd_orph_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string; receipt?: string; notes?: Record<string, unknown> }) => {
        const order = { id: `order_orph_${++h.seq}`, amount: o.amount, currency: o.currency, receipt: o.receipt, notes: o.notes }
        h.orders.push(order)
        if (h.duringOrderCreate) { const f = h.duringOrderCreate; h.duringOrderCreate = null; await f() }
        return order
      },
      fetch: async (id: string) => {
        h.fetchCalls++
        const mode = h.fetchPlan.shift() ?? 'ok'
        if (mode === 'throw') throw new Error('simulated Razorpay outage')
        if (mode === 'malformed') return { entity: 'order' }
        if (mode.startsWith('reject:')) throw h.fetchErrors[mode.slice('reject:'.length)]
        if (mode === 'hang') await new Promise(r => setTimeout(r, 9_000))                   // longer than the 8 s lookup bound
        const o = h.orders.find(x => x.id === id)
        // Razorpay's API answer for an order that does not exist (the SDK rejects with this shape)
        if (!o) throw { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } }
        return { entity: 'order', status: 'paid', amount_paid: o.amount, ...o, ...(mode === 'wrong_id' ? { id: `${id}_other` } : {}) }
      },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('orphan suite: no refund may be issued') },
      fetchMultipleRefund: async (pid: string) => ({ entity: 'collection', count: (h.gatewayRefunds.get(pid) ?? []).length, items: h.gatewayRefunds.get(pid) ?? [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `orph-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `orph-org-${process.pid}`, workspaceUid: `orph-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `orph-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `orph-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_orph_test_only' }))
vi.mock('@/lib/licensing/serviceAllowanceConfig', async () => {
  const { serviceSaleState, SERVICE_KINDS } = await import('@/lib/licensing/serviceAllowances')
  return {
    getServiceAllowancesConfig: async () => h.catalog,
    getServiceCatalog: async () => ({ config: h.catalog, state: Object.fromEntries(SERVICE_KINDS.map(k => [k, serviceSaleState((h.catalog as never)[k])])) }),
  }
})
vi.mock('@/lib/licensing/mediaAllowance', () => ({ mediaBasePhotoCap: async () => 0, MEDIA_UNLIMITED_MESSAGE: 'no cap' }))
vi.mock('@/lib/licensing/draftSubmission', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftSubmission')>()
  return { ...real, readDraftCommerceStage: async (...a: Parameters<typeof real.readDraftCommerceStage>) => {
    const r = await real.readDraftCommerceStage(...a)
    if (!a[2] && h.afterPreCheck && ++h.preChecks === h.afterPreCheck.n) { const f = h.afterPreCheck.fn; h.afterPreCheck = null; await f() }
    return r
  } }
})
vi.mock('@/lib/licensing/manualRefundHold', async orig => {
  const real = await orig<typeof import('@/lib/licensing/manualRefundHold')>()
  return { ...real, recordLicensePaymentReview: async (...a: Parameters<typeof real.recordLicensePaymentReview>) => {
    if (h.failRecord > 0) { h.failRecord--; throw new Error('14 UNAVAILABLE: simulated review write failure') }
    return real.recordLicensePaymentReview(...a)
  } }
})
vi.mock('@/lib/licensing/capacityChange', async orig => {
  const real = await orig<typeof import('@/lib/licensing/capacityChange')>()
  return { ...real, attachCapacityRazorpayOrder: async (...a: Parameters<typeof real.attachCapacityRazorpayOrder>) => {
    if (h.failAttach > 0) { h.failAttach--; return false }
    return real.attachCapacityRazorpayOrder(...a)
  } }
})

const WA = { enabled: true, unitPricePaise: 45, gstRatePercent: 18, minQuantity: 100, maxQuantity: 50_000, presets: [], onExhausted: 'block' as const }
const UNCONFIGURED = { enabled: false, unitPricePaise: null, gstRatePercent: null, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: null }
const sign = (orderId: string, paymentId: string) => crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex')
const req = (body: unknown, auth = 'Bearer test') => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(body) })
const REASON = 'Reviewed the orphaned payment (orphan suite).'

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
      info: { name: `ORPH ${id}`, tagline: 'Orphan', description: 'An event used to verify the orphaned-payment backstop end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'ORPH Events', email: 'orph@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('Orphaned licence-family Razorpay payment · durable webhook backstop', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let readDraftCoverage: typeof import('@/lib/licensing/draftCoverage').readDraftCoverage
  const drafts = new Set<string>(), slugs = new Set<string>(), payments = new Set<string>()
  const id = (s: string) => `orph-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]
  const pay = (tag: string) => { const p = `pay_orph_${tag}_${P}`; payments.add(p); return p }

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string) {
    const paymentId = `pay_orph_c${++h.seq}_${P}`; payments.add(paymentId)
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))
  }
  async function webhook(e: { id: string; order_id: string; amount: number; currency?: string }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_orph_test_only').update(body).digest('hex')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
  }
  const tr = async (d: string, action: string) => {
    const r = await transition(UID, d, action as never, undefined, undefined, UID)
    expect(r.success, `${action}: ${(r as { error?: string }).error ?? ''}`).toBe(true)
  }
  const seed = async (d: string, extra: Record<string, unknown> = {}) => { drafts.add(d); await adminDb.doc(`users/${UID}/eventDrafts/${d}`).set(draftDoc(d, extra)) }
  async function doPublish(d: string) {
    const p = await json(await publish(req({ draftId: d })))
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const slug = String(p.body.slug); slugs.add(slug); return slug
  }
  async function paidDraft(tag: string, cap = 500) {
    const d = id(tag); await seed(d, { registrationCapacity: cap })
    expect((await purchase(req({ eventId: d, capacity: cap }))).status).toBe(200)
    expect((await confirmPay(lastRzp(), d)).status).toBe(200)
    return d
  }
  async function liveEvent(tag: string) { const d = await paidDraft(tag); const slug = await doPublish(d); await tr(d, 'approve'); return { d, slug } }
  /** A Razorpay order known only to the gateway stub (the shape the platform's own code writes). */
  function gatewayOrder(o: Omit<RzOrder, 'currency'> & { currency?: string }): RzOrder { const order = { currency: 'INR', ...o }; h.orders.push(order); return order }

  const reviewOf = (pid: string) => doc(`failedRefunds/license_review_${pid}`)
  const suspicious = async (pid: string) => (await adminDb.collection('suspiciousPayments').where('paymentId', '==', pid).get()).size
  const rzRefs = async (rzId: string) => (await adminDb.collection('licenseOrders').where('razorpayOrderId', '==', rzId).get()).size
  /** Everything an orphan could wrongly grant. */
  async function grants(d: string, slug?: string) {
    const strip = (x: Record<string, unknown> | undefined) => { if (!x) return null; const { updatedAt: _u, ...rest } = x; void _u; return rest }
    const orders = (await adminDb.collection('licenseOrders').where('eventId', 'in', slug ? [d, slug] : [d]).get()).docs
      .map(o => `${o.id}:${String(o.get('status'))}:${String(o.get('razorpayPaymentId') ?? '')}`).sort()
    return {
      event: slug ? strip(await doc(`events/${slug}`))?.totalCapacity ?? null : null,
      licence: slug ? (await doc(`eventLicenses/${slug}`))?.capacity ?? null : null,
      ledger: strip(await doc(`eventServiceAllowances/${d}`)),
      orders, paidCapacity: (await readDraftCoverage(d, UID)).paidCapacity,
    }
  }
  /** The orphan review, asserted in full. */
  async function expectOrphanReview(pid: string, rz: RzOrder, o: { purpose: string; ownership: string; organizerUid: string | null; eventId: string | null; eventSlug?: string | null; reason?: string; captured?: { amountPaise: number; currency: string } }) {
    const r = (await reviewOf(pid))!
    expect(r).toBeDefined()
    const captured = o.captured ?? { amountPaise: rz.amount, currency: 'INR' }
    expect(r).toMatchObject({
      kind: 'license_payment_review', status: 'review', reason: o.reason ?? 'order_missing', source: 'license',
      orderId: rz.id, licenseOrderId: null, paymentId: pid, purpose: o.purpose,
      amountPaise: captured.amountPaise, currency: captured.currency, expectedAmountPaise: rz.amount, expectedCurrency: rz.currency, expectedRazorpayOrderId: rz.id,
      organizerUid: o.organizerUid, eventId: o.eventId, detectedBy: ['webhook'],
    })
    if (o.eventSlug) expect(r.eventSlug).toBe(o.eventSlug)
    else expect(r.eventSlug).toBeUndefined()
    expect(r.orphanEvidence).toMatchObject({
      kind: 'orphaned_razorpay_order', classification: o.purpose, ownership: o.ownership,
      razorpayOrder: { id: rz.id, amountPaise: rz.amount, currency: rz.currency },
      capturedPayment: captured,
    })
    expect(await suspicious(pid)).toBe(1)
    expect(await rzRefs(rz.id)).toBe(0)
    expect(h.refundCalls).toBe(0)
    return r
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
      for (const o of (await adminDb.collection('licenseOrders').where('eventId', '==', s).get()).docs) await o.ref.delete()
    }
    for (const p of payments) {
      await adminDb.doc(`failedRefunds/license_review_${p}`).delete().catch(() => null)
      for (const x of (await adminDb.collection('suspiciousPayments').where('paymentId', '==', p).get()).docs) await x.ref.delete()
    }
    for (const x of (await adminDb.collection('failedRefunds').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await x.ref.delete()
    drafts.clear(); slugs.clear(); payments.clear()
    h.orders.length = 0; h.payments.clear(); h.refundCalls = 0; h.fetchPlan = []; h.fetchErrors = {}; h.fetchCalls = 0; h.gatewayRefunds.clear()
    h.failRecord = 0; h.failAttach = 0; h.afterPreCheck = null; h.preChecks = 0; h.duringOrderCreate = null
    h.catalog = { whatsapp: WA, certificates: UNCONFIGURED, media: UNCONFIGURED }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    ;({ POST: pubPurchase } = await import('@/app/api/licensing/published/purchase/route'))
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    ;({ readDraftCoverage } = await import('@/lib/licensing/draftCoverage'))
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  // ═══ the four orphan categories ═══════════════════════════════════════════════════════════════════════════════
  it('activation orphan (real F-04 race): held order_missing, ownership verified, nothing granted', async () => {
    const d = id('act'); await seed(d, { registrationCapacity: 100 })
    h.afterPreCheck = { n: 1, fn: async () => { await doPublish(d) } }
    const before = h.orders.length
    expect((await purchase(req({ eventId: d, capacity: 500 }))).status).toBe(409)
    const rz = h.orders[before]
    expect(rz.receipt).toBe(`lic_${d}`.slice(0, 40))
    const slug = [...slugs][0]
    const g0 = await grants(d, slug)
    const pid = pay('act')
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'activation', ownership: 'verified', organizerUid: UID, eventId: d, eventSlug: slug })
    expect(await grants(d, slug)).toEqual(g0)
  }, T)

  it('add-on orphan (real F-04 race): held order_missing, ownership verified, ledger untouched', async () => {
    const d = await paidDraft('add')
    // CERT-P1 — the checkout claim re-checks the draft before Razorpay is called, so the race that can still leave an
    // orphan is an event submitted WHILE the Razorpay order is being created.
    h.duringOrderCreate = async () => { await doPublish(d) }
    const before = h.orders.length
    expect((await purchase(req({ eventId: d, capacity: 800, services: { whatsapp: 500 } }))).status).toBe(409)
    const rz = h.orders[before]
    expect(rz.notes).toMatchObject({ kind: 'license', purpose: 'addon', eventId: d, organizerUid: UID })
    const slug = [...slugs][0]
    const g0 = await grants(d, slug)
    const pid = pay('add')
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'addon', ownership: 'verified', organizerUid: UID, eventId: d, eventSlug: slug })
    expect(await grants(d, slug)).toEqual(g0)
  }, T)

  it('CERT-P1 · an event submitted before the checkout claim is refused with no Razorpay order at all', async () => {
    const d = await paidDraft('adc')
    h.afterPreCheck = { n: 2, fn: async () => { await doPublish(d) } }
    const before = h.orders.length
    expect((await purchase(req({ eventId: d, capacity: 800, services: { whatsapp: 500 } }))).status).toBe(409)
    expect(h.afterPreCheck).toBeNull()   // the race really ran
    expect(h.orders.length).toBe(before)
  }, T)

  it('capacity orphan (real failed attach): held order_missing with the live slug; capacity untouched', async () => {
    const ev = await liveEvent('cap')
    h.failAttach = 1
    const before = h.orders.length
    expect((await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))).status).toBe(502)
    const rz = h.orders[before]
    expect(rz.notes).toMatchObject({ kind: 'license_capacity', eventId: ev.slug, organizerUid: UID })
    const g0 = await grants(ev.d, ev.slug)
    const pid = pay('cap')
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
    expect(await grants(ev.d, ev.slug)).toEqual(g0)
    expect((await doc(`events/${ev.slug}`))!.totalCapacity).toBe(500)
  }, T)

  it('badge orphan (exact badge order shape, attach never ran): held order_missing; badge ledger untouched', async () => {
    const ev = await liveEvent('bdg')
    const bdgId = `bdg_${crypto.createHash('sha256').update(`${ev.d}|${UID}|req1`).digest('hex').slice(0, 32)}`
    const rz = gatewayOrder({ id: `order_orph_bdg_${P}`, amount: 11_800, receipt: bdgId.slice(0, 40), notes: { kind: 'license', purpose: 'print_badges', orderId: bdgId, eventId: ev.d, organizerUid: UID } })
    const g0 = await grants(ev.d, ev.slug)
    const pid = pay('bdg')
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'badge', ownership: 'verified', organizerUid: UID, eventId: ev.d, eventSlug: ev.slug })
    expect(await grants(ev.d, ev.slug)).toEqual(g0)
  }, T)

  // ═══ idempotency ═══════════════════════════════════════════════════════════════════════════════════════════════
  it('duplicate (×3 sequential) and CONCURRENT (×4) deliveries ⇒ one review, one suspicious flag', async () => {
    const ev = await liveEvent('dup')
    const rz = gatewayOrder({ id: `order_orph_dup_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_9`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_9` } })
    const pid = pay('dup')
    for (let i = 0; i < 3; i++) expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
    const rz2 = gatewayOrder({ id: `order_orph_dup2_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_10`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_10` } })
    const pid2 = pay('dupc')
    const statuses = await Promise.all(Array.from({ length: 4 }, () => webhook({ id: pid2, order_id: rz2.id, amount: rz2.amount })))
    expect(statuses.every(s => s === 200)).toBe(true)
    await expectOrphanReview(pid2, rz2, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
  }, T)

  // ═══ the order must be fetched and be the payment's ═════════════════════════════════════════════════════════════
  it('order lookup fails ⇒ 500, nothing recorded; the redelivery records once', async () => {
    const ev = await liveEvent('fetch')
    const rz = gatewayOrder({ id: `order_orph_fetch_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_3`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_3` } })
    const pid = pay('fetch')
    h.fetchPlan = ['throw']
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(500)
    expect(await reviewOf(pid)).toBeUndefined()
    expect(await suspicious(pid)).toBe(0)
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
  }, T)
  it('malformed order response, and an order that is NOT the payment\'s ⇒ 500 each, nothing recorded', async () => {
    const ev = await liveEvent('ident')
    const rz = gatewayOrder({ id: `order_orph_ident_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_4`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_4` } })
    const pid = pay('ident')
    h.fetchPlan = ['malformed']
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(500)
    h.fetchPlan = ['wrong_id']
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(500)
    expect(await reviewOf(pid)).toBeUndefined()
    expect(await suspicious(pid)).toBe(0)
  }, T)

  // ═══ amount / currency mismatch ═════════════════════════════════════════════════════════════════════════════════
  it('amount mismatch ⇒ held amount_mismatch, captured and order figures recorded separately', async () => {
    const ev = await liveEvent('amt')
    const rz = gatewayOrder({ id: `order_orph_amt_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_5`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_5` } })
    const pid = pay('amt')
    expect(await webhook({ id: pid, order_id: rz.id, amount: 100 })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug, reason: 'amount_mismatch', captured: { amountPaise: 100, currency: 'INR' } })
  }, T)
  it('currency mismatch ⇒ held currency_mismatch, captured and order currency recorded separately', async () => {
    const ev = await liveEvent('cur')
    const rz = gatewayOrder({ id: `order_orph_cur_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_6`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_6` } })
    const pid = pay('cur')
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount, currency: 'USD' })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug, reason: 'currency_mismatch', captured: { amountPaise: rz.amount, currency: 'USD' } })
  }, T)

  // ═══ metadata: ownership proven or nothing ════════════════════════════════════════════════════════════════════
  it('missing / malformed / conflicting / foreign-owner metadata ⇒ held with NULL ownership and truncated claims', async () => {
    const ev = await liveEvent('meta')
    const nd = id('meta-nd'); await seed(nd)                                            // a never-submitted draft of UID
    const cases: Array<{ tag: string; order: Omit<RzOrder, 'currency'>; purpose: string; ownership: string }> = [
      { tag: 'absent',  order: { id: `order_orph_m1_${P}`, amount: 5_000, receipt: `lic_${ev.d}`.slice(0, 40), notes: {} }, purpose: 'activation', ownership: 'absent' },
      { tag: 'malformed', order: { id: `order_orph_m2_${P}`, amount: 5_000, receipt: `lic_${ev.d}`.slice(0, 40), notes: { kind: 'license', eventId: ev.d, organizerUid: 'bad uid!/x' } }, purpose: 'activation', ownership: 'malformed' },
      { tag: 'conflict', order: { id: `order_orph_m3_${P}`, amount: 5_000, receipt: `cap_${ev.slug}_1`.slice(0, 40), notes: { kind: 'license', purpose: 'addon', eventId: ev.d, organizerUid: UID, orderId: `add_${ev.d}_x` } }, purpose: 'addon', ownership: 'conflicting' },
      { tag: 'foreign-live', order: { id: `order_orph_m4_${P}`, amount: 5_000, receipt: `lic_${ev.d}`.slice(0, 40), notes: { kind: 'license', eventId: ev.d, organizerUid: OTHER } }, purpose: 'activation', ownership: 'conflicting' },
      { tag: 'foreign-draft', order: { id: `order_orph_m5_${P}`, amount: 5_000, receipt: `lic_${nd}`.slice(0, 40), notes: { kind: 'license', eventId: nd, organizerUid: OTHER } }, purpose: 'activation', ownership: 'unverified' },
      { tag: 'long', order: { id: `order_orph_m6_${P}`, amount: 5_000, receipt: 'add_x', notes: { kind: 'license', purpose: 'addon', eventId: 'e'.repeat(400), organizerUid: UID, orderId: 'add_' + 'z'.repeat(400) } }, purpose: 'addon', ownership: 'malformed' },
    ]
    for (const c of cases) {
      const rz = gatewayOrder(c.order)
      const pid = pay(`m-${c.tag}`)
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount }), c.tag).toBe(200)
      const r = await expectOrphanReview(pid, rz, { purpose: c.purpose, ownership: c.ownership, organizerUid: null, eventId: null })
      const claimed = (r.orphanEvidence as { claimed: Record<string, string | null> }).claimed
      for (const v of Object.values(claimed)) if (v !== null) expect(v.length, c.tag).toBeLessThanOrEqual(128)
    }
    const nothingGranted = await grants(ev.d, ev.slug)
    expect(nothingGranted.orders.every(o => !o.startsWith('add_') && !o.startsWith('cap_'))).toBe(true)
  }, T)

  // ═══ unrelated unknown orders keep today's behaviour ═══════════════════════════════════════════════════════════
  it('unrelated unknown orders (registration receipt, donation notes, no notes) ⇒ 200, nothing written', async () => {
    for (const [tag, o] of [
      ['reg', { id: `order_orph_u1_${P}`, amount: 1_500, receipt: `rd_${Date.now()}` }],
      ['don', { id: `order_orph_u2_${P}`, amount: 1_500, receipt: 'don_abc', notes: { donationId: 'don_abc', campaignSlug: 'x' } }],
      ['none', { id: `order_orph_u3_${P}`, amount: 1_500 }],
    ] as const) {
      const rz = gatewayOrder(o)
      const pid = pay(`u-${tag}`)
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount }), tag).toBe(200)
      expect(await reviewOf(pid), tag).toBeUndefined()
      expect(await suspicious(pid), tag).toBe(0)
    }
  }, T)

  it('an order Razorpay definitely does not have (400 BAD_REQUEST_ERROR) ⇒ unchanged 200, nothing written; a network failure ⇒ 500', async () => {
    const pid = pay('gone')
    expect(await webhook({ id: pid, order_id: `order_orph_gone_${P}`, amount: 1_000 })).toBe(200)
    expect(await reviewOf(pid)).toBeUndefined()
    expect(await suspicious(pid)).toBe(0)
    h.fetchPlan = ['throw']
    expect(await webhook({ id: pid, order_id: `order_orph_gone_${P}`, amount: 1_000 })).toBe(500)
  }, T)

  // ═══ B1 · only Razorpay's exact not-found answer is "not found" ═══════════════════════════════════════════════
  it('lookup error classification: exact not-found ⇒ not_found; every other rejection, timeout or network failure ⇒ unknown ⇒ webhook 500, nothing recorded', async () => {
    const { isRazorpayOrderNotFound, fetchRazorpayOrder } = await import('@/lib/licensing/orphanLicencePayment')
    const NF = { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist', source: 'business', step: 'payment_initiation', reason: 'input_validation_failed', metadata: {}, field: 'id' } }
    const unknownShapes: Record<string, unknown> = {
      '400 BAD_REQUEST_ERROR, unrelated description': { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The amount must be atleast INR 1.00', field: 'amount' } },
      '400 BAD_REQUEST_ERROR, not-found text inside a longer message': { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'Request failed — The id provided does not exist in this mode' } },
      '400 BAD_REQUEST_ERROR, not-found text but another field': { statusCode: 400, error: { ...NF.error, field: 'payment_id' } },
      '400 not-found text, another code': { statusCode: 400, error: { ...NF.error, code: 'GATEWAY_ERROR' } },
      '404 BAD_REQUEST_ERROR': { statusCode: 404, error: { code: 'BAD_REQUEST_ERROR', description: 'The requested URL was not found on the server.' } },
      '404 with the exact not-found body': { statusCode: 404, error: NF.error },
      '401 authentication failure': { statusCode: 401, error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } },
      '429 rate limit': { statusCode: 429, error: { code: 'BAD_REQUEST_ERROR', description: 'Too many requests' } },
      '500 server error': { statusCode: 500, error: { code: 'SERVER_ERROR', description: 'We are facing some trouble completing your request at the moment. Please try again shortly.' } },
      '502 gateway error': { statusCode: 502, error: { code: 'GATEWAY_ERROR', description: 'Bad gateway' } },
      '503 unavailable': { statusCode: 503, error: { code: 'SERVER_ERROR', description: 'Service unavailable' } },
      'network failure (SDK normalizeError TypeError: no response)': new TypeError("Cannot read properties of undefined (reading 'status')"),
      'network failure (ECONNRESET)': Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
      'malformed: 400 with no error body': { statusCode: 400 },
      'malformed: description missing': { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR' } },
      'malformed: description not a string': { statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 42 } },
      'malformed: statusCode as a string': { statusCode: '400', error: NF.error },
      'malformed: error body is a string': { statusCode: 400, error: 'BAD_REQUEST_ERROR' },
      'malformed: null': null,
      'malformed: a bare string': 'boom',
    }
    // 1 · the pure classifier
    expect(isRazorpayOrderNotFound(NF)).toBe(true)
    expect(isRazorpayOrderNotFound({ statusCode: 400, error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } })).toBe(true)   // field absent
    for (const [label, e] of Object.entries(unknownShapes)) expect(isRazorpayOrderNotFound(e), label).toBe(false)
    // 2 · the real lookup (stubbed SDK rejection), the timeout bound included
    h.fetchErrors = { ...unknownShapes, NF }
    h.fetchPlan = ['reject:NF']
    expect((await fetchRazorpayOrder('order_orph_cls_probe')).state).toBe('not_found')
    for (const label of Object.keys(unknownShapes)) {
      h.fetchPlan = [`reject:${label}`]
      expect((await fetchRazorpayOrder('order_orph_cls_probe')).state, label).toBe('unknown')
    }
    h.fetchPlan = ['hang']
    expect(await fetchRazorpayOrder('order_orph_cls_probe', 50)).toEqual({ state: 'unknown', why: 'lookup_timeout' })
    // 3 · the webhook, for a RECOGNISED licence-family captured payment: never acknowledged unrecorded
    const ev = await liveEvent('cls')
    const rz = gatewayOrder({ id: `order_orph_cls_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_12`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_12` } })
    const pid = pay('cls')
    for (const label of Object.keys(unknownShapes)) {
      h.fetchPlan = [`reject:${label}`]
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount }), label).toBe(500)
      expect(await reviewOf(pid), label).toBeUndefined()
    }
    h.fetchPlan = ['hang']                                                                   // the real 8 s bound
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount }), 'timeout').toBe(500)
    expect(await reviewOf(pid)).toBeUndefined()
    expect(await suspicious(pid)).toBe(0)
    // Razorpay recovers: the redelivery records it exactly once
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
  }, T)

  // ═══ durable recording failure ═════════════════════════════════════════════════════════════════════════════════
  it('the review write fails ⇒ 500 (not acknowledged); the redelivery records exactly once', async () => {
    const ev = await liveEvent('rec')
    const rz = gatewayOrder({ id: `order_orph_rec_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_7`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_7` } })
    const pid = pay('rec')
    h.failRecord = 1
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(500)
    expect(await reviewOf(pid)).toBeUndefined()
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    await expectOrphanReview(pid, rz, { purpose: 'capacity', ownership: 'verified', organizerUid: UID, eventId: ev.slug, eventSlug: ev.slug })
  }, T)

  // ═══ an existing review record is never overwritten ═══════════════════════════════════════════════════════════
  it('an EXISTING review for the payment keeps its reason and evidence; the orphan detection is added once, no new flag', async () => {
    const ev = await liveEvent('exist')
    const rz = gatewayOrder({ id: `order_orph_ex_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_8`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_8` } })
    const pid = pay('exist')
    const { recordLicensePaymentReview } = await import('@/lib/licensing/manualRefundHold')
    await recordLicensePaymentReview({
      orderDocId: 'cap_original_order', razorpayOrderId: rz.id, paymentId: pid, amountPaise: 23_000, currency: 'INR',
      expectedAmountPaise: 23_600, expectedCurrency: 'INR', purpose: 'capacity_increase', eventId: 'original-event', organizerUid: UID,
      reason: 'amount_mismatch', detectedBy: 'confirm',
    })
    const original = (await reviewOf(pid))!
    expect(await suspicious(pid)).toBe(1)
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    const after1 = (await reviewOf(pid))!
    for (const k of ['reason', 'licenseOrderId', 'amountPaise', 'currency', 'expectedAmountPaise', 'purpose', 'eventId', 'organizerUid', 'status', 'kind', 'orderId', 'paymentId', 'note', 'createdAt']) {
      expect(after1[k], k).toEqual(original[k])
    }
    expect(after1.detectedBy).toEqual(['confirm', 'webhook'])
    expect(after1.orphanEvidence).toMatchObject({ kind: 'orphaned_razorpay_order', classification: 'capacity', ownership: 'verified' })
    expect(await suspicious(pid)).toBe(1)                                                   // no second flag
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    const after2 = (await reviewOf(pid))!
    expect(after2.orphanEvidence).toEqual(after1.orphanEvidence)                           // added once, never rewritten
    expect(await suspicious(pid)).toBe(1)
  }, T)

  // ═══ Super Admin visibility and refund-review safety ══════════════════════════════════════════════════════════
  it('Super Admin: listed under Review, counted by health; approval grants nothing; retry is explicit, Super Admin only, refund-aware, single', async () => {
    const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')
    const before = (await getOperationsHealth()).financial.licencePaymentReviewsAwaitingReview ?? 0
    const ev = await liveEvent('sa')
    const rz = gatewayOrder({ id: `order_orph_sa_${P}`, amount: 23_600, receipt: `cap_${ev.slug}_11`.slice(0, 40), notes: { kind: 'license_capacity', eventId: ev.slug, organizerUid: UID, orderId: `cap_${ev.slug}_11` } })
    const pid = pay('sa')
    const g0 = await grants(ev.d, ev.slug)
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    const holdId = `license_review_${pid}`
    expect((await getOperationsHealth()).financial.licencePaymentReviewsAwaitingReview).toBe(before + 1)
    // the Failed Refunds list (Review tab)
    const { GET } = await import('@/app/api/admin/failed-refunds/route')
    let row: Record<string, unknown> | undefined
    for (let page = 1; page < 50 && !row; page++) {
      const res = await GET(new NextRequest(`http://localhost/api/admin/failed-refunds?status=review&pageSize=50&page=${page}`, { headers: { authorization: 'Bearer super' } }))
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>
      const rows = (Object.values(body).find(v => Array.isArray(v) && (v as unknown[]).some(r => (r as { id?: unknown })?.id !== undefined)) as Array<Record<string, unknown>> | undefined) ?? []
      row = rows.find(r => r.id === holdId)
      if (!rows.length) break
    }
    expect(row).toMatchObject({ id: holdId, status: 'review', kind: 'failed_refund', reason: 'order_missing', paymentId: pid, amountPaise: rz.amount, orderId: rz.id, eventSlug: ev.slug, organizerUid: UID })
    // resolving without evidence is refused
    const { POST: review } = await import('@/app/api/admin/failed-refunds/[id]/review/route')
    const ctx = { params: Promise.resolve({ id: holdId }) }
    const post = (body: unknown, auth = 'Bearer super') => new NextRequest(`http://localhost/api/admin/failed-refunds/${holdId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: auth }, body: JSON.stringify(body) })
    expect((await review(post({ action: 'resolve', reason: REASON }), ctx)).status).toBe(409)
    // approval: an explicit Super Admin decision that opens a refund — and grants nothing
    expect((await review(post({ action: 'approve_refund', reason: REASON }, 'Bearer test'), ctx)).status).toBeGreaterThanOrEqual(401)
    expect((await review(post({ action: 'approve_refund', reason: REASON }), ctx)).status).toBe(200)
    expect((await reviewOf(pid))!).toMatchObject({ status: 'open', reviewApproval: { by: SUPER } })
    expect(await grants(ev.d, ev.slug)).toEqual(g0)
    expect(await rzRefs(rz.id)).toBe(0)
    // the refund retry: Super Admin only, a reason required, and an existing gateway refund is found — never a second
    const { POST: retry } = await import('@/app/api/admin/failed-refunds/[id]/retry/route')
    expect((await retry(post({ reason: REASON }, 'Bearer test'), ctx)).status).toBeGreaterThanOrEqual(401)
    expect((await retry(post({}), ctx)).status).toBe(400)
    expect((await reviewOf(pid))!.status).toBe('open')
    h.gatewayRefunds.set(pid, [{ id: `rfnd_orph_${P}`, amount: rz.amount, status: 'processed' }])
    const r1 = await retry(post({ reason: REASON }), ctx)
    expect(r1.status, JSON.stringify(await r1.clone().json())).toBe(200)
    expect(h.refundCalls).toBe(0)                                                          // reconciled, not refunded again
    expect((await reviewOf(pid))!.status).not.toBe('open')
    expect((await retry(post({ reason: REASON }), ctx)).status).toBe(409)                  // never twice
    expect(h.refundCalls).toBe(0)
    expect(await grants(ev.d, ev.slug)).toEqual(g0)
    expect((await doc(`events/${ev.slug}`))!.totalCapacity).toBe(500)
  }, T)
})
