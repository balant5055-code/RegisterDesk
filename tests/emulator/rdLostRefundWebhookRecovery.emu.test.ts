// R-D — lost refund-webhook recovery, against the REAL Firestore emulator and the REAL webhook handler:
//   • finalizeStalledPartialRefunds: a PARTIAL refund operation whose refund.processed / refund.failed never arrived is
//     resolved from the gateway's OWN refund record (Razorpay mocked here), verified, and applied through the existing
//     webhook handler — counted once (accumulatePaymentRefund), failed safely (recordRefundFailure), or left alone;
//   • a FULL refund the route finalized (R-A) closes its settlement refund hold through the shared, evidence-gated
//     closeRefundHoldOrQueue — even though its webhook never arrives.
// REAL: settlement credit (ptx + wallet), operation holds, hold lift / closure, refund records, mirrors. No real gateway,
// no email: delivery is never started. Private namespace P; every document written is deleted in afterAll.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import crypto from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `rdr${process.pid}`
const WHSEC = 'rd_whsec_test_only'
const HOUR = 3_600_000

type Gw = { id: string; entity: 'refund'; amount: number; currency?: string; status: string; payment_id: string; notes: Record<string, string> }
const h = vi.hoisted(() => ({
  refunds: new Map<string, Gw[]>(),
  lookupFails: false,
  /** override the payment entity (else: id, this order, amount_refunded = Σ live listed refunds) */
  paymentOverride: new Map<string, Record<string, unknown>>(),
  reads: 0,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_rd', RAZORPAY_KEY_SECRET: 'rd_key_secret',
  razorpay: {
    payments: {
      refund: async () => { throw new Error('R-D recovery must never create a refund (test)') },
      fetchMultipleRefund: async (paymentId: string) => {
        h.reads++
        if (h.lookupFails) throw new Error('gateway down (test)')
        const items = h.refunds.get(paymentId) ?? []
        return { entity: 'collection', count: items.length, items }
      },
      fetch: async (paymentId: string) => {
        if (h.lookupFails) throw new Error('gateway down (test)')
        const live = (h.refunds.get(paymentId) ?? []).filter(r => r.status !== 'failed').reduce((s, r) => s + r.amount, 0)
        return { id: paymentId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: paymentId.replace(/^pay_/, 'order_'), amount_refunded: live, ...(h.paymentOverride.get(paymentId) ?? {}) }
      },
    },
  },
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined }))

type S = { regId: string; orderId: string; payId: string; uid: string; ops: Array<{ opId: string; refundId: string | null; amount: number; kind: 'partial' | 'final' }> }

