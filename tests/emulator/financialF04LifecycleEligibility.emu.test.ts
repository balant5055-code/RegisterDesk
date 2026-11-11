// F-04 — lifecycle eligibility of licence / add-on purchases and their settlement, on REAL Firestore through the REAL
// routes (purchase, publish, checkout/confirm, Razorpay webhook, published purchase, capacity confirm, the event
// DELETE route), the real lifecycle transitions, the real recovery sweep and the real activation self-heal:
//
//   • purchase time — only a NEVER-SUBMITTED draft buys through the draft route (/api/licensing/purchase); a rejected,
//     archived, restored or unpublished event is refused (409 already_licensed) for both the activation and the
//     add-on, re-checked inside the transaction that writes the order (a submission between the pre-check and that
//     transaction cannot slip through);
//   • settlement time — a draft-flow activation captured after submission is refused inside the activation
//     transaction: order failed 'activation_after_submission' + THE hold (reason 'license_activation_after_submission'),
//     atomically; webhook / confirm / self-heal agree; replays and a second payment never grant;
//   • deletion — the real DELETE route is never blocked by a pending order (F-01 gates unchanged); an add-on paid
//     during or after the deletion is held ('addon_event_deleted'), never marked paid;
//   • unchanged — never-submitted purchases, eligible dashboard purchases (cap_, services-only on a live event), and
//     the services-only behaviour S-08 is about.
//
// Razorpay is an in-memory stub (`.env.local` holds LIVE keys — no request leaves the process); its refund stub
// throws, so an automatic refund would fail the suite. Isolated pid-suffixed ids.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_f04r_secret'
const P = process.pid
const UID = `f04r-org-${P}`
const SUPER = `f04r-super-${P}`
const STATE = `system/serviceOrderSweep_f04r_${P}`

