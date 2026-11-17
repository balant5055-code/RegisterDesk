// GET / PUT /api/organizer/events/[eventId]/refund-window
//
// RD-RRW — the event's Event Wallet SERVICE-refund request window: how long after the event is completed,
// cancelled or archived its organizer may request refunds of unused prepaid Event Wallet services (registration
// capacity, WhatsApp, certificates, photos, ID badges). It does NOT touch attendee ticket refunds, team member
// refunds, gateway processing or settlement / payout deadlines.
//
// Authorization (Phase 7.6 · L-2 decision): the window bounds when the workspace may claim money back, so CHANGING it
// requires the WALLET permission — authorizeEvent(req, 'wallet', eventId): the owner and finance. Managers and admins
// (who hold `events` but not `wallet`) may READ it (GET keeps authorizeEvent(req, 'events', eventId)) and are told
// they cannot change it (`canEdit`). The event comes from the path, never from the body.
//
// GET  — the window as it applies now (shared reader lib/events/refundRequestWindow over the LIVE document; a draft that
//        was never published shows its chosen window, else the platform default it will receive at publish).
// PUT  { hours } — choose a window (whole hours, 1–720) while the event has NEVER been manually closed. Written on
//        the draft AND the live document in one transaction (the live document is what the wallet reads). Refused
//        with 409 REFUND_WINDOW_LOCKED once the event has been completed, cancelled or archived — even after a
//        restore: the hours in force are locked at the first manual closure (lib/events/lifecycle). Only a Super
//        Admin override (POST /api/admin/events/[slug]/refund-window) can then extend or reopen the window.
//
// No browser-supplied time is read: closure times come from the lifecycle transitions, `setAt` is the server clock.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeEvent } from '@/lib/team/workspace'
import { businessConfig } from '@/lib/config/businessConfigService'
import { draftPublicSlug, liveEventBelongsTo } from '@/lib/events/liveEventRef'
import { effectiveLifecycleStatus } from '@/lib/events/listingTabs'
import { deriveLifecycleStatus } from '@/lib/events/lifecycleStateMachine'
import {
  REFUND_WINDOW_HOURS, REFUND_WINDOW_MIN_HOURS, REFUND_WINDOW_MAX_HOURS, REFUND_WINDOW_PRESET_HOURS,
  isValidRefundWindowHours, isClosedLifecycle,
} from '@/lib/wallet/serviceRequestRules'
import {
  REFUND_REQUEST_WINDOW_FIELD, everManuallyClosed, policyHoursOf, refundWindowSummary, type RefundWindowSummary,
} from '@/lib/events/refundRequestWindow'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const ID = /^[A-Za-z0-9_-]{1,128}$/

type Rec = Record<string, unknown>

export interface OrganizerRefundWindowResponse {
  /** The window that applies (or will apply) to this event, in hours. */
  hours:                number
  /** Where it comes from: the event's own choice, the platform default a new event receives, the locked value, a
   *  Super Admin override, or the legacy 24 hours of an event published before windows were configurable. */
  source:               'event' | 'platform_default' | 'locked' | 'override' | 'legacy'
  platformDefaultHours: number
  presets:              readonly number[]
  minHours:             number
  maxHours:             number
  /** The organizer can no longer change it (the event has been manually closed at least once). */
  locked:               boolean
  closed:               boolean
  closedAt:             string | null
  deadlineAt:           string | null
  /** The submission check's verdict now: true open, false closed, null not applicable / unknown. */
  open:                 boolean | null
  /** Phase 7.6 (L-2) — whether THIS caller may change the window (holds `wallet`). Presentation only: PUT re-checks. */
  canEdit:              boolean
  overridden:           boolean
}

async function platformDefaultHours(): Promise<number> {
  const w = await businessConfig.getSection('wallet').catch(() => null)
  return w && isValidRefundWindowHours(w.serviceRefundWindowHours) ? w.serviceRefundWindowHours : REFUND_WINDOW_HOURS
}

function view(draft: Rec, live: Rec | null, defaultHours: number, nowMs: number, canEdit: boolean): OrganizerRefundWindowResponse {
  const base = { platformDefaultHours: defaultHours, presets: REFUND_WINDOW_PRESET_HOURS, minHours: REFUND_WINDOW_MIN_HOURS, maxHours: REFUND_WINDOW_MAX_HOURS, canEdit }
  if (live) {
    const s: RefundWindowSummary = refundWindowSummary(live, effectiveLifecycleStatus(live), isClosedLifecycle(effectiveLifecycleStatus(live)), nowMs)
    return {
      ...base, hours: s.hours,
      source: s.source,
      locked: s.policyLocked || s.closed,
      closed: s.closed, closedAt: s.closed ? s.closedAt : null, deadlineAt: s.closed ? s.deadlineAt : null,
      open: s.open, overridden: s.overridden,
    }
  }
  // Never published: the organizer's choice, else the platform default it will receive at first publish.
  const own = policyHoursOf(draft)
  return {
    ...base, hours: own ?? defaultHours, source: own !== null ? 'event' : 'platform_default',
    locked: false, closed: false, closedAt: null, deadlineAt: null, open: null, overridden: false,
  }
}

