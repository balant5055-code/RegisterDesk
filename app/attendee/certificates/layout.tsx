// M2-9 · #2 — browser title for the Certificates list. Server Component: the page is a Client Component and
// cannot export metadata itself, so this segment layout does — and renders its children unchanged.

import type { Metadata } from 'next'
import { attendeePageMetadata } from '@/lib/attendee/pageTitles'

export const metadata: Metadata = attendeePageMetadata('certificates')

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
