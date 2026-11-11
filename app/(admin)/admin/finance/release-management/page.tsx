// P2.1E · Super Admin Release Management. Server wrapper so the route can export `metadata`; the interactive page is
// PageClient.tsx (the same split as /admin/finance/operations).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Release Management', 'Settlement release preview, run history, release records and failed attempts — read-only.')

export default function Page() {
  return <PageClient />
}
