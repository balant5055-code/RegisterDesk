// P2.1B · Super Admin Financial Operations overview. Server wrapper so the route can export `metadata`; the interactive
// page is PageClient.tsx (the same split as /admin/finance).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Financial Operations', 'Platform-wide settlement, release, payout and exception overview.')

export default function Page() {
  return <PageClient />
}
