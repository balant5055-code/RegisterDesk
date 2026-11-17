// POST /api/attendee/auth/sessions — "Sign out of all devices" (Attendee Auth Batch F · F1).
//
// Ends EVERY attendee session for the signed-in attendee's email — this device and every other one,
// whatever method established it — by raising the session epoch (lib/attendee/auth ·
// revokeAttendeeSessions). Then clears this device's cookie.
//
// • The email comes ONLY from the verified session record (requireAttendee) — never from the request —
//   so a caller can only ever revoke their own sessions.
// • Organizer sessions are untouched: organizers never hold an attendee_session cookie, and the epoch
//   collection is attendee-only.
// • A revocation that did not happen is never reported as done: a failure answers 503 and leaves the
//   cookie in place (the attendee can retry).

import { NextResponse } from 'next/server'
import { requireAttendee, revokeAttendeeSessions, destroyAttendeeSession } from '@/lib/attendee/auth'

export const dynamic = 'force-dynamic'

export async function POST(): Promise<NextResponse> {
  const session = await requireAttendee()
  if (!session) return NextResponse.json({ error: 'Not signed in.' }, { status: 401 })

  try {
    await revokeAttendeeSessions(session.normalizedEmail, 'sign_out_everywhere')
  } catch (err) {
    console.error('[attendee/sessions] revocation failed', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: 'Could not sign out of all devices. Please try again.' }, { status: 503 })
  }

  await destroyAttendeeSession()
  return NextResponse.json({ success: true })
}
