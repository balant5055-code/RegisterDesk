// F-03 — a pre-publish CAPACITY add-on (`add_{draftId}_n`, priced against the draft's paid coverage) whose
// payment is captured after the event went live is never reported as applied while the live limit stays
// unchanged. Proved on REAL Firestore through the REAL routes (purchase, publish, checkout/confirm, the
// Razorpay webhook) and the REAL recovery sweep:
//
//   • live event + captured capacity add-on (webhook / confirm / sweep) ⇒ order failed
//     'capacity_after_publish', THE hold failedRefunds/license_hold_{orderId} (reason
//     'addon_capacity_after_publish') written in the SAME transaction, add-on slot released, nothing granted
//     (events.totalCapacity, eventLicenses.capacity, service lines, history untouched);
//   • duplicate delivery, confirm → webhook, transient failure → retry: one hold, one answer;
//   • a different payment on the held order ⇒ its payment-keyed duplicate hold;
//   • publish vs settlement: settled first ⇒ the paid capacity is counted at publish (refused below it, or
//     PAYMENT_JUST_COMPLETED when it lands between publish's pre-read and its transaction); published first
//     ⇒ held; truly concurrent ⇒ one of those two, never "paid" with an unchanged live limit;
//   • unchanged: a draft add-on paid before publish, a post-publish cap_ purchase, services-only add-ons;
//   • Super Admin: listed in the Failed Refunds queue with its reason and live event, resolvable explicitly.
//
// Razorpay is an in-memory stub (`.env.local` holds LIVE keys — no request leaves the process); the refund
// stub throws, so any automatic refund would fail the suite. Isolated ids (pid-suffixed).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { Transaction } from 'firebase-admin/firestore'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const SECRET = 'rd_f03_secret'
const P = process.pid
const UID = `f03-org-${P}`
const SUPER = `f03-super-${P}`
const STATE = `system/serviceOrderSweep_f03_${P}`

