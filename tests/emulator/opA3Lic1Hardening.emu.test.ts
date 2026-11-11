// OP-A3 · LIC-1 hardening — on REAL Firestore:
//   MAPPING   one order → one event (single) · several live events (ambiguous: ALL blocked, Super Admin resolves) ·
//             existing registrations untouched · concurrent registrations serialise with the block · duplicate
//             refund / dispute deliveries · resolution idempotent + audited · unrelated events untouched · a candidate
//             with no licence document is blocked through a MARKED stub · an unpublished draft ⇒ explicit 'unpublished'
//   EVIDENCE  a refund must be on record for THIS payment · recorded refund problems / a contradictory "won" keep review
//             open and never release · the Super Admin reconcile action (mocked gateway lookup) feeds the recorder
//   PUBLISH   a reversed activation on an unpublished draft never sells a seat after publication — reversal recorded
//             before publish, and reversal arriving concurrently with publish (REAL publish + purchase + confirm routes)
// The Razorpay client is an in-memory stub (orders.create / payments.fetch for the activation, a configurable refund list
// for reconcile); refund / payout endpoints are never reached.

import crypto from 'node:crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withPublishAgreement } from '../helpers/publishAgreement'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = process.pid
const SECRET = `lic1h_key_${P}`
const WHSEC = `lic1h_whsec_${P}`
const UID = `lic1h-pub-${P}`
const SUPER = `lic1h-super-${P}`
const PASS = 'pass-a'

