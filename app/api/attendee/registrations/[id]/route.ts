// GET /api/attendee/registrations/[id] — M2-2: ONE registration's details for its attendee.
//
// Identity comes ONLY from the verified attendee session (requireAttendee → normalizedEmail).
// Nothing in the request names an owner: no email, uid, order, payment or refund id is read
// from the query or body — the path segment is the only input, and it is just the id asked
// about. Validation, ownership, the field allow-list, event visibility and ticket validity all
// live in the M2-1 service (lib/attendee/registrationDetail); this route adds transport only.
//
// Contract (every response carries Cache-Control: no-store, private):
//   200 { registration: AttendeeRegistrationDetailResponse }  (lib/attendee/registrationDetailResponse)
//   401 { error: 'Unauthorized' }   no / expired attendee session (the portal redirects to login)
//   404 { error: 'Not found' }      ONE body for missing, malformed, another attendee's, or an
//                                    owner-less registration — never a 403, never a reason
//   500 { error: 'Failed to load' } anything unexpected; logged by error NAME only — never the
//                                    id, the email or the message
//
// The 200 body is built EXPLICITLY from the service result (toAttendeeRegistrationResponse):
//   • the registration status is OMITTED — used server-side only to choose the ticket note;
//   • ticket.note  (H-1/H-2): one of three approved, amount-free sentences — never M0's note;
//   • ticket.label (M-2): only labels M0 is known to produce, else "Status unavailable".
// valid / voided / pageUrl and every other field are the M2-1 service's, unchanged.

import { NextResponse } from 'next/server'
import { requireAttendee } from '@/lib/attendee/auth'
import { getAttendeeRegistrationDetail } from '@/lib/attendee/registrationDetail'
import { toAttendeeRegistrationResponse } from '@/lib/attendee/registrationDetailResponse'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store, private' }

type Params = { params: Promise<{ id: string }> }

export async function GET(_req: Request, { params }: Params): Promise<NextResponse> {
  try {
    const session = await requireAttendee()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: NO_STORE })

    const { id } = await params
    const registration = await getAttendeeRegistrationDetail(id, session.normalizedEmail)
    if (!registration) return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE })

    return NextResponse.json({ registration: toAttendeeRegistrationResponse(registration) }, { headers: NO_STORE })
  } catch (err) {
    console.error('[attendee/registration-detail] failed', { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: 'Failed to load' }, { status: 500, headers: NO_STORE })
  }
}
