// GET /api/checkin/cache?slug=<eventSlug>
//
// Returns a lean attendee list for ONE event, for the operator's device to cache
// in IndexedDB so check-in can continue offline.
//
// Security:
//   1. Token verified server-side via Firebase Admin Auth.
//   2. The query is scoped to organizerUid == authenticated uid AND eventSlug.
//      Ownership is therefore enforced by the query itself — passing a slug owned
//      by another organizer returns zero rows, never another org's attendees.
//   3. Only the minimal fields needed for offline validation are returned.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                    from '@/lib/firebase/admin'
import { authorizeWorkspace }         from '@/lib/team/workspace'
import { isEventSlugInScope }         from '@/lib/team/eventScope'
import { isEventOpenForCheckin }      from '@/lib/checkin/readiness'
import { resolveIdentifierConfig }    from '@/lib/identifiers/config'
import type { RegistrationDocument }  from '@/lib/registrations/types'
import type { CachedMemberTicket }    from '@/lib/checkin/offlineDb'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2 } from '@/lib/registrations/teamMembers'

// Hard cap — Phase 1 caches a single event's list in one request. Events larger
// than this are reported via `truncated` so the UI can warn the operator.
const MAX_CACHE = 5000

export interface CachedAttendee {
  registrationId: string
  ticketCode:     string
  attendeeName:   string
  passName:       string
  eventSlug:      string
  status:         string
  paymentStatus:  string
  checkedIn:      boolean
  checkedInAt:    string | null
  /**
   * RD-CHECKIN-BIB-01 — does this attendee ALREADY hold the event's identifier?
   *
   * Only the boolean is cached, never the value: the offline path needs to know
   * whether an identifier must be collected, and caching thousands of bib numbers
   * onto a gate device would be a disclosure with no offline use.
   */
  hasIdentifier:  boolean
  /** Team Registration 2.0 · Phase 6 — a team member's own ticket (lib/checkin/offlineDb CachedMemberTicket). */
  member?:        CachedMemberTicket
}

export interface CacheResponse {
  eventSlug:  string
  attendees:  CachedAttendee[]
  count:      number
  truncated:  boolean
  fetchedAt:  string
  /**
   * RD-CHECKIN-BIB-01 — does this event issue identifiers at all?
   *
   * Assigning one requires a server-side uniqueness transaction, which by
   * definition cannot happen offline. Sent so the offline path can refuse an
   * attendee who still needs one, instead of admitting them without it or —
   * worse — inventing a value two devices could both pick.
   */
  identifierRequired: boolean
}

