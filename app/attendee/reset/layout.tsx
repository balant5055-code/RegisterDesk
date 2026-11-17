// Attendee Auth Batch C — browser title for "Choose a new password". Server Component: the page is a Client Component
// and cannot export metadata itself, so this segment layout does — and renders its children unchanged.

import type { Metadata } from 'next'
import { attendeePageMetadata } from '@/lib/attendee/pageTitles'

export const metadata: Metadata = attendeePageMetadata('reset')

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
