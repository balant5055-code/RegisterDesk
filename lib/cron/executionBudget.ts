// R-B · bounded cron execution. Server-only, framework-free.
//
// A cron invocation is killed by the platform at its maxDuration (60 s): work still running then is lost silently and
// the run's monitoring record is never written. This module gives a cron ONE elapsed-time deadline with a reserve for
// monitoring + the response, and a step runner that:
//   • gives every step its OWN failure boundary (a throw is recorded, the run continues with the next independent step);
//   • skips a step whose prerequisite step did not succeed (dependent work never runs on a failed prerequisite);
//   • starts a step only while enough time is left, and hands it its share of the remaining budget (never more);
//   • records each step's status, duration and deferred count — never an error MESSAGE (it may carry gateway payloads
//     or identifiers): the error NAME only.
// A step that is not started for lack of time is 'deferred' — neither failed nor completed: its records stay due and
// the next run picks them up.

export class GatewayTimeoutError extends Error {
  constructor(label: string, ms: number) { super(`${label} timed out after ${ms} ms`); this.name = 'GatewayTimeoutError' }
}

/** A read that settles within `ms` or rejects with GatewayTimeoutError (the read itself is abandoned, not cancelled). */
export async function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new GatewayTimeoutError(label, ms)), Math.max(0, ms)) })])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The per-read gateway timeout: the read's own ceiling, never past the run's deadline (and never below `floorMs`). */
export function readTimeoutMs(ceilingMs: number, deadlineAtMs: number | null | undefined, nowMs = Date.now(), floorMs = 250): number {
  return deadlineAtMs == null ? ceilingMs : Math.max(floorMs, Math.min(ceilingMs, deadlineAtMs - nowMs))
}

export type StepStatus = 'ok' | 'error' | 'deferred' | 'skipped_dependency'
export interface StepRecord { status: StepStatus; durationMs: number; deferred?: number; error?: string }

export interface CronBudget {
  readonly startedAtMs: number
  /** work must not START after this (the reserve after it is for monitoring + the response) */
  readonly deadlineAtMs: number
  remainingMs(nowMs?: number): number
}

export function cronBudget(totalMs: number, reserveMs: number, nowMs = Date.now()): CronBudget {
  const deadlineAtMs = nowMs + Math.max(0, totalMs - reserveMs)
  return { startedAtMs: nowMs, deadlineAtMs, remainingMs: (n = Date.now()) => Math.max(0, deadlineAtMs - n) }
}

export interface StepOptions {
  /** do not start the step with less than this left (a step that cannot do useful work is deferred instead) */
  minMs: number
  /** the most this step may take of the remaining budget */
  maxMs?: number
  /** steps that must have finished 'ok' first; otherwise this one is 'skipped_dependency' */
  requires?: string[]
}

/**
 * Runs ONE step inside the budget and records it in `records[name]`. Returns the step's result, or null when it threw,
 * was deferred or was skipped. `deferredOf` reads the step's own deferred count from its result (for monitoring).
 */
export async function runStep<T>(
  records: Record<string, StepRecord>, budget: CronBudget, name: string, opts: StepOptions,
  fn: (stepBudget: { budgetMs: number; deadlineAtMs: number }) => Promise<T>,
  onError: (err: unknown) => void,
  deferredOf?: (result: T) => number | undefined,
): Promise<T | null> {
  const t0 = Date.now()
  const unmet = (opts.requires ?? []).filter(r => records[r]?.status !== 'ok')
  // a prerequisite that only ran out of TIME defers this step too (nothing failed — the next run does both); one that
  // FAILED (or was itself skipped) means this step must not run: skipped, and visible as such
  if (unmet.length && unmet.every(r => records[r]?.status === 'deferred')) { records[name] = { status: 'deferred', durationMs: 0 }; return null }
  if (unmet.length) { records[name] = { status: 'skipped_dependency', durationMs: 0, error: `requires:${unmet.join(',')}` }; return null }
  const remaining = budget.remainingMs(t0)
  if (remaining < opts.minMs) { records[name] = { status: 'deferred', durationMs: 0 }; return null }
  const budgetMs = Math.min(remaining, opts.maxMs ?? remaining)
  try {
    const result = await fn({ budgetMs, deadlineAtMs: t0 + budgetMs })
    const deferred = deferredOf?.(result)
    records[name] = { status: 'ok', durationMs: Date.now() - t0, ...(typeof deferred === 'number' ? { deferred } : {}) }
    return result
  } catch (err) {
    records[name] = { status: 'error', durationMs: Date.now() - t0, error: err instanceof Error ? err.name : 'error' }
    onError(err)
    return null
  }
}
