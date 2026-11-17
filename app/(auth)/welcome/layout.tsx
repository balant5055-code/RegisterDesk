// RD-SEO-8B · SEO-28 — this route's own metadata. The page is a Client Component and cannot export
// `metadata`, and the (auth) group layout's values are the sign-in page's; without this file the
// route would be titled "Sign in". noindex like every page in the group, and NO canonical
// (`path: null`): a noindex page has no indexed version to point at.

import type { Metadata } from 'next'
import { buildMetadata } from '@/lib/marketing/seo'

export const metadata: Metadata = buildMetadata({
  title:       'Welcome to RegisterDesk',
  description: 'Your RegisterDesk organizer account is ready to create and manage events.',
  path:        null,
  noIndex:     true,
})

export default function WelcomeLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
