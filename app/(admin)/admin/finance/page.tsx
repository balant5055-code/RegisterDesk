// RD-ADMIN-CLOSURE-01 · Server wrapper so this route can export `metadata`.
//
// Next.js supports `metadata` only in Server Components and this console is a Client
// Component, so the page is split exactly as the framework documents: the route file is a
// Server Component and the interactive module sits beside it in PageClient.tsx. No logic
// moved — the client file is the previous page.tsx, byte for byte.

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'
import { eventParam, tabParam, LINKABLE_CONSOLE_TABS } from '@/lib/admin/financeDeepLink'

export const metadata = adminMetadata("Finance", "Settlements, payouts and transactions.")

// RD-E360-P4 — `?tab=refund-requests&event=<slug>` (from Event 360) opens that tab filtered to the event. Without them the
// console opens exactly as before.
export default async function Page({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  const sp = await searchParams
  return <PageClient initialTab={tabParam(sp, LINKABLE_CONSOLE_TABS)} initialEvent={eventParam(sp)} />
}
