// GET / PUT /api/organizer/events/[eventId]/whatsapp-preferences
//
// Which kinds of WhatsApp message RegisterDesk may send for ONE event (lib/whatsapp/notificationPreferences: the rule,
// the categories, where they are stored). A preference only restricts; nothing here enables a message by itself.
//
// Authorization: authorizeEvent(req, 'events', eventId), as for the event's other settings. The event comes from the
// path, never from the body, and the live document is written only when it provably belongs to this workspace's draft.
//
// Unlike PATCH /edit this is NOT locked once the event has ended: certificates go out after the event, so that is when
// an organizer most needs these switches. One exception: the cancellation notice cannot be turned ON once the event is
// cancelled, because that could message people about a cancellation already announced.
//
// PUT { categories: { [category]: boolean } } changes the named categories only. The draft and the live event are
// written together with one audit row (teamAuditLogs), in one transaction.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeEvent } from '@/lib/team/workspace'
import { liveEventBelongsTo, liveEventLookupMessage, resolveLiveEventRef } from '@/lib/events/liveEventRef'
import { effectiveLifecycleStatus } from '@/lib/events/listingTabs'
import { getCommunicationConfig } from '@/lib/communications/resolveCommunicationConfig'
import { isWhatsAppTicketQrEnabled } from '@/lib/registrations/whatsappTicketQr'
import { isTeamMembersV2Enabled } from '@/lib/registrations/teamMembers'
import { cancellationWhatsAppPlatformProblem } from '@/lib/whatsapp/eventCancellation'
import {
  explicitWhatsAppPreferences, isWhatsAppCategory, resolvedWhatsAppPreferences,
  WHATSAPP_PREFERENCES_FIELD, WHATSAPP_PREFERENCES_VERSION, type WhatsAppCategory,
} from '@/lib/whatsapp/notificationPreferences'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const ID = /^[A-Za-z0-9_-]{1,128}$/
type Rec = Record<string, unknown>

export interface WhatsAppPreferencesResponse {
  /** Every category, resolved: a category the organizer never set shows its default. */
  categories: Record<WhatsAppCategory, boolean>
  /** The event's main WhatsApp switch (License & Services). Off ⇒ no WhatsApp at all, whatever is chosen here. */
  eventWhatsApp: boolean
  /** RegisterDesk's own switches. A category that is off here sends nothing even when the organizer has it on. */
  platform: { whatsapp: boolean; qrTicket: boolean; teamMemberQr: boolean; eventCancellation: boolean }
  /** The event is cancelled: its cancellation notice can no longer be turned on. */
  cancelled: boolean
}

const fail = (status: number, error: string, code?: string) => NextResponse.json({ error, ...(code ? { code } : {}) }, { status, headers: NO_STORE })

async function platformState(): Promise<WhatsAppPreferencesResponse['platform']> {
  const [comm, qr, teams, cancellation] = await Promise.all([
    getCommunicationConfig(), isWhatsAppTicketQrEnabled(), isTeamMembersV2Enabled(), cancellationWhatsAppPlatformProblem(),
  ])
  return { whatsapp: comm.whatsapp.enabled, qrTicket: qr, teamMemberQr: qr && teams, eventCancellation: cancellation === null }
}

function view(event: Rec, platform: WhatsAppPreferencesResponse['platform']): WhatsAppPreferencesResponse {
  return {
    categories:    resolvedWhatsAppPreferences(event),
    eventWhatsApp: (event.pricing as Rec | null | undefined)?.whatsappEnabled === true,
    platform,
    cancelled:     effectiveLifecycleStatus(event) === 'cancelled',
  }
}

/** The draft and its live document. A published event whose live document cannot be proven is an error, never a silent draft-only save. */
async function locate(uid: string, eventId: string) {
  const draftRef = adminDb.doc(`users/${uid}/eventDrafts/${eventId}`)
  const draft = await draftRef.get()
  if (!draft.exists) return null
  const data = draft.data() as Rec
  const live = await resolveLiveEventRef(eventId, data, uid)
  if (live.ok) return { draftRef, draft: data, liveRef: live.ref, live: live.snap.data() as Rec, problem: null }
  return { draftRef, draft: data, liveRef: null, live: null, problem: data.publishedAt ? liveEventLookupMessage(live) : null }
}

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return fail(404, 'Event not found.')
  const authz = await authorizeEvent(req, 'events', eventId)
  if (!authz.ok) return fail(authz.status, authz.error)
  const found = await locate(authz.workspaceUid, eventId)
  if (!found) return fail(404, 'Event not found.')
  if (found.problem) return fail(409, found.problem, 'LIVE_EVENT_UNRESOLVED')
  return NextResponse.json(view(found.live ?? found.draft, await platformState()), { headers: NO_STORE })
}

