// POST /api/admin/email-recovery/reveal — Super Admin ONLY (requireSuperAdmin).
// Body: { eventSlug: string, logId: string, reason: string }
//
// EMAIL-DELIV-1 — the FULL recipient address of one failed email of the selected event, for a Super Admin who needs to
// verify it (e.g. before asking about an SES suppression). Addresses are masked everywhere else; every reveal is audited
// (emailRecoveryAudit: who, when, why — the address only as a hash). Changes nothing.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { revealRecipient, REASON_MIN, REASON_MAX } from '@/lib/email-recovery/server'

export const dynamic = 'force-dynamic'
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  let body: { eventSlug?: unknown; logId?: unknown; reason?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }
  const eventSlug = typeof body.eventSlug === 'string' ? body.eventSlug.trim() : ''
  const logId = typeof body.logId === 'string' ? body.logId.trim() : ''
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!eventSlug) return NextResponse.json({ error: 'Select an event first', code: 'EVENT_REQUIRED' }, { status: 400 })
  if (reason.length < REASON_MIN || reason.length > REASON_MAX) {
    return NextResponse.json({ error: `A reason of ${REASON_MIN}–${REASON_MAX} characters is required to reveal an address` }, { status: 400 })
  }
  const r = await revealRecipient(eventSlug, logId, gate.uid, reason)
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status })
  return NextResponse.json({ email: r.email }, { headers: NO_STORE })
}
