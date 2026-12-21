// P2.1C · Super Admin Settlement Queue. Server wrapper so the route can export `metadata`; the interactive page is
// PageClient.tsx (the same split as /admin/finance/operations).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'
import { eventParam } from '@/lib/admin/financeDeepLink'

export const metadata = adminMetadata('Settlement Queue', 'Platform-wide settlement register — one row per payment settlement, read-only.')

// RD-E360-P4 — `?event=<slug>` (from Event 360) opens the queue filtered to that event; without it, unchanged.
export default async function Page({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  return <PageClient initialEvent={eventParam(await searchParams)} />
}
