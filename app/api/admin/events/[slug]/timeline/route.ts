// GET /api/admin/events/[slug]/timeline?limit=&cursor= — Event 360 merged chronological trail (Governance, lazy).
//
// SUPER ADMIN ONLY (it lists licence, coupon and other commercial actions). RD-E360-P5: one page at a time, newest
// first, merged by lib/admin/event360History from the EXISTING records — review history, the admin audit trail, the
// licence history, the event's own timestamps and the publish baseline. Nothing is inferred for actions that were never
// recorded. Default 25 entries a page, at most 50; a page never returns attendee details.
//
// Reads per page (limit L): 1 event + at most (L+1) audit + (L+1) review + one name per distinct person, plus — until
// those are fully shown — the licence history (≤200) and the baseline (1), plus 1 for the review period's start.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { requireSuperAdmin }         from '@/lib/admin/financialGuard'
import { decodeHistoryCursor, readEventHistoryPage, HISTORY_PAGE_DEFAULT, HISTORY_PAGE_MAX } from '@/lib/admin/event360History'
import type { Event360Timeline }     from '@/lib/admin/event360Types'

interface RouteContext { params: Promise<{ slug: string }> }

const NO_STORE = { 'Cache-Control': 'no-store' }
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

export async function GET(req: NextRequest, ctx: RouteContext): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response

  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })

  const q = new URL(req.url).searchParams
  const rawLimit = q.get('limit')
  const limit = rawLimit === null ? HISTORY_PAGE_DEFAULT : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > HISTORY_PAGE_MAX) {
    return NextResponse.json({ error: `limit must be a whole number from 1 to ${HISTORY_PAGE_MAX}.`, code: 'INVALID_LIMIT' }, { status: 400, headers: NO_STORE })
  }
  const rawCursor = q.get('cursor')
  const after = rawCursor ? decodeHistoryCursor(slug, rawCursor) : null
  if (rawCursor && !after) {
    return NextResponse.json({ error: 'This page link is not valid for this event. Reload the history.', code: 'INVALID_CURSOR' }, { status: 400, headers: NO_STORE })
  }

  const eventSnap = await adminDb.collection('events').doc(slug).get()
  if (!eventSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404, headers: NO_STORE })

  try {
    const page = await readEventHistoryPage({ slug, event: eventSnap.data() as Record<string, unknown>, after, limit })
    return NextResponse.json(page satisfies Event360Timeline, { headers: NO_STORE })
  } catch (err) {
    // An incomplete trail is never shown as a complete one.
    console.error('[admin/events/timeline] read failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'The history could not be loaded. Try again.' }, { status: 503, headers: NO_STORE })
  }
}
