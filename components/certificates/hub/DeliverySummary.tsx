'use client'

// What the event's certificates add up to on email and WhatsApp. Counted on the server from the same per-channel states
// the recipient list shows, so the two always agree. Reading it sends nothing.

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { CHANNEL_LABEL, DELIVERY_CHANNELS, OVERALL_DELIVERY_LABEL, type DeliverySummary, type OverallDelivery } from '@/lib/certificates/delivery'
import { num } from './DeliverDialog'
import type { CertApi } from './api'

const ORDER: OverallDelivery[] = ['sent', 'partly_sent', 'not_sent', 'failed', 'unconfirmed']
const TONE: Record<OverallDelivery, string> = {
  sent: 'text-emerald-700', partly_sent: 'text-amber-700', not_sent: 'text-foreground', failed: 'text-red-600', unconfirmed: 'text-amber-700',
}
const HINT: Record<OverallDelivery, string> = {
  sent:        'Reached on every channel tried',
  partly_sent: 'One channel reached them, the other did not',
  not_sent:    'Nothing sent on any channel',
  failed:      'Tried, and nothing arrived',
  unconfirmed: 'Sending now, or sent without confirmation',
}

export function DeliverySummaryView({ api, refresh = 0 }: { api: CertApi; refresh?: number }) {
  const [summary, setSummary] = useState<DeliverySummary | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let live = true
    api.getDeliverySummary()
      .then(r => { if (live) { setSummary(r.summary); setFailed(false) } })
      .catch(() => { if (live) setFailed(true) })
    return () => { live = false }
  }, [api, refresh])

  if (!summary) {
    return failed
      ? <p className="text-[13px] text-muted-foreground">The delivery summary could not be loaded. Each recipient’s own status is in the list.</p>
      : <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Counting deliveries…</p>
  }
  return (
    <div className="space-y-3" data-testid="delivery-summary">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-5">
        {ORDER.map(k => (
          <div key={k}>
            <dt className="text-[12.5px] text-muted-foreground">{OVERALL_DELIVERY_LABEL[k]}</dt>
            <dd className={cn('mt-0.5 text-[22px] font-semibold leading-tight tabular-nums', summary.overall[k] ? TONE[k] : 'text-muted-foreground')}>{num(summary.overall[k])}</dd>
            <dd className="text-[11.5px] leading-snug text-muted-foreground">{HINT[k]}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-0.5 text-[12.5px] text-muted-foreground">
        {DELIVERY_CHANNELS.map(channel => {
          const o = summary[channel]
          return (
            <p key={channel}>
              <span className="font-medium text-foreground">{CHANNEL_LABEL[channel]}:</span> {num(o.sent)} sent · {num(o.failed)} failed · {num(o.unconfirmed)} not confirmed · {num(o.not_sent)} not sent
            </p>
          )
        })}
        <p>Of {num(summary.certificates)} valid certificates{summary.truncated ? ' (the newest 50,000)' : ''}. Revoked and replaced certificates are not delivered.</p>
      </div>
    </div>
  )
}
