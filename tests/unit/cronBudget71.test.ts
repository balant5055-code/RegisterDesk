// Batch 7.1 — cron time budget and operational reliability (unit; every step mocked, a controllable clock).
//   • the registration-reconciliation route: the four drains that ignored the budget now receive a deadline and a cap;
//     the event-cancellation drain leaves the refund mirror its reserve; a slow step can no longer consume the time of
//     the steps after it; the order, the 60 s budget, the 12 s reserve and the event-update deferral are unchanged;
//   • the recovery workflow: operator alerts run in their own job, after every endpoint, however the first job ended;
//   • the media-credit route: ONE 45 s envelope shared by the paid-notice recovery (≤ 8 s) and the reconciliation.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({
  clock: 1_000_000,
  calls: [] as string[],
  args: {} as Record<string, unknown[]>,
  throws: new Set<string>(),
  takes: {} as Record<string, number>,
  results: {} as Record<string, Record<string, unknown>>,
  metrics: [] as Array<Record<string, unknown>>,
  // media-credit route
  mc: { noticeTakes: 0, reconTakes: 0, noticeArgs: null as unknown, reconArgs: null as unknown, creditsEnabled: true, noticeThrows: false },
}))
const step = (name: string) => async (...args: unknown[]) => {
  h.calls.push(name); h.args[name] = args
  h.clock += h.takes[name] ?? 0
  if (h.throws.has(name)) throw new Error(`simulated ${name} failure`)
  return { name, deferredForNextRun: 0, ...(h.results[name] ?? {}) }
}
vi.mock('@/lib/cron/auth', () => ({ isAuthorizedCron: () => true, cronUnauthorized: () => new Response('no', { status: 401 }) }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => undefined, captureError: () => undefined, flushMonitoring: async () => undefined }))
vi.mock('@/lib/monitoring/cronMetrics', () => ({
  recordCronStart: async () => undefined,
  recordCronExecution: async (_n: string, input: Record<string, unknown>) => { h.metrics.push(input) },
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
vi.mock('@/features/media-credits/services/refundNotifications', () => ({
  recoverMissingPaidNotices: async (opts: unknown) => {
    h.mc.noticeArgs = opts; h.clock += h.mc.noticeTakes
    if (h.mc.noticeThrows) throw new Error('notices down')
    return { scanned: 0, existing: 0, enqueued: 0, duplicates: 0, failed: 0, pages: 1, headPages: 0, complete: true, stoppedOnFailure: false, cycle: 0, cursorAdvanced: false }
  },
}))
vi.mock('@/features/media-credits/services/reconciliation', () => ({
  runReconciliation: async (opts: unknown) => {
    h.mc.reconArgs = opts; h.clock += h.mc.reconTakes
    return { grants: { resolved: 0, scanned: 0 }, refundsAwaitingManualPayout: 0, orphans: { unrecordedPaidPurchases: [], stuckRefunds: [] } }
  },
}))
vi.mock('@/features/media-credits/services', () => ({ getCreditPolicy: async () => ({ creditsEnabled: h.mc.creditsEnabled }) }))

const ALL = ['captureSweep', 'credits', 'reversals', 'holdClosures', 'refundFinalizer', 'partialRefundFinalizer', 'ledgerSweep', 'strandedCaptures', 'eventCancellations', 'eventUpdateNotices', 'refundMirror']
const START = 1_000_000
const RUN_DEADLINE = START + 48_000                                                 // 60 s budget − 12 s reserve

beforeEach(() => {
  h.clock = START; h.calls = []; h.args = {}; h.throws = new Set(); h.takes = {}; h.results = {}; h.metrics = []
  h.mc = { noticeTakes: 0, reconTakes: 0, noticeArgs: null, reconArgs: null, creditsEnabled: true, noticeThrows: false }
  vi.spyOn(Date, 'now').mockImplementation(() => h.clock)
})
afterEach(() => { vi.restoreAllMocks() })

type Body = Record<string, unknown> & { steps: Record<string, { status: string; durationMs: number; deferred?: number }>; overall: string; budgetExhausted: boolean }
async function runCron() {
  const { GET } = await import('@/app/api/cron/registration-reconciliation/route')
  const r = await GET(new NextRequest('http://x/api/cron/registration-reconciliation'))
  return { status: r.status, body: await r.json() as Body }
}
/** The deadline a drain was handed (its last argument: `{ deadlineAtMs }`). */
const deadlineOf = (name: string) => (h.args[name].at(-1) as { deadlineAtMs: number }).deadlineAtMs
const budgetOf = (name: string) => (h.args[name][0] as { budgetMs: number }).budgetMs
/** When a step started on the fake clock: the sum of what the steps before it took. */
const startOf = (name: string) => START + ALL.slice(0, ALL.indexOf(name)).filter(s => h.calls.includes(s)).reduce((t, s) => t + (h.takes[s] ?? 0), 0)

describe('Batch 7.1 · M-5 — every drain respects the shared budget', () => {
  it('the four drains that ignored the budget now receive a deadline, capped (credits 8 s, reversals 6 s, hold closures 4 s, ledger sweep 6 s)', async () => {
    await runCron()
    expect(deadlineOf('credits') - startOf('credits')).toBe(8_000)
    expect(deadlineOf('reversals') - startOf('reversals')).toBe(6_000)
    expect(deadlineOf('holdClosures') - startOf('holdClosures')).toBe(4_000)
    expect(deadlineOf('ledgerSweep') - startOf('ledgerSweep')).toBe(6_000)
    expect((h.args.credits as unknown[])[0]).toBe(100)                             // batch sizes unchanged
    expect((h.args.ledgerSweep as unknown[])[0]).toBe(500)
  })

  it('10 · a slow drain cannot consume the time of the steps after it: a credit backlog that uses its whole share still leaves the finalizers theirs', async () => {
    h.takes.credits = 8_000                                                          // the drain honoured its deadline: its full share
    const r = await runCron()
    expect(r.body.steps.credits.status).toBe('ok')
    expect(budgetOf('refundFinalizer')).toBe(12_000)
    expect(budgetOf('partialRefundFinalizer')).toBe(12_000)
    expect(h.calls).toEqual(ALL)
    expect(r.body.steps.refundMirror.status).toBe('ok')
  })

  it('10 · no step is ever handed time past the run deadline — the 12 s reserve for monitoring and the response is never spent', async () => {
    h.takes = { captureSweep: 19_000, credits: 7_000, reversals: 5_000, refundFinalizer: 9_000, eventCancellations: 4_000 }
    await runCron()
    for (const s of h.calls) {
      const a = h.args[s].at(-1) as { deadlineAtMs?: number; budgetMs?: number } | undefined
      const end = a && typeof a === 'object' && 'deadlineAtMs' in a ? a.deadlineAtMs! : a && typeof a === 'object' && 'budgetMs' in a ? startOf(s) + a.budgetMs! : null
      if (end !== null) expect(end, s).toBeLessThanOrEqual(RUN_DEADLINE)
    }
  })

  it('a drain stopped by its deadline is reported as deferred work (ok_deferred), not as a failure', async () => {
    h.results.credits = { deferredForNextRun: 37, stoppedByDeadline: true }
    const r = await runCron()
    expect(r.status).toBe(200)
    expect(r.body.steps.credits).toMatchObject({ status: 'ok', deferred: 37 })
    expect(r.body.overall).toBe('ok_deferred')
    expect(r.body.budgetExhausted).toBe(true)
    expect(h.metrics.at(-1)).toMatchObject({ ok: true, info: { overall: 'ok_deferred' } })
  })

  it('the order, the 60 s budget and the 12 s reserve are unchanged', async () => {
    const r = await runCron()
    expect(h.calls).toEqual(ALL)
    expect(h.metrics.at(-1)).toMatchObject({ info: { deadlineMs: 48_000 } })
    expect(r.body.overall).toBe('ok')
    const src = readFileSync(resolve(process.cwd(), 'app/api/cron/registration-reconciliation/route.ts'), 'utf8')
    expect(src).toContain('const RUN_BUDGET_MS = 60_000')
    expect(src).toContain('const RESERVE_MS = 12_000')
    expect(src).toContain('export const maxDuration = 60')
  })
})

describe('Batch 7.1 · H-2 — the event-cancellation drain leaves the refund mirror its reserve', () => {
  it('on a fresh run it gets its original 20 s cap', async () => {
    await runCron()
    expect(budgetOf('eventCancellations')).toBe(20_000)
    expect(budgetOf('eventUpdateNotices')).toBe(10_000)                               // the notice drain's share is unchanged
  })

  it('10 · late in the run it gets what is left MINUS 3 s, so a cancellation backlog never starves the refund mirror', async () => {
    h.takes = { captureSweep: 20_000, credits: 8_000, reversals: 5_000 }               // 15 s left when it starts
    h.takes.eventCancellations = 12_000                                              // it used its whole (reserved-down) share
    const r = await runCron()
    expect(budgetOf('eventCancellations')).toBe(12_000)
    expect(r.body.steps.eventUpdateNotices.status).toBe('deferred')                  // < 8 s left: deferred, exactly as before
    expect(r.body.steps.refundMirror.status).toBe('ok')
    expect(budgetOf('refundMirror')).toBe(3_000)
  })

  it('with less than its 2 s + the 3 s reserve left it is deferred (safe: the release job refuses that event until done) and the mirror runs', async () => {
    h.takes = { captureSweep: 20_000, credits: 8_000, reversals: 6_000, holdClosures: 4_000, refundFinalizer: 5_500 }   // 4.5 s left
    const r = await runCron()
    expect(r.body.steps.eventCancellations.status).toBe('deferred')
    expect(r.body.steps.refundMirror.status).toBe('ok')
    expect(r.body.overall).toBe('ok_deferred')
  })

  it('its deferred count (passes still running) is recorded for monitoring', async () => {
    h.results.eventCancellations = { deferredForNextRun: 3, stoppedByBudget: true }
    const r = await runCron()
    expect(r.body.steps.eventCancellations).toMatchObject({ status: 'ok', deferred: 3 })
    expect(r.body.budgetExhausted).toBe(true)
  })
})

describe('Batch 7.1 · 8 — failure of an individual cron step is isolated', () => {
  for (const failing of ['credits', 'ledgerSweep', 'eventCancellations']) {
    it(`a throwing ${failing} step stops nothing after it; the run is degraded (200) and the failure recorded by name`, async () => {
      h.throws.add(failing)
      const r = await runCron()
      expect(r.status).toBe(200)
      expect(h.calls).toEqual(ALL)
      expect(r.body.steps[failing]).toMatchObject({ status: 'error' })
      expect(r.body.steps.refundMirror.status).toBe('ok')
      expect(r.body.overall).toBe('degraded')
      expect(h.metrics.at(-1)).toMatchObject({ ok: false })
    })
  }
})

describe('Batch 7.1 · M-6 / 9 — operator alerts run after an earlier step fails', () => {
  const wf = readFileSync(resolve(process.cwd(), '.github/workflows/cron-recovery.yml'), 'utf8').replace(/\r\n/g, '\n')
  const jobBlock = (name: string) => {
    const start = wf.indexOf(`\n  ${name}:\n`)
    const next = wf.slice(start + 1).search(/\n  [a-z][\w-]*:\n/)
    return next < 0 ? wf.slice(start) : wf.slice(start, start + 1 + next)
  }
  it('ops-alerts lives in its own job that needs the recovery job and runs ALWAYS (failure, cancellation, timeout)', () => {
    const alerts = jobBlock('alerts')
    expect(alerts).toMatch(/\n    needs: run\n/)
    expect(alerts).toMatch(/\n    if: \$\{\{ always\(\) \}\}\n/)
    expect(alerts).toMatch(/\n    timeout-minutes: 5\n/)
    expect(alerts).toContain('/api/cron/ops-alerts')
    expect(alerts).toContain('CRON_SECRET: ${{ secrets.CRON_SECRET }}')
  })
  it('the recovery job no longer calls ops-alerts, keeps its 10-minute timeout, and every endpoint is called exactly once', () => {
    const run = jobBlock('run')
    expect(run).not.toContain('/api/cron/ops-alerts')
    expect(run).toMatch(/\n    timeout-minutes: 10\n/)
    const endpoints = [...wf.matchAll(/\/api\/cron\/([a-z-]+)/g)].map(m => m[1])
    expect(new Set(endpoints).size).toBe(endpoints.length)
    expect(endpoints.at(-1)).toBe('ops-alerts')                                       // still after every endpoint
  })
  it('the schedule and serialization are unchanged', () => {
    expect(wf).toContain("- cron: '*/10 * * * *'")
    expect(wf).toMatch(/concurrency:\n  group: cron-recovery\n  cancel-in-progress: false/)
  })
})

describe('Batch 7.1 · M-7 — the media-credit cron shares ONE 45 s envelope', () => {
  async function runMc() {
    const { POST } = await import('@/app/api/cron/media-credit-reconciliation/route')
    const r = await POST(new NextRequest('http://x/api/cron/media-credit-reconciliation', { method: 'POST' }))
    return { status: r.status, body: await r.json() as Record<string, unknown> }
  }
  it('the paid-notice recovery gets a deadline of 8 s; the reconciliation gets what is LEFT of 45 s', async () => {
    h.mc.noticeTakes = 6_000
    const r = await runMc()
    expect(r.status).toBe(200)
    expect(h.mc.noticeArgs).toEqual({ deadlineAtMs: START + 8_000 })
    expect(h.mc.reconArgs).toEqual({ limit: 100, budgetMs: 39_000 })
  })
  it('on a quick notice pass the reconciliation keeps (almost) its whole 45 s', async () => {
    await runMc()
    expect(h.mc.reconArgs).toEqual({ limit: 100, budgetMs: 45_000 })
  })
  it('if the notice pass overran so far that < 5 s is left, the reconciliation is deferred (not failed) and the run still reports', async () => {
    h.mc.noticeTakes = 41_000
    const r = await runMc()
    expect(h.mc.reconArgs).toBeNull()
    expect(r.body).toMatchObject({ deferred: true, reason: 'budget' })
    expect(h.metrics.at(-1)).toMatchObject({ ok: true, detail: expect.stringContaining('deferred:budget') })
  })
  it('a failing notice pass never stops the reconciliation', async () => {
    h.mc.noticeThrows = true
    const r = await runMc()
    expect(r.status).toBe(200)
    expect(h.mc.reconArgs).toEqual({ limit: 100, budgetMs: 45_000 })
  })
})
