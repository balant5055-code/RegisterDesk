// GET /api/attendee/tickets — downloadable tickets for the signed-in attendee.
// Ownership is derived from the session email; no client email/id is trusted.
// P-1: keyset pagination with signed cursors (lib/attendee/listCursor). Query: ?limit=&cursor=
// Response: { items, nextCursor } (unchanged shape). A bad cursor ⇒ 400 { error: 'invalid_cursor' }.

import { NextRequest, NextResponse } from 'next/server'
import { listAttendeeTickets } from '@/lib/attendee/data'
import { handleAttendeeList } from '@/lib/attendee/listRoute'

export async function GET(req: NextRequest): Promise<NextResponse> {
  return handleAttendeeList(req, listAttendeeTickets, 'tickets')
}
