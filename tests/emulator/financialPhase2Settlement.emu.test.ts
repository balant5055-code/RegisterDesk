// Financial remediation · Phase 2 — P2-3 / S-D6 on REAL Firestore: every captured payment on a capacity,
// licence or add-on order ends APPLIED or durably HELD (one deterministic Super Admin record), never
// lost and never granted when it cannot be honoured; transient failures stay retryable (non-2xx).
//
//   • permanent outcomes ⇒ hold + 200: capacity event missing, underpaid capacity, unresolved licence
//     tier, licence / add-on service lines that can never be applied (owner mismatch, not released);
//   • amount / currency / Razorpay-order mismatch ⇒ payment-keyed REVIEW hold, order untouched;
//   • duplicate webhook delivery and repeated hold creation change nothing; a DIFFERENT payment on a
//     held order is its own payment-keyed hold;
//   • a transient failure (apply transaction / hold write) ⇒ 500, nothing recorded, the redelivery
//     completes it exactly once;
//   • an unknown / authorised-only gateway status is never settled and never treated as unpaid;
//   • the existing success paths (capacity, add-on) and the existing Super Admin retry / review
//     workflows still work on the new holds.
// Isolated ids (pid-suffixed); only this suite's documents are touched. Razorpay is an in-memory stub.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid
const UID = `p2s-org-${P}`
const OTHER = `p2s-other-${P}`
const SUPER = `p2s-super-${P}`
const SECRET = 'whsec_p2s_test_only'

const h = vi.hoisted(() => ({
  applyThrows: 0, addonThrows: 0, holdThrows: 0,
  refunds: new Map<string, Array<{ id: string; amount: number; status: string }>>(),
  refundCalls: 0, notified: [] as string[], admin: '',
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_p2s_test_only' }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p2s', RAZORPAY_KEY_SECRET: 'p2s',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      fetchMultipleRefund: async (paymentId: string) => ({ entity: 'collection', count: (h.refunds.get(paymentId) ?? []).length, items: h.refunds.get(paymentId) ?? [] }),
      refund: async (paymentId: string, o: { amount: number }) => {
        h.refundCalls++
        const r = { id: `rfnd_p2s_${h.refundCalls}_${P}`, amount: o.amount, status: 'processed' }
        h.refunds.set(paymentId, [...(h.refunds.get(paymentId) ?? []), r])
        return r
      },
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: (id: string) => { h.notified.push(id) } }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin === SUPER ? SUPER : null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === SUPER ? SUPER : null),
}))
// Transient-failure switches: a simulated Firestore UNAVAILABLE from the apply transaction / hold write.
vi.mock('@/lib/licensing/capacityChange', async orig => {
  const real = await orig<typeof import('@/lib/licensing/capacityChange')>()
  return { ...real, applyCapacityChange: async (...a: Parameters<typeof real.applyCapacityChange>) => {
    if (h.applyThrows > 0) { h.applyThrows--; throw new Error('14 UNAVAILABLE: simulated transient Firestore failure') }
    return real.applyCapacityChange(...a)
  } }
})
vi.mock('@/lib/licensing/draftCommerce', async orig => {
  const real = await orig<typeof import('@/lib/licensing/draftCommerce')>()
  return { ...real, activateAddonOrder: async (...a: Parameters<typeof real.activateAddonOrder>) => {
    if (h.addonThrows > 0) { h.addonThrows--; throw new Error('10 ABORTED: simulated contention') }
    return real.activateAddonOrder(...a)
  } }
})
vi.mock('@/lib/licensing/manualRefundHold', async orig => {
  const real = await orig<typeof import('@/lib/licensing/manualRefundHold')>()
  return { ...real, recordManualRefundHold: async (...a: Parameters<typeof real.recordManualRefundHold>) => {
    if (h.holdThrows > 0) { h.holdThrows--; throw new Error('14 UNAVAILABLE: simulated hold write failure') }
    return real.recordManualRefundHold(...a)
  } }
})

