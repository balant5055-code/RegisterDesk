// P2.1G · Super Admin Financial Reconciliation. Server wrapper so the route can export `metadata`; the interactive page
// is PageClient.tsx (the same split as the other Financial Operations pages).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'
import { eventParam } from '@/lib/admin/financeDeepLink'

export const metadata = adminMetadata('Reconciliation', 'Cross-record financial reconciliation, the exception queue and financial exports — read-only.')

// RD-E360-P4 — `?event=<slug>` (from Event 360) opens the exception queue filtered to that event; without it, unchanged.
export default async function Page({ searchParams }: { searchParams: Promise<{ [key: string]: string | string[] | undefined }> }) {
  return <PageClient initialEvent={eventParam(await searchParams)} />
}
