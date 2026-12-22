// GET  /api/admin/certificate-replacements/[id] — one request with its event, organizer, participant, certificate and
//      replacement history.
// POST /api/admin/certificate-replacements/[id] — { action: 'approve' | 'reject', reason } (reason required). Approving
//      allows ONE more design replacement of the certificate in the request. Decided once; the decision, the Super Admin
//      and the time are recorded on the request, in the certificate history and in the admin audit log.
// Super Admin only (requireSuperAdmin); a Super Admin can't decide a request of their own workspace.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import {
  decideDesignReplacementRequest, getDesignReplacementRequest, ReplacementRequestError, REQUEST_ID_RE, type DesignDecision,
} from '@/lib/certificates/replacementRequests'

type Ctx = { params: Promise<{ id: string }> }
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { id } = await params
  const request = REQUEST_ID_RE.test(id) ? await getDesignReplacementRequest(id) : null
  if (!request) return NextResponse.json({ error: 'Request not found' }, { status: 404, headers: NO_STORE })
  return NextResponse.json({ request }, { headers: NO_STORE })
}

export async function POST(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { id } = await params
  const body = await req.json().catch(() => null) as { action?: unknown; reason?: unknown } | null
  const action = body?.action === 'approve' || body?.action === 'reject' ? body.action as DesignDecision : null
  if (!action) return NextResponse.json({ error: 'action must be approve or reject' }, { status: 400, headers: NO_STORE })
  try {
    const r = await decideDesignReplacementRequest({ adminUid: gate.uid, requestId: id, action, reason: body?.reason })
    return NextResponse.json({ success: true, ...r }, { headers: NO_STORE })
  } catch (err) {
    if (err instanceof ReplacementRequestError) {
      return NextResponse.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, { status: err.status, headers: NO_STORE })
    }
    captureError(err, { scope: 'certificate_replacement_decision', area: 'certificate', requestId: id })
    return NextResponse.json({ error: 'The decision could not be saved. Please try again.' }, { status: 500, headers: NO_STORE })
  }
}
