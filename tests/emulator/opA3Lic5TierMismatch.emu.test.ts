// OP-A3 · LIC-5 — a licence payment never becomes a different tier, capacity or service entitlement than the one paid
// for — proved on REAL Firestore through the REAL routes (purchase → Razorpay → confirm / signed webhook → publish).
//
// Historical TIER orders (non-capacity, a real tier id) cannot be mapped to the catalog they were bought from: orders
// carry no licence version and `starter` / `professional` / `enterprise` exist in BOTH V1 and V2 with different
// entitlements, while `growth` is V1-only. Business decision (2026-11-10): publish FAILS CLOSED for every such order
// and records an open review; a Super Admin honours it (today's reading) or makes it a refund hold (Failed Refunds).
// Capacity orders are priced and granted by their OWN snapshot; their tier field is only a compatibility stamp and is
// never trusted from the browser, and the licence is linked to a paid capacity order by its commercial model.
// No refund / payout call is made.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `lic5_key_${P}`
const WHSEC = `lic5_whsec_${P}`
const UID = `lic5-org-${P}`
const SUPER = `lic5-super-${P}`

const h = vi.hoisted(() => ({
  seq: 0, refundCalls: 0, admin: '' as string,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic5_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lic5', RAZORPAY_KEY_SECRET: `lic5_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic5_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic5-org-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = { callerUid: `lic5-org-${process.pid}`, workspaceUid: `lic5-org-${process.pid}`, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin || null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === `lic5-super-${process.pid}` ? h.admin : null),
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

/** A draft that passes every publish requirement (the publishCapacityHardening shape). */
function draftDoc(id: string, extra: Record<string, unknown> = {}) {
  return {
    id, uid: UID, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
    eventType: 'sports', eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
    visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
    pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{
      id: 'pass_0', name: '10K', code: 'TENK', description: 'Ten kilometres.', type: 'paid', price: 1500,
      earlyBirdEnabled: false, earlyBirdPrice: null, earlyBirdEndDate: '', unlimited: true, quantity: null,
      minPurchase: 1, maxPurchase: 5, hideWhenSoldOut: false, salesStartDate: '2026-01-01', salesEndDate: '2099-12-30',
      showRemainingSeats: true, visibility: 'public', featured: false, benefits: ['Medal'], customBenefits: [],
      raceDetails: null, eventType: 'sports', eventSubtype: 'running',
      advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] }, status: 'active' }] },
    registrationForm: { template: 'standard', fields: [
      { id: 'f0', label: 'T-shirt size', type: 'select', required: true, placeholder: '', helpText: '', options: ['S', 'M', 'L'], linkedPassIds: [] }] },
    eventDetails: {
      info: { name: `Lic5 ${id}`, tagline: 'Tier mismatch',
        description: 'An event used to verify that a licence payment never becomes a different entitlement. '.repeat(3),
        coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
      schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' },
      venue: { type: 'physical', physical: { name: 'Cubbon Park', address: 'MG Road', city: 'Bengaluru', state: 'Karnataka' } },
      organizer: { name: 'Lic5 Events', email: 'lic5@example.test', phone: '+919999999999', website: 'https://example.test' },
    },
    communicationBilling: null, licenseTier: 'free', publishedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  }
}

