// POST /api/organizer/events/[eventId]/certificates/reissue
//
// Replaces ONE issued certificate (lib/certificates/reissue): 'correction' makes a new one; 'design' updates it in place.
// Body: { certificateId, kind: 'correction' | 'design', reason?, preview?, approvedVersionIds? }
//   preview: true — what would change, for the confirmation dialog, with the design version to approve. Nothing is created.
//   approvedVersionIds — required for 'design': the version previewed and approved. Any other version ⇒ 409, nothing replaced.
// Uses no certificate credit and notifies nobody. Security: auth + event ownership.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { checkRateLimit }            from '@/lib/rateLimit'
import { approvedVersions, planReplacement, replaceCertificate, type ReplacementPlan } from '@/lib/certificates/reissue'
import { replacementError }          from '@/lib/certificates/reissueError'
import { serializeCertificate, type SerializedCertificate } from '@/lib/certificates/types'

export const maxDuration = 60

type Params = { params: Promise<{ eventId: string }> }

export interface ReissuePreviewResponse extends Pick<ReplacementPlan, 'kind' | 'changes' | 'designs' | 'losesPhoto'> {
  template: { name: string; version: number | null }
}
export interface ReissueResponse { success: true; created: boolean; certificate: SerializedCertificate }

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const actorUid = authz.callerUid ?? uid
  const rl = checkRateLimit(`${uid}:${actorUid}`, 'certificate-issue', 60, 60 * 1000)
  if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again in a minute.' }, { status: 429 })

  const { eventId } = await params
  if (!(await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()).exists) {
    return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  }

  const body = await req.json().catch(() => null) as { certificateId?: unknown; kind?: unknown; reason?: unknown; preview?: unknown; approvedVersionIds?: unknown } | null
  const certificateId = typeof body?.certificateId === 'string' && /^[\w-]{1,64}$/.test(body.certificateId) ? body.certificateId : null
  const kind = body?.kind === 'correction' || body?.kind === 'design' ? body.kind : null
  if (!certificateId || !kind) return NextResponse.json({ error: 'certificateId and kind are required' }, { status: 422 })
  const reason = typeof body?.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 300) : undefined

  try {
    if (body?.preview === true) {
      const p = await planReplacement(eventId, certificateId, uid, kind)
      return NextResponse.json({
        kind: p.kind, changes: p.changes, designs: p.designs, losesPhoto: p.losesPhoto, template: { name: p.template.name, version: p.template.version },
      } satisfies ReissuePreviewResponse)
    }
    const r = await replaceCertificate({ eventId, certificateId, uid, actorUid, kind, reason, approvedVersionIds: approvedVersions(body?.approvedVersionIds) })
    return NextResponse.json({ success: true, created: r.created, certificate: serializeCertificate(r.certificate) } satisfies ReissueResponse)
  } catch (err) {
    const { status, ...answer } = replacementError(err, { certificateId, eventId })
    return NextResponse.json(answer, { status })
  }
}
