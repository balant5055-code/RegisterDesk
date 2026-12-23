// Server wrapper so the route can export `metadata` (the console is a client component).
import { Suspense } from 'react'
import { adminMetadata } from '@/app/(admin)/adminMetadata'
import PageClient from './PageClient'

export const metadata = adminMetadata('Email Recovery', 'Failed emails, why they failed, and a safe resend for temporary failures.')

export default function Page() {
  return <Suspense><PageClient /></Suspense>
}
