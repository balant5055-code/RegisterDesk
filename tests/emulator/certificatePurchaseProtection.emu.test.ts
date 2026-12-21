// CERT-P1 — certificate purchases after an event closes, and one payable order at a time, on REAL Firestore through the
// REAL routes (published purchase, checkout quote, checkout/confirm, pending-payment, the signed webhook) with a stubbed
// Razorpay. Nothing here calls the gateway, sends a message or issues a refund. Harness: the LIC-6 suite.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_certp1_secret'
const P = process.pid
const UID = `certp1-org-${P}`
const SUPER = `certp1-super-${P}`

const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  /** what Razorpay answers for an order's payments */
  gateway:  new Map<string, Array<{ id: string; status: string; amount: number; created_at?: number }>>(),
  gatewayDown: false,
  createDelayMs: 0,
  failCreate: false,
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
  RAZORPAY_KEY_ID: 'rzp_test_certp1', RAZORPAY_KEY_SECRET: 'rd_certp1_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => {
        if (h.failCreate) throw new Error('gateway unreachable')
        if (h.createDelayMs) await new Promise(r => setTimeout(r, h.createDelayMs))
        const order = { id: `order_certp1_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (id: string) => {
        if (h.gatewayDown) throw new Error('gateway unreachable')
        return { items: (h.gateway.get(id) ?? []).map(p => ({ currency: 'INR', order_id: id, ...p })) }
      },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('CERT-P1 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `certp1-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `certp1-org-${process.pid}`, workspaceUid: `certp1-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `certp1-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `certp1-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_certp1_test_only' }))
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
vi.mock('@/lib/licensing/draftSubmission', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftSubmission')>()
  return { ...real, readDraftCommerceStage: async (...a: Parameters<typeof real.readDraftCommerceStage>) => {
    const r = await real.readDraftCommerceStage(...a)
    if (!a[2] && h.afterPreCheck && ++h.preChecks === h.afterPreCheck.n) { const f = h.afterPreCheck.fn; h.afterPreCheck = null; await f() }
    return r
  } }
})

const WA = { enabled: true, unitPricePaise: 45, gstRatePercent: 18, minQuantity: 100, maxQuantity: 50_000, presets: [], onExhausted: 'block' as const }
const CERT = { enabled: true, unitPricePaise: 1000, gstRatePercent: 18, minQuantity: 1, maxQuantity: 10_000, presets: [], onExhausted: 'block' as const }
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
      info: { name: `CERTP1 ${id}`, tagline: 'Lifecycle', description: 'An event used to verify lifecycle purchase eligibility end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'CERTP1 Events', email: 'certp1@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('CERT-P1 · certificate purchase and credit protection', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let quoteRoute: (r: NextRequest) => Promise<Response>
  let check: (r: NextRequest) => Promise<Response>
  let SR: typeof import('@/lib/wallet/serviceRequests')
  const drafts = new Set<string>(), slugs = new Set<string>(), rzOrders = new Set<string>()
  const id = (s: string) => `certp1-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_certp1_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_certp1_test_only').update(body).digest('hex')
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
  const ordersFor = async (d: string) => (await adminDb.collection('licenseOrders').where('eventId', '==', d).get()).docs.map(x => ({ id: x.id, ...x.data() as Record<string, unknown> }))
  const holdsForOrder = async (orderId: string) => (await adminDb.collection('failedRefunds').where('licenseOrderId', '==', orderId).get()).docs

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
    // the shared admin queue other suites read: never leave this suite's requests in it
    for (const x of (await adminDb.collection('walletServiceRequests').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await x.ref.delete()
    drafts.clear(); slugs.clear(); rzOrders.clear()
    h.orders.length = 0; h.payments.clear(); h.gateway.clear(); h.refundCalls = 0; h.gatewayDown = false; h.createDelayMs = 0; h.failCreate = false
    h.catalog = { whatsapp: WA, certificates: CERT, media: UNCONFIGURED }
    h.afterPreCheck = null; h.preChecks = 0
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    ;({ POST: pubPurchase } = await import('@/app/api/licensing/published/purchase/route'))
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    ;({ POST: quoteRoute } = await import('@/app/api/licensing/checkout/quote/route'))
    ;({ POST: check } = await import('@/app/api/licensing/pending-payment/route'))
    SR = await import('@/lib/wallet/serviceRequests')
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  // ═══ CERT-P1 ═══════════════════════════════════════════════════════════════════════════════════
  const UNIT = 1180   // ₹10 + 18% GST
  type Out = { status: number; body: Record<string, unknown> }
  const buy = async (d: string, n: number, extra: Record<string, unknown> = {}): Promise<Out> =>
    json(await pubPurchase(req({ eventId: d, services: { certificates: n }, expectedTotalPaise: n * UNIT, ...extra })))
  const certs = async (d: string) => {
    const l = await doc(`eventServiceAllowances/${d}`)
    return Number((l?.certificates as { purchased?: number } | undefined)?.purchased ?? 0)
  }
  const addons = async (d: string) => (await ordersFor(d)).filter(o => o.id.startsWith('add_'))
  const open = async (d: string) => (await addons(d)).filter(o => o.status === 'created')
  /** Razorpay now reports these payments on the order. */
  const gateway = (rz: { id: string; amount: number }, status: string, o: { id?: string; amount?: number; agoMin?: number } = {}) =>
    h.gateway.set(rz.id, [{ id: o.id ?? `pay_${rz.id}`, status, amount: o.amount ?? rz.amount, created_at: Math.floor(Date.now() / 1000) - (o.agoMin ?? 0) * 60 }])
  async function live(tag: string) { return eventIn(tag, 'published', { free: true }) }
  async function closed(tag: string, action: 'close_registrations' | 'complete') { const e = await live(tag); await tr(e.d, action); return e }
  const facts = async (slug: string) => {
    const e = (await doc(`events/${slug}`))!
    return { lifecycleStatus: e.lifecycleStatus, totalCapacity: e.totalCapacity, registrationOpen: e.registrationOpen ?? null, status: e.status }
  }

  it('1 · 2 · certificates are sold and granted after registrations close and after completion; the event itself is unchanged', async () => {
    for (const [action, status] of [['close_registrations', 'registration_closed'], ['complete', 'completed']] as const) {
      const { d, slug } = await closed(`after${action}`, action)
      const before = await facts(slug)
      expect(before.lifecycleStatus).toBe(status)
      const q = await json(await quoteRoute(req({ eventId: d, services: { certificates: 10 } })))
      expect(q.body.published).toMatchObject({ eligible: false, certificatesOnly: true, blockedReason: null })
      expect(q.body.payable).toMatchObject({ kind: 'addon', totalPaise: 10 * UNIT })
      const b = await buy(d, 10)
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      expect(await certs(d)).toBe(0)                                      // an order alone adds nothing
      expect((await confirmPay(lastRzp(), d, String(b.body.orderId))).status).toBe(200)
      expect(await certs(d)).toBe(10)
      expect(await facts(slug)).toEqual(before)
    }
  }, T)

  it('1 · a checkout opened while live settles after the event completes — certificates only', async () => {
    const { d } = await live('opened')
    const b = await buy(d, 5); const rz = lastRzp()
    await tr(d, 'complete')
    expect(await webhook({ id: 'pay_certp1_late', order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await certs(d)).toBe(5)
    expect((await doc(`licenseOrders/${String(b.body.orderId)}`))!.status).toBe('paid')
  }, T)

  it('3 · cancelled and archived events sell no certificates; a payment that still lands is held, never granted', async () => {
    for (const action of ['cancel', 'archive'] as const) {
      const { d } = await live(`no${action}`)
      const b = await buy(d, 5); const rz = lastRzp()
      const r = await transition(UID, d, action as never, 'Venue unavailable', undefined, UID)
      expect(r.success).toBe(true)
      const n = h.orders.length
      const refused = async (code: string) => { const r2 = await buy(d, 5); expect([r2.status, r2.body.code]).toEqual([409, code]) }
      // archiving also returns the draft to 'draft', which is refused first; with the draft still submitted the
      // event's own status refuses it — checked for both.
      await refused(action === 'archive' ? 'NOT_SUBMITTED' : 'LIFECYCLE_INELIGIBLE')
      await adminDb.doc(`users/${UID}/eventDrafts/${d}`).update({ status: 'published' })
      await refused('LIFECYCLE_INELIGIBLE')
      const q = await json(await quoteRoute(req({ eventId: d, services: { certificates: 5 } })))
      expect(q.body.payable).toBeNull()
      expect(q.body.published).toMatchObject({ eligible: false, certificatesOnly: false })
      expect(h.orders.length).toBe(n)
      expect(await webhook({ id: `pay_certp1_${action}`, order_id: rz.id, amount: rz.amount })).toBe(200)
      expect(await certs(d)).toBe(0)
      expect(await holdsForOrder(String(b.body.orderId))).toHaveLength(1)
    }
  }, T)

  it('4 · after closure nothing else is sold: no capacity, no other service, no mixed selection — and no order exists', async () => {
    for (const action of ['close_registrations', 'complete'] as const) {
      const { d, slug } = await closed(`only${action}`, action)
      const before = await facts(slug), n = h.orders.length
      for (const body of [{ capacity: 600 }, { services: { whatsapp: 200 } }, { services: { certificates: 5, whatsapp: 200 } }, { capacity: 600, services: { certificates: 5 } }]) {
        const r = await json(await pubPurchase(req({ eventId: d, ...body })))
        expect([r.status, r.body.code], JSON.stringify(body)).toEqual([409, 'LIFECYCLE_INELIGIBLE'])
        const q = await json(await quoteRoute(req({ eventId: d, ...body })))
        expect(q.body.payable, JSON.stringify(body)).toBeNull()
      }
      expect(h.orders.length).toBe(n)
      expect(await facts(slug)).toEqual(before)
    }
  }, T)

  it('5 · 9 · ten concurrent Pay requests ⇒ ONE Razorpay order and one checkout for everybody', async () => {
    const { d } = await live('race')
    h.createDelayMs = 300
    const n = h.orders.length
    const rs = await Promise.all(Array.from({ length: 10 }, () => buy(d, 10)))
    expect(h.orders.length - n).toBe(1)
    expect(await open(d)).toHaveLength(1)
    const ok = rs.filter(r => r.status === 200)
    expect(ok.length).toBeGreaterThan(0)
    expect(new Set(ok.map(r => r.body.orderId)).size).toBe(1)
    for (const r of rs.filter(x => x.status !== 200)) expect(r.body.code).toBe('PAYMENT_PROCESSING')
    expect((await doc(`eventServiceAllowances/${d}`))!.addonCheckoutClaim).toBeNull()
  }, T)

  it('9 · concurrent requests for DIFFERENT quantities: still never two payable orders', async () => {
    const { d } = await live('race2')
    h.createDelayMs = 300
    const n = h.orders.length
    const rs = await Promise.all([buy(d, 10), buy(d, 20)])
    expect(h.orders.length - n).toBe(1)
    expect(await open(d)).toHaveLength(1)
    expect(rs.map(r => r.status).sort()).toEqual([200, 409])
  }, T)

  it('6 · the browser disconnects before paying: the same order comes back; a changed quantity closes the unpaid one first', async () => {
    const { d } = await live('drop')
    const a = await buy(d, 10), n = h.orders.length
    const again = await buy(d, 10)
    expect(again.body).toMatchObject({ orderId: a.body.orderId, reused: true })
    expect(h.orders.length).toBe(n)
    const other = await buy(d, 20)
    expect(other.status).toBe(200)
    expect((await open(d)).map(o => o.id)).toEqual([other.body.orderId])
    expect((await doc(`licenseOrders/${String(a.body.orderId)}`))!).toMatchObject({ status: 'failed', failReason: 'superseded' })
  }, T)

  it('7 · authorised, just started, unrecognised or unanswerable ⇒ wait: no reuse, no replacement, no new order', async () => {
    const { d } = await live('wait')
    const a = await buy(d, 10); const rz = lastRzp(), n = h.orders.length
    for (const s of ['authorized', 'created', 'something_new', 'DOWN']) {
      h.gatewayDown = s === 'DOWN'
      if (s !== 'DOWN') gateway(rz, s)
      for (const qty of [10, 20]) {
        const r = await buy(d, qty)
        expect([r.status, r.body.code], `${s}/${qty}`).toEqual([409, 'PAYMENT_PROCESSING'])
        expect(String(r.body.message)).toMatch(/don’t pay again/)
      }
      const c = await json(await check(req({ eventId: d })))
      expect(c.body.state, s).toBe(s === 'authorized' || s === 'created' ? 'in_progress' : 'unknown')
    }
    expect(h.orders.length).toBe(n)
    expect((await open(d)).map(o => o.id)).toEqual([a.body.orderId])
    expect(await certs(d)).toBe(0)
  }, T)

  it('8 · 10 · the first payment was captured while the browser was gone: Pay again applies it and opens nothing new — once', async () => {
    const { d } = await live('settle')
    const a = await buy(d, 10); const rz = lastRzp(), n = h.orders.length
    gateway(rz, 'captured', { id: 'pay_certp1_lost' })
    const r = await buy(d, 10, { purchasedSeen: { certificates: 0 } })
    expect([r.status, r.body.code]).toEqual([409, 'EARLIER_PAYMENT_APPLIED'])
    expect(await certs(d)).toBe(10)
    // every late or repeated confirmation of the same payment
    for (let i = 0; i < 2; i++) expect(await webhook({ id: 'pay_certp1_lost', order_id: rz.id, amount: rz.amount })).toBe(200)
    expect((await confirmPay(rz, d, String(a.body.orderId), 'pay_certp1_lost')).status).toBe(200)
    expect(await certs(d)).toBe(10)
    expect(h.orders.length).toBe(n)
    expect((await adminDb.collection('licenseHistory').where('orderId', '==', String(a.body.orderId)).get()).size).toBe(1)
  }, T)

  it('8 · settled by the webhook BEFORE the organizer clicks again: the stale page is refused; a refreshed page may buy more', async () => {
    const { d } = await live('stale')
    await buy(d, 10); const rz = lastRzp()
    expect(await webhook({ id: 'pay_certp1_bg', order_id: rz.id, amount: rz.amount })).toBe(200)
    const n = h.orders.length
    const stale = await buy(d, 10, { purchasedSeen: { whatsapp: 0, certificates: 0, media: 0 } })
    expect([stale.status, stale.body.code]).toEqual([409, 'EARLIER_PAYMENT_APPLIED'])
    expect(h.orders.length).toBe(n)
    expect(await certs(d)).toBe(10)
    const fresh = await buy(d, 10, { purchasedSeen: { whatsapp: 0, certificates: 10, media: 0 } })
    expect(fresh.status).toBe(200)
    expect(h.orders.length).toBe(n + 1)
  }, T)

  it('8 · 10 · webhook, confirm, status check and Pay again all at once ⇒ granted exactly once', async () => {
    const { d } = await live('storm')
    const a = await buy(d, 10); const rz = lastRzp(), n = h.orders.length
    gateway(rz, 'captured', { id: 'pay_certp1_storm' })
    h.payments.set('pay_certp1_storm', { id: 'pay_certp1_storm', order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    await Promise.all([
      webhook({ id: 'pay_certp1_storm', order_id: rz.id, amount: rz.amount }),
      confirmPay(rz, d, String(a.body.orderId), 'pay_certp1_storm'),
      check(req({ eventId: d })),
      buy(d, 10, { purchasedSeen: { certificates: 0 } }),
      buy(d, 10, { purchasedSeen: { certificates: 0 } }),
    ])
    expect(await certs(d)).toBe(10)
    expect(h.orders.length).toBe(n)
    expect(await holdsForOrder(String(a.body.orderId))).toHaveLength(0)
  }, T)

  it('11 · a failed payment adds nothing and the same order may be paid again', async () => {
    const { d } = await live('failed')
    const a = await buy(d, 10)
    gateway(lastRzp(), 'failed')
    const c = await json(await check(req({ eventId: d })))
    expect(c.body).toMatchObject({ state: 'clear' })
    expect(String(c.body.message)).toMatch(/You can pay safely/)
    expect(await certs(d)).toBe(0)
    expect((await buy(d, 10)).body).toMatchObject({ orderId: a.body.orderId, reused: true })
  }, T)

  it('11 · a capture of the wrong amount is held, never granted; the organizer is told not to pay again', async () => {
    const { d } = await live('short')
    const a = await buy(d, 10); gateway(lastRzp(), 'captured', { amount: 100 })
    const r = await buy(d, 10)
    expect([r.status, r.body.code]).toEqual([409, 'EARLIER_PAYMENT_HELD'])
    expect(await certs(d)).toBe(0)
    expect((await holdsForOrder(String(a.body.orderId))).length).toBe(1)
    expect(h.refundCalls).toBe(0)
  }, T)

  it('a checkout that could not be created leaves nothing behind: the next click works', async () => {
    const { d } = await live('create')
    await buy(d, 10)
    h.failCreate = true
    expect((await buy(d, 20)).status).toBe(422)                         // the unpaid 10 was closed, the 20 failed at Razorpay
    h.failCreate = false
    expect((await buy(d, 20)).status).toBe(200)
    expect(await open(d)).toHaveLength(1)
  }, T)

  it('certificates bought WITH a capacity change: while that payment is in progress they cannot be bought separately (and the reverse)', async () => {
    const { d, slug } = await live('mixed')
    const m = await json(await pubPurchase(req({ eventId: d, capacity: 600, services: { certificates: 10 } })))
    expect(m.status, JSON.stringify(m.body)).toBe(200)
    const rz = lastRzp(), n = h.orders.length
    gateway(rz, 'authorized')
    expect((await buy(d, 10)).body.code).toBe('PAYMENT_PROCESSING')
    expect((await json(await pubPurchase(req({ eventId: d, capacity: 600, services: { certificates: 10 } })))).body.code).toBe('PAYMENT_PROCESSING')
    expect(h.orders.length).toBe(n)
    gateway(rz, 'captured')
    expect((await buy(d, 10)).body.code).toBe('EARLIER_PAYMENT_APPLIED')
    expect(await certs(d)).toBe(10)
    expect((await doc(`events/${slug}`))!.totalCapacity).toBe(600)
    const b = await buy(d, 5); gateway(lastRzp(), 'authorized')
    expect(b.status).toBe(200)
    expect((await json(await pubPurchase(req({ eventId: d, capacity: 700, services: { certificates: 5 } })))).body.code).toBe('PAYMENT_PROCESSING')
  }, T)

  it('12 · refund value and units are computed as before; while a certificate request is open no more certificates are sold', async () => {
    const { d } = await live('refund')
    const first = await buy(d, 10); await confirmPay(lastRzp(), d, String(first.body.orderId))
    await tr(d, 'complete')
    const second = await buy(d, 5)
    expect(second.status).toBe(200)
    expect((await confirmPay(lastRzp(), d, String(second.body.orderId))).status).toBe(200)
    const svc = (await SR.getEventRequests(UID, d))!.services.find(s => s.state.service === 'certificates')!
    expect(svc.state).toMatchObject({ purchased: 15, used: 0, ownUnused: 15, paidPaise: 15 * UNIT, problem: null })
    expect(svc.refund).toMatchObject({ eligible: true, quantity: 15, upperBoundPaise: 15 * UNIT })
    expect((svc.refund as { deduction?: { percent: number } }).deduction?.percent).toBe(2)
    const [r] = await SR.submitServiceRequests({ uid: UID, callerUid: UID, kind: 'refund', draftId: d, services: ['certificates'], note: 'Unused certificates' })
    const n = h.orders.length
    expect((await buy(d, 5)).body.code).toBe('REQUEST_OPEN')
    expect(h.orders.length).toBe(n)
    const { GET: stats } = await import('@/app/api/organizer/events/[eventId]/certificates/stats/route')
    const tab = async () => ((await (await stats(req({}) as never, { params: Promise.resolve({ eventId: d }) } as never)).json()) as { certificateCapacity: Record<string, unknown> }).certificateCapacity
    expect(await tab()).toMatchObject({ canPurchase: false, purchasePaused: 'request_open' })
    await SR.decideServiceRequest({ adminUid: SUPER, id: r.id, action: 'reject', reason: 'Declined in test' })
    expect(await tab()).toMatchObject({ canPurchase: true })
    expect((await tab()).purchasePaused).toBeUndefined()
    expect((await buy(d, 5)).status).toBe(200)
  }, T)

  // ═══ the SAME service through the two kinds of order: an add-on, and a capacity change carrying it ═══
  type Svc = 'whatsapp' | 'certificates' | 'media'
  type Sel = Partial<Record<Svc, number>>
  const SVCS: Array<[Svc, number]> = [['whatsapp', 200], ['certificates', 10], ['media', 50]]
  const MEDIA = { ...CERT, unitPricePaise: 160 }
  const sellAll = () => { h.catalog = { whatsapp: WA, certificates: CERT, media: MEDIA } }
  const post = async (d: string, services: Sel, capacity?: number): Promise<Out> => json(await pubPurchase(req({ eventId: d, services, ...(capacity ? { capacity } : {}) })))
  const bought = async (d: string) => {
    const l = await doc(`eventServiceAllowances/${d}`)
    const n = (k: Svc) => Number((l?.[k] as { purchased?: number } | undefined)?.purchased ?? 0)
    return { whatsapp: n('whatsapp'), certificates: n('certificates'), media: n('media') }
  }
  const units = (s: Sel) => ({ whatsapp: 0, certificates: 0, media: 0, ...s })
  const pay = (rz: { id: string; amount: number }, id: string) => webhook({ id, order_id: rz.id, amount: rz.amount })
  const capacityOf = async (slug: string) => (await doc(`events/${slug}`))!.totalCapacity
  /** Every payable (created, with a Razorpay order) order of the event that sells the service. */
  const payable = async (d: string, slug: string, svc: Svc) => [...await ordersFor(d), ...await ordersFor(slug)]
    .filter(o => o.status === 'created' && o.razorpayOrderId && (o.serviceItems as Array<{ service: string }> | undefined)?.some(i => i.service === svc))

  for (const [first, second] of [['capacity', 'addon'], ['addon', 'capacity']] as const) {
    const A = (d: string, s: Sel) => post(d, s, first === 'capacity' ? 600 : undefined)
    const B = (d: string, s: Sel) => post(d, s, second === 'capacity' ? 600 : undefined)

    it.each(SVCS)(`${first} order open → ${second} for the same %s: pending or unknown blocks it; the captured payment is added once`, async (svc, n) => {
      sellAll(); const { d } = await live(`x${first}${svc}`)
      const a = await A(d, { [svc]: n }); expect(a.status, JSON.stringify(a.body)).toBe(200)
      const rz = lastRzp(), count = h.orders.length
      for (const s of ['authorized', 'created', 'something_new', 'DOWN']) {
        h.gatewayDown = s === 'DOWN'; if (s !== 'DOWN') gateway(rz, s)
        for (const q of [n, n * 2]) expect([(await B(d, { [svc]: q })).body.code, s]).toEqual(['PAYMENT_PROCESSING', s])
      }
      h.gatewayDown = false; gateway(rz, 'captured', { id: `pay_x_${first}_${svc}` })
      expect((await B(d, { [svc]: n })).body.code).toBe('EARLIER_PAYMENT_APPLIED')
      expect(await pay(rz, `pay_x_${first}_${svc}`)).toBe(200)
      expect(await bought(d)).toEqual(units({ [svc]: n }))
      expect(h.orders.length).toBe(count)
    }, T)

    it.each(SVCS)(`${first} checkout abandoned → ${second} for %s is sold; a late payment on the replaced order is held, not granted`, async (svc, n) => {
      sellAll(); const { d, slug } = await live(`y${first}${svc}`)
      const a = await A(d, { [svc]: n }), ra = lastRzp()
      const b = await B(d, { [svc]: n }), rb = lastRzp()
      expect(b.status, JSON.stringify(b.body)).toBe(200)
      expect((await payable(d, slug, svc)).map(o => o.id)).toEqual([b.body.orderId])
      for (let i = 0; i < 2; i++) expect(await pay(ra, `pay_y1_${first}_${svc}`)).toBe(200)
      expect(await bought(d)).toEqual(units({})); expect(await capacityOf(slug)).toBe(100)
      expect(await holdsForOrder(String(a.body.orderId))).toHaveLength(1)
      for (let i = 0; i < 2; i++) expect(await pay(rb, `pay_y2_${first}_${svc}`)).toBe(200)
      expect(await bought(d)).toEqual(units({ [svc]: n })); expect(await capacityOf(slug)).toBe(second === 'capacity' ? 600 : 100)
      expect(await holdsForOrder(String(b.body.orderId))).toHaveLength(0); expect(h.refundCalls).toBe(0)
      // a legitimate additional purchase afterwards
      const more = await post(d, { [svc]: n * 2 }); expect(more.status).toBe(200)
      expect(await pay(lastRzp(), `pay_y3_${first}_${svc}`)).toBe(200)
      expect(await bought(d)).toEqual(units({ [svc]: n * 3 }))
    }, T)

    it.each(SVCS)(`two orders for %s already open (opened before this rule), ${first} paid first: granted once, the other payment is held`, async (svc, n) => {
      sellAll(); const { d, slug } = await live(`z${first}${svc}`)
      const add = await post(d, { [svc]: n }), rAdd = lastRzp(); const led = adminDb.doc(`eventServiceAllowances/${d}`)
      await led.update({ pendingAddonOrderId: null })                       // hide it, as the old code never looked
      const cap = await post(d, { [svc]: n }, 600), rCap = lastRzp(); expect(cap.status, JSON.stringify(cap.body)).toBe(200)
      await led.update({ pendingAddonOrderId: add.body.orderId })
      expect(await payable(d, slug, svc)).toHaveLength(2)
      const [p1, p2, late] = first === 'capacity' ? [rCap, rAdd, add] : [rAdd, rCap, cap]
      await pay(p1, `pay_z1_${first}_${svc}`); await pay(p2, `pay_z2_${first}_${svc}`); await pay(p2, `pay_z2_${first}_${svc}`)
      expect(await bought(d)).toEqual(units({ [svc]: n })); expect(await capacityOf(slug)).toBe(first === 'capacity' ? 600 : 100)
      expect(await holdsForOrder(String(late.body.orderId))).toHaveLength(1); expect(h.refundCalls).toBe(0)
      expect((await doc(`eventServiceAllowances/${d}`))!.pendingAddonOrderId).toBeNull()
    }, T)
  }

  it.each(SVCS)('both kinds requested at the same moment for %s ⇒ one payable order', async (svc, n) => {
    sellAll(); h.createDelayMs = 250
    for (let round = 0; round < 3; round++) {
      const { d, slug } = await live(`r${round}${svc}`)
      const rs = await Promise.all([post(d, { [svc]: n }), post(d, { [svc]: n }, 600), post(d, { [svc]: n }), post(d, { [svc]: n }, 600)])
      const ids = new Set(rs.filter(r => r.status === 200).map(r => r.body.orderId))
      expect(ids.size, JSON.stringify(rs.map(r => [r.status, r.body.code]))).toBeLessThanOrEqual(1)
      const open = await payable(d, slug, svc); expect(open.length).toBeLessThanOrEqual(1)
      for (const r of rs.filter(x => x.status !== 200)) expect(r.body.code).toBe('PAYMENT_PROCESSING')
      if (ids.size === 0) { h.createDelayMs = 0; expect((await post(d, { [svc]: n })).status).toBe(200); h.createDelayMs = 250 }
    }
  }, T)

  it('an unfinished payment for one service never blocks a different service; the status check reports the strictest of both', async () => {
    sellAll(); const { d, slug } = await live('other')
    expect((await post(d, { whatsapp: 200 }, 600)).status).toBe(200); const rCap = lastRzp(); gateway(rCap, 'authorized')
    const photos = await post(d, { media: 50 }); expect(photos.status, JSON.stringify(photos.body)).toBe(200); const rPh = lastRzp()
    expect((await json(await check(req({ eventId: d })))).body.state).toBe('in_progress')
    expect((await post(d, { whatsapp: 200, media: 50 })).body.code).toBe('PAYMENT_PROCESSING')   // a mix that overlaps
    await pay(rPh, 'pay_o1'); await pay(rCap, 'pay_o2')
    expect(await bought(d)).toEqual(units({ whatsapp: 200, media: 50 })); expect(await capacityOf(slug)).toBe(600)
    const two = await live('other2')
    expect((await post(two.d, { whatsapp: 200 })).status).toBe(200); gateway(lastRzp(), 'authorized')
    expect((await post(two.d, { media: 50 }, 600)).status).toBe(200)                             // and the reverse
    expect((await post(two.d, {}, 700)).status).toBe(200)                                        // plain capacity too
  }, T)

  it('a capacity purchase priced before an earlier payment was applied opens nothing', async () => {
    sellAll(); const { d, slug } = await live('priced')
    await post(d, { whatsapp: 200 }); await pay(lastRzp(), 'pay_priced'); const n = h.orders.length
    const { openCapacityCheckout } = await import('@/lib/licensing/capacityOrderCheckout'); const { priceServiceItem } = await import('@/lib/licensing/serviceAllowances')
    const r = await openCapacityCheckout({ eventId: slug, organizerUid: UID, newCapacity: 600, draftId: d, logTag: 'test',
      serviceItems: [priceServiceItem('whatsapp', 200, WA as never)], purchasedUnits: { whatsapp: 0, certificates: 0, media: 0 } as never })
    expect(r).toMatchObject({ kind: 'fail', status: 409, code: 'EARLIER_PAYMENT_APPLIED' }); expect(h.orders.length).toBe(n)
  }, T)
})
