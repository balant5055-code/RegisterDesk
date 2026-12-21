'use client'

// WhatsApp notification preferences for ONE event. Shown in the Communication Center (the event chosen in the header)
// and on the event's own Communications tab. Each switch saves by itself through
// PUT /api/organizer/events/[eventId]/whatsapp-preferences; what the server answers is what is shown. The server is the
// authority: every sender checks the same stored choice (lib/whatsapp/notificationPreferences).

// Links here never prefetch: they can point at the page they are on, where a prefetch makes the router drop later
// navigations (tests/unit/communicationSamePageLinks).

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { CalendarDays, Info, Loader2 } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { EmptyState } from '@/components/ui'
import { useEventContext } from '@/components/dashboard/EventContextProvider'
import type { WhatsAppCategory } from '@/lib/whatsapp/notificationPreferences'
import type { WhatsAppPreferencesResponse } from '@/app/api/organizer/events/[eventId]/whatsapp-preferences/route'
import { PreferenceSwitch } from './PreferenceSwitch'
import { TicketBranding } from './TicketBranding'

const CARD = 'rounded-surface border border-border bg-card'

const GROUPS: { title: string; hint?: string; items: { key: WhatsAppCategory; label: string; description: string }[] }[] = [
  {
    title: 'Bookings and tickets',
    items: [
      { key: 'freeConfirmation',     label: 'Free booking confirmation', description: 'When a free booking is confirmed.' },
      { key: 'paidConfirmation',     label: 'Paid booking confirmation', description: 'When a booking is paid for.' },
      { key: 'approvalConfirmation', label: 'Approval confirmation',     description: 'When you approve a booking.' },
      { key: 'qrTicket',             label: 'QR ticket',                 description: 'Puts the entry QR in the confirmation message, so it uses one message, not two. If a confirmation above is off and this is on, the attendee gets the QR ticket only.' },
      { key: 'teamMemberQr',         label: 'Team member QR tickets',    description: 'Sends every other member of a team booking their own QR. Uses one message per member.' },
    ],
  },
  {
    title: 'Certificates',
    items: [{ key: 'certificateReady', label: 'Certificate ready', description: 'When you deliver certificates from the event’s certificate Recipients, with a link to the certificate page. Generating certificates sends nothing.' }],
  },
  {
    title: 'Event cancellation',
    items: [{ key: 'eventCancellation', label: 'Event cancelled', description: 'If you cancel this event. The cancellation email is always sent.' }],
  },
  {
    title: 'Broadcasts you send',
    hint: 'When a type is off, no one on your team can send it for this event. Scheduled broadcasts of that type won’t go out.',
    items: [
      { key: 'broadcastEventUpdate',   label: 'Event updates',            description: 'The event update template.' },
      { key: 'broadcastKitCollection', label: 'Kit collection',           description: 'Where and when to collect the kit.' },
      { key: 'broadcastEventLocation', label: 'Event location',           description: 'Venue, time and map link.' },
      { key: 'broadcastCertificate',   label: 'Certificate announcement', description: 'A broadcast with the certificate page link. Separate from the “Certificate ready” message.' },
      { key: 'broadcastCustom',        label: 'Your own templates',       description: 'Templates you created and had approved.' },
    ],
  },
]

const NOT_AVAILABLE = 'Not available yet: RegisterDesk hasn’t turned this on. Your choice is kept for when it is.'

/** Why a switch has no effect, or cannot be turned on, right now. */
export function preferenceNote(key: WhatsAppCategory, p: WhatsAppPreferencesResponse): string | undefined {
  if (key === 'qrTicket' && !p.platform.qrTicket) return `${NOT_AVAILABLE} Until then, a confirmation that is off above sends nothing on WhatsApp.`
  if (key === 'teamMemberQr' && !p.platform.teamMemberQr) return NOT_AVAILABLE
  if (key === 'eventCancellation') {
    if (p.cancelled && !p.categories.eventCancellation) return 'This event is already cancelled, so this can’t be turned on now.'
    if (!p.platform.eventCancellation) return NOT_AVAILABLE
  }
  return undefined
}