const WA = (q: number) => ({ service: 'whatsapp', quantity: q, unitPricePaise: 100, basePaise: q * 100, gstRatePercent: 18, gstPaise: q * 18, totalPaise: q * 118, onExhausted: 'block' })

describeEmu('Phase 2 · captured but unfulfillable payments are durably held; settlement is shared and idempotent', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let S: typeof import('@/lib/licensing/serviceOrderSettlement')
  let M: typeof import('@/lib/licensing/manualRefundHold')
  let inclusiveTaxablePaise: typeof import('@/lib/licensing/serviceAllowances').inclusiveTaxablePaise
  const paths = new Set<string>(), trees = new Set<string>(), payments = new Set<string>(), entities = new Set<string>()
  let n = 0

  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const get = async (p: string) => (await adminDb.doc(p).get()).data()
  const pay = (tag: string) => { const id = `pay_p2s_${P}_${++n}_${tag}`; payments.add(id); ['license_review_', 'license_dup_'].forEach(x => paths.add(`failedRefunds/${x}${id}`)); return id }
  const holdOf = (orderId: string) => get(`failedRefunds/license_hold_${orderId}`)
  const suspicious = async (paymentId: string) => (await adminDb.collection('suspiciousPayments').where('paymentId', '==', paymentId).get()).size

  /** A drives-the-real-route signed webhook. */
  async function webhook(entity: { id: string; order_id: string; amount: number; currency?: string }, event = 'payment.captured') {
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const body = JSON.stringify({ event, payload: { payment: { entity: { status: event === 'payment.captured' ? 'captured' : 'authorized', currency: 'INR', ...entity } } } })
    const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex')
    return POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))
  }

  /** A published, licensed event with a CREATED capacity-increase order 500 → 700 (₹236). */
  async function capacityOrder(o: { razorpayAmountPaise?: number; items?: Array<Record<string, unknown>>; ledgerOwner?: string } = {}) {
    const k = ++n
    const slug = `p2s-ev${k}-${P}`, d = `p2s-d${k}-${P}`, orderId = `cap_${slug}_1`, rzp = `order_p2s_${P}_${k}`
    entities.add(slug); entities.add(orderId); paths.add(`failedRefunds/license_hold_${orderId}`)
    await put(`events/${slug}`, { slug, uid: UID, draftId: d, lifecycleStatus: 'published', totalCapacity: 500, capacityPlan: 'custom' })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: UID, commercialModel: 'capacity', capacity: 500, tier: 'free', version: 2, status: 'active' })
    const items = o.items ?? []
    const total = 23_600 + items.reduce((a, i) => a + Number(i.totalPaise), 0)
    if (items.length) { trees.add(`eventServiceAllowances/${d}`); await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: o.ledgerOwner ?? UID }) }
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: slug, organizerUid: UID, purpose: 'capacity_increase', status: 'created', tier: 'free', commercialModel: 'capacity',
      amountPaise: total, razorpayAmountPaise: o.razorpayAmountPaise ?? total, razorpayOrderId: rzp, currency: 'INR',
      capacityChange: { operation: 'increase', capacity: 700, previousCapacity: 500, basePaise: 20_000, gstPaise: 3_600, totalPaise: 23_600 },
      ...(items.length ? { serviceItems: items, allowanceDraftId: d } : {}),
    })
    return { slug, d, orderId, rzp, amount: o.razorpayAmountPaise ?? total }
  }

  /** A pre-publish ADD-ON order (`add_{draftId}_1`) holding the draft's single add-on slot. */
  async function addonOrder(o: { items?: Array<Record<string, unknown>>; ledgerOwner?: string } = {}) {
    const k = ++n
    const d = `p2s-ad${k}-${P}`, orderId = `add_${d}_1`, rzp = `order_p2s_${P}_${k}`
    entities.add(d); entities.add(orderId); trees.add(`eventServiceAllowances/${d}`); paths.add(`failedRefunds/license_hold_${orderId}`)
    const items = o.items ?? [WA(10)]
    const total = items.reduce((a, i) => a + Number(i.totalPaise), 0)
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: o.ledgerOwner ?? UID, pendingAddonOrderId: orderId })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: UID, purpose: 'addon', status: 'created', tier: 'free',
      amountPaise: total, razorpayAmountPaise: total, razorpayOrderId: rzp, currency: 'INR', serviceItems: items, capacityChange: null,
    })
    return { d, orderId, rzp, amount: total }
  }

  /** A CREATED licence-activation order (`lic_{draftId}`). */
  async function licenceOrder(o: { tier?: string; items?: Array<Record<string, unknown>>; ledgerOwner?: string } = {}) {
    const k = ++n
    const d = `p2s-ld${k}-${P}`, orderId = `lic_${d}`, rzp = `order_p2s_${P}_${k}`
    entities.add(d); entities.add(orderId); paths.add(`failedRefunds/license_hold_${orderId}`)
    // F-05b — the never-submitted draft is the activation's positive evidence (a missing draft fails closed as
    // deleted, held before any other check); every licence-order case here is about a draft that still exists.
    await put(`users/${UID}/eventDrafts/${d}`, { status: 'draft' })
    const items = o.items ?? []
    const services = items.reduce((a, i) => a + Number(i.totalPaise), 0)
    if (items.length) { trees.add(`eventServiceAllowances/${d}`); await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: o.ledgerOwner ?? UID }) }
    const cap = { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, basePaise: 15_000, gstPaise: 2_700, totalPaise: 17_700 }
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: UID, purpose: 'purchase', status: 'created', tier: o.tier ?? 'free', commercialModel: 'capacity',
      amountPaise: 17_700 + services, razorpayAmountPaise: 17_700 + services, razorpayOrderId: rzp, currency: 'INR', capacityChange: cap,
      ...(items.length ? { serviceItems: items, servicesTotalPaise: services } : {}),
    })
    return { d, orderId, rzp, amount: 17_700 + services }
  }

  const input = (order: Record<string, unknown>, o: { paymentId: string; amount?: number; currency?: string; status?: string; rzp?: string }) => ({
    order: order as never, razorpayOrderId: o.rzp ?? String(order.razorpayOrderId), paymentId: o.paymentId,
    amountPaise: o.amount ?? Number(order.razorpayAmountPaise), currency: o.currency ?? 'INR', gatewayStatus: o.status ?? 'captured', source: 'webhook' as const,
  })

  async function wipe() {
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    for (const p of trees) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    for (const id of payments) for (const x of (await adminDb.collection('suspiciousPayments').where('paymentId', '==', id).get()).docs) await x.ref.delete()
    for (const e of entities) {
      for (const [col, field] of [['licenseHistory', 'eventId'], ['licenseHistory', 'orderId'], ['adminAuditLogs', 'entityId']] as const) {
        for (const x of (await adminDb.collection(col).where(field, '==', e).get()).docs) await x.ref.delete()
      }
    }
    for (const x of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', SUPER).get()).docs) await x.ref.delete()
    paths.clear(); trees.clear(); payments.clear(); entities.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    S = await import('@/lib/licensing/serviceOrderSettlement')
    M = await import('@/lib/licensing/manualRefundHold')
    ;({ inclusiveTaxablePaise } = await import('@/lib/licensing/serviceAllowances'))
  }, T)
  beforeEach(async () => {
    h.applyThrows = 0; h.addonThrows = 0; h.holdThrows = 0; h.refunds.clear(); h.refundCalls = 0; h.notified.length = 0; h.admin = ''
    await wipe()
  }, T)
  afterAll(wipe, T)

  // ═══ existing success paths (behaviour preserved) ════════════════════════════════════════════════
  it('SUCCESS · capacity: the webhook applies it once; a duplicate delivery is an idempotent 200', async () => {
    const c = await capacityOrder()
    const p = pay('cap')
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(700)
    expect((await get(`licenseOrders/${c.orderId}`))).toMatchObject({ status: 'paid', razorpayPaymentId: p })
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await adminDb.collection('licenseHistory').where('orderId', '==', c.orderId).get()).size).toBe(1)
    expect(await holdOf(c.orderId)).toBeUndefined()
    expect(h.notified).toContain(c.orderId)
  }, T)

  it('SUCCESS · add-on: the webhook applies the units once and frees the add-on slot; the shared function reports already_applied after', async () => {
    const a = await addonOrder()
    const p = pay('add')
    expect((await webhook({ id: p, order_id: a.rzp, amount: a.amount })).status).toBe(200)
    const l = (await get(`eventServiceAllowances/${a.d}`))!
    expect(l.whatsapp.purchased).toBe(10)
    expect(l.pendingAddonOrderId ?? null).toBeNull()
    const again = await S.settleCapturedAddonPayment(input((await get(`licenseOrders/${a.orderId}`))!, { paymentId: p }))
    expect(again).toEqual({ kind: 'already_applied', detail: 'addon_already_applied' })
    expect((await get(`eventServiceAllowances/${a.d}`))!.whatsapp.purchased).toBe(10)
  }, T)

  // ═══ P2-3 · permanent outcomes are durably HELD and acknowledged ════════════════════════════════
  it('CAPACITY EVENT MISSING · held (order failed + one deterministic hold with the full payment identity); redelivery changes nothing', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const p = pay('nomiss')
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    const hold = await holdOf(c.orderId)
    expect(hold).toMatchObject({
      kind: 'license_remainder_hold', status: 'open', reason: 'capacity_event_missing', failReason: 'capacity_event_missing',
      failDetail: 'event_or_snapshot_missing', paymentId: p, orderId: c.rzp, licenseOrderId: c.orderId, amountPaise: c.amount,
      currency: 'INR', purpose: 'capacity_increase', organizerUid: UID, eventId: c.slug, source: 'license_capacity', detectedBy: ['webhook'],
    })
    expect(await get(`licenseOrders/${c.orderId}`)).toMatchObject({ status: 'failed', failReason: 'capacity_event_missing', manualRefundHoldId: `license_hold_${c.orderId}` })
    const before = (await adminDb.doc(`failedRefunds/license_hold_${c.orderId}`).get()).updateTime!.toMillis()
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await adminDb.doc(`failedRefunds/license_hold_${c.orderId}`).get()).updateTime!.toMillis()).toBe(before)
    expect(await get(`failedRefunds/license_dup_${p}`)).toBeUndefined()
    expect(h.refundCalls).toBe(0)
  }, T)

  it('UNDERPAID CAPACITY · Razorpay amount below the order total: held order_underpaid, nothing applied', async () => {
    const c = await capacityOrder({ razorpayAmountPaise: 20_000 })
    const p = pay('under')
    expect((await webhook({ id: p, order_id: c.rzp, amount: 20_000 })).status).toBe(200)
    expect(await holdOf(c.orderId)).toMatchObject({ reason: 'order_underpaid', amountPaise: 20_000, paymentId: p, status: 'open' })
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(500)
  }, T)

  it('UNRESOLVED LICENCE TIER · held license_unresolved_tier (never activated against a guessed tier); redelivery idempotent', async () => {
    const l = await licenceOrder({ tier: `p2s_gone_tier_${P}` })
    const p = pay('tier')
    expect((await webhook({ id: p, order_id: l.rzp, amount: l.amount })).status).toBe(200)
    expect(await holdOf(l.orderId)).toMatchObject({ reason: 'license_unresolved_tier', failDetail: `tier:p2s_gone_tier_${P}`, paymentId: p, amountPaise: l.amount, currency: 'INR', purpose: 'purchase', status: 'open' })
    expect(await get(`licenseOrders/${l.orderId}`)).toMatchObject({ status: 'failed', failReason: 'license_unresolved_tier' })
    expect((await webhook({ id: p, order_id: l.rzp, amount: l.amount })).status).toBe(200)
    expect(await get(`failedRefunds/license_dup_${p}`)).toBeUndefined()
  }, T)

  it('LICENCE SERVICE LINES UNAPPLICABLE (ledger owned by another account) · held and acknowledged — no endless retry, nothing granted', async () => {
    const l = await licenceOrder({ items: [WA(10)], ledgerOwner: OTHER })
    const p = pay('licown')
    expect((await webhook({ id: p, order_id: l.rzp, amount: l.amount })).status).toBe(200)
    expect(await holdOf(l.orderId)).toMatchObject({ reason: 'license_service_unapplicable', failDetail: 'ledger_owner_mismatch', paymentId: p })
    expect((await get(`eventServiceAllowances/${l.d}`))!).toMatchObject({ organizerUid: OTHER })
    expect((await get(`eventServiceAllowances/${l.d}`))!.whatsapp).toBeUndefined()
  }, T)

  it('ADD-ON OWNER MISMATCH · held addon_unapplicable, the add-on slot is released, the foreign ledger untouched', async () => {
    const a = await addonOrder({ ledgerOwner: OTHER })
    const p = pay('addown')
    expect((await webhook({ id: p, order_id: a.rzp, amount: a.amount })).status).toBe(200)
    expect(await holdOf(a.orderId)).toMatchObject({ reason: 'addon_unapplicable', failDetail: 'ledger_owner_mismatch', paymentId: p, purpose: 'addon', status: 'open' })
    expect(await get(`licenseOrders/${a.orderId}`)).toMatchObject({ status: 'failed', failReason: 'addon_unapplicable' })
    const ledger = (await get(`eventServiceAllowances/${a.d}`))!
    expect(ledger.pendingAddonOrderId).toBeNull()
    expect(ledger.organizerUid).toBe(OTHER)
    expect(ledger.whatsapp).toBeUndefined()
  }, T)

  it('SERVICE NOT RELEASED · an add-on for an unreleased service (ID badges) is held, never granted', async () => {
    const total = 100 * 20
    const base = inclusiveTaxablePaise(total, 18)
    const a = await addonOrder({ items: [{ service: 'print_badges', quantity: 100, unitPricePaise: 20, totalPaise: total, basePaise: base, gstPaise: total - base, gstRatePercent: 18, priceMode: 'inclusive', onExhausted: 'block' }] })
    const p = pay('unrel')
    expect((await webhook({ id: p, order_id: a.rzp, amount: a.amount })).status).toBe(200)
    expect(await holdOf(a.orderId)).toMatchObject({ reason: 'addon_unapplicable', failDetail: 'service_not_released', paymentId: p })
    expect((await get(`eventServiceAllowances/${a.d}`))!.print_badges).toBeUndefined()
  }, T)

  it('CAPACITY SERVICE LINES UNAPPLICABLE · a capacity order whose bundled lines hit a foreign ledger is held; capacity unchanged', async () => {
    const c = await capacityOrder({ items: [WA(5)], ledgerOwner: OTHER })
    const p = pay('capown')
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect(await holdOf(c.orderId)).toMatchObject({ reason: 'capacity_service_unapplicable', failDetail: 'ledger_owner_mismatch' })
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(500)
  }, T)

  // ═══ mismatches · payment-keyed review hold, order untouched ════════════════════════════════════
  it('AMOUNT / CURRENCY MISMATCH · a review hold keyed by the payment (flagged once); the order is untouched and still settles with the right payment', async () => {
    const c = await capacityOrder()
    const bad = pay('amt'), usd = pay('usd'), good = pay('good')
    expect((await webhook({ id: bad, order_id: c.rzp, amount: c.amount - 1 })).status).toBe(200)
    expect((await webhook({ id: bad, order_id: c.rzp, amount: c.amount - 1 })).status).toBe(200)   // redelivery
    expect(await get(`failedRefunds/license_review_${bad}`)).toMatchObject({
      kind: 'license_payment_review', status: 'review', reason: 'amount_mismatch', amountPaise: c.amount - 1, expectedAmountPaise: c.amount,
      currency: 'INR', paymentId: bad, orderId: c.rzp, licenseOrderId: c.orderId, purpose: 'capacity_increase', organizerUid: UID,
    })
    expect(await suspicious(bad)).toBe(1)
    expect((await webhook({ id: usd, order_id: c.rzp, amount: c.amount, currency: 'USD' })).status).toBe(200)
    expect(await get(`failedRefunds/license_review_${usd}`)).toMatchObject({ reason: 'currency_mismatch', currency: 'USD', status: 'review' })
    expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe('created')
    expect((await webhook({ id: good, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(700)
  }, T)

  it('ORDER MISMATCH · a payment captured on a different Razorpay order than the one the order carries is held for review, never applied', async () => {
    const a = await addonOrder()
    const p = pay('ord')
    const r = await S.settleCapturedAddonPayment(input((await get(`licenseOrders/${a.orderId}`))!, { paymentId: p, rzp: `order_p2s_other_${P}` }))
    expect(r).toMatchObject({ kind: 'held', reason: 'order_mismatch', holdId: `license_review_${p}`, created: true })
    expect(await get(`failedRefunds/license_review_${p}`)).toMatchObject({ expectedRazorpayOrderId: a.rzp, orderId: `order_p2s_other_${P}` })
    expect((await get(`licenseOrders/${a.orderId}`))!.status).toBe('created')
    expect((await get(`eventServiceAllowances/${a.d}`))!.whatsapp).toBeUndefined()
  }, T)

  // ═══ idempotency ══════════════════════════════════════════════════════════════════════════════════
  it('REPEATED HOLD CREATION · one deterministic record; concurrent and repeated calls never create a second', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const p = pay('rep')
    const order = (await get(`licenseOrders/${c.orderId}`))!
    const out = await Promise.all([1, 2, 3, 4].map(() => S.settleCapturedCapacityPayment(input(order, { paymentId: p }))))
    expect(out.every(o => o.kind === 'held' && o.holdId === `license_hold_${c.orderId}`)).toBe(true)
    expect(out.filter(o => o.kind === 'held' && o.created)).toHaveLength(1)
    const direct = await M.recordManualRefundHold({ orderDocId: c.orderId, razorpayOrderId: c.rzp, paymentId: p, amountPaise: c.amount, eventId: c.slug, reason: 'capacity_event_missing', source: 'license_capacity', failReason: 'capacity_event_missing' })
    expect(direct).toEqual({ holdId: `license_hold_${c.orderId}`, created: false })
    expect((await adminDb.collection('failedRefunds').where('licenseOrderId', '==', c.orderId).get()).size).toBe(1)
  }, T)

  it('A DIFFERENT payment on an already-held order · its own payment-keyed duplicate hold (never granted); its redelivery changes nothing', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const first = pay('h1'), second = pay('h2')
    await webhook({ id: first, order_id: c.rzp, amount: c.amount })
    expect((await webhook({ id: second, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect(await get(`failedRefunds/license_dup_${second}`)).toMatchObject({ kind: 'license_duplicate_payment', status: 'open', paymentId: second, creditedPaymentId: first })
    expect((await webhook({ id: second, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await get(`failedRefunds/license_dup_${second}`))!.detectedBy).toEqual(['webhook'])
    expect((await get(`failedRefunds/license_hold_${c.orderId}`))!.paymentId).toBe(first)
  }, T)

  it('FAIL CLOSED · a NEW payment on a refunded / refunding / expired / failed-without-hold order is a review hold; the order’s own payment again is a no-op', async () => {
    for (const status of ['refunded', 'refunding', 'expired', 'failed']) {
      const c = await capacityOrder()
      const credited = pay(`own_${status}`), fresh = pay(`new_${status}`)
      await adminDb.doc(`licenseOrders/${c.orderId}`).set({ status, razorpayPaymentId: credited, ...(status === 'failed' ? { failReason: `p2s_other_${P}` } : {}) }, { merge: true })
      expect((await webhook({ id: credited, order_id: c.rzp, amount: c.amount })).status).toBe(200)
      expect(await get(`failedRefunds/license_review_${credited}`)).toBeUndefined()
      expect((await webhook({ id: fresh, order_id: c.rzp, amount: c.amount })).status).toBe(200)
      expect((await webhook({ id: fresh, order_id: c.rzp, amount: c.amount })).status).toBe(200)   // redelivery
      expect(await get(`failedRefunds/license_review_${fresh}`), status).toMatchObject({ kind: 'license_payment_review', status: 'review', reason: 'order_not_payable', paymentId: fresh, amountPaise: c.amount, licenseOrderId: c.orderId })
      expect(await suspicious(fresh)).toBe(1)
      expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe(status)     // the order is untouched
      expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(500)
    }
  }, T)

  it('ALREADY ACCOUNTED (RD-L6 D2, unchanged) · a refunded / refunding order that records no other payment gets no hold — the refund is for this payment', async () => {
    for (const status of ['refunded', 'refunding']) {
      const c = await capacityOrder()
      const p = pay(`l6_${status}`)
      await adminDb.doc(`licenseOrders/${c.orderId}`).set({ status }, { merge: true })
      expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
      expect(await get(`failedRefunds/license_review_${p}`), status).toBeUndefined()
      expect(await holdOf(c.orderId)).toBeUndefined()
    }
  }, T)

  it('FAIL CLOSED · a pre-04B stale order already refunded under the old rule (staleRefundId) gets no new hold for its payment', async () => {
    const c = await capacityOrder()
    const p = pay('legacy')
    await adminDb.doc(`licenseOrders/${c.orderId}`).set({ status: 'refunded', staleRefundId: `rfnd_legacy_${P}` }, { merge: true })
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect(await get(`failedRefunds/license_review_${p}`)).toBeUndefined()
    expect(await holdOf(c.orderId)).toBeUndefined()
  }, T)

  // ═══ transient failures stay retryable ════════════════════════════════════════════════════════════
  it('TRANSIENT · apply transaction unavailable ⇒ 500, nothing recorded; the redelivery applies exactly once', async () => {
    const c = await capacityOrder()
    const p = pay('tr1')
    h.applyThrows = 1
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(500)
    expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe('created')
    expect(await holdOf(c.orderId)).toBeUndefined()
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(700)
  }, T)

  it('TRANSIENT · add-on transaction aborted ⇒ 500 (not mistaken for a permanent error); the redelivery applies', async () => {
    const a = await addonOrder()
    const p = pay('tr2')
    h.addonThrows = 1
    expect((await webhook({ id: p, order_id: a.rzp, amount: a.amount })).status).toBe(500)
    expect(await holdOf(a.orderId)).toBeUndefined()
    expect((await get(`licenseOrders/${a.orderId}`))!.status).toBe('created')
    expect((await webhook({ id: p, order_id: a.rzp, amount: a.amount })).status).toBe(200)
    expect((await get(`eventServiceAllowances/${a.d}`))!.whatsapp.purchased).toBe(10)
  }, T)

  it('TRANSIENT · the HOLD write fails ⇒ 500 (never a silent 200); the redelivery records the hold once', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const p = pay('tr3')
    h.holdThrows = 1
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(500)
    expect(await holdOf(c.orderId)).toBeUndefined()
    expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe('created')
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount })).status).toBe(200)
    expect(await holdOf(c.orderId)).toMatchObject({ reason: 'capacity_event_missing', paymentId: p })
  }, T)

  // ═══ unknown gateway status ═══════════════════════════════════════════════════════════════════════
  it('UNKNOWN / AUTHORISED-ONLY gateway status · never settled, never held, never treated as unpaid', async () => {
    const c = await capacityOrder()
    const a = await addonOrder()
    const p = pay('unk')
    for (const status of ['authorized', 'unknown', 'failed', '']) {
      expect(await S.settleCapturedCapacityPayment(input((await get(`licenseOrders/${c.orderId}`))!, { paymentId: p, status }))).toEqual({ kind: 'no_action', reason: 'not_captured' })
      expect(await S.settleCapturedAddonPayment(input((await get(`licenseOrders/${a.orderId}`))!, { paymentId: p, status }))).toEqual({ kind: 'no_action', reason: 'not_captured' })
    }
    expect((await webhook({ id: p, order_id: c.rzp, amount: c.amount }, 'payment.authorized')).status).toBe(200)
    for (const o of [c.orderId, a.orderId]) {
      expect((await get(`licenseOrders/${o}`))).toMatchObject({ status: 'created' })
      expect((await get(`licenseOrders/${o}`))!.failReason).toBeUndefined()
      expect(await holdOf(o)).toBeUndefined()
    }
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(500)
  }, T)

  // ═══ existing Super Admin workflows on the new holds ══════════════════════════════════════════════
  it('WORKFLOW · an OPEN unfulfillable hold is refunded only by an explicit Super Admin retry (gateway checked first), exactly once', async () => {
    const c = await capacityOrder()
    await adminDb.doc(`events/${c.slug}`).delete()
    const p = pay('wf1')
    await webhook({ id: p, order_id: c.rzp, amount: c.amount })
    expect(h.refundCalls).toBe(0)                                            // never automatic
    const { POST: retry } = await import('@/app/api/admin/failed-refunds/[id]/retry/route')
    const id = `license_hold_${c.orderId}`
    const call = () => retry(new NextRequest('http://localhost/x', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify({ reason: 'refund the held capacity payment' }) }), { params: Promise.resolve({ id }) })
    expect((await call()).status).toBe(403)                                  // not a Super Admin
    h.admin = SUPER
    expect((await call()).status).toBe(200)
    expect(h.refundCalls).toBe(1)
    expect(h.refunds.get(p)).toEqual([expect.objectContaining({ amount: c.amount })])
    expect((await get(`failedRefunds/${id}`))!.status).toBe('retried')
    expect((await call()).status).toBe(409)                                  // not twice
    expect(h.refundCalls).toBe(1)
  }, T)

  it('WORKFLOW · a REVIEW (mismatch) hold cannot be retried until a Super Admin approves it; then refunded once', async () => {
    const c = await capacityOrder()
    const p = pay('wf2')
    await webhook({ id: p, order_id: c.rzp, amount: c.amount - 5 })
    const id = `license_review_${p}`
    h.admin = SUPER
    const { POST: retry } = await import('@/app/api/admin/failed-refunds/[id]/retry/route')
    const { POST: review } = await import('@/app/api/admin/failed-refunds/[id]/review/route')
    const req = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, body: JSON.stringify(body) })
    const ctx = { params: Promise.resolve({ id }) }
    expect((await retry(req({ reason: 'try to refund it' }), ctx)).status).toBe(409)
    expect(h.refundCalls).toBe(0)
    expect((await review(req({ action: 'approve_refund', reason: 'wrong amount captured' }), ctx)).status).toBe(200)
    expect(await get(`failedRefunds/${id}`)).toMatchObject({ status: 'open', reviewApproval: { by: SUPER } })
    expect((await retry(req({ reason: 'refund the mismatched payment' }), ctx)).status).toBe(200)
    expect(h.refunds.get(p)).toEqual([expect.objectContaining({ amount: c.amount - 5 })])
    expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe('created')     // the order itself is untouched
  }, T)
})
