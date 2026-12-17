// GET / PUT /api/organizer/events/[eventId]/ticket-branding
//
// The organizer's two switches for ONE event: their branding on the WhatsApp QR ticket and on the ticket PDF
// (lib/tickets/ticketBranding: the rule and where the choice is stored). They change how a ticket looks, nothing else:
// no message is sent, enabled or disabled here.
//
// Authorization: authorizeEvent(req, 'events', eventId), as for the event's other settings. The event comes from the
// path, never from the body, and the live document is written only when it provably belongs to this workspace's draft.
//
// PUT { surfaces: { whatsapp?: boolean, pdf?: boolean } } changes the named switches only. Turning one ON needs the
// platform switch and a usable organizer logo; turning one OFF is always allowed. The draft and the live event are
// written together with one audit row (teamAuditLogs), in one transaction.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { authorizeEvent } from '@/lib/team/workspace'
import { liveEventBelongsTo, liveEventLookupMessage, resolveLiveEventRef } from '@/lib/events/liveEventRef'
import { isBrandedTicketsEnabled, resolveOrganizerBranding } from '@/lib/tickets/brandedTicket'
import {
  BRANDING_PROBLEM_TEXT, explicitTicketBranding, isTicketBrandingOff, isTicketSurface, TICKET_BRANDING_FIELD,
  TICKET_BRANDING_VERSION, TICKET_SURFACES, type BrandingProblem, type TicketSurface,
} from '@/lib/tickets/ticketBranding'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const ID = /^[A-Za-z0-9_-]{1,128}$/
type Rec = Record<string, unknown>

export interface TicketBrandingResponse {
  /** RegisterDesk's platform switch. Off ⇒ the organizer is shown nothing about this feature. */
  available: boolean
  /** What each ticket uses now: true only when branding is available, possible and not turned off. */
  surfaces: Record<TicketSurface, boolean>
  /** Why the branding cannot be used (no logo, unusable logo…), or null. */
  problem: BrandingProblem | null
  problemText: string | null
}

const fail = (status: number, error: string, code?: string) => NextResponse.json({ error, ...(code ? { code } : {}) }, { status, headers: NO_STORE })

/** `problem` is only looked up (it reads the logo) when the platform switch is on. */
async function brandingState(event: Rec, uid: string): Promise<{ available: boolean; problem: BrandingProblem | null }> {
  if (!await isBrandedTicketsEnabled()) return { available: false, problem: null }
  const branding = await resolveOrganizerBranding({ ...event, uid })       // a draft does not carry its owner's uid
  return { available: true, problem: branding.ok ? null : branding.problem }
}

function view(event: Rec, s: { available: boolean; problem: BrandingProblem | null }): TicketBrandingResponse {
  const on = (surface: TicketSurface) => s.available && !s.problem && !isTicketBrandingOff(event, surface)
  return { available: s.available, surfaces: { whatsapp: on('whatsapp'), pdf: on('pdf') }, problem: s.problem, problemText: s.problem ? BRANDING_PROBLEM_TEXT[s.problem] : null }
}

/** The draft and its live document. A published event whose live document cannot be proven is an error, never a silent draft-only save. */
async function locate(uid: string, eventId: string) {
  const draftRef = adminDb.doc(`users/${uid}/eventDrafts/${eventId}`)
  const draft = await draftRef.get()
  if (!draft.exists) return null
  const data = draft.data() as Rec
  const live = await resolveLiveEventRef(eventId, data, uid)
  if (live.ok) return { draftRef, liveRef: live.ref, event: live.snap.data() as Rec, problem: null }
  return { draftRef, liveRef: null, event: data, problem: data.publishedAt ? liveEventLookupMessage(live) : null }
}

export async function GET(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return fail(404, 'Event not found.')
  const authz = await authorizeEvent(req, 'events', eventId)
  if (!authz.ok) return fail(authz.status, authz.error)
  const found = await locate(authz.workspaceUid, eventId)
  if (!found) return fail(404, 'Event not found.')
  if (found.problem) return fail(409, found.problem, 'LIVE_EVENT_UNRESOLVED')
  return NextResponse.json(view(found.event, await brandingState(found.event, authz.workspaceUid)), { headers: NO_STORE })
}

