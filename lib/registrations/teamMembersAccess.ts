// Team Registration 2.0 · Phase 4 — the ONE authorization gate for every organizer member endpoint.
//
//   1. the caller holds `registrations` on the workspace, and is assigned to THIS event (authorizeEvent —
//      the same rule every per-event organizer route uses);
//   2. the teamMembersV2 flag is ON — otherwise the feature does not exist (404), fail-closed;
//   3. the event is this workspace's PUBLISHED event, with a live slug proven to belong to it
//      (resolveOwnedEventSlug — the registrations list's own ownership rule).
// The returned (workspaceUid, eventSlug) pair is what every query in teamMembersQuery re-checks per document.

import { NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeEvent } from '@/lib/team/workspace'
import { resolveOwnedEventSlug } from '@/lib/events/liveEventRef'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'

export type TeamMembersAccess =
  | { ok: true; workspaceUid: string; eventSlug: string; /** Phase 10 — the authenticated person (recorded on member actions). */ callerUid: string }
  | { ok: false; response: NextResponse }

export const TEAM_MEMBERS_DISABLED = 'TEAM_MEMBERS_DISABLED'

export async function authorizeTeamMembers(req: Request, eventId: string): Promise<TeamMembersAccess> {
  const deny = (status: number, error: string): TeamMembersAccess =>
    ({ ok: false, response: NextResponse.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } }) })

  const authz = await authorizeEvent(req, 'registrations', eventId)
  if (!authz.ok) return deny(authz.status, authz.error)
  if (!await isTeamMembersV2Enabled()) return deny(404, TEAM_MEMBERS_DISABLED)
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(eventId)) return deny(404, 'Event not found')

  const draftSnap = await adminDb.doc(`users/${authz.workspaceUid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) return deny(404, 'Event not found')
  const draft = draftSnap.data() as Record<string, unknown>
  if (draft.status !== 'published') return deny(403, 'Event is not published')
  const slug = await resolveOwnedEventSlug(authz.workspaceUid, eventId, draft)
  if (!slug) return deny(404, 'Event not found')
  return { ok: true, workspaceUid: authz.workspaceUid, eventSlug: slug, callerUid: authz.callerUid }
}