describeEmu('R-D · lost refund webhook recovery (real emulator, real webhook handler)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let finalizer: typeof import('@/lib/refunds/pendingRefundFinalizer')
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let recon: typeof import('@/lib/payments/registrationReconciliation')
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let reverse: typeof import('@/lib/firebase/firestore/platformTransactions').reversePlatformTransactionAndDebit
  let webhookPOST: typeof import('@/app/api/webhooks/razorpay/route').POST
  let NextRequestC: typeof import('next/server').NextRequest
  let n = 0

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    finalizer = await import('@/lib/refunds/pendingRefundFinalizer')
    refunds = await import('@/lib/refunds/registrationRefunds')
    recon = await import('@/lib/payments/registrationReconciliation')
    ;({ recordPlatformTransactionAndCredit: credit, reversePlatformTransactionAndDebit: reverse } = await import('@/lib/firebase/firestore/platformTransactions'))
    ;({ POST: webhookPOST } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ NextRequest: NextRequestC } = await import('next/server'))
  }, T)

  afterAll(async () => {
    if (!db) return
    const cols = ['registrations', 'paymentIntents', 'registrationRefunds', 'platformTransactions', 'organizerRevenueWallets', 'refundFinalizerChecks',
      'attendeeOutbox', 'refundLedgerReconciliation', 'refundHoldClosureReconciliation', 'refundReversalQueue', 'adminAuditLogs', 'paymentEvents', 'webhookEvents']
    for (const col of cols) {
      const snap = await db.collection(col).get().catch(() => null)
      for (const d of snap?.docs ?? []) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete()
    }
  }, T)

  const AGO = () => Date.now() - 2 * HOUR
  const run = (nowMs = Date.now()) => finalizer.finalizeStalledPartialRefunds({ maxLookups: 50, limit: 500, nowMs, budgetMs: 60_000 })

  /** A paid registration with its credited settlement (₹30 → ₹28.90 net) and refund OPERATIONS accepted by the gateway
   *  (a pending webhook each) — the settlement held by those operations, as claimRefundOperation holds it. */
  async function seed(opts: { ops?: Array<{ amount: number; kind?: 'partial' | 'final'; linked?: boolean }>; hold?: boolean; legacy?: boolean } = {}): Promise<S> {
    const k = ++n
    const uid = `${P}-org-${k}`, regId = `${P}-reg-${k}`, payId = `pay_${P}_${k}`, orderId = `order_${P}_${k}`
    await db.doc(`registrations/${regId}`).set({ organizerUid: uid, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: 'paid', amount: 3000, paymentId: payId, paymentOrderId: orderId, attendee: { name: 'A', email: `a${k}@rd.test` } })
    if (opts.hold !== false) {
      await credit({
        id: `ptx_${regId}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: `${P}-ev`, entityType: 'event',
        sourceId: regId, sourceType: 'registration', payerName: 'A', payerEmail: `a${k}@rd.test`, grossAmountPaise: 3000,
        platformFeeBasePaise: 30, platformFeeGstPaise: 5, platformFeeTotalPaise: 35, gatewayFeeEstimatePaise: 75, netSettlementPaise: 2890,
        feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: payId, gatewayOrderId: orderId,
      } as never, { organizerUid: uid, grossAmountPaise: 3000, feesTotalPaise: 110, netSettlementPaise: 2890 } as never)
    }
    const ops = (opts.ops ?? [{ amount: 1000 }]).map((o, i) => ({ opId: `op_${P}_${k}_${i}`, refundId: o.linked === false ? null : `rfnd_${P}_${k}_${i}`, amount: o.amount, kind: o.kind ?? 'partial' as const }))
    const t = AGO()
    await db.doc(`paymentIntents/${orderId}`).set({
      amount: 3000, ...(opts.legacy ? {} : { currency: 'INR', provider: 'razorpay' }), registrationId: regId, paymentId: payId, organizerUid: uid, eventSlug: `${P}-ev`, status: 'paid',
      refundOperations: Object.fromEntries(ops.map(o => [o.opId, {
        operationId: o.opId, kind: o.kind, amountPaise: o.amount, status: o.refundId ? 'initiated' : 'initiating', refundId: o.refundId, by: `${P}-admin`,
        createdAtMs: t, leaseUntilMs: t, ...(opts.legacy ? {} : { gatewayAttemptedAtMs: t }),
      }])),
      refundOpsInFlight: true,
    })
    if (opts.hold !== false) {
      await db.doc(`platformTransactions/ptx_${regId}`).update({
        releaseStatus: 'held',
        releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: [], refundOperationIds: ops.map(o => o.opId), heldAt: new Date(t) },
      })
    }
    return { regId, orderId, payId, uid, ops }
  }
  /** what Razorpay holds for the payment */
  const gw = (s: S, i: number, over: Partial<Gw> = {}): Gw => ({
    id: s.ops[i].refundId ?? `rfnd_${P}_gw_${s.ops[i].opId}`, entity: 'refund', amount: s.ops[i].amount, currency: 'INR', status: 'processed',
    payment_id: s.payId, notes: { registrationId: s.regId, reason: 'organizer_initiated', refundOperationId: s.ops[i].opId }, ...over,
  })
  const setGateway = (s: S, items: Gw[]) => h.refunds.set(s.payId, items)
  const intentOf = async (s: S) => (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
  const regOf = async (s: S) => (await db.doc(`registrations/${s.regId}`).get()).data()!
  const ptxOf = async (s: S) => (await db.doc(`platformTransactions/ptx_${s.regId}`).get()).data()!
  const checkOf = async (s: S, i: number) => (await db.doc(`refundFinalizerChecks/${s.orderId}:${s.ops[i].opId}`).get()).data()
  const sum = (m: unknown) => Object.values((m ?? {}) as Record<string, number>).reduce((t, v) => t + v, 0)

  /** the real refund.processed / refund.failed delivery (signed), as Razorpay would send it */
  async function deliver(s: S, r: Gw, eventId: string) {
    const payment = { id: s.payId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: s.orderId }
    const body = JSON.stringify({ entity: 'event', event: r.status === 'failed' ? 'refund.failed' : 'refund.processed', contains: ['refund', 'payment'], payload: { refund: { entity: r }, payment: { entity: payment } }, created_at: Math.floor(Date.now() / 1000) })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhookPOST(new NextRequestC('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId }, body }))
  }

  it('LOST partial webhook, PROCESSED at the gateway: counted once, operation closed, mirror kept, hold lifted, registration stays paid', async () => {
    const s = await seed()
    setGateway(s, [gw(s, 0)])
    await run()
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.ops[0].refundId!]: 1000 })
    expect(i.refundOperations[s.ops[0].opId].status).toBe('processed')
    expect(i.refundOpsInFlight).toBe(false)
    const reg = await regOf(s)
    expect(reg.paymentStatus).toBe('paid')
    expect(reg.gatewayRefundedPaise).toBe(1000)
    expect((await db.doc(`registrationRefunds/${s.ops[0].refundId}`).get()).get('status')).toBe('processed')
    const ptx = await ptxOf(s)
    expect(ptx.releaseHold).toBeUndefined()                 // the operation's own hold, lifted: nothing else needs it
    expect(ptx.releaseStatus).toBe('pending')
    expect(await checkOf(s, 0)).toMatchObject({ lastOutcome: 'applied_processed', closedAtMs: expect.any(Number) })
  }, T)

  it('FAILED at the gateway: recorded failed, reservation released, NOT counted, settlement hold KEPT for review', async () => {
    const s = await seed()
    setGateway(s, [gw(s, 0, { status: 'failed' })])
    await run()
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise ?? {}).toEqual({})
    expect(i.refundOperations[s.ops[0].opId].status).toBe('failed')
    expect(i.refundOpsInFlight).toBe(false)
    const rec = (await db.doc(`registrationRefunds/${s.ops[0].refundId}`).get()).data()!
    expect(rec.status).toBe('failed')
    expect(rec.reviewOpen).toBe(true)
    const ptx = await ptxOf(s)
    expect(ptx.releaseStatus).toBe('held')
    expect(ptx.releaseHold.placedBy).toBe('refund_operation')
    expect((await regOf(s)).gatewayRefundedPaise ?? 0).toBe(0)
  }, T)

  it('UNKNOWN outcome (pending / created at the gateway, or the gateway unreachable): nothing changes, re-checked later', async () => {
    for (const status of ['pending', 'created']) {
      const s = await seed()
      setGateway(s, [gw(s, 0, { status })])
      await run()
      const i = await intentOf(s)
      expect(i.gatewayRefundsPaise ?? {}).toEqual({})
      expect(i.refundOperations[s.ops[0].opId].status).toBe('initiated')
      expect(i.refundOpsInFlight).toBe(true)
      expect((await ptxOf(s)).releaseStatus).toBe('held')
      const c = await checkOf(s, 0)
      expect(c).toMatchObject({ lastOutcome: 'wait', lastDetail: `gateway_status_${status}` })
      expect(c!.nextCheckAtMs).toBeGreaterThan(Date.now())
      expect(c!.reviewRequired).toBeUndefined()
    }
    const s = await seed()
    setGateway(s, [gw(s, 0)])
    h.lookupFails = true
    try { await run() } finally { h.lookupFails = false }
    expect((await intentOf(s)).refundOperations[s.ops[0].opId].status).toBe('initiated')
    expect(await checkOf(s, 0)).toMatchObject({ lastOutcome: 'wait' })
  }, T)

  it('DUPLICATE recovery runs (sequential, after back-off, and concurrent): counted exactly once', async () => {
    const s = await seed()
    setGateway(s, [gw(s, 0)])
    await Promise.all([run(), run()])                         // two concurrent runs: one lease, one replay
    await run(Date.now() + 2 * HOUR)                          // a later run: the operation is no longer in flight
    const i = await intentOf(s)
    expect(sum(i.gatewayRefundsPaise)).toBe(1000)
    expect(i.refundOperations[s.ops[0].opId].status).toBe('processed')
    expect((await regOf(s)).gatewayRefundedPaise).toBe(1000)
    expect((await checkOf(s, 0))!.checks).toBe(1)
  }, T)

  it('a PENDING operation backs off: an immediate second run does not read the gateway for it again', async () => {
    const s = await seed()
    setGateway(s, [gw(s, 0, { status: 'pending' })])
    await run()
    const before = (await checkOf(s, 0))!.checks
    const r = await run()
    expect((await checkOf(s, 0))!.checks).toBe(before)
    expect(r.deferredBackoff).toBeGreaterThanOrEqual(1)
  }, T)

  it('DUPLICATE refund id / the real webhook arriving AFTER recovery: a duplicate, nothing counted twice', async () => {
    const s = await seed()
    setGateway(s, [gw(s, 0)])
    await run()
    for (let i = 0; i < 2; i++) expect((await deliver(s, gw(s, 0), `evt_${P}_late_${s.ops[0].opId}_${i}`)).status).toBeLessThan(300)
    const i = await intentOf(s)
    expect(sum(i.gatewayRefundsPaise)).toBe(1000)
    expect((await regOf(s)).gatewayRefundedPaise).toBe(1000)
  }, T)

  it('WRONG payment id / amount / currency, or two refunds naming the operation: nothing applied, hold kept, flagged for review', async () => {
    const cases: Array<[string, (s: S) => Gw[]]> = [
      ['payment', s => [gw(s, 0, { payment_id: `pay_${P}_other` })]],
      ['amount', s => [gw(s, 0, { amount: 999 })]],
      ['currency', s => [gw(s, 0, { currency: 'USD' })]],
      ['conflict', s => [gw(s, 0), gw(s, 0, { id: `${s.ops[0].refundId}_dup` })]],
    ]
    for (const [label, items] of cases) {
      const s = await seed()
      setGateway(s, items(s))
      await run()
      const i = await intentOf(s)
      expect(i.gatewayRefundsPaise ?? {}, label).toEqual({})
      expect(i.refundOperations[s.ops[0].opId].status, label).toBe('initiated')
      expect((await ptxOf(s)).releaseStatus, label).toBe('held')
      expect(await checkOf(s, 0), label).toMatchObject({ lastOutcome: 'review', reviewRequired: true })
    }
  }, T)

  it('MULTIPLE operations on one payment: each resolved on its own; the hold stays until the LAST one is processed', async () => {
    const s = await seed({ ops: [{ amount: 1000 }, { amount: 500 }] })
    setGateway(s, [gw(s, 0), gw(s, 1, { status: 'pending' })])
    await run()
    let i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.ops[0].refundId!]: 1000 })
    expect(i.refundOperations[s.ops[1].opId].status).toBe('initiated')
    expect(i.refundOpsInFlight).toBe(true)
    expect((await ptxOf(s)).releaseStatus).toBe('held')     // another operation is still in flight
    setGateway(s, [gw(s, 0), gw(s, 1)])
    await run(Date.now() + 2 * HOUR)
    i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.ops[0].refundId!]: 1000, [s.ops[1].refundId!]: 500 })
    expect(i.refundOpsInFlight).toBe(false)
    expect((await ptxOf(s)).releaseHold).toBeUndefined()
    expect((await regOf(s)).gatewayRefundedPaise).toBe(1500)
  }, T)

  it('an attempted-but-UNLINKED operation is matched by notes.refundOperationId — and never concluded "no refund" when absent', async () => {
    const s = await seed({ ops: [{ amount: 1000, linked: false }] })
    setGateway(s, [])
    await run()
    expect((await intentOf(s)).refundOperations[s.ops[0].opId].status).toBe('initiating')
    expect(await checkOf(s, 0)).toMatchObject({ lastOutcome: 'wait', lastDetail: 'no_refund_names_operation' })
    setGateway(s, [gw(s, 0)])
    await run(Date.now() + 2 * HOUR)
    const i = await intentOf(s)
    expect(i.refundOperations[s.ops[0].opId]).toMatchObject({ status: 'processed', refundId: gw(s, 0).id })
    expect(sum(i.gatewayRefundsPaise)).toBe(1000)
  }, T)

  it('CONCURRENT real webhook delivery and recovery: counted once', async () => {
    for (let round = 0; round < 3; round++) {
      const s = await seed()
      setGateway(s, [gw(s, 0)])
      await Promise.all([deliver(s, gw(s, 0), `evt_${P}_race_${s.ops[0].opId}`), run()])
      const i = await intentOf(s)
      expect(sum(i.gatewayRefundsPaise)).toBe(1000)
      expect(i.refundOperations[s.ops[0].opId].status).toBe('processed')
      expect((await regOf(s)).gatewayRefundedPaise).toBe(1000)
    }
  }, T)

  it('PARTIAL then FULL: the partial recovered, then the final refund (route, webhook lost) counts the rest and CLOSES the hold', async () => {
    const s = await seed({ ops: [{ amount: 1000 }] })
    setGateway(s, [gw(s, 0)])
    await run()
    expect((await ptxOf(s)).releaseStatus).toBe('pending')
    // the FINAL refund of the remaining 2000, claimed by the route (operation + refund_pending + its own hold)
    const fOp = `op_${P}_final_${s.regId}`, fRef = `rfnd_${P}_final_${s.regId}`
    await db.doc(`paymentIntents/${s.orderId}`).update({
      [`refundOperations.${fOp}`]: { operationId: fOp, kind: 'final', amountPaise: 2000, status: 'initiated', refundId: fRef, by: `${P}-admin`, createdAtMs: Date.now(), leaseUntilMs: Date.now() },
      refundOpsInFlight: true,
    })
    await db.doc(`registrations/${s.regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.payId, amountPaise: 2000, by: `${P}-admin`, operationId: fOp } })
    await db.doc(`platformTransactions/ptx_${s.regId}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: [], refundOperationIds: [fOp], heldAt: new Date() } })
    await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: fRef, gatewayPaymentId: s.payId, gatewayOrderId: s.orderId, amountPaise: 2000, origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: s.regId, eventSlug: `${P}-ev`, organizerUid: s.uid, metadata: { refundOperationId: fOp, refundKind: 'final', gatewayStatus: 'processed' } })
    // the route's steps after the gateway said "processed" (R-A transition → reversal → R-D closure); no webhook ever
    expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId: fRef, amountPaise: 2000, gatewayPaymentId: s.payId }, { orderId: s.orderId, operationId: fOp })).toBe('won')
    await reverse(`ptx_${s.regId}`)
    await refunds.resolveQueuedRefundReversal(s.regId)
    expect(await recon.closeRefundHoldOrQueue(s.orderId, s.regId, fRef)).toBe(true)
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.ops[0].refundId!]: 1000, [fRef]: 2000 })
    expect(i.gatewayRefundFullBy).toBe(fRef)
    expect(i.refundOpsInFlight).toBe(false)
    const ptx = await ptxOf(s)
    expect(ptx.status).toBe('refunded')
    expect(ptx.releaseHold).toBeUndefined()
    expect(ptx.releaseHoldHistory[`full_refund_${fRef}`]).toMatchObject({ outcome: 'closed_full_refund' })
    const reg = await regOf(s)
    expect(reg).toMatchObject({ paymentStatus: 'refunded', gatewayRefundedPaise: 3000, refundAmount: 3000 })
  }, T)

  it('FULL refund, webhook missing, STALE settlement hold: closed only on full evidence; a contradiction keeps it', async () => {
    for (const contradiction of [false, true]) {
      const s = await seed({ ops: [{ amount: 3000, kind: 'final' }] })
      const fRef = s.ops[0].refundId!
      await db.doc(`registrations/${s.regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.payId, amountPaise: 3000, by: `${P}-admin`, operationId: s.ops[0].opId } })
      await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: fRef, gatewayPaymentId: s.payId, gatewayOrderId: s.orderId, amountPaise: 3000, origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: s.regId, eventSlug: `${P}-ev`, organizerUid: s.uid, metadata: { refundOperationId: s.ops[0].opId, refundKind: 'final', gatewayStatus: 'processed' } })
      if (contradiction) {
        // another refund of the payment carries a reason the full refund does NOT explain
        await db.doc(`registrationRefunds/rfnd_${P}_x_${s.regId}`).set({ id: `rfnd_${P}_x_${s.regId}`, razorpayRefundId: `rfnd_${P}_x_${s.regId}`, gatewayPaymentId: s.payId, gatewayOrderId: s.orderId, registrationId: s.regId, amountPaise: 1, status: 'unlinked', origin: 'webhook', reviewRequired: 'refund_exceeds_charge', reviewReasons: ['refund_exceeds_charge'], reviewOpen: true })
      }
      expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId: fRef, amountPaise: 3000, gatewayPaymentId: s.payId }, { orderId: s.orderId, operationId: s.ops[0].opId })).toBe('won')
      await reverse(`ptx_${s.regId}`)
      await recon.closeRefundHoldOrQueue(s.orderId, s.regId, fRef)
      const ptx = await ptxOf(s)
      expect(ptx.status).toBe('refunded')
      if (contradiction) expect(ptx.releaseHold, 'a contradiction keeps the hold for review').toBeDefined()
      else expect(ptx.releaseHold).toBeUndefined()
      // and the partial finalizer never touches a FINAL operation (it is finalizeStalledRefunds' / the route's)
      expect((await intentOf(s)).refundOperations[s.ops[0].opId].status).toBe('processed')
    }
  }, T)

  it('closing the refund hold never clears an INDEPENDENT hold: an approval-held row stays held (payout protection kept)', async () => {
    const s = await seed({ ops: [{ amount: 3000, kind: 'final' }] })
    const fRef = s.ops[0].refundId!
    await db.doc(`platformTransactions/ptx_${s.regId}`).update({ approvalHold: { registrationId: s.regId, heldAt: new Date() } })
    await db.doc(`registrations/${s.regId}`).update({ paymentStatus: 'refund_pending', refundClaim: { paymentId: s.payId, amountPaise: 3000, by: `${P}-admin`, operationId: s.ops[0].opId } })
    await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: fRef, gatewayPaymentId: s.payId, gatewayOrderId: s.orderId, amountPaise: 3000, origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: s.regId, eventSlug: `${P}-ev`, organizerUid: s.uid, metadata: { refundOperationId: s.ops[0].opId, refundKind: 'final', gatewayStatus: 'processed' } })
    expect(await refunds.finalizePendingRegistrationRefund(s.regId, { refundId: fRef, amountPaise: 3000, gatewayPaymentId: s.payId }, { orderId: s.orderId, operationId: s.ops[0].opId })).toBe('won')
    await reverse(`ptx_${s.regId}`)
    expect(await recon.closeRefundHoldOrQueue(s.orderId, s.regId, fRef)).toBe(true)
    const ptx = await ptxOf(s)
    expect(ptx.releaseHold).toBeUndefined()                         // the REFUND hold is closed …
    expect(ptx.releaseStatus).toBe('held')                          // … the approval hold keeps the row held
    expect(ptx.approvalHold).toMatchObject({ registrationId: s.regId })
    expect(ptx.releaseHoldHistory[`full_refund_${fRef}`]).toMatchObject({ outcome: 'closed_full_refund', independentHold: true })
  }, T)

  it('LEGACY operations (no gatewayAttemptedAtMs, intent without provider / currency): recovered from createdAtMs; never creates a refund', async () => {
    const s = await seed({ legacy: true })
    setGateway(s, [gw(s, 0)])
    await run()
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.ops[0].refundId!]: 1000 })
    expect(i.refundOperations[s.ops[0].opId].status).toBe('processed')
  }, T)

  it('a partial within the 30-minute grace is not touched', async () => {
    const s = await seed()
    await db.doc(`paymentIntents/${s.orderId}`).update({ [`refundOperations.${s.ops[0].opId}.gatewayAttemptedAtMs`]: Date.now(), [`refundOperations.${s.ops[0].opId}.createdAtMs`]: Date.now() })
    setGateway(s, [gw(s, 0)])
    await run()
    expect((await intentOf(s)).refundOperations[s.ops[0].opId].status).toBe('initiated')
    expect(await checkOf(s, 0)).toBeUndefined()
  }, T)
})