async function request(eventId: string, init?: { method: 'PUT'; body: string }): Promise<WhatsAppPreferencesResponse> {
  const token = await auth.currentUser?.getIdToken()
  const res = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/whatsapp-preferences`, {
    ...init, cache: 'no-store',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init ? { 'Content-Type': 'application/json' } : {}) },
  })
  const body = await res.json().catch(() => null) as (WhatsAppPreferencesResponse & { error?: string }) | null
  if (!res.ok || !body?.categories) throw new Error(body?.error ?? 'WhatsApp preferences could not be loaded. Try again.')
  return body
}

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; data: WhatsAppPreferencesResponse }

/** Mount with key={eventId}: one instance never shows another event's answers. */
export function WhatsAppPreferences({ eventId }: { eventId: string }) {
  const [state, setState]   = useState<State>({ kind: 'loading' })
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(() => request(eventId)
    .then(data => setState({ kind: 'ready', data }))
    .catch((e: Error) => setState({ kind: 'error', message: e.message })), [eventId])
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t) }, [load])

  async function change(key: WhatsAppCategory, label: string, next: boolean) {
    if (saving) return                                   // one at a time; the switch is not disabled, so it keeps keyboard focus
    setSaving(true); setNotice(null)
    try {
      setState({ kind: 'ready', data: await request(eventId, { method: 'PUT', body: JSON.stringify({ categories: { [key]: next } }) }) })
      setNotice({ ok: true, text: `Saved: ${label} is ${next ? 'on' : 'off'}.` })
    } catch (e) {
      setNotice({ ok: false, text: `Not saved. ${e instanceof Error ? e.message : 'Try again.'}` })
    } finally { setSaving(false) }
  }

  return (
    <section aria-labelledby="wa-prefs-h" className="space-y-4">
      <div>
        <h2 id="wa-prefs-h" className="text-fs-md font-semibold text-foreground">WhatsApp notification preferences</h2>
        <p className="mt-0.5 text-fs-sm leading-relaxed text-muted-foreground">
          Choose which WhatsApp messages attendees get for this event. Messages you turn off are not sent and use none of
          your WhatsApp messages. Emails are not affected, and turning a type back on never sends the ones already missed.
        </p>
      </div>

      {state.kind === 'loading' && <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground motion-reduce:animate-none" aria-label="Loading preferences" /></div>}
      {state.kind === 'error' && (
        <div role="alert" className={`${CARD} flex flex-wrap items-center justify-between gap-3 p-4`}>
          <p className="text-fs-sm text-foreground">{state.message}</p>
          <button type="button" onClick={() => { setState({ kind: 'loading' }); void load() }}
            className="inline-flex h-11 items-center rounded-control border border-border px-4 text-fs-sm font-semibold text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
            Try again
          </button>
        </div>
      )}

      {state.kind === 'ready' && (
        <>
          {!(state.data.eventWhatsApp && state.data.platform.whatsapp) && (
            <div className={`${CARD} flex items-start gap-2.5 p-4`}>
              <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <p className="text-fs-sm leading-relaxed text-foreground">
                {state.data.platform.whatsapp
                  ? <>WhatsApp is off for this event, so none of these messages are sent. <Link href={`/dashboard/events/${eventId}?tab=settings`} prefetch={false} className="font-semibold text-[color:var(--primary-text)] underline underline-offset-2">Turn it on under License &amp; Services in the event’s settings</Link>.</>
                  : 'WhatsApp is temporarily switched off by RegisterDesk, so none of these messages are sent. Your choices are kept.'}
              </p>
            </div>
          )}

          {GROUPS.map(g => (
            <div key={g.title} className={`${CARD} px-4 pb-1 pt-4`}>
              <h3 className="text-fs-sm font-semibold text-foreground">{g.title}</h3>
              {g.hint && <p className="mt-0.5 text-fs-sm leading-relaxed text-muted-foreground">{g.hint}</p>}
              <ul className="mt-1 divide-y divide-border">
                {g.items.map(i => {
                  const on = state.data.categories[i.key]
                  return (
                    <PreferenceSwitch key={i.key} label={i.label} description={i.description} note={preferenceNote(i.key, state.data)}
                      checked={on} disabled={i.key === 'eventCancellation' && state.data.cancelled && !on}
                      onChange={next => void change(i.key, i.label, next)} />
                  )
                })}
              </ul>
            </div>
          ))}
        </>
      )}

      {/* Always mounted, so a screen reader announces each result; sticky, so it is seen beside the switch that was used. */}
      <div role="status" className="pointer-events-none sticky bottom-4 flex justify-center">
        {notice && (
          <p className={`pointer-events-auto rounded-control border bg-card px-4 py-2.5 text-fs-sm font-medium shadow-lg ${notice.ok ? 'border-border text-foreground' : 'border-destructive text-destructive'}`}>{notice.text}</p>
        )}
      </div>
    </section>
  )
}

/** Communication Center › WhatsApp preferences: the event chosen in the dashboard header. */
export function WhatsAppPreferencesTab() {
  const { selectedEventId, selectedEvent, loading } = useEventContext()
  return (
    <div className="space-y-4">
      {loading ? null : selectedEventId ? (
        <>
          <p className="text-fs-sm text-muted-foreground">Event: <span className="font-semibold text-foreground">{selectedEvent?.name ?? 'Selected event'}</span></p>
          <WhatsAppPreferences key={selectedEventId} eventId={selectedEventId} />
          <TicketBranding key={`brand-${selectedEventId}`} eventId={selectedEventId} />
        </>
      ) : (
        <EmptyState icon={CalendarDays} title="Choose an event" description="WhatsApp preferences are set for each event. Pick one in the event selector at the top of the page." />
      )}
      <p className="text-fs-sm leading-relaxed text-muted-foreground">
        Looking for alerts sent to you, such as settlements or event reviews? They are in{' '}
        <Link href="/dashboard/settings#whatsapp-alerts" prefetch={false} className="font-semibold text-[color:var(--primary-text)] underline underline-offset-2">Settings › WhatsApp alerts</Link>.
      </p>
    </div>
  )
}