export async function PUT(req: NextRequest, context: { params: Promise<{ eventId: string }> }): Promise<NextResponse> {
  const { eventId } = await context.params
  if (!ID.test(eventId)) return fail(404, 'Event not found.')
  const authz = await authorizeEvent(req, 'events', eventId)
  if (!authz.ok) return fail(authz.status, authz.error)

  const body = await req.json().catch(() => null) as { surfaces?: unknown } | null
  const entries = body?.surfaces && typeof body.surfaces === 'object' && !Array.isArray(body.surfaces) ? Object.entries(body.surfaces) : []
  if (!entries.length || !entries.every(([k, v]) => isTicketSurface(k) && typeof v === 'boolean')) {
    return fail(400, 'Choose a ticket and whether your branding is on or off.', 'INVALID_BRANDING')
  }
  const wanted = Object.fromEntries(entries) as Partial<Record<TicketSurface, boolean>>

  const uid = authz.workspaceUid
  const found = await locate(uid, eventId)
  if (!found) return fail(404, 'Event not found.')
  if (found.problem) return fail(409, found.problem, 'LIVE_EVENT_UNRESOLVED')

  const state = await brandingState(found.event, uid)
  if (Object.values(wanted).includes(true)) {
    if (!state.available) return fail(409, 'Organizer-branded tickets aren’t available yet.', 'BRANDING_UNAVAILABLE')
    if (state.problem) return fail(409, BRANDING_PROBLEM_TEXT[state.problem], 'LOGO_REQUIRED')
  }

  const outcome = await adminDb.runTransaction(async tx => {
    const [dSnap, lSnap] = await Promise.all([tx.get(found.draftRef), found.liveRef ? tx.get(found.liveRef) : Promise.resolve(null)])
    if (!dSnap.exists) return { status: 404 as const }
    const draft = dSnap.data() as Rec
    // Published, unpublished or relinked since it was located ⇒ ask again rather than write one copy only.
    if (found.liveRef ? !liveEventBelongsTo(lSnap?.data(), uid, eventId) : Boolean(draft.publishedAt)) return { status: 409 as const }
    const current = (found.liveRef ? lSnap!.data() : draft) as Rec

    const changed = TICKET_SURFACES.filter(s => wanted[s] !== undefined && wanted[s] === isTicketBrandingOff(current, s))
    if (changed.length === 0) return { status: 200 as const, event: current }
    const pick = (f: (s: TicketSurface) => boolean) => Object.fromEntries(changed.map(s => [s, f(s)]))
    const stored = {
      version:   TICKET_BRANDING_VERSION,
      surfaces:  { ...explicitTicketBranding(current), ...pick(s => wanted[s] === true) },
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: authz.callerUid,
    }
    const update = { [TICKET_BRANDING_FIELD]: stored, updatedAt: FieldValue.serverTimestamp() }
    tx.update(found.draftRef, update)
    if (found.liveRef) tx.update(found.liveRef, update)
    tx.set(adminDb.collection('teamAuditLogs').doc(), {
      organizerUid: uid, actorUid: authz.callerUid, action: 'event.ticket_branding_set', entityType: 'event', entityId: eventId,
      metadata: { slug: found.liveRef?.id ?? null, before: pick(s => !isTicketBrandingOff(current, s)), after: pick(s => wanted[s] === true) },
      createdAt: FieldValue.serverTimestamp(),
    })
    return { status: 200 as const, event: { ...current, [TICKET_BRANDING_FIELD]: stored } as Rec }
  })

  if (outcome.status === 404) return fail(404, 'Event not found.')
  if (outcome.status === 409) return fail(409, 'This event changed while you were saving. Reload the page and try again.', 'EVENT_CHANGED')
  return NextResponse.json(view(outcome.event, state), { headers: NO_STORE })
}
