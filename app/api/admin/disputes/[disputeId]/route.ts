// /api/admin/disputes/[disputeId] — P2.3 · WS4-A dispute REVIEW (lib/disputes/disputeReview.ts). Super Admin only.
//
//   GET                                           → the dispute detail: gateway status / phase, amounts (the gateway's
//                                                   marked unverified), protection, settlement + reserved net, loss and
//                                                   reversal state, linked clawback, review reasons, event evidence and
//                                                   whether its review may be acknowledged (with the blockers, by name)
//   POST { action: 'acknowledge', reason (3–500), requestId }
//                                                 → acknowledges the REVIEW only (review metadata + audit row, one
//                                                   transaction, idempotent per requestId). Refused while protection is
//                                                   active, a loss is pending / unapplied, or anything is unresolved.
//
// Nothing here removes a hold or reservation, applies or reverses a loss, touches a wallet or a clawback, or calls the
// gateway. no-store.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { readDisputeDetail, acknowledgeDisputeReview } from '@/lib/disputes/disputeReview'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' }
type Ctx = { params: Promise<{ disputeId: string }> }

export async function GET(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { disputeId } = await ctx.params
  try {
    const d = await readDisputeDetail(disputeId)
    if (!d) return NextResponse.json({ error: 'No such dispute.' }, { status: 404, headers: NO_STORE })
    return NextResponse.json({ dispute: d }, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/disputes] detail read failed:', err)
    return NextResponse.json({ error: 'The dispute could not be read.' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const { disputeId } = await ctx.params
  let body: Record<string, unknown>
  try { const b = await req.json(); if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(); body = b as Record<string, unknown> } catch {
    return NextResponse.json({ error: 'The body must be a JSON object.', field: 'body', code: 'INVALID_INPUT' }, { status: 400, headers: NO_STORE })
  }
  if (body.action !== 'acknowledge') return NextResponse.json({ error: 'action must be acknowledge.', field: 'action', code: 'INVALID_INPUT' }, { status: 400, headers: NO_STORE })
  try {
    const r = await acknowledgeDisputeReview({ disputeId, adminUid: gate.uid, reason: body.reason, requestId: body.requestId })
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code, ...(r.field ? { field: r.field } : {}), ...(r.blockers ? { blockers: r.blockers } : {}) }, { status: r.status, headers: NO_STORE })
    return NextResponse.json(r, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/disputes] acknowledgement failed:', err)
    return NextResponse.json({ error: 'The acknowledgement failed — nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
