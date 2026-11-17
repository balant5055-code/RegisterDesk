// R-B — bounded execution of the registration-reconciliation cron:
//   • lib/cron/executionBudget (deadline, per-step share, deferral, dependency skip, failure isolation, timeouts);
//   • the capture-sweep rotation rule (captureCandidateDue);
//   • the cron route with every step mocked and a controllable clock: order, isolation, dependencies, budget
//     exhaustion, the partial-refund pass receiving only what is left, monitoring persistence and failure.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

// ── route mocks (hoisted) ───────────────────────────────────────────────────
const h = vi.hoisted(() => ({
  clock: 1_000_000,
  calls: [] as string[],
  args: {} as Record<string, unknown>,
  throws: new Set<string>(),
  /** ms each step "takes" (advances the fake clock) */
  takes: {} as Record<string, number>,
  metrics: [] as Array<{ kind: 'start' | 'exec'; input?: Record<string, unknown> }>,
  execThrows: false,
  startThrows: false,
}))
const step = (name: string) => async (...args: unknown[]) => {
  h.calls.push(name); h.args[name] = args
  h.clock += h.takes[name] ?? 0
  if (h.throws.has(name)) throw new Error(`simulated ${name} failure with a SECRET payload`)
  return { name, deferredForNextRun: 0 }
}
vi.mock('@/lib/cron/auth', () => ({ isAuthorizedCron: () => true, cronUnauthorized: () => new Response('no', { status: 401 }) }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/monitoring/cronMetrics', () => ({
  recordCronStart: async () => { h.metrics.push({ kind: 'start' }); if (h.startThrows) throw new Error('metrics down') },
  recordCronExecution: async (_n: string, input: Record<string, unknown>) => { h.metrics.push({ kind: 'exec', input }); if (h.execThrows) throw new Error('metrics down') },
}))
vi.mock('@/lib/payments/registrationReconciliation', () => ({
  recoverCapturedPaymentIntents: step('captureSweep'),
  retryPendingRegistrationFinancials: step('credits'),
  retryPendingRefundLedgerReversals: step('reversals'),
  retryPendingRefundHoldClosures: step('holdClosures'),
  recoverUncreditedRegistrations: step('ledgerSweep'),
  recoverStrandedCaptures: step('strandedCaptures'),
}))
vi.mock('@/lib/refunds/pendingRefundFinalizer', () => ({ finalizeStalledRefunds: step('refundFinalizer'), finalizeStalledPartialRefunds: step('partialRefundFinalizer') }))
vi.mock('@/lib/registrations/eventCancellationProtection', () => ({ drainEventCancellationProtections: step('eventCancellations') }))
vi.mock('@/lib/refunds/refundMirrorReconciliation', () => ({ reconcileRefundMirrors: step('refundMirror') }))
vi.mock('@/lib/notifications/attendeeEventNotices', () => ({ drainEventUpdateNotices: step('eventUpdateNotices') }))

import { cronBudget, runStep, withTimeout, readTimeoutMs, GatewayTimeoutError, type StepRecord } from '@/lib/cron/executionBudget'

const ALL = ['captureSweep', 'credits', 'reversals', 'holdClosures', 'refundFinalizer', 'partialRefundFinalizer', 'ledgerSweep', 'strandedCaptures', 'eventCancellations', 'eventUpdateNotices', 'refundMirror']

beforeEach(() => {
  h.clock = 1_000_000; h.calls = []; h.args = {}; h.throws = new Set(); h.takes = {}; h.metrics = []; h.execThrows = false; h.startThrows = false
  vi.spyOn(Date, 'now').mockImplementation(() => h.clock)
})
afterEach(() => { vi.restoreAllMocks() })

async function runCron() {
  const { GET } = await import('@/app/api/cron/registration-reconciliation/route')
  const r = await GET(new NextRequest('http://x/api/cron/registration-reconciliation'))
  return { status: r.status, body: await r.json() as Record<string, unknown> & { steps: Record<string, StepRecord> } }
}

