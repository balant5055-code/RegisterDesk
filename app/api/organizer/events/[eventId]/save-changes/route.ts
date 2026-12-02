// POST /api/organizer/events/[eventId]/save-changes
//
// Syncs the full current draft content to the live events/{slug} document for
// an already-published event. Called by the wizard's "Save Changes" CTA in
// Step 7 when draftStatus === 'published'.
//
// Only content fields are written (eventDetails, pricing, registrationForm,
// accessControl). Lifecycle fields (status, publishedAt, lifecycleStatus, etc.)
// are never touched.
//
// RD-PRICING-SAFETY-01 — the COMMERCIAL part of `pricing` is frozen once an event is
// published: ticket prices, early-bird pricing, free/paid (event and pass), the fee model,
// taxes/fees/discounts, and the set of tickets. The draft is client-writable, so this route
// compares the draft against the LIVE document and refuses (409) any commercial difference —
// the same rule PATCH /edit has always enforced by key. Validation and write happen in ONE
// Firestore transaction over the draft, the live event and the sold counter, so what is
// validated is exactly what is written and a concurrent change forces a retry.
//
// RD-EVENT-COMMERCE-05E — the Fee Collection Method is the one exception: it is organizer-
// editable after publish, but ONLY through PATCH /edit `feeModel` (validated, engine-gated,
// audited). Save Changes therefore neither refuses a draft/live fee-model difference nor copies
// it: the live event keeps its own fee model, whatever the draft says.
//
// Also writes a change-log entry when schedule or venue fields changed,
// identical to the behaviour of the PATCH /edit endpoint.

//
// RD-EDIT-04 — parity with PATCH /edit (Settings):
//   • LIFECYCLE: the shared content-edit rule (lib/events/editing/editEligibility) is applied to the
//     transactional draft — a completed / cancelled / archived / in-review event is refused (409
//     EDIT_LOCKED), although completed and cancelled drafts keep `status: 'published'`.
//   • CONCURRENCY: the wizard sends the draft version it last saw (the x-draft-base-version header,
//     the draft's updatedAt in epoch ms — the same header the draft save uses; the body is never read). If the draft moved since — another tab, a teammate, a Settings edit —
//     nothing is copied (409 DRAFT_CONFLICT): the organizer reviews the latest version first.
//   • HISTORY: the copy's before/after is recorded in events/{slug}/editHistory IN the transaction —
//     the Settings vocabulary (so rollback works unchanged) plus the event-specific sections it moved.
//     A save that changes nothing records nothing, so a repeated click never duplicates an entry.
//   • NOTIFICATION SIGNAL: the response carries notificationRequired / impactfulFields exactly as
//     PATCH /edit does, and the legacy changeLog entry is unchanged. Nothing is sent from here: the
//     organizer sends an update through the existing broadcast flow.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue, Timestamp }     from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import {
  resolveLiveEventRef, liveEventLookupMessage, liveEventLookupStatus,
} from '@/lib/events/liveEventRef'
import { buildLiveContentSync } from '@/lib/events/editing/liveContentSync'
import { queueEventUpdateNotice } from '@/lib/notifications/attendeeEventNotices'
import { contentEditLock, editLockMessage, EDIT_LOCKED_CODE } from '@/lib/events/editing/editEligibility'
import { describeLiveContentChange, isEmptyChange, type LiveContentChange } from '@/lib/events/editing/liveContentHistory'
import { editHistoryCollection, stageEditHistory } from '@/lib/events/editing/editHistory'
import { relevantImpactfulFields } from '@/lib/events/editing/fieldClassification'
import { DRAFT_CONFLICT_CODE, DRAFT_CONFLICT_MESSAGE, DRAFT_VERSION_HEADER, draftVersionOf, parseDraftVersion } from '@/lib/events/draftVersion'
import { schedulePrivatePassLinkSync } from '@/lib/notifications/privatePassLink'

/** A refusal decided inside the transaction — carried out so no write is committed. */
class SaveRefusal extends Error {
  constructor(message: string, readonly status: number, readonly code?: string, readonly extra?: Record<string, unknown>) { super(message) }
}

interface SaveChangesResponse {
  success: boolean
  error?: string
  code?: string
  notificationRequired?: boolean
  impactfulFields?: string[]
  changedFields?: string[]
  contentSections?: string[]
  historyId?: string | null
  /** The draft's new version (epoch ms) — the wizard's baseline for its next save. */
  version?: number
}

