'use client'

// M2-2 — the attendee's view of ONE registration (/attendee/registrations/[id]).
//
// Data comes ONLY from GET /api/attendee/registrations/[id] (the M2-1 service behind the
// attendee session) — never Firestore from the browser, never any identity from the browser.
// The path id is just the id asked about; the server decides whether this attendee owns it.
//
// States:
//   loading   → LoadingState
//   200       → RegistrationDetailView
//   401       → the session expired: ONE redirect to /attendee/login?next=<this page>
//               (lib/attendee/sessionExpiry — the shared once-only rule, M1-3)
//   404       → "not found" (the same for a missing id and someone else's — by design)
//   other     → ErrorState with Retry (network failure, 5xx)
// A response that arrives after the page unmounted, or after a newer load started, is ignored.

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import { LoadingState, ErrorState, EmptyState } from '@/components/attendee/ui'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'
import { attendeeFetchJson, redirectToAttendeeLogin, currentAttendeeLocation } from '@/lib/attendee/sessionExpiry'
import type { AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'

type View =
  | { kind: 'loading' }
  | { kind: 'ready'; detail: AttendeeRegistrationDetailResponse }
  | { kind: 'not_found' }
  | { kind: 'error' }

export default function AttendeeRegistrationDetailPage() {
  const { id } = useParams<{ id: string }>()
  const router  = useRouter()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const mounted = useRef(false)
  const loadId  = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(() => {
    const n = ++loadId.current
    const isCurrent = () => mounted.current && n === loadId.current
    setView({ kind: 'loading' })
    void attendeeFetchJson<{ registration: AttendeeRegistrationDetailResponse }>(`/api/attendee/registrations/${encodeURIComponent(id ?? '')}`)
      .then(r => {
        if (r.kind === 'expired') { redirectToAttendeeLogin(href => router.replace(href), currentAttendeeLocation(), isCurrent); return }
        if (!isCurrent()) return
        if (r.kind === 'ok' && r.data?.registration) { setView({ kind: 'ready', detail: r.data.registration }); return }
        setView(r.kind === 'error' && r.status === 404 ? { kind: 'not_found' } : { kind: 'error' })
      })
  }, [id, router])

  // Deferred so no setState runs synchronously in the effect body.
  useEffect(() => {
    const t = setTimeout(load, 0)
    return () => clearTimeout(t)
  }, [load])

  if (view.kind === 'ready') return <RegistrationDetailView detail={view.detail} />

  return (
    <div className="flex flex-col gap-4">
      <Link href="/attendee/registrations" className="inline-flex w-fit items-center gap-1.5 rounded-md text-[13px] font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
        <ArrowLeft className="size-4" aria-hidden /> Back to registrations
      </Link>
      {view.kind === 'loading' && <LoadingState label="Loading registration…" />}
      {view.kind === 'not_found' && (
        <div data-testid="registration-not-found">
          {/* M2-9 · #4 — the page's <h1>. The same generic wording for missing, malformed and another attendee's ids. */}
          <EmptyState titleAs="h1" title="Registration not found" hint="It may have been removed, or it isn’t linked to the email you signed in with." />
        </div>
      )}
      {view.kind === 'error' && <ErrorState message="We couldn’t load this registration. Please try again." onRetry={load} />}
    </div>
  )
}
