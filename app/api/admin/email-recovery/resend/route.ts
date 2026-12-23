// POST /api/admin/email-recovery/resend — Super Admin ONLY (requireSuperAdmin).
// Body: { eventSlug: string, logIds: string[] (1–25), reason: string, dryRun?: boolean }   dryRun defaults to TRUE.
//
// EMAIL-DELIV-1 — retry failed emails of ONE event through lib/email-recovery/server (resendFailedEmails). The event is
// required, and every selected log is re-checked to belong to it (a log of another event is refused). Every live check
// runs for each log — the diagnosis, the event gate, both suppression lists (the Amazon SES account list read-only; SES
// unable to answer ⇒ refused), eligibility, restriction, the retry limit and the outbox's delivered marker — and a
// duplicate or concurrent request is refused by the per-log claim. A dry run checks everything and sends nothing; a real
// run needs a reason, and returns separate succeeded / failed / skipped counts.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { resendFailedEmails, summarizeResults, BULK_MAX, REASON_MIN, REASON_MAX, SLUG_RE } from '@/lib/email-recovery/server'

export const dynamic = 'force-dynamic'
export const maxDuration = 300
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  let body: { eventSlug?: unknown; logIds?: unknown; reason?: unknown; dryRun?: unknown }
  try { body = await req.json() as typeof body } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }) }

  const eventSlug = typeof body.eventSlug === 'string' ? body.eventSlug.trim() : ''
  if (!eventSlug) return NextResponse.json({ error: 'Select an event first', code: 'EVENT_REQUIRED' }, { status: 400 })
  if (!SLUG_RE.test(eventSlug)) return NextResponse.json({ error: 'Invalid event' }, { status: 400 })
  const logIds = Array.isArray(body.logIds) ? body.logIds.filter((x): x is string => typeof x === 'string') : []
  if (logIds.length === 0) return NextResponse.json({ error: 'Choose at least one email' }, { status: 400 })
  if (logIds.length > BULK_MAX) return NextResponse.json({ error: `At most ${BULK_MAX} emails per retry` }, { status: 400 })
  const dryRun = body.dryRun !== false
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (!dryRun && (reason.length < REASON_MIN || reason.length > REASON_MAX)) {
    return NextResponse.json({ error: `A reason of ${REASON_MIN}–${REASON_MAX} characters is required` }, { status: 400 })
  }
  const results = await resendFailedEmails(eventSlug, logIds, gate.uid, reason, { dryRun })
  return NextResponse.json({ dryRun, eventSlug, results, summary: summarizeResults(results) }, { headers: NO_STORE })
}
