// Financial remediation · Phase 4 (P2-2) — Razorpay refunds made OUTSIDE RegisterDesk are recorded durably,
// idempotently and out-of-order safely, linked only when the payment identity is verified, kept for Super
// Admin review when they cannot be — and recording them NEVER changes an entitlement. On REAL Firestore.
// Isolated ids (pid-suffixed); only this suite's documents are touched. Razorpay is an in-memory stub.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const UID = `p4g-org-${P}`
const SUPER = `p4g-super-${P}`
const SECRET = 'whsec_p4g_test_only'

const h = vi.hoisted(() => ({
  gatewayRefunds: new Map<string, Array<Record<string, unknown>>>(),
  lookupThrows: false, refundCalls: 0, admin: '',
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_p4g_test_only' }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p4g', RAZORPAY_KEY_SECRET: 'p4g',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      // The licence refund workflow's own gateway refund (an INTERNAL refund) — recorded in the stub list.
      refund: async (paymentId: string, o: { amount: number }) => {
        h.refundCalls++
        const r = { id: `rfnd_p4g_int_${P}_${h.refundCalls}`, amount: o.amount, status: 'processed', currency: 'INR', payment_id: paymentId, created_at: 1_700_000_000 }
        h.gatewayRefunds.set(paymentId, [...(h.gatewayRefunds.get(paymentId) ?? []), r])
        return r
      },
      fetchMultipleRefund: async (paymentId: string) => {
        if (h.lookupThrows) throw new Error('simulated Razorpay lookup failure')
        const items = h.gatewayRefunds.get(paymentId) ?? []
        return { entity: 'collection', count: items.length, items }
      },
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid: async () => (h.admin === 'p4g-super-' + process.pid ? h.admin : null),
  legacyAdminClaimOnly: async () => false,
  resolveSuperAdminUid: async () => (h.admin === 'p4g-super-' + process.pid ? h.admin : null),
}))

