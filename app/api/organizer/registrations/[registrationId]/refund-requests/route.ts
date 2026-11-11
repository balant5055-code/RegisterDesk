// GET/POST /api/organizer/registrations/[registrationId]/refund-requests
//
// P1 — the organizer REQUESTS a refund on behalf of an attendee; a Super Admin reviews it
// (app/api/admin/refund-requests). This route NEVER refunds: it does not call a payment gateway, does not change
// the registration's payment state, does not debit a wallet and does not remove a hold.
//
//   GET  → server-computed eligibility (charged, previously refunded, remaining, why a request is not possible)
//          and the registration's request history (each open request reconciled with the gateway outcome first)
//   POST { amountPaise, reason, requestKey } → records ONE request (transaction; at most one open per registration;
//          idempotent by requestKey). The amount, the payment, its refunds and the organizer are all re-read on
//          the server — nothing the browser sends about them is trusted.
//
// Auth: an authenticated workspace member with the `registrations` permission; the registration must belong to
// that workspace (organizerUid). A suspended organizer cannot submit.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { organizerStatusGuard } from '@/lib/admin/organizerStatus'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { readRefundRequestContext, createRefundRequest } from '@/lib/refunds/refundRequests'

export const dynamic = 'force-dynamic'

const REQUEST_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/
type Ctx = { params: Promise<{ registrationId: string }> }

export async function GET(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const { registrationId } = await context.params
  if (!registrationId) return NextResponse.json({ error: 'registrationId is required' }, { status: 400 })
  const r = await readRefundRequestContext(registrationId, authz.workspaceUid)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ eligibility: r.eligibility, requests: r.requests }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const blocked = await organizerStatusGuard(authz.workspaceUid)
  if (blocked) return NextResponse.json({ error: blocked.message, code: blocked.code }, { status: 403 })
  const { registrationId } = await context.params
  if (!registrationId) return NextResponse.json({ error: 'registrationId is required' }, { status: 400 })
  let body: { amountPaise?: unknown; reason?: unknown; requestKey?: unknown } = {}
  try { body = await req.json() as typeof body } catch { body = {} }
  const reason = parseFinancialReason(body.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: reason.code }, { status: 400 })
  if (typeof body.requestKey !== 'string' || !REQUEST_KEY_RE.test(body.requestKey)) {
    return NextResponse.json({ error: 'A request key (8–64 characters) is required.', code: 'INVALID_REQUEST_KEY' }, { status: 400 })
  }
  const r = await createRefundRequest({
    registrationId, workspaceUid: authz.workspaceUid, callerUid: authz.callerUid,
    amountPaise: body.amountPaise, reason: reason.reason, requestKey: body.requestKey,
  })
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
  return NextResponse.json({ request: r.request, duplicate: r.duplicate }, { status: r.duplicate ? 200 : 201 })
}
