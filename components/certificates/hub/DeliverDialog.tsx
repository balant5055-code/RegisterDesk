'use client'

// The only way certificates are sent from the hub. Opening it counts (nothing is sent); only its button sends, and only
// what it shows: the server counts again and refuses when the numbers changed.

import { useEffect, useRef, useState } from 'react'
import { Loader2, Mail, MessageCircle, RefreshCw } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { cn } from '@/lib/utils/cn'
import { CHANNEL_LABEL, channelUsable, DELIVERY_CHANNELS, type ChannelPlan, type DeliveryChannel, type DeliveryOptions, type DeliveryPlan } from '@/lib/certificates/delivery'
import type { DeliveryScope } from '@/lib/certificates/deliveryJob'
import type { SerializedCertificateEmailJob } from '@/lib/certificates/types'
import type { DeliveryReviewResponse } from '@/app/api/organizer/events/[eventId]/certificates/delivery/route'
import { ErrorBox, btnGhost, btnPrimary } from './ui'
import { CertApiError, type CertApi } from './api'
import { DELIVER_LATER } from '@/lib/certificates/lifecycleCopy'

export const num = (n: number) => n.toLocaleString('en-IN')
export const plural = (n: number, one: string, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`
const ICON: Record<DeliveryChannel, typeof Mail> = { email: Mail, whatsapp: MessageCircle }

/** Who will not get this channel's message, and why. Pure: exported for the tests. */
export function leftOut(p: ChannelPlan, channel: DeliveryChannel, o: Pick<DeliveryOptions, 'includeUnknown' | 'includeSent'>): string[] {
  const contact = channel === 'email' ? 'a valid email address' : 'a valid WhatsApp number'
  return [
    p.missing ? `${num(p.missing)} without ${contact}` : '',
    p.blocked ? `${num(p.blocked)} who cannot be contacted on ${CHANNEL_LABEL[channel]}` : '',
    p.alreadySent && !o.includeSent ? `${num(p.alreadySent)} already sent` : '',
    p.unknown && !o.includeUnknown ? `${num(p.unknown)} with an unknown earlier outcome` : '',
    p.inProgress ? `${num(p.inProgress)} being sent now` : '',
    p.tooMany ? `${num(p.tooMany)} tried too many times` : '',
  ].filter(Boolean)
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={cn('shrink-0 tabular-nums text-foreground', strong && 'font-semibold')}>{value}</dd>
    </div>
  )
}

export function DeliverDialog({ api, scope, title = 'Deliver certificates', who, onClose, onStarted }: {
  api: CertApi; scope: DeliveryScope; title?: string
  /** For one certificate: whose it is. */
  who?: string
  onClose: () => void; onStarted: (job: SerializedCertificateEmailJob) => void
}) {
  const [options, setOptions] = useState<DeliveryOptions>({ channels: { email: true, whatsapp: true }, includeUnknown: false, includeSent: false })
  const [review, setReview] = useState<DeliveryReviewResponse | null>(null)
  const [counting, setCounting] = useState(true)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [again, setAgain] = useState(0)
  // One key for as long as this dialog is open: pressing twice, or again after a lost answer, is the same delivery.
  const [requestKey] = useState(() => crypto.randomUUID())
  // What the dialog was opened for; the list behind it may reload meanwhile.
  const [target] = useState(scope)
  const started = useRef(false)

  useEffect(() => {
    let live = true
    api.reviewDelivery({ scope: target, ...options })
      .then(r => { if (live) setReview(r) })
      .catch(e => { if (live) { setReview(null); setErr(e instanceof Error ? e.message : 'The recipients could not be checked.') } })
      .finally(() => { if (live) setCounting(false) })
    return () => { live = false }
  }, [api, target, options, again])

  const change = (o: Partial<DeliveryOptions>) => { setCounting(true); setErr(null); setOptions(p => ({ ...p, ...o })) }
  const plan: DeliveryPlan | null = review?.plan ?? null
  const channels = review?.channels
  const remaining = channels?.whatsapp.remaining ?? null
  const short = !!plan && plan.whatsapp.toSend > 0 && (remaining === null || plan.whatsapp.toSend > remaining)
  const ready = !!plan && !counting && !busy && plan.messages > 0 && !short
  // Delivery is optional: with no channel ticked, the dialog finishes without sending anything and without asking the server.
  const noChannel = !!channels && !DELIVERY_CHANNELS.some(c => channelUsable(channels[c]) && options.channels[c])
  const earlier = plan ? { failed: plan.email.retries + plan.whatsapp.retries, unknown: plan.email.unknown + plan.whatsapp.unknown, sent: plan.email.alreadySent + plan.whatsapp.alreadySent } : null

  async function confirm() {
    if (!plan || started.current) return
    started.current = true
    setBusy(true); setErr(null)
    try {
      onStarted((await api.startDelivery({ scope: target, ...options, confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey })).job)
    } catch (e) {
      const body = e instanceof CertApiError ? e.body as { plan?: DeliveryPlan } | null : null
      if (body?.plan) { setCounting(true); setAgain(n => n + 1) }   // the numbers moved: show them, and ask again
      setErr(e instanceof Error ? e.message : 'The delivery could not be started. Try again.')
    } finally { started.current = false; setBusy(false) }
  }
  const close = () => { if (!busy) onClose() }

  return (
    <Dialog
      open onClose={close} title={title} closeOnBackdrop={false}
      footer={
        <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
          <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-4')} disabled={busy} onClick={close}>Cancel</button>
          {noChannel && !busy ? (
            <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-9')} data-testid="deliver-finish-without-sending" onClick={close}>Finish without sending</button>
          ) : (
            <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-9')} disabled={!ready} aria-busy={busy} onClick={() => void confirm()}>
              {(busy || counting) && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {busy ? 'Starting…' : counting ? 'Counting…' : plan?.messages ? `Send ${plural(plan.messages, 'message')}` : 'Nothing to send'}
            </button>
          )}
        </div>
      }
    >
      <div className="max-h-[60dvh] space-y-5 overflow-y-auto text-[13px]">
        {who && <p className="font-medium text-foreground">{who}</p>}
        {!plan && !err && <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking recipients and contact details…</p>}
        {plan && channels && (
          <>
            <div className="space-y-2" aria-busy={counting}>
              {DELIVERY_CHANNELS.map(channel => {
                const status = channels[channel], usable = channelUsable(status), Icon = ICON[channel], p = plan[channel]
                const on = usable && options.channels[channel]
                const out = on ? leftOut(p, channel, options) : []
                return (
                  <label key={channel} className={cn('flex items-start gap-3 rounded-xl border border-border px-3.5 py-3', usable ? 'cursor-pointer has-[:checked]:border-primary/40 has-[:checked]:bg-primary/5' : 'bg-muted/30')}>
                    <input type="checkbox" className="mt-1 size-4" checked={on} disabled={!usable || busy}
                      onChange={e => change({ channels: { ...options.channels, [channel]: e.target.checked } })} />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-3">
                        <span className="flex items-center gap-1.5 font-semibold text-foreground"><Icon className="size-4 text-primary" aria-hidden /> {CHANNEL_LABEL[channel]}</span>
                        {on && <span className="shrink-0 tabular-nums font-semibold text-foreground">{num(p.toSend)} to send</span>}
                      </span>
                      <span className="mt-0.5 block leading-relaxed text-muted-foreground">
                        {!status.on ? `${CHANNEL_LABEL[channel]} delivery is switched off for this event.` : status.problem ? status.problem
                          : on ? (out.length ? `Not included: ${out.join(', ')}.` : 'Everyone can be reached.') : 'Not used for this delivery.'}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>

            <dl className="divide-y divide-border border-y border-border">
              <Row label="Eligible recipients" value={`${num(plan.eligible)} of ${num(plan.selected)}`} />
              <Row label="With a valid email address" value={num(plan.email.reachable)} />
              <Row label="With a valid phone number" value={num(plan.whatsapp.reachable)} />
              {plan.email.missing > 0 && <Row label="Missing an email address" value={num(plan.email.missing)} />}
              {plan.whatsapp.missing > 0 && <Row label="Missing a phone number" value={num(plan.whatsapp.missing)} />}
              {plan.ineligible > 0 && <Row label="Cancelled, refunded or no longer registered" value={num(plan.ineligible)} />}
              {plan.notValid > 0 && <Row label="Certificate revoked, replaced or deleted" value={num(plan.notValid)} />}
              {!!earlier?.failed && <Row label="Failed earlier, tried again now" value={num(earlier.failed)} />}
              {plan.whatsapp.toSend > 0 && <Row label="WhatsApp messages used" value={`${num(plan.whatsapp.toSend)}${remaining === null ? '' : ` of ${num(remaining)} left`}`} />}
              <Row label="Messages that will be sent" value={num(plan.messages)} strong />
            </dl>

            {earlier && (earlier.unknown > 0 || earlier.sent > 0) && DELIVERY_CHANNELS.some(c => channelUsable(channels[c]) && options.channels[c]) && (
              <div className="space-y-2.5">
                {earlier.unknown > 0 && (
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={options.includeUnknown} disabled={busy} onChange={e => change({ includeUnknown: e.target.checked })} />
                    <span><span className="font-medium text-foreground">Also send the {plural(earlier.unknown, 'message')} with an unknown outcome</span>
                      <span className="block text-muted-foreground">They may have arrived already, so some people could get the message twice.</span></span>
                  </label>
                )}
                {earlier.sent > 0 && (
                  <label className="flex cursor-pointer items-start gap-2.5">
                    <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={options.includeSent} disabled={busy} onChange={e => change({ includeSent: e.target.checked })} />
                    <span><span className="font-medium text-foreground">Send again to people who already have it</span>
                      <span className="block text-muted-foreground">{plural(earlier.sent, 'message')} sent before.</span></span>
                  </label>
                )}
              </div>
            )}

            {short && <ErrorBox message={remaining === null ? 'Your remaining WhatsApp messages could not be checked. Try again in a moment, or send by email only.' : `This needs ${num(plan.whatsapp.toSend)} WhatsApp messages and ${num(remaining)} are left. Untick WhatsApp, select fewer people, or buy more.`} />}
            {noChannel && <p role="status" data-testid="deliver-no-channel" className="rounded-lg bg-muted/50 px-3 py-2 text-foreground">No email or WhatsApp messages will be sent. {DELIVER_LATER}</p>}
            <p className="text-muted-foreground">Sending does not change the certificates or use certificate credits.</p>
          </>
        )}
      </div>
      {err && (
        <div role="alert" className="mt-4 space-y-2">
          <ErrorBox message={err} />
          {!plan && <button type="button" className={btnGhost} onClick={() => { setErr(null); setCounting(true); setAgain(n => n + 1) }}><RefreshCw className="size-3.5" aria-hidden /> Check again</button>}
        </div>
      )}
    </Dialog>
  )
}
