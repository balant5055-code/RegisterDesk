'use client'

// Phase 5F.3 — this event's CANCELLATION notices (organizer view). Counts only, from GET
// /api/organizer/events/[eventId]/cancellation-notices (workspace-authorized; another organizer's event is not found).
// Shows the event's cancellation-WhatsApp switch, and — once the event is cancelled — how its mandatory emails and
// optional WhatsApp messages went, with the way to recover capacity-skipped WhatsApp messages (add capacity, then retry
// them from the WhatsApp log; the retry re-checks everything server-side). Nothing personal is shown here.
//
// 5F.3.1 — four distinct states: LOADING (a placeholder of the card's footprint), UNAVAILABLE (the request failed —
// never shown as zeros, with "Try again"), ZERO (cancelled, but no notices were created) and the counts.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { BellOff, ArrowUpRight, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { increaseLimitHref } from '@/lib/wallet/purchaseIntent'
import { OTHER_SKIP_EXPLANATION, type NoticeCounts, type WhatsAppNoticeCounts } from '@/lib/notifications/cancellationNoticeStatus'

const CARD = 'rounded-surface border border-border bg-card'
const GHOST_BTN =
  'inline-flex h-9 items-center justify-center gap-1.5 rounded-control border border-border bg-card px-3 ' +
  'text-fs-sm font-semibold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

interface Summary {
  success: boolean; published?: boolean; cancelled?: boolean
  setting?: { eventCancellationWhatsApp: boolean; eventWhatsApp: boolean; platformAvailable: boolean }
  email?: NoticeCounts & { restricted?: number }; whatsapp?: WhatsAppNoticeCounts
}
export type { Summary as CancellationNoticesSummary }
export type CancellationNoticesLoad = { kind: 'loading' } | { kind: 'unavailable' } | { kind: 'hidden' } | { kind: 'ready'; s: Summary }
type Load = CancellationNoticesLoad

function Figure({ label, value, attention }: { label: string; value: number; attention?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-fs-2xs leading-tight text-muted-foreground">{label}</p>
      <p className={cn('text-fs-md font-semibold tabular-nums', attention && value > 0 ? 'text-destructive' : 'text-foreground')}>{value.toLocaleString('en-IN')}</p>
    </div>
  )
}

function Header({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-muted text-muted-foreground" aria-hidden><BellOff className="size-4" /></span>
      <div className="min-w-0 flex-1">
        <h3 id="cancel-notices-h" className="text-fs-sm font-semibold text-foreground">Cancellation notices</h3>
        {children}
      </div>
    </div>
  )
}

