'use client'

// The running (or last) delivery, per channel. The server does the work; this shows it, and lets the organizer stop it.

import { useState } from 'react'
import { ChevronDown, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { CHANNEL_LABEL, DELIVERY_CHANNELS, type DeliveryChannel } from '@/lib/certificates/delivery'
import type { SerializedCertificateEmailJob } from '@/lib/certificates/types'
import { Badge, ErrorBox, btnGhost } from './ui'
import { num } from './DeliverDialog'

export type DeliveryJobRow = SerializedCertificateEmailJob & { startedBy?: string | null }
export const jobActive = (j: Pick<DeliveryJobRow, 'status'> | null | undefined): boolean => j?.status === 'pending' || j?.status === 'processing'

/** Per channel. Deliveries from before the channels were separate only ever sent email. */
export function channelResults(j: DeliveryJobRow): { channel: DeliveryChannel; sent: number; failed: number; unknown: number; skipped: number }[] {
  const r = (j.results ?? {}) as Record<string, number>
  if (!j.channels) return [{ channel: 'email', sent: j.counts?.succeeded ?? 0, failed: j.counts?.failed ?? 0, unknown: j.needsReview ?? 0, skipped: 0 }]
  return DELIVERY_CHANNELS.filter(c => j.channels![c]).map(channel => ({
    channel, sent: r[`${channel}_sent`] ?? 0, failed: r[`${channel}_failed`] ?? 0, unknown: r[`${channel}_unknown`] ?? 0, skipped: r[`${channel}_skipped`] ?? 0,
  }))
}

const STATUS = { pending: ['blue', 'Queued'], processing: ['blue', 'Sending'], completed: ['green', 'Finished'], failed: ['red', 'Stopped'], cancelled: ['gray', 'Stopped by you'] } as const
const when = (iso: string | null | undefined) => iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : ''

function Results({ job }: { job: DeliveryJobRow }) {
  return (
    <ul className="space-y-1 text-[13px]">
      {channelResults(job).map(r => (
        <li key={r.channel} className="flex flex-wrap gap-x-3 gap-y-0.5">
          <span className="w-20 font-medium text-foreground">{CHANNEL_LABEL[r.channel]}</span>
          <span className="tabular-nums text-muted-foreground">
            {num(r.sent)} sent{r.failed ? `, ${num(r.failed)} failed` : ''}{r.unknown ? `, ${num(r.unknown)} unknown` : ''}{r.skipped ? `, ${num(r.skipped)} skipped` : ''}
          </span>
        </li>
      ))}
    </ul>
  )
}

export function DeliveryProgress({ job, past, onStop }: { job: DeliveryJobRow | null; past: DeliveryJobRow[]; onStop: () => Promise<void> }) {
  const [stopping, setStopping] = useState(false)
  const [open, setOpen] = useState(false)
  const active = jobActive(job)
  const total = job?.counts?.total ?? 0, processed = job?.counts?.processed ?? 0
  const older = past.filter(j => j.jobId !== job?.jobId)
  if (!job && !older.length) return null
  return (
    <section aria-label="Delivery progress" className="rounded-xl border border-border bg-card">
      {job && (
        <div className="space-y-3 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-2 text-[14px] font-semibold text-foreground" role="status">
              {active && <Loader2 className="size-4 animate-spin text-primary" aria-hidden />}
              {active ? `Delivering: ${num(processed)} of ${num(total)} recipients` : `Delivery ${job.status === 'completed' ? 'finished' : 'stopped'}`}
            </p>
            {active
              ? <button type="button" className={cn(btnGhost, 'min-h-9')} disabled={stopping} onClick={() => { setStopping(true); void onStop().finally(() => setStopping(false)) }}>{stopping ? 'Stopping…' : 'Stop delivery'}</button>
              : <Badge tone={STATUS[job.status][0]}>{STATUS[job.status][1]}</Badge>}
          </div>
          {active && <div className="h-1.5 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${total ? Math.round((processed / total) * 100) : 0}%` }} /></div>}
          <Results job={job} />
          <p className="text-[12px] text-muted-foreground">
            {active ? 'It runs on the server: you can close this page.' : [when(job.completedAt ?? job.createdAt), job.startedBy && `started by ${job.startedBy}`].filter(Boolean).join(', ')}
          </p>
          {job.error && <ErrorBox message={job.error} />}
        </div>
      )}
      {older.length > 0 && (
        <div className={cn(job && 'border-t border-border')}>
          <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className="flex min-h-11 w-full items-center justify-between px-4 text-[13px] font-medium text-foreground">
            Earlier deliveries ({num(older.length)}) <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden />
          </button>
          {open && (
            <ol className="divide-y divide-border border-t border-border">
              {older.map(j => (
                <li key={j.jobId} className="space-y-1.5 px-4 py-3">
                  <p className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted-foreground"><span>{[when(j.createdAt), j.startedBy && `by ${j.startedBy}`].filter(Boolean).join(', ')}</span><Badge tone={STATUS[j.status][0]}>{STATUS[j.status][1]}</Badge></p>
                  <Results job={j} />
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </section>
  )
}
