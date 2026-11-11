// GET /api/organizer/events/[eventId]/participant-uploads — RD-REG-DOCS-01 · READ-ONLY.
//
// What the registration form builder needs to know about participant documents for ONE event
// (`eventId` = the organizer's draft id, as the wizard holds it):
//
//   → { adminAllowed, blockedBy }   adminAllowed = platform switch && this event's Super Admin switch
//
// The organizer's own Allow File Uploads preference is NOT decided here — it is the saved form
// value the builder already has. A draft that was never published has no event-level permission
// yet, so it is reported as `event_disabled`. Display only: every upload step re-decides on the
// server. Nothing is written.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { resolveOwnedEventSlug } from '@/lib/events/liveEventRef'
import { participantUploadPermission } from '@/lib/registrations/participantUploadsServer'
import type { ParticipantUploadBlock } from '@/lib/registrations/participantUploads'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export interface OrganizerParticipantUploadsResponse {
  adminAllowed: boolean
  /** Why the organizer cannot switch uploads on; null when they can. */
  blockedBy:    Exclude<ParticipantUploadBlock, 'organizer_disabled'> | null
}

export async function GET(
  req: NextRequest, context: { params: Promise<{ eventId: string }> },
): Promise<NextResponse<OrganizerParticipantUploadsResponse | { error: string }>> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status, headers: NO_STORE })
  const { eventId } = await context.params
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })

  const draftSnap = await adminDb.collection('users').doc(authz.workspaceUid).collection('eventDrafts').doc(eventId).get()
  if (!draftSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404, headers: NO_STORE })
  const slug = await resolveOwnedEventSlug(authz.workspaceUid, eventId, draftSnap.data() ?? {})
  if (!slug) return NextResponse.json({ adminAllowed: false, blockedBy: 'event_disabled' }, { headers: NO_STORE })

  const live = await adminDb.collection('events').doc(slug).get()
  const perm = await participantUploadPermission(slug, live.data())
  const blockedBy = perm.blockedBy === 'organizer_disabled' ? null : perm.blockedBy
  return NextResponse.json({ adminAllowed: perm.adminAllowed, blockedBy }, { headers: NO_STORE })
}
