// POST /api/organizer/events/[eventId]/resubmit
//
// Resubmit a previously-submitted event for review after edits. Applies to events
// that were REJECTED (returned to draft) or had CHANGES REQUESTED. Because the
// event doc + license already exist from the first submission, resubmit is a
// LIFECYCLE TRANSITION (→ pending_review) — it does NOT re-run the publish
// transaction (which would fail on the existing license).

import { NextRequest, NextResponse, after } from 'next/server'
import { adminDb }              from '@/lib/firebase/admin'
import { authorizeWorkspace }   from '@/lib/team/workspace'
import { applyLifecycleTransition, deriveLifecycleStatus } from '@/lib/events/lifecycle'
import { validateEventPublish } from '@/lib/events/validatePublish'
import { sendEventReviewEmail } from '@/lib/events/reviewNotifications'
import { notifyEventReviewed } from '@/lib/notifications/inbox/notify'
import { governPublish, recordPublish, extractIdentity } from '@/lib/events/governance'
import { liveEventBelongsTo } from '@/lib/events/liveEventRef'
import { checkPublishAgreement, feePolicyApplies, agreementRefusal, buildAgreementRecord } from '@/lib/legal/organizerAgreement'

type Ctx = { params: Promise<{ eventId: string }> }

export async function POST(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const { eventId } = await params

  const draftRef  = adminDb.doc(`users/${uid}/eventDrafts/${eventId}`)
  const draftSnap = await draftRef.get()
  if (!draftSnap.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404 })
  const d = draftSnap.data() as Record<string, unknown>

  const ls = deriveLifecycleStatus(d)
  const reviewStatus = d.reviewStatus

  // Only a rejected draft or a changes_requested event may be resubmitted, and it
  // must have been submitted before (an events/{slug} doc + license exist).
  const eligible = ls === 'changes_requested' || (ls === 'draft' && reviewStatus === 'rejected')
  if (!eligible) {
    return NextResponse.json(
      { error: 'This event cannot be resubmitted. Only rejected or changes-requested events can be resubmitted.' },
      { status: 409 },
    )
  }

  const seo  = (d.eventDetails as Record<string, unknown> | undefined)?.seo as Record<string, unknown> | undefined
  const slug = typeof seo?.urlSlug === 'string' && seo.urlSlug ? seo.urlSlug : null
  if (!slug) return NextResponse.json({ error: 'Event has not been submitted before' }, { status: 400 })
  const eventSnap = await adminDb.collection('events').doc(slug).get()
  // RD-CE-FIX C1 · the slug came from the client-writable draft: the live doc must be THIS draft's.
  if (!eventSnap.exists || !liveEventBelongsTo(eventSnap.data(), uid, eventId)) {
    return NextResponse.json({ error: 'Event has not been submitted before' }, { status: 400 })
  }

  // ── Reuse the SHARED publish validation engine (no duplicated rules) — identical to
  //    republish, so resubmit and republish run ONE publish-validation pipeline (RD-EVENTS-01
  //    Phase 3.1 parity). A content-broken event is rejected here rather than reaching review. ─
  const validation = validateEventPublish({
    status:               d.status               as string,
    pricing:              d.pricing              as Record<string, unknown> | null,
    eventDetails:         d.eventDetails         as Record<string, unknown> | null,
    communicationBilling: d.communicationBilling as Record<string, unknown> | null | undefined,
    registrationForm:     d.registrationForm     as Record<string, unknown> | null | undefined,
    eventType:            typeof d.eventType    === 'string' ? d.eventType    : null,
    eventSubtype:         typeof d.eventSubtype === 'string' ? d.eventSubtype : null,
  })
  if (!validation.canPublish) {
    return NextResponse.json(
      { canPublish: false, reason: validation.reason, blockers: validation.blockers },
      { status: 403 },
    )
  }

  // ── PUBLISH GOVERNANCE (M2): resubmit is a publish path (→ review → live), so it must
  //    pass the SAME identity gateway as publish/republish. A rejected / changes-requested
  //    event cannot be morphed (name/date/venue) and resubmitted under the existing license
  //    without classification — a major change is blocked (Duplicate as New Event), a moderate
  //    one needs confirmation. Reuses governPublish (the ONE governance path; no duplication). ─
  let body: Record<string, unknown> | null = null
  try { body = await req.json() } catch { body = null }
  const confirmed = body?.confirmIdentityChange === true

  // RD-B7 Task 9 — re-entering review is a new act of submission: the organizer accepts the CURRENT
  // Publish Agreement again (an earlier acceptance is never reused). Checked before anything is
  // written; the paid/free decision comes from the stored draft, never the request.
  const agreementCheck = checkPublishAgreement(body?.agreement, { paidEvent: feePolicyApplies(d) })   // RD-B11 D3
  if (!agreementCheck.ok) {
    const refusal = agreementRefusal(agreementCheck)
    return NextResponse.json({ success: false, canPublish: false, reason: refusal.reason, error: refusal.error }, { status: refusal.status })
  }
  const agreement = buildAgreementRecord({
    check: agreementCheck, organizerUid: uid, acceptedBy: authz.callerUid, eventId, action: 'resubmit',
  })

  const gov = await governPublish({ eventId, draft: d, slug, confirmed })
  if (!gov.ok) {
    return NextResponse.json(
      {
        canPublish: false,
        reason:     gov.decision === 'warn' ? 'IDENTITY_CONFIRMATION_REQUIRED' : 'IDENTITY_CHANGED',
        error:      gov.reason,
        governance: {
          decision: gov.decision as 'warn' | 'block', level: gov.level, changedFields: gov.changedFields,
          requiresConfirmation: gov.requiresConfirmation, suggestDuplicate: gov.suggestDuplicate,
        },
      },
      { status: gov.decision === 'warn' ? 409 : 403 },
    )
  }

  // callerUid (not the workspace owner) is who resubmitted — a team member acting for the owner.
  // RD-REVIEW-02 — the transition opens a NEW review cycle and ends the previous cycle's deadline in
  // the same transaction; it refuses (409 DEADLINE_PASSED) once the last deadline has passed, even
  // if the scheduler has not closed the event yet — the server, not the countdown, decides.
  const result = await applyLifecycleTransition(uid, eventId, 'resubmit', undefined, undefined, authz.callerUid, {
    expectedStatus: ls,
    agreement,
  })
  if (!result.success) {
    return NextResponse.json({ success: false, error: result.error, code: result.code ?? null }, { status: result.statusCode })
  }

  // Record this publish against the immutable identity baseline (bumps publishCount;
  // captures the baseline lazily for legacy events) — identical to republish.
  const tier = typeof d.licenseTier === 'string' ? d.licenseTier : 'starter'
  void recordPublish(eventId, extractIdentity(d), { orderId: `lic_${eventId}`, tier, slug })
    .catch(e => console.error('[resubmit] baseline record failed (non-fatal):', eventId, e))

  const info      = (d.eventDetails as Record<string, unknown> | undefined)?.info as Record<string, unknown> | undefined
  const eventName = typeof info?.name === 'string' ? info.name : 'Your event'
  // Schedule via after() (not a dangling void) so the email + organizer WhatsApp
  // complete after the response instead of being cut off when the route returns —
  // matches the publish/review sites (reviewNotifications header requirement).
  // RD-SRCH-NTF WP2 · CP2 — the in-app item is written (awaited) before the response; email + WhatsApp stay in after().
  await notifyEventReviewed({ workspaceUid: uid, eventName, kind: 'resubmitted', eventId, occurrenceId: result.reviewEntryId })
  after(() => sendEventReviewEmail({ organizerUid: uid, eventName, kind: 'resubmitted', eventId, occurrenceId: result.reviewEntryId }))

  return NextResponse.json(
    { success: true, lifecycleStatus: result.lifecycleStatus, reviewCycleId: result.reviewCycleId ?? null },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
