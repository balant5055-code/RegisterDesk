// Batch 7.1 — cron time budget and resumable processing, on REAL Firestore (private emulator).
//
// Real: the event-cancellation protection pass (liability + mandatory notice staging, bounded batches, per-registration
// deadline, lease, durable cursor), the cancellation drain, the credit / reversal / hold-closure / ledger drains' deadline
// handling, and the Media Credits paid-notice recovery's deadline. Stubbed: the email ENGINE (sends recorded — nothing
// reaches a provider), the cancellation WhatsApp stager (recorded, stages nothing), Next's after() (recorded, never run:
// no delivery happens in this suite), Sentry, Razorpay. No real email, WhatsApp, Meta or production call is possible.
//
// Timings printed with the `[7.1-measure]` prefix are wall-clock measurements of these deterministic scenarios on the
// local emulator — evidence that the pass stops within one registration of its deadline, NOT a production-load claim.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { appendFileSync } from 'node:fs'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 300_000
const P = `cb71${process.pid}`

const h = vi.hoisted(() => ({ sends: 0, afters: 0, wa: [] as string[] }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return { ...real, notificationEngine: { ...real.notificationEngine, isAvailable: () => true, send: async () => { h.sends++; return { success: true } } } }
})
vi.mock('@/lib/whatsapp/eventCancellation', () => ({
  prepareCancellationWhatsAppStaging: async () => async (registrationId: string) => { h.wa.push(registrationId); return null },
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_cb71', RAZORPAY_KEY_SECRET: 'x',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { fetchMultipleRefund: async () => ({ items: [] }), refund: async () => { throw new Error('no refund in this suite') } } },
}))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureFinancialError: () => undefined, captureError: () => undefined, captureWebhookError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => { h.afters++ } }))

/** Measurements: logged, and appended to $RD_TEST_MEASURE_FILE when that is set (the reporter may hide passing logs). */
const measure = (label: string, data: Record<string, unknown>) => {
  const line = `[7.1-measure] ${label} ${JSON.stringify(data)}`
  console.log(line)
  if (process.env.RD_TEST_MEASURE_FILE) appendFileSync(process.env.RD_TEST_MEASURE_FILE, `${line}\n`)
}

