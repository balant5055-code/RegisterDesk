// P2.1F · Super Admin Payout Management. Server wrapper so the route can export `metadata`; the interactive page is
// PageClient.tsx (the same split as /admin/finance/operations).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Payout Management', 'Organizer payout requests, recorded transfers and reconciliation exceptions — read-only.')

export default function Page() {
  return <PageClient />
}
