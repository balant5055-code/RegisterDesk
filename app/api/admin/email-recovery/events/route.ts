// GET /api/admin/email-recovery/events?q=<name or slug> — Super Admin ONLY (requireSuperAdmin). READ-ONLY.
//
// EMAIL-DELIV-1 — the events that have failed EMAIL logs, with their failed count, for the recovery page's event selector.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { listEventsWithFailures } from '@/lib/email-recovery/server'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim().slice(0, 100)
  try {
    return NextResponse.json(await listEventsWithFailures(q), { headers: NO_STORE })
  } catch (e) {
    console.error('[admin/email-recovery/events] failed:', e instanceof Error ? e.message : e)
    return NextResponse.json({ error: 'Failed to load' }, { status: 500 })
  }
}
