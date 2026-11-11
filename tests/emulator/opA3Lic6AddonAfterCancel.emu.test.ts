// OP-A3 · LIC-6 — a service add-on (WhatsApp / certificates / photos) is never granted for an event that is no longer
// live, on REAL Firestore through the REAL routes (published purchase, checkout/confirm, the signed webhook, the recovery
// sweep) and the real lifecycle transitions (cancel / complete / archive). Policy: the EXISTING purchase-lifecycle rule
// (capacityChange.PURCHASE_ELIGIBLE_LIFECYCLES — a cancelled, archived, completed, rejected or unpublished event cannot
// buy anything), now applied at add-on SETTLEMENT as well as at checkout. A refused add-on takes the existing
// inactive-licence refusal (order failed licence_inactive, failDetail event_not_live) and THE manual-refund hold — never
// an automatic refund. Units granted before the cancellation, consumed or not, are never touched. Harness: F-04 suite.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_lic6_secret'
const P = process.pid
const UID = `lic6-org-${P}`
const SUPER = `lic6-super-${P}`
const STATE = `system/serviceOrderSweep_lic6_${P}`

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
  RAZORPAY_KEY_ID: 'rzp_test_lic6', RAZORPAY_KEY_SECRET: 'rd_lic6_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic6_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async (id: string) => { const c = h.captured.get(id); return { items: c ? [{ id: c.id ?? `pay_cap_${id}`, status: 'captured', amount: c.amount, currency: 'INR', order_id: id }] : [] } },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('LIC-6 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic6-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `lic6-org-${process.pid}`, workspaceUid: `lic6-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `lic6-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `lic6-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_lic6_test_only' }))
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
      info: { name: `LIC6 ${id}`, tagline: 'Lifecycle', description: 'An event used to verify lifecycle purchase eligibility end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'LIC6 Events', email: 'lic6@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('OP-A3 · LIC-6 · service add-ons after the event stops being live', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  const drafts = new Set<string>(), slugs = new Set<string>(), rzOrders = new Set<string>()
  const id = (s: string) => `lic6-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_lic6_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    return { ...(await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))), paymentId }
  }
  async function webhook(e: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...e } } } })
    const sig = crypto.createHmac('sha256', 'whsec_lic6_test_only').update(body).digest('hex')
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
    ;({ applyLifecycleTransition: transition } = await import('@/lib/events/lifecycle'))
    SW = await import('@/lib/licensing/serviceOrderSweep')
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)
  // ═══ OP-A3 · LIC-6 ════════════════════════════════════════════════════════════════════════════════════════
  // Policy (existing, capacityChange.PURCHASE_ELIGIBLE_LIFECYCLES): a cancelled / archived / completed / rejected /
  // unpublished event cannot buy anything. Checkout already refused; settlement of a services-only add-on did not.
  const cancel = async (d: string) => {
    const r = await transition(UID, d, 'cancel' as never, 'Venue unavailable', undefined, UID)
    expect(r.success, (r as { error?: string }).error ?? '').toBe(true)
  }
  const ledger = async (d: string) => {
    const l = await doc(`eventServiceAllowances/${d}`)
    const w = (l?.whatsapp ?? {}) as { purchased?: number; consumed?: number }
    return { purchased: w.purchased ?? 0, consumed: w.consumed ?? 0, pending: l?.pendingAddonOrderId ?? null }
  }
  /** A live (approved) event with a services-only add-on order OPENED (Razorpay order created, unpaid). */
  async function liveWithPendingAddon(tag: string, units = 500) {
    const ev = await eventIn(tag, 'published')
    const sv = await json(await pubPurchase(req({ eventId: ev.d, services: { whatsapp: units } })))
    expect(sv.status, JSON.stringify(sv.body)).toBe(200)
    return { ...ev, addId: String(sv.body.orderId), rz: lastRzp() }
  }
  /** Refused at settlement: order failed (licence_inactive / event_not_live), ONE order-level hold for `paymentId`,
   *  no units, the slot released, no history row, no refund call. */
  async function expectHeldNotLive(x: { d: string; addId: string; rz: { id: string; amount: number } }, paymentId: string, before: { purchased: number }) {
    expect(await doc(`licenseOrders/${x.addId}`)).toMatchObject({ status: 'failed', failReason: 'licence_inactive', failDetail: 'event_not_live', manualRefundHoldId: `license_hold_${x.addId}` })
    const holds = await orderLevelHolds(x.addId)
    expect(holds).toHaveLength(1)
    expect(holds[0].data()).toMatchObject({ status: 'open', reason: 'lifecycle_ineligible', paymentId, amountPaise: x.rz.amount, orderId: x.rz.id })
    const l = await ledger(x.d)
    expect(l.purchased).toBe(before.purchased)
    expect(l.pending).toBeNull()
    expect((await adminDb.collection('licenseHistory').where('orderId', '==', x.addId).get()).size).toBe(0)
    expect(h.refundCalls).toBe(0)
  }

  it('LIC-6 · 1 · a NEW add-on checkout after cancellation is refused; nothing payable is created', async () => {
    const ev = await eventIn('l6new', 'published')
    await cancel(ev.d)
    const before = h.orders.length
    const r = await json(await pubPurchase(req({ eventId: ev.d, services: { whatsapp: 500 } })))
    expect([r.status, r.body.code]).toEqual([409, 'LIFECYCLE_INELIGIBLE'])
    expect(h.orders.length).toBe(before)
    expect((await ordersFor(ev.d)).filter(o => String(o.id).startsWith('add_'))).toHaveLength(0)
  }, T)

  it('LIC-6 · 2/3/4 · opened while live, CANCELLED, then paid — the webhook holds it (no units); duplicates and a confirm retry change nothing; another payment ⇒ duplicate hold', async () => {
    const x = await liveWithPendingAddon('l6wh')
    const before = await ledger(x.d)
    await cancel(x.d)
    const pid = `pay_lic6_wh_${P}`
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    await expectHeldNotLive(x, pid, before)
    const c = await confirmPay(x.rz, x.d, x.addId, pid)
    expect([c.status, c.body.code]).toEqual([409, 'PAYMENT_HELD'])
    expect(String(c.body.error)).toMatch(/no longer live/)
    const other = await confirmPay(x.rz, x.d, x.addId, `pay_lic6_wh2_${P}`)
    expect(other.status).toBe(409)
    expect((await holdsForOrder(x.addId)).map(d => d.id).sort()).toEqual([`license_dup_pay_lic6_wh2_${P}`, `license_hold_${x.addId}`].sort())
    await expectHeldNotLive(x, pid, before)
  }, T)

  it('LIC-6 · 3 · the browser confirm after cancellation: 409 PAYMENT_HELD with the reason, held, no units', async () => {
    const x = await liveWithPendingAddon('l6cf')
    const before = await ledger(x.d)
    await cancel(x.d)
    const c = await confirmPay(x.rz, x.d, x.addId)
    expect([c.status, c.body.code]).toEqual([409, 'PAYMENT_HELD'])
    await expectHeldNotLive(x, c.paymentId, before)
  }, T)

  it('LIC-6 · 5 · the recovery sweep after cancellation holds it (no units)', async () => {
    const x = await liveWithPendingAddon('l6sw')
    const before = await ledger(x.d)
    await cancel(x.d)
    const pid = `pay_lic6_sw_${P}`
    h.captured.set(x.rz.id, { amount: x.rz.amount, id: pid })
    const sw = await SW.sweepServiceOrders({ mode: 'enforce', nowMs: Date.now() + 2 * 3_600_000, budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE } })
    expect(sw).toMatchObject({ applied: 0, held: 1, errors: 0 })
    await expectHeldNotLive(x, pid, before)
  }, T)

  it('LIC-6 · completed and archived events are refused the same way; a PENDING-REVIEW (eligible) event still settles', async () => {
    for (const action of ['complete', 'archive'] as const) {
      const x = await liveWithPendingAddon(`l6${action}`)
      const before = await ledger(x.d)
      await tr(x.d, action)
      const pid = `pay_lic6_${action}_${P}`
      expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
      await expectHeldNotLive(x, pid, before)
    }
    const d = await paidDraft('l6pend')
    await doPublish(d)                                                  // submitted ⇒ pending_review (an eligible lifecycle)
    const sv = await json(await pubPurchase(req({ eventId: d, services: { whatsapp: 300 } })))
    expect(sv.status, JSON.stringify(sv.body)).toBe(200)
    const before = await ledger(d)
    expect((await confirmPay(lastRzp(), d, String(sv.body.orderId))).status).toBe(200)
    expect((await ledger(d)).purchased).toBe(before.purchased + 300)
  }, T)

  it('LIC-6 · 6 · confirm ‖ cancel race: either the add-on was granted BEFORE the cancellation committed, or it is held — never granted after', async () => {
    for (let i = 0; i < 3; i++) {
      const x = await liveWithPendingAddon(`l6race${i}`)
      const before = await ledger(x.d)
      const [c] = await Promise.all([confirmPay(x.rz, x.d, x.addId), cancel(x.d)])
      const o = (await doc(`licenseOrders/${x.addId}`))!
      expect((await doc(`events/${x.slug}`))!.lifecycleStatus).toBe('cancelled')
      if (o.status === 'paid') {
        expect(c.status).toBe(200)
        expect((await ledger(x.d)).purchased).toBe(before.purchased + 500)   // granted while the event was still live
        expect(await orderLevelHolds(x.addId)).toHaveLength(0)
      } else {
        expect(c.status).toBe(409)
        await expectHeldNotLive(x, c.paymentId, before)
      }
    }
  }, T)

  it('LIC-6 · 7 · cancellation AFTER activation: granted and consumed units are untouched, unused units stay usable (no revocation)', async () => {
    const x = await liveWithPendingAddon('l6act')
    const before = await ledger(x.d)
    expect((await confirmPay(x.rz, x.d, x.addId)).status).toBe(200)
    const { reserveServiceUnits } = await import('@/lib/licensing/serviceAllowanceLedger')
    expect(await reserveServiceUnits({ draftId: x.d, service: 'whatsapp', unitKey: `lic6-use-1-${P}`, quantity: 40, source: 'lic6-test' })).toMatchObject({ mode: 'allowance' })
    const granted = await ledger(x.d)
    expect(granted).toMatchObject({ purchased: before.purchased + 500, consumed: before.consumed + 40 })
    await cancel(x.d)
    expect(await ledger(x.d)).toMatchObject({ purchased: granted.purchased, consumed: granted.consumed })
    expect(await doc(`licenseOrders/${x.addId}`)).toMatchObject({ status: 'paid' })
    // a cancellation notice to attendees can still be sent from the unused units (consumption is not lifecycle-gated)
    expect(await reserveServiceUnits({ draftId: x.d, service: 'whatsapp', unitKey: `lic6-use-2-${P}`, quantity: 10, source: 'lic6-test' })).toMatchObject({ mode: 'allowance' })
    expect((await ledger(x.d)).consumed).toBe(granted.consumed + 10)
    // a late redelivery of the already-applied payment grants nothing more
    const paid = (await doc(`licenseOrders/${x.addId}`))!
    expect(await webhook({ id: String(paid.razorpayPaymentId), order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    expect((await ledger(x.d)).purchased).toBe(granted.purchased)
  }, T)

  it('LIC-6 · 9 · interrupted settlement: refused in the transaction but the hold write was lost — the next delivery completes THE hold, never grants', async () => {
    const x = await liveWithPendingAddon('l6int')
    const before = await ledger(x.d)
    await cancel(x.d)
    const { activateAddonOrder } = await import('@/lib/licensing/draftCommerce')
    const pid = `pay_lic6_int_${P}`
    expect(await activateAddonOrder({ orderId: x.addId, razorpayOrderId: x.rz.id, razorpayPaymentId: pid, detectedBy: 'webhook' })).toBe('licence_inactive')
    expect(await orderLevelHolds(x.addId)).toHaveLength(0)            // = the process died before the caller's hold write
    expect((await ledger(x.d)).purchased).toBe(before.purchased)
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)   // redelivery
    await expectHeldNotLive(x, pid, before)
  }, T)

  it('LIC-6 · PAY-9 preserved: a payment fully refunded before settlement is refused as such (capture-after-refund), never held as a sale, no units', async () => {
    const x = await liveWithPendingAddon('l6p9')
    const before = await ledger(x.d)
    await cancel(x.d)
    const pid = `pay_lic6_p9_${P}`
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'refund.processed', payload: {
      refund: { entity: { id: `rfnd_lic6_${P}`, payment_id: pid, amount: x.rz.amount, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
      payment: { entity: { id: pid, order_id: x.rz.id, amount: x.rz.amount, currency: 'INR', status: 'captured', notes: [] } } } })
    const sig = crypto.createHmac('sha256', 'whsec_lic6_test_only').update(body).digest('hex')
    expect((await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status).toBe(200)
    expect(await webhook({ id: pid, order_id: x.rz.id, amount: x.rz.amount })).toBe(200)
    const o = (await doc(`licenseOrders/${x.addId}`))!
    expect(o.status).not.toBe('paid')
    expect((await ledger(x.d)).purchased).toBe(before.purchased)
    expect(h.refundCalls).toBe(0)
  }, T)
})
