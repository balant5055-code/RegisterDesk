// GET /api/registrations/uploads/status?slug= — RD-REG-DOCS-01 · may participants of this event
// upload documents right now? → { enabled }
//
// Public and read-only: one boolean per event, nothing about why (no admin or organizer detail).
// The registration form uses it to show a file picker or an "unavailable" note BEFORE a file is
// chosen. It is never the enforcement — /prepare, /complete and submission decide on their own reads.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { participantUploadPermission } from '@/lib/registrations/participantUploadsServer'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const slug = req.nextUrl.searchParams.get('slug') ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(slug)) return NextResponse.json({ enabled: false }, { status: 400, headers: NO_STORE })
  try {
    const ev = await adminDb.collection('events').doc(slug).get()
    if (!ev.exists) return NextResponse.json({ enabled: false }, { status: 404, headers: NO_STORE })
    const perm = await participantUploadPermission(slug, ev.data())
    return NextResponse.json({ enabled: perm.enabled }, { headers: NO_STORE })
  } catch {
    return NextResponse.json({ enabled: false }, { headers: NO_STORE })
  }
}
