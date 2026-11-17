// Shared GET handler body for the attendee list routes — server-only (P-1).
//
// One place decides the list routes' error contract so the four routes cannot drift:
//   401 { error: 'Unauthorized' }     no attendee session (unchanged)
//   400 { error: 'invalid_cursor' }   malformed / tampered / wrong-list / cross-attendee cursor
//   500 { error: 'Failed to load' }   anything else (logged by name only)
// Ownership is ALWAYS the session's email; nothing in the request names an owner.

import { NextRequest, NextResponse } from 'next/server'
import { requireAttendee }           from '@/lib/attendee/auth'
import { InvalidCursorError, type Page, type PageOpts } from '@/lib/attendee/data'

const NO_STORE = { 'Cache-Control': 'no-store, private' }

export async function handleAttendeeList<T>(
  req: NextRequest,
  list: (normalizedEmail: string, opts: PageOpts) => Promise<Page<T>>,
  label: string,
): Promise<NextResponse> {
  const session = await requireAttendee()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { searchParams } = req.nextUrl
  try {
    const result = await list(session.normalizedEmail, {
      limit:  parseInt(searchParams.get('limit') ?? '', 10) || undefined,
      cursor: searchParams.get('cursor') || undefined,
    })
    return NextResponse.json(result, { headers: NO_STORE })
  } catch (err) {
    if (err instanceof InvalidCursorError) {
      return NextResponse.json({ error: 'invalid_cursor' }, { status: 400, headers: NO_STORE })
    }
    console.error(`[attendee/${label}] list failed`, { error: err instanceof Error ? err.name : 'unknown' })
    return NextResponse.json({ error: 'Failed to load' }, { status: 500, headers: NO_STORE })
  }
}
