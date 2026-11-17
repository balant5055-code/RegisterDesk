// RD-LAUNCH-07 — attendee portal layout. Server Component.
//
// The interactive shell moved to components/attendee/AttendeeLayoutShell so this file
// can export `metadata`; the rendered output is identical.
//
// noIndex: the attendee portal shows one person's own registrations, tickets and
// certificates. It is private by nature and must never be indexed.
//
// M2-9 · #2 — this segment's title is the DASHBOARD's (/attendee is this segment's own page). Every other attendee
// route has its own segment layout with its own title (lib/attendee/pageTitles), so none falls back to this one.

import type { Metadata } from 'next'
import { attendeePageMetadata } from '@/lib/attendee/pageTitles'
import { AttendeeLayoutShell } from '@/components/attendee/AttendeeLayoutShell'

export const metadata: Metadata = attendeePageMetadata('dashboard')

export default function AttendeeLayout({ children }: { children: React.ReactNode }) {
  return <AttendeeLayoutShell>{children}</AttendeeLayoutShell>
}