describeEmu('Batch 7.1 · cron time budget and resumable processing (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let prot: typeof import('@/lib/registrations/eventCancellationProtection')
  let ao: typeof import('@/lib/notifications/attendeeOutbox')
  let recon: typeof import('@/lib/payments/registrationReconciliation')
  const ORG = `${P}-org`
  let n = 0

  async function seedCancelledEvent(slug: string, count: number, paidEvery = 4): Promise<string[]> {
    await db.collection('events').doc(slug).set({
      slug, uid: ORG, draftId: slug, lifecycleStatus: 'cancelled', cancelledAt: FS.Timestamp.fromMillis(Date.now() - 60_000),
      cancelReason: 'Batch 7.1 test', cancelledBy: ORG,
      eventDetails: { info: { name: `Event ${slug}` }, schedule: { startDate: '2099-01-01', startTime: '06:00', timezone: 'Asia/Kolkata' } },
    })
    const ids: string[] = []
    let batch = db.batch(), inBatch = 0
    for (let i = 0; i < count; i++) {
      const id = `${slug}-r${String(++n).padStart(5, '0')}`
      const paid = i % paidEvery === 0
      batch.set(db.collection('registrations').doc(id), {
        id, eventSlug: slug, eventName: `Event ${slug}`, passId: 'p1', passName: '5K', organizerUid: ORG,
        attendee: { name: `Attendee ${i}`, email: `att.${id}@example.test`, phone: '' },
        status: 'confirmed', paymentStatus: paid ? 'paid' : 'not_required', amount: paid ? 50_000 : 0,
        ticketCode: `RD-${id}`, registeredAt: FS.Timestamp.now(),
      })
      ids.push(id)
      if (++inBatch === 400) { await batch.commit(); batch = db.batch(); inBatch = 0 }
    }
    if (inBatch) await batch.commit()
    expect(await prot.ensureEventCancellationProtection(slug)).toBe('running')
    return ids.sort()
  }
  const marker = async (slug: string) => (await db.collection('eventCancellationProtection').doc(slug).get()).data() as Record<string, unknown>
  const cancelledAt = async (slug: string) => marker(slug).then(m => m.cancelledAtMs as number)
  /** Every cancellation notice of the event, by outbox id (create-once ids: one per registration per cancellation). */
  async function noticesOf(slug: string, ids: string[]): Promise<string[]> {
    const at = await cancelledAt(slug)
    const refs = ids.map(id => db.collection('notificationOutbox').doc(ao.eventCancelledOutboxId(slug, at, id)))
    const snaps: FirebaseFirestore.DocumentSnapshot[] = []
    for (let i = 0; i < refs.length; i += 300) snaps.push(...await db.getAll(...refs.slice(i, i + 300)))
    return snaps.filter(s => s.exists).map(s => s.id)
  }
  async function liabilitiesOf(ids: string[]): Promise<number> {
    let c = 0
    for (let i = 0; i < ids.length; i += 300) c += (await db.getAll(...ids.slice(i, i + 300).map(id => db.collection('registrationCancellationLiabilities').doc(id)))).filter(s => s.exists).length
    return c
  }
  const paidIds = (ids: string[], paidEvery = 4) => ids.filter(id => Number(id.slice(-5)) % paidEvery === (Number(ids[0].slice(-5)) % paidEvery))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    prot = await import('@/lib/registrations/eventCancellationProtection')
    ao = await import('@/lib/notifications/attendeeOutbox')
    recon = await import('@/lib/payments/registrationReconciliation')
    await db.doc(`users/${ORG}`).set({ uid: ORG, role: 'organizer', accountStatus: 'active', workspaceOwner: true, email: `${ORG}@example.test` })
  }, T)
  afterAll(async () => {
    for (const c of ['registrations', 'notificationOutbox', 'eventCancellationProtection', 'eventUpdateNotices', 'events', 'registrationCancellationLiabilities', 'platformTransactions',
      'registrationFinancialReconciliation', 'refundLedgerReconciliation', 'refundHoldClosureReconciliation', 'paymentIntents', 'mediaCreditRefunds']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
    // the suite never delivers anything: after() tasks were recorded, never run; the engine was never called
    expect(h.sends).toBe(0)
  }, T)

  // ═══ 1 · fewer than one batch ══════════════════════════════════════════════════════════════════════════════════
  it('1 · fewer than 100 registrations: one run completes; one liability per paid registration, one notice per eligible one', async () => {
    const slug = `${P}-small`
    const ids = await seedCancelledEvent(slug, 40)
    const t0 = Date.now()
    const r = await prot.runEventCancellationProtection(slug, { budgetMs: 20_000 })
    measure('small-pass', { registrations: 40, elapsedMs: Date.now() - t0 })
    expect(r).toMatchObject({ status: 'completed', scanned: 40, budgetExhausted: false })
    expect(r.deferral).toBeUndefined()
    const m = await marker(slug)
    expect(m).toMatchObject({ status: 'completed', scanned: 40, lastRunOutcome: 'completed', leaseOwner: null, leaseUntilMs: 0, lastError: null })
    expect(await noticesOf(slug, ids)).toHaveLength(40)
    expect(await liabilitiesOf(ids)).toBe(paidIds(ids).length)
  }, T)

  // ═══ 2 · more than one batch ═══════════════════════════════════════════════════════════════════════════════════
  it('2 · more than 100 registrations (bounded batches of 50): a generous budget completes them all, exact counters', async () => {
    const slug = `${P}-large`
    const ids = await seedCancelledEvent(slug, 230)
    const t0 = Date.now()
    const r = await prot.runEventCancellationProtection(slug, { budgetMs: 120_000 })
    const elapsedMs = Date.now() - t0
    measure('large-pass', { registrations: 230, elapsedMs, perRegistrationMs: Math.round(elapsedMs / 230) })
    expect(r).toMatchObject({ status: 'completed', scanned: 230 })
    expect(await marker(slug)).toMatchObject({ status: 'completed', scanned: 230, cursor: ids[ids.length - 1] })
    expect(await noticesOf(slug, ids)).toHaveLength(230)
    expect(await liabilitiesOf(ids)).toBe(paidIds(ids).length)
  }, T)

  // ═══ 3 + 4 + 5 + 6 + 11 · a backlog beyond the budget ═══════════════════════════════════════════════════════════
  it('3–6, 11 · a backlog beyond the budget: graceful stop before the deadline, progress + reason saved, resumed without skips or duplicates', async () => {
    const slug = `${P}-backlog`
    const ids = await seedCancelledEvent(slug, 260)
    const BUDGET = 1_500
    const runs: Array<{ elapsedMs: number; scanned: number; overrunMs: number }> = []
    let last = await prot.runEventCancellationProtection(slug, { budgetMs: BUDGET })
    // 3 · the first run could not finish: stopped by its budget, reason and cursor recorded, nothing after the cursor touched
    expect(last).toMatchObject({ status: 'running', budgetExhausted: true, deferral: 'budget_exhausted' })
    expect(last.scanned).toBeGreaterThan(0)
    expect(last.scanned).toBeLessThan(260)
    const m1 = await marker(slug)
    expect(m1).toMatchObject({ status: 'running', lastRunOutcome: 'budget_exhausted', scanned: last.scanned, leaseOwner: null, leaseUntilMs: 0 })
    expect(m1.cursor).toBe(ids[last.scanned - 1])                                        // the last registration fully handled
    const handled = ids.slice(0, last.scanned), untouched = ids.slice(last.scanned)
    expect(await noticesOf(slug, handled)).toHaveLength(handled.length)
    expect(await noticesOf(slug, untouched)).toHaveLength(0)                               // never started past the deadline
    expect(await liabilitiesOf(untouched)).toBe(0)
    // 4 · graceful: measured against the budget, with the slowest single registration as the allowed overrun
    // (5) and 11 · repeated runs resume from the cursor until every registration is processed
    let guard = 0
    const timed = async () => {
      const t0 = Date.now()
      const r = await prot.runEventCancellationProtection(slug, { budgetMs: BUDGET })
      const elapsedMs = Date.now() - t0
      runs.push({ elapsedMs, scanned: r.scanned, overrunMs: Math.max(0, elapsedMs - BUDGET) })
      return r
    }
    while (last.status !== 'completed' && guard++ < 60) last = await timed()
    expect(last.status).toBe('completed')
    const perRegistrationMs = runs.reduce((s, r) => s + r.elapsedMs, 0) / Math.max(1, runs.reduce((s, r) => s + r.scanned, 0))
    const maxOverrunMs = Math.max(...runs.map(r => r.overrunMs))
    measure('backlog-runs', { budgetMs: BUDGET, runs: runs.length + 1, perRun: runs.map(r => [r.elapsedMs, r.scanned]), maxOverrunMs, avgPerRegistrationMs: Math.round(perRegistrationMs) })
    // every run ended close to its budget: at most one registration (plus the final save) past it — never a page
    expect(maxOverrunMs).toBeLessThan(1_500)
    // 6 · no duplicates and no skips after many resumptions: one notice per registration, one liability per paid one,
    //     and the counters add up exactly (no double counting across runs)
    expect(await noticesOf(slug, ids)).toHaveLength(260)
    expect(await liabilitiesOf(ids)).toBe(paidIds(ids).length)
    expect(await marker(slug)).toMatchObject({ status: 'completed', scanned: 260, lastRunOutcome: 'completed' })
    const wa = h.wa.filter(id => id.startsWith(slug))
    expect(new Set(wa).size).toBe(260)                                                   // the optional WhatsApp stager saw each once …
    expect(wa.length).toBe(260)                                                          // … and never twice
  }, T)

  it('6 · a lost batch (a killed run) is redone without a second notice or liability', async () => {
    const slug = `${P}-redo`
    const ids = await seedCancelledEvent(slug, 120)
    expect((await prot.runEventCancellationProtection(slug, { budgetMs: 120_000 })).status).toBe('completed')
    const noticesBefore = (await noticesOf(slug, ids)).length, liabilitiesBefore = await liabilitiesOf(ids)
    const outboxBefore = (await db.collection('notificationOutbox').where('audience.eventSlug', '==', slug).get()).size
    // as if a run had been killed after protecting registrations it never saved: the cursor is behind its real progress
    await db.collection('eventCancellationProtection').doc(slug).update({ status: 'running', cursor: ids[29], completedAt: null })
    const r = await prot.runEventCancellationProtection(slug, { budgetMs: 120_000 })
    expect(r).toMatchObject({ status: 'completed', scanned: 90 })
    expect((await noticesOf(slug, ids)).length).toBe(noticesBefore)
    expect(await liabilitiesOf(ids)).toBe(liabilitiesBefore)
    expect((await db.collection('notificationOutbox').where('audience.eventSlug', '==', slug).get()).size).toBe(outboxBefore)
  }, T)

  // ═══ 7 · concurrent execution ═════════════════════════════════════════════════════════════════════════════════
  it('7 · concurrent passes on one event: exactly one holds the lease; the other does nothing; counters stay exact', async () => {
    const slug = `${P}-concurrent`
    const ids = await seedCancelledEvent(slug, 150)
    const [a, b] = await Promise.all([
      prot.runEventCancellationProtection(slug, { budgetMs: 120_000 }),
      prot.runEventCancellationProtection(slug, { budgetMs: 120_000 }),
    ])
    const outcomes = [a, b].map(r => r.deferral ?? r.status).sort()
    expect(outcomes).toEqual(['completed', 'leased'])
    expect([a, b].find(r => r.deferral === 'leased')).toMatchObject({ scanned: 0, protected: 0 })
    expect(await marker(slug)).toMatchObject({ status: 'completed', scanned: 150 })
    expect(await noticesOf(slug, ids)).toHaveLength(150)
    expect(await liabilitiesOf(ids)).toBe(paidIds(ids).length)
  }, T)

  it('7 · concurrent cron drains over a backlog: every registration processed once, nothing duplicated, failures isolated', async () => {
    const slug = `${P}-drains`
    const ids = await seedCancelledEvent(slug, 180)
    const results: Array<import('@/lib/registrations/eventCancellationProtection').CancellationDrainResult> = []
    const drainMs: number[] = []
    const timedDrain = async () => {
      const t0 = Date.now()
      const r = await prot.drainEventCancellationProtections({ budgetMs: 1_500 })
      drainMs.push(Date.now() - t0)
      return r
    }
    for (let i = 0; i < 40 && (await marker(slug)).status !== 'completed'; i++) results.push(...await Promise.all([timedDrain(), timedDrain()]))
    measure('concurrent-drains-each', { budgetMs: 1_500, drainMs, maxDrainMs: Math.max(...drainMs), outcomes: results.map(r => [r.completed, r.stillRunning, r.leased, r.errors, r.stoppedByBudget ? 1 : 0]) })
    // 4 under contention too: no drain outlives its budget by more than one registration's work (a transactional lease
    // used to cost the SDK's ≥ 1 s retry backoff here — measured 2.1 s over before the lease became a conditional write)
    expect(Math.max(...drainMs)).toBeLessThan(1_500 + 1_000)
    expect((await marker(slug)).status).toBe('completed')
    expect((await marker(slug)).scanned).toBe(180)                                         // never double-counted
    expect(results.some(r => r.leased > 0)).toBe(true)                                     // the overlap really happened …
    expect(results.every(r => r.errors === 0)).toBe(true)                                  // … and was not an error
    expect(await noticesOf(slug, ids)).toHaveLength(180)
    expect(await liabilitiesOf(ids)).toBe(paidIds(ids).length)
    measure('concurrent-drains', { registrations: 180, drainPairs: results.length / 2 })
  }, T)

  it('7 · a stale lease (its holder was killed) is taken over once it expires; a live one is respected', async () => {
    const slug = `${P}-stale`
    const ids = await seedCancelledEvent(slug, 30)
    await db.collection('eventCancellationProtection').doc(slug).update({ leaseOwner: 'dead-run', leaseUntilMs: Date.now() + 60_000 })
    expect(await prot.runEventCancellationProtection(slug, { budgetMs: 10_000 })).toMatchObject({ status: 'running', deferral: 'leased', scanned: 0 })
    await db.collection('eventCancellationProtection').doc(slug).update({ leaseUntilMs: Date.now() - 1 })
    expect(await prot.runEventCancellationProtection(slug, { budgetMs: 10_000 })).toMatchObject({ status: 'completed', scanned: 30 })
    expect(await noticesOf(slug, ids)).toHaveLength(30)
  }, T)

  it('a re-cancellation while a pass runs: the stale pass stops without writing (lease lost to a new cancellation)', async () => {
    const slug = `${P}-recancel`
    await seedCancelledEvent(slug, 130)
    // a pass that runs past one batch, while the marker is restarted for a NEW cancellation underneath it
    const running = prot.runEventCancellationProtection(slug, { budgetMs: 120_000 })
    await new Promise(r => setTimeout(r, 150))
    await db.collection('eventCancellationProtection').doc(slug).update({ cancelledAtMs: Date.now(), cursor: null, scanned: 0 })
    const r = await running
    if (r.status !== 'completed') expect(r.deferral).toBe('lease_lost')                  // (it may have finished first on a fast machine)
    if (r.deferral === 'lease_lost') expect((await marker(slug)).scanned).toBe(0)        // the stale run wrote nothing over the new pass
  }, T)

  // ═══ M-5 · the drains stop at the cron's deadline without losing their records ══════════════════════════════════
  it('M-5 · credit drain past its deadline: nothing attempted, the claimed window handed back, the next run takes it', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `${P}-cred-${i}`)
    for (const id of ids) await db.collection('registrationFinancialReconciliation').doc(id).set({ registrationId: id, status: 'pending', attempts: 1 })  // malformed on purpose: a taken record is just 'skipped'
    const cursorRef = db.collection('reconciliationCursors').doc(recon.CREDIT_DRAIN_CURSOR_KEY)
    const before = (await cursorRef.get()).get('after') ?? null
    const stopped = await recon.retryPendingRegistrationFinancials(100, { deadlineAtMs: Date.now() - 1 })
    expect(stopped).toMatchObject({ resolved: 0, stillPending: 0, stoppedByDeadline: true })
    expect(stopped.deferredForNextRun).toBe(stopped.scanned)
    for (const id of ids) expect((await db.collection('registrationFinancialReconciliation').doc(id).get()).get('status'), id).toBe('pending')
    expect((await cursorRef.get()).get('after') ?? null).toBe(before)                     // handed back: nothing skipped
    // the next runs (no deadline) take them — every one of ours within the queue's round-robin
    for (let i = 0; i < 20; i++) {
      await recon.retryPendingRegistrationFinancials(100)
      const left = (await db.getAll(...ids.map(id => db.collection('registrationFinancialReconciliation').doc(id)))).filter(s => s.get('status') === 'pending').length
      if (left === 0) break
    }
    for (const id of ids) expect((await db.collection('registrationFinancialReconciliation').doc(id).get()).get('status'), id).toBe('skipped')
  }, T)

  it('M-5 · reversal and hold-closure drains past their deadline: no record claimed, all stay pending and due', async () => {
    const rev = `${P}-rev`, hold = `${P}-hold`
    await db.collection('refundLedgerReconciliation').doc(rev).set({ registrationId: rev, ptxId: `ptx_${rev}`, status: 'pending', attempts: 1 })
    await db.collection('refundHoldClosureReconciliation').doc(hold).set({ registrationId: hold, orderId: `order_${hold}`, status: 'pending', attempts: 1 })
    const r1 = await recon.retryPendingRefundLedgerReversals(100, { deadlineAtMs: Date.now() - 1 })
    const r2 = await recon.retryPendingRefundHoldClosures(100, { deadlineAtMs: Date.now() - 1 })
    expect(r1).toMatchObject({ resolved: 0, stillPending: 0, stoppedByDeadline: true })
    expect(r2).toMatchObject({ closed: 0, refused: 0, stillPending: 0, stoppedByDeadline: true })
    expect(r1.deferredForNextRun).toBeGreaterThanOrEqual(1)
    expect(r2.deferredForNextRun).toBeGreaterThanOrEqual(1)
    const a = (await db.collection('refundLedgerReconciliation').doc(rev).get()).data()!
    const b = (await db.collection('refundHoldClosureReconciliation').doc(hold).get()).data()!
    expect(a).toMatchObject({ status: 'pending', attempts: 1 }); expect(a.nextAttemptAt).toBeUndefined()   // never claimed (no lease taken)
    expect(b).toMatchObject({ status: 'pending', attempts: 1 }); expect(b.nextAttemptAt).toBeUndefined()
  }, T)

  it('M-5 · ledger sweep past its deadline: no recovery started, the gap re-found next run', async () => {
    const id = `${P}-ledger`
    await db.collection('paymentIntents').doc(`order_${id}`).set({
      orderId: `order_${id}`, registrationId: id, status: 'paid', amount: 50_000, organizerUid: ORG, eventSlug: `${P}-ev`,
      createdAt: FS.Timestamp.fromMillis(Date.now() - 60 * 60_000), attendee: { name: 'X', email: `${id}@example.test` },
    })
    const r = await recon.recoverUncreditedRegistrations(500, { deadlineAtMs: Date.now() - 1 })
    expect(r).toMatchObject({ recovered: 0, enqueued: 0, stoppedByDeadline: true })
    expect(r.deferredForNextRun).toBeGreaterThanOrEqual(1)
    expect((await db.collection('platformTransactions').doc(`ptx_${id}`).get()).exists).toBe(false)
    expect((await db.collection('registrationFinancialReconciliation').doc(id).get()).exists).toBe(false)
  }, T)

  // ═══ M-7 · the Media Credits paid-notice recovery stops at its deadline at the last record handled ═══════════════
  it('M-7 · paid-notice recovery past its deadline: nothing enqueued, cursor not moved; the next run recovers them', async () => {
    const n = await import('@/features/media-credits/services/refundNotifications')
    const state = db.collection('notificationRecovery').doc('mediaCreditRefundPaid')
    if (!(await state.get()).exists) await state.set({ since: FS.Timestamp.fromMillis(Date.now() - 3_600_000), cursor: null, cycle: 0 })
    else await state.update({ since: FS.Timestamp.fromMillis(Date.now() - 3_600_000) })
    const ids = [`${P}-mcr-1`, `${P}-mcr-2`]
    for (const id of ids) await db.collection('mediaCreditRefunds').doc(id).set({ organizerUid: ORG, credits: 1, refundAmountPaise: 90, purchaseId: `p_${id}`, status: 'settled', settledAt: FS.Timestamp.fromMillis(Date.now() - 60_000) })
    const before = JSON.stringify((await state.get()).get('cursor') ?? null)
    const stopped = await n.recoverMissingPaidNotices({ deadlineAtMs: Date.now() - 1 })
    expect(stopped).toMatchObject({ enqueued: 0, stoppedByDeadline: true, stoppedOnFailure: false, cursorAdvanced: false })
    expect(JSON.stringify((await state.get()).get('cursor') ?? null)).toBe(before)
    for (const id of ids) expect((await db.collection('notificationOutbox').doc(n.refundNoticeId('paid', id)).get()).exists, id).toBe(false)
    for (let i = 0; i < 10; i++) { const r = await n.recoverMissingPaidNotices(); if (r.complete) break }
    for (const id of ids) expect((await db.collection('notificationOutbox').doc(n.refundNoticeId('paid', id)).get()).exists, id).toBe(true)
  }, T)

  // ═══ Batch 7.1.1 (F1) · update-notice pass: one pass per notice; exact counters; cursor never moves back ═══════════
  describe('7.1.1 · update-notice concurrency', () => {
    let un: typeof import('@/lib/notifications/attendeeEventNotices')
    beforeAll(async () => { un = await import('@/lib/notifications/attendeeEventNotices') })

    /** A PUBLISHED event, `count` registrations (every 5th one cancelled — never notified), and its update notice exactly
     *  as queueEventUpdateNotice creates it (pre-7.1.1 shape: no lease fields). Returns all ids and the eligible ones. */
    async function seedUpdate(slug: string, count: number, notice: Record<string, unknown> = {}) {
      await db.collection('events').doc(slug).set({ slug, uid: ORG, draftId: slug, lifecycleStatus: 'published', eventDetails: { info: { name: `Event ${slug}` } } })
      const ids: string[] = [], eligible: string[] = []
      let batch = db.batch(), inBatch = 0
      for (let i = 0; i < count; i++) {
        const id = `${slug}-r${String(++n).padStart(5, '0')}`
        const status = i % 5 === 4 ? 'cancelled' : 'confirmed'
        batch.set(db.collection('registrations').doc(id), {
          id, eventSlug: slug, eventName: `Event ${slug}`, passId: 'p1', organizerUid: ORG, attendee: { name: `A ${i}`, email: `att.${id}@example.test` },
          status, paymentStatus: 'not_required', amount: 0, registeredAt: FS.Timestamp.now(),
        })
        ids.push(id); if (status === 'confirmed') eligible.push(id)
        if (++inBatch === 400) { await batch.commit(); batch = db.batch(); inBatch = 0 }
      }
      if (inBatch) await batch.commit()
      const noticeId = `evu_${slug}`
      await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).set({
        eventSlug: slug, organizerUid: ORG, eventName: `Event ${slug}`, changes: ['Venue: A → B'], fields: ['venue'],
        status: 'running', cursor: null, staged: 0, scanned: 0, createdAt: FS.FieldValue.serverTimestamp(), updatedAt: FS.FieldValue.serverTimestamp(), ...notice,
      })
      return { noticeId, ids: ids.sort(), eligible: eligible.sort() }
    }
    const noticeDoc = async (id: string) => (await db.collection(un.EVENT_UPDATE_NOTICES).doc(id).get()).data() as Record<string, unknown>
    /** The update messages that exist for these registrations (create-once id per notice + registration). */
    async function messagesOf(noticeId: string, ids: string[]): Promise<string[]> {
      const out: string[] = []
      for (let i = 0; i < ids.length; i += 300) {
        const snaps = await db.getAll(...ids.slice(i, i + 300).map(id => db.collection('notificationOutbox').doc(ao.eventUpdatedOutboxId(noticeId, id))))
        out.push(...snaps.filter(s => s.exists).map(s => String(s.get('audience.registrationId'))))
      }
      return out.sort()
    }
    /** Every outbox message of the notice, however created (catches a duplicate under ANY id). */
    const allMessagesOf = async (noticeId: string) => (await db.collection('notificationOutbox').where('audience.noticeId', '==', noticeId).get()).size

    it('F1 · two passes started together: one works, one is leased; messages exactly once; counters exact', async () => {
      const { noticeId, ids, eligible } = await seedUpdate(`${P}-u-conc`, 60)
      const t0 = Date.now()
      const [a, b] = await Promise.all([un.runEventUpdateNotice(noticeId, { budgetMs: 30_000 }), un.runEventUpdateNotice(noticeId, { budgetMs: 30_000 })])
      measure('F1 concurrent passes', { ms: Date.now() - t0, a, b })
      expect([a.status, b.status].sort()).toEqual(['completed', 'running'])
      expect([a.deferral, b.deferral].filter(Boolean)).toEqual(['leased'])
      expect(a.staged + b.staged).toBe(eligible.length)
      expect(await messagesOf(noticeId, ids)).toEqual(eligible)
      expect(await allMessagesOf(noticeId)).toBe(eligible.length)
      expect(await noticeDoc(noticeId)).toMatchObject({ status: 'completed', staged: eligible.length, scanned: ids.length, cursor: ids.at(-1), leaseOwner: null, leaseUntilMs: 0, lastRunOutcome: 'completed' })
      expect(h.sends).toBe(0)
    }, T)

    it('F1 · backlog drained by OVERLAPPING budget-limited crons: cursor only moves forward, nothing skipped or doubled', async () => {
      // ~2.5 ms per registration locally: 600 registrations and 150 ms passes force many budget stops + resumes
      const { noticeId, ids, eligible } = await seedUpdate(`${P}-u-back`, 600)
      const cursors: string[] = [], pairs: Array<Record<string, unknown>> = []
      let budgetStops = 0
      for (let i = 0; i < 200; i++) {
        const t0 = Date.now()
        const [x, y] = await Promise.all([un.runEventUpdateNotice(noticeId, { budgetMs: 150 }), un.runEventUpdateNotice(noticeId, { budgetMs: 150 })])
        const d = await noticeDoc(noticeId)
        const leased = [x, y].filter(r => r.deferral === 'leased' || r.deferral === 'lease_lost').length
        budgetStops += [x, y].filter(r => r.deferral === 'budget_exhausted').length
        pairs.push({ ms: Date.now() - t0, leased, errors: [x, y].filter(r => r.deferral === 'failed').length, scanned: d.scanned })
        expect([x, y].filter(r => r.deferral === 'failed')).toEqual([])
        expect(d.leaseOwner ?? null).toBeNull()                                           // every stop released its lease
        if (typeof d.cursor === 'string') cursors.push(d.cursor)
        // the saved counters are exact at every point: scanned = registrations up to the cursor (no double count)
        expect(d.scanned).toBe(typeof d.cursor === 'string' ? ids.filter(id => id <= (d.cursor as string)).length : 0)
        if (d.status === 'completed') break
      }
      measure('F1 overlapping passes', { pairs: pairs.length, budgetStops, maxPairMs: Math.max(...pairs.map(p => p.ms as number)), leasedTotal: pairs.reduce((s, p) => s + (p.leased as number), 0) })
      expect(budgetStops).toBeGreaterThanOrEqual(3)                                       // the budget really bound
      expect(cursors).toEqual([...cursors].sort())                                       // never backwards
      expect(await noticeDoc(noticeId)).toMatchObject({ status: 'completed', staged: eligible.length, scanned: ids.length, cursor: ids.at(-1) })
      expect(await messagesOf(noticeId, ids)).toEqual(eligible)                           // none skipped
      expect(await allMessagesOf(noticeId)).toBe(eligible.length)                         // none twice
    }, T)

    it('F1 · a pre-7.1.1 notice mid-pass (cursor, no lease fields) resumes from its cursor; a live lease is left alone', async () => {
      const { noticeId, ids, eligible } = await seedUpdate(`${P}-u-legacy`, 50)
      const k = 20, cursor = ids[k - 1]
      // as a pre-7.1.1 pass left it: messages for the first k registrations exist, counted
      const first = eligible.filter(id => id <= cursor)
      for (const id of first) await ao.createAttendeeNotification(ao.eventUpdatedOutboxId(noticeId, id), { kind: 'attendee', notification: 'event_updated', registrationId: id, eventSlug: `${P}-u-legacy`, noticeId })
      await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).update({ cursor, staged: first.length, scanned: k })
      // a LIVE lease held by another pass: this run writes nothing
      await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).update({ leaseOwner: 'other-pass', leaseUntilMs: Date.now() + 60_000 })
      const before = (await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).get()).updateTime!.toMillis()
      expect(await un.runEventUpdateNotice(noticeId, { budgetMs: 10_000 })).toMatchObject({ status: 'running', staged: 0, deferral: 'leased' })
      expect((await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).get()).updateTime!.toMillis()).toBe(before)
      // the other pass died: its lease expired → taken over, resumed from the saved cursor
      await db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId).update({ leaseUntilMs: Date.now() - 1 })
      const r = await un.runEventUpdateNotice(noticeId, { budgetMs: 10_000 })
      expect(r).toMatchObject({ status: 'completed', staged: eligible.length - first.length })
      expect(await noticeDoc(noticeId)).toMatchObject({ status: 'completed', staged: eligible.length, scanned: ids.length, leaseOwner: null })
      expect(await allMessagesOf(noticeId)).toBe(eligible.length)
    }, T)

    it('F1 · a pass whose notice is written by another owner mid-run stops WITHOUT writing (lease_lost); the owner finishes', async () => {
      const { noticeId, ids, eligible } = await seedUpdate(`${P}-u-lost`, 230)
      const ref = db.collection(un.EVENT_UPDATE_NOTICES).doc(noticeId)
      const running = un.runEventUpdateNotice(noticeId, { budgetMs: 30_000 })
      // wait until the pass holds the lease, then take the notice over (as a pass whose lease check raced an expiry would)
      for (let i = 0; i < 200 && typeof (await noticeDoc(noticeId)).leaseOwner !== 'string'; i++) await new Promise(res => setTimeout(res, 10))
      await ref.update({ leaseOwner: 'taker', leaseUntilMs: Date.now() + 60_000 })
      const taken = await noticeDoc(noticeId)
      const r = await running
      expect(r).toMatchObject({ status: 'running', deferral: 'lease_lost' })
      const after = await noticeDoc(noticeId)
      expect(after).toMatchObject({ leaseOwner: 'taker', cursor: taken.cursor, scanned: taken.scanned, staged: taken.staged })   // nothing overwritten
      await ref.update({ leaseUntilMs: Date.now() - 1 })
      for (let i = 0; i < 5 && (await noticeDoc(noticeId)).status !== 'completed'; i++) await un.runEventUpdateNotice(noticeId, { budgetMs: 30_000 })
      const done = await noticeDoc(noticeId)
      expect(done).toMatchObject({ status: 'completed', scanned: ids.length, cursor: ids.at(-1) })
      // messages the lost pass created after its last save exist (create-once) but are not in its unsaved count
      expect(done.staged as number).toBeLessThanOrEqual(eligible.length)
      measure('F1 lease lost', { stagedCounter: done.staged, eligible: eligible.length })
      expect(await messagesOf(noticeId, ids)).toEqual(eligible)
      expect(await allMessagesOf(noticeId)).toBe(eligible.length)
    }, T)
  })
})