export async function PUT(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return fail(404, 'Event not found.')
  const authz = await authorizeEvent(req, 'events', eventId)
  if (!authz.ok) return fail(authz.status, authz.error)

  const body = await req.json().catch(() => null) as { categories?: unknown } | null
  const entries = body?.categories && typeof body.categories === 'object' && !Array.isArray(body.categories) ? Object.entries(body.categories) : []
  if (!entries.length || !entries.every(([k, v]) => isWhatsAppCategory(k) && typeof v === 'boolean')) {
    return fail(400, 'Choose a WhatsApp message type and whether it is on or off.', 'INVALID_PREFERENCES')
  }
  const wanted = Object.fromEntries(entries) as Partial<Record<WhatsAppCategory, boolean>>

  const uid = authz.workspaceUid
  const found = await locate(uid, eventId)
  if (!found) return fail(404, 'Event not found.')
  if (found.problem) return fail(409, found.problem, 'LIVE_EVENT_UNRESOLVED')

  const outcome = await adminDb.runTransaction(async tx => {
    const [dSnap, lSnap] = await Promise.all([tx.get(found.draftRef), found.liveRef ? tx.get(found.liveRef) : Promise.resolve(null)])
    if (!dSnap.exists) return { status: 404 as const }
    const draft = dSnap.data() as Rec
    // Published, unpublished or relinked since it was located ⇒ ask again rather than write one copy only.
    if (found.liveRef ? !liveEventBelongsTo(lSnap?.data(), uid, eventId) : Boolean(draft.publishedAt)) return { status: 409 as const, code: 'EVENT_CHANGED' as const }
    const current = (found.liveRef ? lSnap!.data() : draft) as Rec

    const before = resolvedWhatsAppPreferences(current)
    const changed = (Object.keys(wanted) as WhatsAppCategory[]).filter(c => wanted[c] !== before[c])
    if (changed.length === 0) return { status: 200 as const, event: current }
    if (changed.includes('eventCancellation')) {
      if (wanted.eventCancellation && effectiveLifecycleStatus(current) === 'cancelled') return { status: 409 as const, code: 'EVENT_CANCELLED' as const }
      // `pricing` belongs to the wizard: never create a partial one just to hold this switch.
      if (!draft.pricing || !current.pricing) return { status: 409 as const, code: 'SETUP_INCOMPLETE' as const }
    }

    const stored = changed.filter(c => c !== 'eventCancellation')
    const update: Rec = { updatedAt: FieldValue.serverTimestamp() }
    if (stored.length) {
      update[WHATSAPP_PREFERENCES_FIELD] = {
        version:    WHATSAPP_PREFERENCES_VERSION,
        categories: { ...explicitWhatsAppPreferences(current), ...Object.fromEntries(stored.map(c => [c, wanted[c]])) },
        updatedAt:  FieldValue.serverTimestamp(),
        updatedBy:  authz.callerUid,
      }
    }
    // The cancellation notice keeps its one existing switch (see notificationPreferences).
    if (changed.includes('eventCancellation')) update['pricing.whatsappCancellationEnabled'] = wanted.eventCancellation
    tx.update(found.draftRef, update)
    if (found.liveRef) tx.update(found.liveRef, update)
    tx.set(adminDb.collection('teamAuditLogs').doc(), {
      organizerUid: uid, actorUid: authz.callerUid, action: 'event.whatsapp_preferences_set', entityType: 'event', entityId: eventId,
      metadata: {
        slug:   found.liveRef?.id ?? null,
        before: Object.fromEntries(changed.map(c => [c, before[c]])),
        after:  Object.fromEntries(changed.map(c => [c, wanted[c]])),
      },
      createdAt: FieldValue.serverTimestamp(),
    })
    return {
      status: 200 as const,
      event: {
        ...current, ...(stored.length ? { [WHATSAPP_PREFERENCES_FIELD]: update[WHATSAPP_PREFERENCES_FIELD] } : {}),
        ...(changed.includes('eventCancellation') ? { pricing: { ...(current.pricing as Rec), whatsappCancellationEnabled: wanted.eventCancellation } } : {}),
      } as Rec,
    }
  })

  if (outcome.status === 404) return fail(404, 'Event not found.')
  if (outcome.status === 409) {
    return fail(409, {
      EVENT_CHANGED:    'This event changed while you were saving. Reload the page and try again.',
      EVENT_CANCELLED:  'This event is already cancelled, so its WhatsApp cancellation notice can’t be turned on now.',
      SETUP_INCOMPLETE: 'Finish the event’s tickets step before choosing the cancellation notice.',
    }[outcome.code], outcome.code)
  }
  return NextResponse.json(view(outcome.event, await platformState()), { headers: NO_STORE })
}
