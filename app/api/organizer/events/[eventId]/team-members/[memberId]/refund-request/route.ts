// GET  /api/organizer/events/[eventId]/team-members/[memberId]/refund-request → what this member's place is worth, or
//      why the booking's records do not establish it (a preview; nothing is written).
// POST /api/organizer/events/[eventId]/team-members/[memberId]/refund-request   { reason }
//
// Team Registration 2.0 · Phase 10 — a refund REQUEST for one CANCELLED member's place, through the existing
// organizer refund-request workflow (Super Admin review → the protected gateway refund service). The amount is
// NEVER taken from the request: it is computed on the server from the booking and its payment
// (lib/refunds/memberRefund), and refused whenever a coupon, fees or the pricing make it a matter of policy.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeTeamMembers } from '@/lib/registrations/teamMembersAccess'
import { organizerStatusGuard } from '@/lib/admin/organizerStatus'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { createRefundRequest } from '@/lib/refunds/refundRequests'
import { memberRefundPlan } from '@/lib/refunds/memberRefund'
import { REGISTRATION_MEMBERS_COLLECTION } from '@/lib/registrations/teamMembers'

type Ctx = { params: Promise<{ eventId: string; memberId: string }> }

async function ownMember(memberId: string, workspaceUid: string, eventSlug: string) {
  const snap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId).get()
  const m = snap.exists ? snap.data() as Record<string, unknown> : null
  return m && m.organizerUid === workspaceUid && m.eventSlug === eventSlug && typeof m.registrationId === 'string' ? m : null
}

export async function GET(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const { eventId, memberId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  const m = await ownMember(memberId, access.workspaceUid, access.eventSlug)
  if (!m) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
  const regId = m.registrationId as string
  const [reg, intent] = await Promise.all([
    adminDb.collection('registrations').doc(regId).get(),
    adminDb.collection('paymentIntents').where('registrationId', '==', regId).limit(1).get(),
  ])
  const plan = memberRefundPlan(reg.exists ? reg.data()! : null, intent.empty ? null : intent.docs[0].data())
  return NextResponse.json(
    plan.ok ? { eligible: true, amountPaise: plan.amountPaise } : { eligible: false, code: plan.code, reason: plan.error },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}

export async function POST(req: NextRequest, context: Ctx): Promise<NextResponse> {
  const { eventId, memberId } = await context.params
  const access = await authorizeTeamMembers(req, eventId)
  if (!access.ok) return access.response
  const blocked = await organizerStatusGuard(access.workspaceUid)
  if (blocked) return NextResponse.json({ error: blocked.message, code: blocked.code }, { status: 403 })
  const body = await req.json().catch(() => ({})) as { reason?: unknown }
  const reason = parseFinancialReason(body.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: reason.code }, { status: 400 })
  const m = await ownMember(memberId, access.workspaceUid, access.eventSlug)
  if (!m) return NextResponse.json({ error: 'Member not found' }, { status: 404 })
  const r = await createRefundRequest({
    registrationId: m.registrationId as string, workspaceUid: access.workspaceUid, callerUid: access.callerUid,
    amountPaise: undefined, reason: reason.reason, requestKey: `member_${memberId}`.slice(0, 64), member: { memberId },
  })
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status })
  return NextResponse.json({ request: r.request, duplicate: r.duplicate }, { status: r.duplicate ? 200 : 201 })
}
