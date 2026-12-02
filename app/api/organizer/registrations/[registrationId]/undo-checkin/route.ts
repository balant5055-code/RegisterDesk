// POST /api/organizer/registrations/[registrationId]/undo-checkin
//
// Reverts a check-in: clears checkedIn flag, removes check-in fields,
// decrements registrationCounters/{slug}.checkedInCount, writes audit entry.
// Idempotent — safe to call if already not checked in.

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }           from '@/lib/team/workspace'
import { uncheckInRegistration, MemberLevelCheckinError, loadOwnedRegistration } from '@/lib/firebase/firestore/registrations'
import { isEventOpenForCheckin }        from '@/lib/checkin/readiness'

export interface UndoCheckInResponse {
  success: boolean
  error?:  string
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ registrationId: string }> },
): Promise<NextResponse<UndoCheckInResponse>> {
  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid

  const { registrationId } = await context.params

  // ── 2. Load + ownership (canonical resolver, M7) ───────────────────────────
  const owned = await loadOwnedRegistration(registrationId, uid)
  if (!owned.ok) return NextResponse.json({ success: false, error: owned.error }, { status: owned.status })

  // ── 2b. Event state — the ONE readiness rule (RD-CHECKIN-AUDIT L1) ─────────
  // The ticket-based /api/checkin/undo refused a cancelled, archived, unpublished or taken-down event; this
  // id-based door to the SAME undo did not, so attendance on a closed event could still be rewritten here.
  // Same rule, same code, both doors.
  if (!await isEventOpenForCheckin(owned.reg.eventSlug)) {
    return NextResponse.json({ success: false, error: 'EVENT_NOT_ACCEPTING_CHECKINS' }, { status: 422 })
  }

  // ── 3. Canonical undo — shared transaction + counter reversal + audit ──────
  // Idempotent (returns success when nothing to undo). Same helper the scanner undo uses.
  // Team Registration 2.0 · Phase 5 — a team whose attendance is kept per member is never undone at booking
  // level (lib/firebase/firestore/registrations MemberLevelCheckinError): a clear 409, never a 500.
  try {
    await uncheckInRegistration(registrationId, uid, { byUid: callerUid, workspaceUid: uid })
  } catch (err) {
    if (err instanceof MemberLevelCheckinError) {
      return NextResponse.json({ success: false, error: 'MEMBER_LEVEL_CHECKIN' }, { status: 409 })
    }
    throw err
  }

  return NextResponse.json({ success: true })
}
