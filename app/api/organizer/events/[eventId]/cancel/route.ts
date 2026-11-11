// POST /api/organizer/events/[eventId]/cancel
//
// Thin wrapper — delegates to applyLifecycleTransition with action='cancel'.
// Body: { cancelReason: string }

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { applyLifecycleTransition }  from '@/lib/events/lifecycle'
import { eventSlugForDraft, protectCancelledEvent } from '@/lib/registrations/eventCancellationProtection'
import type { StatusChangeResponse } from '@/types/events'

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ eventId: string }> },
): Promise<NextResponse<StatusChangeResponse>> {
  const { eventId } = await context.params

  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  let body: Record<string, unknown>
  try { body = await req.json() } catch { body = {} }

  const cancelReason = typeof body.cancelReason === 'string' ? body.cancelReason : undefined

  const result = await applyLifecycleTransition(uid, eventId, 'cancel', cancelReason)

  // F-07 — protect the event's paid registrations now (cancellation liabilities + settlement holds), within a budget;
  // the registration-reconciliation cron resumes an unfinished pass. The release job already refuses the event's
  // settlements until the pass completes, so a failure here delays protection but never releases money.
  if (result.success) {
    const slug = await eventSlugForDraft(uid, eventId).catch(() => null)
    if (slug) await protectCancelledEvent(slug, { budgetMs: 8_000 }).catch(err => console.error('[events/cancel] cancellation protection deferred to cron:', err))
  }

  return NextResponse.json(
    { success: result.success, lifecycleStatus: result.lifecycleStatus, error: result.error },
    { status: result.statusCode },
  )
}
