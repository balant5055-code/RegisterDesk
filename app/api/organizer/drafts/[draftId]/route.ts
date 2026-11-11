// DELETE /api/organizer/drafts/[draftId]
//
// Permanently deletes a draft event. Only allowed when the event is in 'draft'
// lifecycle status. If the draft was previously published and then unpublished,
// the corresponding events/{slug} document is also deleted.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue, Timestamp }     from 'firebase-admin/firestore'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { deriveLifecycleStatus }     from '@/lib/events/lifecycle'
import { isReviewClosed }            from '@/lib/events/lifecycleStateMachine'
import { getEventTypeAvailability }  from '@/lib/events/eventTypeAvailabilityServer'
import { isEventTypeAvailable, EVENT_TYPE_UNAVAILABLE_CODE, EVENT_TYPE_UNAVAILABLE_MESSAGE } from '@/lib/events/eventTypeAvailability'
import { EVENT_LICENSES_COLLECTION, LICENSE_ORDERS_COLLECTION } from '@/lib/licensing/schema'
import { sanitizeDraftPayload, pinPublishedDraftFields, serializeDraft } from '@/lib/events/draftWrite'
import { resolveOwnedEventSlug, liveEventBelongsTo } from '@/lib/events/liveEventRef'
import { galleryChangeProblem, galleryOf } from '@/lib/events/galleryLimits'
import { supersededActivationOrderId, RAZORPAY_ORDER_ID_RE } from '@/lib/licensing/manualRefundHold'
import { contentEditLock, changedContentFields, editLockMessage, EDIT_LOCKED_CODE } from '@/lib/events/editing/editEligibility'
import { guardDraftEventDetails } from '@/lib/events/editing/draftDetailsGuard'
import {
  DRAFT_CONFLICT_CODE, DRAFT_CONFLICT_MESSAGE, DRAFT_VERSION_HEADER, DRAFT_VERSION_REQUIRED_CODE, DRAFT_VERSION_REQUIRED_MESSAGE,
  draftVersionOf, parseDraftVersion,
} from '@/lib/events/draftVersion'

// RD-CE-FIX M2/H6 · GET + PATCH: the wizard's ONLY read/write path for an event draft. The draft
// always lives under the WORKSPACE (users/{workspaceUid}/eventDrafts), so a team member with the
// `events` permission edits the same document the owner, publish and licensing read. Writes go
// through the allow-list in lib/events/draftWrite.ts; nothing else reaches the document.

export async function GET(
  req:     NextRequest,
  context: { params: Promise<{ draftId: string }> },
): Promise<NextResponse> {
  const { draftId } = await context.params
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const snap = await adminDb.doc(`users/${authz.workspaceUid}/eventDrafts/${draftId}`).get()
  if (!snap.exists) return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
  return NextResponse.json({ draft: serializeDraft(snap.id, snap.data() as Record<string, unknown>) },
    { headers: { 'Cache-Control': 'no-store' } })
}

