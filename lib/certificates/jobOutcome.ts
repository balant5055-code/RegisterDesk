// What a certificate run achieved, in words. PURE, client-safe.
//
// The job engine's `completed` only means "every registration was looked at". Whether certificates were made is a different
// question, and this is the one place that answers it for the organizer.

import { CERTIFICATE_JOB_STATUS_LABELS } from './constants'
import type { CertificateJob } from './types'

export type JobOutcomeTone = 'gray' | 'blue' | 'green' | 'red' | 'amber'

export interface JobOutcome {
  tone:  JobOutcomeTone
  label: string
  /** One line per result that is not zero. Empty for a job from before results were recorded. */
  lines: { label: string; count: number; tone: 'good' | 'neutral' | 'bad' }[]
  /** Credits, as a sentence. null when the job did not record them. */
  credits: string | null
}

const n = (v: number | undefined): number => v ?? 0
const num = (v: number) => v.toLocaleString('en-IN')

export function certificateJobOutcome(job: Pick<CertificateJob, 'status' | 'counts' | 'results' | 'limitToCredits'>): JobOutcome {
  const r = job.results
  const lines: JobOutcome['lines'] = !r ? [] : ([
    { label: 'Newly generated',      count: n(r.created),        tone: 'good' },
    { label: 'Already issued',       count: n(r.alreadyIssued),  tone: 'neutral' },
    { label: 'Already revoked',      count: n(r.alreadyRevoked), tone: 'neutral' },
    { label: 'Not eligible',         count: n(r.notEligible),    tone: 'neutral' },
    { label: 'Not generated — no credits left', count: n(r.noCredits), tone: 'bad' },
    { label: 'Failed',               count: n(r.failed),         tone: 'bad' },
  ] as JobOutcome['lines']).filter(l => l.count > 0)
  const credits = !r ? null : [
    `${num(n(r.created))} credit${n(r.created) === 1 ? '' : 's'} used`,
    ...(n(r.creditsReturned) ? [`${num(n(r.creditsReturned))} returned for failed certificates`] : []),
    ...(r.creditsRemaining !== undefined ? [`${num(r.creditsRemaining)} left when it finished`] : []),
  ].join(' · ')

  const of = (tone: JobOutcomeTone, label: string): JobOutcome => ({ tone, label, lines, credits })
  if (job.status === 'pending' || job.status === 'processing') return of(job.status === 'pending' ? 'gray' : 'blue', CERTIFICATE_JOB_STATUS_LABELS[job.status])
  if (job.status === 'failed')    return of('red', n(r?.created) ? 'Stopped before finishing' : 'Failed')
  if (job.status === 'cancelled') return of('amber', CERTIFICATE_JOB_STATUS_LABELS.cancelled)

  // Completed. Older jobs counted registrations only: failures are still told apart.
  const problems = r ? n(r.failed) + n(r.noCredits) : job.counts.failed
  const made     = r ? n(r.created) : job.counts.succeeded
  if (problems && !made) return of('red', 'No certificates generated')
  if (problems)          return of('amber', job.limitToCredits && !n(r?.failed) ? 'Generated as many as credits allowed' : 'Partly completed')
  if (r && !made)        return of('gray', 'Nothing new to generate')
  return of('green', CERTIFICATE_JOB_STATUS_LABELS.completed)
}

/** The running job's progress, for the panel above the Generate buttons. `available` = the event's credits now (null = unknown). */
export function runningJobRows(
  job: Pick<CertificateJob, 'status' | 'counts' | 'results' | 'stalled'>, available: number | null | undefined,
): [string, string][] {
  const r = job.results ?? {}
  const total = job.counts.total
  const pct = total ? Math.min(100, Math.round((job.counts.processed / total) * 100)) : 0
  return [
    ['Status', job.stalled ? 'On hold — needs attention' : CERTIFICATE_JOB_STATUS_LABELS[job.status]],
    ['Progress', `${pct}%`],
    ['Total selected', num(total)],
    ['Successfully issued', num(n(r.created))],
    ['Failed', num(n(r.failed))],
    ...(n(r.noCredits) ? [['Not generated — no credits left', num(n(r.noCredits))] as [string, string]] : []),
    ['Remaining', num(Math.max(0, total - job.counts.processed))],
    ['Credits consumed', num(n(r.created))],
    ['Current available credits', available === undefined ? 'Checking…' : available === null ? 'Could not be read' : num(available)],
  ]
}

/** One sentence when a run this tab followed has ended. Its label is the outcome's: never "Completed" with failures. */
export function jobFinishedText(job: Pick<CertificateJob, 'status' | 'counts' | 'results' | 'limitToCredits'>): string {
  const o = certificateJobOutcome(job)
  const r = job.results
  if (!r) return `${o.label}.`
  const skipped = n(r.alreadyIssued) + n(r.alreadyRevoked) + n(r.notEligible)
  const parts = [
    `${num(n(r.created))} generated`,
    `${num(skipped)} already issued or skipped`,
    `${num(n(r.failed))} failed`,
    ...(n(r.noCredits) ? [`${num(n(r.noCredits))} not generated because no credits were left`] : []),
  ]
  const money = [
    `${num(n(r.created))} credit${n(r.created) === 1 ? '' : 's'} consumed`,
    ...(n(r.creditsReturned) ? [`${num(n(r.creditsReturned))} returned for failed certificates`] : []),
    ...(r.creditsRemaining !== undefined ? [`${num(r.creditsRemaining)} remaining`] : []),
  ]
  return `${o.label}: ${parts.join(', ')}. ${money.join(', ')}.`
}
