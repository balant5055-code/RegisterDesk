// R-A — a full refund the gateway processed AT ONCE (the Super Admin route) is counted on the payment intent — the
// authoritative refund tally — exactly once, in the SAME transaction that marks the registration refunded, and its
// refund operation is closed (refundOpsInFlight cleared). Before: only the registration + its mirror were written by
// the route; the intent was counted solely by the refund.processed webhook, so a lost webhook left the intent
// uncounted and the operation 'initiated' (a stale payout-exposure flag).
//
// REAL Firestore (emulator), REAL transitions: finalizePendingRegistrationRefund (route: { orderId, operationId };
// webhook: { claimRecord, orderId }) and accumulatePaymentRefund (the webhook's counting). No gateway call is made —
// the refund records are written with the real ensureRegistrationRefundRecord, as the route writes them.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `raf${process.pid}`

vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
// the refund email is STAGED in the transaction (real); its delivery is never started here
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined }))

type Scenario = { regId: string; orderId: string; payId: string; refundId: string; opId: string; claimPaise: number; amount: number }

describeEmu('R-A · full refund accounting consistency (real emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let n = 0

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    refunds = await import('@/lib/refunds/registrationRefunds')
  }, T)

  afterAll(async () => {
    if (!db) return
    // every document this suite wrote is namespaced by P; delete them (the emulator may be shared)
    for (const col of ['registrations', 'paymentIntents', 'registrationRefunds', 'attendeeOutbox']) {
      const snap = await db.collection(col).get()
      for (const d of snap.docs) if (d.id.includes(P)) await d.ref.delete()
    }
  }, T)

  /** A registration whose FINAL refund was claimed by the route (refund_pending + refundClaim with the operation) and
   *  accepted by the gateway (operation 'initiated', linked to the refund; the refund record written by the route). */
  async function seed(opts: { amount?: number; claimPaise?: number; counted?: Record<string, number>; ops?: Record<string, unknown>; manual?: boolean; intent?: 'none' | 'legacy' | 'normal' } = {}): Promise<Scenario> {
    const k = ++n
    const regId = `${P}-reg-${k}`, orderId = `order_${P}_${k}`, payId = `pay_${P}_${k}`, refundId = `rfnd_${P}_${k}`, opId = `op_${P}_${k}`
    const amount = opts.amount ?? 3000
    const claimPaise = opts.claimPaise ?? amount
    await db.doc(`registrations/${regId}`).set({
      organizerUid: `${P}-org`, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: 'refund_pending', amount, paymentId: payId,
      attendee: { name: 'A', email: `a${k}@rd.test` },
      refundClaim: { paymentId: payId, amountPaise: claimPaise, by: `${P}-admin`, operationId: opId },
    })
    const intentMode = opts.intent ?? 'normal'
    if (intentMode !== 'none') {
      await db.doc(`paymentIntents/${orderId}`).set({
        amount, currency: 'INR', registrationId: regId, paymentId: payId, organizerUid: `${P}-org`, eventSlug: `${P}-ev`, status: 'paid',
        ...(opts.counted ? { gatewayRefundsPaise: opts.counted } : {}),
        ...(intentMode === 'normal' ? {
          refundOperations: opts.ops ?? { [opId]: { operationId: opId, kind: 'final', amountPaise: claimPaise, status: 'initiated', refundId, by: `${P}-admin`, createdAtMs: Date.now(), leaseUntilMs: Date.now() } },
          refundOpsInFlight: true,
        } : {}),
        ...(opts.manual ? { manualRefundsPaise: { [`m_${P}_${k}`]: 500 } } : {}),
      })
    }
    await refunds.ensureRegistrationRefundRecord({
      razorpayRefundId: refundId, gatewayPaymentId: payId, gatewayOrderId: orderId, amountPaise: claimPaise,
      origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: regId, eventSlug: `${P}-ev`, organizerUid: `${P}-org`,
      metadata: { refundOperationId: opId, refundKind: 'final', gatewayStatus: 'processed' },
    })
    return { regId, orderId, payId, refundId, opId, claimPaise, amount }
  }

  // the three ways the refund is observed
  const route = (s: Scenario) => refunds.finalizePendingRegistrationRefund(s.regId, { refundId: s.refundId, amountPaise: s.claimPaise, gatewayPaymentId: s.payId }, { orderId: s.orderId, operationId: s.opId })
  const webhookCount = (s: Scenario) => refunds.accumulatePaymentRefund(s.orderId, s.refundId, s.claimPaise, { noteOperationId: s.opId })
  const webhookFinalize = (s: Scenario) => refunds.finalizePendingRegistrationRefund(s.regId, { refundId: s.refundId, amountPaise: s.claimPaise, gatewayPaymentId: s.payId }, { claimRecord: true, orderId: s.orderId })

  async function read(s: Scenario) {
    const [i, r] = await Promise.all([db.doc(`paymentIntents/${s.orderId}`).get(), db.doc(`registrations/${s.regId}`).get()])
    return { intent: i.exists ? i.data()! : null, reg: r.data()! }
  }
  const sumMap = (m: unknown) => Object.values((m ?? {}) as Record<string, number>).reduce((t, v) => t + v, 0)

  /** The consistent end state: counted ONCE by refund id, fullBy set, operation processed, nothing in flight, and the
   *  registration refunded with its mirror equal to the intent's counted total. */
  async function expectAccounted(s: Scenario, totalPaise = s.amount) {
    const { intent, reg } = await read(s)
    expect(intent!.gatewayRefundsPaise[s.refundId]).toBe(s.claimPaise)
    expect(sumMap(intent!.gatewayRefundsPaise)).toBe(totalPaise)
    expect(intent!.gatewayRefundFullBy).toBe(s.refundId)
    expect(intent!.refundOperations[s.opId].status).toBe('processed')
    expect(intent!.refundOperations[s.opId].refundId).toBe(s.refundId)
    expect(intent!.refundOpsInFlight).toBe(false)
    expect(reg.paymentStatus).toBe('refunded')
    expect(reg.gatewayRefundedPaise).toBe(totalPaise)
    expect(reg.refundAmount).toBe(totalPaise)
    expect(reg.refundId).toBe(s.refundId)
    return { intent, reg }
  }

  it('immediate full refund, webhook NEVER arrives: the route alone counts it once and closes the operation (no stale payout-exposure flag)', async () => {
    const s = await seed()
    expect(await route(s)).toBe('won')
    await expectAccounted(s)
    // the payout-exposure query (lib/settlements/payoutExposure.ts) no longer sees this payment as in flight
    const exposed = await db.collection('paymentIntents').where('refundOpsInFlight', '==', true).get()
    expect(exposed.docs.map(d => d.id)).not.toContain(s.orderId)
  }, T)

  it('webhook AFTER the route: its counting is a duplicate and its finalize a no-op — nothing changes', async () => {
    const s = await seed()
    expect(await route(s)).toBe('won')
    const before = (await read(s)).intent!
    const acc = await webhookCount(s)
    expect(acc.kind).toBe('duplicate')
    expect(acc.fullBy).toBe(s.refundId)                     // the webhook's own guard lets the full refund continue …
    expect(await webhookFinalize(s)).toBe('already_refunded')   // … and its transition finds the work done
    const { intent } = await expectAccounted(s)
    expect(intent!.gatewayRefundsPaise).toEqual(before.gatewayRefundsPaise)
    expect(intent!.refundOperations[s.opId]).toEqual(before.refundOperations[s.opId])
  }, T)

  it('webhook BEFORE the route: counted by the webhook, the route\'s transition counts nothing again', async () => {
    const s = await seed()
    expect((await webhookCount(s)).kind).toBe('full')
    const counted = (await read(s)).intent!
    expect(await route(s)).toBe('won')                      // the registration was still refund_pending
    const { intent } = await expectAccounted(s)
    expect(intent!.gatewayRefundsPaise).toEqual(counted.gatewayRefundsPaise)
    expect(intent!.refundOperations[s.opId].processedAtMs).toBe(counted.refundOperations[s.opId].processedAtMs)   // not re-closed
    expect(await webhookFinalize(s)).toBe('already_refunded')
  }, T)

  it('webhook path completes FIRST (count + finalize): the route finds it refunded and changes nothing', async () => {
    const s = await seed()
    expect((await webhookCount(s)).kind).toBe('full')
    expect(await webhookFinalize(s)).toBe('won')
    const done = (await read(s)).intent!
    expect(await route(s)).toBe('already_refunded')
    const { intent } = await expectAccounted(s)
    expect(intent!.gatewayRefundsPaise).toEqual(done.gatewayRefundsPaise)
  }, T)

  it('duplicate webhook deliveries (×3 after the route): every one a duplicate, counted once', async () => {
    const s = await seed()
    expect(await route(s)).toBe('won')
    for (let i = 0; i < 3; i++) expect((await webhookCount(s)).kind).toBe('duplicate')
    await expectAccounted(s)
  }, T)

  it('CONCURRENT route transition + webhook counting + webhook transition: exactly one transition wins, counted once', async () => {
    for (let round = 0; round < 5; round++) {
      const s = await seed()
      const [r, acc, w] = await Promise.all([route(s), webhookCount(s), webhookFinalize(s)])
      expect([r, w].filter(x => x === 'won')).toHaveLength(1)
      expect([r, w].filter(x => x !== 'won').every(x => x === 'already_refunded')).toBe(true)
      expect(['full', 'duplicate']).toContain(acc.kind)
      await expectAccounted(s)
    }
  }, T)

  it('CONCURRENT route + webhook transitions (no webhook counting yet): whichever WINS counts the refund, once', async () => {
    // Both transitions carry the orderId, so the one that wins the registration also counts the refund in its own
    // transaction (the operation is found by its refund id when no operation id is passed); the webhook's later
    // accumulatePaymentRefund is then a duplicate.
    for (let round = 0; round < 3; round++) {
      const s = await seed()
      const results = await Promise.all([route(s), webhookFinalize(s)])
      expect(results.filter(x => x === 'won')).toHaveLength(1)
      expect(results.filter(x => x !== 'won')).toEqual(['already_refunded'])
      await expectAccounted(s)
      expect((await webhookCount(s)).kind).toBe('duplicate')
      await expectAccounted(s)
    }
  }, T)

  it('route crashed BEFORE its transition, webhook lost: the finalizer\'s replay (webhook path) accounts it once', async () => {
    const s = await seed()
    // nothing ran after the gateway call: registration refund_pending, intent uncounted, operation initiated
    expect((await read(s)).intent!.gatewayRefundsPaise).toBeUndefined()
    expect((await webhookCount(s)).kind).toBe('full')           // the replayed refund.processed (pendingRefundFinalizer)
    expect(await webhookFinalize(s)).toBe('won')
    await expectAccounted(s)
    expect(await route(s)).toBe('already_refunded')           // a late route retry changes nothing
  }, T)

  it('duplicate refund id: a second route transition is refused; a different refund after the full one is never counted as full', async () => {
    const s = await seed()
    expect(await route(s)).toBe('won')
    expect(await route(s)).toBe('already_refunded')
    await expectAccounted(s)
    const extra = await refunds.accumulatePaymentRefund(s.orderId, `${s.refundId}_x`, 500)
    expect(extra.kind).toBe('already_full')
    const { intent } = await read(s)
    expect(Object.keys(intent!.gatewayRefundsPaise)).toEqual([s.refundId])
    expect(intent!.gatewayRefundFullBy).toBe(s.refundId)
  }, T)

  it('partial-refund regression: a planned partial, then the FINAL refund of the remainder through the route', async () => {
    const k = ++n
    const regId = `${P}-reg-${k}`, orderId = `order_${P}_${k}`, payId = `pay_${P}_${k}`
    const pOp = `op_${P}_${k}_p`, fOp = `op_${P}_${k}_f`, pRef = `rfnd_${P}_${k}_p`, fRef = `rfnd_${P}_${k}_f`
    await db.doc(`registrations/${regId}`).set({ organizerUid: `${P}-org`, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: 'paid', amount: 3000, paymentId: payId, attendee: { name: 'A', email: `p${k}@rd.test` } })
    await db.doc(`paymentIntents/${orderId}`).set({
      amount: 3000, currency: 'INR', registrationId: regId, paymentId: payId, organizerUid: `${P}-org`, eventSlug: `${P}-ev`, status: 'paid',
      refundOperations: { [pOp]: { operationId: pOp, kind: 'partial', amountPaise: 1000, status: 'initiated', refundId: pRef, by: `${P}-admin`, createdAtMs: Date.now(), leaseUntilMs: Date.now() } },
      refundOpsInFlight: true,
    })
    // the partial, processed at once — the route's EXISTING partial path (unchanged)
    const part = await refunds.accumulatePaymentRefund(orderId, pRef, 1000, { noteOperationId: pOp })
    expect(part).toMatchObject({ kind: 'partial', planned: true })
    let i = (await db.doc(`paymentIntents/${orderId}`).get()).data()!
    expect(i.gatewayRefundsPaise).toEqual({ [pRef]: 1000 })
    expect(i.refundOperations[pOp].status).toBe('processed')
    expect(i.refundOpsInFlight).toBe(false)
    expect((await db.doc(`registrations/${regId}`).get()).get('gatewayRefundedPaise')).toBe(1000)
    expect((await db.doc(`registrations/${regId}`).get()).get('paymentStatus')).toBe('paid')
    // the FINAL refund (the 2000 left) — claimed by the route, accepted and processed at once
    await db.doc(`paymentIntents/${orderId}`).update({
      [`refundOperations.${fOp}`]: { operationId: fOp, kind: 'final', amountPaise: 2000, status: 'initiated', refundId: fRef, by: `${P}-admin`, createdAtMs: Date.now(), leaseUntilMs: Date.now() },
      refundOpsInFlight: true,
    })
    await db.doc(`registrations/${regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: payId, amountPaise: 2000, by: `${P}-admin`, operationId: fOp } })
    await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: fRef, gatewayPaymentId: payId, gatewayOrderId: orderId, amountPaise: 2000, origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: regId, eventSlug: `${P}-ev`, organizerUid: `${P}-org`, metadata: { refundOperationId: fOp, refundKind: 'final', gatewayStatus: 'processed' } })
    const s: Scenario = { regId, orderId, payId, refundId: fRef, opId: fOp, claimPaise: 2000, amount: 3000 }
    expect(await route(s)).toBe('won')
    const { intent } = await expectAccounted(s, 3000)
    expect(intent!.gatewayRefundsPaise).toEqual({ [pRef]: 1000, [fRef]: 2000 })
    expect(intent!.refundOperations[pOp].status).toBe('processed')
    // and the partial's later webhook redelivery is still a no-op
    expect((await refunds.accumulatePaymentRefund(orderId, pRef, 1000, { noteOperationId: pOp })).kind).toBe('duplicate')
    i = (await db.doc(`paymentIntents/${orderId}`).get()).data()!
    expect(sumMap(i.gatewayRefundsPaise)).toBe(3000)
  }, T)

  it('payment intent MISSING: the registration is still finalized and no intent document is created', async () => {
    const s = await seed({ intent: 'none' })
    expect(await route(s)).toBe('won')
    expect((await db.doc(`paymentIntents/${s.orderId}`).get()).exists).toBe(false)
    const reg = (await db.doc(`registrations/${s.regId}`).get()).data()!
    expect(reg.paymentStatus).toBe('refunded')
    expect(reg).not.toHaveProperty('gatewayRefundedPaise')   // no intent ⇒ no mirror (unchanged behaviour)
  }, T)

  it('LEGACY intent (no refund operations, no counter map) and a legacy caller without orderId', async () => {
    const s = await seed({ intent: 'legacy' })
    expect(await route(s)).toBe('won')
    const i = (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
    expect(i.gatewayRefundsPaise).toEqual({ [s.refundId]: s.claimPaise })
    expect(i.gatewayRefundFullBy).toBe(s.refundId)
    expect(i).not.toHaveProperty('refundOperations')
    expect(i).not.toHaveProperty('refundOpsInFlight')
    // a caller that passes no orderId (pre-P1-B) never touches the intent
    const t = await seed()
    expect(await refunds.finalizePendingRegistrationRefund(t.regId, { refundId: t.refundId, amountPaise: t.claimPaise, gatewayPaymentId: t.payId })).toBe('won')
    const ti = (await db.doc(`paymentIntents/${t.orderId}`).get()).data()!
    expect(ti).not.toHaveProperty('gatewayRefundsPaise')
    expect(ti.refundOperations[t.opId].status).toBe('initiated')
  }, T)

  it('a MANUAL refund on the payment: the transition never counts the gateway refund (left to the review path)', async () => {
    const s = await seed({ manual: true })
    expect(await route(s)).toBe('won')
    const i = (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
    expect(i).not.toHaveProperty('gatewayRefundsPaise')
    expect(i.refundOperations[s.opId].status).toBe('initiated')
    expect((await webhookCount(s)).kind).toBe('manual_conflict')   // the existing review path still handles it
  }, T)
})