export async function PATCH(
  req:     NextRequest,
  context: { params: Promise<{ draftId: string }> },
): Promise<NextResponse> {
  const { draftId } = await context.params
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid request body' }, { status: 400 }) }
  const check = sanitizeDraftPayload(body)
  if (!check.ok) return NextResponse.json({ error: check.error, field: check.field ?? null }, { status: 400 })

  const ref = adminDb.doc(`users/${authz.workspaceUid}/eventDrafts/${draftId}`)
  // RD-EDIT-04 — the version this save was based on. RD-SETTINGS-06 — REQUIRED once the draft has one.
  const baseVersion = parseDraftVersion(req.headers.get(DRAFT_VERSION_HEADER))
  // RD-EVENT-TYPES-01 — read only when the save carries a type (the wizard's type step).
  const availability = check.fields.eventType !== undefined ? (await getEventTypeAvailability()).availability : null
  const result = await adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (!snap.exists) return null
    const current = snap.data() as Record<string, unknown>
    // RD-REVIEW-02 — an event closed during review is permanently closed for ordinary editing.
    // Checked on the transactional snapshot, so a save racing the closure cannot slip in after it.
    if (isReviewClosed(snap.data() as Record<string, unknown>)) return { closed: true as const }
    // RD-EDIT-04 — a stale session never replaces newer data: the draft moved since this save's base.
    const serverVersion = draftVersionOf(current)
    // RD-SETTINGS-06 — a versioned draft requires the version (an older editor tab omits it; 428).
    if (baseVersion === null && serverVersion !== null) return { versionRequired: true as const }
    if (baseVersion !== null && serverVersion !== baseVersion) return { conflict: true as const, serverVersion }
    // RD-GALLERY-01 — 6 uploaded / 20 URL gallery images. Growth-only against what is stored, so a
    // gallery saved under the old limit stays editable; nothing is written when it is refused.
    if (check.fields.eventDetails !== undefined) {
      const gallery = galleryChangeProblem(galleryOf(current.eventDetails), galleryOf(check.fields.eventDetails))
      if (gallery) return { galleryError: gallery }
    }
    const { fields, refused } = pinPublishedDraftFields(check.fields, current)
    // RD-EVENT-TYPES-01 — a draft may not be SWITCHED to an unavailable type. Re-saving the type it
    // already has is allowed (an existing draft of a now-disabled type stays editable). Checked after
    // pinning: a published draft's type is frozen and reported in `refused`, never a 403.
    if (availability && fields.eventType !== undefined && fields.eventType !== snap.get('eventType') && !isEventTypeAvailable(availability, fields.eventType)) {
      return { typeUnavailable: true as const }
    }
    // RD-EDIT-04 — eventDetails keeps what this save did not send (ownership marker, type-specific and
    // unknown fields, sponsor/person fields the editor does not carry), and its sponsor list is validated.
    if (fields.eventDetails !== undefined && fields.eventDetails !== null) {
      const typeChanged = (fields.eventType !== undefined && fields.eventType !== (current.eventType ?? null))
        || (fields.eventSubtype !== undefined && fields.eventSubtype !== (current.eventSubtype ?? null))
      const guarded = guardDraftEventDetails(fields.eventDetails as Record<string, unknown>, current.eventDetails, { typeChanged })
      if (!guarded.ok) return { invalid: guarded }
      fields.eventDetails = guarded.eventDetails
    }
    // RD-EDIT-04 — the shared lifecycle rule. A locked event's wizard can still be stepped through
    // (navigation and licence selection are saved); content that would CHANGE is refused, whole.
    const lock = contentEditLock(current)
    if (lock && changedContentFields(fields as Record<string, unknown>, current).length > 0) return { locked: lock }
    // A concrete stamp (not serverTimestamp) so the new version can be returned to the browser.
    const stamp = Timestamp.now()
    txn.update(ref, { ...fields, updatedAt: stamp, updatedBy: authz.callerUid })
    return { refused, version: stamp.toMillis() }
  })
  if (!result) return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
  if ('closed' in result) {
    return NextResponse.json({ error: 'This event was closed during review and can no longer be edited.', code: 'REVIEW_CLOSED' }, { status: 409 })
  }
  if ('typeUnavailable' in result) {
    return NextResponse.json({ error: EVENT_TYPE_UNAVAILABLE_MESSAGE, code: EVENT_TYPE_UNAVAILABLE_CODE, field: 'eventType' }, { status: 403 })
  }
  if ('galleryError' in result) return NextResponse.json({ error: result.galleryError, field: 'eventDetails.media.galleryImages', code: 'GALLERY_LIMIT' }, { status: 422 })
  if ('versionRequired' in result && result.versionRequired) {
    return NextResponse.json({ error: DRAFT_VERSION_REQUIRED_MESSAGE, code: DRAFT_VERSION_REQUIRED_CODE }, { status: 428 })
  }
  if ('conflict' in result) {
    return NextResponse.json({ error: DRAFT_CONFLICT_MESSAGE, code: DRAFT_CONFLICT_CODE, serverVersion: result.serverVersion }, { status: 409 })
  }
  if ('locked' in result && result.locked) {
    return NextResponse.json({ error: editLockMessage(result.locked), code: EDIT_LOCKED_CODE, lock: result.locked }, { status: 409 })
  }
  if ('invalid' in result && result.invalid) return NextResponse.json({ error: result.invalid.error, field: result.invalid.field }, { status: 400 })
  return NextResponse.json({ ok: true, dropped: check.dropped, refused: result.refused, version: result.version })
}

