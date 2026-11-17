// R-E — refund-mirror reconciliation against the REAL Firestore emulator and the REAL refund counter
// (accumulatePaymentRefund). The intent's gatewayRefundsPaise is the authority; registrations.gatewayRefundedPaise is
// repaired only upward, only with complete evidence, in a transaction; everything else is reported for review.
// The sweep reads the whole refund-record and mirror sets, so this suite requires — and wipes — a PRIVATE namespace.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `rem${process.pid}`

vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_re', RAZORPAY_KEY_SECRET: 'x', razorpay: { payments: { refund: async () => { throw new Error('never (test)') } } } }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined }))

type R = { id: string; amount: number; status?: string; origin?: string; inTally?: boolean; recorded?: boolean }
type S = { regId: string; orderId: string; payId: string }

describeEmu('R-E · refund mirror reconciliation (private emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let mod: typeof import('@/lib/refunds/refundMirrorReconciliation')
  let refunds: typeof import('@/lib/refunds/registrationRefunds')
  let n = 0

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-registerdesk-private')) throw new Error('sweeps whole collections: private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    mod = await import('@/lib/refunds/refundMirrorReconciliation')
    refunds = await import('@/lib/refunds/registrationRefunds')
  }, T)

  beforeEach(async () => {
    for (const col of ['registrations', 'paymentIntents', 'registrationRefunds', 'refundMirrorChecks', 'refundMirrorState', 'platformTransactions', 'attendeeOutbox']) {
      const snap = await db.collection(col).get()
      for (let i = 0; i < snap.docs.length; i += 400) { const b = db.batch(); snap.docs.slice(i, i + 400).forEach(d => b.delete(d.ref)); await b.commit() }
    }
  }, T)

  /** a paid registration (₹30) whose intent tally holds `refunds` (inTally ≠ false), each with its refund record */
  async function seed(o: { refunds?: R[]; mirror?: number | null; regStatus?: string; intent?: boolean; regExtra?: Record<string, unknown>; intentExtra?: Record<string, unknown>; orderOnReg?: boolean } = {}): Promise<S> {
    const k = ++n
    const regId = `${P}-reg-${String(k).padStart(3, '0')}`, orderId = `order_${P}_${String(k).padStart(3, '0')}`, payId = `pay_${P}_${k}`
    const rs = o.refunds ?? [{ id: `rfnd_${P}_${k}_a`, amount: 1000 }]
    await db.doc(`registrations/${regId}`).set({
      organizerUid: `${P}-org`, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: o.regStatus ?? 'paid', amount: 3000, paymentId: payId,
      ...(o.orderOnReg === false ? {} : { paymentOrderId: orderId }),
      ...(o.mirror === undefined || o.mirror === null ? {} : { gatewayRefundedPaise: o.mirror }), ...(o.regExtra ?? {}),
    })
    if (o.intent !== false) {
      await db.doc(`paymentIntents/${orderId}`).set({
        amount: 3000, currency: 'INR', provider: 'razorpay', registrationId: regId, paymentId: payId, status: 'paid',
        ...(rs.some(r => r.inTally !== false) ? { gatewayRefundsPaise: Object.fromEntries(rs.filter(r => r.inTally !== false).map(r => [r.id, r.amount])) } : {}),
        ...(o.intentExtra ?? {}),
      })
    }
    for (const r of rs) {
      if (r.recorded === false) continue
      await db.doc(`registrationRefunds/${r.id}`).set({ id: r.id, razorpayRefundId: r.id, gatewayPaymentId: payId, gatewayOrderId: orderId, registrationId: regId, amountPaise: r.amount, status: r.status ?? 'processed', origin: r.origin ?? 'webhook' })
    }
    return { regId, orderId, payId }
  }
  const reg = async (s: S) => (await db.doc(`registrations/${s.regId}`).get()).data()!
  const intent = async (s: S) => (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
  const check = async (s: S) => (await db.doc(`refundMirrorChecks/${s.orderId}`).get()).data()
  const run = (o: Parameters<typeof mod.reconcileRefundMirrors>[0] = {}) => mod.reconcileRefundMirrors({ budgetMs: 60_000, ...o })

  it('1–4 · missing → repaired; under → repaired; over → review (unchanged); consistent → untouched', async () => {
    const missing = await seed()
    const under = await seed({ refunds: [{ id: `rfnd_${P}_u1`, amount: 1000 }, { id: `rfnd_${P}_u2`, amount: 500 }], mirror: 1000 })
    const over = await seed({ mirror: 2500 })
    const ok = await seed({ mirror: 1000 })
    const okBefore = await reg(ok)
    const r = await run()
    expect(r).toMatchObject({ repaired: 2, review: 1, consistent: 1, errors: 0 })
    expect((await reg(missing)).gatewayRefundedPaise).toBe(1000)
    expect((await reg(under)).gatewayRefundedPaise).toBe(1500)
    expect(await check(under)).toMatchObject({ outcome: 'repaired', authoritativePaise: 1500, mirrorBeforePaise: 1000 })
    expect((await reg(over)).gatewayRefundedPaise).toBe(2500)                               // never lowered
    expect(await check(over)).toMatchObject({ outcome: 'review', reason: 'mirror_exceeds_tally', reviewRequired: true, authoritativePaise: 1000, mirrorPaise: 2500 })
    expect(await reg(ok)).toEqual(okBefore)                                                 // not even updatedAt
    expect(await check(ok)).toBeUndefined()
  }, T)

  it('5 · DUPLICATE refund id: a redelivered refund is counted once by the real counter; the mirror agrees; reconciliation finds it consistent', async () => {
    const s = await seed({ refunds: [{ id: `rfnd_${P}_dup`, amount: 3000, inTally: false }] })
    expect((await refunds.accumulatePaymentRefund(s.orderId, `rfnd_${P}_dup`, 3000)).kind).toBe('full')
    expect((await refunds.accumulatePaymentRefund(s.orderId, `rfnd_${P}_dup`, 3000)).kind).toBe('duplicate')
    expect((await intent(s)).gatewayRefundsPaise).toEqual({ [`rfnd_${P}_dup`]: 3000 })
    expect((await reg(s)).gatewayRefundedPaise).toBe(3000)
    expect(await run()).toMatchObject({ consistent: 1, repaired: 0, review: 0 })
  }, T)

  it('6 · partial then FULL: the mirror is recomputed to the whole tally; status, refundAmount untouched', async () => {
    const s = await seed({ refunds: [{ id: `rfnd_${P}_p`, amount: 1000 }, { id: `rfnd_${P}_f`, amount: 2000 }], mirror: 1000, regStatus: 'refunded', regExtra: { refundAmount: 3000, refundId: `rfnd_${P}_f` } })
    await run()
    expect(await reg(s)).toMatchObject({ gatewayRefundedPaise: 3000, paymentStatus: 'refunded', refundAmount: 3000, refundId: `rfnd_${P}_f` })
  }, T)

  it('7 · MANUAL refund: never counted as a gateway refund; manual fields untouched; nothing written', async () => {
    const s = await seed({
      refunds: [{ id: `mr_${P}_1`, amount: 3000, origin: 'manual', inTally: false }], regStatus: 'refunded',
      regExtra: { manualRefunds: { refundedPaise: 3000 } }, intentExtra: { manualRefundsPaise: { [`mr_${P}_1`]: 3000 } },
    })
    const before = await reg(s)
    const r = await run()
    expect(r).toMatchObject({ repaired: 0, review: 0, targets: 0 })                         // its record is not a gateway refund
    expect(await reg(s)).toEqual(before)
    expect((await mod.reconcileRefundMirror(s.orderId)).outcome).toBe('consistent')       // and directly: consistent at 0
    expect((await reg(s)).gatewayRefundedPaise).toBeUndefined()
  }, T)

  it('8–9 · FAILED and PENDING refunds are excluded; a counted refund whose record failed → review', async () => {
    const s = await seed({ refunds: [
      { id: `rfnd_${P}_ok`, amount: 1000 },
      { id: `rfnd_${P}_fail`, amount: 500, status: 'failed', inTally: false },
      { id: `rfnd_${P}_pend`, amount: 700, status: 'linked', inTally: false },
    ] })
    await run()
    expect((await reg(s)).gatewayRefundedPaise).toBe(1000)
    const bad = await seed({ refunds: [{ id: `rfnd_${P}_cf`, amount: 1000, status: 'failed' }] })
    await run()
    expect((await reg(bad)).gatewayRefundedPaise).toBeUndefined()
    expect(await check(bad)).toMatchObject({ outcome: 'review', reason: 'counted_refund_failed' })
  }, T)

  it('10–11 · MISSING intent, LEGACY registration without an order, LEGACY full refund never counted: report only, nothing overwritten', async () => {
    const noIntent = await seed({ intent: false })
    const legacy = await seed({ intent: false, orderOnReg: false, mirror: 800, refunds: [] })
    const fullLegacy = await seed({ refunds: [{ id: `rfnd_${P}_old`, amount: 3000, inTally: false, status: 'linked' }], regStatus: 'refunded' })
    const r = await run()
    expect(r.repaired).toBe(0)
    expect(await check(noIntent)).toMatchObject({ outcome: 'skipped', reason: 'no_payment_intent' })
    expect((await reg(noIntent)).gatewayRefundedPaise).toBeUndefined()
    expect((await db.doc(`refundMirrorChecks/reg_${legacy.regId}`).get()).data()).toMatchObject({ outcome: 'skipped', reason: 'no_payment_intent' })
    expect((await reg(legacy)).gatewayRefundedPaise).toBe(800)
    expect(await check(fullLegacy)).toMatchObject({ outcome: 'review', reason: 'refunded_without_tally' })
    expect((await reg(fullLegacy)).gatewayRefundedPaise).toBeUndefined()
    // a counted refund with no record (legacy count) is never trusted for a repair
    const unrecorded = await seed({ refunds: [{ id: `rfnd_${P}_nr`, amount: 1000, recorded: false }] })
    expect(await mod.reconcileRefundMirror(unrecorded.orderId)).toEqual({ outcome: 'review', reason: 'counted_refund_unrecorded' })
    expect((await reg(unrecorded)).gatewayRefundedPaise).toBeUndefined()
  }, T)

  it('12 · MULTIPLE refund operations: repaired from the tally; the operations are left exactly as they were', async () => {
    const ops = {
      op_a: { operationId: 'op_a', kind: 'partial', amountPaise: 1000, status: 'processed', refundId: `rfnd_${P}_m1` },
      op_b: { operationId: 'op_b', kind: 'partial', amountPaise: 500, status: 'processed', refundId: `rfnd_${P}_m2` },
      op_c: { operationId: 'op_c', kind: 'partial', amountPaise: 300, status: 'initiated', refundId: `rfnd_${P}_m3` },
    }
    const s = await seed({ refunds: [{ id: `rfnd_${P}_m1`, amount: 1000 }, { id: `rfnd_${P}_m2`, amount: 500 }, { id: `rfnd_${P}_m3`, amount: 300, inTally: false, status: 'linked' }], intentExtra: { refundOperations: ops, refundOpsInFlight: true } })
    const before = await intent(s)
    await run()
    expect((await reg(s)).gatewayRefundedPaise).toBe(1500)                                 // the in-flight one is not counted
    expect(await intent(s)).toEqual(before)                                                 // tally + operations untouched
  }, T)

  it('13 · CONCURRENT webhook count and reconciliation: the mirror always ends equal to the tally', async () => {
    for (let i = 0; i < 4; i++) {
      const s = await seed({ refunds: [{ id: `rfnd_${P}_c${i}a`, amount: 1000 }, { id: `rfnd_${P}_c${i}b`, amount: 500, inTally: false, status: 'linked' }] })
      await Promise.all([
        refunds.accumulatePaymentRefund(s.orderId, `rfnd_${P}_c${i}b`, 500),
        mod.reconcileRefundMirror(s.orderId),
      ])
      expect((await intent(s)).gatewayRefundsPaise).toEqual({ [`rfnd_${P}_c${i}a`]: 1000, [`rfnd_${P}_c${i}b`]: 500 })
      expect((await reg(s)).gatewayRefundedPaise).toBe(1500)
    }
  }, T)

  it('14 · REPEATED runs are idempotent: one repair, then consistent; a review is not rewritten', async () => {
    const s = await seed()
    const over = await seed({ mirror: 2000 })
    await run()
    const c1 = await check(over)
    for (let i = 0; i < 3; i++) expect(await run()).toMatchObject({ repaired: 0, errors: 0 })
    expect((await reg(s)).gatewayRefundedPaise).toBe(1000)
    expect(await check(s)).toMatchObject({ repairs: 1 })
    expect(await check(over)).toEqual(c1)
  }, T)

  it('15 · BUDGET / cap: no work below the minimum; capped runs defer the rest IN PLACE; later runs finish it', async () => {
    const ss: S[] = []
    for (let i = 0; i < 7; i++) ss.push(await seed())
    const starved = await run({ budgetMs: mod.MIRROR_MIN_TARGET_MS - 1 })
    expect(starved).toMatchObject({ targets: 0, stoppedByBudget: true, deferred: 7 })
    const r1 = await run({ maxTargets: 3, pageSize: 5 })
    expect(r1).toMatchObject({ repaired: 3, deferred: 2 })
    expect((await Promise.all(ss.map(reg))).filter(r => r.gatewayRefundedPaise === 1000)).toHaveLength(3)
    const r2 = await run({ maxTargets: 3, pageSize: 5 })                                     // resumes at the 4th
    expect(r2.repaired).toBe(3)
    await run({ maxTargets: 3, pageSize: 5 })
    for (const s of ss) expect((await reg(s)).gatewayRefundedPaise).toBe(1000)
  }, T)

  it('16 · settlement and holds are preserved by a repair', async () => {
    const s = await seed()
    await db.doc(`platformTransactions/ptx_${s.regId}`).set({ status: 'completed', releaseStatus: 'held', releaseHold: { reason: 'refund_review', refundIds: [`rfnd_${P}_x`] }, approvalHold: { registrationId: s.regId }, netSettlementPaise: 2890 })
    const before = (await db.doc(`platformTransactions/ptx_${s.regId}`).get()).data()
    await run()
    expect((await reg(s)).gatewayRefundedPaise).toBe(1000)
    expect((await db.doc(`platformTransactions/ptx_${s.regId}`).get()).data()).toEqual(before)
  }, T)
})
