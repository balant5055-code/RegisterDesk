// Team Registration 2.0 · Phase 10 — TEAM and MEMBER analytics for one event. Server-only.
//
// RD-ANALYTICS-03 holds here too: NO registration or member document is read. Every figure is a count() or a single
// sum() aggregate over the event's member-model team BOOKINGS (registrations with memberModel 'v2'), using the fields
// each booking keeps current in the same transaction as every member change:
//
//   headcount               the booking's ACTIVE members (Phase 10 cancel −1 / replace +1)
//   cancelledMemberCount    members cancelled from it (a replaced member is also a cancelled one)
//   replacementMemberCount  replacement members added to it
//   memberCheckin.admitted  members individually checked in (Phase 5 scan)
//   memberCheckin.complete  every active member is in
//   checkedIn / checkedInSource  — 'members' when the members completed it; any other source on a member-model
//                           booking is the booking-level (group) admission of a migrated team (Phase 3 legacy_group)
//
// Only CONFIRMED bookings count as participation (the same rule as the participant views: a pending, cancelled,
// rejected or refunded booking's members are not participants). Booking counts and PEOPLE counts are separate
// figures and are never mixed. "Unknown is not zero": a figure whose read failed is null.
// One sum() per aggregation query (the multi-aggregate pitfall).

import { AggregateField, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { MEMBER_MODEL_V2 } from '@/lib/registrations/teamMembers'
import type { CapacityUnit } from '@/lib/registrations/capacityUnit'

type Count = number | null

export interface TeamPassMembers { passId: string; passName: string; activeMembers: Count; checkedInMembers: Count }

export interface TeamAnalytics {
  /** The event's capacity method in effect (people-based counts members against capacity; booking-based, bookings). */
  capacityUnit:        CapacityUnit
  // ── Bookings ──
  teamBookings:        Count   // confirmed team bookings with individual members
  legacyTeamBookings:  Count   // confirmed team bookings without member records (unmigrated) — members not countable
  fullyAttendedTeams:  Count
  partiallyAttendedTeams: Count
  groupAdmittedTeams:  Count   // migrated teams admitted as a group before member check-in existed
  // ── People ──
  totalMembers:        Count   // every member recorded on those bookings (active + cancelled)
  activeMembers:       Count
  cancelledMembers:    Count
  replacementMembers:  Count
  checkedInMembers:    Count   // individually checked in
  groupAdmittedMembers: Count  // members of group-admitted migrated teams (admitted as a group, not individually)
  notCheckedInMembers: Count
  byPass:              TeamPassMembers[] | null
}

const safe = async <T>(p: Promise<T>): Promise<T | null> => { try { return await p } catch { return null } }
const cnt = (q: Query) => safe(q.count().get().then(s => s.data().count))
const sum = (q: Query, field: string) => safe(q.aggregate({ v: AggregateField.sum(field) }).get().then(s => {
  const v = s.data().v
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}))
const minus = (a: Count, ...b: Count[]): Count => (a === null || b.some(x => x === null) ? null : Math.max(0, b.reduce<number>((x, y) => x - (y as number), a)))

/**
 * The team section, or null when the event has no confirmed member-model team booking (nothing to show — the
 * section is then absent, never a panel of zeros). Pass ids/names come from the caller's already-read event doc.
 */
export async function readTeamAnalytics(input: {
  eventSlug: string; organizerUid: string; capacityUnit: CapacityUnit; passes: Array<{ id: string; name: string }>
}): Promise<TeamAnalytics | null> {
  const regs = adminDb.collection('registrations').where('organizerUid', '==', input.organizerUid).where('eventSlug', '==', input.eventSlug)
  const confirmed = regs.where('status', '==', 'confirmed')
  const teams = confirmed.where('memberModel', '==', MEMBER_MODEL_V2)
  const groupIn = teams.where('checkedIn', '==', true)
  const membersIn = groupIn.where('checkedInSource', '==', 'members')

  const [teamBookings, allTeamBookings, active, cancelled, replaced, admitted, complete, partial, checkedInAll, checkedInMembersSrc, inAllHead, inMembersHead] = await Promise.all([
    cnt(teams),
    cnt(confirmed.where('registrationType', '==', 'team')),
    sum(teams, 'headcount'),
    sum(teams, 'cancelledMemberCount'),
    sum(teams, 'replacementMemberCount'),
    sum(teams, 'memberCheckin.admitted'),
    cnt(teams.where('memberCheckin.complete', '==', true)),
    cnt(teams.where('memberCheckin.complete', '==', false)),
    cnt(groupIn),
    cnt(membersIn),
    sum(groupIn, 'headcount'),
    sum(membersIn, 'headcount'),
  ])
  // Final-audit B1 — no confirmed member-model team booking, OR the team-booking count itself could not be read: the
  // section is absent. Never a panel of "not measured" figures on an event that may have no teams at all.
  if (teamBookings === 0 || teamBookings === null) return null

  // A member-model booking checked in by any source other than its members was admitted as a group (Phase 3).
  const groupAdmittedTeams = minus(checkedInAll, checkedInMembersSrc)
  const groupAdmittedMembers = minus(inAllHead, inMembersHead)
  const byPass = await Promise.all(input.passes.slice(0, 50).map(async p => {
    const q = teams.where('passId', '==', p.id)
    const [a, c] = await Promise.all([sum(q, 'headcount'), sum(q, 'memberCheckin.admitted')])
    return { passId: p.id, passName: p.name, activeMembers: a, checkedInMembers: c }
  })).catch(() => null)

  return {
    capacityUnit: input.capacityUnit,
    teamBookings,
    legacyTeamBookings: minus(allTeamBookings, teamBookings),
    fullyAttendedTeams: complete,
    partiallyAttendedTeams: partial,
    groupAdmittedTeams,
    totalMembers: active === null || cancelled === null ? null : active + cancelled,
    activeMembers: active,
    cancelledMembers: cancelled,
    replacementMembers: replaced,
    checkedInMembers: admitted,
    groupAdmittedMembers,
    notCheckedInMembers: minus(active, admitted, groupAdmittedMembers),
    byPass: byPass?.filter(p => (p.activeMembers ?? 1) > 0) ?? null,
  }
}
