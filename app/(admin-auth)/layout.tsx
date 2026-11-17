// RD-LAUNCH-07 — metadata for the admin sign-in route group.
//
// The page is a Client Component and cannot export `metadata` itself. Indexing an
// internal admin entry point would be actively harmful, so this is noIndex.

import type { Metadata } from 'next'
import { buildMetadata } from '@/lib/marketing/seo'
import { AuthProvider } from '@/components/auth/AuthProvider'

export const metadata: Metadata = buildMetadata({
  title:       'Admin sign in | RegisterDesk',
  description: 'Internal administration access for the RegisterDesk platform.',
  path:        '/admin/login',
  noIndex:     true,
})

// RD-SEO-07 — the session is provided per surface, not at the app root; kept on the sign-in page (see
// app/(auth)/layout.tsx for why).
export default function AdminAuthLayout({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>
}