function tsToISO(ts: unknown): string | null {
  if (ts && typeof (ts as { toDate?: () => Date }).toDate === 'function') {
    return (ts as { toDate: () => Date }).toDate().toISOString()
  }
  return null
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'checkin')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  // RD-CAPACITY-01 · offline check-in is no longer a paid feature. The workspace
  // authorization above and the per-event staff scoping below are untouched: this gate only
  // ever decided entitlement, and the bulk download it guards is still scoped and capped.

  const slug = req.nextUrl.searchParams.get('slug')?.trim()
  if (!slug) return NextResponse.json({ error: 'MISSING_SLUG' }, { status: 400 })

  // RD-CHECKIN-STAFF-01 — the offline cache is a bulk attendee download, so staff
  // event assignment is enforced before it is built. Without this a gate operator
  // assigned to Event A could pull Event B's entire attendee list by changing one
  // query parameter, which would be a larger disclosure than any single scan.
  if (!await isEventSlugInScope(authz, slug)) {
    return NextResponse.json({ error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  }

  // RD-CHECKIN-2.0 — the SAME readiness rule every other check-in route applies.
  // A cancelled, archived or moderated event must not hand a device a fresh copy of
  // its attendee list to admit people from offline: this is the one endpoint whose
  // output outlives the request.
  if (!await isEventOpenForCheckin(slug)) {
    return NextResponse.json({ error: 'EVENT_NOT_ACCEPTING_CHECKINS' }, { status: 422 })
  }

  // Ownership enforced by the compound filter (organizerUid + eventSlug). RD-ORGANIZER-02 P1:
  // order by registeredAt desc so truncation past MAX_CACHE is DETERMINISTIC (the newest
  // MAX_CACHE registrations) rather than an arbitrary index slice, and project only the
  // fields the cache payload needs (no full-document reads). Uses the existing
  // (organizerUid, eventSlug, registeredAt DESC) composite index. Payload shape unchanged.
  const snap = await adminDb
    .collection('registrations')
    .where('organizerUid', '==', uid)
    .where('eventSlug', '==', slug)
    .orderBy('registeredAt', 'desc')
    .select('ticketCode', 'attendee.name', 'passName', 'eventSlug', 'status', 'paymentStatus', 'checkedIn', 'checkedInAt', 'identifier.value', 'memberModel')
    .limit(MAX_CACHE + 1)
    .get()

  const truncated = snap.docs.length > MAX_CACHE
  const docs      = truncated ? snap.docs.slice(0, MAX_CACHE) : snap.docs

  let attendees: CachedAttendee[] = docs
    .map(doc => {
      const d = doc.data() as RegistrationDocument
      return {
        registrationId: doc.id,
        ticketCode:     d.ticketCode ?? '',
        attendeeName:   d.attendee?.name ?? '',
        passName:       d.passName ?? '',
        eventSlug:      d.eventSlug ?? slug,
        status:         d.status,
        paymentStatus:  d.paymentStatus,
        checkedIn:      Boolean(d.checkedIn),
        checkedInAt:    tsToISO(d.checkedInAt),
        hasIdentifier:  typeof (d as { identifier?: { value?: unknown } }).identifier?.value === 'string'
                          && ((d as { identifier?: { value?: string } }).identifier?.value?.length ?? 0) > 0,
      }
    })
    // Only tickets that can actually be scanned belong in the offline cache.
    .filter(a => a.ticketCode)

  // ── Team Registration 2.0 · Phase 6 — team members' own tickets ─────────────────
  // With the flag on, a member-model booking is admitted member by member online (Phase 5), so offline it must be
  // too: each member's own code is cached as THAT member, and the booking's own code — the leader's — becomes
  // member 1's entry instead of a whole-booking entry. Booking status and payment come from the parent booking (the
  // member doc carries neither). Flag off: nothing here runs and the cache is exactly what it was.
  let memberTruncated = false
  if (await isTeamMembersV2Enabled()) {
    const parents = new Map<string, RegistrationDocument & { memberModel?: string }>()
    for (const d of docs) parents.set(d.id, d.data() as RegistrationDocument & { memberModel?: string })
    const mSnap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION)
      .where('organizerUid', '==', uid)
      .where('eventSlug', '==', slug)
      .select('memberId', 'registrationId', 'memberIndex', 'teamSize', 'teamName', 'role', 'name', 'ticketCode', 'status', 'checkin', 'organizerUid', 'eventSlug')
      .limit(MAX_CACHE + 1)
      .get()
    memberTruncated = mSnap.docs.length > MAX_CACHE
    const memberEntries: CachedAttendee[] = []
    const covered = new Set<string>()
    for (const md of (memberTruncated ? mSnap.docs.slice(0, MAX_CACHE) : mSnap.docs)) {
      const m = md.data() as Record<string, unknown>
      const parent = parents.get(m.registrationId as string)
      // Only a member of a booking in THIS cache, of this workspace and event, on the member model.
      if (!parent || parent.memberModel !== MEMBER_MODEL_V2 || m.organizerUid !== uid || m.eventSlug !== slug) continue
      if (typeof m.ticketCode !== 'string' || !m.ticketCode) continue
      const c = (m.checkin ?? {}) as { state?: string; at?: unknown; groupAdmittedAt?: unknown }
      const state: CachedMemberTicket['state'] = c.state === 'checked_in' || c.state === 'legacy_group' ? c.state : 'not_checked_in'
      memberEntries.push({
        registrationId: m.registrationId as string,
        ticketCode:     m.ticketCode,
        attendeeName:   typeof m.name === 'string' ? m.name : '',
        passName:       parent.passName ?? '',
        eventSlug:      slug,
        status:         parent.status,
        paymentStatus:  parent.paymentStatus,
        checkedIn:      state !== 'not_checked_in',
        checkedInAt:    tsToISO(state === 'legacy_group' ? c.groupAdmittedAt : c.at),
        // A member admission never assigns an identifier (Phase 5).
        hasIdentifier:  false,
        member: {
          memberId:     m.memberId as string,
          memberIndex:  Number(m.memberIndex) || 0,
          teamSize:     Number(m.teamSize) || 0,
          teamName:     typeof m.teamName === 'string' ? m.teamName : '',
          role:         m.role === 'leader' ? 'leader' : 'member',
          bookingRef:   parent.ticketCode ?? null,
          organizerUid: uid,
          memberStatus: typeof m.status === 'string' ? m.status : 'active',
          state,
        },
      })
      covered.add(m.registrationId as string)
    }
    // A member-model booking whose members are cached is admitted through them only: its booking-level entry goes.
    // (Its code is member 1's and is present above.) A booking whose members could not be read keeps its entry —
    // and the server, which decides on replay, still admits only member 1 for that code.
    attendees = [...attendees.filter(a => !covered.has(a.registrationId)), ...memberEntries]
  }

  // One config read per cache build (not per attendee) — the answer is per EVENT.
  // RD-CHECKIN-ID-OPT-01 — mirrors /api/checkin/scan: required only when the organizer
  // set up identifiers (stored + enabled), so an unconfigured event checks in offline too.
  const { config: idConfig, isStored: idConfigured } = await resolveIdentifierConfig(slug)

  const body: CacheResponse = {
    eventSlug: slug,
    attendees,
    count:     attendees.length,
    truncated: truncated || memberTruncated,
    fetchedAt: new Date().toISOString(),
    identifierRequired: idConfigured && idConfig.enabled,
  }
  return NextResponse.json(body, { headers: { 'Cache-Control': 'no-store' } })
}
