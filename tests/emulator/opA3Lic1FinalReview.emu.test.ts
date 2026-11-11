// OP-A3 · LIC-1 final safety review — on REAL Firestore, through the REAL registration webhook and the Super Admin route:
//   A  UNRESOLVED mapping (a published order whose event cannot be identified): explicitly `unprotected` (never
//      presented as protected), listed as exposure, the order's units held wherever its ownership is established, no
//      other event touched; resolved only by an audited Super Admin action (owner-verified event, or a recorded
//      operational safeguard that keeps it unprotected); newer evidence re-opens it
//   B  candidate discovery is PAGINATED and BOUNDED: 11 and 25 candidates are all found (duplicates counted once) and
//      all blocked; more than the bound (101) ⇒ `incomplete` (all discovered candidates blocked, resolution refused,
//      listed as exposure); concurrent candidate creation never leaves a LISTED candidate unblocked
// Synthetic data only; the Razorpay client is a stub that refuses every call.

import crypto from 'crypto'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = process.pid
const WHSEC = `lic1f_whsec_${P}`
const SUPER = `lic1f-super-${P}`
const PASS = 'pass-a'

const h = vi.hoisted(() => ({ admin: '' as string, gatewayCalls: 0 }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: `lic1f_whsec_${process.pid}` }))
vi.mock('@/lib/razorpay/client', () => {
  const refuse = async () => { h.gatewayCalls++; throw new Error('gateway disabled in this suite') }
  return { RAZORPAY_KEY_ID: 'rzp_test_lic1f', RAZORPAY_KEY_SECRET: 'lic1f', razorpay: { payments: { fetch: refuse, refund: refuse, fetchMultipleRefund: refuse }, orders: { fetch: refuse, fetchPayments: refuse } } }
})
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin || null), legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === `lic1f-super-${process.pid}` ? h.admin : null),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => {} }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

type Rev = Record<string, unknown> & { mapping: { state: string; candidates: string[] }; protection: string; reviewOpen: boolean; history: unknown[] }