describe('executionBudget', () => {
  it('a deadline reserves time for monitoring; remaining time shrinks with the clock', () => {
    const b = cronBudget(60_000, 12_000, 1_000)
    expect(b.deadlineAtMs).toBe(49_000)
    expect(b.remainingMs(1_000)).toBe(48_000)
    expect(b.remainingMs(60_000)).toBe(0)
  })
  it('runStep: ok with its deferred count; a throw is recorded by NAME and isolated; too little time ⇒ deferred; unmet prerequisite ⇒ skipped', async () => {
    const records: Record<string, StepRecord> = {}
    const b = cronBudget(60_000, 12_000)
    const seen: number[] = []
    expect(await runStep(records, b, 'a', { minMs: 1_000, maxMs: 5_000 }, async s => { seen.push(s.budgetMs); return { d: 3 } }, () => {}, r => r.d)).toEqual({ d: 3 })
    expect(records.a).toMatchObject({ status: 'ok', deferred: 3 })
    expect(seen).toEqual([5_000])                                           // capped at maxMs
    const errs: unknown[] = []
    expect(await runStep(records, b, 'b', { minMs: 1_000 }, async () => { throw new TypeError('payload with secrets') }, e => errs.push(e))).toBeNull()
    expect(records.b).toEqual({ status: 'error', durationMs: expect.any(Number), error: 'TypeError' })
    expect(JSON.stringify(records)).not.toContain('secrets')
    expect(errs).toHaveLength(1)
    expect(await runStep(records, b, 'c', { minMs: 1_000, requires: ['b'] }, async () => 'never', () => {})).toBeNull()
    expect(records.c).toMatchObject({ status: 'skipped_dependency', error: 'requires:b' })
    h.clock += 47_500                                                       // 500 ms left
    let ran = false
    expect(await runStep(records, b, 'd', { minMs: 1_000 }, async () => { ran = true }, () => {})).toBeNull()
    expect(ran).toBe(false)
    expect(records.d).toMatchObject({ status: 'deferred' })
  })
  it('withTimeout rejects a stalled read with GatewayTimeoutError; readTimeoutMs never outlives the deadline', async () => {
    vi.restoreAllMocks()
    await expect(withTimeout(new Promise(() => {}), 20, 'x')).rejects.toBeInstanceOf(GatewayTimeoutError)
    await expect(withTimeout(Promise.resolve(7), 1_000, 'x')).resolves.toBe(7)
    expect(readTimeoutMs(8_000, null, 0)).toBe(8_000)
    expect(readTimeoutMs(8_000, 3_000, 0)).toBe(3_000)
    expect(readTimeoutMs(8_000, 10, 0)).toBe(250)                         // floor
  })
})

describe('captureCandidateDue (fairness)', async () => {
  vi.doMock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
  const { captureCandidateDue, CAPTURE_RECHECK_MS } = await vi.importActual<typeof import('@/lib/payments/registrationReconciliation')>('@/lib/payments/registrationReconciliation')
  const NOW = 10 * 86_400_000
  const c = (createdAgoH: number, last: { agoMs: number; state: string; reason?: string } | null) => ({
    createdAtMs: NOW - createdAgoH * 3_600_000,
    lastCheck: last ? { lastCheckedAtMs: NOW - last.agoMs, paymentState: last.state, reason: last.reason ?? null } : null,
  })
  it('never checked ⇒ due', () => { expect(captureCandidateDue(c(3, null), NOW)).toBe(true) })
  it('an abandoned checkout (no matching payment) waits CAPTURE_RECHECK_MS before its next check', () => {
    expect(captureCandidateDue(c(3, { agoMs: 60_000, state: 'not_captured' }), NOW)).toBe(false)
    expect(captureCandidateDue(c(3, { agoMs: CAPTURE_RECHECK_MS, state: 'not_captured' }), NOW)).toBe(true)
  })
  it('…but is ALWAYS due within 2 h of leaving the 24 h window', () => {
    expect(captureCandidateDue(c(22.5, { agoMs: 60_000, state: 'not_captured' }), NOW)).toBe(true)
  })
  it('money possibly in flight is never backed off: unreachable / timed out, authorized, captured-but-held', () => {
    expect(captureCandidateDue(c(3, { agoMs: 60_000, state: 'unverified', reason: 'razorpay_unreachable' }), NOW)).toBe(true)
    expect(captureCandidateDue(c(3, { agoMs: 60_000, state: 'unverified', reason: 'authorized_not_captured' }), NOW)).toBe(true)
    expect(captureCandidateDue(c(3, { agoMs: 60_000, state: 'captured' }), NOW)).toBe(true)
  })
})

