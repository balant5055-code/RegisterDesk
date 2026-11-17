// Batch 7.3 — partial-refund finalizer reliability (M-2), the never-lower mirror (L-1) and the mirror sweep's id
// validation (L-3), on the REAL Firestore emulator and the REAL webhook handler. Razorpay is stubbed (it records every
// read; it can hang, fail, or answer per payment); nothing creates a refund; no email is delivered. Private namespace P;
// every document written is deleted in afterAll, and the finalizer's discovery cursor is reset around each test.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import crypto from 'node:crypto'
import { appendFileSync } from 'node:fs'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 600_000
const P = `pf73${process.pid}`
const WHSEC = 'pf73_whsec_test_only'
const HOUR = 3_600_000

type Gw = { id: string; entity: 'refund'; amount: number; currency?: string; status: string; payment_id: string; notes: Record<string, string> }
const h = vi.hoisted(() => ({
  refunds: new Map<string, Gw[]>(),
  readsByPayment: new Map<string, number>(),
  hang: false,
  failRead: false,
  casFails: false,
}))

vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_pf73', RAZORPAY_KEY_SECRET: 'pf73_key_secret',
  razorpay: {
    payments: {
      refund: async () => { throw new Error('the finalizer must never create a refund (test)') },
      fetchMultipleRefund: async (paymentId: string) => {
        h.readsByPayment.set(paymentId, (h.readsByPayment.get(paymentId) ?? 0) + 1)
        if (h.hang) return new Promise(() => undefined)                                // a gateway that never answers
        if (h.failRead) throw new Error('gateway error (test)')
        const items = h.refunds.get(paymentId) ?? []
        return { entity: 'collection', count: items.length, items }
      },
      fetch: async (paymentId: string) => {
        if (h.hang) return new Promise(() => undefined)
        if (h.failRead) throw new Error('gateway error (test)')
        const live = (h.refunds.get(paymentId) ?? []).filter(r => r.status !== 'failed').reduce((s, r) => s + r.amount, 0)
        return { id: paymentId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: paymentId.replace(/^pay_/, 'order_'), amount_refunded: live }
      },
    },
  },
}))
// The REAL cursor — with a switch that makes the progress save fail (a run that dies before it records its progress).
vi.mock('@/lib/reconciliation/cursor', async orig => {
  const real = await orig<typeof import('@/lib/reconciliation/cursor')>()
  return { ...real, compareAndSetCursor: async (...a: Parameters<typeof real.compareAndSetCursor>) => (h.casFails ? false : real.compareAndSetCursor(...a)) }
})
vi.mock('@/lib/env', async orig => ({ ...(await orig<typeof import('@/lib/env')>()), RAZORPAY_WEBHOOK_SECRET: WHSEC }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/notifications/inbox/notify', async orig => ({ ...(await orig<typeof import('@/lib/notifications/inbox/notify')>()), notifySettlement: async () => undefined }))
vi.mock('@/lib/registrations/sendRefundEmail', () => ({ sendRefundEmail: async () => undefined }))
vi.mock('@/lib/notifications/attendeeOutbox', async orig => ({ ...(await orig<typeof import('@/lib/notifications/attendeeOutbox')>()), scheduleAttendeeDelivery: () => undefined }))

const measure = (label: string, data: Record<string, unknown>) => {
  const line = `[7.3-measure] ${label} ${JSON.stringify(data)}`
  console.log(line)
  if (process.env.RD_TEST_MEASURE_FILE) appendFileSync(process.env.RD_TEST_MEASURE_FILE, `${line}\n`)
}

type S = { k: number; regId: string; orderId: string; payId: string; opId: string; refundId: string; uid: string }

describeEmu('Batch 7.3 · partial-refund finalizer reliability (real emulator, real webhook handler)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let fin: typeof import('@/lib/refunds/pendingRefundFinalizer')
  let credit: typeof import('@/lib/firebase/firestore/platformTransactions').recordPlatformTransactionAndCredit
  let webhookPOST: typeof import('@/app/api/webhooks/razorpay/route').POST
  let NextRequestC: typeof import('next/server').NextRequest
  let n = 0
  const CURSOR = () => db.doc(`reconciliationCursors/${fin.PARTIAL_DISCOVERY_CURSOR_KEY}`)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').includes('private')) throw new Error('private demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    fin = await import('@/lib/refunds/pendingRefundFinalizer')
    ;({ recordPlatformTransactionAndCredit: credit } = await import('@/lib/firebase/firestore/platformTransactions'))
    ;({ POST: webhookPOST } = await import('@/app/api/webhooks/razorpay/route'))
    ;({ NextRequest: NextRequestC } = await import('next/server'))
  }, T)
  beforeEach(async () => { h.hang = false; h.failRead = false; h.casFails = false; await CURSOR().delete().catch(() => null) })
  afterAll(async () => {
    if (!db) return
    const cols = ['registrations', 'paymentIntents', 'registrationRefunds', 'platformTransactions', 'organizerRevenueWallets', 'refundFinalizerChecks',
      'notificationOutbox', 'refundLedgerReconciliation', 'refundHoldClosureReconciliation', 'adminAuditLogs', 'paymentEvents', 'webhookEvents', 'walletClawbacks']
    for (const col of cols) {
      const snap = await db.collection(col).get().catch(() => null)
      for (const d of snap?.docs ?? []) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete()
    }
    await CURSOR().delete().catch(() => null)
    await db.doc('refundMirrorState/cursor').delete().catch(() => null)
  }, T)

  /** `count` in-flight PARTIAL operations (one per payment, accepted by the gateway ≥ 2 h ago, webhook never arrived).
   *  `credited` = with the settlement credited and held by the operation (for ledger checks); else intents only. */
  async function seedMany(count: number, opts: { credited?: boolean; tag?: string; gateway?: 'processed' | 'pending' | 'none' } = {}): Promise<S[]> {
    const out: S[] = []
    const t = Date.now() - 2 * HOUR
    let batch = db.batch(), inBatch = 0
    for (let i = 0; i < count; i++) {
      const k = ++n, key = `${P}_${opts.tag ?? 'x'}_${String(k).padStart(5, '0')}`
      const s: S = { k, regId: `reg_${key}`, orderId: `order_${key}`, payId: `pay_${key}`, opId: `op_${key}`, refundId: `rfnd_${key}`, uid: `${P}-org-${k}` }
      batch.set(db.doc(`registrations/${s.regId}`), { organizerUid: s.uid, eventSlug: `${P}-ev`, status: 'confirmed', paymentStatus: 'paid', amount: 3000, paymentId: s.payId, paymentOrderId: s.orderId, attendee: { name: 'A', email: `a${k}@pf73.test` } })
      batch.set(db.doc(`paymentIntents/${s.orderId}`), {
        amount: 3000, currency: 'INR', provider: 'razorpay', registrationId: s.regId, paymentId: s.payId, organizerUid: s.uid, eventSlug: `${P}-ev`, status: 'paid',
        refundOperations: { [s.opId]: { operationId: s.opId, kind: 'partial', amountPaise: 1000, status: 'initiated', refundId: s.refundId, by: `${P}-admin`, createdAtMs: t, leaseUntilMs: t, gatewayAttemptedAtMs: t } },
        refundOpsInFlight: true,
      })
      if ((opts.gateway ?? 'processed') !== 'none') {
        h.refunds.set(s.payId, [{ id: s.refundId, entity: 'refund', amount: 1000, currency: 'INR', status: opts.gateway ?? 'processed', payment_id: s.payId, notes: { registrationId: s.regId, refundOperationId: s.opId } }])
      }
      out.push(s)
      if ((inBatch += 2) >= 400) { await batch.commit(); batch = db.batch(); inBatch = 0 }
    }
    if (inBatch) await batch.commit()
    if (opts.credited) {
      for (const s of out) {
        await credit({
          id: `ptx_${s.regId}`, type: 'event_registration', category: 'ticketed', organizerUid: s.uid, entityId: `${P}-ev`, entityType: 'event',
          sourceId: s.regId, sourceType: 'registration', payerName: 'A', payerEmail: `a${s.k}@pf73.test`, grossAmountPaise: 3000,
          platformFeeBasePaise: 30, platformFeeGstPaise: 5, platformFeeTotalPaise: 35, gatewayFeeEstimatePaise: 75, netSettlementPaise: 2890,
          feeModel: 'organizer_pays', planTier: 'starter', feeConfigId: 'x', currency: 'INR', gateway: 'razorpay', gatewayPaymentId: s.payId, gatewayOrderId: s.orderId,
        } as never, { organizerUid: s.uid, grossAmountPaise: 3000, feesTotalPaise: 110, netSettlementPaise: 2890 } as never)
        await db.doc(`platformTransactions/ptx_${s.regId}`).update({ releaseStatus: 'held', releaseHold: { reason: 'refund_review', placedBy: 'refund_operation', refundIds: [], refundOperationIds: [s.opId], heldAt: new Date(t) } })
      }
    }
    return out
  }
  const intentOf = async (s: S) => (await db.doc(`paymentIntents/${s.orderId}`).get()).data()!
  const status = async (ss: S[]) => {
    const snaps: FirebaseFirestore.DocumentSnapshot[] = []
    for (let i = 0; i < ss.length; i += 300) snaps.push(...await db.getAll(...ss.slice(i, i + 300).map(s => db.doc(`paymentIntents/${s.orderId}`))))
    return snaps.map((x, i) => ({ s: ss[i], op: (x.get('refundOperations') ?? {})[ss[i].opId]?.status as string, counted: Object.keys(x.get('gatewayRefundsPaise') ?? {}), inFlight: x.get('refundOpsInFlight') === true }))
  }
  const processedCount = async (ss: S[]) => (await status(ss)).filter(x => x.op === 'processed').length
  const run = (o: Partial<Parameters<typeof fin.finalizeStalledPartialRefunds>[0]> = {}) => fin.finalizeStalledPartialRefunds({ maxLookups: 50, budgetMs: 60_000, ...o })
  const cursorNow = async () => ((await CURSOR().get()).data()?.after ?? null) as string | null
  /** the real (signed) refund webhook, as Razorpay would deliver it */
  async function deliver(s: S, eventId: string, st = 'processed') {
    const r: Gw = { id: s.refundId, entity: 'refund', amount: 1000, currency: 'INR', status: st, payment_id: s.payId, notes: { registrationId: s.regId, refundOperationId: s.opId } }
    const payment = { id: s.payId, entity: 'payment', status: 'captured', currency: 'INR', amount: 3000, order_id: s.orderId }
    const body = JSON.stringify({ entity: 'event', event: st === 'failed' ? 'refund.failed' : 'refund.processed', contains: ['refund', 'payment'], payload: { refund: { entity: r }, payment: { entity: payment } }, created_at: Math.floor(Date.now() / 1000) })
    const sig = crypto.createHmac('sha256', WHSEC).update(body).digest('hex')
    return webhookPOST(new NextRequestC('http://localhost/api/webhooks/razorpay', { method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig, 'x-razorpay-event-id': eventId }, body }))
  }
  /** every one of `ss`: processed exactly once — one counted refund, one processed refund record, no longer in flight */
  async function expectAllProcessedOnce(ss: S[]) {
    for (const x of await status(ss)) {
      expect(x.op, x.s.orderId).toBe('processed')
      expect(x.counted, x.s.orderId).toEqual([x.s.refundId])
      expect(x.inFlight, x.s.orderId).toBe(false)
    }
    const recs = await db.getAll(...ss.slice(0, 300).map(s => db.doc(`registrationRefunds/${s.refundId}`)))
    for (const r of recs) expect(r.get('status'), r.id).toBe('processed')
  }

  // ═══ 1 + 2 + 11 · more than 200 in flight, several pages, nothing skipped ═════════════════════════════════════════════
  it('1/2/11 · 230 in-flight partial refunds (> the 200-intent page): every one processed exactly once, pages wrap', async () => {
    const ss = await seedMany(230, { tag: 'many' })
    const runs: Array<Record<string, unknown>> = []
    for (let i = 0; i < 20 && (await processedCount(ss)) < ss.length; i++) {
      const r = await run()                                                            // default page: 200 intents
      expect(r.scanned).toBeLessThanOrEqual(200)
      runs.push({ scanned: r.scanned, checked: r.checked, processed: r.processed, cursor: await cursorNow() })
    }
    measure('M-2 230 intents', { runs: runs.length, perRun: runs })
    await expectAllProcessedOnce(ss)
    // the intents BEYOND the first 200 (in id order) were discovered and processed — the M-2 defect
    const beyond = [...ss].sort((a, b) => a.orderId.localeCompare(b.orderId)).slice(200)
    expect(beyond).toHaveLength(30)
    for (const x of await status(beyond)) expect(x.op).toBe('processed')
    // one gateway read per operation: nothing re-read after it was resolved
    for (const s of ss) expect(h.readsByPayment.get(s.payId), s.payId).toBe(1)
  }, T)

  it('2 · explicit small pages (limit 40, 4 checks a run): 120 operations over many runs, cursor monotonic within a pass', async () => {
    const ss = await seedMany(120, { tag: 'pages' })
    const cursors: Array<string | null> = []
    let runs = 0
    for (; runs < 80 && (await processedCount(ss)) < ss.length; runs++) {
      await run({ limit: 40, maxLookups: 4 })
      cursors.push(await cursorNow())
    }
    measure('M-2 small pages', { runs, distinctCursors: new Set(cursors).size })
    await expectAllProcessedOnce(ss)
    // within each pass (between wraps to null) the cursor only moves forward
    let prev = ''
    for (const c of cursors) { if (c === null) { prev = ''; continue } expect(c >= prev).toBe(true); prev = c }
  }, T)

  // ═══ 3 · time-budget stop, then resumption ══════════════════════════════════════════════════════════════════════════
  it('3 · a run stopped by its time budget never moves the cursor past unfinished work; the next runs finish', async () => {
    const ss = await seedMany(30, { tag: 'budget' })
    const r0 = await run({ budgetMs: 0 })                                              // out of time before the first check
    expect(r0).toMatchObject({ checked: 0, stoppedByBudget: true })
    expect(r0.deferredForNextRun).toBeGreaterThanOrEqual(ss.length)
    const first = [...ss].sort((a, b) => a.orderId.localeCompare(b.orderId))[0].orderId
    const c0 = await cursorNow()
    expect(c0 === null || c0 < first, `cursor ${c0} passed unfinished work`).toBe(true)   // nothing of ours passed
    const r1 = await run({ maxLookups: 10 })                                           // a lookup cap mid-page
    expect(r1.checked).toBe(10)
    const c1 = await cursorNow()
    const sorted = [...ss].sort((a, b) => a.orderId.localeCompare(b.orderId))
    const done = (await status(sorted)).filter(x => x.op === 'processed').map(x => x.s.orderId)
    expect(done).toHaveLength(10)
    if (c1 !== null) for (const x of await status(sorted)) if (x.s.orderId <= c1) expect(x.op, `${x.s.orderId} is behind the cursor`).toBe('processed')
    for (let i = 0; i < 10 && (await processedCount(ss)) < ss.length; i++) await run({ maxLookups: 10 })
    await expectAllProcessedOnce(ss)
  }, T)

  // ═══ 4 · concurrent runs ════════════════════════════════════════════════════════════════════════════════════════════
  it('4/10 · two finalizer runs at once: every operation read once and counted once; one ledger row each', async () => {
    const ss = await seedMany(12, { tag: 'conc', credited: true })
    const walletBefore = await Promise.all(ss.map(async s => (await db.doc(`organizerRevenueWallets/${s.uid}`).get()).get('pendingPaise') as number))
    for (let i = 0; i < 5 && (await processedCount(ss)) < ss.length; i++) {
      const [a, b] = await Promise.all([run({ maxLookups: 8 }), run({ maxLookups: 8 })])
      measure('M-2 concurrent pair', { a: { checked: a.checked, busy: a.skippedBusy }, b: { checked: b.checked, busy: b.skippedBusy } })
    }
    await expectAllProcessedOnce(ss)
    for (const s of ss) expect(h.readsByPayment.get(s.payId), s.payId).toBe(1)
    // the ledger: exactly ONE partial-reversal row per refund; the wallet debited once (a second run + a duplicate
    // webhook change nothing)
    await run()
    for (const s of ss) expect((await deliver(s, `evt_${P}_dup_${s.k}`)).status).toBeLessThan(300)
    for (const [i, s] of ss.entries()) {
      const rows = (await db.collection('platformTransactions').where('sourceId', '==', s.regId).get()).docs.map(d => d.id).sort()
      expect(rows, s.regId).toHaveLength(2)                                            // ptx_ + one partial-reversal row
      const after = (await db.doc(`organizerRevenueWallets/${s.uid}`).get()).get('pendingPaise') as number
      expect(walletBefore[i] - after, s.uid).toBeGreaterThan(0)
      expect(walletBefore[i] - after, s.uid).toBeLessThan(2890)
    }
    const once = await Promise.all(ss.map(async s => (await db.doc(`organizerRevenueWallets/${s.uid}`).get()).get('pendingPaise') as number))
    await run(); for (const s of ss) await deliver(s, `evt_${P}_dup2_${s.k}`)
    expect(await Promise.all(ss.map(async s => (await db.doc(`organizerRevenueWallets/${s.uid}`).get()).get('pendingPaise') as number))).toEqual(once)
  }, T)

  // ═══ 5 · gateway timeout ════════════════════════════════════════════════════════════════════════════════════════════
  it('5 · a gateway that never answers: the read times out within the budget, nothing counted, the operation re-checked later', async () => {
    const [s] = await seedMany(1, { tag: 'hang' })
    h.hang = true
    const t0 = Date.now()
    const r = await run({ budgetMs: 2_500, maxLookups: 1 })
    const ms = Date.now() - t0
    h.hang = false
    measure('gateway timeout', { ms, r })
    expect(ms).toBeLessThan(6_000)
    expect(r.checked).toBe(1)
    expect(r.processed).toBe(0)
    const i = await intentOf(s)
    expect(i.refundOperations[s.opId].status).toBe('initiated')
    expect(i.gatewayRefundsPaise ?? {}).toEqual({})
    const check = (await db.doc(`refundFinalizerChecks/${s.orderId}:${s.opId}`).get()).data()!
    expect(check.nextCheckAtMs).toBeGreaterThan(Date.now())                            // backed off, not dropped
    // once due again (back-off elapsed) the gateway answers: processed, once
    await run({ nowMs: Date.now() + 10 * 60_000 })
    await expectAllProcessedOnce([s])
  }, T)

  // ═══ 6 + 7 · duplicate and late webhooks ════════════════════════════════════════════════════════════════════════════
  it('6/7 · the finalizer recovers a LOST webhook; the late and duplicated webhooks then count nothing more', async () => {
    const [s] = await seedMany(1, { tag: 'late' })
    await run()
    await expectAllProcessedOnce([s])
    for (let i = 0; i < 3; i++) expect((await deliver(s, `evt_${P}_late_${i}`)).status).toBeLessThan(300)
    await expectAllProcessedOnce([s])
    expect((await db.doc(`registrations/${s.regId}`).get()).get('gatewayRefundedPaise')).toBe(1000)
  }, T)

  it('7 · a DELAYED webhook that arrives first: the finalizer then has nothing to do (no gateway read, nothing counted again)', async () => {
    const [s] = await seedMany(1, { tag: 'early' })
    expect((await deliver(s, `evt_${P}_early`)).status).toBeLessThan(300)
    await expectAllProcessedOnce([s])
    await run(); await run()
    expect(h.readsByPayment.get(s.payId) ?? 0).toBe(0)
    await expectAllProcessedOnce([s])
  }, T)

  // ═══ 8 · already completed ══════════════════════════════════════════════════════════════════════════════════════════
  it('8 · a partial refund already counted (intent still flagged in flight): never a candidate, never read, never counted again', async () => {
    const [s] = await seedMany(1, { tag: 'done' })
    await db.doc(`paymentIntents/${s.orderId}`).update({ gatewayRefundsPaise: { [s.refundId]: 1000 } })
    const r = await run()
    expect(h.readsByPayment.get(s.payId) ?? 0).toBe(0)
    expect(r.processed).toBe(0)
    expect((await intentOf(s)).gatewayRefundsPaise).toEqual({ [s.refundId]: 1000 })
  }, T)

  // ═══ 9 · manual review ══════════════════════════════════════════════════════════════════════════════════════════════
  it('9 · an operation needing MANUAL REVIEW (amount mismatch) is never counted, stays held — and does not block the others', async () => {
    const bad = await seedMany(3, { tag: 'review' })
    for (const s of bad) h.refunds.set(s.payId, [{ id: s.refundId, entity: 'refund', amount: 999, currency: 'INR', status: 'processed', payment_id: s.payId, notes: { registrationId: s.regId, refundOperationId: s.opId } }])
    const good = await seedMany(5, { tag: 'review' })                                  // AFTER the bad ones in id order
    for (let i = 0; i < 5 && (await processedCount(good)) < good.length; i++) await run({ maxLookups: 3 })
    await expectAllProcessedOnce(good)
    for (const x of await status(bad)) {
      expect(x.op).toBe('initiated'); expect(x.counted).toEqual([]); expect(x.inFlight).toBe(true)
      const c = (await db.doc(`refundFinalizerChecks/${x.s.orderId}:${x.s.opId}`).get()).data()!
      expect(c).toMatchObject({ lastOutcome: 'review', reviewRequired: true })
    }
  }, T)

  // ═══ 12 · failure and restart ═══════════════════════════════════════════════════════════════════════════════════════
  it('12 · a run whose progress save fails, and gateway errors: the restart re-covers the page, nothing skipped or doubled', async () => {
    const ss = await seedMany(20, { tag: 'restart' })
    h.casFails = true
    const r1 = await run({ maxLookups: 7 })
    h.casFails = false
    expect(r1.checked).toBe(7)
    expect(await cursorNow()).toBeNull()                                               // progress NOT saved
    h.failRead = true                                                                  // the next run: every read fails
    const r2 = await run({ maxLookups: 5 })
    h.failRead = false
    expect(r2.processed).toBe(0)
    expect(r2.checked).toBe(5)
    for (let i = 0; i < 10 && (await processedCount(ss)) < ss.length; i++) await run({ maxLookups: 7, nowMs: Date.now() + 15 * 60_000 })
    await expectAllProcessedOnce(ss)
  }, T)

  // ═══ L-1 · the accumulator never lowers a higher (legacy) mirror ════════════════════════════════════════════════════
  it('L-1 · a legacy registration mirror HIGHER than the counted tally is kept; a normal mirror is raised to the tally', async () => {
    const [legacy, normal] = await seedMany(2, { tag: 'mirror' })
    await db.doc(`registrations/${legacy.regId}`).update({ gatewayRefundedPaise: 2500 })    // R-E keeps this for review
    await run()
    await expectAllProcessedOnce([legacy, normal])
    expect((await db.doc(`registrations/${legacy.regId}`).get()).get('gatewayRefundedPaise')).toBe(2500)
    expect((await db.doc(`registrations/${normal.regId}`).get()).get('gatewayRefundedPaise')).toBe(1000)
  }, T)

  // ═══ L-3 · the mirror sweep survives a malformed registration id ════════════════════════════════════════════════════
  it('L-3 · a refund record naming a malformed registration id is skipped; the sweep completes and moves on', async () => {
    const { reconcileRefundMirrors } = await import('@/lib/refunds/refundMirrorReconciliation')
    await db.doc('refundMirrorState/cursor').delete().catch(() => null)
    await db.doc(`registrationRefunds/rfnd_${P}_aaa_bad`).set({ id: `rfnd_${P}_aaa_bad`, origin: 'webhook', registrationId: `${P}/not/a/doc`, amountPaise: 100, status: 'processed' })
    const r = await reconcileRefundMirrors({ budgetMs: 30_000, pageSize: 500 })
    expect(r.skipped).toBeGreaterThanOrEqual(1)
    const again = await reconcileRefundMirrors({ budgetMs: 30_000, pageSize: 500 })    // a second run is not stuck either
    expect(again.scannedRecords).toBeGreaterThanOrEqual(0)
  }, T)
})
