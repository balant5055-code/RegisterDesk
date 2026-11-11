// P2.1C · Super Admin Settlement Queue. Server wrapper so the route can export `metadata`; the interactive page is
// PageClient.tsx (the same split as /admin/finance/operations).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Settlement Queue', 'Platform-wide settlement register — one row per payment settlement, read-only.')

export default function Page() {
  return <PageClient />
}