export async function POST(
  req:     NextRequest,
  context: { params: Promise<{ eventId: string }> },
): Promise<NextResponse<SaveChangesResponse>> {
  const { eventId } = await context.params

  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ success: false, error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  // RD-EDIT-04 — the version this copy is based on; absent (an older client) ⇒ no check, as before.
  // A header, so the request body is still never read: nothing a client sends widens what is allowed.
  const baseVersion = parseDraftVersion(req.headers.get(DRAFT_VERSION_HEADER))

  // ── 2. Load draft ──────────────────────────────────────────────────────────
  const draftRef  = adminDb.doc(`users/${uid}/eventDrafts/${eventId}`)
  const draftSnap = await draftRef.get()
  if (!draftSnap.exists) {
    return NextResponse.json({ success: false, error: 'Event not found' }, { status: 404 })
  }

  const d       = draftSnap.data() as Record<string, unknown>

  // Only valid for published events
  if (d.status !== 'published') {
    return NextResponse.json(
      { success: false, error: 'Use the publish flow for draft events.' },
      { status: 400 },
    )
  }

  // ── 3. Locate the live document ───────────────────────────────────────────
  //
  // Via the shared resolver, NOT a bare `events/{urlSlug}` read. The draft's urlSlug is
  // written by the browser, so a client-side normalisation can leave it naming nothing —
  // which this route used to report as "Live event document not found.", indistinguishable
  // from an event that genuinely has no public page. The resolver consults
  // `events/{id}.draftId` (server-written, unreachable from any client path) to tell a
  // STALE POINTER from a MISSING DOCUMENT and says which it is.
  //
  // It deliberately does not self-heal: the slug is a public URL, and relinking one is an
  // explicit operation, never a side effect of pressing Save.
  const lookup = await resolveLiveEventRef(eventId, d, uid)
  if (!lookup.ok) {
    if (lookup.reason === 'SLUG_MISMATCH') {
      console.error('[save-changes] draft/live slug mismatch', {
        eventId, draftSlug: lookup.slug, liveSlug: lookup.canonicalSlug,
      })
    }
    return NextResponse.json(
      { success: false, error: liveEventLookupMessage(lookup) },
      { status: liveEventLookupStatus(lookup) },
    )
  }
  const { slug, ref: eventRef } = lookup

  // ── 4. Validate + write, atomically ──────────────────────────────────────
  //
  // Everything that is validated is re-read INSIDE the transaction: the draft (what will be
  // written), the live event (the authoritative baseline) and the per-pass sold counter. A
  // concurrent edit of any of them makes Firestore retry the whole body, so a stale read can
  // never slip a price change or a below-sold capacity past the checks.
  const counterRef = adminDb.collection('registrationCounters').doc(slug)
  const historyRef = editHistoryCollection(slug).doc()
  let impactful: string[] = []
  let recorded: LiveContentChange | null = null
  let version = 0

  try {
    await adminDb.runTransaction(async (txn) => {
      recorded = null
      const [draftNow, liveNow, counterNow] = await Promise.all([
        txn.get(draftRef), txn.get(eventRef), txn.get(counterRef),
      ])
      if (!draftNow.exists) throw new SaveRefusal('Event not found', 404)
      if (!liveNow.exists)  throw new SaveRefusal('Live event document not found.', 404)

      const dn = draftNow.data() as Record<string, unknown>
      const live = liveNow.data() as Record<string, unknown>

      // Re-assert the preconditions checked above against the snapshots being written.
      if (dn.status !== 'published') throw new SaveRefusal('Use the publish flow for draft events.', 400)
      if (typeof live.draftId === 'string' && live.draftId !== eventId) {
        throw new SaveRefusal('This event’s live page belongs to a different draft.', 409)
      }
      // RD-EDIT-04 — the shared lifecycle rule, on the snapshot being copied.
      const lock = contentEditLock(dn)
      if (lock) throw new SaveRefusal(editLockMessage(lock), 409, EDIT_LOCKED_CODE, { lock })
      // RD-EDIT-04 — the organizer copies what THEY last saw, or nothing.
      const current = draftVersionOf(dn)
      if (baseVersion !== null && current !== baseVersion) {
        throw new SaveRefusal(DRAFT_CONFLICT_MESSAGE, 409, DRAFT_CONFLICT_CODE, { serverVersion: current })
      }

      // ── 4a–4d. The copy rule — commercial + identity freeze, value rules, sold-count floor,
      // change-log fields, and exactly which content fields move — lives in ONE place, shared
      // with the resubmit / republish lifecycle transitions (lib/events/editing/liveContentSync).
      const sync = buildLiveContentSync(dn, live, slug, (counterNow.data()?.passCounts ?? {}) as Record<string, number>)
      if (!sync.ok) throw new SaveRefusal(sync.message, sync.status)

      // A concrete stamp (not serverTimestamp) on the DRAFT, so its new version can be returned.
      const draftStamp = Timestamp.now()
      const ts = FieldValue.serverTimestamp()
      txn.update(draftRef, { updatedAt: draftStamp, updatedBy: uid })
      txn.update(eventRef, { ...sync.update, updatedAt: ts, updatedBy: uid })
      // RD-SETTINGS-06 · the change log carries only venue fields the venue type uses (editor defaults are not news).
      const venueType = (x: unknown) => ((x as Record<string, unknown> | null)?.venue as Record<string, unknown> | undefined)?.type as string | undefined
      impactful = relevantImpactfulFields(sync.changed, [venueType(live.eventDetails), venueType(sync.update.eventDetails)])
      version = draftStamp.toMillis()

      // RD-EDIT-04 — the edit-history record, committed with the copy (or not at all).
      const described = describeLiveContentChange(live, sync.update as unknown as Record<string, unknown>)
      if (!isEmptyChange(described)) {
        stageEditHistory(txn, historyRef, {
          editorUid: authz.callerUid, editorName: authz.callerUid,
          changedFields: described.changedFields, impactfulFields: described.impactfulFields,
          reason: null, attendeesNotified: false, isRollback: false,
          before: described.before, after: described.after,
          source: 'wizard',
          contentSections: described.contentSections, sectionValues: described.sectionValues,
        })
        recorded = described
      }
    })
  } catch (err) {
    if (err instanceof SaveRefusal) {
      return NextResponse.json(
        { success: false, error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.extra ?? {}) },
        { status: err.status },
      )
    }
    console.error('[save-changes] Transaction failed:', err)
    return NextResponse.json({ success: false, error: 'Failed to save changes.' }, { status: 500 })
  }

  // ── 5. Change-log (fire-and-forget) ───────────────────────────────────────
  if (impactful.length > 0) {
    adminDb
      .collection('events').doc(slug)
      .collection('changeLog').add({
        changedFields: impactful,
        changedAt:     FieldValue.serverTimestamp(),
        changedBy:     uid,
      })
      .catch(err => console.error('[save-changes] Change-log write failed:', err))
  }

  // RD-PASS-ACCESS G-5 — a pass made Private (or switched back on) on this LIVE event emails the organizer its
  // link; one made public / switched off resets its ledger. Only changed passes send. Idempotent; after the response.
  schedulePrivatePassLinkSync(slug)

  // Assigned inside the transaction callback; read back through a cast (TS narrows it to null here).
  const change = recorded as LiveContentChange | null
  const changedFields = change?.changedFields ?? []
  // EMAIL-REL-2 — tell confirmed attendees about a material change of this LIVE event (date / time / venue / joining
  // details, already filtered to the venue type). Durable notice, created once per distinct change; honours the
  // organizer's "event updates" setting. Never fails the save.
  let attendeeUpdate: string | null = null
  if (change && change.impactfulFields.length > 0) {
    const before = change.before as Record<string, unknown>, after = change.after as Record<string, unknown>
    attendeeUpdate = await queueEventUpdateNotice({
      eventSlug: slug, organizerUid: uid, eventName: String(after.name ?? before.name ?? ''),
      impactfulFields: change.impactfulFields, before, after,
    })
  }
  return NextResponse.json({
    success: true,
    ...(attendeeUpdate ? { attendeeUpdate } : {}),
    // The same signal PATCH /edit returns — computed from the attendee-relevant impactful fields.
    notificationRequired: (change?.impactfulFields ?? []).length > 0,
    impactfulFields: change?.impactfulFields ?? [],
    changedFields,
    contentSections: change?.contentSections ?? [],
    historyId: change ? historyRef.id : null,
    version,
  })
}
