// GET /api/attendee/summary — dashboard totals for the signed-in attendee (P-1).
//
// Firestore COUNT aggregations with exactly the ownership filters of the list routes (the
// session's email) — no record is loaded, so totals stay accurate past any page size.
//
//   200 { registrations, tickets, donations, certificates }
//   401 { error: 'Unauthorized' }           no attendee session
//   503 { error: 'summary_unavailable' }    a count could not be computed — never reported as 0

import { NextResponse }          from 'next/server'
import { requireAttendee }       from '@/lib/attendee/auth'
import { getAttendeeSummary }    from '@/lib/attendee/data'

const NO_STORE = { 'Cache-Control': 'no-store, private' }

export async function GET(): Promise<NextResponse> {
  const session = await requireAttendee()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

  try {
    const summary = await getAttendeeSummary(session.normalizedEmail)
    return NextResponse.json(summary, { headers: NO_STORE })
  } catch (err) {
    console.error('[attendee/summary] count failed', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: 'summary_unavailable' }, { status: 503, headers: NO_STORE })
  }
}
