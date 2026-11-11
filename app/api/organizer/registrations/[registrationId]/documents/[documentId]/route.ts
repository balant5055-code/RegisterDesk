// GET /api/organizer/registrations/[registrationId]/documents/[documentId] — RD-REG-DOCS-01.
//
//   → { url, fileName, mimeType, expiresIn }     a 2-minute signed READ URL, downloaded as a file
//
// Every access re-checks, on the server: the caller's workspace (`registrations` permission, the
// same as viewing the registration), that the registration belongs to that workspace, that the
// document is listed on THIS registration, and that the upload record is attached to this
// registration of this event. No durable or public URL exists for a participant document. Each
// access is recorded on the registration's audit log. Missing / deleted objects answer 404.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { storage } from '@/features/platform-storage'
import { writeAuditEntry } from '@/lib/firebase/firestore/registrations'
import { readUploadForRegistration } from '@/lib/registrations/participantUploadsServer'
import { DOCUMENT_READ_URL_TTL_SECONDS, type RegistrationDocumentRecord } from '@/lib/registrations/participantUploads'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }
const GONE = 'This document is no longer available.'

function attachmentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

export async function GET(
  req: NextRequest, context: { params: Promise<{ registrationId: string; documentId: string }> },
): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status, headers: NO_STORE })
  const { registrationId, documentId } = await context.params
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(registrationId)) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  const reg = (await adminDb.collection('registrations').doc(registrationId).get()).data() as
    { organizerUid?: string; eventSlug?: string; documents?: RegistrationDocumentRecord[] } | undefined
  // Another workspace's registration answers exactly like a missing one.
  if (!reg || reg.organizerUid !== authz.workspaceUid || !reg.eventSlug) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })
  if (!(reg.documents ?? []).some(d => d.uploadId === documentId)) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

  const up = await readUploadForRegistration(documentId, registrationId, reg.eventSlug)
  if (!up) return NextResponse.json({ error: GONE }, { status: 404, headers: NO_STORE })
  try {
    if (!(await storage.exists(up.storageKey))) return NextResponse.json({ error: GONE }, { status: 404, headers: NO_STORE })
    const url = await storage.generateSignedUrl({
      path: up.storageKey, operation: 'read', expiresIn: DOCUMENT_READ_URL_TTL_SECONDS,
      responseContentDisposition: attachmentDisposition(up.originalFilename),
    })
    await writeAuditEntry(registrationId, 'document_viewed', authz.callerUid, 'organizer', authz.workspaceUid)
      .catch(err => console.error('[registration-document] audit write failed', err instanceof Error ? err.name : typeof err))
    return NextResponse.json({ url, fileName: up.originalFilename, mimeType: up.mimeType, expiresIn: DOCUMENT_READ_URL_TTL_SECONDS }, { headers: NO_STORE })
  } catch (err) {
    console.error('[registration-document] access failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'Could not open this document. Please try again.' }, { status: 503, headers: NO_STORE })
  }
}
