// Financial remediation · Phase 6 (P2-4 / S-D5) — a service-refund approval is reversible until money is
// proven paid: payout states, verified payout evidence, gateway payout failures, and a reversal that
// restores EXACTLY the retired units / capacity only when provably safe (otherwise: held for review) —
// on REAL Firestore. Isolated (pid-suffixed) ids; Razorpay is an in-memory stub; nothing is ever refunded.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = process.pid
const SUPER = `p6r-super-${P}`
const SECRET = 'whsec_p6r_test_only'

const h = vi.hoisted(() => ({ auditThrows: 0 }))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: 'whsec_p6r_test_only' }))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_p6r', RAZORPAY_KEY_SECRET: 'p6r',
  razorpay: {
    orders: { fetchPayments: async () => ({ items: [] }) },
    payments: {
      refund: async () => { throw new Error('a refund must never be attempted in this suite') },
      fetchMultipleRefund: async () => ({ entity: 'collection', count: 0, items: [] }),
    },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
// Interrupted reversal: the audit row (staged in the same transaction) fails once ⇒ the transaction aborts.
vi.mock('@/lib/admin/audit', async orig => {
  const real = await orig<typeof import('@/lib/admin/audit')>()
  return { ...real, stageAdminAudit: (...a: Parameters<typeof real.stageAdminAudit>) => {
    if (h.auditThrows > 0) { h.auditThrows--; throw new Error('simulated interruption') }
    return real.stageAdminAudit(...a)
  } }
})

describeEmu('Phase 6 · reversible service-refund approvals and payout failure recovery', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let sr: typeof import('@/lib/wallet/serviceRequests')
  const paths = new Set<string>(), drafts = new Set<string>(), slugs = new Set<string>()
  let n = 0

  const put = async (p: string, data: Record<string, unknown>) => { paths.add(p); await adminDb.doc(p).set(data) }
  const get = async (p: string) => (await adminDb.doc(p).get()).data()
  const closed = () => FS.Timestamp.fromMillis(Date.now() - 3_600_000)

  /** A COMPLETED event whose activation order bought `whatsapp` units (paid via Razorpay order/payment). */
  async function event(whatsapp = 10) {
    const k = ++n
    const uid = `p6r-org-${k}-${P}`, d = `p6r-d${k}-${P}`, slug = `p6r-ev${k}-${P}`, orderId = `lic_${d}`
    drafts.add(d); slugs.add(slug)
    await put(`users/${uid}`, { uid, role: 'organizer', accountStatus: 'active', emailVerified: true, workspaceOwner: true })
    await put(`users/${uid}/eventDrafts/${d}`, { eventDetails: { info: { name: 'P6R' }, seo: { urlSlug: slug } }, status: 'published', lifecycleStatus: 'completed', completedAt: closed(), updatedAt: FS.Timestamp.now() })
    await put(`events/${slug}`, { slug, uid, draftId: d, lifecycleStatus: 'completed', completedAt: closed(), totalCapacity: 250, capacityPlan: 'custom' })
    await put(`registrationCounters/${slug}`, { eventSlug: slug, totalCount: 0 })
    await put(`eventLicenses/${slug}`, { eventId: slug, organizerUid: uid, orderId, commercialModel: 'capacity', capacity: 250, tier: 'free', version: 2, status: 'active' })
    await put(`licenseOrders/${orderId}`, {
      orderId, eventId: d, organizerUid: uid, status: 'paid', amountPaise: 17_700, razorpayAmountPaise: 17_700, razorpayOrderId: `order_p6r_${P}_${k}`, razorpayPaymentId: `pay_p6r_${P}_${k}`,
      purpose: 'purchase', commercialModel: 'capacity', paidAt: closed(), createdAt: closed(),
      serviceItems: [{ service: 'whatsapp', quantity: whatsapp, unitPricePaise: 100, basePaise: whatsapp * 100, gstRatePercent: 18, gstPaise: whatsapp * 18, totalPaise: whatsapp * 118, onExhausted: 'block' }],
      capacityChange: { operation: 'activation', capacity: 250, previousCapacity: null, freeCapacity: 100, chargeableCapacity: 150, totalPaise: 17_700 },
    })
    await put(`eventServiceAllowances/${d}`, { draftId: d, organizerUid: uid, appliedOrders: { [orderId]: true }, whatsapp: { purchased: whatsapp, consumed: 0, onExhausted: 'block' } })
    paths.add(`walletServiceRequestGuards/${d}`); paths.add(`walletServiceRequestsLocks/${d}__whatsapp`); paths.add(`walletServiceRequestsLocks/${d}__registrations`)
    return { uid, d, slug, orderId, rzp: `order_p6r_${P}_${k}`, pay: `pay_p6r_${P}_${k}` }
  }
  /** A COMPLETED capacity event: 300 seats (200 paid), 120 registered ⇒ 180 paid seats refundable. */
  async function capacityEvent() {
    const e = await event(0)
    await adminDb.doc(`events/${e.slug}`).set({ totalCapacity: 300 }, { merge: true })
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ capacity: 300 }, { merge: true })
    await adminDb.doc(`registrationCounters/${e.slug}`).set({ totalCount: 120 }, { merge: true })
    await adminDb.doc(`licenseOrders/${e.orderId}`).set({
      amountPaise: 35_400, razorpayAmountPaise: 35_400, serviceItems: [],
      capacityChange: { operation: 'activation', capacity: 300, previousCapacity: null, freeCapacity: 100, activationRatePaise: 150, chargeableCapacity: 200, basePaise: 30_000, gstRatePercent: 18, gstPaise: 5_400, totalPaise: 35_400, terms: {} },
    }, { merge: true })
    return e
  }

  const submit = (e: { uid: string; d: string }, service: 'whatsapp' | 'registrations' = 'whatsapp') =>
    sr.submitServiceRequest({ uid: e.uid, callerUid: e.uid, kind: 'refund', draftId: e.d, service, note: 'unused' })
  const decide = (id: string, action: Parameters<typeof sr.decideServiceRequest>[0]['action'], extra: Record<string, unknown> = {}) =>
    sr.decideServiceRequest({ adminUid: SUPER, id, action, reason: `${action} by test`, ...extra } as never)
  const approved = async (e: { uid: string; d: string }, service: 'whatsapp' | 'registrations' = 'whatsapp') => {
    const r = await submit(e, service)
    await decide(r.id, 'approve', { approvedAmountPaise: 100 })
    return r.id
  }
  const req = async (id: string) => (await get(`walletServiceRequests/${id}`))!
  const wa = async (d: string) => (await get(`eventServiceAllowances/${d}`))!.whatsapp as { purchased: number; consumed: number; refunded?: number }
  const audit = async (id: string) => (await adminDb.collection('adminAuditLogs').where('entityId', '==', id).get()).docs.map(d => d.get('action') as string).sort()
  const gatewayRefund = async (refundId: string, e: { uid: string; d: string; pay: string; orderId: string; rzp: string }, o: { status?: string; amountPaise?: number } = {}) =>
    put(`gatewayRefunds/${refundId}`, {
      razorpayRefundId: refundId, paymentId: e.pay, amountPaise: o.amountPaise ?? 100, currency: 'INR', status: o.status ?? 'processed',
      link: { kind: 'licence_order', licenseOrderId: e.orderId, razorpayOrderId: e.rzp, eventId: e.d, organizerUid: e.uid, verification: 'payment_matches', classification: 'external', relatedHoldIds: [], chargedPaise: 17_700, problems: [], purpose: 'purchase' },
    })

  async function wipe() {
    for (const d of drafts) {
      for (const x of (await adminDb.collection('walletServiceRequests').where('sourceDraftId', '==', d).get()).docs) {
        for (const a of (await adminDb.collection('adminAuditLogs').where('entityId', '==', x.id).get()).docs) await a.ref.delete()
        await x.ref.delete()
      }
      await adminDb.recursiveDelete(adminDb.doc(`eventServiceAllowances/${d}`)).catch(() => null)
    }
    for (const p of paths) await adminDb.doc(p).delete().catch(() => null)
    paths.clear(); drafts.clear(); slugs.clear()
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    sr = await import('@/lib/wallet/serviceRequests')
  }, T)
  beforeEach(async () => { h.auditThrows = 0; await wipe() }, T)
  afterAll(wipe, T)

  // ═══ successful payouts ══════════════════════════════════════════════════════════════════════════
  it('BANK PAYOUT · approved → payout started → processed (> ₹0, reference); units stay retired; full audit trail', async () => {
    const e = await event()
    const id = await approved(e)
    expect(await wa(e.d)).toMatchObject({ refunded: 10 })
    await decide(id, 'mark_payout_initiated', { payoutMethod: 'manual_bank', externalReference: 'UTR123456' })
    expect(await req(id)).toMatchObject({ status: 'payout_initiated', payout: { method: 'manual_bank', reference: 'UTR123456' } })
    await expect(decide(id, 'mark_processed', { externalReference: 'UTR123456', refundedAmountPaise: 0 })).rejects.toMatchObject({ code: 'REFUNDED_AMOUNT_INVALID' })
    await expect(decide(id, 'mark_processed', { externalReference: 'UTR123456', refundedAmountPaise: 100, payoutMethod: 'razorpay_refund' })).rejects.toMatchObject({ code: 'PAYOUT_METHOD_MISMATCH' })
    await decide(id, 'mark_processed', { externalReference: 'UTR123456', refundedAmountPaise: 100 })
    expect(await req(id)).toMatchObject({ status: 'processed', refundedAmountPaise: 100, processed: { payoutMethod: 'manual_bank' } })
    expect(await wa(e.d)).toMatchObject({ refunded: 10 })
    expect(await audit(id)).toEqual(['wallet_service_request.approved', 'wallet_service_request.payout_initiated', 'wallet_service_request.processed'])
    await expect(decide(id, 'reverse_approval')).rejects.toMatchObject({ code: 'INVALID_STATE' })   // money moved: never reversible
  }, T)

  it('RAZORPAY PAYOUT · confirmed only by the recorded gateway refund (processed, INR, exact amount, this organizer, unused)', async () => {
    const e = await event()
    const id = await approved(e)
    const rf = `rfnd_p6r${P}a`
    await expect(decide(id, 'mark_payout_initiated', { payoutMethod: 'razorpay_refund', externalReference: 'UTR1' })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_ID_REQUIRED' })
    await decide(id, 'mark_payout_initiated', { payoutMethod: 'razorpay_refund', externalReference: rf })
    // MISSING EVIDENCE: nothing recorded from the gateway yet.
    await expect(decide(id, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_UNVERIFIED' })
    // UNKNOWN / PENDING status at the gateway: not a completed payout.
    await gatewayRefund(rf, e, { status: 'pending' })
    await expect(decide(id, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_UNVERIFIED' })
    await gatewayRefund(rf, e, { status: 'unknown' })
    await expect(decide(id, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_UNVERIFIED' })
    await gatewayRefund(rf, e, { status: 'processed', amountPaise: 90 })
    await expect(decide(id, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_UNVERIFIED' })
    expect((await req(id)).status).toBe('payout_initiated')
    await gatewayRefund(rf, e, { status: 'processed', amountPaise: 100 })
    await decide(id, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })
    expect(await req(id)).toMatchObject({ status: 'processed', gatewayRefundId: rf, processed: { payoutMethod: 'razorpay_refund' } })
    // The same gateway refund can never confirm a second request.
    const e2 = await event()
    const id2 = await approved(e2)
    await decide(id2, 'mark_payout_initiated', { payoutMethod: 'razorpay_refund', externalReference: rf })
    await expect(decide(id2, 'mark_processed', { externalReference: rf, refundedAmountPaise: 100 })).rejects.toMatchObject({ code: 'GATEWAY_REFUND_UNVERIFIED' })
  }, T)

  // ═══ failed payouts and safe restoration ═════════════════════════════════════════════════════════
  it('FAILED PAYOUT → REVERSAL · the exact units come back once; the approval and every step stay on record; repeats change nothing', async () => {
    const e = await event()
    const id = await approved(e)
    await decide(id, 'mark_payout_initiated', { payoutMethod: 'manual_bank', externalReference: 'UTR777' })
    await expect(decide(id, 'reverse_approval')).rejects.toMatchObject({ code: 'INVALID_STATE' })   // money may be in flight
    await decide(id, 'mark_payout_failed')
    expect(await decide(id, 'mark_payout_failed')).toMatchObject({ already: true })                 // duplicate failure report
    expect((await req(id)).payoutFailures).toHaveLength(1)
    expect(await wa(e.d)).toMatchObject({ refunded: 10 })                                           // still retired until a decision
    expect((await get(`walletServiceRequestGuards/${e.d}`))!.refundRequestIds).toContain(id)          // still blocks a licence refund
    const out = await Promise.allSettled([decide(id, 'reverse_approval'), decide(id, 'reverse_approval'), decide(id, 'reverse_approval')])
    expect(out.every(o => o.status === 'fulfilled')).toBe(true)
    expect(await wa(e.d)).toMatchObject({ refunded: 0, purchased: 10 })                             // restored exactly once
    const r = await req(id)
    expect(r).toMatchObject({ status: 'reversed', reversal: { unitsRestored: 10 }, decision: { action: 'approved' }, approvedAmountPaise: 100 })
    expect(r.history.map((x: { action: string }) => x.action)).toEqual(['submitted', 'approved', 'payout_initiated', 'payout_failed', 'reversed'])
    expect(await audit(id)).toEqual(['wallet_service_request.approval_reversed', 'wallet_service_request.approved', 'wallet_service_request.payout_failed', 'wallet_service_request.payout_initiated'])
    expect((await get(`walletServiceRequestGuards/${e.d}`))!.refundRequestIds).not.toContain(id)    // no longer blocks a licence refund
    expect(await decide(id, 'reverse_approval')).toMatchObject({ already: true })
    expect(await wa(e.d)).toMatchObject({ refunded: 0 })
  }, T)

  it('RETRY AFTER INTERRUPTED RESTORATION · an aborted reversal changes nothing; the retry restores once', async () => {
    const e = await event()
    const id = await approved(e)
    await decide(id, 'mark_payout_failed')
    h.auditThrows = 1
    await expect(decide(id, 'reverse_approval')).rejects.toThrow('simulated interruption')
    expect(await req(id)).toMatchObject({ status: 'payout_failed' })
    expect(await wa(e.d)).toMatchObject({ refunded: 10 })
    await decide(id, 'reverse_approval')
    expect(await wa(e.d)).toMatchObject({ refunded: 0 })
  }, T)

  // ═══ restoration refused ⇒ held for review, nothing restored ═════════════════════════════════════
  const refusedWith = async (setup: (e: Awaited<ReturnType<typeof event>>) => Promise<void>, problem: string) => {
    const e = await event()
    const id = await approved(e)
    await decide(id, 'mark_payout_failed')
    await setup(e)
    await decide(id, 'reverse_approval')
    expect(await req(id)).toMatchObject({ status: 'review_required', restorationReview: { problem } })
    expect((await wa(e.d)).refunded).toBe(10)
    expect(await audit(id)).toContain('wallet_service_request.restoration_review')
    return { e, id }
  }

  it('REFUSED · event closed for good (archived) — held for review; after the event is valid again a retry reverses', async () => {
    const { e, id } = await refusedWith(async ev => { await adminDb.doc(`events/${ev.slug}`).set({ lifecycleStatus: 'archived', archivedAt: closed() }, { merge: true }) }, 'event_not_eligible')
    await adminDb.doc(`events/${e.slug}`).set({ lifecycleStatus: 'completed', archivedAt: FS.FieldValue.delete() }, { merge: true })
    await decide(id, 'reverse_approval')
    expect(await req(id)).toMatchObject({ status: 'reversed' })
    expect((await wa(e.d)).refunded).toBe(0)
  }, T)

  it('REFUSED · licence inactive', async () => {
    await refusedWith(async ev => { await adminDb.doc(`eventLicenses/${ev.slug}`).set({ admin: { lifecycle: 'suspended' } }, { merge: true }) }, 'licence_inactive')
  }, T)

  it('REFUSED · units consumed or changed since the approval', async () => {
    await refusedWith(async ev => { await adminDb.doc(`eventServiceAllowances/${ev.d}`).set({ whatsapp: { consumed: 1 } }, { merge: true }) }, 'units_consumed_or_changed')
  }, T)

  it('REFUSED · another request (carry-forward / refund) of this service is in progress', async () => {
    await refusedWith(async ev => { await adminDb.doc(`walletServiceRequestsLocks/${ev.d}__whatsapp`).set({ requestId: `p6r-other-${P}` }) }, 'other_request_in_progress')
  }, T)

  it('REFUSED · a licence refund is in progress for the event', async () => {
    await refusedWith(async ev => { await adminDb.doc(`eventLicenses/${ev.slug}`).set({ refundHold: { orderId: ev.orderId, attemptId: 'x' } }, { merge: true }) }, 'licence_refund_in_progress')
  }, T)

  it('REFUSED · the order the approval was valued from is no longer paid', async () => {
    await refusedWith(async ev => { await adminDb.doc(`licenseOrders/${ev.orderId}`).set({ status: 'refunded' }, { merge: true }) }, 'backing_order_not_paid')
  }, T)

  // ═══ capacity ═════════════════════════════════════════════════════════════════════════════════════
  it('CAPACITY · a reversal restores exactly the refunded seats (event + licence) once', async () => {
    const e = await capacityEvent()
    const id = await approved(e, 'registrations')
    expect((await get(`events/${e.slug}`))!.totalCapacity).toBe(120)
    await decide(id, 'mark_payout_failed')
    await decide(id, 'reverse_approval')
    expect((await get(`events/${e.slug}`))!.totalCapacity).toBe(300)
    expect((await get(`eventLicenses/${e.slug}`))!.capacity).toBe(300)
    expect(await req(id)).toMatchObject({ status: 'reversed', reversal: { capacityBefore: 120, capacityAfter: 300, unitsRestored: null } })
    expect(await decide(id, 'reverse_approval')).toMatchObject({ already: true })
    expect((await get(`events/${e.slug}`))!.totalCapacity).toBe(300)
  }, T)

  it('CAPACITY BLOCKED · reservations beyond the reduced capacity, or a capacity changed since the approval ⇒ review, nothing restored', async () => {
    const a = await capacityEvent()
    const ida = await approved(a, 'registrations')
    await decide(ida, 'mark_payout_failed')
    await adminDb.doc(`registrationCounters/${a.slug}`).set({ reservedCount: 5 }, { merge: true })
    await decide(ida, 'reverse_approval')
    expect(await req(ida)).toMatchObject({ status: 'review_required', restorationReview: { problem: 'registrations_exceed_capacity' } })
    expect((await get(`events/${a.slug}`))!.totalCapacity).toBe(120)
    const b = await capacityEvent()
    const idb = await approved(b, 'registrations')
    await decide(idb, 'mark_payout_failed')
    await adminDb.doc(`events/${b.slug}`).set({ totalCapacity: 150 }, { merge: true })
    await decide(idb, 'reverse_approval')
    expect(await req(idb)).toMatchObject({ status: 'review_required', restorationReview: { problem: 'capacity_changed_since_approval' } })
    expect((await get(`events/${b.slug}`))!.totalCapacity).toBe(150)
  }, T)

  // ═══ gateway payout failure ═══════════════════════════════════════════════════════════════════════
  it('GATEWAY FAILURE · Razorpay refund.failed moves the payout to failed — once, however often it is delivered; nothing restored by itself', async () => {
    const e = await event()
    const id = await approved(e)
    const rf = `rfnd_p6r${P}f`
    await decide(id, 'mark_payout_initiated', { payoutMethod: 'razorpay_refund', externalReference: rf })
    paths.add(`gatewayRefunds/${rf}`); paths.add(`gatewayRefundPayments/${e.pay}`)
    const { POST } = await import('@/app/api/webhooks/razorpay/route')
    const send = async () => {
      const body = JSON.stringify({ event: 'refund.failed', payload: { refund: { entity: { id: rf, amount: 100, currency: 'INR', payment_id: e.pay, status: 'failed', error_description: 'beneficiary bank rejected' } }, payment: { entity: { id: e.pay, order_id: e.rzp } } } })
      const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex')
      return (await POST(new NextRequest('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': sig }, body }))).status
    }
    expect(await send()).toBe(200)
    expect(await send()).toBe(200)
    await Promise.all([sr.recordGatewayPayoutFailure({ gatewayRefundId: rf, failureReason: null }), sr.recordGatewayPayoutFailure({ gatewayRefundId: rf, failureReason: null })])
    const r = await req(id)
    expect(r.status).toBe('payout_failed')
    expect(r.payoutFailures).toHaveLength(1)
    expect(r.payoutFailures[0]).toMatchObject({ source: 'gateway', gatewayRefundId: rf })
    expect((await get(`gatewayRefunds/${rf}`))!.status).toBe('failed')                            // Phase 4 record kept
    expect((await wa(e.d)).refunded).toBe(10)
    expect(await audit(id)).toContain('wallet_service_request.payout_failed')
  }, T)

  it('NO SILENT LOSS · every refund approval that did not pay out ends reversed, payout_failed or review_required — each with its record', async () => {
    const e = await event()
    const id = await approved(e)
    await decide(id, 'mark_payout_failed')
    await adminDb.doc(`eventLicenses/${e.slug}`).set({ admin: { lifecycle: 'cancelled' } }, { merge: true })
    await decide(id, 'reverse_approval')
    const r = await req(id)
    expect(['reversed', 'payout_failed', 'review_required']).toContain(r.status)
    expect(r.restorationReview ?? r.reversal ?? r.payoutFailures).toBeTruthy()
    expect((await wa(e.d)).refunded).toBe(10)                                                      // units held, not destroyed
  }, T)
})
