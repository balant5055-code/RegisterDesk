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