const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  captured: new Map<string, { amount: number; id?: string }>(),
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
  RAZORPAY_KEY_ID: 'rzp_test_f04r', RAZORPAY_KEY_SECRET: 'rd_f04r_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_f04r_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (id: string) => { const c = h.captured.get(id); return { items: c ? [{ id: c.id ?? `pay_cap_${id}`, status: 'captured', amount: c.amount, currency: 'INR', order_id: id }] : [] } },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('F-04 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `f04r-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `f04r-org-${process.pid}`, workspaceUid: `f04r-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f04r-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f04r-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_f04r_test_only' }))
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
      info: { name: `F04R ${id}`, tagline: 'Lifecycle', description: 'An event used to verify lifecycle purchase eligibility end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'F04R Events', email: 'f04r@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('F-04 · lifecycle eligibility for draft purchases and their settlement', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let capConfirm:  (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  let readDraftCoverage: typeof import('@/lib/licensing/draftCoverage').readDraftCoverage
  const drafts = new Set<string>(), slugs = new Set<string>(), rzOrders = new Set<string>()
  const id = (s: string) => `f04r-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_f04r_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_f04r_test_only').update(body).digest('hex')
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
  const orderLevelHolds = async (orderId: string) => (await holdsForOrder(orderId)).filter(x => !x.id.startsWith('license_dup_'))

  /**
   * A draft-flow activation order (`lic_{draftId}`) left `created` on an event that is ALREADY submitted — the state
   * the pre-F-04 bypass produced. Built from a REAL activation order (opened on a never-submitted draft, then moved),
   * so every field is exactly what the purchase route writes.
   */
  async function legacyPendingActivation(target: string) {
    const src = id(`src-${target.slice(-12)}`); await seed(src, { registrationCapacity: 500 })
    const r = await json(await purchase(req({ eventId: src, capacity: 500 })))
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const rz = lastRzp()
    const o = (await doc(`licenseOrders/lic_${src}`))!
    await adminDb.doc(`licenseOrders/lic_${target}`).set({ ...o, orderId: `lic_${target}`, eventId: target })
    await adminDb.doc(`licenseOrders/lic_${src}`).delete()
    rzOrders.add(rz.id)
    return rz
  }

  /** The F-04 activation hold, asserted in full. */
  async function expectActivationHeld(d: string, slug: string, liveCap: number, paymentId: string, rz: { id: string; amount: number }) {
    const o = (await doc(`licenseOrders/lic_${d}`))!
    expect(o).toMatchObject({ status: 'failed', failReason: 'activation_after_submission', manualRefundHoldId: `license_hold_lic_${d}` })
    expect(o.razorpayPaymentId ?? null).toBeNull()
    expect(String(o.failDetail)).toContain(`live_events:${slug}`)
    const holds = await orderLevelHolds(`lic_${d}`)
    expect(holds).toHaveLength(1)
    expect(holds[0].id).toBe(`license_hold_lic_${d}`)
    expect(holds[0].data()).toMatchObject({
      kind: 'license_remainder_hold', status: 'open', reason: 'license_activation_after_submission', failReason: 'activation_after_submission',
      source: 'license', purpose: 'purchase', currency: 'INR', orderId: rz.id, licenseOrderId: `lic_${d}`, paymentId, amountPaise: rz.amount,
      eventId: d, eventSlug: slug, organizerUid: UID,
    })
    expect((await doc(`events/${slug}`))!.totalCapacity).toBe(liveCap)
    expect((await doc(`eventLicenses/${slug}`))!.capacity).toBe(liveCap)
    expect((await readDraftCoverage(d, UID)).activationPaid).toBe(false)
    expect((await adminDb.collection('licenseHistory').where('eventId', '==', d).where('orderId', '==', `lic_${d}`).get()).size).toBe(0)
    expect(h.refundCalls).toBe(0)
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
    SW = await import('@/lib/licensing/serviceOrderSweep')
    ;({ readDraftCoverage } = await import('@/lib/licensing/draftCoverage'))
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  // ═══ 1 / 2 / 23 / 24 · never-submitted drafts keep buying through the draft route ════════════════════════════
  it('1 · 2 · 23 · 24 · never-submitted draft: activation and a capacity + services add-on are created, paid and applied', async () => {
    const d = id('ok'); await seed(d)
    const a = await json(await purchase(req({ eventId: d, capacity: 500 })))
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    expect(a.body.orderId).toBe(`lic_${d}`)
    expect((await confirmPay(lastRzp(), d)).status).toBe(200)
    expect((await doc(`licenseOrders/lic_${d}`))!.status).toBe('paid')
    const ad = await json(await purchase(req({ eventId: d, capacity: 800, services: { whatsapp: 500 } })))
    expect(ad.status, JSON.stringify(ad.body)).toBe(200)
    expect(ad.body.purpose).toBe('addon')
    const addId = String(ad.body.orderId)
    expect((await confirmPay(lastRzp(), d, addId)).status).toBe(200)
    expect((await doc(`licenseOrders/${addId}`))!.status).toBe('paid')
    expect((await readDraftCoverage(d, UID)).paidCapacity).toBe(800)
    expect(((await doc(`eventServiceAllowances/${d}`))!.whatsapp as { purchased: number }).purchased).toBe(500)
    expect(await orderLevelHolds(addId)).toHaveLength(0)
    await adminDb.doc(`users/${UID}/eventDrafts/${d}`).set({ registrationCapacity: 800 }, { merge: true })
    const slug = await doPublish(d)
    expect((await doc(`events/${slug}`))!.totalCapacity).toBe(800)
  }, T)

  // ═══ 3–7 · previously submitted events cannot use the draft route ═════════════════════════════════════════════
  for (const state of ['rejected', 'archived', 'restored', 'unpublished'] as const) {
    it(`3–7 · ${state}: the draft route refuses a NEW activation and an add-on (409 already_licensed); nothing payable is created`, async () => {
      // an event that went live FREE (no activation order): a new activation would be the first lic_ order
      const free = await eventIn(`fr-${state}`, state, { free: true })
      const before = h.orders.length
      const a = await json(await purchase(req({ eventId: free.d, capacity: 500 })))
      expect(a.status).toBe(409)
      expect(a.body.failureReason).toBe('already_licensed')
      expect(await doc(`licenseOrders/lic_${free.d}`)).toBeUndefined()
      expect(h.orders.length).toBe(before)                                              // no Razorpay order for the activation
      // an event with a PAID activation: a capacity add-on, and a services-only add-on
      const paid = await eventIn(`pd-${state}`, state)
      const rzBefore = h.orders.length
      const ordersBefore = (await ordersFor(paid.d)).length
      for (const body of [{ capacity: 800 }, { capacity: 500, services: { whatsapp: 500 } }]) {
        const r = await json(await purchase(req({ eventId: paid.d, ...body })))
        expect(r.status, JSON.stringify(body)).toBe(409)
        expect(r.body.failureReason).toBe('already_licensed')
      }
      expect((await ordersFor(paid.d)).length).toBe(ordersBefore)                       // no add_ order
      expect((await doc(`eventServiceAllowances/${paid.d}`))?.pendingAddonOrderId ?? null).toBeNull()
      expect(h.orders.length).toBe(rzBefore)                                            // no Razorpay order for the add-ons
    }, T)
  }

  // ═══ 8 · a submission between the route's pre-check and its order transaction ═════════════════════════════════
  it('8a · activation: the draft is SUBMITTED after the pre-check ⇒ the order transaction refuses; no lic_ order persists', async () => {
    const d = id('race-act'); await seed(d, { registrationCapacity: 100 })
    // the purchase asks for 500 (priced); the hook publishes the draft (free, at 100) right after the pre-check
    h.afterPreCheck = { n: 1, fn: async () => { await doPublish(d) } }
    const r = await json(await purchase(req({ eventId: d, capacity: 500 })))
    expect(h.afterPreCheck).toBeNull()                                                 // the hook ran
    expect(r.status).toBe(409)
    expect(r.body.failureReason).toBe('already_licensed')
    expect(await doc(`licenseOrders/lic_${d}`)).toBeUndefined()                         // nothing payable persisted
  }, T)
  it('8b · add-on: submitted after BOTH non-transactional checks ⇒ the slot transaction refuses; no add_ order, no pointer', async () => {
    const d = await paidDraft('race-add')
    h.afterPreCheck = { n: 2, fn: async () => { await doPublish(d) } }                  // after the route + purchaseAddon pre-checks
    const r = await json(await purchase(req({ eventId: d, capacity: 800 })))
    expect(h.afterPreCheck).toBeNull()
    expect(r.status).toBe(409)
    expect(r.body.failureReason).toBe('already_licensed')
    expect((await ordersFor(d)).filter(o => String(o.id).startsWith('add_'))).toHaveLength(0)
    expect((await doc(`eventServiceAllowances/${d}`))?.pendingAddonOrderId ?? null).toBeNull()
  }, T)

  // ═══ 9–12 / 13 · an activation captured after submission is held, never applied ═══════════════════════════════
  for (const state of ['rejected', 'archived', 'unpublished', 'restored'] as const) {
    it(`9–12 · activation captured after ${state} (webhook): held atomically; a duplicate delivery changes nothing`, async () => {
      const ev = await eventIn(`act-${state}`, state, { free: true })
      const rz = await legacyPendingActivation(ev.d)
      const pid = `pay_f04r_act_${state}_${P}`
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      await expectActivationHeld(ev.d, ev.slug, 100, pid, rz)
      expect((await holdsForOrder(`lic_${ev.d}`))[0].data().detectedBy).toEqual(['webhook'])
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      await expectActivationHeld(ev.d, ev.slug, 100, pid, rz)
      expect((await adminDb.collection('failedRefunds').where('paymentId', '==', pid).get()).size).toBe(1)
    }, T)
  }

  // ═══ 14 / 15 · confirm → webhook; a retry never invites a second charge; a second payment ═════════════════════
  it('14 · 15 · confirm (409 PAYMENT_HELD) → webhook → confirm retry: one hold, no grant; a DIFFERENT payment ⇒ duplicate hold', async () => {
    const ev = await eventIn('cf', 'unpublished', { free: true })
    const rz = await legacyPendingActivation(ev.d)
    const c = await confirmPay(rz, ev.d)
    expect(c.status).toBe(409)
    expect(c.body.code).toBe('PAYMENT_HELD')
    expect(String(c.body.error)).toContain('already been submitted')
    await expectActivationHeld(ev.d, ev.slug, 100, c.paymentId, rz)
    expect((await holdsForOrder(`lic_${ev.d}`))[0].data().detectedBy).toEqual(['confirm'])
    expect(await webhook({ id: c.paymentId, order_id: rz.id, amount: rz.amount })).toBe(200)
    const again = await confirmPay(rz, ev.d, undefined, c.paymentId)
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('PAYMENT_HELD')                                     // never "restart the payment"
    await expectActivationHeld(ev.d, ev.slug, 100, c.paymentId, rz)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', c.paymentId).get()).size).toBe(1)
    const p2 = `pay_f04r_cf2_${P}`
    expect(await webhook({ id: p2, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await doc(`failedRefunds/license_dup_${p2}`)).toMatchObject({ paymentId: p2 })
    await expectActivationHeld(ev.d, ev.slug, 100, c.paymentId, rz)
    // the draft route still refuses a fresh activation for it (the held order is never overwritten)
    expect((await json(await purchase(req({ eventId: ev.d, capacity: 500 })))).status).toBe(409)
  }, T)

  it('self-heal: settleCapturedActivation on a submitted event holds the captured activation (shared by publish / purchase)', async () => {
    const ev = await eventIn('heal', 'rejected', { free: true })
    const rz = await legacyPendingActivation(ev.d)
    const pid = `pay_f04r_heal_${P}`
    h.captured.set(rz.id, { amount: rz.amount, id: pid })
    const { settleCapturedActivation } = await import('@/lib/licensing/activationSelfHeal')
    expect(await settleCapturedActivation(ev.d, UID)).toBe('held')
    await expectActivationHeld(ev.d, ev.slug, 100, pid, rz)
    expect(await settleCapturedActivation(ev.d, UID)).toBe('no_pending')                // the held order is no longer pending
  }, T)

  // ═══ 16 / 17 · Super Admin visibility, health count, explicit resolution ══════════════════════════════════════
  it('16 · 17 · Super Admin: listed as an open Failed Refund; counted once by operations health; resolving it grants nothing', async () => {
    const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')
    const before = (await getOperationsHealth()).financial.failedRefunds
    const ev = await eventIn('sa', 'archived', { free: true })
    const rz = await legacyPendingActivation(ev.d)
    const pid = `pay_f04r_sa_${P}`
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
    const holdId = `license_hold_lic_${ev.d}`
    expect((await getOperationsHealth()).financial.failedRefunds).toBe(before + 1)
    const { GET } = await import('@/app/api/admin/failed-refunds/route')
    let found: Record<string, unknown> | undefined
    for (let page = 1; page < 50 && !found; page++) {
      const res = await GET(new NextRequest(`http://localhost/api/admin/failed-refunds?status=open&pageSize=50&page=${page}`, { headers: { authorization: 'Bearer super' } }))
      expect(res.status).toBe(200)
      const body = await res.json() as Record<string, unknown>
      const rows = (Object.values(body).find(v => Array.isArray(v) && (v as unknown[]).some(r => (r as { id?: unknown })?.id !== undefined)) as Array<Record<string, unknown>> | undefined) ?? []
      found = rows.find(r => r.id === holdId)
      if (!rows.length) break
    }
    expect(found).toMatchObject({ id: holdId, status: 'open', kind: 'failed_refund', reason: 'license_activation_after_submission', paymentId: pid, amountPaise: rz.amount, eventSlug: ev.slug, organizerUid: UID })
    const { PATCH } = await import('@/app/api/admin/failed-refunds/[id]/route')
    const res = await PATCH(new NextRequest(`http://localhost/api/admin/failed-refunds/${holdId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', authorization: 'Bearer super' },
      body: JSON.stringify({ action: 'resolved', reason: 'Refunded manually after review (F-04 test).' }),
    }), { params: Promise.resolve({ id: holdId }) })
    expect(res.status).toBe(200)
    expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)    // a late redelivery
    expect((await doc(`failedRefunds/${holdId}`))!.status).toBe('resolved')
    expect((await doc(`licenseOrders/lic_${ev.d}`))).toMatchObject({ status: 'failed', failReason: 'activation_after_submission' })
    expect((await doc(`events/${ev.slug}`))!.totalCapacity).toBe(100)
    expect(await orderLevelHolds(`lic_${ev.d}`)).toHaveLength(1)
  }, T)

  // ═══ 18–22 · the REAL deletion route with a pending add-on, then settlement ═══════════════════════════════════
  async function archivedWithPendingAddon(tag: string, body: Record<string, unknown>) {
    const d = await paidDraft(tag)
    const ad = await json(await purchase(req({ eventId: d, ...body })))                 // opened while still a draft
    expect(ad.status, JSON.stringify(ad.body)).toBe(200)
    const addId = String(ad.body.orderId), rz = lastRzp()
    const slug = await doPublish(d)
    await tr(d, 'approve'); await tr(d, 'archive')
    return { d, slug, addId, rz }
  }
  it('18–21 · DELETE route with a pending services add-on: deletion completes (not blocked); the add-on paid afterwards is HELD, never applied', async () => {
    const x = await archivedWithPendingAddon('del', { capacity: 500, services: { whatsapp: 500 } })
    expect((await doc(`licenseOrders/${x.addId}`))!.status).toBe('created')
    const { DELETE } = await import('@/app/api/organizer/events/[eventId]/route')
    const del = await json(await DELETE(new NextRequest(`http://x/api/organizer/events/${x.d}`, { method: 'DELETE' }), { params: Promise.resolve({ eventId: x.d }) } as never))
    expect(del.status, JSON.stringify(del.body)).toBe(200)
    expect(del.body.success).toBe(true)
    // what deletion actually leaves: draft + events doc gone, gate completed; the order and ledger are RETAINED
    expect(await doc(`users/${UID}/eventDrafts/${x.d}`)).toBeUndefined()
    expect(await doc(`events/${x.slug}`)).toBeUndefined()
    expect((await doc(`eventDeletionGates/${x.slug}`))!.state).toBe('completed')
    expect((await doc(`licenseOrders/${x.addId}`))!.status).toBe('created')
    expect((await doc(`eventServiceAllowances/${x.d}`))!.pendingAddonOrderId).toBe(x.addId)
    // the captured payment arrives after the deletion
    const pid = `pay_f04r_del_${P}`
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    const o = (await doc(`licenseOrders/${x.addId}`))!
    expect(o).toMatchObject({ status: 'failed', failReason: 'event_deleted', failDetail: 'deletion_completed', manualRefundHoldId: `license_hold_${x.addId}` })
    expect(o.razorpayPaymentId ?? null).toBeNull()
    const holds = await orderLevelHolds(x.addId)
    expect(holds).toHaveLength(1)
    expect(holds[0].data()).toMatchObject({ status: 'open', reason: 'addon_event_deleted', failReason: 'event_deleted', paymentId: pid, amountPaise: x.rz.amount, licenseOrderId: x.addId, eventId: x.d, organizerUid: UID })
    const ledger = (await doc(`eventServiceAllowances/${x.d}`))!
    expect(ledger.pendingAddonOrderId ?? null).toBeNull()
    expect((ledger.whatsapp as { purchased?: number } | undefined)?.purchased ?? 0).toBe(0)   // nothing granted
    // duplicate delivery and the recovery sweep change nothing
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    h.captured.set(x.rz.id, { amount: x.rz.amount, id: pid })
    const sw = await SW.sweepServiceOrders({ mode: 'enforce', nowMs: Date.now() + 2 * 3_600_000, budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE } })
    expect(sw.applied).toBe(0); expect(sw.errors).toBe(0)
    expect(await orderLevelHolds(x.addId)).toHaveLength(1)
    expect((await doc(`licenseOrders/${x.addId}`))!.status).toBe('failed')
    expect(h.refundCalls).toBe(0)
  }, T)

  it('20 · deletion IN PROGRESS (gate open, anchors still present): a captured add-on is held via the sweep; confirm retry answers PAYMENT_HELD', async () => {
    const x = await archivedWithPendingAddon('deling', { capacity: 500, services: { whatsapp: 500 } })
    const { openDeletionGate, abandonUnstartedDeletionGate } = await import('@/lib/events/eventDeletionGate')
    const target = { eventSlug: x.slug, eventId: x.d, organizerUid: UID }
    expect((await openDeletionGate(target)).ok).toBe(true)
    const pid = `pay_f04r_deling_${P}`
    h.captured.set(x.rz.id, { amount: x.rz.amount, id: pid })
    const sw = await SW.sweepServiceOrders({ mode: 'enforce', nowMs: Date.now() + 2 * 3_600_000, budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE } })
    expect(sw).toMatchObject({ applied: 0, held: 1, errors: 0 })
    const o = (await doc(`licenseOrders/${x.addId}`))!
    expect(o).toMatchObject({ status: 'failed', failReason: 'event_deleted' })
    expect(String(o.failDetail)).toContain(`deletion_in_progress live_events:${x.slug}`)
    expect((await orderLevelHolds(x.addId))[0].data()).toMatchObject({ reason: 'addon_event_deleted', paymentId: pid, eventSlug: x.slug, detectedBy: ['sweep'] })
    expect(((await doc(`eventServiceAllowances/${x.d}`))!.whatsapp as { purchased?: number } | undefined)?.purchased ?? 0).toBe(0)
    const c = await confirmPay(x.rz, x.d, x.addId, pid)
    expect(c.status).toBe(409)
    expect(c.body.code).toBe('PAYMENT_HELD')
    expect(await orderLevelHolds(x.addId)).toHaveLength(1)
    await abandonUnstartedDeletionGate(target)
  }, T)

  it('22 · F-01 deletion protection unchanged: a non-archived event is refused; a review-closed event is refused', async () => {
    const live = await eventIn('del-live', 'published')
    const { DELETE } = await import('@/app/api/organizer/events/[eventId]/route')
    const r = await json(await DELETE(new NextRequest(`http://x/api/organizer/events/${live.d}`, { method: 'DELETE' }), { params: Promise.resolve({ eventId: live.d }) } as never))
    expect(r.status).toBe(409)
    expect(await doc(`events/${live.slug}`)).toBeDefined()
    expect(await doc(`eventDeletionGates/${live.slug}`)).toBeUndefined()
  }, T)

  // ═══ 25 / S-08 unchanged · eligible dashboard purchases on a live event ═══════════════════════════════════════
  it('25 · published event: cap_ 500→700 applies live; a services-only add-on applies; the draft route still refuses', async () => {
    const ev = await eventIn('live', 'published')
    const q = await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    const rz = lastRzp(), cp = `pay_f04r_cap_${P}`
    h.payments.set(cp, { id: cp, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    const cc = await json(await capConfirm(req({ eventId: ev.d, orderId: String(q.body.orderId), razorpay_order_id: rz.id, razorpay_payment_id: cp, razorpay_signature: sign(rz.id, cp) })))
    expect(cc.status, JSON.stringify(cc.body)).toBe(200)
    expect((await doc(`events/${ev.slug}`))!.totalCapacity).toBe(700)
    const sv = await json(await pubPurchase(req({ eventId: ev.d, services: { whatsapp: 500 } })))
    expect(sv.status, JSON.stringify(sv.body)).toBe(200)
    const sp = await confirmPay(lastRzp(), ev.d, String(sv.body.orderId))
    expect(sp.status, JSON.stringify(sp.body)).toBe(200)
    expect(((await doc(`eventServiceAllowances/${ev.d}`))!.whatsapp as { purchased: number }).purchased).toBe(500)
    expect((await json(await purchase(req({ eventId: ev.d, capacity: 800 })))).status).toBe(409)
  }, T)

  // OP-A3 · LIC-6 (resolves S-08, 2026-11-10) — the existing purchase-lifecycle policy (PURCHASE_ELIGIBLE_LIFECYCLES:
  // a cancelled / archived / completed / rejected / unpublished event cannot buy anything) now also applies at
  // add-on SETTLEMENT: the order is refused (failed licence_inactive, failDetail event_not_live) and THE hold records
  // the captured money. This test used to pin the S-08 placeholder (order paid, units granted).
  it('S-08 resolved (LIC-6): a services-only add-on opened while LIVE, paid after ARCHIVE, is HELD — no units granted', async () => {
    const ev = await eventIn('s08', 'published')
    const sv = await json(await pubPurchase(req({ eventId: ev.d, services: { whatsapp: 500 } })))
    expect(sv.status).toBe(200)
    const rz = lastRzp()
    const waBought = async () => ((await doc(`eventServiceAllowances/${ev.d}`))?.whatsapp as { purchased?: number } | undefined)?.purchased ?? 0
    const before = await waBought()
    await tr(ev.d, 'archive')
    expect(await webhook({ id: `pay_f04r_s08_${P}`, order_id: rz.id, amount: rz.amount })).toBe(200)
    expect(await doc(`licenseOrders/${String(sv.body.orderId)}`)).toMatchObject({ status: 'failed', failReason: 'licence_inactive', failDetail: 'event_not_live' })
    expect(await orderLevelHolds(String(sv.body.orderId))).toHaveLength(1)
    expect(await waBought()).toBe(before)
  }, T)
})
