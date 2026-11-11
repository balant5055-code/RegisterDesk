// What the registration form builder SHOWS about participant document uploads for one event.
//
// RD-REG-DOCS-01 — the organizer's Allow File Uploads switch (control 3) may be turned on only
// when BOTH Super Admin controls allow it: the platform-wide Participant Registration File Uploads
// switch and this event's own switch. Read from GET /api/organizer/events/{eventId}/participant-uploads
// (no other source of truth). Display only: /prepare, /complete and submission re-decide on the
// server from their own reads, so a stale or forged answer here never lets a file in.
//
//   checking        not answered yet                                 → locked, no message yet
//   enabled         the organizer may switch uploads on              → normal behaviour
//   disabled        the platform switch is off                       → locked, platform message
//   event_disabled  this event is not enabled (or not yet published) → locked, event message
//   unconfirmed     unreadable setting or the request failed         → locked (fails closed)

import { useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { organizerBlockNotice } from '@/lib/registrations/participantUploads'

export type UploadAvailability = 'checking' | 'enabled' | 'disabled' | 'event_disabled' | 'unconfirmed'

export const UPLOADS_PLATFORM_DISABLED_NOTICE = organizerBlockNotice('platform_disabled')!
export const UPLOADS_EVENT_DISABLED_NOTICE    = organizerBlockNotice('event_disabled')!
export const UPLOADS_UNCONFIRMED_NOTICE       = organizerBlockNotice('platform_unreadable')!

/** Maps the organizer route's answer (or null when the request failed) to what the UI shows. */
export function availabilityFromStatus(res: { adminAllowed?: unknown; blockedBy?: unknown } | null): UploadAvailability {
  if (!res) return 'unconfirmed'
  if (res.adminAllowed === true) return 'enabled'
  if (res.blockedBy === 'platform_disabled') return 'disabled'
  if (res.blockedBy === 'event_disabled') return 'event_disabled'
  return 'unconfirmed'
}

/** May File Upload capability be switched on or added right now, and what to tell the organizer. */
export function fileUploadGate(a: UploadAvailability): { allowed: boolean; notice: string | null } {
  switch (a) {
    case 'enabled':        return { allowed: true,  notice: null }
    case 'disabled':       return { allowed: false, notice: UPLOADS_PLATFORM_DISABLED_NOTICE }
    case 'event_disabled': return { allowed: false, notice: UPLOADS_EVENT_DISABLED_NOTICE }
    case 'unconfirmed':    return { allowed: false, notice: UPLOADS_UNCONFIRMED_NOTICE }
    default:               return { allowed: false, notice: null }
  }
}

/** `eventId` = the organizer's draft id. No id (a builder with no event yet) ⇒ event_disabled. */
export function useUploadAvailability(eventId: string | null | undefined): UploadAvailability {
  const [state, setState] = useState<UploadAvailability>('checking')
  useEffect(() => {
    let alive = true
    void (async () => {
      if (!eventId) { if (alive) setState('event_disabled'); return }
      try {
        await auth.authStateReady()
        const token = await auth.currentUser?.getIdToken()
        const res = token
          ? await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/participant-uploads`, {
              headers: { authorization: `Bearer ${token}` }, cache: 'no-store',
            })
          : null
        const body = res?.ok ? await res.json() as { adminAllowed?: unknown; blockedBy?: unknown } : null
        if (alive) setState(availabilityFromStatus(body))
      } catch {
        if (alive) setState('unconfirmed')
      }
    })()
    return () => { alive = false }
  }, [eventId])
  return state
}
