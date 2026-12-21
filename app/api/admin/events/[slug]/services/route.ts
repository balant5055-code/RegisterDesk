// GET /api/admin/events/[slug]/services            — Event 360 Operations + Business: one event's services
// GET /api/admin/events/[slug]/services?view=usage&cursor=…   — the next page of allowance usage history
//
// RD-E360-P2 · READ-ONLY. Super Admin only (requireSuperAdmin — ADMIN_UIDS; the same gate as Wallet Management,
// whose getEventWalletDetail this composes). Lazy: fetched only when the Operations or Business tab opens; no
// polling. Every read is scoped to the event's own owner and draft id (lib/admin/event360Services.ts). Nothing is
// written — not even an audit row: displaying data is not an action.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { captureError } from '@/lib/monitoring/sentry'
import { E360_ID_RE, eventIdentity, readEvent360Services, readUsagePage } from '@/lib/admin/event360Services'
import { EVENT_SERVICE_ALLOWANCES, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import { adminDb } from '@/lib/firebase/admin'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const { slug } = await ctx.params
  if (!E360_ID_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })
  try {
    if (req.nextUrl.searchParams.get('view') === 'usage') {
      const id = await eventIdentity(slug)
      if (!id) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
      if (!id.draftId) return NextResponse.json({ rows: [], nextCursor: null, note: 'This event has no draft id.' }, { headers: NO_STORE })
      // Only the event owner's ledger: another organizer's ledger under the same draft id is never listed.
      const l = await adminDb.collection(EVENT_SERVICE_ALLOWANCES).doc(id.draftId).get()
      if (!l.exists || (l.data() as ServiceLedgerDoc).organizerUid !== id.owner) {
        return NextResponse.json({ rows: [], nextCursor: null, note: 'This event has no prepaid service ledger.' }, { headers: NO_STORE })
      }
      return NextResponse.json(await readUsagePage(id.draftId, req.nextUrl.searchParams.get('cursor')), { headers: NO_STORE })
    }
    const services = await readEvent360Services(slug)
    return services
      ? NextResponse.json(services, { headers: NO_STORE })
      : NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
  } catch (err) {
    captureError(err, { scope: 'admin.event360.services' })
    return NextResponse.json({ error: 'Could not load this event\u2019s services. Please try again.' }, { status: 500, headers: NO_STORE })
  }
}