describeEmu('OP-A3 · LIC-5 · a licence payment never becomes another tier / capacity / entitlement', () => {
  let db: import('firebase-admin/firestore').Firestore
  let webhook: (r: NextRequest) => Promise<Response>
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm: (r: NextRequest) => Promise<Response>
  let publish: (r: NextRequest) => Promise<Response>
  let route: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response> }
  let n = 0

  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })
  async function seedDraft(extra: Record<string, unknown> = {}) {
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true }, { merge: true })
    const id = `lic5-d${++n}-${P}`
    await db.doc(`users/${UID}/eventDrafts/${id}`).set(draftDoc(id, extra))
    return id
  }
  /** A HISTORICAL tier order exactly as checkout/confirm wrote them before retirement (no version, no capacity model). */
  async function seedTierOrder(id: string, tier: string, amountPaise: number, over: Record<string, unknown> = {}) {
    await db.doc(`licenseOrders/lic_${id}`).set({
      orderId: `lic_${id}`, eventId: id, organizerUid: UID, tier, fromTier: null, purpose: 'purchase',
      amountPaise, currency: 'INR', status: 'paid', razorpayOrderId: `order_lic5_hist_${id}`,
      razorpayPaymentId: `pay_lic5_hist_${n}x${P}`, razorpayAmountPaise: amountPaise,
      createdAt: new Date('2026-06-01T00:00:00Z'), updatedAt: new Date('2026-06-01T00:00:00Z'), paidAt: new Date('2026-06-01T00:00:00Z'), ...over,
    })
    return `pay_lic5_hist_${n}x${P}`
  }
  async function doPublish(id: string) {
    const res = await publish(req({ draftId: id }))
    return { status: res.status, body: await res.json() as { reason?: string; error?: string; slug?: string } }
  }
  const order = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).data()!
  const licence = async (slug: string) => (await db.doc(`eventLicenses/${slug}`).get()).data()!
  const event = async (slug: string) => (await db.doc(`events/${slug}`).get()).data()!
  const published = async (id: string) => !(await db.collection('events').where('draftId', '==', id).get()).empty
  const capture = (o: { rzp: string; amount: number }) => {
    const paymentId = `pay_lic5x${++h.seq}x${P}`
    h.payments.set(paymentId, { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', amount_refunded: 0 })
    return paymentId
  }
  const confirmWith = (id: string, o: { rzp: string }, paymentId: string, extra: Record<string, unknown> = {}) => confirm(req({
    eventId: id, razorpay_order_id: o.rzp, razorpay_payment_id: paymentId,
    razorpay_signature: crypto.createHmac('sha256', SECRET).update(`${o.rzp}|${paymentId}`).digest('hex'), ...extra,
  }))
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let evn = 0
  const post = (body: string) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': `evt_lic5_${P}_${++evn}` } }))
  const captured = (o: { rzp: string; amount: number }, paymentId: string) => JSON.stringify({ entity: 'event', event: 'payment.captured', created_at: 1_790_000_000,
    payload: { payment: { entity: { id: paymentId, order_id: o.rzp, amount: o.amount, currency: 'INR', status: 'captured', notes: [] } } } })
  const refund = (rzp: string, paymentId: string, refundId: string, amount: number) => JSON.stringify({ entity: 'event', event: 'refund.processed', created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: paymentId, order_id: rzp, amount, currency: 'INR', status: 'captured', notes: [] } } } })
  /** The real capacity purchase: draft at `capacity`, `lic_` capacity order + Razorpay order. */
  async function capacityOrder(capacity: number) {
    const id = await seedDraft({ registrationCapacity: capacity })
    const before = h.orders.length
    const r = await purchase(req({ eventId: id, capacity }))
    expect(r.status).toBe(200)
    const rz = h.orders[before]
    return { id, rzp: rz.id, amount: rz.amount }
  }
  const decide = (orderId: string, decision: string, requestId: string, as = SUPER) => {
    h.admin = as
    return route.POST(new NextRequest('http://x/x', { method: 'POST', headers: { authorization: 'Bearer t' },
      body: JSON.stringify({ confirm: true, action: 'resolve_legacy_tier', orderId, decision, reason: 'checked the original purchase', requestId }) }))
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    route = await import('@/app/api/admin/licenses/payment-reversals/route') as never
  }, T)

  // ═══ historical TIER orders — held, never guessed ═══════════════════════════════════════════════════════

  it('a paid tier order whose id exists in BOTH catalogs (professional) is HELD: nothing published or consumed; repeat publishes change nothing', async () => {
    const id = await seedDraft()
    await seedTierOrder(id, 'professional', 2_49_900)               // V1 Professional price (5,000 regs in V1; 2,500 in V2)
    for (let i = 0; i < 2; i++) {
      const r = await doPublish(id)
      expect([r.status, r.body.reason]).toEqual([409, 'LEGACY_TIER_REVIEW_REQUIRED'])
    }
    expect(await published(id)).toBe(false)
    const o = await order(`lic_${id}`)
    expect(o).toMatchObject({ status: 'paid', legacyTierReview: { state: 'open', tier: 'professional', amountPaise: 2_49_900, readAsVersion: 2, detectedBy: 'publish' } })
    expect(o.consumed).toBeUndefined()
    expect((await db.doc(`users/${UID}/eventDrafts/${id}`).get()).data()!.status).toBe('draft')
    h.admin = SUPER
    const list = await (await route.GET(new NextRequest('http://x/x?legacyTierReviews=1', { headers: { authorization: 'Bearer t' } }))).json() as { items: Array<{ orderId: string }> }
    expect(list.items.map(i => i.orderId)).toContain(`lic_${id}`)
  }, T)

  it('a V1-ONLY tier (growth) is HELD — it used to be consumed with no entitlement and no licence link', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(id, 'growth', 99_900)
    const r = await doPublish(id)
    expect([r.status, r.body.reason]).toEqual([409, 'LEGACY_TIER_REVIEW_REQUIRED'])
    expect(await published(id)).toBe(false)
    expect((await order(`lic_${id}`)).consumed).toBeUndefined()
  }, T)

  it('Super Admin honour_current: only a Super Admin, with a reason; audited; idempotent per requestId; publish then links + consumes the order', async () => {
    const id = await seedDraft()
    await seedTierOrder(id, 'enterprise', 7_99_900)
    expect((await doPublish(id)).status).toBe(409)
    expect((await decide(`lic_${id}`, 'honour_current', `lic5req${n}a`, `plain-${P}`)).status).toBe(403)
    expect((await decide(`lic_${id}`, 'grant_more', `lic5req${n}b`)).status).toBe(400)
    const ok = await decide(`lic_${id}`, 'honour_current', `lic5req${n}c`)
    expect(await ok.json()).toMatchObject({ ok: true, duplicate: false, decision: 'honour_current' })
    expect(await (await decide(`lic_${id}`, 'honour_current', `lic5req${n}c`)).json()).toMatchObject({ ok: true, duplicate: true })
    expect((await decide(`lic_${id}`, 'refund_hold', `lic5req${n}c`)).status).toBe(409)      // requestId reused for another decision
    expect((await db.doc(`adminAuditLogs/lic_legacy_tier_lic5req${n}c`).get()).data()).toMatchObject({ action: 'license.legacy_tier_reviewed', adminUid: SUPER })
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'enterprise', orderId: `lic_${id}`, amountPaise: 7_99_900 })
    expect(await order(`lic_${id}`)).toMatchObject({ consumed: true, legacyTierReview: { state: 'resolved', decision: 'honour_current', resolvedBy: SUPER } })
  }, T)

  it('Super Admin refund_hold: the order becomes THE manual-refund hold (Failed Refunds); the draft then publishes as an unpaid draft, nothing granted from the order', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    const paymentId = await seedTierOrder(id, 'starter', 99_900)    // V1 Starter was free; V2 Starter is a paid 1,000 tier
    expect((await doPublish(id)).status).toBe(409)
    const res = await decide(`lic_${id}`, 'refund_hold', `lic5req${n}d`)
    expect(await res.json()).toMatchObject({ ok: true, decision: 'refund_hold', holdId: `license_hold_lic_${id}` })
    expect((await db.doc(`failedRefunds/license_hold_lic_${id}`).get()).data()).toMatchObject({
      status: 'open', paymentId, amountPaise: 99_900, reason: 'license_unresolved_tier', failDetail: 'legacy_tier:starter' })
    expect(await order(`lic_${id}`)).toMatchObject({ status: 'failed', failReason: 'legacy_tier_unverified', manualRefundHoldId: `license_hold_lic_${id}` })
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', orderId: null, amountPaise: 0 })
    expect((await event(r.body.slug!)).totalCapacity).toBe(100)
    expect((await order(`lic_${id}`)).consumed).toBeUndefined()
    expect(h.refundCalls).toBe(0)
  }, T)

  it('LIC-1 preserved: a held tier order refunded at Razorpay records its reversal; after honour_current the licence carries it (new seats blocked)', async () => {
    const id = await seedDraft()
    const paymentId = await seedTierOrder(id, 'professional', 1_49_900)
    expect((await doPublish(id)).status).toBe(409)
    expect((await post(refund(`order_lic5_hist_${id}`, paymentId, `rfnd_lic5r${P}`, 1_49_900))).status).toBe(200)
    expect((await order(`lic_${id}`)).paymentReversal).toMatchObject({ state: 'reversed' })
    expect((await doPublish(id)).status).toBe(409)                  // still held — a refund never releases the review
    await decide(`lic_${id}`, 'honour_current', `lic5req${n}e`)
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect((await licence(r.body.slug!)).paymentReversals?.[`lic_${id}`]).toBeTruthy()
  }, T)

  // ═══ CAPACITY orders — granted by their own snapshot; the tier is a stamp nobody can steer ════════════════

  it('capacity purchase → browser confirm that claims tier=enterprise → publish: tier stays the stamp, capacity = what was paid, licence linked', async () => {
    const o = await capacityOrder(500)
    const pay = capture(o)
    expect((await confirmWith(o.id, o, pay, { tier: 'enterprise', capacity: 5000, amountPaise: 1 })).status).toBe(200)
    const paid = await order(`lic_${o.id}`)
    expect(paid).toMatchObject({ status: 'paid', tier: 'free', commercialModel: 'capacity', amountPaise: o.amount, razorpayPaymentId: pay })
    expect(paid.capacityChange.capacity).toBe(500)
    const r = await doPublish(o.id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', commercialModel: 'capacity', capacity: 500, orderId: `lic_${o.id}`, amountPaise: o.amount })
    expect((await event(r.body.slug!)).totalCapacity).toBe(500)
    expect((await order(`lic_${o.id}`)).consumed).toBe(true)
  }, T)

  it('a paid CAPACITY order whose tier stamp is not the current one (a future version change / inconsistent stamp) is linked by its model — never held, never unlinked', async () => {
    const o = await capacityOrder(500)
    const pay = capture(o)
    expect((await confirmWith(o.id, o, pay)).status).toBe(200)
    await db.doc(`licenseOrders/lic_${o.id}`).update({ tier: 'starter' })   // the stamp a version-1 capacity order would carry
    const r = await doPublish(o.id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', capacity: 500, orderId: `lic_${o.id}`, amountPaise: o.amount })
    expect((await order(`lic_${o.id}`)).legacyTierReview).toBeUndefined()
  }, T)

  it('commercial terms changed AFTER checkout: settlement charges and grants the order\'s frozen snapshot, never today\'s price', async () => {
    const o = await capacityOrder(437)
    const snapBefore = (await order(`lic_${o.id}`)).capacityChange
    const { businessConfig } = await import('@/lib/config/businessConfigService')
    const CFG = 'system/businessConfiguration'
    const backup = (await db.doc(CFG).get()).data()
    await db.doc(CFG).set({ licensing: { commercial: { activationRatePaise: 999 } } }, { merge: true }); businessConfig.invalidateCache()
    try {
      const pay = capture(o)
      expect((await post(captured(o, pay))).status).toBe(200)
      const paid = await order(`lic_${o.id}`)
      expect(paid).toMatchObject({ status: 'paid', amountPaise: o.amount, razorpayPaymentId: pay })
      expect(paid.capacityChange).toEqual(snapBefore)
      const r = await doPublish(o.id)
      expect(r.status).toBe(200)
      expect((await event(r.body.slug!)).totalCapacity).toBe(437)
      expect(await licence(r.body.slug!)).toMatchObject({ orderId: `lic_${o.id}`, amountPaise: o.amount, capacity: 437 })
    } finally {
      if (backup) await db.doc(CFG).set(backup); else await db.doc(CFG).delete().catch(() => null)
      businessConfig.invalidateCache()
    }
  }, T)

  it('webhook ‖ confirm ‖ webhook on one capacity payment, then publish: one activation, one history row, one licence, linked', async () => {
    const o = await capacityOrder(800)
    const pay = capture(o)
    const rs = await Promise.all([post(captured(o, pay)), confirmWith(o.id, o, pay), post(captured(o, pay))])
    for (const r of rs) expect(r.status).toBe(200)
    expect((await db.collection('licenseHistory').where('eventId', '==', o.id).get()).size).toBe(1)
    const [a, b] = await Promise.all([doPublish(o.id), doPublish(o.id)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    const slug = (a.body.slug ?? b.body.slug)!
    expect(await licence(slug)).toMatchObject({ orderId: `lic_${o.id}`, capacity: 800 })
    expect((await db.collection('events').where('draftId', '==', o.id).get()).size).toBe(1)
  }, T)

  it('PAY-9 preserved: a capacity payment fully refunded before settlement is never activated, so publish still requires payment', async () => {
    const o = await capacityOrder(500)
    const pay = capture(o)
    expect((await post(refund(o.rzp, pay, `rfnd_lic5p${P}`, o.amount))).status).toBe(200)
    expect((await post(captured(o, pay))).status).toBe(200)
    expect(await order(`lic_${o.id}`)).toMatchObject({ status: 'created', captureAfterRefund: { refund: 'full' } })
    const r = await doPublish(o.id)
    expect(r.status).toBe(402)
    expect(h.refundCalls).toBe(0)
  }, T)
  // ═══ LIC-5 final verification · free tiers, ₹0 orders and the model discriminator ═══════════════════════════
  const NO_MONEY = { razorpayPaymentId: null, razorpayOrderId: null, razorpayAmountPaise: 0 }

  it('historical V1 STARTER (free, 100) at ₹0: HELD; cannot be honoured as V2 Starter (paid, 1,000) or refund-held; DECLINE closes it, identity kept, nothing granted', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(id, 'starter', 0, NO_MONEY)
    const r1 = await doPublish(id)
    expect([r1.status, r1.body.reason]).toEqual([409, 'LEGACY_TIER_REVIEW_REQUIRED'])
    expect(await order(`lic_${id}`)).toMatchObject({ status: 'paid', legacyTierReview: { state: 'open', tier: 'starter', amountPaise: 0, paymentId: null } })
    expect(await (await decide(`lic_${id}`, 'honour_current', `lic5f${n}a`)).json()).toMatchObject({ code: 'NO_CHARGE_FOR_TIER' })
    expect(await (await decide(`lic_${id}`, 'refund_hold', `lic5f${n}b`)).json()).toMatchObject({ code: 'NOTHING_TO_REFUND' })
    expect(await (await decide(`lic_${id}`, 'decline', `lic5f${n}c`)).json()).toMatchObject({ ok: true, decision: 'decline' })
    expect((await db.doc(`adminAuditLogs/lic_legacy_tier_lic5f${n}c`).get()).get('action')).toBe('license.legacy_tier_reviewed')
    const o = await order(`lic_${id}`)
    expect(o).toMatchObject({ status: 'failed', failReason: 'legacy_tier_declined', tier: 'starter', legacyTierReview: { state: 'resolved', decision: 'decline' } })
    expect((await db.doc(`failedRefunds/license_hold_lic_${id}`).get()).exists).toBe(false)   // no money ⇒ no hold
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', orderId: null, amountPaise: 0 })
    expect((await event(r.body.slug!)).totalCapacity).toBe(100)       // the capacity model's free allowance — not 1,000
    expect((await order(`lic_${id}`)).consumed).toBeUndefined()
  }, T)

  it('historical V1 STARTER never paid (status created): not a held entitlement; publish supersedes it and grants only the free allowance', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(id, 'starter', 0, { ...NO_MONEY, status: 'created' })
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', orderId: null })
    expect((await order(`lic_${id}`)).legacyTierReview).toBeUndefined()
  }, T)

  it('a priced V1 starter-id order cannot be decline-d (it took money): refund_hold or honour_current only', async () => {
    const id = await seedDraft()
    await seedTierOrder(id, 'starter', 99_900)
    expect((await doPublish(id)).status).toBe(409)
    expect(await (await decide(`lic_${id}`, 'decline', `lic5f${n}d`)).json()).toMatchObject({ code: 'ORDER_CARRIES_MONEY' })
    expect((await order(`lic_${id}`)).status).toBe('paid')
  }, T)

  it('historical V2 FREE order at ₹0 (no capacity model, no snapshot): NOT held; linked to its licence (amount 0) and consumed; only the free allowance', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(id, 'free', 0, NO_MONEY)
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'free', orderId: `lic_${id}`, amountPaise: 0 })
    expect((await event(r.body.slug!)).totalCapacity).toBe(100)
    expect(await order(`lic_${id}`)).toMatchObject({ consumed: true })
    expect((await order(`lic_${id}`)).legacyTierReview).toBeUndefined()
  }, T)

  it('historical FREE-tier order that took MONEY (a config-priced free tier): HELD — never consumed for nothing; refund_hold records it', async () => {
    const id = await seedDraft({ registrationCapacity: 100 })
    const paymentId = await seedTierOrder(id, 'free', 99_900)
    expect((await doPublish(id)).status).toBe(409)
    expect(await (await decide(`lic_${id}`, 'decline', `lic5f${n}e`)).json()).toMatchObject({ code: 'ORDER_CARRIES_MONEY' })
    expect(await (await decide(`lic_${id}`, 'refund_hold', `lic5f${n}f`)).json()).toMatchObject({ ok: true, holdId: `license_hold_lic_${id}` })
    expect((await db.doc(`failedRefunds/license_hold_lic_${id}`).get()).data()).toMatchObject({ paymentId, amountPaise: 99_900, status: 'open' })
    expect((await doPublish(id)).status).toBe(200)
  }, T)

  it('model discriminator: a NEW capacity order (snapshot) is never held; a paid capacity record WITH money but NO snapshot is held; a ₹0 snapshot-less one is not', async () => {
    const o = await capacityOrder(500)
    const pay = capture(o)
    expect((await confirmWith(o.id, o, pay)).status).toBe(200)
    expect((await order(`lic_${o.id}`)).tier).toBe('free')          // the same string a historical V2 free order carries
    const r = await doPublish(o.id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ capacity: 500, orderId: `lic_${o.id}`, amountPaise: o.amount })

    const id = await seedDraft({ registrationCapacity: 500 })
    await seedTierOrder(id, 'free', 70_800, { commercialModel: 'capacity' })   // money, no capacityChange
    expect((await doPublish(id)).body.reason).toBe('LEGACY_TIER_REVIEW_REQUIRED')

    const z = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(z, 'free', 0, { ...NO_MONEY, commercialModel: 'capacity' })
    expect((await doPublish(z)).status).toBe(200)
  }, T)

  it('missing tier: held when it carries money, not when it carries none', async () => {
    const a = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(a, 'x', 49_900, { tier: null })
    expect((await doPublish(a)).body.reason).toBe('LEGACY_TIER_REVIEW_REQUIRED')
    const b = await seedDraft({ registrationCapacity: 100 })
    await seedTierOrder(b, 'x', 0, { ...NO_MONEY, tier: null })
    expect((await doPublish(b)).status).toBe(200)
  }, T)

  it('honour_current of a 100%-coupon V2 tier order (₹0 explained by its coupon) is allowed and reads V2 limits; decisions never cross orders', async () => {
    const id = await seedDraft()
    await seedTierOrder(id, 'starter', 0, { ...NO_MONEY, couponCode: 'FULLOFF', originalPricePaise: 99_900, discountPaise: 99_900 })
    expect((await doPublish(id)).status).toBe(409)
    const reqId = `lic5honour_${id}`
    const ok = await decide(`lic_${id}`, 'honour_current', reqId)
    expect(await ok.json()).toMatchObject({ ok: true, decision: 'honour_current' })
    const other = await seedDraft()                                    // another order: the same requestId never acts on it
    await seedTierOrder(other, 'professional', 1_49_900)
    expect(await (await decide(`lic_${other}`, 'honour_current', reqId)).json()).toMatchObject({ code: 'REQUEST_ID_REUSED' })
    expect(await (await decide(`lic_${other}`, 'honour_current', `lic5other_${other}`)).json()).toMatchObject({ code: 'NO_OPEN_REVIEW' })   // never published ⇒ no review
    expect((await order(`lic_${other}`)).legacyTierReview).toBeUndefined()
    const r = await doPublish(id)
    expect(r.status).toBe(200)
    expect(await licence(r.body.slug!)).toMatchObject({ tier: 'starter', version: 2, orderId: `lic_${id}` })   // the CURRENT (V2) Starter
  }, T)
})
