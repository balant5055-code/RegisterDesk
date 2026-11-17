// Batch 7.1.1 (F3) — does ops-alerts actually RUN after the recovery job succeeds, fails, times out, or the run is
// cancelled? GitHub Actions cannot be executed here (no runner; nothing may be pushed), so this evaluates the REAL
// .github/workflows/cron-recovery.yml with a small model of GitHub's DOCUMENTED condition semantics:
//
//   • jobs.<id>.needs — "If a job fails or is skipped, all jobs that need it are skipped unless the jobs use a
//     conditional expression that causes the job to continue." A job with no `if` is `success()`.
//   • always() — "returns true, even when canceled"; cancelled() — "true if the workflow was canceled"; failure() —
//     at job level "true if any ancestor job fails", at step level "when any previous step of a job fails".
//   • cancellation — "the server re-evaluates if conditions for all currently running jobs … For jobs that continue to
//     run, the server re-evaluates if conditions for the unfinished steps" — a step with no `if` is `success()`, which is
//     false once the run was cancelled.
//   (docs.github.com: workflow-syntax-for-github-actions, evaluate-expressions-in-workflows-and-actions,
//    workflow-cancellation.)
//
// A model is not an execution: the report says so. The safe sandbox workflow that executes these four cases on a real
// runner is delivered separately (no secrets, no endpoints).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { load } from 'js-yaml'

type Step = { name?: string; if?: string; run?: string; 'continue-on-error'?: boolean }
type Job = { needs?: string | string[]; if?: string; 'timeout-minutes'?: number; steps: Step[] }
type Workflow = { jobs: Record<string, Job> }
type Result = 'success' | 'failure' | 'cancelled' | 'skipped'

const RAW = readFileSync(resolve(process.cwd(), '.github/workflows/cron-recovery.yml'), 'utf8')
const parse = (text: string) => load(text) as Workflow

/** The status-check part of an `if` (the only forms this workflow's job/steps use). */
function evalIf(expr: string | undefined, ctx: { success: boolean; failure: boolean; cancelled: boolean }): boolean {
  const e = (expr ?? 'success()').trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
  const atoms: Record<string, boolean> = { 'always()': true, 'success()': ctx.success, 'failure()': ctx.failure, 'cancelled()': ctx.cancelled }
  if (e in atoms) return atoms[e]
  if (e.startsWith('!') && e.slice(1) in atoms) return !atoms[e.slice(1)]
  throw new Error(`condition not modelled: ${e}`)
}

/**
 * The `alerts` job's fate, given how the recovery job ended. `runCancelled` = the WORKFLOW RUN was cancelled (a person,
 * or a force stop); a job that exceeds timeout-minutes is cancelled on its own (the run is not), and is modelled both
 * as 'cancelled' and as 'failure' so the answer does not depend on which conclusion GitHub records for it.
 */
function simulate(wf: Workflow, recovery: Result, runCancelled: boolean, preflightPasses = true) {
  const job = wf.jobs.alerts
  const needs = ([] as string[]).concat(job.needs ?? [])
  const results = needs.map(() => recovery)
  const jobRuns = evalIf(job.if, {
    success: !runCancelled && results.every(r => r === 'success'),
    failure: results.includes('failure'),
    cancelled: runCancelled,
  })
  const executed: string[] = []
  if (!jobRuns) return { jobRuns, executed }
  let failed = false
  for (const s of job.steps) {
    if (!evalIf(s.if, { success: !failed && !runCancelled, failure: failed, cancelled: runCancelled })) continue
    executed.push(String(s.name))
    if (/^Preflight/.test(String(s.name)) && !preflightPasses && !s['continue-on-error']) failed = true
  }
  return { jobRuns, executed }
}

describe('Batch 7.1.1 · F3 — ops-alerts runs however the recovery job ended (real workflow file, documented semantics)', () => {
  const wf = parse(RAW)

  it('the alerts job depends on the recovery job, with its own timeout and always()', () => {
    expect(wf.jobs.alerts.needs).toBe('run')
    expect(wf.jobs.alerts.if).toBe('${{ always() }}')
    expect(wf.jobs.alerts['timeout-minutes']).toBe(5)
    expect(wf.jobs.run['timeout-minutes']).toBe(10)
    expect(wf.jobs.run.steps.some(s => /\/api\/cron\/ops-alerts/.test(s.run ?? ''))).toBe(false)
  })

  const cases: Array<[string, Result, boolean]> = [
    ['recovery job SUCCEEDED', 'success', false],
    ['recovery job FAILED', 'failure', false],
    ['recovery job TIMED OUT (recorded as cancelled)', 'cancelled', false],
    ['recovery job TIMED OUT (recorded as failure)', 'failure', false],
    ['the workflow RUN was CANCELLED while the recovery job ran', 'cancelled', true],
  ]
  for (const [label, recovery, runCancelled] of cases) {
    it(`${label} → the alerts job starts and ops-alerts is called`, () => {
      expect(simulate(wf, recovery, runCancelled)).toEqual({ jobRuns: true, executed: ['Preflight (secrets present)', 'ops-alerts'] })
    })
  }

  it('secrets missing → the preflight fails and ops-alerts is NOT called (no call with an empty URL / token)', () => {
    for (const [, recovery, runCancelled] of cases) expect(simulate(wf, recovery, runCancelled, false).executed).toEqual(['Preflight (secrets present)'])
  })

  it('the model is not vacuous: the 7.1 file (steps without `if`) skips ops-alerts on a cancelled run; without always() a failed job skips it', () => {
    const v71 = parse(RAW.replace(/\n {8}if: \$\{\{ !failure\(\) \}\}/g, ''))
    expect(simulate(v71, 'cancelled', true)).toEqual({ jobRuns: true, executed: [] })
    expect(simulate(v71, 'failure', false).executed).toEqual(['Preflight (secrets present)', 'ops-alerts'])
    const noAlways = parse(RAW.replace("if: ${{ always() }}", 'if: ${{ success() }}'))
    expect(simulate(noAlways, 'failure', false).jobRuns).toBe(false)
    expect(simulate(noAlways, 'cancelled', false).jobRuns).toBe(false)
  })

  it('ops-alerts finishes inside its job timeout: 3 attempts × 65 s + 2 × 5 s retry delay < 5 minutes', () => {
    const run = wf.jobs.alerts.steps.find(s => s.name === 'ops-alerts')!.run!
    const maxTime = Number(/--max-time (\d+)/.exec(run)![1]), retries = Number(/--retry (\d+)/.exec(run)![1]), delay = Number(/--retry-delay (\d+)/.exec(run)![1])
    expect((retries + 1) * maxTime + retries * delay).toBeLessThan(5 * 60)
  })
})
