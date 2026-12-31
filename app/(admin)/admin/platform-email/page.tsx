// Server wrapper so the route can export `metadata` (the console is a client component).
import { Suspense } from 'react'
import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Platform Email', 'Admin notification emails: accepted, delivered, bounced — and why.')

export default function Page() {
  return <Suspense><PageClient /></Suspense>
}
