// GET /api/admin/email-recovery?event=<slug> — Super Admin ONLY (requireSuperAdmin). READ-ONLY.
//
// EMAIL-DELIV-1 — the failed emails of ONE event (an event is REQUIRED: there is no cross-event listing), each with its
// diagnosis, the attendee's name, the address masked, and whether a retry is possible and why not; plus a summary and the
// SES webhook's health. Category / type / date filters are applied by the page over this event's rows.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listEventFailedEmails, SLUG_RE } from '@/lib/email-recovery/server'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const event = (req.nextUrl.searchParams.get('event') ?? '').trim()
  if (!event) return NextResponse.json({ error: 'Select an event first', code: 'EVENT_REQUIRED' }, { status: 400 })
  if (!SLUG_RE.test(event)) return NextResponse.json({ error: 'Invalid event' }, { status: 400 })
  try {
    return NextResponse.json(await listEventFailedEmails(event), { headers: NO_STORE })
  } catch (e) {
    console.error('[admin/email-recovery] list failed:', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Failed to load' }, { status: 500 })
  }
}