const h = vi.hoisted(() => ({
  seq: 0, admin: '' as string, refundCalls: 0,
  orders: [] as Array<{ id: string; amount: number; currency: string }>,
  payments: new Map<string, Record<string, unknown>>(),
  refundList: new Map<string, Array<Record<string, unknown>>>(),
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic1h_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_lic1h', RAZORPAY_KEY_SECRET: `lic1h_key_${process.pid}`,
  razorpay: {
    orders: {
      create: async (o: { amount: number; currency: string }) => { const order = { id: `order_lic1h_${++h.seq}`, amount: o.amount, currency: o.currency }; h.orders.push(order); return order },
      fetchPayments: async () => ({ items: [] }),
    },
    payments: {
      fetch: async (id: string) => { const p = h.payments.get(id); if (!p) throw new Error('payment not found'); return p },
      refund: async () => { h.refundCalls++; throw new Error('refunds disabled in this suite') },
      fetchMultipleRefund: async (paymentId: string) => { const items = h.refundList.get(paymentId) ?? []; return { entity: 'collection', count: items.length, items } },
    },
  },
}))
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => ({ uid: `lic1h-pub-${process.pid}`, email: null }) }))
vi.mock('@/lib/team/workspace', async orig => {
  const uid = `lic1h-pub-${process.pid}`
  const ctx = { callerUid: uid, workspaceUid: uid, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }
  return { ...(await orig<typeof import('@/lib/team/workspace')>()), resolveWorkspaceUid: async () => ctx, authorizeWorkspace: async () => ({ ...ctx, ok: true, status: 200, error: '' }) }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin || null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === `lic1h-super-${process.pid}` ? h.admin : null),
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/events/reviewNotifications', () => ({ sendEventReviewEmail: async () => undefined }))
vi.mock('@/lib/notifications/organizerWhatsApp', () => ({ sendOrganizerWhatsApp: async () => undefined }))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => {} }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('OP-A3 · LIC-1 hardening', () => {
  let db: import('firebase-admin/firestore').Firestore
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let reversal: typeof import('@/lib/licensing/licencePaymentReversal')
  let block: typeof import('@/lib/licensing/licenceRegistrationBlock')['licenceRegistrationBlock']
  let gw: typeof import('@/lib/payments/gatewayRefunds')
  let webhook: (r: NextRequest) => Promise<Response>
  let reviewRoute: { POST: (r: NextRequest) => Promise<Response> }
  let gwRoute: { POST: (r: NextRequest) => Promise<Response> }
  let publish: (r: NextRequest) => Promise<Response>
  let purchase: (r: NextRequest) => Promise<Response>
  let confirm: (r: NextRequest) => Promise<Response>
  let n = 0

  const licence = async (slug: string) => (await db.doc(`eventLicenses/${slug}`).get()).data()
  const orderRev = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).get('paymentReversal') as Record<string, unknown> & { refundIds?: string[]; disputeIds?: string[]; history?: unknown[]; problems?: string[] } | undefined
  const sold = async (slug: string) => (await db.doc(`registrationCounters/${slug}`).get()).get('totalCount') as number
  const regsOf = async (slug: string) => (await db.collection('registrations').where('eventSlug', '==', slug).get()).size
  async function liveEvent(uid: string, d: string, slug: string, o: { licence?: 'owned' | 'none' | 'foreign'; sold?: number } = {}) {
    await db.doc(`events/${slug}`).set({
      slug, uid, draftId: d, lifecycleStatus: 'published', totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name: 'LIC1H' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [{ id: PASS, name: 'Pass A', price: 100, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    await db.doc(`registrationCounters/${slug}`).set({ eventSlug: slug, totalCount: o.sold ?? 10, passCounts: { [PASS]: o.sold ?? 10 }, revenuePaise: 0, statsVersion: 3 })
    if ((o.licence ?? 'owned') !== 'none') {
      await db.doc(`eventLicenses/${slug}`).set({ eventId: slug, organizerUid: o.licence === 'foreign' ? `someone-else-${P}` : uid, orderId: `lic_${d}`, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    }
  }
  /** A PAID activation order of draft `d`, and its live event(s). */
  async function order(o: { events: Array<{ licence?: 'owned' | 'none' | 'foreign'; sold?: number }>; eventSlugOnOrder?: boolean }) {
    const k = ++n
    const uid = `lic1h-org${k}-${P}`, d = `lic1h-d${k}-${P}`, orderId = `lic_${d}`
    const paymentId = `pay_lic1h${k}x${P}`, rzp = `order_lic1hx${k}x${P}`
    const slugs = o.events.map((_, i) => `lic1h-ev${k}-${i}-${P}`)
    for (let i = 0; i < slugs.length; i++) await liveEvent(uid, d, slugs[i], o.events[i])
    await db.doc(`licenseOrders/${orderId}`).set({
      orderId, eventId: d, organizerUid: uid, status: 'paid', purpose: 'purchase', commercialModel: 'capacity', amountPaise: 17_700, razorpayAmountPaise: 17_700,
      razorpayOrderId: rzp, razorpayPaymentId: paymentId, consumed: slugs.length > 0, ...(o.eventSlugOnOrder !== false && slugs[0] ? { eventSlug: slugs[0] } : {}),
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    // an UNRELATED event of the same organizer (another draft) — must never be touched
    const other = `lic1h-other${k}-${P}`
    await liveEvent(uid, `lic1h-otherd${k}-${P}`, other)
    return { uid, d, orderId, paymentId, rzp, slugs, other }
  }
  const register = (slug: string, uid: string, i: string) => regs.createRegistration({
    eventSlug: slug, passId: PASS, passName: 'Pass A', passCapacity: null, eventName: 'LIC1H', organizerUid: uid, attendee: { name: `A${i}`, email: `lic1h-${slug}-${i}@example.com` },
  } as never)
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let ev = 0
  const post = (body: string, eventId = `evt_lic1h_${P}_${++ev}`) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': eventId } }))
  const refundBody = (refundId: string, paymentId: string, rzp: string, amount: number) => JSON.stringify({ entity: 'event', event: 'refund.processed', created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: paymentId, order_id: rzp, amount: 17_700, currency: 'INR', status: 'captured', notes: [] } } } })
  const disputeBody = (action: string, status: string, disputeId: string, paymentId: string, rzp: string) => JSON.stringify({ entity: 'event', event: `payment.dispute.${action}`, created_at: 1_790_000_000, payload: {
    dispute: { entity: { id: disputeId, entity: 'dispute', payment_id: paymentId, amount: 17_700, currency: 'INR', status, phase: 'chargeback' } },
    payment: { entity: { id: paymentId, order_id: rzp, amount: 17_700, currency: 'INR', status: 'captured' } } } })
  let rq = 0
  const reqId = () => `lic1hreq${P}x${++rq}`
  const review = (body: Record<string, unknown>) => { h.admin = SUPER; return reviewRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ confirm: true, reason: 'mapping checked with organizer', requestId: reqId(), ...body }), headers: { authorization: 'Bearer t' } })) }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    regs = await import('@/lib/firebase/firestore/registrations')
    reversal = await import('@/lib/licensing/licencePaymentReversal')
    block = (await import('@/lib/licensing/licenceRegistrationBlock')).licenceRegistrationBlock
    gw = await import('@/lib/payments/gatewayRefunds')
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    reviewRoute = await import('@/app/api/admin/licenses/payment-reversals/route') as never
    gwRoute = await import('@/app/api/admin/finance/gateway-refunds/route') as never
    publish = withPublishAgreement((await import('@/app/api/events/publish/route')).POST)
    purchase = withPublishAgreement((await import('@/app/api/licensing/purchase/route')).POST)
    ;({ POST: confirm } = await import('@/app/api/licensing/checkout/confirm/route'))
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true }, { merge: true })
  }, T)

  // ═══ MAPPING ═══════════════════════════════════════════════════════════════════════════════════════
  it('1 · one order → one event: single mapping, that event blocked, the organizer\'s other event untouched', async () => {
    const o = await order({ events: [{}] })
    expect((await post(refundBody(`rfnd_lic1h1${P}`, o.paymentId, o.rzp, 17_700))).status).toBe(200)
    expect(await orderRev(o.orderId)).toMatchObject({ state: 'reversed', mapping: { state: 'single', candidates: [o.slugs[0]] } })
    expect(block(await licence(o.slugs[0]))).toBe('payment_reversed')
    expect(block(await licence(o.other))).toBeNull()
    expect((await licence(o.other))!.paymentReversals).toBeUndefined()
  }, T)

  it('2+3+7 · one order → several live events: ALL blocked (fail-closed), review open; existing registrations / counters / capacity untouched; unrelated events untouched', async () => {
    const o = await order({ events: [{ sold: 12 }, { sold: 7 }], eventSlugOnOrder: false })
    await register(o.slugs[0], o.uid, 'pre')                                   // an existing registration before the reversal
    const before = await Promise.all(o.slugs.map(sold))
    const regsBefore = await Promise.all(o.slugs.map(regsOf))
    expect((await post(refundBody(`rfnd_lic1h2${P}`, o.paymentId, o.rzp, 17_700))).status).toBe(200)
    expect(await orderRev(o.orderId)).toMatchObject({ state: 'reversed', reviewOpen: true, mapping: { state: 'ambiguous', candidates: [...o.slugs].sort() } })
    for (const s of o.slugs) {
      expect(block(await licence(s))).toBe('payment_reversed')
      await expect(register(s, o.uid, `after-${s}`)).rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
      expect((await db.doc(`events/${s}`).get()).get('totalCapacity')).toBe(250)
      expect((await licence(s))!.capacity).toBe(250)
    }
    expect(await Promise.all(o.slugs.map(sold))).toEqual(before)
    expect(await Promise.all(o.slugs.map(regsOf))).toEqual(regsBefore)
    expect(block(await licence(o.other))).toBeNull()
    expect(await register(o.other, o.uid, 'other')).toBeTruthy()             // the organizer's unrelated event still sells
  }, T)

  it('4 · concurrent registrations while the ambiguity is being recorded: serialise with the block — none after it, none lost', async () => {
    const o = await order({ events: [{ sold: 0 }, { sold: 0 }], eventSlugOnOrder: false })
    const attempts = o.slugs.flatMap(s => [1, 2, 3].map(i => register(s, o.uid, `c${i}`).then(() => 'ok' as const, (e: { reason?: string }) => e?.reason ?? 'error')))
    const [hook, ...results] = await Promise.all([post(refundBody(`rfnd_lic1h4${P}`, o.paymentId, o.rzp, 17_700)), ...attempts])
    expect([200, 500]).toContain(hook.status)
    if (hook.status !== 200) expect((await post(refundBody(`rfnd_lic1h4${P}`, o.paymentId, o.rzp, 17_700))).status).toBe(200)   // the redelivery
    const ok = results.filter(r => r === 'ok').length
    for (const r of results) expect(['ok', 'LICENCE_INACTIVE']).toContain(r)
    // every committed registration is counted; after the block, nothing more sells on either event
    expect((await Promise.all(o.slugs.map(sold))).reduce((a, b) => a + b, 0)).toBe(ok)
    expect((await Promise.all(o.slugs.map(regsOf))).reduce((a, b) => a + b, 0)).toBe(ok)
    for (const s of o.slugs) await expect(register(s, o.uid, 'late')).rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
  }, T)

  it('5 · duplicate refund and dispute deliveries apply once on every candidate', async () => {
    const o = await order({ events: [{}, {}], eventSlugOnOrder: false })
    const rb = refundBody(`rfnd_lic1h5${P}`, o.paymentId, o.rzp, 17_700)
    await post(rb, `evt_dup_${P}`); await post(rb, `evt_dup_${P}`); await post(rb)
    const db1 = disputeBody('created', 'open', `disp_lic1h5${P}`, o.paymentId, o.rzp)
    await post(db1, `evt_dupd_${P}`); await post(db1, `evt_dupd_${P}`); await post(db1)
    const e = await orderRev(o.orderId)
    expect(e!.refundIds).toEqual([`rfnd_lic1h5${P}`])
    expect(e!.disputeIds).toEqual([`disp_lic1h5${P}`])
    expect(e!.history).toHaveLength(2)
    for (const s of o.slugs) expect((await licence(s))!.paymentReversals[o.orderId].history).toHaveLength(2)
  }, T)

  it('6 · Super Admin resolves the mapping: only the chosen event stays blocked; idempotent; audited; later evidence reaches only it', async () => {
    const o = await order({ events: [{}, {}], eventSlugOnOrder: false })
    await post(disputeBody('created', 'open', `disp_lic1h6${P}`, o.paymentId, o.rzp))
    const [a, b] = o.slugs
    expect((await review({ orderId: o.orderId, decision: 'resolve_mapping', eventId: o.other })).status).toBe(409)   // not a candidate
    expect((await review({ orderId: o.orderId, decision: 'resolve_mapping' })).status).toBe(400)                    // no event
    const id = reqId()
    const r = await review({ orderId: o.orderId, decision: 'resolve_mapping', eventId: a, requestId: id })
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ ok: true, duplicate: false, mapping: 'resolved', state: 'disputed' })
    expect(block(await licence(a))).toBe('payment_disputed')
    expect(block(await licence(b))).toBeNull()
    expect((await licence(b))!.paymentReversals?.[o.orderId]).toBeUndefined()
    expect(await (await review({ orderId: o.orderId, decision: 'resolve_mapping', eventId: a, requestId: id })).json()).toMatchObject({ duplicate: true })
    expect((await db.doc(`adminAuditLogs/lic_reversal_${id}`).get()).data()).toMatchObject({ action: 'license.payment_reversal_reviewed', metadata: { decision: 'resolve_mapping', eventId: a, unblocked: [b] } })
    // later evidence goes to the resolved event only
    await post(disputeBody('lost', 'lost', `disp_lic1h6${P}`, o.paymentId, o.rzp))
    expect(block(await licence(a))).toBe('payment_reversed')
    expect(block(await licence(b))).toBeNull()
    expect(await orderRev(o.orderId)).toMatchObject({ mapping: { state: 'resolved', resolvedTo: a } })
  }, T)

  it('a candidate whose licence document does not exist is blocked through a MARKED stub; a foreign licence is never touched', async () => {
    const o = await order({ events: [{ licence: 'none' }, { licence: 'foreign' }], eventSlugOnOrder: false })
    await post(refundBody(`rfnd_lic1hs${P}`, o.paymentId, o.rzp, 17_700))
    const stub = await licence(o.slugs[0])
    expect(stub).toMatchObject({ reversalBlockStub: true, organizerUid: o.uid, eventId: o.slugs[0] })
    expect(block(stub)).toBe('payment_reversed')
    await expect(register(o.slugs[0], o.uid, 'x')).rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
    expect((await licence(o.slugs[1]))!.paymentReversals).toBeUndefined()      // foreign licence: not a candidate
    expect(await orderRev(o.orderId)).toMatchObject({ mapping: { state: 'single', candidates: [o.slugs[0]], stubbed: [o.slugs[0]] } })
  }, T)

  it('a draft not yet published: mapping UNPUBLISHED (pending publish), never presented as protected; other events untouched', async () => {
    const o = await order({ events: [], eventSlugOnOrder: false })
    await post(refundBody(`rfnd_lic1hu${P}`, o.paymentId, o.rzp, 17_700))
    expect(await orderRev(o.orderId)).toMatchObject({ state: 'reversed', reviewOpen: true, protection: 'pending_publish', mapping: { state: 'unpublished', candidates: [] } })
    expect(block(await licence(o.other))).toBeNull()
  }, T)

  // ═══ EVIDENCE ══════════════════════════════════════════════════════════════════════════════════════
  it('evidence: a refund must be on record for THIS payment; recorded refund problems keep the review open', async () => {
    const o = await order({ events: [{}] })
    // not recorded at all ⇒ throws (the webhook would answer 5xx and be redelivered)
    await expect(reversal.recordLicencePaymentReversal({ paymentId: o.paymentId, source: 'refund', refundId: `rfnd_none${P}` })).rejects.toThrow(/GATEWAY_REFUND_NOT_RECORDED/)
    // recorded for ANOTHER payment ⇒ refused, nothing written
    await db.doc(`gatewayRefunds/rfnd_other${P}`).set({ paymentId: `pay_other${P}`, status: 'processed', amountPaise: 17_700, problems: [] })
    expect(await reversal.recordLicencePaymentReversal({ paymentId: o.paymentId, source: 'refund', refundId: `rfnd_other${P}` })).toEqual({ kind: 'evidence_mismatch' })
    expect(await orderRev(o.orderId)).toBeUndefined()
    // a recorded problem travels onto the entry; a review that saw it closes it; a NEW problem re-opens
    await db.doc(`gatewayRefunds/rfnd_prob${P}`).set({ paymentId: o.paymentId, status: 'processed', amountPaise: 2_000, problems: ['currency_mismatch'] })
    await db.doc(`gatewayRefundPayments/${o.paymentId}`).set({ totals: { processedPaise: 2_000 } })
    expect(await reversal.recordLicencePaymentReversal({ paymentId: o.paymentId, source: 'refund', refundId: `rfnd_prob${P}` })).toMatchObject({ kind: 'recorded', state: 'partial', reviewOpen: true })
    expect((await orderRev(o.orderId))!.problems).toEqual(['refund:currency_mismatch'])
  }, T)

  it('evidence: a "won" whose payload contradicts itself never releases a hold', async () => {
    const o = await order({ events: [{}] })
    await post(disputeBody('created', 'open', `disp_lic1hw${P}`, o.paymentId, o.rzp))
    // a won event whose entity status says otherwise ⇒ the parser flags it; the hold stays
    expect((await post(disputeBody('won', 'under_review', `disp_lic1hw${P}`, o.paymentId, o.rzp))).status).toBe(200)
    expect(block(await licence(o.slugs[0]))).toBe('payment_disputed')
    expect((await orderRev(o.orderId))!.problems).toContain('dispute:status_disagrees_with_event')
    // a clean won then releases
    await post(disputeBody('won', 'won', `disp_lic1hw${P}`, o.paymentId, o.rzp))
    expect(block(await licence(o.slugs[0]))).toBeNull()
  }, T)

  it('freshness: the Super Admin reconcile action (mocked gateway refund list) records a missed processed refund AND the reversal', async () => {
    const o = await order({ events: [{}] })
    const pending = `rfnd_lic1hr${P}`
    // a refund first seen as created (no money yet): recorded, nothing reversed
    const obs = { refundId: pending, paymentId: o.paymentId, amountPaise: 17_700, currency: 'INR', status: 'pending' as const, eventType: 'refund.created' as const, razorpayOrderId: o.rzp, paymentMismatch: false, gatewayCreatedAtMs: null, failureReason: null, source: 'webhook' as const }
    await gw.recordGatewayRefund(obs, await gw.resolveRefundLink(obs))
    expect(block(await licence(o.slugs[0]))).toBeNull()
    // the processed webhook never arrives; the gateway list (mocked) says processed
    h.refundList.set(o.paymentId, [{ id: pending, payment_id: o.paymentId, amount: 17_700, currency: 'INR', status: 'processed', created_at: 1_790_000_000 }])
    h.admin = SUPER
    // the SHARED gateway-refunds route (another workstream's file, unmodified) still only RECORDS the refund
    const shared = await gwRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ refundId: pending, action: 'reconcile', reason: 'webhook never arrived', confirm: true }), headers: { authorization: 'Bearer t' } }))
    expect(shared.status).toBe(200)
    expect(await shared.json()).not.toHaveProperty('paymentReversals')
    expect(block(await licence(o.slugs[0]))).toBeNull()
    // the LIC-1 reconcile action feeds the processed refund into the reversal recorder; idempotent per requestId
    const rid = reqId()
    const res = await reviewRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ orderId: o.orderId, action: 'reconcile_refunds', reason: 'webhook never arrived', requestId: rid, confirm: true }), headers: { authorization: 'Bearer t' } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ ok: true, duplicate: false, reversals: [{ refundId: pending, outcome: 'recorded' }] })
    expect(block(await licence(o.slugs[0]))).toBe('payment_reversed')
    const again = await reviewRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ orderId: o.orderId, action: 'reconcile_refunds', reason: 'webhook never arrived', requestId: rid, confirm: true }), headers: { authorization: 'Bearer t' } }))
    expect(await again.json()).toMatchObject({ ok: true, duplicate: true })
    expect((await db.doc(`adminAuditLogs/lic_reversal_reconcile_${rid}`).get()).data()).toMatchObject({ action: 'license.payment_reversal_reconciled', adminUid: SUPER })
    // a non-Super-Admin cannot reconcile
    h.admin = `plain-${P}`
    expect((await reviewRoute.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ orderId: o.orderId, action: 'reconcile_refunds', reason: 'x'.repeat(10), requestId: reqId(), confirm: true }), headers: { authorization: 'Bearer t' } }))).status).toBe(403)
    expect(h.refundCalls).toBe(0)
  }, T)

  // ═══ PUBLICATION RACE ═════════════════════════════════════════════════════════════════════════════
  function draftDoc(id: string) {
    return {
      id, uid: UID, status: 'draft', lifecycleStatus: 'draft', currentStep: 7, completedValues: Array(9).fill(null),
      eventType: 'sports', eventSubtype: 'marathon', customEventSubtype: null, campaignType: 'event_only', linkedCampaign: null,
      visibility: 'public', accessControl: { type: 'open', approvedContacts: [], confirmationMode: 'auto' },
      pricing: { eventType: 'paid', feeModel: 'organizer_pays', passes: [{
        id: 'pass_0', name: '10K', code: 'TENK', description: 'Ten kilometres.', type: 'paid', price: 1500,
        earlyBirdEnabled: false, earlyBirdPrice: null, earlyBirdEndDate: '', unlimited: true, quantity: null,
        minPurchase: 1, maxPurchase: 5, hideWhenSoldOut: false, salesStartDate: '2026-01-01', salesEndDate: '2099-12-30',
        showRemainingSeats: true, visibility: 'public', featured: false, benefits: ['Medal'], customBenefits: [],
        raceDetails: null, eventType: 'sports', eventSubtype: 'running', advancedSettings: { taxes: [], fees: [], coupons: [], discounts: [] }, status: 'active' }] },
      registrationForm: { template: 'standard', fields: [{ id: 'f0', label: 'T-shirt size', type: 'select', required: true, placeholder: '', helpText: '', options: ['S', 'M', 'L'], linkedPassIds: [] }] },
      eventDetails: {
        info: { name: `Lic1h ${id}`, tagline: 'Race', description: 'An event used to verify the publication race of a reversed activation. '.repeat(3),
          coverImage: 'https://example.test/cover.jpg', logoUrl: 'https://example.test/logo.png', socialLinks: [] },
        schedule: { startDate: '2099-12-31', startTime: '06:00', endDate: '2099-12-31', endTime: '12:00', timezone: 'Asia/Kolkata' },
        venue: { type: 'physical', physical: { name: 'Cubbon Park', address: 'MG Road', city: 'Bengaluru', state: 'Karnataka' } },
        organizer: { name: 'Lic1h Events', email: 'lic1h@example.test', phone: '+919999999999', website: 'https://example.test' },
      },
      communicationBilling: null, licenseTier: 'free', publishedAt: null, registrationCapacity: 250,
      createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
    }
  }
  const req = (body: unknown) => new NextRequest('http://localhost/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' }, body: JSON.stringify(body) })
  /** An activated (paid, unpublished) draft through the REAL purchase + confirm routes. */
  async function activatedDraft(tag: string) {
    const id = `lic1h-${tag}-${P}`
    await db.doc(`users/${UID}/eventDrafts/${id}`).set(draftDoc(id))
    const before = h.orders.length
    expect((await purchase(req({ eventId: id, capacity: 250 }))).status).toBe(200)
    const ord = h.orders[before]
    const paymentId = `pay_lic1h${tag}${++h.seq}x${P}`
    h.payments.set(paymentId, { id: paymentId, order_id: ord.id, amount: ord.amount, currency: 'INR', status: 'captured' })
    const sig = crypto.createHmac('sha256', SECRET).update(`${ord.id}|${paymentId}`).digest('hex')
    expect((await confirm(req({ eventId: id, razorpay_order_id: ord.id, razorpay_payment_id: paymentId, razorpay_signature: sig }))).status).toBe(200)
    return { id, paymentId, rzp: ord.id }
  }
  const loseDispute = (paymentId: string, rzp: string, tag: string) => reversal.recordLicencePaymentReversal({ paymentId, razorpayOrderId: rzp, source: 'dispute', disputeId: `disp_lic1hp${tag}${P}`, disputeAction: 'lost', disputeEntityStatus: 'lost' })
  /** Registration attempts for as long as `until` runs, on whatever event the draft becomes. */
  async function hammer(draftId: string, until: Promise<unknown>) {
    let done = false
    void until.finally(() => { done = true })
    const outcomes: string[] = []
    let i = 0
    while (!done || i < 3) {
      const live = await db.collection('events').where('draftId', '==', draftId).limit(1).get()
      if (!live.empty) {
        const slug = live.docs[0].id
        outcomes.push(await regs.createRegistration({ eventSlug: slug, passId: 'pass_0', passName: '10K', passCapacity: null, eventName: 'race', organizerUid: UID, attendee: { name: `R${i}`, email: `race-${draftId}-${i}@example.com` } } as never)
          .then(() => 'ok', (e: { reason?: string }) => e?.reason ?? 'error'))
        i++
      } else await new Promise(r => setTimeout(r, 15))
      if (done && live.empty) break
    }
    return outcomes
  }

  it('publication race · a reversal recorded BEFORE publish: no registration ever succeeds on the published event', async () => {
    const a = await activatedDraft('pre')
    expect(await loseDispute(a.paymentId, a.rzp, 'pre')).toMatchObject({ kind: 'recorded', state: 'reversed', mapping: 'unpublished' })
    const pub = publish(req({ draftId: a.id }))
    const [res, outcomes] = await Promise.all([pub, hammer(a.id, pub)])
    expect(res.status).toBe(200)
    const slug = (await res.json() as { slug: string }).slug
    expect(outcomes.length).toBeGreaterThan(0)
    expect(outcomes.filter(x => x === 'ok')).toHaveLength(0)
    expect(block(await licence(slug))).toBe('payment_reversed')
    expect(await regsOf(slug)).toBe(0)
  }, T)

  it('publication race · a reversal arriving CONCURRENTLY with publish: the published event ends up blocked either way', async () => {
    const a = await activatedDraft('con')
    const pub = publish(req({ draftId: a.id }))
    const [res, rec] = await Promise.all([pub, loseDispute(a.paymentId, a.rzp, 'con')])
    expect(res.status).toBe(200)
    expect(rec).toMatchObject({ kind: 'recorded', state: 'reversed' })
    const slug = (await res.json() as { slug: string }).slug
    expect(block(await licence(slug))).toBe('payment_reversed')
    await expect(regs.createRegistration({ eventSlug: slug, passId: 'pass_0', passName: '10K', passCapacity: null, eventName: 'race', organizerUid: UID, attendee: { name: 'L', email: `late-${a.id}@example.com` } } as never))
      .rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
  }, T)
})