/** The draft and — only when it provably belongs to this workspace's draft — its live document. */
async function load(tx: FirebaseFirestore.Transaction | null, uid: string, eventId: string) {
  const draftRef = adminDb.doc(`users/${uid}/eventDrafts/${eventId}`)
  const dSnap = tx ? await tx.get(draftRef) : await draftRef.get()
  if (!dSnap.exists) return null
  const draft = dSnap.data() as Rec
  const slug = draftPublicSlug(draft)
  const liveRef = slug && ID.test(slug) ? adminDb.collection('events').doc(slug) : null
  const lSnap = liveRef ? (tx ? await tx.get(liveRef) : await liveRef.get()) : null
  const live = lSnap?.exists && liveEventBelongsTo(lSnap.data(), uid, eventId) ? lSnap.data() as Rec : null
  return { draftRef, draft, liveRef: live ? liveRef : null, live }
}

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
  const authz = await authorizeEvent(req, 'events', eventId)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status, headers: NO_STORE })
  const rec = await load(null, authz.workspaceUid, eventId)
  if (!rec) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
  return NextResponse.json(view(rec.draft, rec.live, await platformDefaultHours(), Date.now(), authz.permissions.includes('wallet')), { headers: NO_STORE })
}

/** Phase 7.6 (L-2) — the permission required to CHANGE the window. */
const EDIT_PERMISSION = 'wallet' as const

export async function PUT(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
  const authz = await authorizeEvent(req, EDIT_PERMISSION, eventId)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status, headers: NO_STORE })

  let body: Rec
  try { body = await req.json() as Rec } catch { return NextResponse.json({ error: 'Invalid JSON.' }, { status: 400, headers: NO_STORE }) }
  // Only `hours` is read: any deadline, closure time or timestamp a client sends is ignored by construction.
  const hours = body?.hours
  if (!isValidRefundWindowHours(hours)) {
    return NextResponse.json({
      error: `Choose a whole number of hours from ${REFUND_WINDOW_MIN_HOURS} to ${REFUND_WINDOW_MAX_HOURS}.`, code: 'INVALID_REFUND_WINDOW',
    }, { status: 400, headers: NO_STORE })
  }

  const uid = authz.workspaceUid
  const outcome = await adminDb.runTransaction(async tx => {
    const rec = await load(tx, uid, eventId)
    if (!rec) return { status: 404 as const }
    // Locked once the event has EVER been manually closed (the hours were recorded then), or while it is closed.
    const lifecycle = rec.live ? effectiveLifecycleStatus(rec.live) : deriveLifecycleStatus(rec.draft)
    if (everManuallyClosed(rec.live) || isClosedLifecycle(lifecycle)) return { status: 409 as const }
    const policy = { mode: 'hours', hours, setAt: FieldValue.serverTimestamp(), setBy: authz.callerUid }
    tx.update(rec.draftRef, { [REFUND_REQUEST_WINDOW_FIELD]: policy, updatedAt: FieldValue.serverTimestamp() })
    if (rec.liveRef) tx.update(rec.liveRef, { [REFUND_REQUEST_WINDOW_FIELD]: policy, updatedAt: FieldValue.serverTimestamp() })
    // The workspace's own audit trail (the collection lifecycle transitions write), in the same commit.
    tx.set(adminDb.collection('teamAuditLogs').doc(), {
      organizerUid: uid, actorUid: authz.callerUid, action: 'event.refund_window_set', entityType: 'event', entityId: eventId,
      metadata: { slug: rec.liveRef?.id ?? null, previousHours: policyHoursOf(rec.live ?? rec.draft), hours },
      createdAt: FieldValue.serverTimestamp(),
    })
    return { status: 200 as const }
  })
  if (outcome.status === 404) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })
  if (outcome.status === 409) {
    return NextResponse.json({
      error: 'This event has been completed, cancelled or archived, so its refund request window is locked. Contact RegisterDesk support if you need more time.',
      code: 'REFUND_WINDOW_LOCKED',
    }, { status: 409, headers: NO_STORE })
  }
  const after = await load(null, uid, eventId)
  return NextResponse.json(view(after!.draft, after!.live, await platformDefaultHours(), Date.now(), true), { headers: NO_STORE })
}
