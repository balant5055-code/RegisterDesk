// P2.1D · Super Admin Holds & Liabilities. Server wrapper so the route can export `metadata`; the interactive page is
// PageClient.tsx (the same split as /admin/finance/operations).

import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Holds & Liabilities', 'Restricted settlement amounts and outstanding financial obligations, read-only.')

export default function Page() {
  return <PageClient />
}
