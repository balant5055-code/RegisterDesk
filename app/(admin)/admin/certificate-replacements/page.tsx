// Server wrapper so the route can export `metadata` (the console is a client component).
import { Suspense } from 'react'
import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Certificate Approvals', 'Organizer requests for another certificate design replacement.')

export default function Page() {
  return <Suspense><PageClient /></Suspense>
}
