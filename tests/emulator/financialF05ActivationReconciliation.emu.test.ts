// F-05 + F-05b — on REAL Firestore (a PRIVATE emulator namespace) through the REAL routes; Razorpay is an in-memory stub.
//
// F-05: a CAPTURED activation payment (`lic_<draftId>`) whose `payment.captured` was missed used to stay unsettled for
// ever. The service-order sweep now walks activation orders and REPORTS what the webhook's settlement would do —
// writing nothing, in either mode. Proved: detection (and Phase 0), no financial write in report or enforce runs,
// authorised / unknown / timeout ⇒ nothing proposed, mismatches ⇒ review, webhook / confirm + sweep ⇒ one activation,
// concurrent runs, failed / expired / superseded late captures, and the capacity / add-on result unchanged.
//
// F-05b: deleting a draft with a pending checkout used to leave a payable `created` order that a late capture ACTIVATED
// (a licence for a deleted draft). DELETE now supersedes it in the transaction that removes the draft. Proved: archive
// + deletion record, late and duplicate captures ⇒ one superseded_paid hold, both race orders and true concurrency,
// no activation through purchase / confirm / self-heal / the activation itself; publish supersession and the F-04
// orphan backstop unchanged. Its refund stub throws, so any automatic refund fails the suite.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { withPublishAgreement } from '../helpers/publishAgreement'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const SECRET = 'rd_orph_secret'
const P = process.pid
const UID = `f05r-org-${P}`
const SUPER = `f05r-super-${P}`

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
  /** F-05 — the payments Razorpay holds per order (orders.fetchPayments), and that call's behaviour per call. */
  orderPayments: new Map<string, Array<Record<string, unknown>>>(),
  fetchPaymentsPlan: [] as string[],
  /** F-05b — runs once, inside activateLicenseOrder, before its transaction (a deterministic interleaving). */
  beforeActivate: null as null | (() => Promise<void>),
  /** F-05b follow-up — runs once, before holdSupersededPayment (the order changes under the hold transaction). */
  beforeSupersededHold: null as null | (() => Promise<void>),
  /** Monitoring calls (captureFinancialError) — the report's visibility. */
  fin: [] as Array<Record<string, unknown>>,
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
        const order = { id: `order_f05r_${++h.seq}`, amount: o.amount, currency: o.currency, receipt: o.receipt, notes: o.notes }
        h.orders.push(order); return order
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
      fetchPayments: async (orderId: string) => {
        const mode = h.fetchPaymentsPlan.shift() ?? 'ok'
        const items = h.orderPayments.get(orderId) ?? []
        if (mode === 'throw') throw new Error('simulated Razorpay outage')
        if (mode === 'unusable') return { entity: 'collection' }
        if (mode === 'malformed') return { items: [{ id: 'pay_x', status: 'captured' }] }
        if (mode === 'foreign') return { items: items.map(p => ({ ...p, order_id: 'order_someone_else' })) }
        if (mode === 'hang') await new Promise(r => setTimeout(r, 1_000))
        return { entity: 'collection', count: items.length, items }
      },
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('orphan suite: no refund may be issued') },
      fetchMultipleRefund: async (pid: string) => ({ entity: 'collection', count: (h.gatewayRefunds.get(pid) ?? []).length, items: h.gatewayRefunds.get(pid) ?? [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `f05r-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: `f05r-org-${process.pid}`, workspaceUid: `f05r-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx(), authorizeWorkspace: async () => ({ ...ctx(), ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f05r-super-${process.pid}` : null),
  resolveSuperAdminUid: async (hdr: string | null) => (hdr === 'Bearer super' ? `f05r-super-${process.pid}` : null),
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: (e: unknown, ctx?: Record<string, unknown>) => { h.fin.push({ e: typeof e === 'string' ? e : String(e), ...(ctx ?? {}) }) }, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_orph_test_only', CRON_SECRET: 'cron_f05r_test_only' }))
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
  }, holdSupersededPayment: async (...a: Parameters<typeof real.holdSupersededPayment>) => {
    if (h.beforeSupersededHold) { const f = h.beforeSupersededHold; h.beforeSupersededHold = null; await f() }
    return real.holdSupersededPayment(...a)
  } }
})
vi.mock('@/lib/licensing/finalizeLicensePurchase', async orig => {
  const real = await orig<typeof import('@/lib/licensing/finalizeLicensePurchase')>()
  return { ...real, activateLicenseOrder: async (...a: Parameters<typeof real.activateLicenseOrder>) => {
    if (h.beforeActivate) { const f = h.beforeActivate; h.beforeActivate = null; await f() }
    return real.activateLicenseOrder(...a)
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
      info: { name: `F05R ${id}`, tagline: 'Orphan', description: 'An event used to verify the orphaned-payment backstop end to end. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '09:00', endDate: '2099-12-31', endTime: '17:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'BIEC', address: 'Tumkur Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'F05R Events', email: 'orph@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 500,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('F-05 / F-05b · activation-order reconciliation (report-only) and draft-deletion protection', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm:  (r: NextRequest) => Promise<Response>
  let publish:  (r: NextRequest) => Promise<Response>
  let pubPurchase: (r: NextRequest) => Promise<Response>
  let transition: typeof import('@/lib/events/lifecycle').applyLifecycleTransition
  const drafts = new Set<string>(), slugs = new Set<string>(), payments = new Set<string>()
  const id = (s: string) => `f05r-${s}-${P}`
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown> })
  const doc = async (p: string) => (await adminDb.doc(p).get()).data() as Record<string, unknown> | undefined
  const lastRzp = () => h.orders[h.orders.length - 1]
  const pay = (tag: string) => { const p = `pay_f05r_${tag}_${P}`; payments.add(p); return p }

  async function confirmPay(order: { id: string; amount: number }, eventId: string, orderId?: string) {
    const paymentId = `pay_f05r_c${++h.seq}_${P}`; payments.add(paymentId)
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

  const reviewOf = (pid: string) => doc(`failedRefunds/license_review_${pid}`)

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
    h.failRecord = 0; h.failAttach = 0; h.afterPreCheck = null; h.preChecks = 0
    h.orderPayments.clear(); h.fetchPaymentsPlan = []; h.beforeActivate = null; h.beforeSupersededHold = null; h.fin.length = 0
    await adminDb.doc(`system/f05rSweep_${P}`).delete().catch(() => null)
    await adminDb.doc(`system/f05rSweep_${P}_activation`).delete().catch(() => null)
    for (const x of (await adminDb.collection('licenceActivationRecovery').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
    for (const x of (await adminDb.collection('teamAuditLogs').where('organizerUid', '==', UID).get()).docs) await x.ref.delete()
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
    await adminDb.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true }, { merge: true })
  }, T)
  beforeEach(wipe, T)
  afterAll(async () => { await wipe(); await adminDb.doc(`users/${UID}`).delete().catch(() => null) }, T)

  // ═══ F-05 / F-05b helpers ═══════════════════════════════════════════════════════════════════════════════
  const STATE = `system/f05rSweep_${P}`
  const guard = () => { if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('runs global sweep code: private namespace only') }
  async function checkout(tag: string, cap = 500) {
    const d = id(tag); await seed(d, { registrationCapacity: cap })
    const p = await json(await purchase(req({ eventId: d, capacity: cap })))
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const rz = lastRzp()
    expect((await doc(`licenseOrders/lic_${d}`))?.razorpayOrderId).toBe(rz.id)
    return { d, rz }
  }
  /** Razorpay holds a payment on the order (gateway truth only — RegisterDesk is told nothing). */
  function gatewayPay(rz: { id: string; amount: number }, tag: string, o: { status?: string; amount?: number; currency?: string } = {}) {
    const pid = pay(tag)
    const p = { id: pid, entity: 'payment', order_id: rz.id, amount: o.amount ?? rz.amount, currency: o.currency ?? 'INR', status: o.status ?? 'captured' }
    h.payments.set(pid, p); h.orderPayments.set(rz.id, [...(h.orderPayments.get(rz.id) ?? []), p])
    return pid
  }
  type Sweep = Awaited<ReturnType<typeof import('@/lib/licensing/serviceOrderSweep').sweepServiceOrders>>
  const sweep = async (mode: 'report' | 'enforce' = 'report', extra: Record<string, unknown> = {}): Promise<Sweep> => {
    guard()
    const { sweepServiceOrders } = await import('@/lib/licensing/serviceOrderSweep')
    return sweepServiceOrders({ mode, scope: { organizerUid: UID, statePath: STATE }, activationGraceMs: 0, ...extra })
  }
  const act = (r: Sweep) => r.activation!
  const del = async (d: string) => {
    const { DELETE } = await import('@/app/api/organizer/drafts/[draftId]/route')
    return json(await DELETE(new NextRequest(`http://localhost/api/organizer/drafts/${d}`, { method: 'DELETE', headers: { Authorization: 'Bearer test' } }), { params: Promise.resolve({ draftId: d }) }))
  }
  const confirmWith = async (d: string, rz: { id: string }, pid: string) =>
    json(await confirm(req({ eventId: d, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) })))
  const history = async () => (await adminDb.collection('licenseHistory').where('organizerUid', '==', UID).get()).size
  const holds = async () => (await adminDb.collection('failedRefunds').where('organizerUid', '==', UID).get()).docs
    .map(x => `${x.id}|${x.get('kind') ?? ''}|${x.get('reason') ?? ''}|${x.get('status') ?? ''}|${x.get('paymentId') ?? ''}`).sort()
  const archiveId = (d: string, rzpId: string) => `lic_${d}__sup_${rzpId}`
  /** Every financial record the sweep could wrongly write, serialized (licence orders, holds and reviews, licence
   *  history, entitlement ledger, draft, suspicious payments, reconciliation cases, licences). */
  async function financialState(d: string) {
    const all = async (q: FirebaseFirestore.Query) => (await q.get()).docs.map(x => [x.id, x.data()] as const).sort((a, b) => (a[0] < b[0] ? -1 : 1))
    return JSON.stringify({
      orders: await all(adminDb.collection('licenseOrders').where('organizerUid', '==', UID)),
      holds: await all(adminDb.collection('failedRefunds').where('organizerUid', '==', UID)),
      history: await all(adminDb.collection('licenseHistory').where('organizerUid', '==', UID)),
      ledger: (await doc(`eventServiceAllowances/${d}`)) ?? null,
      draft: (await doc(`users/${UID}/eventDrafts/${d}`)) ?? null,
      suspicious: await all(adminDb.collection('suspiciousPayments').where('entityId', '==', d)),
      cases: await all(adminDb.collection('paymentReconciliationCases').where('organizerUid', '==', UID)),
      licences: await all(adminDb.collection('eventLicenses').where('organizerUid', '==', UID)),
    })
  }
  const outcomesOf = (r: Sweep) => Object.fromEntries(Object.entries(act(r).outcomes).filter(([, n]) => n > 0))

  // ═══ F-05 · activation-order reconciliation (REPORT-ONLY) ═══════════════════════════════════════════════════
  describe('F-05 · activation orders in the service-order sweep — report only', () => {
    it('1 · a CAPTURED activation payment with no webhook is detected and reported with its proposed outcome; Phase 0 lists the order', async () => {
      const { d, rz } = await checkout('t1')
      const pid = gatewayPay(rz, 't1')
      const r = await sweep('report')
      expect(act(r)).toMatchObject({ mode: 'report', checked: 1, captured: 1, unresolved: 0, errors: 0, waitingAuthorized: 0 })
      expect(outcomesOf(r)).toEqual({ would_attempt_activation: 1 })
      expect(act(r).proposed).toEqual([{ orderId: `lic_${d}`, razorpayOrderId: rz.id, paymentId: pid, detail: `would_attempt_activation:created:${rz.amount}:INR` }])
      expect(h.fin.filter(f => f.e === 'activation_capture_unsettled' && f.paymentId === pid)).toHaveLength(1)
      // the capacity / add-on part of the run saw nothing (its counters are separate)
      expect([r.checked, r.applied, r.held, r.planned.length]).toEqual([0, 0, 0, 0])
      const { reportActivationOrders } = await import('@/lib/reports/financialPhase0')
      const p0 = await reportActivationOrders(adminDb, { docIdPrefix: `lic_${d}`, olderThanHours: 0 })
      expect(p0.report).toBe('activationOrders')
      expect(p0.rows.map(x => [x.orderId, x.purpose, x.razorpayOrderId, x.evidence])).toEqual([[`lic_${d}`, 'purchase', rz.id, 'gateway_status_unknown']])
      // grace window: a fresh order is left to the confirm and the webhook
      const fresh = await sweep('report', { activationGraceMs: 30 * 60_000 })
      expect(act(fresh).checked).toBe(0)
    }, T)

    it('2 · report mode — and an ENFORCING run — writes no financial state at all; the order stays created', async () => {
      const { d, rz } = await checkout('t2')
      gatewayPay(rz, 't2')
      const before = await financialState(d)
      await sweep('report')
      expect(await financialState(d)).toBe(before)
      const enforce = await sweep('enforce')
      expect(enforce.skipped).toBeNull()
      expect(outcomesOf(enforce)).toEqual({ would_attempt_activation: 1 })
      expect(await financialState(d)).toBe(before)
      expect((await doc(`licenseOrders/lic_${d}`))?.status).toBe('created')
      expect(await history()).toBe(0)
    }, T)

    it('3 · authorized-but-not-captured ⇒ waiting, nothing proposed, nothing written', async () => {
      const { d, rz } = await checkout('t3')
      gatewayPay(rz, 't3', { status: 'authorized' })
      const before = await financialState(d)
      const r = await sweep('report')
      expect(act(r)).toMatchObject({ checked: 1, captured: 0, waitingAuthorized: 1, unpaid: 0 })
      expect(act(r).proposed).toEqual([])
      expect(await financialState(d)).toBe(before)
      // a failed payment alone is "unpaid", never proposed
      h.orderPayments.set(rz.id, [{ id: 'pay_failed_x', order_id: rz.id, amount: rz.amount, currency: 'INR', status: 'failed' }])
      expect(act(await sweep('report'))).toMatchObject({ captured: 0, unpaid: 1 })
    }, T)

    it('4 · an UNKNOWN gateway answer (outage, malformed item, another order\'s payment, timeout) ⇒ unresolved and reported; no financial write', async () => {
      const { d, rz } = await checkout('t4')
      gatewayPay(rz, 't4')
      const before = await financialState(d)
      for (const [plan, why] of [['throw', 'lookup_failed'], ['malformed', 'malformed_payment'], ['foreign', 'payment_order_mismatch'], ['unusable', 'unusable_response']] as const) {
        h.fetchPaymentsPlan = [plan]
        const r = await sweep('report')
        expect(act(r)).toMatchObject({ checked: 1, captured: 0, unresolved: 1 })
        expect(act(r).unresolvedEntries).toEqual([{ orderId: `lic_${d}`, razorpayOrderId: rz.id, detail: why }])
        expect(act(r).proposed).toEqual([])
      }
      h.fetchPaymentsPlan = ['hang']
      const t = await sweep('report', { lookupTimeoutMs: 100 })
      expect(act(t)).toMatchObject({ unresolved: 1, lookupTimeouts: 1 })
      expect(act(t).unresolvedEntries[0].detail).toBe('lookup_timeout')
      expect(h.fin.filter(f => f.e === 'activation_order_sweep_unresolved')).toHaveLength(5)
      expect(await financialState(d)).toBe(before)
    }, T)

    it('5 · amount, currency and order-identity mismatches are reported for review — and the webhook holds them, never activates', async () => {
      const a = await checkout('t5a')
      const pa = gatewayPay(a.rz, 't5a', { amount: a.rz.amount - 100 })
      const c = await checkout('t5c')
      gatewayPay(c.rz, 't5c', { currency: 'USD' })
      // a licence order whose document id does not belong to its event (identity cannot be trusted)
      const x = await checkout('t5x')
      const bogus = `lic_${x.d}_copy`
      await adminDb.doc(`licenseOrders/${bogus}`).set({ ...(await doc(`licenseOrders/lic_${x.d}`)), orderId: bogus, razorpayOrderId: `order_f05r_bogus_${P}` })
      gatewayPay({ id: `order_f05r_bogus_${P}`, amount: x.rz.amount }, 't5x')
      const r = await sweep('report')
      const by = Object.fromEntries(act(r).proposed.map(e => [e.orderId, e.detail.split(':')[0]]))
      expect(by).toEqual({ [`lic_${a.d}`]: 'would_hold_mismatch', [`lic_${c.d}`]: 'would_hold_mismatch', [bogus]: 'review_order_identity' })
      expect(await history()).toBe(0)
      // the webhook path for the amount mismatch: payment-keyed review, nothing activated
      expect(await webhook({ id: pa, order_id: a.rz.id, amount: a.rz.amount - 100 })).toBe(200)
      expect((await reviewOf(pa))?.reason).toBe('amount_mismatch')
      expect((await doc(`licenseOrders/lic_${a.d}`))?.status).toBe('created')
      expect(await history()).toBe(0)
    }, T)

    it('6 · webhook and sweep — sequential and concurrent — activate exactly once', async () => {
      const { d, rz } = await checkout('t6')
      const pid = gatewayPay(rz, 't6')
      expect(outcomesOf(await sweep('report'))).toEqual({ would_attempt_activation: 1 })
      const [s1, w, s2] = await Promise.all([sweep('enforce'), webhook({ id: pid, order_id: rz.id, amount: rz.amount }), sweep('report')])
      expect(w).toBe(200)
      void s1; void s2
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)   // a redelivery
      const lic = (await doc(`licenseOrders/lic_${d}`))!
      expect([lic.status, lic.razorpayPaymentId]).toEqual(['paid', pid])
      expect(await history()).toBe(1)
      expect(await holds()).toEqual([])
      const after = await sweep('report')
      expect(act(after).checked).toBe(0)                 // a paid order is no longer a candidate
      expect(await history()).toBe(1)
    }, T)

    it('7 · browser confirm and sweep — concurrent — activate exactly once', async () => {
      const { d, rz } = await checkout('t7')
      const pid = gatewayPay(rz, 't7')
      const [c] = await Promise.all([confirmWith(d, rz, pid), sweep('enforce'), sweep('report')])
      expect(c.status, JSON.stringify(c.body)).toBe(200)
      const again = await confirmWith(d, rz, pid)
      expect(again.status).toBe(200)
      expect((await doc(`licenseOrders/lic_${d}`))?.status).toBe('paid')
      expect(await history()).toBe(1)
      expect(act(await sweep('report')).checked).toBe(0)
    }, T)

    it('8 · duplicate and concurrent sweep runs: identical reports, one lease, no financial write', async () => {
      const { d, rz } = await checkout('t8')
      gatewayPay(rz, 't8')
      const before = await financialState(d)
      const runs = await Promise.all([sweep('report'), sweep('report'), sweep('enforce'), sweep('enforce'), sweep('enforce')])
      const reports = runs.filter(x => x.skipped === null)
      for (const x of reports) expect(act(x).proposed.map(e => e.detail)).toEqual([`would_attempt_activation:created:${rz.amount}:INR`])
      const seq = [await sweep('report'), await sweep('report')]
      expect(seq.map(x => outcomesOf(x))).toEqual([{ would_attempt_activation: 1 }, { would_attempt_activation: 1 }])
      expect(await financialState(d)).toBe(before)
      expect((await doc(STATE))?.lease ?? null).toBeNull()     // every lease released
      // another run's LIVE lease: an enforcing run does nothing at all; a report run (no lease) still reports
      await adminDb.doc(STATE).set({ lease: { runId: 'another-run', expiresAtMs: Date.now() + 60_000 } }, { merge: true })
      const blocked = await sweep('enforce')
      expect([blocked.skipped, blocked.activation]).toEqual(['overlap', undefined])
      expect(outcomesOf(await sweep('report'))).toEqual({ would_attempt_activation: 1 })
      expect((await doc(STATE))?.lease?.runId).toBe('another-run')
      expect(await financialState(d)).toBe(before)
    }, T)

    it('9 · late captures on FAILED, EXPIRED and SUPERSEDED orders: reported for a hold, never activation; outside the watch window: not looked up', async () => {
      const f = await checkout('t9f')
      gatewayPay(f.rz, 't9f')
      await adminDb.doc(`licenseOrders/lic_${f.d}`).update({ status: 'failed' })
      const e = await checkout('t9e')
      gatewayPay(e.rz, 't9e')
      await adminDb.doc(`licenseOrders/lic_${e.d}`).update({ status: 'expired' })
      // superseded by a NEW checkout (purchase archives the replaced order)
      const s = await checkout('t9s')
      expect((await purchase(req({ eventId: s.d, capacity: 800 }))).status).toBe(200)
      expect((await doc(`licenseOrders/${archiveId(s.d, s.rz.id)}`))?.failReason).toBe('superseded')
      const ps = gatewayPay(s.rz, 't9s')                    // the replaced checkout is paid LATE
      // outside the watch window
      const old = await checkout('t9o')
      gatewayPay(old.rz, 't9o')
      await adminDb.doc(`licenseOrders/lic_${old.d}`).update({ status: 'failed', createdAt: new Date(Date.now() - 8 * 24 * 3_600_000) })
      const before = await financialState(s.d)
      const r = await sweep('report')
      const by = Object.fromEntries(act(r).proposed.map(x => [x.orderId, x.detail]))
      expect(by).toEqual({
        [`lic_${f.d}`]: `would_hold_unpayable:failed:${f.rz.amount}:INR`,
        [`lic_${e.d}`]: `would_hold_unpayable:expired:${e.rz.amount}:INR`,
        [archiveId(s.d, s.rz.id)]: `would_hold_superseded_paid:failed:${s.rz.amount}:INR`,
      })
      expect(await financialState(s.d)).toBe(before)
      // the webhook HOLDS the superseded capture; the next report sees it held
      expect(await webhook({ id: ps, order_id: s.rz.id, amount: s.rz.amount })).toBe(200)
      expect(await doc(`failedRefunds/license_hold_${archiveId(s.d, s.rz.id)}`)).toMatchObject({ reason: 'superseded_paid', status: 'open', paymentId: ps })
      const again = await sweep('report')
      expect(Object.fromEntries(act(again).proposed.map(x => [x.orderId, x.detail.split(':')[0]]))[archiveId(s.d, s.rz.id)]).toBe('already_held')
      expect(await history()).toBe(0)
    }, T)

    it('10 · the capacity / add-on part of the run is unchanged by activation orders (and the activation report can be switched off)', async () => {
      const { rz } = await checkout('t10')
      gatewayPay(rz, 't10')
      const on = await sweep('report'), off = await sweep('report', { activation: false })
      // F-08 C — report coverage carries run timestamps (and the second run continues the first one's report pass)
      const svc = (x: Sweep) => { const { activation: _a, coverage: _c, ...rest } = x; void _a; void _c; return rest }
      expect(svc(on)).toEqual(svc(off))
      expect(on.coverage?.complete).toBe(off.coverage?.complete)
      expect(off.activation).toBeUndefined()
      expect(on.walks).toEqual(off.walks)
    }, T)
  })

  // ═══ F-05b · draft deletion with a pending activation checkout ═══════════════════════════════════════════════
  describe('F-05b · deleting a draft supersedes its pending checkout; a late capture is held, never activated', () => {
    it('11 · delete a draft with a pending checkout ⇒ archived (identity + evidence kept), lic_ superseded + deletion recorded, stage = deleted', async () => {
      const { d, rz } = await checkout('t11')
      const orig = (await doc(`licenseOrders/lic_${d}`))!
      const r = await del(d)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(await doc(`users/${UID}/eventDrafts/${d}`)).toBeUndefined()
      const lic = (await doc(`licenseOrders/lic_${d}`))!
      expect(lic).toMatchObject({ status: 'failed', failReason: 'superseded', razorpayOrderId: null, supersededBy: 'draft_deletion' })
      expect(lic.draftDeletedAt).toBeTruthy()
      const ar = (await doc(`licenseOrders/${archiveId(d, rz.id)}`))!
      expect(ar).toMatchObject({
        orderId: archiveId(d, rz.id), status: 'failed', failReason: 'superseded', supersededFrom: `lic_${d}`, supersededBy: 'draft_deletion',
        razorpayOrderId: rz.id, razorpayAmountPaise: orig.razorpayAmountPaise, amountPaise: orig.amountPaise, eventId: d, organizerUid: UID, purpose: 'purchase',
      })
      const { readDraftCommerceStage } = await import('@/lib/licensing/draftSubmission')
      expect((await readDraftCommerceStage(d, UID)).stage).toBe('deleted')
      // a draft without any checkout is still deleted as before (no licence order is created)
      const plain = id('t11p'); await seed(plain)
      expect((await del(plain)).status).toBe(200)
      expect(await doc(`licenseOrders/lic_${plain}`)).toBeUndefined()
    }, T)

    it('12 + 13 · late capture after deletion ⇒ ONE superseded_paid hold; duplicate (×3) and concurrent (×3) deliveries change nothing', async () => {
      const { d, rz } = await checkout('t12')
      expect((await del(d)).status).toBe(200)
      const pid = gatewayPay(rz, 't12')
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      const hold = (await doc(`failedRefunds/license_hold_${archiveId(d, rz.id)}`))!
      expect(hold).toMatchObject({ reason: 'superseded_paid', status: 'open', paymentId: pid, amountPaise: rz.amount, eventId: d, organizerUid: UID })
      const one = await holds()
      for (let i = 0; i < 3; i++) expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      expect(await Promise.all([1, 2, 3].map(() => webhook({ id: pid, order_id: rz.id, amount: rz.amount })))).toEqual([200, 200, 200])
      expect(await holds()).toEqual(one)
      expect(one).toHaveLength(1)
      expect(await history()).toBe(0)
      expect((await doc(`licenseOrders/lic_${d}`))?.status).toBe('failed')
      expect(h.refundCalls).toBe(0)
      // the sweep report agrees: already held
      expect(Object.fromEntries(act(await sweep('report')).proposed.map(x => [x.orderId, x.detail.split(':')[0]]))).toEqual({ [archiveId(d, rz.id)]: 'already_held' })
    }, T)

    it('14 · deletion racing capture: deletion first ⇒ held; payment first ⇒ deletion refused; concurrent ⇒ always one of the two', async () => {
      // (a) the webhook read the order BEFORE the deletion, and its activation transaction runs AFTER it
      const a = await checkout('t14a')
      const pa = gatewayPay(a.rz, 't14a')
      h.beforeActivate = async () => { expect((await del(a.d)).status).toBe(200) }
      expect(await webhook({ id: pa, order_id: a.rz.id, amount: a.rz.amount })).toBe(500)      // nothing written; Razorpay redelivers
      expect(await webhook({ id: pa, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      expect((await doc(`failedRefunds/license_hold_${archiveId(a.d, a.rz.id)}`))?.reason).toBe('superseded_paid')
      // (a') the browser confirm racing the same way ⇒ held on the archive at once
      const c = await checkout('t14c')
      const pc = gatewayPay(c.rz, 't14c')
      h.beforeActivate = async () => { expect((await del(c.d)).status).toBe(200) }
      const cr = await confirmWith(c.d, c.rz, pc)
      expect([cr.status, cr.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect((await doc(`failedRefunds/license_hold_${archiveId(c.d, c.rz.id)}`))?.paymentId).toBe(pc)
      // (b) payment first ⇒ the deletion follows the paid-order protection
      const b = await checkout('t14b')
      const pb = gatewayPay(b.rz, 't14b')
      expect(await webhook({ id: pb, order_id: b.rz.id, amount: b.rz.amount })).toBe(200)
      const rb = await del(b.d)
      expect([rb.status, rb.body.code]).toEqual([409, 'PAID_EVENT_CANNOT_DELETE'])
      expect(await doc(`users/${UID}/eventDrafts/${b.d}`)).toBeDefined()
      const paidBefore = await history()
      expect(paidBefore).toBe(1)
      // (c) truly concurrent: deletion and webhook started together, the webhook redelivered until acknowledged
      for (const tag of ['t14x1', 't14x2', 't14x3', 't14x4']) {
        const x = await checkout(tag)
        const px = gatewayPay(x.rz, tag)
        const [dr, w0] = await Promise.all([del(x.d), webhook({ id: px, order_id: x.rz.id, amount: x.rz.amount })])
        let w = w0
        for (let i = 0; i < 3 && w !== 200; i++) w = await webhook({ id: px, order_id: x.rz.id, amount: x.rz.amount })
        expect(w).toBe(200)
        const lic = (await doc(`licenseOrders/lic_${x.d}`))!
        const draft = await doc(`users/${UID}/eventDrafts/${x.d}`)
        const hold = await doc(`failedRefunds/license_hold_${archiveId(x.d, x.rz.id)}`)
        if (lic.status === 'paid') {
          // payment won: the draft survives, the deletion was refused, nothing held
          expect([dr.status, !!draft, !!hold]).toEqual([409, true, false])
        } else {
          // deletion won: the draft is gone, the capture is held, nothing was activated
          expect([dr.status, !!draft, hold?.reason, hold?.paymentId, lic.status]).toEqual([200, false, 'superseded_paid', px, 'failed'])
        }
      }
      const paidLic = (await adminDb.collection('licenseOrders').where('organizerUid', '==', UID).where('status', '==', 'paid').get()).docs
      for (const o of paidLic) expect(await doc(`users/${UID}/eventDrafts/${o.get('eventId')}`)).toBeDefined()   // never a licence for a deleted draft
      expect(await history()).toBe(paidLic.length)
    }, T)

    it('15 · a deleted draft cannot be activated through purchase, browser verification, self-heal or the activation itself', async () => {
      const { d, rz } = await checkout('t15')
      const pid = gatewayPay(rz, 't15')
      expect((await del(d)).status).toBe(200)
      // purchase again (the self-heal entry point): nothing new, nothing activated
      const p = await json(await purchase(req({ eventId: d, capacity: 500 })))
      expect(p.status).toBeGreaterThanOrEqual(400)
      expect((await doc(`licenseOrders/lic_${d}`))?.status).toBe('failed')
      // browser verification with the original checkout ⇒ held, never activated
      const c = await confirmWith(d, rz, pid)
      expect([c.status, c.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect((await doc(`failedRefunds/license_hold_${archiveId(d, rz.id)}`))?.reason).toBe('superseded_paid')
      // the activation transaction itself, given the original order: refused as superseded
      const { activateLicenseOrder } = await import('@/lib/licensing/finalizeLicensePurchase')
      const archived = (await doc(`licenseOrders/${archiveId(d, rz.id)}`))!
      const r = await activateLicenseOrder({ eventId: d, uid: UID, tier: archived.tier as never, licenseName: 'Event activation', basePricePaise: 0, persisted: archived as never, razorpayOrderId: rz.id, razorpayPaymentId: pid, detectedBy: 'webhook' } as never)
      expect(r.kind).toBe('superseded')
      // F-05b stage correction: a missing draft WITH the deletion record is 'deleted' even on an order left `created`
      // (e.g. written before this fix) ⇒ the F-04 lifecycle hold, never an activation
      await adminDb.doc(`licenseOrders/lic_${d}`).set({ ...archived, orderId: `lic_${d}`, status: 'created', failReason: null, manualRefundHoldId: null, draftDeletedAt: new Date() })
      const r2 = await activateLicenseOrder({ eventId: d, uid: UID, tier: archived.tier as never, licenseName: 'Event activation', basePricePaise: 0, persisted: archived as never, razorpayOrderId: rz.id, razorpayPaymentId: `${pid}_2`, detectedBy: 'webhook' } as never)
      expect([r2.kind, r2.heldFailReason]).toEqual(['lifecycle_held', 'event_deleted'])
      expect(await history()).toBe(0)
    }, T)

    it('16 · publish-time supersession is unchanged: a pending checkout not used by publish ⇒ a late capture is held superseded_paid', async () => {
      const { d, rz } = await checkout('t16')
      expect((await purchase(req({ eventId: d, capacity: 50 }))).status).toBe(200)
      await adminDb.doc(`users/${UID}/eventDrafts/${d}`).update({ registrationCapacity: 50 })
      const slug = await doPublish(d)
      const ar = (await doc(`licenseOrders/${archiveId(d, rz.id)}`))!
      expect(ar).toMatchObject({ status: 'failed', failReason: 'superseded' })
      expect(ar.supersededBy).not.toBe('draft_deletion')
      const pid = gatewayPay(rz, 't16')
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      expect((await doc(`failedRefunds/license_hold_${archiveId(d, rz.id)}`))?.reason).toBe('superseded_paid')
      expect((await doc(`eventLicenses/${slug}`))).toBeDefined()
      expect(await history()).toBe(0)
    }, T)

    it('17 · F-04 orphan backstop unchanged: a captured payment whose licence orders are all gone ⇒ order_missing review', async () => {
      const { d, rz } = await checkout('t17')
      expect((await del(d)).status).toBe(200)
      await adminDb.doc(`licenseOrders/lic_${d}`).delete()
      await adminDb.doc(`licenseOrders/${archiveId(d, rz.id)}`).delete()
      const pid = gatewayPay(rz, 't17')
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      expect(await reviewOf(pid)).toMatchObject({ kind: 'license_payment_review', status: 'review', reason: 'order_missing', paymentId: pid })
      expect(await history()).toBe(0)
    }, T)
  })

  // ═══ F-05b follow-up · drafts deleted BEFORE the fix (no `draftDeletedAt`): a missing draft fails closed ═══════
  describe('F-05b follow-up · a MISSING draft is never activated (historical deletions, no deletion record)', () => {
    /** A draft deleted the pre-F-05b way: the document removed, `lic_` left `created`, no gate, no record. */
    async function historicallyDeleted(tag: string) {
      const c = await checkout(tag)
      await adminDb.doc(`users/${UID}/eventDrafts/${c.d}`).delete()
      const lic = (await doc(`licenseOrders/lic_${c.d}`))!
      expect([lic.status, lic.draftDeletedAt ?? null, lic.razorpayOrderId]).toEqual(['created', null, c.rz.id])
      expect((await adminDb.collection('eventDeletionGates').where('eventId', '==', c.d).get()).size).toBe(0)
      return c
    }
    const nothingGranted = async (d: string) => {
      expect(await history()).toBe(0)
      expect((await doc(`licenseOrders/lic_${d}`))?.status).not.toBe('paid')
      expect(await doc(`eventServiceAllowances/${d}`)).toBeUndefined()
      expect(h.refundCalls).toBe(0)
    }

    it('H1 + H2 · historical deletion, later capture via the webhook ⇒ the F-04 deleted-event hold (deletion_draft_missing), no licence; the stage is deleted', async () => {
      const { d, rz } = await historicallyDeleted('h1')
      const { readDraftCommerceStage, draftCommerceStage } = await import('@/lib/licensing/draftSubmission')
      expect(await readDraftCommerceStage(d, UID)).toEqual({ stage: 'deleted', liveEventIds: [], deletion: null, draftMissing: true })
      expect(draftCommerceStage(undefined, 0)).toBe('deleted')
      // the report predicts the hold (it used to say "activate")
      const pid = gatewayPay(rz, 'h1')
      expect(Object.fromEntries(act(await sweep('report')).proposed.map(x => [x.orderId, x.detail]))).toEqual({ [`lic_${d}`]: `would_hold_lifecycle:created:${rz.amount}:INR` })
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      const lic = (await doc(`licenseOrders/lic_${d}`))!
      expect(lic).toMatchObject({ status: 'failed', failReason: 'event_deleted', failDetail: 'deletion_draft_missing', manualRefundHoldId: `license_hold_lic_${d}` })
      expect(await doc(`failedRefunds/license_hold_lic_${d}`)).toMatchObject({
        reason: 'license_event_deleted', status: 'open', paymentId: pid, amountPaise: rz.amount, orderId: rz.id, eventId: d, organizerUid: UID,
      })
      await nothingGranted(d)
      // the report now sees it held
      expect(Object.fromEntries(act(await sweep('report')).proposed.map(x => [x.orderId, x.detail.split(':')[0]]))).toEqual({ [`lic_${d}`]: 'already_held' })
    }, T)

    it('H3 · a legitimate never-submitted draft that EXISTS still activates (webhook and browser confirm)', async () => {
      const w = await checkout('h3w')
      const pw = gatewayPay(w.rz, 'h3w')
      expect(outcomesOf(await sweep('report'))).toEqual({ would_attempt_activation: 1 })
      expect(await webhook({ id: pw, order_id: w.rz.id, amount: w.rz.amount })).toBe(200)
      expect((await doc(`licenseOrders/lic_${w.d}`))).toMatchObject({ status: 'paid', razorpayPaymentId: pw })
      const c = await checkout('h3c')
      const pc = gatewayPay(c.rz, 'h3c')
      const r = await confirmWith(c.d, c.rz, pc)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect((await doc(`licenseOrders/lic_${c.d}`))).toMatchObject({ status: 'paid', razorpayPaymentId: pc })
      expect(await history()).toBe(2)
      expect(await holds()).toEqual([])
    }, T)

    it('H4 · duplicate (×3) and concurrent (×3) deliveries after the hold ⇒ one hold; a DIFFERENT payment ⇒ its own duplicate hold; never a licence', async () => {
      const { d, rz } = await historicallyDeleted('h4')
      const pid = gatewayPay(rz, 'h4')
      expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      const one = await holds()
      expect(one).toHaveLength(1)
      for (let i = 0; i < 3; i++) expect(await webhook({ id: pid, order_id: rz.id, amount: rz.amount })).toBe(200)
      expect(await Promise.all([1, 2, 3].map(() => webhook({ id: pid, order_id: rz.id, amount: rz.amount })))).toEqual([200, 200, 200])
      expect(await holds()).toEqual(one)
      const p2 = gatewayPay(rz, 'h4b')
      expect(await webhook({ id: p2, order_id: rz.id, amount: rz.amount })).toBe(200)
      const after = await holds()
      expect(after).toHaveLength(2)
      expect(after.some(x => x.includes(p2))).toBe(true)
      await nothingGranted(d)
    }, T)

    it('H5 · browser confirmation and organizer self-heal against a missing draft ⇒ held, never activated', async () => {
      // browser confirm (needs no draft document of its own) ⇒ the activation's lifecycle hold
      const c = await historicallyDeleted('h5c')
      const pc = gatewayPay(c.rz, 'h5c')
      const r = await confirmWith(c.d, c.rz, pc)
      expect([r.status, r.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_hold_lic_${c.d}`)).toMatchObject({ reason: 'license_event_deleted', paymentId: pc })
      const again = await confirmWith(c.d, c.rz, pc)
      expect(again.status).toBe(409)
      await nothingGranted(c.d)
      // self-heal: the purchase and publish routes need the draft (refused before settling) …
      const s = await historicallyDeleted('h5s')
      const ps = gatewayPay(s.rz, 'h5s')
      expect((await purchase(req({ eventId: s.d, capacity: 500 }))).status).toBeGreaterThanOrEqual(400)
      expect((await publish(req({ draftId: s.d }))).status).toBeGreaterThanOrEqual(400)
      expect((await doc(`licenseOrders/lic_${s.d}`))?.status).toBe('created')
      // … and the shared self-heal function itself, called directly, HOLDS the captured payment
      const { settleCapturedActivation } = await import('@/lib/licensing/activationSelfHeal')
      expect(await settleCapturedActivation(s.d, UID)).toBe('held')
      expect(await doc(`failedRefunds/license_hold_lic_${s.d}`)).toMatchObject({ reason: 'license_event_deleted', paymentId: ps })
      expect(await settleCapturedActivation(s.d, UID)).toBe('no_pending')   // idempotent: the order is failed now
      await nothingGranted(s.d)
    }, T)
  })

  // ═══ F-05b follow-up · a FURTHER captured payment on a SUPERSEDED order is recorded, never acknowledged unrecorded ═══
  describe('F-05b follow-up · further captured payments on superseded orders', () => {
    const recordsFor = async (pid: string) => (await adminDb.collection('failedRefunds').where('paymentId', '==', pid).get()).docs.map(x => x.id).sort()
    const flagsFor = async (pid: string) => (await adminDb.collection('suspiciousPayments').where('paymentId', '==', pid).get()).size
    const MEDIA = { enabled: true, unitPricePaise: 190, gstRatePercent: 18, minQuantity: 1, maxQuantity: null, presets: [], onExhausted: 'block' as const }
    /** An activation archive superseded by draft deletion, a replacement checkout, or publish. */
    async function supersededArchive(via: 'deletion' | 'checkout' | 'publish', tag: string) {
      const { d, rz } = await checkout(tag)
      if (via === 'deletion') expect((await del(d)).status).toBe(200)
      else if (via === 'checkout') expect((await purchase(req({ eventId: d, capacity: 800 }))).status).toBe(200)
      else {
        expect((await purchase(req({ eventId: d, capacity: 50 }))).status).toBe(200)
        await adminDb.doc(`users/${UID}/eventDrafts/${d}`).update({ registrationCapacity: 50 })
        await doPublish(d)
      }
      const orderId = archiveId(d, rz.id)
      expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded', razorpayOrderId: rz.id })
      return { d, rz, orderId }
    }
    /** The full idempotency contract on one superseded order, through the webhook. */
    async function expectFurtherPaymentContract(o: { orderId: string; rz: { id: string; amount: number } }, tag: string) {
      const hook = (pid: string) => webhook({ id: pid, order_id: o.rz.id, amount: o.rz.amount })
      const holdId = `license_hold_${o.orderId}`
      // first payment ⇒ ONE original hold
      const p1 = gatewayPay(o.rz, `${tag}1`)
      expect(await hook(p1)).toBe(200)
      const hold = (await doc(`failedRefunds/${holdId}`))!
      expect(hold).toMatchObject({ reason: 'superseded_paid', status: 'open', paymentId: p1, amountPaise: o.rz.amount })
      // the same payment, sequential ×2 and concurrent ×3 ⇒ nothing more
      expect([await hook(p1), await hook(p1)]).toEqual([200, 200])
      expect(await Promise.all([1, 2, 3].map(() => hook(p1)))).toEqual([200, 200, 200])
      expect(await recordsFor(p1)).toEqual([holdId])
      // a DIFFERENT captured payment ⇒ its own payment-keyed duplicate record + ONE suspicious flag; the hold unchanged
      const p2 = gatewayPay(o.rz, `${tag}2`)
      expect(await hook(p2)).toBe(200)
      expect(await doc(`failedRefunds/license_dup_${p2}`)).toMatchObject({
        kind: 'license_duplicate_payment', status: 'open', reason: 'duplicate_payment', paymentId: p2, creditedPaymentId: p1,
        licenseOrderId: o.orderId, orderId: o.rz.id, amountPaise: o.rz.amount, organizerUid: UID, detectedBy: ['webhook'],
      })
      expect(await flagsFor(p2)).toBe(1)
      // … repeated sequentially and concurrently ⇒ still one record, one flag
      expect([await hook(p2), await hook(p2)]).toEqual([200, 200])
      expect(await Promise.all([1, 2, 3].map(() => hook(p2)))).toEqual([200, 200, 200])
      expect(await recordsFor(p2)).toEqual([`license_dup_${p2}`])
      expect(await flagsFor(p2)).toBe(1)
      const { updatedAt: _a, ...holdNow } = (await doc(`failedRefunds/${holdId}`))!
      const { updatedAt: _b, ...holdBefore } = hold
      void _a; void _b
      expect(holdNow).toEqual(holdBefore)                                  // never a second payment id on the original hold
      expect((await doc(`licenseOrders/${o.orderId}`))?.manualRefundHoldId).toBe(holdId)
      return { p1, p2 }
    }

    for (const via of ['deletion', 'checkout', 'publish'] as const) {
      it(`activation archive superseded by ${via.toUpperCase()} · first / same / different / repeated payments, through the webhook`, async () => {
        const a = await supersededArchive(via, `fd${via[0]}`)
        await expectFurtherPaymentContract(a, `fd${via[0]}`)
        expect(await history()).toBe(0)
        expect(h.refundCalls).toBe(0)
      }, T)
    }

    it('confirm site 1 · checkout/confirm superseded-ARCHIVE branch: a different payment ⇒ 409 PAYMENT_HELD and its duplicate record', async () => {
      const a = await supersededArchive('deletion', 'fc1')
      const p1 = gatewayPay(a.rz, 'fc1a')
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      const p2 = gatewayPay(a.rz, 'fc1b')
      const r = await confirmWith(a.d, a.rz, p2)
      expect([r.status, r.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_dup_${p2}`)).toMatchObject({ paymentId: p2, creditedPaymentId: p1, licenseOrderId: a.orderId, detectedBy: ['confirm'] })
      expect((await confirmWith(a.d, a.rz, p2)).body.code).toBe('PAYMENT_HELD')
      expect(await recordsFor(p2)).toEqual([`license_dup_${p2}`])
      expect(await flagsFor(p2)).toBe(1)
    }, T)

    it('confirm site 2 · checkout/confirm activation RACE branch (order superseded after the confirm read it): a different payment ⇒ recorded', async () => {
      const { d, rz } = await checkout('fc2')
      const p1 = gatewayPay(rz, 'fc2a'), p2 = gatewayPay(rz, 'fc2b')
      // after the confirm read lic_ (still created): the draft is deleted and p1 is held on the archive by the webhook
      h.beforeActivate = async () => {
        expect((await del(d)).status).toBe(200)
        expect(await webhook({ id: p1, order_id: rz.id, amount: rz.amount })).toBe(200)
      }
      const r = await confirmWith(d, rz, p2)
      expect([r.status, r.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_hold_${archiveId(d, rz.id)}`)).toMatchObject({ paymentId: p1 })
      expect(await doc(`failedRefunds/license_dup_${p2}`)).toMatchObject({ paymentId: p2, creditedPaymentId: p1, detectedBy: ['confirm'] })
      expect(await history()).toBe(0)
    }, T)

    it('webhook and browser confirm RACING on the same second payment ⇒ exactly one duplicate record and one flag', async () => {
      const a = await supersededArchive('deletion', 'frace')
      const p1 = gatewayPay(a.rz, 'frace1')
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      const p2 = gatewayPay(a.rz, 'frace2')
      const [w, c, w2, c2] = await Promise.all([
        webhook({ id: p2, order_id: a.rz.id, amount: a.rz.amount }), confirmWith(a.d, a.rz, p2),
        webhook({ id: p2, order_id: a.rz.id, amount: a.rz.amount }), confirmWith(a.d, a.rz, p2),
      ])
      expect([w, w2, c.status, c.body.code, c2.status]).toEqual([200, 200, 409, 'PAYMENT_HELD', 409])
      expect(await recordsFor(p2)).toEqual([`license_dup_${p2}`])
      expect(await flagsFor(p2)).toBe(1)
    }, T)

    it('superseded CAPACITY order · confirm site 3 (capacity/confirm) and the webhook record every further payment', async () => {
      const ev = await liveEvent('fcap')
      const A = await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))
      expect(A.status, JSON.stringify(A.body)).toBe(200)
      const oA = lastRzp()
      expect((await json(await pubPurchase(req({ eventId: ev.d, capacity: 800 })))).status).toBe(200)
      const orderId = String(A.body.orderId)
      expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded', razorpayOrderId: oA.id })
      const { p1 } = await expectFurtherPaymentContract({ orderId, rz: oA }, 'fcap')
      const { POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route')
      const p3 = gatewayPay(oA, 'fcap3')
      const r = await json(await capConfirm(req({ eventId: ev.d, orderId, razorpay_order_id: oA.id, razorpay_payment_id: p3, razorpay_signature: sign(oA.id, p3) })))
      expect([r.status, r.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_dup_${p3}`)).toMatchObject({ paymentId: p3, creditedPaymentId: p1, licenseOrderId: orderId, detectedBy: ['confirm'] })
      expect((await doc(`events/${ev.slug}`))?.totalCapacity).toBe(500)          // nothing granted
    }, T)

    it('superseded ADD-ON order · confirm site 4 (add-on superseded branch) and the webhook record every further payment', async () => {
      const d = await paidDraft('fadd')
      const A = await json(await purchase(req({ eventId: d, capacity: 700 })))
      expect(A.status, JSON.stringify(A.body)).toBe(200)
      expect(A.body.purpose).toBe('addon')
      const oA = lastRzp()
      const B = await json(await purchase(req({ eventId: d, capacity: 800 })))
      expect(B.status, JSON.stringify(B.body)).toBe(200)
      const orderId = String(A.body.orderId)
      expect(B.body.orderId).not.toBe(orderId)
      expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded', razorpayOrderId: oA.id })
      const { p1 } = await expectFurtherPaymentContract({ orderId, rz: oA }, 'fadd')
      const p3 = gatewayPay(oA, 'fadd3')
      const r = await json(await confirm(req({ eventId: d, orderId, razorpay_order_id: oA.id, razorpay_payment_id: p3, razorpay_signature: sign(oA.id, p3) })))
      expect([r.status, r.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_dup_${p3}`)).toMatchObject({ paymentId: p3, creditedPaymentId: p1, licenseOrderId: orderId, detectedBy: ['confirm'] })
    }, T)

    it('confirm site 5 · add-on over the 3,000-photo maximum: the first payment is held there; a further payment is recorded', async () => {
      h.catalog = { whatsapp: WA, certificates: UNCONFIGURED, media: MEDIA }
      const d = await paidDraft('fph')
      const A = await json(await purchase(req({ eventId: d, capacity: 500, services: { media: 2000 } })))
      expect(A.status, JSON.stringify(A.body)).toBe(200)
      const oA = lastRzp(), orderId = String(A.body.orderId)
      // photo units carried in after pricing: settling the add-on would take the event past 3,000
      await adminDb.doc(`eventServiceAllowances/${d}`).set({ media: { purchased: 0, consumed: 0, carriedIn: 1500, onExhausted: 'block' } }, { merge: true })
      const p1 = gatewayPay(oA, 'fph1')
      const r1 = await json(await confirm(req({ eventId: d, orderId, razorpay_order_id: oA.id, razorpay_payment_id: p1, razorpay_signature: sign(oA.id, p1) })))
      expect([r1.status, r1.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_hold_${orderId}`)).toMatchObject({ paymentId: p1 })
      expect(await doc(`licenseOrders/${orderId}`)).toMatchObject({ status: 'failed', failReason: 'superseded' })
      const p2 = gatewayPay(oA, 'fph2')
      const r2 = await json(await confirm(req({ eventId: d, orderId, razorpay_order_id: oA.id, razorpay_payment_id: p2, razorpay_signature: sign(oA.id, p2) })))
      expect([r2.status, r2.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await doc(`failedRefunds/license_dup_${p2}`)).toMatchObject({ paymentId: p2, creditedPaymentId: p1, licenseOrderId: orderId })
      expect(await recordsFor(p2)).toEqual([`license_dup_${p2}`])
    }, T)

    it('SKIPPED · the order changes under the hold transaction ⇒ the webhook answers 500 (nothing acknowledged); the redelivery records the payment', async () => {
      const a = await supersededArchive('deletion', 'fskip')
      const p1 = gatewayPay(a.rz, 'fskip1')
      // between the webhook's read and the hold transaction, the archive's amount changes: onlyIfOrder refuses
      h.beforeSupersededHold = async () => { await adminDb.doc(`licenseOrders/${a.orderId}`).update({ razorpayAmountPaise: a.rz.amount + 1 }) }
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(500)
      expect(await recordsFor(p1)).toEqual([])
      expect(await doc(`failedRefunds/license_hold_${a.orderId}`)).toBeUndefined()
      // the redelivery decides on the order's new state: a durable payment-keyed review, then 200
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      expect(await doc(`failedRefunds/license_review_${p1}`)).toMatchObject({ kind: 'license_payment_review', reason: 'amount_mismatch', paymentId: p1 })
    }, T)

    it('amount / currency mismatches on a held superseded order keep their payment-keyed review (no duplicate record)', async () => {
      const a = await supersededArchive('deletion', 'fmis')
      const p1 = gatewayPay(a.rz, 'fmis1')
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      const pa = gatewayPay(a.rz, 'fmisa', { amount: a.rz.amount - 100 })
      expect(await webhook({ id: pa, order_id: a.rz.id, amount: a.rz.amount - 100 })).toBe(200)
      const pc = gatewayPay(a.rz, 'fmisc', { currency: 'USD' })
      expect(await webhook({ id: pc, order_id: a.rz.id, amount: a.rz.amount, currency: 'USD' })).toBe(200)
      expect(await recordsFor(pa)).toEqual([`license_review_${pa}`])
      expect(await recordsFor(pc)).toEqual([`license_review_${pc}`])
      expect((await doc(`failedRefunds/license_review_${pa}`))?.reason).toBe('amount_mismatch')
      expect((await doc(`failedRefunds/license_review_${pc}`))?.reason).toBe('currency_mismatch')
      expect(await doc(`failedRefunds/license_hold_${a.orderId}`)).toMatchObject({ paymentId: p1 })
    }, T)

    it('the F-05 report predicts would_hold_further_payment for a further payment on a held superseded order', async () => {
      const a = await supersededArchive('deletion', 'fpred')
      const p1 = gatewayPay(a.rz, 'fpred1')
      expect(await webhook({ id: p1, order_id: a.rz.id, amount: a.rz.amount })).toBe(200)
      const p2 = gatewayPay(a.rz, 'fpred2')
      const by = Object.fromEntries(act(await sweep('report')).proposed.map(x => [x.paymentId, x.detail.split(':')[0]]))
      expect(by).toEqual({ [p1]: 'already_held', [p2]: 'would_hold_further_payment' })
    }, T)

    // ── SKIPPED at the browser-confirm sites: PAYMENT_HELD only with durable evidence ───────────────────────────
    /** PAYMENT_HELD ⇒ a failedRefunds record for exactly this payment exists (the original hold, a duplicate or a review). */
    const expectHeldWithEvidence = async (r: { status: number; body: Record<string, unknown> }, pid: string) => {
      expect([r.status, r.body.code], JSON.stringify(r.body)).toEqual([409, 'PAYMENT_HELD'])
      expect((await recordsFor(pid)).length).toBe(1)
    }
    /** Whatever the answer, PAYMENT_HELD never comes without a durable record for that payment. */
    const noHeldWithoutEvidence = async (r: { status: number; body: Record<string, unknown> }, pid: string) => {
      if (r.body.code === 'PAYMENT_HELD') expect((await recordsFor(pid)).length, JSON.stringify(r.body)).toBeGreaterThan(0)
    }
    /** The five confirm sites, each ending at a superseded order and a confirm call for payment `pid`. */
    type Site = { orderId: string; rz: { id: string; amount: number }; call: (pid: string) => Promise<{ status: number; body: Record<string, unknown> }> }
    const SITES: Record<string, (tag: string) => Promise<Site>> = {
      'checkout/confirm · superseded add-on': async tag => {
        const d = await paidDraft(tag)
        const A = await json(await purchase(req({ eventId: d, capacity: 700 })))
        const rz = lastRzp()
        expect((await purchase(req({ eventId: d, capacity: 800 }))).status).toBe(200)
        const orderId = String(A.body.orderId)
        return { orderId, rz, call: async pid => json(await confirm(req({ eventId: d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) }))) }
      },
      'checkout/confirm · add-on over the photo maximum': async tag => {
        h.catalog = { whatsapp: WA, certificates: UNCONFIGURED, media: MEDIA }
        const d = await paidDraft(tag)
        const A = await json(await purchase(req({ eventId: d, capacity: 500, services: { media: 2000 } })))
        const rz = lastRzp(), orderId = String(A.body.orderId)
        await adminDb.doc(`eventServiceAllowances/${d}`).set({ media: { purchased: 0, consumed: 0, carriedIn: 1500, onExhausted: 'block' } }, { merge: true })
        return { orderId, rz, call: async pid => json(await confirm(req({ eventId: d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) }))) }
      },
      'checkout/confirm · activation archive': async tag => {
        const a = await supersededArchive('deletion', tag)
        return { orderId: a.orderId, rz: a.rz, call: pid => confirmWith(a.d, a.rz, pid) }
      },
      'checkout/confirm · activation race': async tag => {
        const { d, rz } = await checkout(tag)
        return { orderId: archiveId(d, rz.id), rz, call: async pid => {
          h.beforeActivate = async () => { expect((await del(d)).status).toBe(200) }   // superseded after the confirm read it
          return confirmWith(d, rz, pid)
        } }
      },
      'capacity/confirm · superseded capacity order': async tag => {
        const ev = await liveEvent(tag)
        const A = await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))
        const rz = lastRzp()
        expect((await pubPurchase(req({ eventId: ev.d, capacity: 800 }))).status).toBe(200)
        const orderId = String(A.body.orderId)
        const { POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route')
        return { orderId, rz, call: async pid => json(await capConfirm(req({ eventId: ev.d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) }))) }
      },
    }
    const SITE_NAMES = Object.keys(SITES)

    SITE_NAMES.forEach((name, i) => {
      it(`SKIPPED at ${name} · order changed under the hold ⇒ re-read and recorded (review / duplicate); retries stay idempotent; never PAYMENT_HELD without evidence`, async () => {
        const s = await SITES[name](`sk${i}`)
        const historyAtSetup = await history()   // the setup's own (legitimate) activation, if any
        // (1) the order's amount changes under the hold transaction ⇒ the payment-keyed amount_mismatch review
        const p1 = gatewayPay(s.rz, `sk${i}a`)
        h.beforeSupersededHold = async () => { await adminDb.doc(`licenseOrders/${s.orderId}`).update({ razorpayAmountPaise: s.rz.amount + 1 }) }
        const r1 = await s.call(p1)
        await expectHeldWithEvidence(r1, p1)
        expect(await doc(`failedRefunds/license_review_${p1}`)).toMatchObject({ kind: 'license_payment_review', reason: 'amount_mismatch', paymentId: p1, amountPaise: s.rz.amount, expectedAmountPaise: s.rz.amount + 1, detectedBy: ['confirm'] })
        expect(await doc(`failedRefunds/license_hold_${s.orderId}`)).toBeUndefined()
        // (2) the SAME payment retried after the change: the route re-verifies it against the order's new amount (a
        //     refusal, never an unrecorded PAYMENT_HELD); its one record is unchanged
        if (!name.includes('race')) {
          await noHeldWithoutEvidence(await s.call(p1), p1)
          expect(await recordsFor(p1)).toEqual([`license_review_${p1}`])
          // (3) a DIFFERENT payment after the change: never PAYMENT_HELD without evidence; the webhook records it durably
          const p2 = gatewayPay(s.rz, `sk${i}b`)
          await noHeldWithoutEvidence(await s.call(p2), p2)
          expect(await webhook({ id: p2, order_id: s.rz.id, amount: s.rz.amount })).toBe(200)
          expect((await recordsFor(p2)).length).toBe(1)
        }
        expect(await history()).toBe(historyAtSetup)               // nothing granted by any of it
        expect(h.refundCalls).toBe(0)
      }, T)
    })

    it('SKIPPED with a CONCURRENT hold by another payment (another hold id on the order) ⇒ the payment-keyed duplicate, at each confirm site', async () => {
      for (const [i, name] of SITE_NAMES.entries()) {
        const s = await SITES[name](`skh${i}`)
        const p0 = gatewayPay(s.rz, `skh${i}0`), p1 = gatewayPay(s.rz, `skh${i}a`)
        h.beforeSupersededHold = async () => {
          await adminDb.doc(`failedRefunds/license_hold_other_${s.orderId}`).set({ kind: 'license_remainder_hold', status: 'open', paymentId: p0, organizerUid: UID, orderId: s.rz.id })
          await adminDb.doc(`licenseOrders/${s.orderId}`).update({ manualRefundHoldId: `license_hold_other_${s.orderId}` })
        }
        const r = await s.call(p1)
        await expectHeldWithEvidence(r, p1)
        expect(await doc(`failedRefunds/license_dup_${p1}`), name).toMatchObject({ paymentId: p1, creditedPaymentId: p0, licenseOrderId: s.orderId, detectedBy: ['confirm'] })
        expect(await flagsFor(p1)).toBe(1)
      }
    }, T)

    it('SKIPPED and NOT classifiable (the order names a hold that is not readable) ⇒ retryable 503, no PAYMENT_HELD, nothing recorded; once readable, the retry records it', async () => {
      for (const [i, name] of SITE_NAMES.entries()) {
        const s = await SITES[name](`sku${i}`)
        const p1 = gatewayPay(s.rz, `sku${i}a`)
        const ghost = `license_hold_ghost_${s.orderId}`
        h.beforeSupersededHold = async () => { await adminDb.doc(`licenseOrders/${s.orderId}`).update({ manualRefundHoldId: ghost }) }
        const r = await s.call(p1)
        expect([r.status, r.body.code], name).toEqual([503, 'PAYMENT_STATUS_UNCONFIRMED'])
        expect(await recordsFor(p1)).toEqual([])
        // the hold becomes readable (another payment's): a confirm retry never claims PAYMENT_HELD without evidence, and the
        // webhook (Razorpay redelivers) records this payment as the payment-keyed duplicate
        const p0 = gatewayPay(s.rz, `sku${i}0`)
        await adminDb.doc(`failedRefunds/${ghost}`).set({ kind: 'license_remainder_hold', status: 'open', paymentId: p0, organizerUid: UID, orderId: s.rz.id })
        if (!name.includes('race')) await noHeldWithoutEvidence(await s.call(p1), p1)
        expect(await webhook({ id: p1, order_id: s.rz.id, amount: s.rz.amount })).toBe(200)
        expect((await doc(`failedRefunds/license_dup_${p1}`))?.creditedPaymentId, name).toBe(p0)
      }
    }, T)

    it('webhook and browser confirm RACING on a payment while the order changes ⇒ one durable record, never two', async () => {
      const a = await supersededArchive('deletion', 'skrace')
      const p = gatewayPay(a.rz, 'skrace1')
      h.beforeSupersededHold = async () => { await adminDb.doc(`licenseOrders/${a.orderId}`).update({ razorpayAmountPaise: a.rz.amount + 1 }) }
      const [w, c] = await Promise.all([webhook({ id: p, order_id: a.rz.id, amount: a.rz.amount }), confirmWith(a.d, a.rz, p)])
      let wh = w
      for (let i = 0; i < 3 && wh !== 200; i++) wh = await webhook({ id: p, order_id: a.rz.id, amount: a.rz.amount })
      expect(wh).toBe(200)
      expect([c.status, c.body.code]).toEqual([409, 'PAYMENT_HELD'])
      expect(await recordsFor(p)).toEqual([`license_review_${p}`])
      expect(await doc(`failedRefunds/license_review_${p}`)).toMatchObject({ reason: 'amount_mismatch' })
    }, T)

    // ── An order ALREADY HELD under a hold no other branch owns: a confirmed payment is recorded, never refused unrecorded ──
    /** Holds the order under ANOTHER hold id (a hold recorded for payment p0), as a concurrent path could have left it. */
    async function heldElsewhere(orderId: string, rz: { id: string; amount: number }, tag: string, own = false) {
      const p0 = gatewayPay(rz, `${tag}0`)
      const holdId = own ? `license_hold_${orderId}` : `license_hold_other_${orderId}`
      await adminDb.doc(`failedRefunds/${holdId}`).set({ kind: 'license_remainder_hold', status: 'open', reason: own ? 'capacity_stale' : 'superseded_paid', paymentId: p0, organizerUid: UID, orderId: rz.id, licenseOrderId: orderId, amountPaise: rz.amount })
      await adminDb.doc(`licenseOrders/${orderId}`).update({ status: 'failed', manualRefundHoldId: holdId, ...(own ? { failReason: 'capacity_stale' } : {}) })
      const before = (await doc(`failedRefunds/${holdId}`))!
      return { p0, holdId, before }
    }
    const HELD_SITES = ['checkout/confirm · activation archive', 'checkout/confirm · superseded add-on', 'capacity/confirm · superseded capacity order']

    HELD_SITES.forEach((name, i) => {
      it(`HELD ELSEWHERE at ${name} · a different payment ⇒ its duplicate (sequential + concurrent once); the hold's own payment ⇒ held, nothing new; the hold untouched`, async () => {
        const s = await SITES[name](`he${i}`)
        const historyAtSetup = await history()
        const { p0, holdId, before } = await heldElsewhere(s.orderId, s.rz, `he${i}`)
        // a different captured payment through the confirm ⇒ PAYMENT_HELD WITH its payment-keyed duplicate + one flag
        const p1 = gatewayPay(s.rz, `he${i}a`)
        await expectHeldWithEvidence(await s.call(p1), p1)
        expect(await doc(`failedRefunds/license_dup_${p1}`)).toMatchObject({ kind: 'license_duplicate_payment', paymentId: p1, creditedPaymentId: p0, licenseOrderId: s.orderId, detectedBy: ['confirm'] })
        // repeated sequentially and concurrently ⇒ still one record, one flag
        await expectHeldWithEvidence(await s.call(p1), p1)
        const con = await Promise.all([1, 2, 3].map(() => s.call(p1)))
        for (const r of con) await expectHeldWithEvidence(r, p1)
        expect(await recordsFor(p1)).toEqual([`license_dup_${p1}`])
        expect(await flagsFor(p1)).toBe(1)
        // the hold's OWN payment confirmed ⇒ held by that hold, nothing new
        await expectHeldWithEvidence(await s.call(p0), p0)
        expect(await recordsFor(p0)).toEqual([holdId])
        // the existing hold is never overwritten or repurposed
        expect(await doc(`failedRefunds/${holdId}`)).toEqual(before)
        expect((await doc(`licenseOrders/${s.orderId}`))?.manualRefundHoldId).toBe(holdId)
        expect(await history()).toBe(historyAtSetup)
      }, T)
    })

    it('HELD ELSEWHERE · webhook and confirm racing on the same new payment, at each route ⇒ exactly one record', async () => {
      for (const [i, name] of HELD_SITES.entries()) {
        const s = await SITES[name](`her${i}`)
        await heldElsewhere(s.orderId, s.rz, `her${i}`)
        const p = gatewayPay(s.rz, `her${i}a`)
        const [w, c1, c2, w2] = await Promise.all([webhook({ id: p, order_id: s.rz.id, amount: s.rz.amount }), s.call(p), s.call(p), webhook({ id: p, order_id: s.rz.id, amount: s.rz.amount })])
        expect([w, w2], name).toEqual([200, 200])
        await expectHeldWithEvidence(c1, p); await expectHeldWithEvidence(c2, p)
        expect(await recordsFor(p), name).toEqual([`license_dup_${p}`])
        expect(await flagsFor(p)).toBe(1)
      }
    }, T)

    it('HELD ELSEWHERE but the hold is NOT readable ⇒ 503 at each route, no PAYMENT_HELD, nothing recorded', async () => {
      for (const [i, name] of HELD_SITES.entries()) {
        const s = await SITES[name](`heu${i}`)
        await adminDb.doc(`licenseOrders/${s.orderId}`).update({ status: 'failed', manualRefundHoldId: `license_hold_ghost_${s.orderId}` })
        const p = gatewayPay(s.rz, `heu${i}a`)
        const r = await s.call(p)
        expect([r.status, r.body.code], name).toEqual([503, 'PAYMENT_STATUS_UNCONFIRMED'])
        expect(await recordsFor(p)).toEqual([])
      }
    }, T)

    // ── An order held under its OWN hold for a reason other than supersession: a confirmed payment is recorded ─────
    /** Holds the order under its own license_hold_{orderId} (reason `failReason`) for payment p0 — or names it with no hold doc. */
    async function ownHeld(orderId: string, rz: { id: string; amount: number }, tag: string, failReason: string, withHoldDoc = true) {
      const p0 = gatewayPay(rz, `${tag}0`)
      const holdId = `license_hold_${orderId}`
      if (withHoldDoc) await adminDb.doc(`failedRefunds/${holdId}`).set({ kind: 'license_remainder_hold', status: 'open', reason: failReason, paymentId: p0, organizerUid: UID, orderId: rz.id, licenseOrderId: orderId, amountPaise: rz.amount })
      await adminDb.doc(`licenseOrders/${orderId}`).update({ status: 'failed', failReason, manualRefundHoldId: holdId })
      return { p0, holdId, before: withHoldDoc ? (await doc(`failedRefunds/${holdId}`))! : null }
    }
    /** The three route families with an order in its normal (not superseded) state, and what "nothing granted" means there. */
    type OwnSite = { orderId: string; rz: { id: string; amount: number }; failReason: string; call: (pid: string) => Promise<{ status: number; body: Record<string, unknown> }>; granted: () => Promise<unknown> }
    const OWN_SITES: Record<string, (tag: string) => Promise<OwnSite>> = {
      'checkout/confirm · activation (coupon exhausted)': async tag => {
        const { d, rz } = await checkout(tag)
        return { orderId: `lic_${d}`, rz, failReason: 'coupon_exhausted', call: pid => confirmWith(d, rz, pid),
          granted: async () => ({ status: (await doc(`licenseOrders/lic_${d}`))?.status, ledger: (await doc(`eventServiceAllowances/${d}`)) ?? null }) }
      },
      'checkout/confirm · add-on (unapplicable)': async tag => {
        const d = await paidDraft(tag)
        const A = await json(await purchase(req({ eventId: d, capacity: 700 })))
        expect(A.body.purpose).toBe('addon')
        const rz = lastRzp(), orderId = String(A.body.orderId)
        return { orderId, rz, failReason: 'addon_unapplicable',
          call: async pid => json(await confirm(req({ eventId: d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) }))),
          granted: async () => ({ status: (await doc(`licenseOrders/${orderId}`))?.status, paid: (await readDraftCoverageOf(d)) }) }
      },
      'capacity/confirm · capacity (stale)': async tag => {
        const ev = await liveEvent(tag)
        const A = await json(await pubPurchase(req({ eventId: ev.d, capacity: 700 })))
        expect(A.status, JSON.stringify(A.body)).toBe(200)
        const rz = lastRzp(), orderId = String(A.body.orderId)
        const { POST: capConfirm } = await import('@/app/api/licensing/capacity/confirm/route')
        return { orderId, rz, failReason: 'capacity_stale',
          call: async pid => json(await capConfirm(req({ eventId: ev.d, orderId, razorpay_order_id: rz.id, razorpay_payment_id: pid, razorpay_signature: sign(rz.id, pid) }))),
          granted: async () => ({ status: (await doc(`licenseOrders/${orderId}`))?.status, capacity: (await doc(`events/${ev.slug}`))?.totalCapacity }) }
      },
    }
    const readDraftCoverageOf = async (d: string) => ((await doc(`eventServiceAllowances/${d}`)) ?? {}) as Record<string, unknown>

    Object.keys(OWN_SITES).forEach((name, i) => {
      it(`OWN HOLD at ${name} · same payment ⇒ its hold, nothing new; a different payment ⇒ one duplicate (sequential + concurrent); hold unchanged; nothing granted`, async () => {
        const s = await OWN_SITES[name](`oh${i}`)
        const { p0, holdId, before } = await ownHeld(s.orderId, s.rz, `oh${i}`, s.failReason)
        const historyAtSetup = await history()
        const grantedBefore = JSON.stringify(await s.granted())
        // the hold's own payment replayed ⇒ PAYMENT_HELD by that hold, nothing new written
        await expectHeldWithEvidence(await s.call(p0), p0)
        expect(await recordsFor(p0)).toEqual([holdId])
        // a different verified payment ⇒ its payment-keyed duplicate + one flag
        const p1 = gatewayPay(s.rz, `oh${i}a`)
        await expectHeldWithEvidence(await s.call(p1), p1)
        expect(await doc(`failedRefunds/license_dup_${p1}`)).toMatchObject({ kind: 'license_duplicate_payment', status: 'open', paymentId: p1, creditedPaymentId: p0, licenseOrderId: s.orderId, detectedBy: ['confirm'] })
        // repeated sequentially and as concurrent duplicate submissions ⇒ still one record, one flag
        await expectHeldWithEvidence(await s.call(p1), p1)
        for (const r of await Promise.all([1, 2, 3].map(() => s.call(p1)))) await expectHeldWithEvidence(r, p1)
        expect(await recordsFor(p1)).toEqual([`license_dup_${p1}`])
        expect(await flagsFor(p1)).toBe(1)
        // the original hold unchanged and open; the order still held; nothing granted
        expect(await doc(`failedRefunds/${holdId}`)).toEqual(before)
        expect(await doc(`licenseOrders/${s.orderId}`)).toMatchObject({ status: 'failed', failReason: s.failReason, manualRefundHoldId: holdId })
        expect(JSON.stringify(await s.granted())).toBe(grantedBefore)
        expect(await history()).toBe(historyAtSetup)
      }, T)
    })

    it('OWN HOLD · webhook and confirm racing on the same new payment, at each route family ⇒ exactly one record', async () => {
      for (const [i, name] of Object.keys(OWN_SITES).entries()) {
        const s = await OWN_SITES[name](`ohr${i}`)
        await ownHeld(s.orderId, s.rz, `ohr${i}`, s.failReason)
        const p = gatewayPay(s.rz, `ohr${i}a`)
        const [w, c1, c2, w2] = await Promise.all([webhook({ id: p, order_id: s.rz.id, amount: s.rz.amount }), s.call(p), s.call(p), webhook({ id: p, order_id: s.rz.id, amount: s.rz.amount })])
        expect([w, w2], name).toEqual([200, 200])
        await expectHeldWithEvidence(c1, p); await expectHeldWithEvidence(c2, p)
        expect(await recordsFor(p), name).toEqual([`license_dup_${p}`])
        expect(await flagsFor(p)).toBe(1)
      }
    }, T)

    it('OWN HOLD named but NOT readable ⇒ retryable 503 at each route family, no PAYMENT_HELD, nothing recorded; readable ⇒ recorded on retry', async () => {
      for (const [i, name] of Object.keys(OWN_SITES).entries()) {
        const s = await OWN_SITES[name](`ohu${i}`)
        await ownHeld(s.orderId, s.rz, `ohu${i}`, s.failReason, false)
        const p = gatewayPay(s.rz, `ohu${i}a`)
        const r = await s.call(p)
        expect([r.status, r.body.code], name).toEqual([503, 'PAYMENT_STATUS_UNCONFIRMED'])
        expect(await recordsFor(p)).toEqual([])
        const p0 = gatewayPay(s.rz, `ohu${i}0`)
        await adminDb.doc(`failedRefunds/license_hold_${s.orderId}`).set({ kind: 'license_remainder_hold', status: 'open', reason: s.failReason, paymentId: p0, organizerUid: UID, orderId: s.rz.id })
        await expectHeldWithEvidence(await s.call(p), p)
        expect((await doc(`failedRefunds/license_dup_${p}`))?.creditedPaymentId, name).toBe(p0)
      }
    }, T)
  })

  // ═══ F-05 · ENFORCE — captured activation payments settled by the sweep through the webhook's own recovery ═════════
  describe('F-05 · activation enforce (the shared recovery, via sweep)', () => {
    const enforce = (extra: Record<string, unknown> = {}) => sweep('report', { activationMode: 'enforce', ...extra })
    const recordsFor = async (pid: string) => (await adminDb.collection('failedRefunds').where('paymentId', '==', pid).get()).docs.map(x => x.id).sort()
    const licOf = async (d: string) => (await doc(`licenseOrders/lic_${d}`))!

    it('E1 · a MISSED webhook: the sweep activates the captured payment once, from gateway evidence; the next run has nothing to do', async () => {
      const { d, rz } = await checkout('e1')
      const pid = gatewayPay(rz, 'e1')
      const r = await enforce()
      expect(act(r)).toMatchObject({ mode: 'enforce', skipped: null, checked: 1, captured: 1, activated: 1, recorded: 0, unresolved: 0, errors: 0, capped: false })
      expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid, razorpayOrderId: rz.id })
      expect(await history()).toBe(1)
      expect(await holds()).toEqual([])
      expect(act(await enforce())).toMatchObject({ checked: 0, activated: 0 })
      expect(await history()).toBe(1)
      // the default stays report-only, whatever the service mode
      const { d: d2, rz: rz2 } = await checkout('e1r'); gatewayPay(rz2, 'e1r')
      expect(act(await sweep('enforce'))).toMatchObject({ mode: 'report', activated: 0 })
      expect((await licOf(d2)).status).toBe('created')
    }, T)

    it('E2 · duplicate execution: concurrent and repeated enforcing runs ⇒ one activation; a live activation lease ⇒ the run does nothing', async () => {
      const { d, rz } = await checkout('e2')
      gatewayPay(rz, 'e2')
      const runs = await Promise.all([enforce(), enforce(), enforce()])
      expect(runs.reduce((n, x) => n + act(x).activated, 0)).toBe(1)
      for (const x of runs) expect(['overlap', null]).toContain(act(x).skipped)
      await enforce(); await enforce()
      expect(await history()).toBe(1)
      expect((await licOf(d)).status).toBe('paid')
      // another run's live activation lease
      const { d: d3, rz: rz3 } = await checkout('e2b'); gatewayPay(rz3, 'e2b')
      await adminDb.doc(`${STATE}_activation`).set({ lease: { runId: 'another-run', expiresAtMs: Date.now() + 60_000 } })
      const blocked = await enforce()
      expect([act(blocked).skipped, act(blocked).checked]).toEqual(['overlap', 0])
      expect((await licOf(d3)).status).toBe('created')
      await adminDb.doc(`${STATE}_activation`).delete()
    }, T)

    it('E3 · webhook / browser confirm racing the sweep ⇒ exactly one activation each', async () => {
      const w = await checkout('e3w'); const pw = gatewayPay(w.rz, 'e3w')
      const [hw] = await Promise.all([webhook({ id: pw, order_id: w.rz.id, amount: w.rz.amount }), enforce(), enforce()])
      expect(hw).toBe(200)
      expect(await licOf(w.d)).toMatchObject({ status: 'paid', razorpayPaymentId: pw })
      const c = await checkout('e3c'); const pc = gatewayPay(c.rz, 'e3c')
      const [rc] = await Promise.all([confirmWith(c.d, c.rz, pc), enforce()])
      expect(rc.status, JSON.stringify(rc.body)).toBe(200)
      expect(await licOf(c.d)).toMatchObject({ status: 'paid', razorpayPaymentId: pc })
      expect(await history()).toBe(2)
      expect(await holds()).toEqual([])
    }, T)

    it('E4 · invalid payment evidence: amount / currency mismatch ⇒ payment-keyed review (idempotent); another order\'s payment / authorised ⇒ nothing; untrusted document ⇒ review, never settled', async () => {
      const a = await checkout('e4a'); const pa = gatewayPay(a.rz, 'e4a', { amount: a.rz.amount - 100 })
      const c = await checkout('e4c'); const pc = gatewayPay(c.rz, 'e4c', { currency: 'USD' })
      await enforce(); await enforce()
      expect(await recordsFor(pa)).toEqual([`license_review_${pa}`])
      expect((await doc(`failedRefunds/license_review_${pa}`))).toMatchObject({ reason: 'amount_mismatch', status: 'review', detectedBy: ['sweep'] })
      expect((await doc(`failedRefunds/license_review_${pc}`))?.reason).toBe('currency_mismatch')
      expect([(await licOf(a.d)).status, (await licOf(c.d)).status]).toEqual(['created', 'created'])
      // a payment the gateway lists under ANOTHER order ⇒ unknown: nothing written
      const f = await checkout('e4f'); const pf = gatewayPay(f.rz, 'e4f')
      h.fetchPaymentsPlan = ['foreign', 'foreign', 'foreign']   // every order this run looks at
      const rf = await enforce()
      expect(act(rf).unresolvedEntries.map(x => x.detail)).toContain('payment_order_mismatch')
      expect(await recordsFor(pf)).toEqual([])
      expect((await licOf(f.d)).status).toBe('created')
      // authorised only ⇒ waiting, nothing written
      const z = await checkout('e4z'); const pz = gatewayPay(z.rz, 'e4z', { status: 'authorized' })
      await enforce()
      expect([(await licOf(z.d)).status, (await recordsFor(pz)).length]).toEqual(['created', 0])
      // a licence-order document whose id does not belong to its event ⇒ payment-keyed review, never settled
      const x = await checkout('e4x')
      const bogus = `lic_${x.d}_copy`, bogusRzp = `order_f05r_bogus_e4_${P}`
      await adminDb.doc(`licenseOrders/${bogus}`).set({ ...(await doc(`licenseOrders/lic_${x.d}`)), orderId: bogus, razorpayOrderId: bogusRzp })
      const px = gatewayPay({ id: bogusRzp, amount: x.rz.amount }, 'e4x')
      await enforce()
      expect(await doc(`failedRefunds/license_review_${px}`)).toMatchObject({ reason: 'order_mismatch', paymentId: px, detectedBy: ['sweep'] })
      expect((await licOf(x.d)).status).toBe('created')
      // once the gateway answered normally (the later runs), e4f's VALID captured payment was activated — the only one
      expect(await licOf(f.d)).toMatchObject({ status: 'paid', razorpayPaymentId: pf })
      expect([(await licOf(a.d)).status, (await licOf(c.d)).status, (await licOf(z.d)).status]).toEqual(['created', 'created', 'created'])
      expect(await history()).toBe(1)
      await adminDb.doc(`licenseOrders/${bogus}`).delete()
    }, T)

    it('E5 · deleted drafts: a historical deletion (no record) ⇒ the F-04 deleted-event hold; an F-05b deletion ⇒ the superseded_paid hold; never a licence', async () => {
      const hd = await checkout('e5h')
      await adminDb.doc(`users/${UID}/eventDrafts/${hd.d}`).delete()
      const ph = gatewayPay(hd.rz, 'e5h')
      const fd = await checkout('e5f')
      expect((await del(fd.d)).status).toBe(200)
      const pf = gatewayPay(fd.rz, 'e5f')
      const r = await enforce()
      expect(act(r)).toMatchObject({ activated: 0, recorded: 2, unresolved: 0 })
      expect(await doc(`failedRefunds/license_hold_lic_${hd.d}`)).toMatchObject({ reason: 'license_event_deleted', paymentId: ph })
      expect((await licOf(hd.d))).toMatchObject({ status: 'failed', failReason: 'event_deleted', failDetail: 'deletion_draft_missing' })
      expect(await doc(`failedRefunds/license_hold_${archiveId(fd.d, fd.rz.id)}`)).toMatchObject({ reason: 'superseded_paid', paymentId: pf })
      expect(await history()).toBe(0)
      // re-runs: nothing more
      await enforce()
      expect((await holds()).length).toBe(2)
    }, T)

    it('E6 · superseded order: first payment ⇒ superseded_paid hold; a further payment ⇒ its payment-keyed duplicate; a created order carrying a hold ⇒ recorded, never acknowledged unrecorded', async () => {
      const s = await checkout('e6')
      expect((await purchase(req({ eventId: s.d, capacity: 800 }))).status).toBe(200)       // replaced ⇒ archived
      const p1 = gatewayPay(s.rz, 'e6a'), p2 = gatewayPay(s.rz, 'e6b')
      await enforce(); await enforce()
      const ar = archiveId(s.d, s.rz.id)
      const hold = await doc(`failedRefunds/license_hold_${ar}`)
      const [heldP, otherP] = hold?.paymentId === p1 ? [p1, p2] : [p2, p1]
      expect(hold).toMatchObject({ reason: 'superseded_paid', paymentId: heldP })
      expect(await doc(`failedRefunds/license_dup_${otherP}`)).toMatchObject({ paymentId: otherP, creditedPaymentId: heldP, detectedBy: ['sweep'] })
      // a `created` activation order that carries a hold (the activation answers 'ineligible')
      const c = await checkout('e6c')
      const p0 = gatewayPay(c.rz, 'e6c0')
      await adminDb.doc(`failedRefunds/license_hold_lic_${c.d}`).set({ kind: 'license_remainder_hold', status: 'open', paymentId: p0, organizerUid: UID, orderId: c.rz.id })
      await adminDb.doc(`licenseOrders/lic_${c.d}`).update({ manualRefundHoldId: `license_hold_lic_${c.d}` })
      const pn = gatewayPay(c.rz, 'e6cn')
      await enforce()
      expect(await recordsFor(pn)).toEqual([`license_dup_${pn}`])
      expect(await recordsFor(p0)).toEqual([`license_hold_lic_${c.d}`])
      expect((await licOf(c.d)).status).toBe('created')
      expect(await history()).toBe(0)
    }, T)

    it('E7 · unresolved: an unknown gateway answer and a transient settlement failure write nothing, are reported, and the next run settles', async () => {
      const { d, rz } = await checkout('e7')
      const pid = gatewayPay(rz, 'e7')
      h.fetchPaymentsPlan = ['throw']
      const r1 = await enforce()
      expect(act(r1).unresolvedEntries.map(x => x.detail)).toEqual(['lookup_failed'])
      expect((await licOf(d)).status).toBe('created')
      h.beforeActivate = async () => { throw new Error('14 UNAVAILABLE: simulated failure before the activation commits') }
      const r2 = await enforce()
      expect(act(r2).unresolvedEntries).toEqual([{ orderId: `lic_${d}`, razorpayOrderId: rz.id, paymentId: pid, detail: 'settle_retry' }])
      expect(h.fin.some(f => f.e === 'activation_order_sweep_settle_unresolved')).toBe(true)
      expect((await licOf(d)).status).toBe('created')
      expect(await recordsFor(pid)).toEqual([])
      expect(act(await enforce())).toMatchObject({ activated: 1, unresolved: 0 })
      expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid })
    }, T)

    it('E8 · bounded: at most activationSettleMax settlements per run; the rest are settled by the next run', async () => {
      const ds = [await checkout('e8a'), await checkout('e8b'), await checkout('e8c')]
      for (const [i, x] of ds.entries()) gatewayPay(x.rz, `e8${i}`)
      const r1 = await enforce({ activationSettleMax: 2 })
      expect(act(r1)).toMatchObject({ activated: 2, capped: true })
      const r2 = await enforce({ activationSettleMax: 2 })
      expect(act(r2)).toMatchObject({ activated: 1, capped: false })
      expect(await history()).toBe(3)
    }, T)
  })

  // ═══ F-05 follow-up · recovery CASES keep an unresolved activation order discoverable past the 7-day window ═════
  describe('F-05 follow-up · durable recovery cases (beyond seven days)', () => {
    const DAY = 24 * 3_600_000, HOUR = 3_600_000
    const enforce = (extra: Record<string, unknown> = {}) => sweep('report', { activationMode: 'enforce', ...extra })
    const licOf = async (d: string) => (await doc(`licenseOrders/lic_${d}`))!
    const caseOf = (d: string) => doc(`licenceActivationRecovery/lic_${d}`)
    const age = (d: string, days = 8) => adminDb.doc(`licenseOrders/lic_${d}`).update({ createdAt: new Date(Date.now() - days * DAY) })

    it('K1 · unknown gateway status ⇒ an open case; the order ages past 7 days; back-off is honoured; once the gateway answers "captured" the case recovers it — an order never seen stays outside the window', async () => {
      const { d, rz } = await checkout('k1')
      const pid = gatewayPay(rz, 'k1')
      h.fetchPaymentsPlan = ['throw']
      const r1 = await enforce()
      expect(act(r1).recovery).toMatchObject({ open: 0, enrolled: 1, resolved: 0 })
      expect(await caseOf(d)).toMatchObject({ status: 'open', lastReason: 'lookup_failed', attempts: 1, razorpayOrderId: rz.id, eventId: d, organizerUid: UID })
      expect((await licOf(d)).status).toBe('created')
      await age(d)
      // not due yet (back-off): deferred, nothing written
      const r2 = await enforce()
      expect(act(r2).recovery).toMatchObject({ open: 1, examined: 0, deferred: 1 })
      expect((await licOf(d)).status).toBe('created')
      // a control order of the same age that no run ever saw: outside the window for the walks — the HISTORY walk finds
      // and enrols it in this run (never settling it here)
      const ctl = await checkout('k1c'); const pc = gatewayPay(ctl.rz, 'k1c'); await age(ctl.d)
      const r3 = await enforce({ nowMs: Date.now() + 2 * HOUR })
      expect(act(r3)).toMatchObject({ activated: 1 })
      expect(act(r3).recovery).toMatchObject({ open: 1, examined: 1, resolved: 1 })
      expect(act(r3).history).toMatchObject({ enrolled: 1 })
      expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid })
      expect(await caseOf(d)).toMatchObject({ status: 'resolved', resolution: 'settled', attempts: 1 })
      expect((await licOf(ctl.d)).status).toBe('created')
      expect(await caseOf(ctl.d)).toMatchObject({ status: 'open', origin: 'historical' })
      expect(await history()).toBe(1)
      // the next run recovers the enrolled control; the resolved case is not revisited
      const r4 = await enforce({ nowMs: Date.now() + 30 * DAY })
      expect(act(r4).recovery).toMatchObject({ open: 1, examined: 1, resolved: 1 })
      expect(await licOf(ctl.d)).toMatchObject({ status: 'paid', razorpayPaymentId: pc })
      expect(act(await enforce({ nowMs: Date.now() + 31 * DAY })).recovery).toMatchObject({ open: 0, examined: 0 })
    }, T)

    it('K2 · a transient SETTLEMENT failure ⇒ an open case (settle_retry); 8 days later it is recovered once, through the shared recovery', async () => {
      const { d, rz } = await checkout('k2')
      const pid = gatewayPay(rz, 'k2')
      h.beforeActivate = async () => { throw new Error('14 UNAVAILABLE: simulated failure before the activation commits') }
      await enforce()
      expect(await caseOf(d)).toMatchObject({ status: 'open', lastReason: 'settle_retry', attempts: 1 })
      await age(d)
      const r = await enforce({ nowMs: Date.now() + 2 * HOUR })
      expect(act(r)).toMatchObject({ activated: 1, unresolved: 0 })
      expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid })
      expect((await caseOf(d))?.status).toBe('resolved')
      await enforce({ nowMs: Date.now() + 4 * HOUR })
      expect(await history()).toBe(1)
    }, T)

    it('K3 · authorised-not-captured ⇒ an open case; captured later (past 7 days) ⇒ activated; authorised then failed ⇒ the case concludes with no payment, nothing granted', async () => {
      const a = await checkout('k3a')
      const pa = gatewayPay(a.rz, 'k3a', { status: 'authorized' })
      const b = await checkout('k3b')
      const pb = gatewayPay(b.rz, 'k3b', { status: 'authorized' })
      await enforce()
      expect([(await caseOf(a.d))?.lastReason, (await caseOf(b.d))?.lastReason]).toEqual(['authorized', 'authorized'])
      await age(a.d); await age(b.d)
      for (const [pid, status] of [[pa, 'captured'], [pb, 'failed']] as const) {
        h.payments.set(pid, { ...h.payments.get(pid)!, status })
        for (const [k, list] of h.orderPayments) h.orderPayments.set(k, list.map(p => p.id === pid ? { ...p, status } : p))
      }
      const r = await enforce({ nowMs: Date.now() + 2 * HOUR })
      expect(act(r).recovery).toMatchObject({ examined: 2, resolved: 2 })
      expect(await licOf(a.d)).toMatchObject({ status: 'paid', razorpayPaymentId: pa })
      expect(await caseOf(a.d)).toMatchObject({ status: 'resolved', resolution: 'settled' })
      expect((await licOf(b.d)).status).toBe('created')
      expect(await caseOf(b.d)).toMatchObject({ status: 'resolved', resolution: 'no_captured_payment' })
      expect(await history()).toBe(1)
    }, T)

    it('K4 · bounded: at most activationRecoveryMax cases per run; a case that fails again backs off (attempts, nextAttemptAtMs)', async () => {
      const xs = [await checkout('k4a'), await checkout('k4b'), await checkout('k4c')]
      for (const [i, x] of xs.entries()) gatewayPay(x.rz, `k4${i}`)
      h.fetchPaymentsPlan = ['throw', 'throw', 'throw']
      await enforce()
      for (const x of xs) await age(x.d)
      const r1 = await enforce({ nowMs: Date.now() + 2 * HOUR, activationRecoveryMax: 2 })
      expect(act(r1).recovery).toMatchObject({ open: 3, examined: 2, deferred: 1, resolved: 2 })
      expect(act(r1).activated).toBe(2)
      // the third fails again ⇒ attempts 2, next attempt pushed out (back-off doubles)
      h.fetchPaymentsPlan = ['throw']
      const t = Date.now() + 3 * HOUR
      const r2 = await enforce({ nowMs: t, activationRecoveryMax: 2 })
      expect(act(r2).recovery).toMatchObject({ open: 1, examined: 1, enrolled: 1 })
      const open = (await adminDb.collection('licenceActivationRecovery').where('organizerUid', '==', UID).where('status', '==', 'open').get()).docs.map(x => x.data())
      expect(open).toHaveLength(1)
      expect(open[0]).toMatchObject({ attempts: 2, nextAttemptAtMs: t + 20 * 60_000 })
      // due again later ⇒ recovered
      const r3 = await enforce({ nowMs: t + HOUR, activationRecoveryMax: 2 })
      expect(act(r3)).toMatchObject({ activated: 1 })
      expect(await history()).toBe(3)
    }, T)

    it('K5 · REPORT mode reads the open cases (still reported) but writes nothing — not the case, not the order', async () => {
      const { d, rz } = await checkout('k5')
      gatewayPay(rz, 'k5')
      h.fetchPaymentsPlan = ['throw']
      await enforce()
      await age(d)
      const caseBefore = JSON.stringify(await caseOf(d))
      const before = await financialState(d)
      const r = await sweep('report', { nowMs: Date.now() + 2 * HOUR })
      expect(act(r).mode).toBe('report')
      expect(act(r).recovery).toMatchObject({ open: 1, examined: 1, enrolled: 0, resolved: 0 })
      expect(act(r).proposed.map(x => x.detail.split(':')[0])).toEqual(['would_attempt_activation'])
      expect(JSON.stringify(await caseOf(d))).toBe(caseBefore)
      expect(await financialState(d)).toBe(before)
    }, T)

    it('K6 · the cron route reports its EFFECTIVE modes and outcome; report ⇒ nothing written; LICENCE_ACTIVATION_SWEEP_MODE=" Enforce " ⇒ enforced', async () => {
      guard()
      const saved = process.env.LICENCE_ACTIVATION_SWEEP_MODE
      try {
        const { d, rz } = await checkout('k6')
        const pid = gatewayPay(rz, 'k6')
        await adminDb.doc(`licenseOrders/lic_${d}`).update({ createdAt: new Date(Date.now() - HOUR) })   // past the grace period
        const { GET } = await import('@/app/api/cron/service-orders-reconcile/route')
        const call = async () => json(await GET(new NextRequest('http://localhost/api/cron/service-orders-reconcile', { headers: { Authorization: 'Bearer cron_f05r_test_only' } })))
        delete process.env.LICENCE_ACTIVATION_SWEEP_MODE
        const rep1 = await call()
        expect(rep1.status).toBe(200)
        expect(rep1.body.effectiveModes).toEqual({ serviceOrders: 'report', licenceActivation: 'report' })
        expect((rep1.body.activation as Record<string, unknown>).mode).toBe('report')
        expect((await licOf(d)).status).toBe('created')
        expect(h.fin.some(f => f.scope === 'activation_orders.sweep_report' && f.paymentId === pid)).toBe(true)     // report-only signal
        h.fin.length = 0
        process.env.LICENCE_ACTIVATION_SWEEP_MODE = ' Enforce '
        const enf = await call()
        expect(enf.body.effectiveModes).toEqual({ serviceOrders: 'report', licenceActivation: 'enforce' })
        expect(enf.body.activation).toMatchObject({ mode: 'enforce', skipped: null, activated: 1, unresolved: 0 })
        expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid })
        expect(h.fin.some(f => f.scope === 'activation_orders.sweep_report')).toBe(false)
        const unauth = await GET(new NextRequest('http://localhost/api/cron/service-orders-reconcile', { headers: { Authorization: 'Bearer wrong' } }))
        expect(unauth.status).toBe(401)
      } finally {
        if (saved === undefined) delete process.env.LICENCE_ACTIVATION_SWEEP_MODE; else process.env.LICENCE_ACTIVATION_SWEEP_MODE = saved
        await adminDb.doc('system/serviceOrderSweep_activation').delete().catch(() => null)
      }
    }, T)

    it('K7 · open cases are visible to operations health (count + alert)', async () => {
      const { d, rz } = await checkout('k7')
      gatewayPay(rz, 'k7')
      h.fetchPaymentsPlan = ['throw']
      await enforce()
      expect((await caseOf(d))?.status).toBe('open')
      const { getOperationsHealth, evaluateAlerts } = await import('@/lib/operations/healthMetrics')
      const health = await getOperationsHealth()
      expect(health.financial.licenceActivationRecoveryOpen).toBe(1)
      expect(evaluateAlerts(health).map(x => x.id)).toContain('licence_activation_recovery_open')
    }, T)
  })

  // ═══ F-05 final · HISTORY — old orders no run ever enrolled are found (bounded, cursor-paged) and enrolled ═════════
  describe('F-05 final · historical discovery of never-enrolled orders older than seven days', () => {
    const DAY = 24 * 3_600_000, HOUR = 3_600_000
    const enforce = (extra: Record<string, unknown> = {}) => sweep('report', { activationMode: 'enforce', ...extra })
    const licOf = async (d: string) => (await doc(`licenseOrders/lic_${d}`))!
    const caseOf = (id: string) => doc(`licenceActivationRecovery/${id}`)
    const ageDoc = (id: string, days = 30) => adminDb.doc(`licenseOrders/${id}`).update({ createdAt: new Date(Date.now() - days * DAY) })
    const casesFor = async () => (await adminDb.collection('licenceActivationRecovery').where('organizerUid', '==', UID).get()).docs.map(x => x.id).sort()

    it('H1 · a 30-day-old captured order never seen by any run ⇒ found by the history walk and enrolled (not settled); the next run recovers it once', async () => {
      const { d, rz } = await checkout('h1')
      const pid = gatewayPay(rz, 'h1')
      await ageDoc(`lic_${d}`)
      const r1 = await enforce()
      expect(act(r1).history).toMatchObject({ scanned: 1, lookups: 1, withPayment: 1, enrolled: 1, alreadyEnrolled: 0 })
      expect(act(r1).activated).toBe(0)                                                        // enrolment never settles
      expect(await caseOf(`lic_${d}`)).toMatchObject({ status: 'open', origin: 'historical', lastReason: 'historical_payment', attempts: 0, category: 'order' })
      expect((await licOf(d)).status).toBe('created')
      const r2 = await enforce({ nowMs: Date.now() + HOUR })
      expect(act(r2)).toMatchObject({ activated: 1 })
      expect(act(r2).recovery).toMatchObject({ examined: 1, resolved: 1 })
      expect(act(r2).history).toMatchObject({ enrolled: 0 })                                     // now paid: no longer a candidate
      expect(await licOf(d)).toMatchObject({ status: 'paid', razorpayPaymentId: pid })
      expect((await caseOf(`lic_${d}`))?.status).toBe('resolved')
      await enforce({ nowMs: Date.now() + 2 * HOUR })
      expect(await history()).toBe(1)
    }, T)

    it('H2 · categories: an archive, a deleted draft, an untrusted document and an abandoned checkout ⇒ the first three enrolled and then HELD / REVIEWED (never activated); no payment ⇒ not enrolled', async () => {
      const ar = await checkout('h2a'); expect((await del(ar.d)).status).toBe(200)                 // F-05b archive
      const pa = gatewayPay(ar.rz, 'h2a'); await ageDoc(archiveId(ar.d, ar.rz.id))
      const dd = await checkout('h2d'); await adminDb.doc(`users/${UID}/eventDrafts/${dd.d}`).delete() // historical deletion
      const pd = gatewayPay(dd.rz, 'h2d'); await ageDoc(`lic_${dd.d}`)
      const ux = await checkout('h2x')
      const bogus = `lic_${ux.d}_copy`, bogusRzp = `order_f05r_bogus_h2_${P}`
      await adminDb.doc(`licenseOrders/${bogus}`).set({ ...(await doc(`licenseOrders/lic_${ux.d}`)), orderId: bogus, razorpayOrderId: bogusRzp, createdAt: new Date(Date.now() - 30 * DAY) })
      const px = gatewayPay({ id: bogusRzp, amount: ux.rz.amount }, 'h2x')
      await ageDoc(`lic_${ux.d}`)
      const ab = await checkout('h2n'); await ageDoc(`lic_${ab.d}`)                                  // abandoned, no payment
      const r1 = await enforce()
      expect(act(r1).history).toMatchObject({ archives: 1, deletedDrafts: 1, untrusted: 1, withPayment: 3, noPayment: 2, enrolled: 3 })
      expect(await casesFor()).toEqual([archiveId(ar.d, ar.rz.id), bogus, `lic_${dd.d}`].sort())
      expect((await caseOf(bogus))?.category).toBe('untrusted')
      expect((await caseOf(archiveId(ar.d, ar.rz.id)))?.category).toBe('archive')
      await enforce({ nowMs: Date.now() + HOUR })
      expect(await doc(`failedRefunds/license_hold_${archiveId(ar.d, ar.rz.id)}`)).toMatchObject({ reason: 'superseded_paid', paymentId: pa })
      expect(await doc(`failedRefunds/license_hold_lic_${dd.d}`)).toMatchObject({ reason: 'license_event_deleted', paymentId: pd })
      expect(await doc(`failedRefunds/license_review_${px}`)).toMatchObject({ reason: 'order_mismatch', paymentId: px })
      expect(await history()).toBe(0)
      await adminDb.doc(`licenseOrders/${bogus}`).delete()
    }, T)

    it('H3 · bounded and paginated: at most activationHistoryMax lookups per run; the cursor persists and advances; the walk wraps and finds nothing new', async () => {
      const xs = [await checkout('h3a'), await checkout('h3b'), await checkout('h3c'), await checkout('h3d'), await checkout('h3e')]
      for (const [i, x] of xs.entries()) { gatewayPay(x.rz, `h3${i}`); await ageDoc(`lic_${x.d}`) }
      const r1 = await enforce({ activationHistoryMax: 2 })
      expect(act(r1).history).toMatchObject({ lookups: 2, enrolled: 2 })
      const cursor1 = (await doc(`${STATE}_activation`))?.history_created?.cursor
      expect(typeof cursor1).toBe('string')
      const r2 = await enforce({ activationHistoryMax: 2, activationRecoveryMax: 0 })
      expect(act(r2).history).toMatchObject({ lookups: 2, enrolled: 2 })
      expect((await doc(`${STATE}_activation`))?.history_created?.cursor > cursor1).toBe(true)
      const r3 = await enforce({ activationHistoryMax: 2, activationRecoveryMax: 0 })
      expect(act(r3).history).toMatchObject({ enrolled: 1 })
      expect((await casesFor()).length).toBe(5)
      // wrapped: the next pass finds every one already enrolled, makes no lookup
      const r4 = await enforce({ activationHistoryMax: 2, activationRecoveryMax: 0 })
      expect(act(r4).history).toMatchObject({ lookups: 0, enrolled: 0 })
      expect(act(r4).history.alreadyEnrolled).toBeGreaterThan(0)
      // eventually all recovered (bounded per run)
      for (let i = 0; i < 3; i++) await enforce({ nowMs: Date.now() + (i + 1) * HOUR, activationHistoryMax: 2 })
      expect(await history()).toBe(5)
    }, T)

    it('H4 · duplicate enrolment: concurrent enforcing runs and repeated runs ⇒ one case per order; a resolved case is never re-enrolled', async () => {
      const { d, rz } = await checkout('h4'); gatewayPay(rz, 'h4'); await ageDoc(`lic_${d}`)
      const runs = await Promise.all([enforce(), enforce(), enforce()])
      expect(runs.reduce((n, x) => n + act(x).history.enrolled, 0)).toBe(1)
      await enforce(); await enforce()
      expect(await casesFor()).toEqual([`lic_${d}`])
      await enforce({ nowMs: Date.now() + HOUR })                                                // recovered ⇒ resolved
      expect((await caseOf(`lic_${d}`))?.status).toBe('resolved')
      await adminDb.doc(`${STATE}_activation`).set({ history_created: { cursor: null, version: 0 } }, { merge: true })   // force a new pass
      const again = await enforce({ nowMs: Date.now() + 2 * HOUR })
      expect(act(again).history.enrolled).toBe(0)
      expect((await caseOf(`lic_${d}`))?.status).toBe('resolved')
      expect(await history()).toBe(1)
    }, T)

    it('H5 · REPORT mode: the history walk looks old orders up and reports them, but enrols nothing, persists no cursor and activates nothing', async () => {
      const { d, rz } = await checkout('h5'); gatewayPay(rz, 'h5'); await ageDoc(`lic_${d}`)
      const second = await checkout('h5b'); gatewayPay(second.rz, 'h5b'); await ageDoc(`lic_${second.d}`)
      const before = await financialState(d)
      // capped at one lookup: an enforcing run would checkpoint mid-walk here — a report run must not
      const r = await sweep('report', { activationHistoryMax: 1 })
      expect(act(r).mode).toBe('report')
      expect(act(r).history).toMatchObject({ scanned: 1, lookups: 1, withPayment: 1, enrolled: 0 })
      expect(act(r).history.walks.history_created?.stoppedBy).toBe('gateway')
      expect(await casesFor()).toEqual([])
      expect(await doc(`${STATE}_activation`)).toBeUndefined()                                  // no cursor, no lease
      expect(await financialState(d)).toBe(before)
      // the cursor did not move: the next report run looks at the same first order again
      const again = await sweep('report', { activationHistoryMax: 1 })
      expect(again.activation?.history.walks.history_created?.cursor).toBe(act(r).history.walks.history_created?.cursor)
      expect(await doc(`${STATE}_activation`)).toBeUndefined()
    }, T)
  })
})
