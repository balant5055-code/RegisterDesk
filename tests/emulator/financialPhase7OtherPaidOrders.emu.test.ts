// Financial remediation · Phase 7 (P2-9) — a licence refund never silently strands, destroys, duplicates or
// wrongly refunds the event's OTHER paid orders (capacity changes, add-ons) — on REAL Firestore.
//   • each other order gets one state; a blocking one refuses the licence refund into the Super Admin review
//     state with durable per-order evidence; nothing is refunded, retired or moved;
//   • the release: the order is resolved (refunded / held / consumed / a recorded Super Admin resolution —
//     which, for "refunded outside RegisterDesk", needs the Phase 4 gateway evidence);
//   • new capacity / add-on settlement and the Phase 3 sweep during a licence refund are held, never applied;
//   • Phase 1 service-refund guards, Phase 6 payout / reversal states and carried-in credits still apply.
// Isolated (pid-suffixed) ids. Razorpay is an in-memory stub: refunds are recorded, never sent.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const SUPER = `p7o-super-${P}`

const h = vi.hoisted(() => ({
  refunds: [] as Array<{ paymentId: string; amount: number }>,
  gate: null as null | Promise<void>,
  checkouts: new Map<string, Array<Record<string, unknown>> | 'throw'>(),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p7o', RAZORPAY_KEY_SECRET: 'p7o',
  razorpay: {
    orders: { fetchPayments: async (rzp: string) => {
      const c = h.checkouts.get(rzp)
      if (c === 'throw') throw new Error('simulated gateway outage')
      return { entity: 'collection', items: c ?? [] }
    } },
    payments: {
      refund: async (paymentId: string, o: { amount: number }) => {
        if (h.gate) await h.gate
        h.refunds.push({ paymentId, amount: o.amount })
        return { id: `rfnd_p7o_${h.refunds.length}`, amount: o.amount, status: 'processed' }
      },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => {} }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))

describeEmu('Phase 7 · licence refunds protect the event’s other paid orders', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let svc: typeof import('@/lib/admin/licenseAdminService')
  let sr: typeof import('@/lib/wallet/serviceRequests')
  let S: typeof import('@/lib/licensing/serviceOrderSettlement')
  let SW: typeof import('@/lib/licensing/serviceOrderSweep')
  const paths = new Set<string>(), drafts = new Set<string>(), slugs = new Set<string>()
  let n = 0

  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const get = async (p: string) => (await adminDb.doc(p).get()).data()
  const closed = () => FS.Timestamp.fromMillis(Date.now() - 3_600_000)
  const refund = (slug: string) => svc.applyLicenseAction(slug, { action: 'refund', reason: 'organizer asked' } as never, SUPER, { actorRole: 'super_admin' })
  const resolve = (slug: string, orderId: string, outcome: string) =>
    svc.applyLicenseAction(slug, { action: 'resolveOtherOrder', reason: 'resolved with the organizer', otherOrderId: orderId, otherOrderOutcome: outcome } as never, SUPER, { actorRole: 'super_admin' })
  const refused = async (slug: string) => {
    const err = await refund(slug).catch(x => x)
    expect(err).toMatchObject({ status: 409, details: { code: 'REFUND_REVIEW_REQUIRED' } })
    return err.details.refundAssessment as { conflicts: Array<{ code: string }>; otherOrders: Array<{ orderId: string; state: string; blocking: boolean }> }
  }
  const stateOf = (a: { otherOrders: Array<{ orderId: string; state: string }> }, id: string) => a.otherOrders.find(o => o.orderId === id)?.state

  /** A COMPLETED (or, with `open`, a live published) capacity-licence event (activation: 10 WhatsApp units, 150 paid seats). */
  async function event(opts: { open?: boolean } = {}) {
    const k = ++n
    const uid = `p7o-org-${k}-${P}`, d = `p7o-d${k}-${P}`, slug = `p7o-ev${k}-${P}`, orderId = `lic_${d}`
    drafts.add(d); slugs.add(slug)
    await put(`users/${uid}`, { uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    const life = opts.open ? { lifecycleStatus: 'published' } : { lifecycleStatus: 'completed', completedAt: closed() }
    await put(`users/${uid}/eventDrafts/${d}`, { eventDetails: { info: { name: 'P7O' }, seo: { urlSlug: slug } }, status: 'published', ...life, updatedAt: FS.Timestamp.now() })
    await put(`events/${slug}`, { slug, uid, draftId: d, ...life, totalCapacity: 250, capacityPlan: 'custom' })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: uid, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: uid, status: 'paid', amountPaise: 17_700, razorpayAmountPaise: 17_700, razorpayPaymentId: `pay_p7o_${k}_${P}`, razorpayOrderId: `order_p7o_${k}_${P}`,
      purpose: 'purchase', commercialModel: 'capacity', paidAt: closed(), createdAt: closed(),
      serviceItems: [{ service: 'whatsapp', quantity: 10, unitPricePaise: 100, basePaise: 1000, gstRatePercent: 18, gstPaise: 180, totalPaise: 1180, onExhausted: 'block' }],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    await put(`eventServiceAllowances/${d}`, { draftId: d, organizerUid: uid, appliedOrders: { [orderId]: true }, whatsapp: { purchased: 10, consumed: 0, onExhausted: 'block' } })
    for (const p of [`walletServiceRequestGuards/${d}`, `walletServiceRequestsLocks/${d}__whatsapp`, `walletTransactions/license_refund_${slug}`]) paths.add(p)
    return { uid, d, slug, orderId }
  }
  type Ev = Awaited<ReturnType<typeof event>>
  /** A separate capacity order on the event. */
  async function capOrder(e: Ev, o: { status?: string; tag?: string; extra?: Record<string, unknown> } = {}) {
    const id = `cap_${e.slug}_${o.tag ?? ++n}`, rzp = `order_p7o_cap_${P}_${++n}`
    paths.add(`failedRefunds/license_hold_${id}`)
    await put(`licenseOrders/${id}`, {
      orderId: id, eventId: e.slug, organizerUid: e.uid, purpose: 'capacity_increase', status: o.status ?? 'paid', tier: 'free', commercialModel: 'capacity',
      amountPaise: 23_600, razorpayAmountPaise: 23_600, razorpayOrderId: rzp, ...(o.status === 'created' ? {} : { razorpayPaymentId: `pay_p7o_cap_${P}_${n}` }),
      capacityChange: { operation: 'increase', capacity: 450, previousCapacity: 250, chargeableCapacity: 200, activationRatePaise: 100, basePaise: 20_000, gstPaise: 3_600, totalPaise: 23_600 },
      createdAt: closed(), ...(o.extra ?? {}),
    })
    return { id, rzp }
  }
  /** A separate PAID add-on of `units` WhatsApp units (added to the event's ledger). */
  async function addon(e: Ev, units = 5, o: { status?: string } = {}) {
    const id = `add_${e.d}_${++n}`, rzp = `order_p7o_add_${P}_${n}`, pay = `pay_p7o_add_${P}_${n}`
    paths.add(`failedRefunds/license_hold_${id}`); paths.add(`gatewayRefundPayments/${pay}`)
    await put(`licenseOrders/${id}`, {
      orderId: id, eventId: e.d, organizerUid: e.uid, purpose: 'addon', status: o.status ?? 'paid', amountPaise: units * 118, razorpayAmountPaise: units * 118,
      razorpayOrderId: rzp, ...(o.status === 'created' ? {} : { razorpayPaymentId: pay }), createdAt: closed(),
      serviceItems: [{ service: 'whatsapp', quantity: units, unitPricePaise: 100, basePaise: units * 100, gstRatePercent: 18, gstPaise: units * 18, totalPaise: units * 118, onExhausted: 'block' }],
    })
    if ((o.status ?? 'paid') === 'paid') await adminDb.doc(`eventServiceAllowances/${e.d}`).set({ appliedOrders: { [id]: true }, whatsapp: { purchased: FS.FieldValue.increment(units) } }, { merge: true })
    return { id, rzp, pay }
  }

  async function wipe() {
    for (const s of slugs) {
      for (const [col, f] of [['licenseHistory', 'eventId'], ['adminAuditLogs', 'entityId']] as const) for (const x of (await adminDb.collection(col).where(f, '==', s).get()).docs) await x.ref.delete()
      for (const x of (await adminDb.collection('licenseOrders').where('eventId', '==', s).get()).docs) await x.ref.delete()
    }
    for (const d of drafts) {
      for (const x of (await adminDb.collection('walletServiceRequests').where('sourceDraftId', '==', d).get()).docs) await x.ref.delete()
      for (const x of (await adminDb.collection('licenseOrders').where('eventId', '==', d).get()).docs) await x.ref.delete()
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
    }
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    paths.clear(); drafts.clear(); slugs.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    svc = await import('@/lib/admin/licenseAdminService')
    sr = await import('@/lib/wallet/serviceRequests')
    S = await import('@/lib/licensing/serviceOrderSettlement')
    SW = await import('@/lib/licensing/serviceOrderSweep')
  }, T)
  beforeEach(async () => { h.refunds.length = 0; h.gate = null; h.checkouts.clear(); await wipe() }, T)
  afterAll(wipe, T)

  // ═══ baseline and blocking ═══════════════════════════════════════════════════════════════════════
  it('NO OTHER ORDERS · the licence refund proceeds exactly as before', async () => {
    const e = await event()
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
    expect(h.refunds).toEqual([{ paymentId: expect.stringContaining('pay_p7o_'), amount: 17_700 }])
  }, T)

  it('PAID CAPACITY ORDER · refused with durable per-order evidence; nothing refunded, retired or changed', async () => {
    const e = await event()
    const c = await capOrder(e)
    const before = (await adminDb.doc(`licenseOrders/${c.id}`).get()).updateTime!.toMillis()
    const a = await refused(e.slug)
    expect(a.conflicts.map(x => x.code)).toContain('OTHER_PAID_ORDERS_OUTSTANDING')
    expect(stateOf(a, c.id)).toBe('entitlement_outstanding')
    expect((await get(`eventLicenses/${e.slug}`))!.refundReview).toMatchObject({ conflicts: expect.arrayContaining(['OTHER_PAID_ORDERS_OUTSTANDING']), otherOrders: [expect.objectContaining({ orderId: c.id, state: 'entitlement_outstanding', blocking: true })] })
    expect(h.refunds).toEqual([])
    expect((await adminDb.doc(`licenseOrders/${c.id}`).get()).updateTime!.toMillis()).toBe(before)
    expect((await get(`licenseOrders/${e.orderId}`))!.status).toBe('paid')
    expect((await get(`eventLicenses/${e.slug}`))!.refundHold).toBeUndefined()
  }, T)

  it('RESOLUTION RELEASES IT · a recorded Super Admin decision (audited) lets the refund proceed; the order’s entitlement is untouched', async () => {
    const e = await event()
    const c = await capOrder(e)
    await refused(e.slug)
    await expect(resolve(e.slug, c.id, 'refunded_outside_registerdesk')).rejects.toMatchObject({ details: { code: 'GATEWAY_REFUND_UNVERIFIED' } })
    await resolve(e.slug, c.id, 'no_refund_due')
    expect((await resolve(e.slug, c.id, 'no_refund_due')).message).toMatch(/Already resolved/)
    await expect(resolve(e.slug, c.id, 'refunded_outside_registerdesk')).rejects.toMatchObject({ details: { code: 'ALREADY_RESOLVED' } })
    expect((await get(`licenseOrders/${c.id}`))!).toMatchObject({ status: 'paid', licenceRefundResolution: { outcome: 'no_refund_due', by: SUPER } })
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
    expect(h.refunds).toHaveLength(1)                                                    // only the activation order
    expect((await get(`licenseOrders/${c.id}`))!.status).toBe('paid')                    // never refunded by the licence refund
    const audit = (await adminDb.collection('adminAuditLogs').where('entityId', '==', e.slug).get()).docs.map(x => x.get('action'))
    expect(audit).toContain('license.other_order_resolved')
  }, T)

  it('PAID ADD-ON · unused units block; once they are all used, the add-on no longer blocks', async () => {
    const e = await event()
    const a = await addon(e, 5)
    expect(stateOf(await refused(e.slug), a.id)).toBe('entitlement_outstanding')
    await adminDb.doc(`eventServiceAllowances/${e.d}`).set({ whatsapp: { consumed: 5 } }, { merge: true })
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp).toMatchObject({ consumed: 5 })
  }, T)

  it('MULTIPLE ORDERS · every one is listed with its own state', async () => {
    const e = await event()
    const c1 = await capOrder(e), a1 = await addon(e, 3), c2 = await capOrder(e, { status: 'refunded' })
    const a = await refused(e.slug)
    expect([stateOf(a, c1.id), stateOf(a, a1.id), stateOf(a, c2.id)]).toEqual(['entitlement_outstanding', 'entitlement_outstanding', 'resolved_refunded'])
    expect(a.otherOrders.filter(o => o.blocking).map(o => o.orderId).sort()).toEqual([a1.id, c1.id].sort())
  }, T)

  it('ALREADY REFUNDED / HELD / UNPAID · none of them blocks', async () => {
    const e = await event()
    await capOrder(e, { status: 'refunded' })
    await capOrder(e, { status: 'failed', extra: { manualRefundHoldId: `license_hold_p7o_${P}` } })
    const pending = await capOrder(e, { status: 'created' })
    h.checkouts.set(pending.rzp, [])                                                       // nothing paid at the gateway
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
  }, T)

  it('PENDING PAYMENTS · captured-but-unsettled, authorised-only and unknown checkouts block (fail closed)', async () => {
    for (const [items, state] of [
      [[{ id: `pay_c_${P}`, status: 'captured', amount: 23_600, currency: 'INR' }], 'payment_captured_unsettled'],
      [[{ id: `pay_a_${P}`, status: 'authorized', amount: 23_600, currency: 'INR' }], 'payment_unresolved'],
      ['throw', 'payment_unresolved'],
    ] as const) {
      const e = await event()
      const c = await capOrder(e, { status: 'created' })
      h.checkouts.set(c.rzp, items as never)
      expect(stateOf(await refused(e.slug), c.id)).toBe(state)
    }
    expect(h.refunds).toEqual([])
  }, T)

  it('UNKNOWN STATUS · an order in an unrecognised state blocks', async () => {
    const e = await event()
    const c = await capOrder(e, { status: 'mystery' })
    expect(stateOf(await refused(e.slug), c.id)).toBe('unknown_status')
  }, T)

  it('EXTERNAL REFUND RECORDED · contradictory until resolved — and “refunded outside” needs the full gateway evidence', async () => {
    const e = await event()
    const a = await addon(e, 5)
    await adminDb.doc(`eventServiceAllowances/${e.d}`).set({ whatsapp: { consumed: 5 } }, { merge: true })
    await put(`gatewayRefundPayments/${a.pay}`, { paymentId: a.pay, totals: { processedPaise: 100 } })
    expect(stateOf(await refused(e.slug), a.id)).toBe('external_refund_recorded')
    await expect(resolve(e.slug, a.id, 'refunded_outside_registerdesk')).rejects.toMatchObject({ details: { code: 'GATEWAY_REFUND_UNVERIFIED' } })
    await adminDb.doc(`gatewayRefundPayments/${a.pay}`).set({ totals: { processedPaise: 590 } }, { merge: true })
    await resolve(e.slug, a.id, 'refunded_outside_registerdesk')
    expect((await get(`licenseOrders/${a.id}`))!.licenceRefundResolution).toMatchObject({ outcome: 'refunded_outside_registerdesk', gatewayProcessedPaise: 590 })
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
  }, T)

  // ═══ service refunds (Phase 1 guard + Phase 6 states) and carried-in credits ═════════════════════
  it('SERVICE REFUND approved (unpaid) and payout FAILED keep blocking; a REVERSED one releases the licence refund', async () => {
    const e = await event()
    const r = await sr.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'refund', draftId: e.d, service: 'whatsapp', note: 'unused' })
    await sr.decideServiceRequest({ adminUid: SUPER, id: r.id, action: 'approve', reason: 'approved by test', approvedAmountPaise: 100 } as never)
    const blocked = () => expect(refund(e.slug)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/event-service refund for this event is open or already approved\/paid/) })
    await blocked()
    await sr.decideServiceRequest({ adminUid: SUPER, id: r.id, action: 'mark_payout_failed', reason: 'bank rejected it' } as never)
    await blocked()
    await sr.decideServiceRequest({ adminUid: SUPER, id: r.id, action: 'reverse_approval', reason: 'payout failed — restore' } as never)
    expect((await get(`walletServiceRequests/${r.id}`))!.status).toBe('reversed')
    expect((await refund(e.slug)).refund).toMatchObject({ gatewayRefunded: true })
    expect(h.refunds).toHaveLength(1)
  }, T)

  it('CARRIED-IN UNITS outstanding still block (Phase 1)', async () => {
    const e = await event()
    await adminDb.doc(`eventServiceAllowances/${e.d}`).set({ whatsapp: { carriedIn: 4 } }, { merge: true })
    const a = await refused(e.slug)
    expect(a.conflicts.map(x => x.code)).toContain('CARRIED_IN_UNITS_OUTSTANDING')
  }, T)

  it('DESTINATION UNDER LICENCE REFUND · a carry-forward into it is refused (Phase 1)', async () => {
    const src = await event(), dest = await event()
    await adminDb.doc(`users/${dest.uid}`).delete()
    await adminDb.doc(`users/${src.uid}/eventDrafts/${dest.d}`).set({ eventDetails: { info: { name: 'Dest' } }, status: 'draft', updatedAt: FS.Timestamp.now() })
    paths.add(`users/${src.uid}/eventDrafts/${dest.d}`)
    await adminDb.doc(`walletServiceRequestGuards/${dest.d}`).set({ draftId: dest.d, licenceRefund: { eventId: dest.slug, attemptId: 'x' } })
    await adminDb.doc(`eventLicenses/${dest.slug}`).set({ organizerUid: src.uid, refundHold: { orderId: dest.orderId, attemptId: 'x' } }, { merge: true })
    await expect(sr.submitServiceRequest({ uid: src.uid, callerUid: src.uid, kind: 'carry_forward', draftId: src.d, service: 'whatsapp', destinationDraftId: dest.d, note: 'carry' }))
      .rejects.toMatchObject({ status: 409 })
  }, T)

  // ═══ races with the licence refund in flight ═════════════════════════════════════════════════════
  async function inFlight(e: Ev) {
    let open!: () => void
    h.gate = new Promise<void>(r => { open = r })
    const running = refund(e.slug)
    const until = Date.now() + 15_000
    while (!(await get(`eventLicenses/${e.slug}`))?.refundHold && Date.now() < until) await new Promise(r => setTimeout(r, 25))
    return { open, running }
  }
  const capture = (order: Record<string, unknown>, paymentId: string) => S.settleServiceOrderCapture({
    order: order as never, razorpayOrderId: String(order.razorpayOrderId), paymentId, amountPaise: Number(order.razorpayAmountPaise), currency: 'INR', gatewayStatus: 'captured', source: 'webhook',
  })

  it('NEW CAPACITY PURCHASE racing the refund · held for review, never applied; capacity unchanged', async () => {
    const e = await event({ open: true })                                                  // live: only the licence refund can refuse it
    const { open, running } = await inFlight(e)
    const c = await capOrder(e, { status: 'created' })                                    // checkout after the claim
    const out = await capture({ ...(await get(`licenseOrders/${c.id}`))!, orderId: c.id }, `pay_race_cap_${P}`)
    expect(out).toMatchObject({ kind: 'held', reason: 'lifecycle_ineligible' })
    open(); await running
    expect((await get(`events/${e.slug}`))!.totalCapacity).not.toBe(450)
    expect((await get(`failedRefunds/license_hold_${c.id}`))).toMatchObject({ status: 'open', paymentId: `pay_race_cap_${P}` })
    expect((await get(`licenseOrders/${c.id}`))!.licenceInactiveAtSettlement).toBe(true)     // refused BECAUSE of the licence refund
  }, T)

  it('NEW ADD-ON PURCHASE racing the refund · held, never applied; no unit added', async () => {
    const e = await event({ open: true })
    const { open, running } = await inFlight(e)
    const a = await addon(e, 4, { status: 'created' })
    const out = await capture({ ...(await get(`licenseOrders/${a.id}`))!, orderId: a.id }, `pay_race_add_${P}`)
    expect(out).toMatchObject({ kind: 'held', reason: 'licence_inactive' })
    open(); await running
    expect((await get(`eventServiceAllowances/${e.d}`))!.whatsapp.purchased).toBe(0)   // the activation's 10 retired, the add-on's 4 never added
  }, T)

  it('CAPTURED BUT UNSETTLED before the refund · blocks it (fail closed) until the sweep settles it', async () => {
    const e = await event({ open: true })
    const c = await capOrder(e, { status: 'created', extra: { createdAt: FS.Timestamp.fromMillis(Date.now() - 2 * 3_600_000) } })
    h.checkouts.set(c.rzp, [{ id: `pay_sweep_${P}`, status: 'captured', amount: 23_600, currency: 'INR', order_id: c.rzp }])
    expect(stateOf(await refused(e.slug), c.id)).toBe('payment_captured_unsettled')
    paths.add(`system/serviceOrderSweep_p7o_${P}`)
    const r = await SW.sweepServiceOrders({ mode: 'enforce', budgetMs: 120_000, scope: { organizerUid: e.uid, statePath: `system/serviceOrderSweep_p7o_${P}` } })
    expect(r.applied).toBe(1)                                                            // no refund running: it settles normally
    expect(stateOf(await refused(e.slug), c.id)).toBe('entitlement_outstanding')         // now a paid order to resolve
  }, T)

  it('RECOVERY SWEEP DURING the refund · the capture it finds is HELD, never applied', async () => {
    const e = await event({ open: true })
    const { open, running } = await inFlight(e)
    const c = await capOrder(e, { status: 'created', extra: { createdAt: FS.Timestamp.fromMillis(Date.now() - 2 * 3_600_000) } })
    h.checkouts.set(c.rzp, [{ id: `pay_sweep2_${P}`, status: 'captured', amount: 23_600, currency: 'INR', order_id: c.rzp }])
    paths.add(`system/serviceOrderSweep_p7o_${P}`)
    const r = await SW.sweepServiceOrders({ mode: 'enforce', budgetMs: 120_000, scope: { organizerUid: e.uid, statePath: `system/serviceOrderSweep_p7o_${P}` } })
    expect(r).toMatchObject({ applied: 0, held: 1 })
    open(); await running
    expect((await get(`failedRefunds/license_hold_${c.id}`))).toMatchObject({ reason: 'lifecycle_ineligible', paymentId: `pay_sweep2_${P}` })
    expect((await get(`licenseOrders/${c.id}`))!.licenceInactiveAtSettlement).toBe(true)
    expect((await get(`events/${e.slug}`))!.totalCapacity).not.toBe(450)
  }, T)

  // ═══ duplicates and concurrency ══════════════════════════════════════════════════════════════════
  it('DUPLICATE LICENCE REFUNDS · one refund; repeats are refused; no second record', async () => {
    const e = await event()
    const out = await Promise.allSettled([refund(e.slug), refund(e.slug), refund(e.slug)])
    expect(out.filter(o => o.status === 'fulfilled')).toHaveLength(1)
    await expect(refund(e.slug)).rejects.toMatchObject({ status: 409 })
    expect(h.refunds).toHaveLength(1)
  }, T)

  it('CONCURRENT LICENCE + SERVICE REFUND · never both', async () => {
    for (let i = 0; i < 3; i++) {
      const e = await event()
      const [s, l] = await Promise.allSettled([
        sr.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'refund', draftId: e.d, service: 'whatsapp', note: 'unused' }),
        refund(e.slug),
      ])
      expect(s.status === 'fulfilled' && l.status === 'fulfilled').toBe(false)
      h.refunds.length = 0
    }
  }, T)
})