describeEmu('Phase 4 · external Razorpay refunds: recorded, linked safely, reviewed — entitlements untouched', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  const paths = new Set<string>(), refundIds = new Set<string>(), payIds = new Set<string>(), entities = new Set<string>()
  let n = 0

  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const get = async (p: string) => (await adminDb.doc(p).get()).data()
  const rid = (tag: string) => { const id = `rfnd_p4g_${P}_${++n}_${tag}`; refundIds.add(id); return id }
  const rec = (id: string) => get(`gatewayRefunds/${id}`)
  const totals = async (paymentId: string) => (await get(`gatewayRefundPayments/${paymentId}`))?.totals

  /** A signed refund webhook. `payment` is the payload's payment entity (omit to test lookup by payment id). */
  async function refundEvent(event: 'refund.created' | 'refund.processed' | 'refund.failed', r: { id: string; paymentId: string; amount: number; currency?: string | null; status?: string },
    payment: { id: string; order_id: string; amount?: number } | null) {
    refundIds.add(r.id)
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const entity: Record<string, unknown> = { id: r.id, entity: 'refund', amount: r.amount, payment_id: r.paymentId, created_at: 1_700_000_100 }
    if (r.currency !== null) entity.currency = r.currency ?? 'INR'
    if (r.status) entity.status = r.status
    const body = JSON.stringify({ event, payload: { refund: { entity }, ...(payment ? { payment: { entity: { status: 'captured', currency: 'INR', ...payment } } } : {}) } })
    const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex')
    return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
  }

  /** A PAID capacity-change order on a licensed event (capacity applied: 700). */
  async function paidCapacity() {
    const k = ++n
    const slug = `p4g-ev${k}-${P}`, orderId = `cap_${slug}_1`, rzp = `order_p4g_${P}_${k}`, pay = `pay_p4g_${P}_${k}`
    entities.add(slug); payIds.add(pay)
    await put(`events/${slug}`, { slug, uid: UID, draftId: `p4g-d${k}-${P}`, lifecycleStatus: 'published', totalCapacity: 700 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: UID, commercialModel: 'capacity', capacity: 700, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: slug, organizerUid: UID, purpose: 'capacity_increase', status: 'paid', tier: 'free', commercialModel: 'capacity',
      amountPaise: 23_600, razorpayAmountPaise: 23_600, razorpayOrderId: rzp, razorpayPaymentId: pay, currency: 'INR',
    })
    return { slug, orderId, rzp, pay, amount: 23_600 }
  }
  /** A PAID add-on with its applied units. */
  async function paidAddon() {
    const k = ++n
    const d = `p4g-ad${k}-${P}`, orderId = `add_${d}_1`, rzp = `order_p4g_${P}_${k}`, pay = `pay_p4g_${P}_${k}`
    payIds.add(pay); paths.add(`eventServiceAllowances/${d}`)
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: 10, consumed: 2 }, appliedOrders: { [orderId]: true } })
    await put(`licenseOrders/${orderId}`, { orderId, eventId: d, organizerUid: UID, purpose: 'addon', status: 'paid', amountPaise: 1_180, razorpayAmountPaise: 1_180, razorpayOrderId: rzp, razorpayPaymentId: pay, currency: 'INR' })
    return { d, orderId, rzp, pay, amount: 1_180 }
  }
  /** A credited legacy wallet top-up. */
  async function creditedTopup() {
    const k = ++n
    const rzp = `order_p4g_top_${P}_${k}`, pay = `pay_p4g_top_${P}_${k}`
    payIds.add(pay)
    await put(`walletTopups/${rzp}`, { uid: UID, amountPaise: 50_000, status: 'credited', paymentId: pay })
    await put(`organizerWallets/${UID}`, { balancePaise: 50_000, currency: 'INR' })
    return { rzp, pay, amount: 50_000 }
  }
  /** A paid, active capacity-licence activation (lic_) — for the internal licence refund workflow. */
  async function paidLicence() {
    const k = ++n
    const d = `p4g-ld${k}-${P}`, slug = `p4g-lev${k}-${P}`, orderId = `lic_${d}`, rzp = `order_p4g_lic_${P}_${k}`, pay = `pay_p4g_lic_${P}_${k}`
    entities.add(slug); entities.add(orderId); payIds.add(pay); paths.add(`walletTransactions/license_refund_${slug}`); paths.add(`walletServiceRequestGuards/${d}`)
    await put(`users/${UID}`, { uid: UID, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await put(`events/${slug}`, {
      slug, uid: UID, draftId: d, lifecycleStatus: 'published', totalCapacity: 250, capacityPlan: 'custom',
      eventDetails: { info: { name: 'P4G' }, schedule: { startDate: '2099-01-01', endDate: '2099-01-02', startTime: '09:00', endTime: '18:00', timezone: 'Asia/Kolkata' } },
      pricing: { eventType: 'paid', passes: [] }, registrationForm: { sections: [], conditionalRules: [], registrationRules: {} }, accessControl: { type: 'public', confirmationMode: 'auto' },
    })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0, passCounts: {}, revenuePaise: 0, statsVersion: 3 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: UID, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: UID, status: 'paid', amountPaise: 17_700, razorpayAmountPaise: 17_700, razorpayOrderId: rzp, razorpayPaymentId: pay,
      purpose: 'purchase', commercialModel: 'capacity', serviceItems: [],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    return { d, slug, orderId, rzp, pay, amount: 17_700 }
  }
  /** Every entitlement document's update time — recording must leave all of them untouched. */
  const stamps = async (docs: string[]) => Promise.all(docs.map(async p => (await adminDb.doc(p).get()).updateTime?.toMillis() ?? -1))
  const api = async (method: 'GET' | 'POST', q: string, body?: unknown) => {
    const mod = await import('@/app/api/admin/finance/gateway-refunds/route')
    const req = new NextRequest(`http://localhost/api/admin/finance/gateway-refunds${q}`, { method, headers: { 'Content-Type': 'application/json', authorization: 'Bearer t' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    const res = method === 'GET' ? await mod.GET(req) : await mod.POST(req)
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  async function wipe() {
    for (const id of refundIds) { await adminDb.doc(`gatewayRefunds/${id}`).delete().catch(() => null); for (const x of (await adminDb.collection('adminAuditLogs').where('entityId', '==', id).get()).docs) await x.ref.delete() }
    for (const id of payIds) {
      await adminDb.doc(`gatewayRefundPayments/${id}`).delete().catch(() => null)
      for (const col of ['registrationRefunds', 'suspiciousPayments', 'failedRefunds']) for (const x of (await adminDb.collection(col).where(col === 'registrationRefunds' ? 'gatewayPaymentId' : 'paymentId', '==', id).get()).docs) await x.ref.delete()
    }
    for (const id of refundIds) for (const x of (await adminDb.collection('registrationRefunds').where('razorpayRefundId', '==', id).get()).docs) await x.ref.delete()
    for (const e of entities) for (const [col, f] of [['licenseHistory', 'eventId'], ['adminAuditLogs', 'entityId']] as const) for (const x of (await adminDb.collection(col).where(f, '==', e).get()).docs) await x.ref.delete()
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    paths.clear(); refundIds.clear(); payIds.clear(); entities.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
  }, T)
  beforeEach(async () => { h.gatewayRefunds.clear(); h.lookupThrows = false; h.refundCalls = 0; h.admin = ''; await wipe() }, T)
  afterAll(wipe, T)

  // ═══ recording ═══════════════════════════════════════════════════════════════════════════════════
  it('RECORDED · an external capacity-order refund: full identity, verified link, open review — and the entitlement is untouched', async () => {
    const c = await paidCapacity()
    const before = await stamps([`events/${c.slug}`, `eventLicenses/${c.slug}`, `licenseOrders/${c.orderId}`])
    const id = rid('cap')
    expect(await refundEvent('refund.processed', { id, paymentId: c.pay, amount: c.amount }, { id: c.pay, order_id: c.rzp })).toBe(200)
    expect(await rec(id)).toMatchObject({
      razorpayRefundId: id, paymentId: c.pay, amountPaise: c.amount, currency: 'INR', status: 'processed', gatewayCreatedAtMs: 1_700_000_100_000,
      link: { kind: 'licence_order', licenseOrderId: c.orderId, razorpayOrderId: c.rzp, purpose: 'capacity_increase', eventId: c.slug, organizerUid: UID, verification: 'payment_matches', classification: 'external', chargedPaise: c.amount },
      review: { state: 'open' }, problems: [], entitlementAction: 'none_recording_only',
    })
    expect(await totals(c.pay)).toMatchObject({ count: 1, processedPaise: c.amount, fullyRefunded: true })
    // OP-A3 · LIC-1 (approved policy change): the RECORD still changes no entitlement, but a FULL external refund of a
    // seat-bearing order now also records a payment reversal — on the order and the licence ONLY — that blocks NEW
    // seats. The event (and its capacity), the licence capacity and the order status are untouched.
    const [evStamp] = before
    expect((await stamps([`events/${c.slug}`]))[0]).toBe(evStamp)
    expect((await get(`events/${c.slug}`))!.totalCapacity).toBe(700)
    expect((await get(`eventLicenses/${c.slug}`))!.capacity).toBe(700)
    expect((await get(`licenseOrders/${c.orderId}`))!.status).toBe('paid')
    expect((await get(`licenseOrders/${c.orderId}`))!.paymentReversal).toMatchObject({ state: 'reversed', refundedPaise: c.amount, reviewOpen: true })
    const { licenceRegistrationBlock } = await import('@/lib/licensing/licenceRegistrationBlock')
    expect(licenceRegistrationBlock(await get(`eventLicenses/${c.slug}`))).toBe('payment_reversed')
    // Never in the REGISTRATION refund ledger.
    expect((await adminDb.collection('registrationRefunds').where('razorpayRefundId', '==', id).get()).size).toBe(0)
  }, T)

  it('ENTITLEMENT PRESERVATION · add-on units and a legacy wallet top-up are untouched by recording their refunds', async () => {
    const a = await paidAddon(), t = await creditedTopup()
    // OP-A3 · LIC-1 (approved policy change): the legacy wallet top-up is still untouched; the add-on's PARTIAL external
    // refund records a reversal entry (state partial ⇒ Super Admin review) on the order and its ledger, but holds
    // NOTHING — its units (purchased / consumed) and its spendable balance are unchanged.
    const walletDocs = [`walletTopups/${t.rzp}`, `organizerWallets/${UID}`]
    const before = await stamps(walletDocs)
    expect(await refundEvent('refund.processed', { id: rid('add'), paymentId: a.pay, amount: 500 }, { id: a.pay, order_id: a.rzp })).toBe(200)
    expect(await refundEvent('refund.processed', { id: rid('top'), paymentId: t.pay, amount: 50_000 }, { id: t.pay, order_id: t.rzp })).toBe(200)
    expect(await stamps(walletDocs)).toEqual(before)
    const ledgerNow = (await get(`eventServiceAllowances/${a.d}`))!
    expect(ledgerNow.whatsapp).toEqual({ purchased: 10, consumed: 2 })
    expect((await get(`licenseOrders/${a.orderId}`))!).toMatchObject({ status: 'paid', paymentReversal: { state: 'partial', reviewOpen: true } })
    const { spendableUnits } = await import('@/lib/licensing/serviceAllowanceLedger')
    expect(spendableUnits(ledgerNow as never, 'whatsapp')).toBe(8)
    expect((await get(`organizerWallets/${UID}`))!.balancePaise).toBe(50_000)
    const topRec = (await adminDb.collection('gatewayRefunds').where('paymentId', '==', t.pay).get()).docs[0].data()
    expect(topRec.link).toMatchObject({ kind: 'wallet_topup', verification: 'payment_matches', organizerUid: UID })
  }, T)

  it('DUPLICATE DELIVERY · the same event twice changes nothing; concurrent deliveries record ONE refund', async () => {
    const c = await paidCapacity()
    const id = rid('dup')
    expect(await refundEvent('refund.processed', { id, paymentId: c.pay, amount: 1_000 }, { id: c.pay, order_id: c.rzp })).toBe(200)
    const t0 = (await adminDb.doc(`gatewayRefunds/${id}`).get()).updateTime!.toMillis()
    expect(await refundEvent('refund.processed', { id, paymentId: c.pay, amount: 1_000 }, { id: c.pay, order_id: c.rzp })).toBe(200)
    expect((await adminDb.doc(`gatewayRefunds/${id}`).get()).updateTime!.toMillis()).toBe(t0)
    const id2 = rid('conc')
    const out = await Promise.all([1, 2, 3, 4, 5].map(() => refundEvent('refund.processed', { id: id2, paymentId: c.pay, amount: 2_000 }, { id: c.pay, order_id: c.rzp })))
    expect(out.every(s => s === 200)).toBe(true)
    expect((await rec(id2))!.history).toHaveLength(1)
    expect(await totals(c.pay)).toMatchObject({ count: 2, processedPaise: 3_000 })
  }, T)

  it('PARTIAL + MULTIPLE + CONCURRENT · several refunds of one payment are each recorded once and summed exactly', async () => {
    const c = await paidCapacity()
    const ids = [rid('m1'), rid('m2'), rid('m3')]
    await Promise.all([refundEvent('refund.processed', { id: ids[0], paymentId: c.pay, amount: 10_000 }, { id: c.pay, order_id: c.rzp }),
      refundEvent('refund.processed', { id: ids[1], paymentId: c.pay, amount: 5_000 }, { id: c.pay, order_id: c.rzp }),
      refundEvent('refund.created', { id: ids[2], paymentId: c.pay, amount: 8_600, status: 'pending' }, { id: c.pay, order_id: c.rzp })])
    expect(await totals(c.pay)).toMatchObject({ count: 3, processedPaise: 15_000, pendingPaise: 8_600, fullyRefunded: false, exceedsCharged: false })
    await refundEvent('refund.processed', { id: ids[2], paymentId: c.pay, amount: 8_600 }, { id: c.pay, order_id: c.rzp })
    expect(await totals(c.pay)).toMatchObject({ count: 3, processedPaise: 23_600, pendingPaise: 0, fullyRefunded: true })
    const extra = rid('m4')
    await refundEvent('refund.processed', { id: extra, paymentId: c.pay, amount: 100 }, { id: c.pay, order_id: c.rzp })
    expect(await totals(c.pay)).toMatchObject({ processedPaise: 23_700, exceedsCharged: true })
    expect((await rec(extra))!.problems).toContain('refunds_exceed_charge')
  }, T)

  // ═══ status ══════════════════════════════════════════════════════════════════════════════════════
  it('OUT OF ORDER + FAILED + PENDING · processed is never overwritten by a late pending / failed event; every event is kept', async () => {
    const c = await paidCapacity()
    const id = rid('ooo')
    await refundEvent('refund.processed', { id, paymentId: c.pay, amount: 3_000 }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.created', { id, paymentId: c.pay, amount: 3_000, status: 'pending' }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.failed', { id, paymentId: c.pay, amount: 3_000 }, { id: c.pay, order_id: c.rzp })
    const r = (await rec(id))!
    expect(r.status).toBe('processed')
    expect(r.history.map((e: { eventType: string; applied: boolean }) => [e.eventType, e.applied])).toEqual([['refund.processed', true], ['refund.created', false], ['refund.failed', false]])
    expect(await totals(c.pay)).toMatchObject({ processedPaise: 3_000 })
    // pending → failed: a failure is recorded, never counted as money returned.
    const f = rid('fail')
    await refundEvent('refund.created', { id: f, paymentId: c.pay, amount: 1_000, status: 'pending' }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.failed', { id: f, paymentId: c.pay, amount: 1_000 }, { id: c.pay, order_id: c.rzp })
    expect((await rec(f))!.status).toBe('failed')
    expect(await totals(c.pay)).toMatchObject({ processedPaise: 3_000, failedPaise: 1_000 })
  }, T)

  it('UNKNOWN STATUS · an unrecognised or contradicting status is "unknown": recorded for review, never counted as refunded', async () => {
    const c = await paidCapacity()
    const a = rid('unk1'), b = rid('unk2')
    await refundEvent('refund.created', { id: a, paymentId: c.pay, amount: 2_000, status: 'weird_state' }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.processed', { id: b, paymentId: c.pay, amount: 2_000, status: 'failed' }, { id: c.pay, order_id: c.rzp })
    expect([(await rec(a))!.status, (await rec(b))!.status]).toEqual(['unknown', 'unknown'])
    expect(await totals(c.pay)).toMatchObject({ processedPaise: 0, unknownPaise: 4_000, fullyRefunded: false })
    expect((await rec(a))!.review.state).toBe('open')
  }, T)

  // ═══ identity and linking ═════════════════════════════════════════════════════════════════════════
  it('IDENTITY MISMATCH · a payload whose payment entity names another payment is recorded UNLINKED, never attributed', async () => {
    const c = await paidCapacity()
    const id = rid('pm')
    expect(await refundEvent('refund.processed', { id, paymentId: c.pay, amount: 1_000 }, { id: `pay_OTHER_${P}`, order_id: c.rzp })).toBe(200)
    expect(await rec(id)).toMatchObject({ link: { kind: 'unlinked', licenseOrderId: null, eventId: null, organizerUid: null, razorpayOrderId: null }, review: { state: 'open' } })
    expect((await rec(id))!.problems).toContain('payment_entity_mismatch')
  }, T)

  it('PAYMENT NOT RECORDED ON THE ORDER · linked to the order but UNVERIFIED (no event or charge inferred for money)', async () => {
    const c = await paidCapacity()
    const id = rid('nr'), stranger = `pay_p4g_stranger_${P}`
    payIds.add(stranger)
    await refundEvent('refund.processed', { id, paymentId: stranger, amount: 1_000 }, { id: stranger, order_id: c.rzp })
    expect(await rec(id)).toMatchObject({ link: { kind: 'licence_order', licenseOrderId: c.orderId, verification: 'unverified', chargedPaise: null } })
    expect((await rec(id))!.problems).toContain('payment_not_this_order')
  }, T)

  it('NO PAYMENT ENTITY · the licence order is found by the payment it records (it used to fall into the registration ledger)', async () => {
    const c = await paidCapacity()
    const id = rid('np')
    expect(await refundEvent('refund.processed', { id, paymentId: c.pay, amount: 1_000 }, null)).toBe(200)
    expect(await rec(id)).toMatchObject({ link: { kind: 'licence_order', licenseOrderId: c.orderId, verification: 'payment_matches' } })
    expect((await adminDb.collection('registrationRefunds').where('razorpayRefundId', '==', id).get()).size).toBe(0)
  }, T)

  it('UNLINKED + MISSING EVENT / ORGANIZER · a refund of a payment RegisterDesk has no record of is kept for review, nothing inferred', async () => {
    const ghost = `pay_p4g_ghost_${P}`
    payIds.add(ghost)
    const id = rid('ghost')
    expect(await refundEvent('refund.processed', { id, paymentId: ghost, amount: 777 }, null)).toBe(200)
    expect(await rec(id)).toMatchObject({ status: 'processed', link: { kind: 'unlinked', eventId: null, organizerUid: null, licenseOrderId: null, verification: 'none' }, review: { state: 'open' } })
    const list = await (async () => { h.admin = SUPER; return api('GET', '?state=open&limit=100') })()
    expect((list.body.items as Array<{ refundId: string; entitlement: { summary: string } }>).find(x => x.refundId === id)!.entitlement.summary).toMatch(/No RegisterDesk payment could be identified/)
    // pending + failed of an unknown payment are recorded too
    const f = rid('ghostfail')
    expect(await refundEvent('refund.failed', { id: f, paymentId: ghost, amount: 50 }, null)).toBe(200)
    expect((await rec(f))!.status).toBe('failed')
  }, T)

  it('CURRENCY / AMOUNT VALIDATION · a non-INR or missing currency is a problem; a later event with another amount never overwrites the first', async () => {
    const c = await paidCapacity()
    const usd = rid('usd'), none = rid('nocur'), chg = rid('chg')
    await refundEvent('refund.processed', { id: usd, paymentId: c.pay, amount: 1_000, currency: 'USD' }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.processed', { id: none, paymentId: c.pay, amount: 1_000, currency: null }, { id: c.pay, order_id: c.rzp })
    expect((await rec(usd))!.problems).toContain('currency_mismatch')
    expect((await rec(none))!.problems).toContain('currency_missing')
    await refundEvent('refund.created', { id: chg, paymentId: c.pay, amount: 2_000, status: 'pending' }, { id: c.pay, order_id: c.rzp })
    await refundEvent('refund.processed', { id: chg, paymentId: c.pay, amount: 2_500 }, { id: c.pay, order_id: c.rzp })
    expect(await rec(chg)).toMatchObject({ amountPaise: 2_000, status: 'processed' })
    expect((await rec(chg))!.problems).toContain('amount_changed_between_events')
    // invalid amounts are refused by the parser before anything is recorded (acknowledged, nothing written)
    const bad = rid('zero')
    expect(await refundEvent('refund.processed', { id: bad, paymentId: c.pay, amount: 0 }, { id: c.pay, order_id: c.rzp })).toBe(200)
    expect(await rec(bad)).toBeUndefined()
  }, T)

  // ═══ internal refund → external refund → internal review ═════════════════════════════════════════
  it('INTERNAL THEN EXTERNAL · RegisterDesk’s own licence refund is recorded as an internal echo (no review); a later external refund is open', async () => {
    const l = await paidLicence()
    const svc = await import('@/lib/admin/licenseAdminService')
    await svc.applyLicenseAction(l.slug, { action: 'refund', reason: 'organizer asked' } as never, SUPER, { actorRole: 'super_admin' })
    const internal = h.gatewayRefunds.get(l.pay)![0].id as string
    refundIds.add(internal)
    expect(await refundEvent('refund.processed', { id: internal, paymentId: l.pay, amount: l.amount }, { id: l.pay, order_id: l.rzp })).toBe(200)
    expect(await rec(internal)).toMatchObject({ link: { classification: 'internal_echo', verification: 'payment_matches' }, review: { state: 'not_required' } })
    const ext = rid('ext')
    h.gatewayRefunds.set(l.pay, [...h.gatewayRefunds.get(l.pay)!, { id: ext, amount: 500, status: 'processed', currency: 'INR', payment_id: l.pay }])
    expect(await refundEvent('refund.processed', { id: ext, paymentId: l.pay, amount: 500 }, { id: l.pay, order_id: l.rzp })).toBe(200)
    expect(await rec(ext)).toMatchObject({ link: { classification: 'external' }, review: { state: 'open' } })
    expect((await rec(ext))!.problems).toContain('refunds_exceed_charge')
    expect(h.refundCalls).toBe(1)                                              // nothing refunded by recording
  }, T)

  it('EXTERNAL THEN REVIEW · a Super Admin acknowledges with a reason (audited); the entitlement is unchanged; repeat is idempotent', async () => {
    const c = await paidCapacity()
    const id = rid('rev')
    await refundEvent('refund.processed', { id, paymentId: c.pay, amount: c.amount }, { id: c.pay, order_id: c.rzp })
    const before = await stamps([`events/${c.slug}`, `licenseOrders/${c.orderId}`, `eventLicenses/${c.slug}`])
    expect((await api('POST', '', { refundId: id, action: 'acknowledge', outcome: 'entitlement_review_required', reason: 'capacity must be reviewed', confirm: true })).status).toBe(403)
    h.admin = SUPER
    expect((await api('POST', '', { refundId: id, action: 'acknowledge', outcome: 'entitlement_review_required', reason: 'x', confirm: true })).status).toBe(400)
    expect((await api('POST', '', { refundId: id, action: 'acknowledge', outcome: 'entitlement_review_required', reason: 'capacity must be reviewed' })).status).toBe(400)
    expect((await api('POST', '', { refundId: id, action: 'retire_entitlement', reason: 'capacity must be reviewed', confirm: true })).body.code).toBe('UNSUPPORTED_ACTION')
    const ok = await api('POST', '', { refundId: id, action: 'acknowledge', outcome: 'entitlement_review_required', reason: 'capacity must be reviewed', confirm: true })
    expect(ok).toMatchObject({ status: 200, body: { ok: true, already: false, entitlementChanged: false } })
    expect((await api('POST', '', { refundId: id, action: 'acknowledge', outcome: 'entitlement_review_required', reason: 'again', confirm: true })).body.already).toBe(true)
    const detail = await api('GET', `?id=${id}`)
    expect(detail.body).toMatchObject({ refund: { review: { state: 'reviewed', outcome: 'entitlement_review_required', by: SUPER }, entitlement: { orderStatus: 'paid' } } })
    expect((detail.body.audit as Array<{ action: string }>).map(a => a.action)).toEqual(['gateway_refund.reviewed'])
    expect((detail.body.refund as { entitlement: { summary: string } }).entitlement.summary).toMatch(/still ACTIVE/)
    expect(await stamps([`events/${c.slug}`, `licenseOrders/${c.orderId}`, `eventLicenses/${c.slug}`])).toEqual(before)
    // a later status change re-opens the review
    const p = rid('reopen')
    await refundEvent('refund.created', { id: p, paymentId: c.pay, amount: 100, status: 'pending' }, { id: c.pay, order_id: c.rzp })
    await api('POST', '', { refundId: p, action: 'acknowledge', outcome: 'no_entitlement_change', reason: 'pending only', confirm: true })
    await refundEvent('refund.processed', { id: p, paymentId: c.pay, amount: 100 }, { id: c.pay, order_id: c.rzp })
    expect((await rec(p))!.review).toMatchObject({ state: 'open', reopenedBecause: 'status pending → processed' })
  }, T)

  // ═══ historical reconciliation ════════════════════════════════════════════════════════════════════
  it('HISTORICAL RECONCILIATION · re-reading the gateway records refunds the webhook never delivered, once; a failed lookup records nothing', async () => {
    const c = await paidCapacity()
    const seen = rid('seen'), missed = rid('missed')
    h.gatewayRefunds.set(c.pay, [{ id: seen, amount: 1_000, status: 'processed', currency: 'INR', payment_id: c.pay }, { id: missed, amount: 2_000, status: 'processed', currency: 'INR', payment_id: c.pay, created_at: 1_699_000_000 }])
    await refundEvent('refund.processed', { id: seen, paymentId: c.pay, amount: 1_000 }, { id: c.pay, order_id: c.rzp })
    expect(await rec(missed)).toBeUndefined()
    h.admin = SUPER
    h.lookupThrows = true
    const failed = await api('POST', '', { refundId: seen, action: 'reconcile', reason: 'check the gateway', confirm: true })
    expect(failed).toMatchObject({ status: 502, body: { code: 'GATEWAY_UNVERIFIED' } })
    expect(await rec(missed)).toBeUndefined()
    h.lookupThrows = false
    const r = await api('POST', '', { refundId: seen, action: 'reconcile', reason: 'check the gateway', confirm: true })
    expect(r).toMatchObject({ status: 200, body: { gatewayRefunds: 2, recorded: 1, alreadyRecorded: 1, entitlementChanged: false } })
    expect(await rec(missed)).toMatchObject({ status: 'processed', firstSource: 'reconciliation', link: { licenseOrderId: c.orderId }, gatewayCreatedAtMs: 1_699_000_000_000 })
    expect(await totals(c.pay)).toMatchObject({ count: 2, processedPaise: 3_000 })
    expect((await api('POST', '', { refundId: seen, action: 'reconcile', reason: 'check the gateway', confirm: true })).body).toMatchObject({ recorded: 0, alreadyRecorded: 2 })
    const audit = (await api('GET', `?id=${seen}`)).body.audit as Array<{ action: string }>
    expect(audit.filter(a => a.action === 'gateway_refund.reconciled')).toHaveLength(3)
  }, T)
})
