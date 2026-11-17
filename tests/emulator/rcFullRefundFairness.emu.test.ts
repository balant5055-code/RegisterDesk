// R-C — the FULL-refund finalizer: fair, bounded, durable retries — against the REAL Firestore emulator and the REAL
// webhook handler (Razorpay mocked):
//   • discovery is paged in a stable order (claim time, then id): more than one page of refund_pending claims are all
//     reached, oldest due first;
//   • a checked claim backs off (recoveryBackoffMs) in its check record, so a claim that stays unresolved — or keeps
//     failing to read — never holds a lookup slot from a newer one; newly eligible claims are reached;
//   • retryable outcomes stop after FINALIZER_MAX_CHECKS: manual review — the registration, the intent, the settlement
//     and its hold untouched; a later genuine webhook still resolves the claim, counted ONCE;
//   • contradictory evidence enters manual review at once; a timeout is never evidence;
//   • concurrent / repeated runs never read the gateway twice for one claim nor count a refund twice;
//   • R-B: no gateway check starts without FINALIZER_MIN_LOOKUP_MS of budget; the rest is deferred, still due;
//   • the composite index missing (deploy order): the pre-R-C discovery still finds every claim.
// The full pass scans EVERY refund_pending registration, so this suite requires — and wipes — a PRIVATE namespace only.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import crypto from 'node:crypto'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = `rcf${process.pid}`
const WHSEC = 'rc_whsec_test_only'
const HOUR = 3_600_000
const MIN = 60_000