describeEmu('OP-A3 · LIC-1 final safety review', () => {
  let db: import('firebase-admin/firestore').Firestore
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let ledger: typeof import('@/lib/licensing/serviceAllowanceLedger')
  let rules: typeof import('@/lib/licensing/paymentReversalRules')
  let block: typeof import('@/lib/licensing/licenceRegistrationBlock')['licenceRegistrationBlock']
  let webhook: (r: NextRequest) => Promise<Response>
  let route: { GET: (r: NextRequest) => Promise<Response>; POST: (r: NextRequest) => Promise<Response> }
  let n = 0

  const licence = async (slug: string) => (await db.doc(`eventLicenses/${slug}`).get()).data()
  const rev = async (id: string) => (await db.doc(`licenseOrders/${id}`).get()).get('paymentReversal') as Rev | undefined
  function eventDocs(batch: FirebaseFirestore.WriteBatch, uid: string, d: string, slug: string, o: { licence?: boolean } = {}) {
    batch.set(db.doc(`events/${slug}`), {
      slug, uid, draftId: d, lifecycleStatus: 'published', totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name: 'LIC1F' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [{ id: PASS, name: 'Pass A', price: 100, status: 'active', unlimited: true, quantity: null }] },
      registrationForm: { sections: [], conditionalRules: [], registrationRules: {} }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    batch.set(db.doc(`registrationCounters/${slug}`), { eventSlug: slug, totalCount: 5, passCounts: { [PASS]: 5 }, revenuePaise: 0, statsVersion: 3 })
    if (o.licence !== false) batch.set(db.doc(`eventLicenses/${slug}`), { eventId: slug, organizerUid: uid, orderId: `lic_${d}`, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
  }
  /** A PAID activation order of draft `d` with `count` live events, a service ledger, and an unrelated event of the organizer. */
  async function setup(o: { count: number; consumedSlug?: string | null; ledger?: boolean }) {
    const k = ++n
    const uid = `lic1f-org${k}-${P}`, d = `lic1f-d${k}-${P}`, orderId = `lic_${d}`
    const paymentId = `pay_lic1f${k}x${P}`, rzp = `order_lic1fx${k}x${P}`
    const slugs = Array.from({ length: o.count }, (_, i) => `lic1f-ev${k}-${String(i).padStart(3, '0')}-${P}`)
    const other = `lic1f-other${k}-${P}`
    const batch = db.batch()
    for (const s of slugs) eventDocs(batch, uid, d, s)
    eventDocs(batch, uid, `lic1f-otherd${k}-${P}`, other)
    batch.set(db.doc(`licenseOrders/${orderId}`), {
      orderId, eventId: d, organizerUid: uid, status: 'paid', purpose: 'purchase', commercialModel: 'capacity', amountPaise: 23_010, razorpayAmountPaise: 23_010,
      razorpayOrderId: rzp, razorpayPaymentId: paymentId, consumed: true, eventSlug: o.consumedSlug === undefined ? (slugs[0] ?? null) : o.consumedSlug,
      serviceItems: [{ service: 'whatsapp', quantity: 100, unitPricePaise: 45, basePaise: 4500, gstRatePercent: 18, gstPaise: 810, totalPaise: 5310, onExhausted: 'block' }],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    if (o.ledger !== false) batch.set(db.doc(`eventServiceAllowances/${d}`), { draftId: d, organizerUid: uid, appliedOrders: { [orderId]: true }, whatsapp: { purchased: 100, consumed: 30, onExhausted: 'block' } })
    await batch.commit()
    return { uid, d, orderId, paymentId, rzp, slugs, other }
  }
  const register = (slug: string, uid: string, i: string) => regs.createRegistration({
    eventSlug: slug, passId: PASS, passName: 'Pass A', passCapacity: null, eventName: 'LIC1F', organizerUid: uid, attendee: { name: `A${i}`, email: `lic1f-${slug}-${i}@example.com` },
  } as never)
  const sign = (b: string) => crypto.createHmac('sha256', WHSEC).update(b).digest('hex')
  let ev = 0
  const post = (body: string) => webhook(new NextRequest('http://x/api/webhooks/razorpay', { method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': sign(body), 'x-razorpay-event-id': `evt_lic1f_${P}_${++ev}` } }))
  const refundBody = (refundId: string, paymentId: string, rzp: string) => JSON.stringify({ entity: 'event', event: 'refund.processed', created_at: 1_790_000_000, payload: {
    refund: { entity: { id: refundId, payment_id: paymentId, amount: 23_010, currency: 'INR', status: 'processed', created_at: 1_790_000_000 } },
    payment: { entity: { id: paymentId, order_id: rzp, amount: 23_010, currency: 'INR', status: 'captured', notes: [] } } } })
  const disputeBody = (action: string, status: string, disputeId: string, paymentId: string, rzp: string) => JSON.stringify({ entity: 'event', event: `payment.dispute.${action}`, created_at: 1_790_000_000, payload: {
    dispute: { entity: { id: disputeId, entity: 'dispute', payment_id: paymentId, amount: 23_010, currency: 'INR', status, phase: 'chargeback' } },
    payment: { entity: { id: paymentId, order_id: rzp, amount: 23_010, currency: 'INR', status: 'captured' } } } })
  let rq = 0
  const reqId = () => `lic1freq${P}x${++rq}`
  const decide = (body: Record<string, unknown>) => { h.admin = SUPER; return route.POST(new NextRequest('http://x/x', { method: 'POST', body: JSON.stringify({ confirm: true, reason: 'checked with the organizer and Razorpay', requestId: reqId(), ...body }), headers: { authorization: 'Bearer t' } })) }
  const exposure = async () => { h.admin = SUPER; return (await route.GET(new NextRequest('http://x/x?exposure=1', { headers: { authorization: 'Bearer t' } }))).json() as Promise<{ items: Array<{ orderId: string; protection: string }>; exposure: { unprotected: number; partial: number } }> }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    regs = await import('@/lib/firebase/firestore/registrations')
    ledger = await import('@/lib/licensing/serviceAllowanceLedger')
    rules = await import('@/lib/licensing/paymentReversalRules')
    block = (await import('@/lib/licensing/licenceRegistrationBlock')).licenceRegistrationBlock
    ;({ POST: webhook } = await import('@/app/api/webhooks/razorpay/route'))
    route = await import('@/app/api/admin/licenses/payment-reversals/route') as never
  }, T)

  // ═══ A · UNRESOLVED ════════════════════════════════════════════════════════════════════════════════
  it('A · an unresolved reversal is explicitly UNPROTECTED, listed as exposure, units held, nothing else touched', async () => {
    // published (consumed) order whose event cannot be identified: the slug it names has no event document
    const o = await setup({ count: 0, consumedSlug: `lic1f-gone-${P}` })
    const before = await register(o.other, o.uid, 'before')
    expect(before).toBeTruthy()
    expect((await post(refundBody(`rfnd_lic1fa${P}`, o.paymentId, o.rzp))).status).toBe(200)
    const e = (await rev(o.orderId))!
    expect(e).toMatchObject({ state: 'reversed', reviewOpen: true, protection: 'unprotected', mapping: { state: 'unresolved', candidates: [] } })
    expect(e.protection).not.toBe('protected')
    // the order cannot be used for new consumption wherever ownership is established: its units are held
    const l = (await db.doc(`eventServiceAllowances/${o.d}`).get()).data()
    expect(ledger.spendableUnits(l as never, 'whatsapp')).toBe(0)
    expect(await ledger.reserveServiceUnits({ draftId: o.d, service: 'whatsapp', unitKey: `wa_${P}_a`, source: 'test' })).toMatchObject({ mode: 'exhausted' })
    expect(rules.reversalBlocksServiceRequests(l)).toBe(true)
    // nothing else is touched: no licence created for the unknown slug, the organizer's other event still sells
    expect(await licence(`lic1f-gone-${P}`)).toBeUndefined()
    expect(block(await licence(o.other))).toBeNull()
    expect(await register(o.other, o.uid, 'after')).toBeTruthy()
    expect((await db.doc(`licenseOrders/${o.orderId}`).get()).get('status')).toBe('paid')           // history kept, never re-labelled
    // exposure is visible to the Super Admin
    const x = await exposure()
    expect(x.items.find(i => i.orderId === o.orderId)).toMatchObject({ protection: 'unprotected' })
    expect(x.exposure.unprotected).toBeGreaterThanOrEqual(1)
  }, T)

  it('A · resolution: a foreign event is refused; an operational safeguard closes the review but stays UNPROTECTED; newer evidence re-opens; naming the owner\'s event protects it — all audited', async () => {
    const o = await setup({ count: 0, consumedSlug: `lic1f-gone2-${P}` })
    const stranger = await setup({ count: 1 })
    await post(refundBody(`rfnd_lic1fb${P}`, o.paymentId, o.rzp))
    // an event of ANOTHER organizer can never be named
    const foreign = await decide({ orderId: o.orderId, decision: 'resolve_mapping', eventId: stranger.slugs[0] })
    expect(foreign.status).toBe(409)
    expect(await foreign.json()).toMatchObject({ code: 'EVENT_NOT_OWNED' })
    expect((await licence(stranger.slugs[0]))!.paymentReversals).toBeUndefined()
    // the safeguard: recorded, audited, review closed — protection stays explicitly unprotected
    const id = reqId()
    const ack = await decide({ orderId: o.orderId, decision: 'acknowledge_unprotected', requestId: id, reason: 'organizer suspended manually pending recovery' })
    expect(ack.status).toBe(200)
    expect(await rev(o.orderId)).toMatchObject({ reviewOpen: false, protection: 'unprotected', safeguard: { by: SUPER } })
    expect((await db.doc(`adminAuditLogs/lic_reversal_${id}`).get()).data()).toMatchObject({ action: 'license.payment_reversal_reviewed', metadata: { decision: 'acknowledge_unprotected' } })
    // NEWER evidence the safeguard did not see re-opens it
    await post(disputeBody('created', 'open', `disp_lic1fb${P}`, o.paymentId, o.rzp))
    expect(await rev(o.orderId)).toMatchObject({ reviewOpen: true, protection: 'unprotected' })
    // a safeguard is only for unresolved reversals
    const single = await setup({ count: 1 })
    await post(refundBody(`rfnd_lic1fc${P}`, single.paymentId, single.rzp))
    expect((await decide({ orderId: single.orderId, decision: 'acknowledge_unprotected' })).status).toBe(409)
    // the Super Admin identifies the event (a live event of THIS organizer): protected from now on
    const fresh = `lic1f-found-${P}`
    const b = db.batch(); eventDocs(b, o.uid, `lic1f-elsewhere-${P}`, fresh); await b.commit()
    const r = await decide({ orderId: o.orderId, decision: 'resolve_mapping', eventId: fresh })
    expect(r.status).toBe(200)
    expect(await rev(o.orderId)).toMatchObject({ protection: 'protected', mapping: { state: 'resolved', resolvedTo: fresh } })
    expect(block(await licence(fresh))).toBe('payment_reversed')
    await expect(register(fresh, o.uid, 'x')).rejects.toMatchObject({ reason: 'LICENCE_INACTIVE' })
    // later evidence keeps reaching the resolved event
    await post(disputeBody('lost', 'lost', `disp_lic1fb${P}`, o.paymentId, o.rzp))
    expect((await licence(fresh))!.paymentReversals[o.orderId]).toMatchObject({ dispute: 'lost' })
  }, T)

  // ═══ B · CANDIDATE DISCOVERY ═══════════════════════════════════════════════════════════════════════
  for (const count of [11, 25]) {
    it(`B · ${count} candidate events: every one discovered (pagination), duplicates once, all blocked; resolution allowed`, async () => {
      const o = await setup({ count })
      await post(refundBody(`rfnd_lic1f${count}${P}`, o.paymentId, o.rzp))
      const e = (await rev(o.orderId))!
      expect(e.mapping.state).toBe('ambiguous')
      expect([...e.mapping.candidates].sort()).toEqual([...o.slugs].sort())       // each slug arrives from 3 sources: counted once
      expect(e.protection).toBe('protected')
      for (const s of o.slugs) expect(block(await licence(s))).toBe('payment_reversed')
      expect(block(await licence(o.other))).toBeNull()
      const r = await decide({ orderId: o.orderId, decision: 'resolve_mapping', eventId: o.slugs[count - 1] })
      expect(r.status).toBe(200)
      for (const s of o.slugs) expect(block(await licence(s))).toBe(s === o.slugs[count - 1] ? 'payment_reversed' : null)
    }, T)
  }

  it('B · more candidates than the bound (101): INCOMPLETE — every discovered candidate blocked, never presented as complete, resolution refused, listed as exposure', async () => {
    const { MAX_CANDIDATES } = await import('@/lib/licensing/licencePaymentReversal')
    const o = await setup({ count: MAX_CANDIDATES + 1 })
    await post(refundBody(`rfnd_lic1f101${P}`, o.paymentId, o.rzp))
    const e = (await rev(o.orderId))!
    expect(e).toMatchObject({ protection: 'partial', reviewOpen: true, mapping: { state: 'incomplete' } })
    expect(e.mapping.candidates).toHaveLength(MAX_CANDIDATES)
    for (const s of e.mapping.candidates) expect(block(await licence(s))).toBe('payment_reversed')
    const r = await decide({ orderId: o.orderId, decision: 'resolve_mapping', eventId: e.mapping.candidates[0] })
    expect(r.status).toBe(409)
    expect(await r.json()).toMatchObject({ code: 'MAPPING_INCOMPLETE' })
    const x = await exposure()
    expect(x.items.find(i => i.orderId === o.orderId)).toMatchObject({ protection: 'partial' })
  }, T)

  it('B · concurrent candidate creation while the reversal is recorded: no LISTED candidate is left unblocked; the next evidence covers all', async () => {
    const o = await setup({ count: 3 })
    const extra = Array.from({ length: 6 }, (_, i) => `lic1f-late${n}-${i}-${P}`)
    const create = extra.map(async s => { const b = db.batch(); eventDocs(b, o.uid, o.d, s); await b.commit() })
    const [res] = await Promise.all([post(refundBody(`rfnd_lic1fcc${P}`, o.paymentId, o.rzp)), ...create])
    expect([200, 500]).toContain(res.status)
    if (res.status !== 200) expect((await post(refundBody(`rfnd_lic1fcc${P}`, o.paymentId, o.rzp))).status).toBe(200)
    const e1 = (await rev(o.orderId))!
    for (const s of e1.mapping.candidates) expect(block(await licence(s))).toBe('payment_reversed')
    // the next piece of evidence re-discovers: every candidate (the late ones included) is blocked
    await post(disputeBody('created', 'open', `disp_lic1fcc${P}`, o.paymentId, o.rzp))
    const e2 = (await rev(o.orderId))!
    expect([...e2.mapping.candidates].sort()).toEqual([...o.slugs, ...extra].sort())
    for (const s of [...o.slugs, ...extra]) expect(block(await licence(s))).toBe('payment_reversed')
  }, T)

  it('no Razorpay call was made by any path in this suite', () => { expect(h.gatewayCalls).toBe(0) })
})
