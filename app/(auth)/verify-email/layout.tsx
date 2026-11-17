// RD-SEO-8B · SEO-28 — this route's own metadata. The page is a Client Component and cannot export
// `metadata`, and the (auth) group layout's values are the sign-in page's; without this file the
// route would be titled "Sign in". noindex like every page in the group, and NO canonical
// (`path: null`): a noindex page has no indexed version to point at.

import type { Metadata } from 'next'
import { buildMetadata } from '@/lib/marketing/seo'

export const metadata: Metadata = buildMetadata({
  title:       'Verify your email | RegisterDesk',
  description: 'Enter the verification code sent to your email to confirm your RegisterDesk organizer account.',
  path:        null,
  noIndex:     true,
})

export default function VerifyEmailLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
