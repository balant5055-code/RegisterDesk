// GET /api/organizer/events/[eventId]/certificates/history
//
// The certificate audit trail, newest first: issued, reissued, design replaced, revoked, restored, deleted — who did it,
// when, and why. Certificates that were deleted since are included.
//   ?cursor=…            the event, a page at a time
//   ?certificateId=…     one certificate with everything it replaced or was replaced by
//
// Security: auth + event ownership. Never public: the verification page does not read it.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { resolveOperatorNames }      from '@/lib/checkin/operators'
import { getCertificate }            from '@/lib/certificates/firestore'
import { listCertificateHistory, listEventHistory, rootCertificateId } from '@/lib/certificates/history'
import { toIsoString, type CertificateHistoryEntry } from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string }> }

export interface CertificateHistoryRow extends Pick<CertificateHistoryEntry,
  'action' | 'certificateId' | 'certificateType' | 'participantName' | 'reason' | 'previousCertificateId' | 'changes'> {
  id: string
  at: string | null
  /** null ⇒ the name is not on record. */
  by: string | null
}
/** One delivery attempt, or the provider's later report about it. */
export interface DeliveryHistoryRow {
  channel: 'email' | 'whatsapp'; status: string; at: string; recipient: string; error?: string
  /** null ⇒ reported by the provider, or from before the name was recorded. */
  by: string | null
}
export interface CertificateHistoryResponse {
  entries: CertificateHistoryRow[]; nextCursor: string | null
  /** With ?certificateId= — every attempt on both channels, newest first. */
  deliveries?: DeliveryHistoryRow[]
}

const PAGE = 50

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { eventId } = await params
  if (!(await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()).exists) {
    return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  }

  const certificateId = req.nextUrl.searchParams.get('certificateId')
  let page: Awaited<ReturnType<typeof listEventHistory>>
  let attempts: (Omit<DeliveryHistoryRow, 'by'> & { actorUid?: string })[] | undefined
  if (certificateId) {
    if (!/^[\w-]{1,64}$/.test(certificateId)) return NextResponse.json({ error: 'Certificate not found' }, { status: 404 })
    const c = await getCertificate(certificateId)
    if (c && (c.organizerUid !== uid || c.eventId !== eventId)) return NextResponse.json({ error: 'Certificate not found' }, { status: 404 })
    attempts = c ? [
      ...(c.emailHistory ?? []).map(h => ({ channel: 'email' as const, status: h.status, at: h.timestamp, recipient: h.recipient, error: h.error, actorUid: h.actorUid })),
      ...(c.whatsappHistory ?? []).map(h => ({ channel: 'whatsapp' as const, status: h.status, at: h.timestamp, recipient: h.recipient, error: h.error, actorUid: h.actorUid })),
    ].sort((a, b) => (a.at < b.at ? 1 : -1)) : []
    page = { entries: await listCertificateHistory(eventId, uid, c ? rootCertificateId(c) : certificateId), nextCursor: null }
  } else {
    page = await listEventHistory(eventId, uid, { limit: PAGE, cursor: req.nextUrl.searchParams.get('cursor') })
  }

  const names = await resolveOperatorNames([...page.entries, ...(attempts ?? [])].map(e => e.actorUid ?? '')).catch(() => ({} as Record<string, string | null>))
  return NextResponse.json({
    nextCursor: page.nextCursor,
    ...(attempts ? { deliveries: attempts.map(({ actorUid, ...a }) => ({ ...a, by: actorUid ? names[actorUid] ?? null : null })) } : {}),
    entries: page.entries.map(e => ({
      id: e.id, action: e.action, certificateId: e.certificateId, certificateType: e.certificateType, participantName: e.participantName,
      at: toIsoString(e.at), by: e.actorUid ? names[e.actorUid] ?? null : null,
      ...(e.reason ? { reason: e.reason } : {}),
      ...(e.previousCertificateId ? { previousCertificateId: e.previousCertificateId } : {}),
      ...(e.changes?.length ? { changes: e.changes } : {}),
    })),
  } satisfies CertificateHistoryResponse, { headers: { 'Cache-Control': 'no-store' } })
}