const h = vi.hoisted(() => ({
  seq: 0,
  orders:   [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  captured: new Map<string, { amount: number }>(),
  catalog:  null as unknown,
  refundCalls: 0,
  /** transient failures: the next N calls throw once each */
  activateThrows: 0, resolveThrows: 0,
  /** freeze publish's coverage pre-reads at their first value and run `hook` right after it (a settlement landing in between) */
  freeze: null as null | { hook: () => Promise<void>; value?: unknown; inHook?: boolean },
  /** pause ONE transaction right after it reads `path` (deterministic interleaving) */
  pauseOnRead: null as null | { path: string; reached: () => void; release: Promise<void> },
}))

vi.mock('@/lib/events/eventTypeAvailabilityServer', async orig => ({
  ...(await orig<typeof import('@/lib/events/eventTypeAvailabilityServer')>()),
  getEventTypeAvailability: async () => ({ availability: Object.fromEntries((await import('@/lib/events/eventTypeAvailability')).EVENT_TYPE_IDS.map(t => [t, true])), unavailable: false }),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_f03', RAZORPAY_KEY_SECRET: 'rd_f03_secret',
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => {
        const order = { id: `order_f03_${++h.seq}`, amount: o.amount, currency: o.currency }
        h.orders.push(order)
        return order
      },
      fetchPayments: async (id: string) => {
        const c = h.captured.get(id)
        return { items: c ? [{ id: `pay_cap_${id}`, status: 'captured', amount: c.amount, currency: 'INR', order_id: id }] : [] }
      },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('F-03 suite: no automatic refund may be issued') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => ({ uid: `f03-org-${process.pid}`, email: null }),
}))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `f03-org-${process.pid}`, workspaceUid: `f03-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return {
    ...(await orig<typeof import('@/lib/team/workspace')>()),
    resolveWorkspaceUid: async () => ctx(),
    authorizeWorkspace:  async () => ({ ...ctx(), ok: true, status: 200, error: '' }),
  }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f03-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f03-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_f03_test_only' }))
vi.mock('@/lib/licensing/serviceAllowanceConfig', async () => {
  const { serviceSaleState, SERVICE_KINDS } = await import('@/lib/licensing/serviceAllowances')
  return {
    getServiceAllowancesConfig: async () => h.catalog,
    getServiceCatalog: async () => ({ config: h.catalog, state: Object.fromEntries(SERVICE_KINDS.map(k => [k, serviceSaleState((h.catalog as never)[k])])) }),
  }
})
vi.mock('@/lib/licensing/mediaAllowance', () => ({ mediaBasePhotoCap: async () => 0, MEDIA_UNLIMITED_MESSAGE: 'no cap' }))
vi.mock('@/lib/licensing/draftCoverage', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftCoverage')>()
  return { ...real, readDraftCoverage: async (...a: Parameters<typeof real.readDraftCoverage>) => {
    const f = h.freeze
    if (!f || f.inHook) return real.readDraftCoverage(...a)
    if (f.value === undefined) {
      f.value = await real.readDraftCoverage(...a)
      f.inHook = true
      try { await f.hook() } finally { f.inHook = false }
    }
    return f.value as Awaited<ReturnType<typeof real.readDraftCoverage>>
  } }
})
vi.mock('@/lib/licensing/draftCommerce', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftCommerce')>()
  return { ...real,
    activateAddonOrder: async (...a: Parameters<typeof real.activateAddonOrder>) => {
      if (h.activateThrows > 0) { h.activateThrows--; throw new Error('14 UNAVAILABLE: simulated transient Firestore failure') }
      return real.activateAddonOrder(...a)
    },
    resolveCapacityAfterPublishHold: async (...a: Parameters<typeof real.resolveCapacityAfterPublishHold>) => {
      if (h.resolveThrows > 0) { h.resolveThrows--; throw new Error('14 UNAVAILABLE: simulated failure after the hold commit') }
      return real.resolveCapacityAfterPublishHold(...a)
    },
  }
})

const WA = { enabled: true, unitPricePaise: 45, gstRatePercent: 18, minQuantity: 100, maxQuantity: 50_000, presets: [], onExhausted: 'block' as const }
const UNCONFIGURED = { enabled: false, unitPricePaise: null, gstRatePercent: null, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: null }

const sign = (orderId: string, paymentId: string) => crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex')
const req = (body: unknown, auth = 'Bearer test') => new NextRequest('http://localhost/api/test', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(body),
})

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
    registrationForm: { template: 'standard', fields: [
      { id: 'f0', label: 'Company', type: 'text', required: false, placeholder: '', helpText: '', options: [], linkedPassIds: [] }] },
    eventDetails: {
      info: { name: `F03 ${id}`, tagline: 'Capacity add-on', description: 'An event used to verify capacity add-ons paid after publication. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'F03 Events', email: 'f03@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('F-03 · capacity add-on paid after publication', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let capConfirm:  (r: NextRequest) => Promise<Response>
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  let readDraftCoverage: typeof import('@/lib/licensing/draftCoverage').readDraftCoverage
  const drafts = new Set<string>(), slugs = new Set<string>()
  let origGet: typeof Transaction.prototype.get

  const id = (s: string) => `f03-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const seed = async (d: string, extra: Record<string, unknown> = {}) => { drafts.add(d); await adminDb.doc(`users/${UID}/eventDrafts/${d}`).set(draftDoc(d, extra)) }
  const setDraftCapacity = (d: string, c: number) => adminDb.doc(`users/${UID}/eventDrafts/${d}`).set({ registrationCapacity: c }, { merge: true })

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string, paymentId = `pay_f03_${++h.seq}`) {
    h.payments.set(paymentId, { id: paymentId, order_id: order.id, amount: order.amount, currency: 'INR', status: 'captured' })
    const r = await json(await confirm(req({ eventId, ...(orderId ? { orderId } : {}), razorpay_order_id: order.id, razorpay_payment_id: paymentId, razorpay_signature: sign(order.id, paymentId) })))
    return { ...r, paymentId }
  }
  async function webhook(entity: { id: string; order_id: string; amount: number }) {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { status: 'captured', currency: 'INR', ...entity } } } })
    const sig = crypto.createHmac('sha256', 'whsec_f03_test_only').update(body).digest('hex')
    return POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }
  async function doPublish(d: string) {
    const r = await json(await publish(req({ draftId: d })))
    if (typeof r.body.slug === 'string') slugs.add(r.body.slug)
    return r
  }

  /** Paid activation at 500, then a CREATED capacity add-on 500 → 800 for the still-draft event. */
  async function draftWithPendingCapacityAddon(tag: string) {
    const d = id(tag); await seed(d)
    expect((await purchase(req({ eventId: d, capacity: 500 }))).status).toBe(200)
    expect((await confirmPay(h.orders[h.orders.length - 1], d)).status).toBe(200)
    const a = await json(await purchase(req({ eventId: d, capacity: 800 })))
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    const orderId = String(a.body.orderId)
    expect(orderId.startsWith(`add_${d}_`)).toBe(true)
    const rzp = h.orders[h.orders.length - 1]
    const o = (await doc(`licenseOrders/${orderId}`))!
    expect(o).toMatchObject({ purpose: 'addon', status: 'created', razorpayOrderId: rzp.id })
    expect((o.capacityChange as { capacity: number }).capacity).toBe(800)
    expect((await doc(`eventServiceAllowances/${d}`))?.pendingAddonOrderId).toBe(orderId)
    return { d, orderId, rzp }
  }
  /** …then published at 500 (the add-on still unpaid). */
  async function liveWithPendingCapacityAddon(tag: string) {
    const x = await draftWithPendingCapacityAddon(tag)
    const p = await doPublish(x.d)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const slug = String(p.body.slug)
    expect((await doc(`events/${slug}`))!.totalCapacity).toBe(500)
    return { ...x, slug }
  }

  const holdsForOrder = async (orderId: string) => (await adminDb.collection('failedRefunds').where('licenseOrderId', '==', orderId).get()).docs
  const historyFor = async (field: 'orderId' | 'eventId', v: string) => (await adminDb.collection('licenseHistory').where(field, '==', v).get()).docs.map(x => x.data())

  /** The F-03 held state, asserted in full. */
  async function expectHeld(x: { d: string; orderId: string; rzp: { id: string; amount: number }; slug: string }, paymentId: string) {
    const o = (await doc(`licenseOrders/${x.orderId}`))!
    expect(o.status).toBe('failed')
    expect(o.failReason).toBe('capacity_after_publish')
    expect(o.manualRefundHoldId).toBe(`license_hold_${x.orderId}`)
    expect(String(o.failDetail)).toContain(`live_event:${x.slug}`)
    expect(o.razorpayPaymentId ?? null).toBeNull()                       // never marked paid
    // exactly ONE order-level hold (a different payment's payment-keyed `license_dup_` hold is separate)
    const holds = (await holdsForOrder(x.orderId)).filter(d => !d.id.startsWith('license_dup_'))
    expect(holds).toHaveLength(1)
    expect(holds[0].id).toBe(`license_hold_${x.orderId}`)
    expect(holds[0].data()).toMatchObject({
      kind: 'license_remainder_hold', status: 'open', reason: 'addon_capacity_after_publish', failReason: 'capacity_after_publish',
      source: 'license', purpose: 'addon', currency: 'INR', orderId: x.rzp.id, licenseOrderId: x.orderId, paymentId,
      amountPaise: x.rzp.amount, eventId: x.d, eventSlug: x.slug, organizerUid: UID,
    })
    // nothing granted: live limit, licence, coverage, ledger, history
    expect((await doc(`events/${x.slug}`))!.totalCapacity).toBe(500)
    expect((await doc(`eventLicenses/${x.slug}`))!.capacity).toBe(500)
    expect((await readDraftCoverage(x.d, UID)).paidCapacity).toBe(500)
    const ledger = (await doc(`eventServiceAllowances/${x.d}`))!
    expect(ledger.pendingAddonOrderId ?? null).toBeNull()                // slot released
    expect((ledger.appliedOrders as Record<string, unknown> | undefined)?.[x.orderId]).toBeUndefined()
    expect(await historyFor('orderId', x.orderId)).toHaveLength(0)
    expect((await historyFor('eventId', x.slug)).filter(e => e.action === 'capacity_increased')).toHaveLength(0)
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
      for (const c of ['events', 'eventLicenses', 'registrationCounters', 'publishBaselines']) await adminDb.recursiveDelete(adminDb.doc(`${c}/${s}`)).catch(() => null)
      for (const o of (await adminDb.collection('licenseOrders').where('eventId', '==', s).get()).docs) await o.ref.delete()
    }
    for (const x of (await adminDb.collection('failedRefunds').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await x.ref.delete()
    await adminDb.doc(STATE).delete().catch(() => null)
    drafts.clear(); slugs.clear()
    h.orders.length = 0; h.payments.clear(); h.captured.clear(); h.refundCalls = 0
    h.catalog = { whatsapp: WA, certificates: UNCONFIGURED, media: UNCONFIGURED }
    h.activateThrows = 0; h.resolveThrows = 0; h.freeze = null; h.pauseOnRead = null
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    ;({ POST: pubPurchase } = await import('@/app/api/licensing/published/purchase/route'))
    ;({ POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route'))
    SW = await import('@/lib/licensing/serviceOrderSweep')
    ;({ readDraftCoverage } = await import('@/lib/licensing/draftCoverage'))
    // Deterministic interleaving: ONE armed transaction pauses right after it reads `pauseOnRead.path`.
    origGet = Transaction.prototype.get
    Transaction.prototype.get = async function (this: Transaction, ...a: unknown[]) {
      const r = await (origGet as (...x: unknown[]) => Promise<unknown>).apply(this, a)
      const g = h.pauseOnRead
      if (g && (a[0] as { path?: unknown })?.path === g.path) { h.pauseOnRead = null; g.reached(); await g.release }
      return r
    } as typeof Transaction.prototype.get
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  afterAll(async () => {
    if (origGet) Transaction.prototype.get = origGet
    await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null)
  }, T)
  beforeEach(wipe, T)

  // ═══ 1 / 8 · published first, then the webhook ═══════════════════════════════════════════════════
  it('1 · 8 · webhook: live event + captured capacity add-on ⇒ held atomically, nothing granted', async () => {
    const x = await liveWithPendingCapacityAddon('wh')
    const paymentId = `pay_f03_wh_${P}`
    const r = await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })
    expect(r.status).toBe(200)
    await expectHeld(x, paymentId)
    expect((await holdsForOrder(x.orderId))[0].data().detectedBy).toEqual(['webhook'])
  }, T)

  // ═══ 2 · checkout confirmation ═══════════════════════════════════════════════════════════════════
  it('2 · checkout/confirm: PAYMENT_HELD (409), held atomically; a retry is answered with the same hold', async () => {
    const x = await liveWithPendingCapacityAddon('cf')
    const r = await confirmPay(x.rzp, x.d, x.orderId)
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('PAYMENT_HELD')
    expect(String(r.body.error)).toContain('already live')
    await expectHeld(x, r.paymentId)
    expect((await holdsForOrder(x.orderId))[0].data().detectedBy).toEqual(['confirm'])
    const again = await confirmPay(x.rzp, x.d, x.orderId, r.paymentId)          // browser retry, same payment
    expect(again.status).toBe(409)
    expect(again.body.code).toBe('PAYMENT_HELD')                               // never "restart the payment"
    await expectHeld(x, r.paymentId)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', r.paymentId).get()).size).toBe(1)
  }, T)

  // ═══ 3 · recovery sweep ══════════════════════════════════════════════════════════════════════════
  it('3 · enforcing recovery sweep: held once; the next run changes nothing', async () => {
    const x = await liveWithPendingCapacityAddon('sw')
    h.captured.set(x.rzp.id, { amount: x.rzp.amount })
    const nowMs = Date.now() + 2 * 3_600_000                                   // past the 30-minute settle grace
    const r1 = await SW.sweepServiceOrders({ mode: 'enforce', nowMs, budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE } })
    expect(r1).toMatchObject({ applied: 0, held: 1, errors: 0, unresolved: 0 })
    await expectHeld(x, `pay_cap_${x.rzp.id}`)
    expect((await holdsForOrder(x.orderId))[0].data().detectedBy).toEqual(['sweep'])
    await adminDb.doc(STATE).delete()
    const r2 = await SW.sweepServiceOrders({ mode: 'enforce', nowMs, budgetMs: 120_000, scope: { organizerUid: UID, statePath: STATE } })
    expect(r2.applied).toBe(0); expect(r2.held).toBe(0); expect(r2.errors).toBe(0)
    await expectHeld(x, `pay_cap_${x.rzp.id}`)
  }, T)

  // ═══ 4 / 13 · duplicate delivery; a different payment ════════════════════════════════════════════
  it('4 · 13 · duplicate webhook ⇒ one hold; a DIFFERENT captured payment ⇒ its own duplicate hold, never granted', async () => {
    const x = await liveWithPendingCapacityAddon('dup')
    const p1 = `pay_f03_d1_${P}`, p2 = `pay_f03_d2_${P}`
    for (let i = 0; i < 3; i++) expect((await webhook({ id: p1, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    await expectHeld(x, p1)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', p1).get()).size).toBe(1)
    expect((await webhook({ id: p2, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    const dup = await doc(`failedRefunds/license_dup_${p2}`)
    expect(dup).toBeDefined()
    expect(dup).toMatchObject({ paymentId: p2 })
    expect((await webhook({ id: p2, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', p2).get()).size).toBe(1)
    await expectHeld(x, p1)                                                   // THE order hold still names p1
  }, T)

  // ═══ 5 · confirm then webhook ════════════════════════════════════════════════════════════════════
  it('5 · confirm then webhook for the same payment ⇒ one hold, no second record', async () => {
    const x = await liveWithPendingCapacityAddon('cfwh')
    const c = await confirmPay(x.rzp, x.d, x.orderId)
    expect(c.body.code).toBe('PAYMENT_HELD')
    expect((await webhook({ id: c.paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    await expectHeld(x, c.paymentId)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', c.paymentId).get()).size).toBe(1)
  }, T)

  // ═══ 6 · transient failures ══════════════════════════════════════════════════════════════════════
  it('6 · transient failure BEFORE the settlement commits ⇒ 500, nothing written; the redelivery holds once', async () => {
    const x = await liveWithPendingCapacityAddon('tr1')
    const paymentId = `pay_f03_t1_${P}`
    h.activateThrows = 1
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(500)
    expect((await doc(`licenseOrders/${x.orderId}`))!.status).toBe('created')
    expect(await holdsForOrder(x.orderId)).toHaveLength(0)
    expect((await doc(`eventServiceAllowances/${x.d}`))!.pendingAddonOrderId).toBe(x.orderId)
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    await expectHeld(x, paymentId)
  }, T)
  it('6b · failure AFTER the atomic hold commit ⇒ 500; the order and hold already agree; the redelivery is a 200 replay', async () => {
    const x = await liveWithPendingCapacityAddon('tr2')
    const paymentId = `pay_f03_t2_${P}`
    h.resolveThrows = 1
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(500)
    await expectHeld(x, paymentId)                                            // already consistent
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    await expectHeld(x, paymentId)
  }, T)

  // ═══ 7 / 10 · settlement before publication ══════════════════════════════════════════════════════
  it('7 · 10 · add-on paid BEFORE publish (normal draft add-on) ⇒ applied; publish counts it (refused below, live at 800)', async () => {
    const x = await draftWithPendingCapacityAddon('pre')
    const c = await confirmPay(x.rzp, x.d, x.orderId)
    expect(c.status).toBe(200)
    expect((await doc(`licenseOrders/${x.orderId}`))!.status).toBe('paid')
    expect((await readDraftCoverage(x.d, UID)).paidCapacity).toBe(800)
    expect(await holdsForOrder(x.orderId)).toHaveLength(0)
    const below = await doPublish(x.d)
    expect(below.status).toBe(409)
    expect(below.body.reason).toBe('CAPACITY_BELOW_PAID')
    await setDraftCapacity(x.d, 800)
    const p = await doPublish(x.d)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    expect((await doc(`events/${p.body.slug}`))!.totalCapacity).toBe(800)
    expect((await doc(`eventLicenses/${p.body.slug}`))!.capacity).toBe(800)
  }, T)

  it('7b · settlement lands BETWEEN publish’s coverage pre-read and its transaction ⇒ PAYMENT_JUST_COMPLETED, no event; republish counts it', async () => {
    const x = await draftWithPendingCapacityAddon('mid')
    let paid: Awaited<ReturnType<typeof confirmPay>> | null = null
    h.freeze = { hook: async () => { paid = await confirmPay(x.rzp, x.d, x.orderId) } }
    const r = await doPublish(x.d)
    h.freeze = null
    expect(paid!.status).toBe(200)                                            // settled as a DRAFT add-on (no live event yet)
    expect(r.status).toBe(409)
    expect(r.body.reason ?? r.body.code ?? r.body.error).toBeTruthy()
    expect(String(r.body.error)).toContain('just completed')
    expect((await adminDb.collection('events').where('draftId', '==', x.d).get()).empty).toBe(true)
    expect((await doc(`users/${UID}/eventDrafts/${x.d}`))!.status).toBe('draft')
    await setDraftCapacity(x.d, 800)
    const p = await doPublish(x.d)
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    expect((await doc(`events/${p.body.slug}`))!.totalCapacity).toBe(800)
  }, T)

  // ═══ 9 · concurrent publication and settlement ══════════════════════════════════════════════════
  /** The only two acceptable end states (A: settled first, counted at publish; B: published first, held). */
  async function expectSafeOutcome(x: { d: string; orderId: string; rzp: { id: string; amount: number } }) {
    const o = (await doc(`licenseOrders/${x.orderId}`))!
    const live = (await adminDb.collection('events').where('draftId', '==', x.d).get()).docs
    for (const e of live) slugs.add(e.id)
    if (o.status === 'paid') {
      // A — never a live event below the paid 800
      for (const e of live) expect(e.get('totalCapacity')).toBeGreaterThanOrEqual(800)
      expect(await holdsForOrder(x.orderId)).toHaveLength(0)
      if (live.length === 0) {
        await setDraftCapacity(x.d, 800)
        const p = await doPublish(x.d)
        expect(p.status, JSON.stringify(p.body)).toBe(200)
        expect((await doc(`events/${p.body.slug}`))!.totalCapacity).toBe(800)
      }
      return 'A' as const
    }
    // B — published at 500 and the payment held
    expect(live).toHaveLength(1)
    await expectHeld({ ...x, slug: live[0].id }, String((await holdsForOrder(x.orderId))[0]?.get('paymentId')))
    return 'B' as const
  }

  it('9 · deterministic interleave: settlement paused INSIDE its transaction (ledger read) while publish runs ⇒ A or B, never paid-but-unapplied', async () => {
    const x = await draftWithPendingCapacityAddon('ilv')
    let reached!: () => void
    const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void
    const releaseP = new Promise<void>(r => { release = r })
    h.pauseOnRead = { path: `eventServiceAllowances/${x.d}`, reached, release: releaseP }
    const paymentId = `pay_f03_ilv_${P}`
    const settling = webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })
    await reachedP                                                            // the settlement holds its reads, uncommitted
    const publishing = doPublish(x.d)
    const first = await Promise.race([publishing.then(() => 'publish' as const), new Promise<'timeout'>(r => setTimeout(() => r('timeout'), 6_000))])
    release()
    const [s, p] = await Promise.all([settling, publishing])
    expect(s.status).toBe(200)
    expect([200, 409]).toContain(p.status)
    const outcome = await expectSafeOutcome(x)
    console.info(`[F-03 interleave] publish ${first === 'publish' ? 'committed while the settlement was paused' : 'waited on the settlement'} · publish ${p.status} ${String(p.body.reason ?? '')} · outcome ${outcome}`)
  }, T)

  it('9c · deterministic interleave, publish FIRST: settlement transaction already open (order read) when publish commits ⇒ it re-runs, finds the live event, holds (B)', async () => {
    const x = await draftWithPendingCapacityAddon('ilvb')
    let reached!: () => void
    const reachedP = new Promise<void>(r => { reached = r })
    let release!: () => void
    const releaseP = new Promise<void>(r => { release = r })
    h.pauseOnRead = { path: `licenseOrders/${x.orderId}`, reached, release: releaseP }
    const paymentId = `pay_f03_ilvb_${P}`
    const settling = webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })
    await reachedP                                                            // settlement has read the order, nothing else yet
    const p = await doPublish(x.d)                                            // commits while the settlement is open
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    release()
    expect((await settling).status).toBe(200)
    expect(await expectSafeOutcome(x)).toBe('B')
    await expectHeld({ ...x, slug: String(p.body.slug) }, paymentId)
  }, T)

  it('9b · truly concurrent publish + webhook (3 rounds) ⇒ every round ends A or B', async () => {
    const outcomes: string[] = []
    for (let i = 0; i < 3; i++) {
      const x = await draftWithPendingCapacityAddon(`cc${i}`)
      const paymentId = `pay_f03_cc${i}_${P}`
      const [s, p] = await Promise.all([webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount }), doPublish(x.d)])
      expect(s.status).toBe(200)
      expect([200, 409]).toContain(p.status)
      outcomes.push(`${await expectSafeOutcome(x)}:${p.status}`)
    }
    console.info(`[F-03 concurrent] ${outcomes.join(' ')}`)
  }, T)

  // ═══ 11 · post-publication cap_ purchase unchanged; 14 · the released slot ═════════════════════════
  it('11 · 14 · after the hold: cap_ 500→900 applies live; a services-only add-on is not blocked by the released slot', async () => {
    const x = await liveWithPendingCapacityAddon('cap')
    const paymentId = `pay_f03_cap_${P}`
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    await expectHeld(x, paymentId)
    // the organizer's legitimate route to more live capacity
    const q = await json(await pubPurchase(req({ eventId: x.d, capacity: 900 })))
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    const capOrderId = String(q.body.orderId)
    expect(capOrderId.startsWith('cap_')).toBe(true)
    const rz = h.orders[h.orders.length - 1]
    const cp = `pay_f03_capc_${P}`
    h.payments.set(cp, { id: cp, order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'captured' })
    const cc = await json(await capConfirm(req({ eventId: x.d, orderId: capOrderId, razorpay_order_id: rz.id, razorpay_payment_id: cp, razorpay_signature: sign(rz.id, cp) })))
    expect(cc.status, JSON.stringify(cc.body)).toBe(200)
    expect((await doc(`events/${x.slug}`))!.totalCapacity).toBe(900)
    expect((await doc(`eventLicenses/${x.slug}`))!.capacity).toBe(900)
    // services-only add-on on the live event (S-08 path itself is untouched): opens and applies
    const sv = await json(await pubPurchase(req({ eventId: x.d, services: { whatsapp: 500 } })))
    expect(sv.status, JSON.stringify(sv.body)).toBe(200)
    const svOrder = String(sv.body.orderId)
    expect(svOrder.startsWith(`add_${x.d}_`)).toBe(true)
    expect((await doc(`licenseOrders/${svOrder}`))!.capacityChange ?? null).toBeNull()
    const sp = await confirmPay(h.orders[h.orders.length - 1], x.d, svOrder)
    expect(sp.status, JSON.stringify(sp.body)).toBe(200)
    expect((await doc(`licenseOrders/${svOrder}`))!.status).toBe('paid')
    expect(((await doc(`eventServiceAllowances/${x.d}`))!.whatsapp as { purchased: number }).purchased).toBe(500)
    expect((await doc(`events/${x.slug}`))!.totalCapacity).toBe(900)
    await expectHeldHoldOnly(x.orderId, paymentId)
  }, T)
  const expectHeldHoldOnly = async (orderId: string, paymentId: string) => {
    const holds = await holdsForOrder(orderId)
    expect(holds).toHaveLength(1)
    expect(holds[0].data()).toMatchObject({ status: 'open', paymentId, reason: 'addon_capacity_after_publish' })
  }

  // ═══ 12 · Super Admin visibility and an explicit decision ═══════════════════════════════════════
  it('12 · Super Admin: listed as an open Failed Refund with its reason and live event; counted; resolvable; a later replay grants nothing', async () => {
    const x = await liveWithPendingCapacityAddon('sa')
    const paymentId = `pay_f03_sa_${P}`
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    const holdId = `license_hold_${x.orderId}`
    const { GET } = await import('@/app/api/admin/failed-refunds/route')
    expect((await GET(new NextRequest('http://localhost/api/admin/failed-refunds?status=open', { headers: { authorization: 'Bearer test' } }))).status).toBe(403)
    let found: Record<string, unknown> | undefined
    let openCount = 0
    for (let page = 1; page < 50 && !found; page++) {
      const res = await GET(new NextRequest(`http://localhost/api/admin/failed-refunds?status=open&pageSize=50&page=${page}`, { headers: { authorization: 'Bearer super' } }))
      expect(res.status).toBe(200)
      const body = await res.json() as { refunds?: Array<Record<string, unknown>>; items?: Array<Record<string, unknown>>; stats: { openCount: number } }
      openCount = body.stats.openCount
      const rows = body.refunds ?? body.items ?? (Object.values(body).find(v => Array.isArray(v)) as Array<Record<string, unknown>> | undefined) ?? []
      found = rows.find(r => r.id === holdId)
      if (!rows.length) break
    }
    expect(found).toMatchObject({ id: holdId, status: 'open', kind: 'failed_refund', reason: 'addon_capacity_after_publish', paymentId, amountPaise: x.rzp.amount, eventSlug: x.slug, orderId: x.rzp.id, organizerUid: UID })
    expect(openCount).toBeGreaterThanOrEqual(1)
    // the operations-health "open failed refunds" count is the same query
    expect((await adminDb.collection('failedRefunds').where('status', '==', 'open').where('licenseOrderId', '==', x.orderId).get()).size).toBe(1)
    // explicit Super Admin decision (no money moves here)
    const { PATCH } = await import('@/app/api/admin/failed-refunds/[id]/route')
    const res = await PATCH(new NextRequest(`http://localhost/api/admin/failed-refunds/${holdId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', authorization: 'Bearer super' },
      body: JSON.stringify({ action: 'resolved', reason: 'Refunded manually after review (F-03 test).' }),
    }), { params: Promise.resolve({ id: holdId }) })
    expect(res.status).toBe(200)
    expect((await doc(`failedRefunds/${holdId}`))!.status).toBe('resolved')
    // a late redelivery after the decision: no grant, no new hold, order unchanged
    expect((await webhook({ id: paymentId, order_id: x.rzp.id, amount: x.rzp.amount })).status).toBe(200)
    expect((await doc(`failedRefunds/${holdId}`))!.status).toBe('resolved')
    expect(await holdsForOrder(x.orderId)).toHaveLength(1)
    expect((await adminDb.collection('failedRefunds').where('paymentId', '==', paymentId).get()).size).toBe(1)
    expect((await doc(`licenseOrders/${x.orderId}`))).toMatchObject({ status: 'failed', failReason: 'capacity_after_publish' })
    expect((await doc(`events/${x.slug}`))!.totalCapacity).toBe(500)
    expect(h.refundCalls).toBe(0)
  }, T)
})
