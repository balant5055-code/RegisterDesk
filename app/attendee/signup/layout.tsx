// Attendee Auth Batch B — browser title for the account-creation page. Server Component: the page is a Client
// Component and cannot export metadata itself, so this segment layout does — and renders its children unchanged.

import type { Metadata } from 'next'
import { attendeePageMetadata } from '@/lib/attendee/pageTitles'

export const metadata: Metadata = attendeePageMetadata('signup')

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