export async function DELETE(
  req:     NextRequest,
  context: { params: Promise<{ draftId: string }> },
): Promise<NextResponse> {
  const { draftId } = await context.params

  // ── 1. Auth — owner only (team members cannot delete events) ───────────────
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  if (!authz.isOwner) {
    return NextResponse.json({ error: 'Only the account owner can delete events.' }, { status: 403 })
  }
  const uid = authz.workspaceUid

  // ── 2. Load draft (uid in path enforces ownership) ─────────────────────────
  const draftRef  = adminDb.doc(`users/${uid}/eventDrafts/${draftId}`)
  const draftSnap = await draftRef.get()

  if (!draftSnap.exists) {
    return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
  }

  const d             = draftSnap.data() as Record<string, unknown>
  const currentStatus = deriveLifecycleStatus(d)

  // ── 3. Resolve slug (present if event was ever published) ──────────────────
  // RD-CE-FIX C1 · the pointer is client-writable and draft ids are client-chosen: only a live
  // document stamped with THIS workspace and THIS draft is ever looked at, let alone deleted.
  const slug    = await resolveOwnedEventSlug(uid, draftId, d)

  // ── 4. Phase L1: NEVER permanently delete a paid/licensed event ────────────
  // Payment happens BEFORE publish — the purchase writes a PAID order keyed
  // `lic_{draftId}` (licenseOrders); the license doc (once the event was ever
  // published) is keyed by slug (eventLicenses). Either signal proves that a
  // successful license/payment exists, so permanent deletion is forbidden and
  // must delete NOTHING. Uses only existing licensing records — creates none.
  const orderSnap    = await adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(`lic_${draftId}`).get()
  const hasPaidOrder = orderSnap.exists && (orderSnap.data() as { status?: unknown }).status === 'paid'

  let hasLicense = false
  if (slug) {
    const licenseSnap = await adminDb.collection(EVENT_LICENSES_COLLECTION).doc(slug).get()
    hasLicense = licenseSnap.exists
  }

  if (hasPaidOrder || hasLicense) {
    return NextResponse.json(
      {
        success: false,
        code:    'PAID_EVENT_CANNOT_DELETE',
        message: 'This event has an active license and cannot be permanently deleted.',
      },
      { status: 409 },
    )
  }

  // ── 5. Only drafts may be deleted ─────────────────────────────────────────
  if (currentStatus !== 'draft') {
    return NextResponse.json(
      { error: `Cannot delete an event with status '${currentStatus}'. Only draft events can be deleted.` },
      { status: 409 },
    )
  }

  // ── 6. Atomic delete (F-05b: one transaction with the activation order) ────
  // A pending activation checkout (`lic_{draftId}` still `created`) stays payable at Razorpay. It is SUPERSEDED here,
  // exactly as publish does (archive `lic_{draft}__sup_{rzp}`, failed / superseded, evidence copied), in the transaction
  // that removes the draft, and `lic_` records the deletion (`draftDeletedAt`, read by draftSubmission). The activation
  // transaction reads both documents, so the two serialize: activation first ⇒ the order is `paid` and this refuses
  // (PAID_EVENT_CANNOT_DELETE); deletion first ⇒ a later capture finds the archive and is HELD (superseded_paid) —
  // never activated for a deleted draft. The payment and order identity are never discarded.
  const orderRef = adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(`lic_${draftId}`)
  const eventRef = slug ? adminDb.collection('events').doc(slug) : null
  let deleted: { outcome: 'deleted' | 'gone' | 'paid' | 'not_draft' | 'unarchivable'; supersededRazorpayOrderId: string | null }
  try {
    deleted = await adminDb.runTransaction(async txn => {
      const draftNow = await txn.get(draftRef)
      const orderNow = await txn.get(orderRef)
      const eventNow = eventRef ? await txn.get(eventRef) : null
      if (!draftNow.exists) return { outcome: 'gone' as const, supersededRazorpayOrderId: null }
      if (deriveLifecycleStatus(draftNow.data() as Record<string, unknown>) !== 'draft') return { outcome: 'not_draft' as const, supersededRazorpayOrderId: null }
      const order = orderNow.exists ? orderNow.data() as Record<string, unknown> : undefined
      if (order?.status === 'paid') return { outcome: 'paid' as const, supersededRazorpayOrderId: null }
      const pendingRzp = order?.status === 'created' && typeof order.razorpayOrderId === 'string' && order.razorpayOrderId ? order.razorpayOrderId : null
      // A Razorpay id that cannot name an archive is never dropped: the deletion is refused instead.
      if (pendingRzp && !RAZORPAY_ORDER_ID_RE.test(pendingRzp)) return { outcome: 'unarchivable' as const, supersededRazorpayOrderId: null }
      const archiveRef = pendingRzp ? orderRef.parent.doc(supersededActivationOrderId(draftId, pendingRzp)) : null
      const archiveNow = archiveRef ? await txn.get(archiveRef) : null
      // WRITES.
      if (archiveRef && !archiveNow?.exists) {
        txn.create(archiveRef, {
          ...order, orderId: archiveRef.id, status: 'failed', failReason: 'superseded',
          supersededFrom: orderRef.id, supersededBy: 'draft_deletion',
          supersededAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        })
      }
      if (order) {
        txn.update(orderRef, {
          ...(order.status === 'created' ? {
            status: 'failed', failReason: 'superseded', razorpayOrderId: null, supersededBy: 'draft_deletion',
            supersededAt: FieldValue.serverTimestamp(),
          } : {}),
          draftDeletedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
        })
      }
      txn.delete(draftRef)
      // Only delete the public doc if it belongs to this draft AND this workspace
      if (eventRef && eventNow?.exists && liveEventBelongsTo(eventNow.data() as Record<string, unknown>, uid, draftId)) {
        txn.delete(eventRef)
      }
      return { outcome: 'deleted' as const, supersededRazorpayOrderId: pendingRzp }
    })
  } catch {
    return NextResponse.json({ error: 'Failed to delete draft' }, { status: 500 })
  }
  if (deleted.outcome === 'gone') return NextResponse.json({ error: 'Draft not found' }, { status: 404 })
  if (deleted.outcome === 'paid') {
    return NextResponse.json(
      { success: false, code: 'PAID_EVENT_CANNOT_DELETE', message: 'This event has an active license and cannot be permanently deleted.' },
      { status: 409 },
    )
  }
  if (deleted.outcome === 'not_draft') {
    return NextResponse.json({ error: 'Only draft events can be deleted.' }, { status: 409 })
  }
  if (deleted.outcome === 'unarchivable') {
    return NextResponse.json({ error: 'A payment for this event could not be verified, so it was not deleted. Please contact support.', code: 'CHECKOUT_PENDING' }, { status: 409 })
  }

  // ── 7. Audit log (organizer-scoped, fire-and-forget — never blocks delete) ──
  const info      = ((d.eventDetails as Record<string, unknown> | undefined)?.info as Record<string, unknown>) ?? {}
  const eventName = typeof info.name === 'string' ? info.name : null
  void adminDb.collection('teamAuditLogs').add({
    organizerUid: uid,
    actorUid:     authz.callerUid,
    action:       'event.deleted',
    entityType:   'event',
    entityId:     draftId,
    metadata:     { name: eventName, slug, hadPublicDoc: Boolean(slug), supersededCheckout: deleted.supersededRazorpayOrderId },
    createdAt:    FieldValue.serverTimestamp(),
  }).catch(() => { /* best-effort audit */ })

  return NextResponse.json({ success: true })
}
