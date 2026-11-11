// P2.1G · Super Admin Financial Reconciliation. Server wrapper so the route can export `metadata`; the interactive page
// is PageClient.tsx (the same split as the other Financial Operations pages).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Reconciliation', 'Cross-record financial reconciliation, the exception queue and financial exports — read-only.')

export default function Page() {
  return <PageClient />
}
