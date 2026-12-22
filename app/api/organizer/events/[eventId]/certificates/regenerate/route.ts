// POST /api/organizer/events/[eventId]/certificates/regenerate
//
// 'original' (default) — makes each certificate's file again in place (GA-4 S2): same id, same details, same design.
// 'current' — the organizer explicitly chose the current design: each certificate is updated IN PLACE in that design, with
// the same id, link, QR code and storage object (lib/certificates/reissue). Neither uses a credit nor sends anything. Security: auth +
// event ownership; each certificate is re-checked to belong to this event/workspace.
//
// Body: { certificateIds: string[], design?: 'original' | 'current', preview?, approvedVersionIds? }   (bounded per request)
//   'current' needs approvedVersionIds, the design versions the organizer previewed and approved. They are checked for the
//   whole batch, and fixed for it, BEFORE the first replacement: another version ⇒ 409 and nothing is replaced.
//   preview: true — only the designs to approve. Nothing is created.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { getCertificate }            from '@/lib/certificates/firestore'
import { regenerateCertificate }     from '@/lib/certificates/generate'
import { approvedVersions, pinApprovedDesigns, planDesigns, replaceCertificate, type ReplacementDesign } from '@/lib/certificates/reissue'
import { replacementError }          from '@/lib/certificates/reissueError'
import { captureError }              from '@/lib/monitoring/sentry'

// GA-7C S2/P7: batch regenerate renders up to MAX_PER_REQUEST PDFs — give it the same
// generous function budget as the other bulk certificate paths.
export const maxDuration = 300

type Params = { params: Promise<{ eventId: string }> }

export interface ReplacementDesignsResponse { designs: ReplacementDesign[] }

const MAX_PER_REQUEST = 100
const REGEN_CONCURRENCY = 6   // bounded render/upload parallelism (mirrors bulk jobs)

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const actorUid = authz.callerUid ?? uid

  const { eventId } = await params
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  let body: { certificateIds?: unknown; design?: unknown; preview?: unknown; approvedVersionIds?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const ids = Array.isArray(body.certificateIds)
    ? body.certificateIds.filter((v): v is string => typeof v === 'string').slice(0, MAX_PER_REQUEST)
    : []
  if (ids.length === 0) return NextResponse.json({ error: 'certificateIds required' }, { status: 422 })

  // Anything but an explicit 'current' keeps the original design.
  const design = body.design === 'current' ? 'current' as const : 'original' as const

  const approvedVersionIds = approvedVersions(body.approvedVersionIds)
  let pinned: Awaited<ReturnType<typeof pinApprovedDesigns>> | undefined
  if (design === 'current') {
    // Refused rather than cut short: a replacement is all the certificates the organizer confirmed.
    if ((body.certificateIds as unknown[]).length > MAX_PER_REQUEST) {
      return NextResponse.json({ error: `Replace up to ${MAX_PER_REQUEST} certificates at a time. Nothing was replaced.` }, { status: 422 })
    }
    try {
      if (body.preview === true) return NextResponse.json({ designs: (await planDesigns(eventId, ids, uid)).designs } satisfies ReplacementDesignsResponse)
      pinned = await pinApprovedDesigns(eventId, ids, uid, approvedVersionIds)
    } catch (err) {
      const { status, ...answer } = replacementError(err, { eventId })
      return NextResponse.json(answer, { status })
    }
  }

  // Bounded worker pool — render/upload are I/O-bound; distinct certificates never
  // contend (idempotent, same-path overwrite), so parallelism is safe. Order of the
  // results array is preserved by writing into a fixed index.
  const results: Array<{ certificateId: string; ok: boolean; error?: string; replacedBy?: string }> = new Array(ids.length)
  let next = 0
  const worker = async () => {
    while (next < ids.length) {
      const i = next++
      const certificateId = ids[i]
      const cert = await getCertificate(certificateId)
      if (!cert || cert.organizerUid !== uid || cert.eventId !== eventId) {
        results[i] = { certificateId, ok: false, error: 'not_found' }
        continue
      }
      if (design === 'current') {
        results[i] = await replaceCertificate({ eventId, certificateId, uid, actorUid, kind: 'design', approvedVersionIds, pinned: pinned?.get(certificateId) }).then(
          r => ({ certificateId, ok: true, replacedBy: r.certificate.certificateId }),
          e => ({ certificateId, ok: false, error: replacementError(e, { certificateId, eventId }).error }),
        )
        continue
      }
      const r = await regenerateCertificate(certificateId, { actorUid }).catch((e: unknown) => {
        captureError(e, { scope: 'certificate_regeneration', area: 'certificate', certificateId, eventId })
        return { ok: false as const, error: e instanceof Error ? e.message : 'regeneration failed' }
      })
      results[i] = r.ok ? { certificateId, ok: true } : { certificateId, ok: false, error: r.error }
    }
  }
  await Promise.all(Array.from({ length: Math.min(REGEN_CONCURRENCY, ids.length) }, worker))

  const succeeded = results.filter(r => r.ok).length
  return NextResponse.json({ succeeded, failed: results.length - succeeded, results })
}