export function CancellationNoticesCard({ draftId, token }: { draftId: string; token: string }) {
  const [state, setState] = useState<Load>({ kind: 'loading' })
  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/organizer/events/${encodeURIComponent(draftId)}/cancellation-notices`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      // not this workspace's event (or gone): nothing to show — the page itself handles "not available"
      if (res.status === 404) { setState({ kind: 'hidden' }); return }
      const body = await res.json().catch(() => null) as Summary | null
      if (!res.ok || !body?.success) { setState({ kind: 'unavailable' }); return }
      if (!body.published || !body.setting) { setState({ kind: 'hidden' }); return }
      setState({ kind: 'ready', s: body })
    } catch { setState({ kind: 'unavailable' }) }
  }, [draftId, token])
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t) }, [load])
  // Batch 7.2 (M-3) — resend the FAILED mandatory emails (the same outbox messages; the server re-checks everything)
  const resendFailed = useCallback(async (): Promise<string> => {
    try {
      const res = await fetch(`/api/organizer/events/${encodeURIComponent(draftId)}/cancellation-notices`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      const body = await res.json().catch(() => null) as { success?: boolean; resent?: number; more?: boolean; error?: string } | null
      if (!res.ok || !body?.success) return body?.error ?? 'The emails could not be resent. Try again.'
      void load()
      const n = body.resent ?? 0
      return n === 0 ? 'No failed emails could be resent — they may already be on their way.'
        : `${n.toLocaleString('en-IN')} email${n === 1 ? ' is' : 's are'} being resent.${body.more ? ' More remain — resend again in a moment.' : ''}`
    } catch { return 'The emails could not be resent. Try again.' }
  }, [draftId, token, load])
  return <CancellationNoticesView state={state} draftId={draftId} onRetry={() => { setState({ kind: 'loading' }); void load() }} onResendFailed={resendFailed} />
}

/** 5F.3.1 — the card for ONE load state (pure: what each state shows; the loading above decides which). */
export function CancellationNoticesView({ state, draftId, onRetry, onResendFailed }: { state: Load; draftId: string; onRetry: () => void; onResendFailed?: () => Promise<string> }) {
  const [resending, setResending] = useState(false)
  const [resendNote, setResendNote] = useState<string | null>(null)
  if (state.kind === 'hidden') return null
  if (state.kind === 'loading') {
    return (
      <section className={cn(CARD, 'p-4')} aria-labelledby="cancel-notices-h" aria-busy="true">
        <Header><div className="mt-1.5 animate-pulse space-y-2 motion-reduce:animate-none"><div className="h-3 w-11/12 rounded bg-muted" /><div className="h-3 w-2/3 rounded bg-muted" /></div></Header>
      </section>
    )
  }
  if (state.kind === 'unavailable') {
    return (
      <section className={cn(CARD, 'p-4')} aria-labelledby="cancel-notices-h">
        <Header>
          <div className="mt-0.5 flex flex-wrap items-center gap-2" role="status">
            <p className="text-fs-sm text-muted-foreground">Cancellation notice figures could not be loaded right now. This is not zero — try again.</p>
            <button type="button" onClick={onRetry} className={GHOST_BTN}><RefreshCw className="size-4" aria-hidden />Try again</button>
          </div>
        </Header>
      </section>
    )
  }

  const s = state.s
  const st = s.setting!
  const waLine = !st.eventCancellationWhatsApp ? 'Off — attendees are told by email only.'
    : !st.eventWhatsApp ? 'On, but WhatsApp is off for this event, so none is sent.'
    : !st.platformAvailable ? 'On, but not currently available on RegisterDesk — attendees are told by email.'
    : 'On — attendees with a WhatsApp number are also told on WhatsApp (one prepaid message each).'
  const wa = s.whatsapp, em = s.email
  const stopped = em?.restricted ?? 0   // RD-E360-P5 — not sent while RegisterDesk restricted email for this event
  const zero = !!s.cancelled && (em?.total ?? 0) === 0 && (wa?.total ?? 0) === 0
  return (
    <section className={cn(CARD, 'p-4')} aria-labelledby="cancel-notices-h">
      <Header>
        <p className="mt-0.5 text-fs-sm leading-relaxed text-muted-foreground">
          If this event is cancelled, every registered attendee is emailed. Cancellation notice on WhatsApp: {waLine}
        </p>
      </Header>

      {zero && (
        <p className="mt-3 border-t border-border pt-3 text-fs-sm text-muted-foreground">
          This event is cancelled, and no cancellation notices were created — it had no registrations eligible to be told.
        </p>
      )}

      {s.cancelled && !zero && em && wa && (
        <div className="mt-3 space-y-3 border-t border-border pt-3">
          <div>
            <p className="text-fs-2xs font-semibold uppercase tracking-wider text-muted-foreground">Email</p>
            <div className="mt-1 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Figure label="Sent" value={em.sent} />
              <Figure label="Pending" value={em.pending} />
              <Figure label="Failed" value={em.failed} attention />
              <Figure label="Unconfirmed" value={em.unconfirmed} attention />
            </div>
            {em.failed + stopped > 0 && onResendFailed && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <p className="text-fs-sm text-muted-foreground">
                  {em.failed > 0 && `${em.failed.toLocaleString('en-IN')} cancellation email${em.failed === 1 ? '' : 's'} could not be delivered after repeated attempts. `}
                  {stopped > 0 && `${stopped.toLocaleString('en-IN')} cancellation email${stopped === 1 ? ' was' : 's were'} not sent because RegisterDesk restricted email for this event. They are not sent automatically: resend them once email is allowed again. `}
                  Resending tries them again; emails already delivered are never sent twice.
                </p>
                <button type="button" disabled={resending} className={GHOST_BTN}
                  onClick={async () => { setResending(true); setResendNote(await onResendFailed()); setResending(false) }}>
                  <RefreshCw className={cn('size-4', resending && 'animate-spin motion-reduce:animate-none')} aria-hidden />{stopped > 0 ? 'Resend unsent emails' : 'Resend failed emails'}
                </button>
              </div>
            )}
            {resendNote && <p className="mt-2 text-fs-2xs text-muted-foreground" role="status">{resendNote}</p>}
          </div>
          {wa.total > 0 && (
            <div>
              <p className="text-fs-2xs font-semibold uppercase tracking-wider text-muted-foreground">WhatsApp</p>
              <div className="mt-1 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-8">
                <Figure label="Sent" value={wa.sent} />
                <Figure label="Pending" value={wa.pending} />
                <Figure label="No capacity" value={wa.skippedCapacity} attention />
                <Figure label="Replied STOP" value={wa.skippedStop} />
                <Figure label="Not sent (settings)" value={wa.blockedApproval + wa.blockedPlatform + wa.blockedEvent} />
                <Figure label="Other reasons" value={wa.notApplicable} />
                <Figure label="Failed" value={wa.failed} attention />
                <Figure label="Unconfirmed" value={wa.unconfirmed} />
              </div>
              {wa.notApplicable > 0 && <p className="mt-2 text-fs-2xs text-muted-foreground">{OTHER_SKIP_EXPLANATION}</p>}
              {wa.skippedCapacity > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <p className="text-fs-sm text-muted-foreground">
                    {wa.skippedCapacity.toLocaleString('en-IN')} WhatsApp message{wa.skippedCapacity === 1 ? ' was' : 's were'} not sent because the event had no WhatsApp capacity left. Add capacity, then retry them from the WhatsApp log.
                  </p>
                  <Link href={increaseLimitHref(draftId, 'whatsapp')} className={GHOST_BTN}>Add capacity <ArrowUpRight className="size-4" aria-hidden /></Link>
                  <Link href="/dashboard/communications/whatsapp-logs" className={GHOST_BTN}>WhatsApp log <ArrowUpRight className="size-4" aria-hidden /></Link>
                </div>
              )}
              {wa.unconfirmed > 0 && (
                <p className="mt-2 text-fs-2xs text-muted-foreground">Unconfirmed messages got no definite answer from WhatsApp. They may have arrived, so they are never re-sent.</p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
