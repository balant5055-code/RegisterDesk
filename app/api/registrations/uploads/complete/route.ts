// POST /api/registrations/uploads/complete — RD-REG-DOCS-01 · step 3 of a participant document upload.
//
//   { slug, uploadId, uploadToken } → { uploadId, reference, fileName, size, mimeType }
//
// The browser says the PUT finished; the server does not take its word. The token must match, all
// three upload controls are re-checked (a URL issued before a switch went off is refused here), and
// the stored object's REAL size and leading bytes must match what /prepare authorised. Only then is
// the upload `ready`, and `reference` is what the form submits for the field.

import { NextRequest, NextResponse } from 'next/server'
import { checkRateLimit, getClientIp } from '@/lib/rateLimit'
import { completeDocumentUpload } from '@/lib/registrations/participantUploadsServer'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest): Promise<NextResponse> {
  const rl = checkRateLimit(getClientIp(req), 'registration-document-complete', 60, 10 * 60 * 1000)
  if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again in a few minutes.' }, { status: 429, headers: NO_STORE })

  let body: Record<string, unknown>
  try { body = await req.json() as Record<string, unknown> } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE }) }
  const slug = typeof body.slug === 'string' ? body.slug : ''
  const uploadId = typeof body.uploadId === 'string' ? body.uploadId : ''
  const uploadToken = typeof body.uploadToken === 'string' ? body.uploadToken : ''

  try {
    const r = await completeDocumentUpload({ slug, uploadId, uploadToken })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status, headers: NO_STORE })
    return NextResponse.json(r, { headers: NO_STORE })
  } catch (err) {
    console.error('[registrations/uploads/complete] failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'We couldn’t check this file. Please try again.' }, { status: 503, headers: NO_STORE })
  }
}
