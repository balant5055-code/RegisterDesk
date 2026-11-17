// M2-9 · #2 — browser title for one registration's details (generic: no event name or id in the title). Server Component: the page is a Client Component and
// cannot export metadata itself, so this segment layout does — and renders its children unchanged.

import type { Metadata } from 'next'
import { attendeePageMetadata } from '@/lib/attendee/pageTitles'

export const metadata: Metadata = attendeePageMetadata('registration')

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
