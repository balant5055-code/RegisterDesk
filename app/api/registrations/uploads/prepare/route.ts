// POST /api/registrations/uploads/prepare — RD-REG-DOCS-01 · step 1 of a participant document upload.
//
//   { slug, fieldId, fileName, mimeType, size } → { uploadId, uploadToken, uploadUrl, mimeType, expiresIn }
//
// Guests and signed-in participants alike (the registration form allows both). The server checks
// the live event, all three upload controls, that `fieldId` is a File Upload field of the event's
// PUBLISHED form, and the file's extension, type and size against that field's rules — then mints
// a server-built private key and a 5-minute signed PUT URL bound to the declared type. The token is
// returned once and stored only as a hash: it is what later proves the upload belongs to this
// browser's registration. See lib/registrations/participantUploadsServer.ts.

import { NextRequest, NextResponse } from 'next/server'
import { adminAuth } from '@/lib/firebase/admin'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { prepareDocumentUpload } from '@/lib/registrations/participantUploadsServer'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest): Promise<NextResponse> {
  const rl = checkRateLimit(getClientIp(req), 'registration-document-prepare', 30, 10 * 60 * 1000)
  if (rl.limited) return NextResponse.json({ error: 'Too many uploads. Please try again in a few minutes.' }, { status: 429, headers: NO_STORE })

  let uid: string | null = null
  const authHeader = req.headers.get('authorization') ?? ''
  if (authHeader.startsWith('Bearer ')) {
    try { uid = (await adminAuth.verifyIdToken(authHeader.slice(7))).uid } catch { uid = null }   // guest
  }

  let body: Record<string, unknown>
  try { body = await req.json() as Record<string, unknown> } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE }) }
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const slug = str(body.slug, 200), fieldId = str(body.fieldId, 128), fileName = str(body.fileName, 255), mimeType = str(body.mimeType, 100)
  const size = typeof body.size === 'number' ? body.size : NaN
  if (!slug || !fieldId || !fileName || !mimeType || !Number.isFinite(size)) {
    return NextResponse.json({ error: 'slug, fieldId, fileName, mimeType and size are required.' }, { status: 400, headers: NO_STORE })
  }

  try {
    const r = await prepareDocumentUpload({ slug, fieldId, fileName, mimeType, size, uid })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status, headers: NO_STORE })
    return NextResponse.json(r, { headers: NO_STORE })
  } catch (err) {
    console.error('[registrations/uploads/prepare] failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'Could not start this upload. Please try again.' }, { status: 503, headers: NO_STORE })
  }
}
