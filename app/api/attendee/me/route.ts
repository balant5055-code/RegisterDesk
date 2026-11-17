// GET /api/attendee/me — current attendee identity from the session cookie.
//
// M2-7 · #4 — the SAME rule as every guarded attendee route (requireAttendee): a session whose stored email is empty or
// not a valid, already-normalized address is NOT a signed-in attendee here either. Before, /me answered
// { authenticated: true, email: '' } for such a session while every data route answered 401.

import { NextResponse }     from 'next/server'
import { requireAttendee }  from '@/lib/attendee/auth'

export async function GET(): Promise<NextResponse> {
  const session = await requireAttendee()
  if (!session) {
    return NextResponse.json({ authenticated: false })
  }
  return NextResponse.json({ authenticated: true, email: session.email })
}