describe('the cron route', () => {
  it('runs every step in order, records a start marker FIRST and a per-step execution record LAST', async () => {
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(ALL)
    expect(h.metrics[0].kind).toBe('start')
    const exec = h.metrics[h.metrics.length - 1]
    expect(exec.kind).toBe('exec')
    expect(exec.input).toMatchObject({ ok: true, info: { overall: 'ok', budgetExhausted: false } })
    const info = exec.input!.info as { steps: Record<string, StepRecord> }
    expect(Object.keys(info.steps)).toEqual(ALL)
    expect(Object.values(info.steps).every(s => s.status === 'ok')).toBe(true)
  })

  it('a failing capture sweep does not skip anything after it; the failure is reported (name only) and recorded ok:false', async () => {
    h.throws.add('captureSweep')
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(ALL)
    expect(r.body.captureSweep).toEqual({ status: 'error', error: 'Error' })
    expect(JSON.stringify(r.body)).not.toContain('SECRET')
    const exec = h.metrics.find(m => m.kind === 'exec')!
    expect(exec.input).toMatchObject({ ok: false, info: { overall: 'degraded' } })
    expect(JSON.stringify(exec.input)).not.toContain('SECRET')
  })

  it('a failing FULL-refund finalizer never skips the PARTIAL-refund recovery', async () => {
    h.throws.add('refundFinalizer')
    const r = await runCron()
    expect(h.calls).toContain('partialRefundFinalizer')
    expect(r.body.steps.partialRefundFinalizer.status).toBe('ok')
  })

  it('a dependent step does not run when its prerequisite failed: no hold closure without the reversals', async () => {
    h.throws.add('reversals')
    const r = await runCron()
    expect(h.calls).not.toContain('holdClosures')
    expect(r.body.steps.holdClosures).toMatchObject({ status: 'skipped_dependency', error: 'requires:reversals' })
    expect(h.calls).toEqual(ALL.filter(s => s !== 'holdClosures'))       // everything independent still ran
  })

  it('OVERALL budget exhausted: nothing new STARTS past the deadline; the rest is deferred (not failed) and recorded', async () => {
    h.takes.captureSweep = 47_600                                           // the sweep consumed almost the whole run
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(['captureSweep'])
    for (const s of ALL.slice(1)) expect(r.body.steps[s].status, s).toBe('deferred')
    expect(r.body.budgetExhausted).toBe(true)
    const exec = h.metrics.find(m => m.kind === 'exec')!
    expect(exec.input).toMatchObject({ ok: true, info: { overall: 'ok_deferred', budgetExhausted: true } })
  })

  it('each step gets only what is LEFT: the capture sweep ≤ 20 s, the partial-refund pass only the remainder after the full one', async () => {
    h.takes.captureSweep = 30_000                                            // 18 s left after it
    h.takes.refundFinalizer = 10_000                                         //  ≈ 8 s left (minus the cheap drains) after it
    await runCron()
    const sweepOpts = (h.args.captureSweep as [number, { deadlineAtMs: number }])[1]
    expect(sweepOpts.deadlineAtMs - 1_000_000).toBe(20_000)                 // its cap, from the start
    const full = (h.args.refundFinalizer as [{ budgetMs: number }])[0].budgetMs
    const partial = (h.args.partialRefundFinalizer as [{ budgetMs: number }])[0].budgetMs
    expect(full).toBe(12_000)                                               // its cap (18 s were left)
    expect(partial).toBe(8_000)                                             // only what the full pass left: 48 − 30 − 10
    const strandedOpts = (h.args.strandedCaptures as [number, number, { deadlineAtMs: number }])[2]
    expect(strandedOpts.deadlineAtMs).toBeLessThanOrEqual(1_000_000 + 48_000)
  })

  it('a monitoring failure never hides the run\'s result: the response still reports every step', async () => {
    h.execThrows = true; h.startThrows = true; h.throws.add('ledgerSweep')
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(ALL)
    expect(r.body.ledgerSweep).toEqual({ status: 'error', error: 'Error' })
    expect(r.body.overall).toBe('degraded')
  })

  it('repeated runs are independent and identical (no state carried between invocations)', async () => {
    const a = await runCron(); h.calls = []
    const b = await runCron()
    expect(b.body.steps && Object.keys(b.body.steps)).toEqual(Object.keys(a.body.steps))
    expect(h.calls).toEqual(ALL)
  })

  // PHASE 1 — EMAIL-REL-2's event-update notice drain, integrated as a budgeted step between the event-cancellation
  // drain and the refund mirror (still the LAST step), and never at the mirror's expense.
  const noticeBudget = () => (h.args.eventUpdateNotices as [{ budgetMs: number }])[0].budgetMs
  const mirrorBudget = () => (h.args.refundMirror as [{ budgetMs: number }])[0].budgetMs
  it('event-update notices run after the event-cancellation drain and before the refund mirror, which stays LAST', async () => {
    await runCron()
    expect(h.calls.indexOf('eventUpdateNotices')).toBe(h.calls.indexOf('eventCancellations') + 1)
    expect(h.calls[h.calls.length - 1]).toBe('refundMirror')
    expect(noticeBudget()).toBe(10_000)                                     // its original cap on a fresh run
  })
  it('with less than its minimum + the mirror reserve left (8 s), the notice drain is DEFERRED and the mirror still runs', async () => {
    h.takes.eventCancellations = 40_001                                     // 7.999 s left
    const r = await runCron()
    expect(h.calls).not.toContain('eventUpdateNotices')
    expect(r.body.steps.eventUpdateNotices.status).toBe('deferred')
    expect(r.body.steps.refundMirror.status).toBe('ok')
    expect(mirrorBudget()).toBe(7_999)
  })
  it('with room, the notice drain gets only what is left minus the 6 s reserve — even a full page overrun leaves the mirror its minimum', async () => {
    h.takes.eventCancellations = 36_000                                     // 12 s left
    h.takes.eventUpdateNotices = 11_000                                     // its 6 s share + a 5 s page overrun
    const r = await runCron()
    expect(noticeBudget()).toBe(6_000)
    expect(r.body.steps.refundMirror.status).toBe('ok')
    expect(mirrorBudget()).toBe(1_000)
  })
  it('a failing notice drain is isolated: the refund mirror still runs; the run is degraded, not failed', async () => {
    h.throws.add('eventUpdateNotices')
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(h.calls).toEqual(ALL)
    expect(r.body.eventUpdateNotices).toEqual({ status: 'error', error: 'Error' })
    expect(r.body.steps.refundMirror.status).toBe('ok')
    expect(r.body.overall).toBe('degraded')
  })
})