type Gw = { id: string; entity: 'refund'; amount: number; currency: string; status: string; payment_id: string; notes: Record<string, string> }
const h = vi.hoisted(() => ({
  refunds: new Map<string, Gw[]>(),
  failing: new Set<string>(),          // payment ids whose reads throw
  hanging: new Set<string>(),          // payment ids whose reads never settle
  reads: new Map<string, number>(),    // fetchMultipleRefund calls per payment
  delayMs: 0,                          // every read takes this long (concurrency overlap)
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_rc', RAZORPAY_KEY_SECRET: 'rc_key_secret',
  razorpay: {
    payments: {
      refund: async () => { throw new Error('the finalizer must never create a refund (test)') },
      fetchMultipleRefund: async (paymentId: string) => {
        h.reads.set(paymentId, (h.reads.get(paymentId) ?? 0) + 1)
        if (h.hanging.has(paymentId)) return new Promise(() => {})
        if (h.failing.has(paymentId)) throw new Error('gateway down (test)')
        if (h.delayMs) await new Promise(r => setTimeout(r, h.delayMs))
        const items = h.refunds.get(paymentId) ?? []
        return { entity: 'collection', count: items.length, items }
      },
      fetch: async (paymentId: string) => {
        if (h.hanging.has(paymentId)) return new Promise(() => {})
        if (h.failing.has(paymentId)) throw new Error('gateway down (test)')
        const live = (h.refunds.get(paymentId) ?? []).filter(r => r.status !== 'failed').reduce((s, r) => s + r.amount, 0)
        return { id: paymentId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: paymentId.replace(/^pay_/, 'order_'), amount_refunded: live }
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

type S = { regId: string; orderId: string; payId: string; uid: string; opId: string; refundId: string }

describeEmu('R-C · full-refund finalizer: fairness, retries, manual review (private emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let fin: typeof import('@/lib/refunds/pendingRefundFinalizer')
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let webhookPOST: typeof import('@/app/api/webhooks/razorpay/route').POST
  let NextRequestC: typeof import('next/server').NextRequest
  let n = 0

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('scans every refund_pending registration: private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    fin = await import('@/lib/refunds/pendingRefundFinalizer')
    refunds = await import('@/lib/refunds/registrationRefunds')
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    ;({ POST: webhookPOST } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ NextRequest: NextRequestC } = await import('next/server'))
  }, T)

  /** wipe ONLY this private namespace's documents the full pass reads or writes */
  beforeEach(async () => {
    for (const col of ['registrations', 'paymentIntents', 'refundFinalizerChecks', 'registrationRefunds', 'platformTransactions', 'organizerRevenueWallets', 'adminAuditLogs']) {
      const snap = await db.collection(col).get()
      for (let i = 0; i < snap.docs.length; i += 400) {
        const b = db.batch(); snap.docs.slice(i, i + 400).forEach(d => b.delete(d.ref)); await b.commit()
      }
    }
    h.refunds.clear(); h.failing.clear(); h.hanging.clear(); h.reads.clear(); h.delayMs = 0
  }, T)

  /**
   * A FINAL refund claimed by the route (refund_pending + refundClaim with its operation, the operation accepted by the
   * gateway: its refund id linked) whose webhook never arrived. `full` also credits the settlement and holds it, as
   * claimRefundOperation holds it. `claim` overrides the claim shape (legacy claims).
   */
  async function seed(ageMs: number, opts: { full?: boolean; claim?: Record<string, unknown> } = {}): Promise<S> {
    const k = ++n
    const uid = `${P}-org-${k}`, regId = `${P}-reg-${String(k).padStart(4, '0')}`, payId = `pay_${P}_${k}`, orderId = `order_${P}_${k}`
    const opId = `op_${P}_${k}`, refundId = `rfnd_${P}_${k}`
    const at = Timestamp.fromMillis(Date.now() - ageMs)
    await db.doc(`registrations/${regId}`).set({
      organizerUid: uid, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: opts.full ? 'paid' : 'refund_pending', amount: 3000, paymentId: payId, paymentOrderId: orderId,
      attendee: { name: 'A', email: `a${k}@rd.test` },
      ...(opts.full ? {} : { refundClaim: opts.claim ?? { paymentId: payId, amountPaise: 3000, by: `${P}-admin`, at, operationId: opId } }),
    })
    if (opts.full) {
      await credit({
        id: `ptx_${regId}`, type: 'event_registration', category: 'ticketed', organizerUid: uid, entityId: `${P}-ev`, entityType: 'event',
        sourceId: regId, sourceType: 'registration', payerName: 'A', payerEmail: `a${k}@rd.test`, grossAmountPaise: 3000,
        platformFeeBasePaise: 30, platformFeeGstPaise: 5, platformFeeTotalPaise: 35, gatewayFeeEstimatePaise: 75, netSettlementPaise: 2890,
        feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: payId, gatewayOrderId: orderId,
      } as never, { organizerUid: uid, grossAmountPaise: 3000, feesTotalPaise: 110, netSettlementPaise: 2890 } as never)
      await db.doc(`registrations/${regId}`).update({ paymentStatus: 'refund_pending', refundClaim: opts.claim ?? { paymentId: payId, amountPaise: 3000, by: `${P}-admin`, at, operationId: opId } })
      await db.doc(`platformTransactions/ptx_${regId}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: [], refundOperationIds: [opId], heldAt: new Date() } })
    }
    const t = Date.now() - ageMs
    await db.doc(`paymentIntents/${orderId}`).set({
      amount: 3000, currency: 'INR', provider: 'razorpay', registrationId: regId, paymentId: payId, organizerUid: uid, eventSlug: `${P}-ev`, status: 'paid',
      refundOperations: { [opId]: { operationId: opId, kind: 'final', amountPaise: 3000, status: 'initiated', refundId, by: `${P}-admin`, createdAtMs: t, leaseUntilMs: t, gatewayAttemptedAtMs: t } },
      refundOpsInFlight: true,
    })
    if (opts.full) {
      await refunds.ensureRegistrationRefundRecord({ razorpayRefundId: refundId, gatewayPaymentId: payId, gatewayOrderId: orderId, amountPaise: 3000, origin: 'organizer', initiatedBy: `${P}-admin`, reason: 'organizer_initiated', registrationId: regId, eventSlug: `${P}-ev`, organizerUid: uid, metadata: { refundOperationId: opId, refundKind: 'final', gatewayStatus: 'pending' } })
    }
    return { regId, orderId, payId, uid, opId, refundId }
  }
  const gw = (s: S, status = 'processed'): Gw => ({ id: s.refundId, entity: 'refund', amount: 3000, currency: 'INR', status, payment_id: s.payId, notes: { registrationId: s.regId, refundOperationId: s.opId } })
  const setGw = (s: S, status = 'processed') => h.refunds.set(s.payId, [gw(s, status)])
  const run = (o: Parameters<typeof fin.finalizeStalledRefunds>[0] = {}) => fin.finalizeStalledRefunds({ maxLookups: 50, budgetMs: 60_000, ...o })
  const regOf = async (s: S) => (await db.doc(`registrations/${s.regId}`).get()).data()!
  const intentOf = async (s: S) => (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
  const ptxOf = async (s: S) => (await db.doc(`platformTransactions/ptx_${s.regId}`).get()).data()!
  const checkOf = async (s: S) => (await db.doc(`refundFinalizerChecks/${fin.fullCheckId(s.regId, { operationId: s.opId })}`).get()).data()
  const readsOf = (s: S) => h.reads.get(s.payId) ?? 0
  const audits = async (s: S) => (await db.collection('adminAuditLogs').where('entityId', '==', s.regId).where('action', '==', 'registration.refund_finalized_from_gateway').get()).size

  async function deliver(s: S, eventId: string) {
    const r = gw(s, 'processed')
    const payment = { id: s.payId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: s.orderId }
    const body = JSON.stringify({ entity: 'event', event: 'refund.processed', contains: ['refund', 'payment'], payload: { refund: { entity: r }, payment: { entity: payment } }, created_at: Math.floor(Date.now() / 1000) })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhookPOST(new NextRequestC('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId }, body }))
  }
  async function expectCountedOnce(s: S) {
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toEqual({ [s.refundId]: 3000 })
    expect(i.gatewayRefundFullBy).toBe(s.refundId)
    expect(await regOf(s)).toMatchObject({ paymentStatus: 'refunded', gatewayRefundedPaise: 3000 })
  }

  it('MORE than 100 pending, OLDEST first: every claim is reached across pages, none twice while backed off', async () => {
    const all: S[] = []
    for (let i = 0; i < 130; i++) all.push(await seed((300 - i) * MIN))      // all[0] is the oldest; all past the grace
    for (const s of all) setGw(s, 'pending')                                  // the gateway keeps them pending
    const now = Date.now()
    const order: string[] = []
    for (let r = 0; r < 13; r++) {
      const before = new Map(all.map(s => [s.payId, readsOf(s)]))
      const res = await run({ maxLookups: 10, nowMs: now })
      expect(res.checked).toBe(10)
      expect(res.deferredBackoff).toBe(r * 10)                                // the backed-off ones never take a slot
      order.push(...all.filter(s => readsOf(s) > before.get(s.payId)!).map(s => s.regId))
    }
    expect(order).toEqual(all.map(s => s.regId))                              // oldest first, every one (incl. 101–130)
    for (const s of all) expect(readsOf(s)).toBe(1)
    const idle = await run({ maxLookups: 10, nowMs: now })
    expect(idle).toMatchObject({ checked: 0, deferredBackoff: 130, scanComplete: true })
    for (const s of all) expect((await regOf(s)).paymentStatus).toBe('refund_pending')   // pending is never inferred
  }, T)

  it('BACK-OFF: a checked claim is not re-read before nextCheckAtMs (2 min, then 4 …), and is again after it', async () => {
    const s = await seed(2 * HOUR)
    setGw(s, 'pending')
    const now = Date.now()
    await run({ nowMs: now })
    expect(await checkOf(s)).toMatchObject({ kind: 'full', state: 'scheduled', checks: 1, lastOutcome: 'gateway_pending', nextCheckAtMs: now + 2 * MIN })
    expect((await run({ nowMs: now + MIN })).deferredBackoff).toBe(1)
    expect(readsOf(s)).toBe(1)
    await run({ nowMs: now + 2 * MIN })
    expect(readsOf(s)).toBe(2)
    expect(await checkOf(s)).toMatchObject({ checks: 2, nextCheckAtMs: now + 2 * MIN + 4 * MIN })
  }, T)

  it('REPEATED FAILURES never starve newer claims; a NEWLY eligible claim is reached', async () => {
    const bad = [await seed(5 * HOUR), await seed(4 * HOUR), await seed(3 * HOUR)]
    for (const s of bad) h.failing.add(s.payId)                               // reads of these always fail
    const good = [await seed(2 * HOUR, { full: true }), await seed(90 * MIN, { full: true })]
    for (const s of good) setGw(s)
    const fresh = await seed(10 * MIN, { full: true })                          // inside the 30-min grace for now
    setGw(fresh)
    const now = Date.now()
    const r1 = await run({ maxLookups: 3, nowMs: now })
    expect(r1).toMatchObject({ checked: 3, unavailable: 3, processed: 0 })     // the 3 oldest fail: the whole batch
    const r2 = await run({ maxLookups: 3, nowMs: now })
    expect(r2).toMatchObject({ deferredBackoff: 3, processed: 2 })             // … but they back off: the newer ones go
    for (const s of good) await expectCountedOnce(s)
    expect((await regOf(fresh)).paymentStatus).toBe('refund_pending')         // not eligible yet (grace)
    // fresh leaves the grace period at the same time the failing ones are due again: oldest due first, so they take
    // this run's slots once more — and back off further (4 min); the very next run reaches fresh
    const r3 = await run({ maxLookups: 3, nowMs: now + 25 * MIN })
    expect(r3).toMatchObject({ checked: 3, unavailable: 3, deferredForNextRun: 1 })
    const r4 = await run({ maxLookups: 3, nowMs: now + 25 * MIN })
    expect(r4).toMatchObject({ deferredBackoff: 3, processed: 1 })
    await expectCountedOnce(fresh)
    for (const s of bad) {
      expect(readsOf(s)).toBe(2)
      expect((await regOf(s)).paymentStatus).toBe('refund_pending')
      expect(await checkOf(s)).toMatchObject({ state: 'scheduled', lastOutcome: 'gateway_unavailable', checks: 2 })
    }
  }, T)

  it('RETRY EXHAUSTION → manual review; money stays protected; a LATE webhook resolves it once; the finalizer never re-reads', async () => {
    const s = await seed(2 * HOUR, { full: true })
    setGw(s, 'pending')
    const ptxBefore = await ptxOf(s)
    let now = Date.now()
    let last: Awaited<ReturnType<typeof run>> | undefined
    for (let i = 0; i < fin.FINALIZER_MAX_CHECKS; i++) {
      last = await run({ nowMs: now })
      const c = await checkOf(s)
      now = typeof c?.nextCheckAtMs === 'number' ? c.nextCheckAtMs : now + HOUR
    }
    expect(last).toMatchObject({ reviewFlagged: 1, exhausted: 1 })
    expect(readsOf(s)).toBe(fin.FINALIZER_MAX_CHECKS)
    expect(await checkOf(s)).toMatchObject({ state: 'manual_review', reviewRequired: true, reviewReason: 'retries_exhausted:gateway_pending', checks: fin.FINALIZER_MAX_CHECKS, nextCheckAtMs: null })
    // nothing financial moved: claim pending, nothing counted, the operation in flight, the settlement held as before
    expect((await regOf(s)).paymentStatus).toBe('refund_pending')
    const i = await intentOf(s)
    expect(i.gatewayRefundsPaise).toBeUndefined()
    expect(i.refundOperations[s.opId].status).toBe('initiated')
    expect(i.refundOpsInFlight).toBe(true)
    const ptx = await ptxOf(s)
    expect(ptx.releaseStatus).toBe('held')
    expect(ptx.releaseHold).toEqual(ptxBefore.releaseHold)
    // in review: never read again automatically
    expect(await run({ nowMs: now + 10 * HOUR })).toMatchObject({ checked: 0, inReview: 1 })
    expect(readsOf(s)).toBe(fin.FINALIZER_MAX_CHECKS)
    // the genuine webhook arrives late: resolved through the unchanged handler, counted ONCE (a redelivery changes nothing)
    expect((await deliver(s, `evt_${P}_late_1`)).status).toBeLessThan(300)
    await expectCountedOnce(s)
    expect((await ptxOf(s)).status).toBe('refunded')
    expect((await deliver(s, `evt_${P}_late_2`)).status).toBeLessThan(300)
    await expectCountedOnce(s)
    expect(await run({ nowMs: now + 11 * HOUR })).toMatchObject({ checked: 0, inReview: 0 })   // no longer a candidate
  }, T)

  it('CONTRADICTORY evidence → manual review at once (never retried); a FAILED refund → review, the hold kept', async () => {
    const amb = await seed(3 * HOUR, { full: true })
    h.refunds.set(amb.payId, [{ ...gw(amb), amount: 2999 }])                  // the claimed refund, with another amount
    const failed = await seed(2 * HOUR, { full: true })
    setGw(failed, 'failed')
    const now = Date.now()
    const r = await run({ nowMs: now })
    expect(r).toMatchObject({ ambiguous: 1, failed: 1, reviewFlagged: 2, exhausted: 0 })
    expect(await checkOf(amb)).toMatchObject({ state: 'manual_review', reviewReason: 'ambiguous:amount_mismatch', checks: 1 })
    expect(await checkOf(failed)).toMatchObject({ state: 'manual_review', reviewReason: 'gateway_refund_failed:failure_replayed' })
    expect((await db.doc(`registrationRefunds/${failed.refundId}`).get()).get('status')).toBe('failed')
    for (const s of [amb, failed]) {
      expect((await regOf(s)).paymentStatus).toBe('refund_pending')
      expect((await ptxOf(s)).releaseStatus).toBe('held')
      expect((await intentOf(s)).gatewayRefundsPaise ?? {}).toEqual({})
    }
    await run({ nowMs: now + 5 * HOUR })
    expect(readsOf(amb)).toBe(1)
    expect(readsOf(failed)).toBe(1)
  }, T)

  it('a TIMEOUT is retryable, never evidence: nothing written; the next due run applies the real answer', async () => {
    const s = await seed(2 * HOUR, { full: true })
    setGw(s)
    h.hanging.add(s.payId)
    const now = Date.now()
    const t0 = Date.now()
    const r = await run({ nowMs: now, budgetMs: 2_500 })
    expect(Date.now() - t0).toBeLessThan(8_000)
    expect(r).toMatchObject({ checked: 1, unavailable: 1, processed: 0 })
    expect(await checkOf(s)).toMatchObject({ state: 'scheduled', lastOutcome: 'gateway_unavailable', checks: 1 })
    expect((await regOf(s)).paymentStatus).toBe('refund_pending')
    expect((await intentOf(s)).gatewayRefundsPaise).toBeUndefined()
    h.hanging.clear()
    await run({ nowMs: now + 2 * MIN })
    await expectCountedOnce(s)
    expect(await checkOf(s)).toMatchObject({ state: 'closed', lastOutcome: 'applied_processed', nextCheckAtMs: null })
    expect(await audits(s)).toBe(1)
  }, T)

  it('DUPLICATE and CONCURRENT runs: one gateway read per claim, every refund counted once, one audit each', async () => {
    const ss = [await seed(3 * HOUR, { full: true }), await seed(2 * HOUR, { full: true }), await seed(HOUR, { full: true })]
    for (const s of ss) setGw(s)
    const now = Date.now()
    h.delayMs = 400                                                           // the runs overlap on the same claims
    const [a, b] = await Promise.all([run({ nowMs: now }), run({ nowMs: now })])
    expect(a.skippedBusy + b.skippedBusy).toBeGreaterThan(0)                  // the lease turned the second run away
    expect(a.processed + b.processed).toBe(3)
    for (const s of ss) {
      expect(readsOf(s)).toBe(1)
      await expectCountedOnce(s)
      expect(await audits(s)).toBe(1)
    }
    await run({ nowMs: now }); await run({ nowMs: now + HOUR })               // repeated: nothing left to do
    for (const s of ss) { expect(readsOf(s)).toBe(1); await expectCountedOnce(s); expect(await audits(s)).toBe(1) }
  }, T)

  it('R-B budget: no gateway check starts below FINALIZER_MIN_LOOKUP_MS; the lookup cap defers the rest (still due)', async () => {
    const ss = [await seed(3 * HOUR), await seed(2 * HOUR), await seed(HOUR)]
    for (const s of ss) setGw(s, 'pending')
    const now = Date.now()
    const starved = await run({ nowMs: now, budgetMs: fin.FINALIZER_MIN_LOOKUP_MS - 1 })
    expect(starved).toMatchObject({ checked: 0, deferredForNextRun: 3, stoppedByBudget: true })
    for (const s of ss) { expect(readsOf(s)).toBe(0); expect(await checkOf(s)).toBeUndefined() }
    const capped = await run({ nowMs: now, maxLookups: 1 })
    expect(capped).toMatchObject({ checked: 1, deferredForNextRun: 2 })
    expect(ss.map(readsOf)).toEqual([1, 0, 0])                                // the oldest first
    const next = await run({ nowMs: now, maxLookups: 5 })
    expect(next).toMatchObject({ checked: 2, deferredBackoff: 1 })
    expect(ss.map(readsOf)).toEqual([1, 1, 1])
  }, T)

  it('discovery STOPS at the first claim still inside the grace period (everything after it is newer)', async () => {
    const old = [await seed(3 * HOUR), await seed(2 * HOUR)]
    for (let i = 0; i < 4; i++) await seed(5 * MIN)
    for (const s of old) setGw(s, 'pending')
    const r = await run({ limit: 2 })
    expect(r).toMatchObject({ checked: 2, scanComplete: true })
    expect(r.scanned).toBe(4)                                                 // page 2 hit the grace: pages 3+ never read
  }, T)

  it('LEGACY claims (no operation id: refund id only, or claim time only) are discovered, scheduled and finalized', async () => {
    const at = Timestamp.fromMillis(Date.now() - 3 * HOUR)
    const byRefund = await seed(3 * HOUR, { full: true })
    await db.doc(`registrations/${byRefund.regId}`).update({ refundClaim: { paymentId: byRefund.payId, amountPaise: 3000, by: `${P}-admin`, at, refundId: byRefund.refundId, origin: 'failed_refund_retry' } })
    const bare = await seed(2 * HOUR)
    await db.doc(`registrations/${bare.regId}`).update({ refundClaim: { paymentId: bare.payId, amountPaise: 3000, by: `${P}-admin`, at } })
    setGw(byRefund); setGw(bare, 'pending')
    const r = await run()
    expect(r).toMatchObject({ checked: 2, processed: 1, stillPending: 1 })
    expect((await regOf(byRefund)).paymentStatus).toBe('refunded')
    const id = fin.fullCheckId(bare.regId, { at })!
    expect(id).toMatch(/^full:.+:at_\d+$/)
    expect((await db.doc(`refundFinalizerChecks/${id}`).get()).data()).toMatchObject({ state: 'scheduled', lastOutcome: 'gateway_pending' })
  }, T)

  it('INDEX not built yet (deploy order): the pre-R-C discovery is used and still finds and finalizes every claim', async () => {
    const ss = [await seed(3 * HOUR, { full: true }), await seed(2 * HOUR, { full: true })]
    for (const s of ss) setGw(s)
    const sample = db.collection('registrations').where('paymentStatus', '==', 'refund_pending')
    const proto = Object.getPrototypeOf(sample) as { orderBy: (...a: unknown[]) => unknown }
    const spy = vi.spyOn(proto, 'orderBy').mockImplementationOnce(() => { throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 }) })
    try {
      const r = await run()
      expect(r).toMatchObject({ indexFallback: true, processed: 2, scanComplete: true })
    } finally { spy.mockRestore() }
    for (const s of ss) await expectCountedOnce(s)
  }, T)
})
