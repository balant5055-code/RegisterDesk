'use client'

// "Your branding on tickets" for ONE event: the organizer's logo, name and contact number on the WhatsApp QR ticket and
// on the ticket PDF. Shown under the WhatsApp preferences, and only once RegisterDesk has turned the feature on. Each
// switch saves by itself through PUT /api/organizer/events/[eventId]/ticket-branding, which is the authority.

// Links here never prefetch (see ./WhatsAppPreferences).

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { auth } from '@/lib/firebase/auth'
import type { TicketSurface } from '@/lib/tickets/ticketBranding'
import type { TicketBrandingResponse } from '@/app/api/organizer/events/[eventId]/ticket-branding/route'
import { PreferenceSwitch } from './PreferenceSwitch'

const CARD = 'rounded-surface border border-border bg-card'

const ROWS: { key: TicketSurface; label: string; description: string }[] = [
  { key: 'whatsapp', label: 'WhatsApp QR ticket', description: 'The ticket image sent on WhatsApp. It only changes the design: the QR ticket switches above still decide whether it is sent.' },
  { key: 'pdf',      label: 'PDF ticket',         description: 'The ticket attendees download, including each team member’s own ticket.' },
]

async function request(eventId: string, init?: { method: 'PUT'; body: string }): Promise<TicketBrandingResponse> {
  const token = await auth.currentUser?.getIdToken()
  const res = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/ticket-branding`, {
    ...init, cache: 'no-store',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(init ? { 'Content-Type': 'application/json' } : {}) },
  })
  const body = await res.json().catch(() => null) as (TicketBrandingResponse & { error?: string }) | null
  if (!res.ok || !body?.surfaces) throw new Error(body?.error ?? 'Ticket branding could not be loaded. Try again.')
  return body
}

/** Mount with key={eventId}: one instance never shows another event's answers. */
export function TicketBranding({ eventId }: { eventId: string }) {
  const [data, setData]       = useState<TicketBrandingResponse | null>(null)
  const [error, setError]     = useState<string | null>(null)
  const [saving, setSaving]   = useState(false)
  const [notice, setNotice]   = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(() => request(eventId)
    .then(d => { setData(d); setError(null) })
    .catch((e: Error) => setError(e.message)), [eventId])
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t) }, [load])

  async function change(key: TicketSurface, label: string, next: boolean) {
    if (saving) return                                   // one at a time; the switch is not disabled, so it keeps keyboard focus
    setSaving(true); setNotice(null)
    try {
      setData(await request(eventId, { method: 'PUT', body: JSON.stringify({ surfaces: { [key]: next } }) }))
      setNotice({ ok: true, text: `Saved: your branding is ${next ? 'on' : 'off'} for the ${label}.` })
    } catch (e) {
      setNotice({ ok: false, text: `Not saved. ${e instanceof Error ? e.message : 'Try again.'}` })
    } finally { setSaving(false) }
  }

  // While loading, and while the feature is off for the platform, there is nothing to choose.
  if (!error && !data?.available) return null

  return (
    <section aria-labelledby="ticket-brand-h" className={`${CARD} px-4 pb-1 pt-4`}>
      <h2 id="ticket-brand-h" className="text-fs-md font-semibold text-foreground">Your branding on tickets</h2>
      {error ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3">
          <p className="text-fs-sm text-foreground">{error}</p>
          <button type="button" onClick={() => void load()}
            className="inline-flex h-11 items-center rounded-control border border-border px-4 text-fs-sm font-semibold text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
            Try again
          </button>
        </div>
      ) : data && (
        <>
          <p className="mt-0.5 text-fs-sm leading-relaxed text-muted-foreground">
            Show your logo, organizer name and contact number instead of RegisterDesk’s design. The QR code stays the same,
            so check-in works as before. The contact number is the one on your event page.
          </p>
          {data.problem && (
            <p className="mt-2 text-fs-sm font-medium leading-relaxed text-foreground">
              {data.problemText}{' '}
              {data.problem !== 'no_name' && data.problem !== 'logo_unreachable' && (
                <Link href="/dashboard/settings" prefetch={false} className="font-semibold text-[color:var(--primary-text)] underline underline-offset-2">Open Settings</Link>
              )}
            </p>
          )}
          <ul className="mt-1 divide-y divide-border">
            {ROWS.map(r => (
              <PreferenceSwitch key={r.key} label={r.label} description={r.description} checked={data.surfaces[r.key]}
                disabled={data.problem !== null} onChange={next => void change(r.key, r.label, next)} />
            ))}
          </ul>
        </>
      )}
      {/* Always mounted with the section, so a screen reader announces each result. */}
      <p role="status" className={`text-fs-sm font-medium ${notice ? 'pb-3' : ''} ${notice && !notice.ok ? 'text-destructive' : 'text-foreground'}`}>{notice?.text}</p>
    </section>
  )
}
