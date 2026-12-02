// GET /api/organizer/registrations/[registrationId]/ticket-link
//
// Final-audit B2 — the organizer's way into a booking's ticket page. A member-model booking's page requires the signed
// booking token (lib/tickets/bookingAccess); the dashboard authenticates with a bearer token a plain link cannot carry,
// so it asks here for the link. Same gate as every organizer registration action (`registrations`, own workspace);
// a booking of another workspace answers like a missing one. Every other booking gets its plain, historical link.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { bookingTicketPageUrl } from '@/lib/tickets/bookingAccess'

const ID = /^[A-Za-z0-9_-]{1,128}$/

export async function GET(req: NextRequest, context: { params: Promise<{ registrationId: string }> }): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const { registrationId } = await context.params
  if (!ID.test(registrationId ?? '')) return NextResponse.json({ error: 'Registration not found' }, { status: 404 })
  const snap = await adminDb.collection('registrations').doc(registrationId).get()
  const reg = snap.exists ? snap.data() as { organizerUid?: string; memberModel?: unknown } : null
  if (!reg || reg.organizerUid !== authz.workspaceUid) return NextResponse.json({ error: 'Registration not found' }, { status: 404 })
  return NextResponse.json({ url: bookingTicketPageUrl('', registrationId, reg) }, { headers: { 'Cache-Control': 'no-store' } })
}
