// RD-LAUNCH-07 — metadata for the authentication route group.
//
// The pages in this group (login/signup, forgot-password, verify-email, welcome) are
// all Client Components, and a Client Component cannot export `metadata`. That is why
// RD-LAUNCH-01 P1-7 found them with no title, description or canonical at all — not
// neglect, an architectural constraint. A Server Component layout is the correct place.
//
// noIndex: sign-in and verification screens must never appear in search results. They
// carry no public content, and an indexed verification page is an invitation to
// phishing look-alikes.
//
// RD-SEO-8B · SEO-28 — NO canonical (`path: null`). This layout used to give every page in the
// group the canonical /login, so /forgot-password, /verify-email, /verify-email-success and
// /welcome each told crawlers they were a duplicate of the sign-in page. A noindex page has no
// indexed version to point at, so none of them declares one. The values here are the /login
// page's (it has no layout of its own); each of the other four routes has a small server layout
// beside its page that states its own title and description, and is noindex too.

import type { Metadata } from 'next'
import { buildMetadata } from '@/lib/marketing/seo'
import { AuthProvider } from '@/components/auth/AuthProvider'

export const metadata: Metadata = buildMetadata({
  title:       'Sign in | RegisterDesk',
  description: 'Sign in to your RegisterDesk organizer account to create and manage events.',
  path:        null,
  noIndex:     true,
})

// RD-SEO-07 — the organizer session is provided per surface, not at the app root. It stays on every
// sign-in page: each sign-out lands on one, and the provider's first resolution there is what clears
// a signed-out device's offline check-in cache and screens an attendee principal out of this app.
export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>
}
