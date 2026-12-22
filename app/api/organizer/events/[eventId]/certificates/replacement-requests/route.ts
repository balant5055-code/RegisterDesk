// POST /api/organizer/events/[eventId]/certificates/replacement-requests
//
// Asks a Super Admin to allow the 3rd design replacement of ONE issued certificate (lib/certificates/replacementRequests).
// Body: { certificateId, reason }. Only when its 2 free replacements are used and nothing is waiting; a repeat while one
// is waiting returns it. The Super Admins get an email and an in-app notification; the participant hears nothing.
// The allowance is read from the certificate on the server; nothing the browser sends about it is used.
// Security: auth + event ownership (the certificate must belong to this event and workspace).

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { checkRateLimit }            from '@/lib/rateLimit'
import { captureError }              from '@/lib/monitoring/sentry'
import { ReplacementRequestError, submitDesignReplacementRequest } from '@/lib/certificates/replacementRequests'
import type { DesignAllowance, DesignRequestRef } from '@/lib/certificates/designAllowance'

type Params = { params: Promise<{ eventId: string }> }

export interface ReplacementRequestResponse { success: true; created: boolean; request: DesignRequestRef; allowance: DesignAllowance }

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid ?? uid
  const rl = checkRateLimit(`${uid}:${callerUid}`, 'certificate-replacement-request', 10, 60 * 1000)
  if (rl.limited) return NextResponse.json({ error: 'Too many requests. Please try again in a minute.' }, { status: 429 })

  const { eventId } = await params
  if (!(await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()).exists) {
    return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  }
  const body = await req.json().catch(() => null) as { certificateId?: unknown; reason?: unknown } | null
  const certificateId = typeof body?.certificateId === 'string' && /^[\w-]{1,64}$/.test(body.certificateId) ? body.certificateId : null
  if (!certificateId) return NextResponse.json({ error: 'certificateId is required' }, { status: 422 })

  try {
    const r = await submitDesignReplacementRequest({ eventId, organizerUid: uid, callerUid, certificateId, reason: body?.reason })
    return NextResponse.json({ success: true, ...r } satisfies ReplacementRequestResponse, { status: r.created ? 201 : 200 })
  } catch (err) {
    if (err instanceof ReplacementRequestError) return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status })
    captureError(err, { scope: 'certificate_replacement_request', area: 'certificate', eventId, certificateId })
    return NextResponse.json({ error: 'The request could not be sent. Please try again.' }, { status: 500 })
  }
}
