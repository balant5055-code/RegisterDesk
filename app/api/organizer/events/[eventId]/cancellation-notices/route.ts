// GET /api/organizer/events/[eventId]/cancellation-notices
//
// Phase 5F.3 — the organizer's view of THEIR event's cancellation notices: counts only (the mandatory email, the
// optional WhatsApp — sent / pending / failed / unconfirmed / skipped by reason, incl. capacity skips they can retry from
// the WhatsApp log) for the event's CURRENT cancellation, and the event-level cancellation WhatsApp switch.
//
// Authorization is the established one: the authenticated workspace (authorizeWorkspace), the draft under THAT
// workspace's own path, and the live event resolved by owner + draft (eventSlugForDraft) — another organizer's event
// is simply not found. Nothing personal is returned (no name, address, phone or message), and nothing platform-internal
// beyond whether cancellation WhatsApp is currently available (no credential, no verifier, no Meta detail).

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { eventSlugForDraft } from '@/lib/registrations/eventCancellationProtection'
import { getEventCancellationNoticeSummary } from '@/lib/notifications/cancellationMonitoring'
import { recoverFailedCancellationEmails } from '@/lib/notifications/cancellationEmailRecovery'
import { cancellationWhatsAppPlatformProblem } from '@/lib/whatsapp/eventCancellation'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'

const NO_STORE = { 'Cache-Control': 'no-store' } as const

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status, headers: NO_STORE })
  const uid = authz.workspaceUid
  const { eventId } = await context.params

  const draft = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draft.exists) return NextResponse.json({ success: false, error: 'Event not found' }, { status: 404, headers: NO_STORE })
  const slug = await eventSlugForDraft(uid, eventId)
  if (!slug) return NextResponse.json({ success: true, published: false }, { headers: NO_STORE })

  const ev = await adminDb.collection('events').doc(slug).get()
  const pricing = (ev.get('pricing') ?? {}) as { whatsappCancellationEnabled?: unknown; whatsappEnabled?: unknown }
  const cancelled = ev.get('lifecycleStatus') === 'cancelled'
  const at = ev.get('cancelledAt') as { toMillis?: () => number } | undefined
  const cancelledAtMs = cancelled && typeof at?.toMillis === 'function' ? at.toMillis() : null
  try {
    const [summary, platformProblem] = await Promise.all([
      getEventCancellationNoticeSummary(slug, cancelledAtMs),
      cancellationWhatsAppPlatformProblem().catch(() => 'unavailable'),
    ])
    return NextResponse.json({
      success: true, published: true, eventSlug: slug, cancelled,
      setting: {
        eventCancellationWhatsApp: pricing.whatsappCancellationEnabled === true,
        eventWhatsApp: pricing.whatsappEnabled === true,
        // whether the platform currently offers cancellation WhatsApp at all — a boolean, never the reason's details
        platformAvailable: platformProblem === null,
      },
      email: summary.email,
      whatsapp: summary.whatsapp,
    }, { headers: NO_STORE })
  } catch (err) {
    console.error('[cancellation-notices] summary failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ success: false, error: 'Could not load the cancellation notices. Try again.' }, { status: 500, headers: NO_STORE })
  }
}

// POST /api/organizer/events/[eventId]/cancellation-notices — Batch 7.2 (M-3): resend the MANDATORY cancellation emails of
// the event's CURRENT cancellation that ended `failed` (e.g. a provider outage longer than the outbox's ~22 h of retries).
// The SAME outbox messages are re-armed (lib/notifications/cancellationEmailRecovery): only `failed`
// ones — never a delivered, unconfirmed, pending or in-progress one — each in its own transaction with the actor recorded
// in its `manualRetries`; delivery re-checks everything. Same authorization as GET (the workspace's own draft → its own
// live event), with the `broadcasts` permission every manual message retry requires. Nothing personal is returned.
export async function POST(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'broadcasts')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status, headers: NO_STORE })
  const uid = authz.workspaceUid
  const { eventId } = await context.params

  const draft = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draft.exists) return NextResponse.json({ success: false, error: 'Event not found' }, { status: 404, headers: NO_STORE })
  const slug = await eventSlugForDraft(uid, eventId)
  if (!slug) return NextResponse.json({ success: false, error: 'Event not found' }, { status: 404, headers: NO_STORE })
  const ev = await adminDb.collection('events').doc(slug).get()
  const at = ev.get('cancelledAt') as { toMillis?: () => number } | undefined
  if (ev.get('lifecycleStatus') !== 'cancelled' || typeof at?.toMillis !== 'function') {
    return NextResponse.json({ success: false, error: 'This event is not cancelled, so there are no cancellation emails to resend.' }, { status: 409, headers: NO_STORE })
  }
  try {
    // RD-E360-P5 — while a Super Admin restricts email nothing would go out: say so, and re-arm nothing
    if (await isServiceRestricted(slug, 'email')) {
      return NextResponse.json({ success: false, error: 'Email has been restricted for this event by RegisterDesk, so nothing was sent. You can resend these emails once it is allowed again.' }, { status: 409, headers: NO_STORE })
    }
    const r = await recoverFailedCancellationEmails(slug, at.toMillis(), authz.callerUid || uid)
    return NextResponse.json({ success: true, found: r.found, resent: r.armed, refused: r.refused, more: r.more }, { headers: NO_STORE })
  } catch (err) {
    console.error('[cancellation-notices] recovery failed:', err instanceof Error ? err.message : err)
    return NextResponse.json({ success: false, error: 'Could not resend the cancellation emails. Nothing was sent twice. Try again.' }, { status: 500, headers: NO_STORE })
  }
}
