// POST /api/organizer/events/[eventId]/status
//
// Drives all organizer-initiated lifecycle transitions except draft→published
// (which is handled by /api/events/publish).
//
// Body: { action: LifecycleAction, cancelReason?: string }

import { NextRequest, NextResponse }  from 'next/server'
import { authorizeWorkspace }         from '@/lib/team/workspace'
import { applyLifecycleTransition }   from '@/lib/events/lifecycle'
import { eventSlugForDraft, protectCancelledEvent } from '@/lib/registrations/eventCancellationProtection'
import type { LifecycleAction, StatusChangeResponse } from '@/types/events'

const VALID_ACTIONS = new Set<LifecycleAction>([
  'close_registrations',
  'reopen_registrations',
  'complete',
  'cancel',
  'archive',
  'unpublish',
])

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ eventId: string }> },
): Promise<NextResponse<StatusChangeResponse>> {
  const { eventId } = await context.params

  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  // ── 2. Parse body ──────────────────────────────────────────────────────────
  let body: Record<string, unknown>
  try { body = await req.json() } catch { body = {} }

  const action       = body.action as LifecycleAction | undefined
  const cancelReason = typeof body.cancelReason === 'string' ? body.cancelReason : undefined

  if (!action || !VALID_ACTIONS.has(action)) {
    return NextResponse.json({ success: false, error: 'Invalid action' }, { status: 400 })
  }

  // ── 3. Delegate to shared transition logic ─────────────────────────────────
  const result = await applyLifecycleTransition(uid, eventId, action, cancelReason, undefined, authz.callerUid)

  // Phase 5F.1 — a cancellation through THIS route starts the event's cancellation protection pass immediately (paid
  // registrations protected, attendee cancellation emails staged), exactly as /api/organizer/events/[eventId]/cancel
  // does — the same functions, the same budget. The pass is idempotent (its marker is keyed by the cancellation), and
  // the registration-reconciliation cron still finishes or recovers it. Every other action is untouched.
  if (result.success && action === 'cancel') {
    const slug = await eventSlugForDraft(uid, eventId).catch(() => null)
    if (slug) await protectCancelledEvent(slug, { budgetMs: 8_000 }).catch(err => console.error('[events/status] cancellation protection deferred to cron:', err))
  }

  // RD-PASS-ACCESS G-5 — reopening registrations puts the event back on sale: email any Private-pass link not
  // yet sent (idempotent per pass activation; a link already emailed is never re-sent). Loaded lazily and run
  // after the response, so it can never affect this transition.
  if (result.success && action === 'reopen_registrations') {
    void import('@/lib/notifications/privatePassLink')
      .then(m => m.schedulePrivatePassLinkSyncForDraft(uid, eventId))
      .catch(() => undefined)
  }

  return NextResponse.json(
    { success: result.success, lifecycleStatus: result.lifecycleStatus, error: result.error },
    { status: result.statusCode },
  )
}
