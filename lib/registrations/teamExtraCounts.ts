// Team Registration 2.0 · Phase 9 — the people beyond one per team booking, COUNTED FROM THE REGISTRATIONS. Server-only.
//
// The live counters (`teamExtraCount`, `passTeamExtraCounts`, and the reserved variants) are moved by every
// registration path in the same transaction as the booking (lib/registrations/capacityUnit). This module recomputes
// them from the registrations themselves, for two callers:
//   • the reconciler (lib/reconciliation/events) — verifies and repairs them like every other counter field;
//   • switching an EXISTING event to people-based capacity (the event edit route) — its team bookings made before the
//     live counters existed are counted in once, before the event starts counting people.
// Both write through the SAME guard as the counter repair (F-06): the counter is re-read in a transaction and written
// only if no counted field changed since the snapshot the counts were taken against — never an overwrite of a live
// change. A conflict is reported, never guessed through.
//
// One sum() per aggregation query: a query with several sum()s silently counts only docs holding EVERY summed field.

import { AggregateField, FieldValue, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { protectedCounterFieldsUnchanged } from '@/lib/reconciliation/counterGuard'

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * Σ(people − 1) over the TEAM registrations a query selects. A booking's people are its team size, adjusted by the
 * Phase 10 member changes it records (`headcountAdjust`: −1 per cancelled member, +1 per replacement) — the same
 * number its `headcount` holds. Three separate aggregates (one sum() each — see the pitfall above).
 */
export async function teamExtraOfQuery(q: Query): Promise<number> {
  const teamQ = q.where('registrationType', '==', 'team')
  const [count, sum, adjust] = await Promise.all([
    teamQ.count().get(),
    teamQ.aggregate({ size: AggregateField.sum('team.size') }).get(),
    teamQ.aggregate({ adjust: AggregateField.sum('headcountAdjust') }).get(),
  ])
  return Math.max(0, num(sum.data().size) + num(adjust.data().adjust) - count.data().count)
}

export interface TeamExtraCounts {
  teamExtraCount:              number
  reservedTeamExtraCount:      number
  passTeamExtraCounts:         Record<string, number>
  reservedPassTeamExtraCounts: Record<string, number>
}

/** The four counters, recomputed for one event (confirmed bookings; pending ones holding a reserved seat). */
export async function computeTeamExtraCounts(slug: string, passIds: string[]): Promise<TeamExtraCounts> {
  const regs = adminDb.collection('registrations').where('eventSlug', '==', slug)
  const confirmed = regs.where('status', '==', 'confirmed')
  const reserved = regs.where('status', '==', 'pending').where('capacityReserved', '==', true)
  const [teamExtraCount, reservedTeamExtraCount, perPass] = await Promise.all([
    teamExtraOfQuery(confirmed),
    teamExtraOfQuery(reserved),
    Promise.all(passIds.map(async pid => [pid, await teamExtraOfQuery(confirmed.where('passId', '==', pid)), await teamExtraOfQuery(reserved.where('passId', '==', pid))] as const)),
  ])
  const passTeamExtraCounts: Record<string, number> = {}
  const reservedPassTeamExtraCounts: Record<string, number> = {}
  for (const [pid, c, r] of perPass) { passTeamExtraCounts[pid] = c; reservedPassTeamExtraCounts[pid] = r }
  return { teamExtraCount, reservedTeamExtraCount, passTeamExtraCounts, reservedPassTeamExtraCounts }
}

export type BackfillOutcome = { ok: true } | { ok: false; reason: 'concurrent_change' }

/**
 * Brings an event's team-extra counters in line with its registrations, under the F-06 guard. Used once when an
 * existing event switches to people-based capacity: its earlier team bookings were never counted as people.
 */
export async function backfillTeamExtraCounters(slug: string): Promise<BackfillOutcome> {
  const counterRef = adminDb.collection('registrationCounters').doc(slug)
  const snap = await counterRef.get()
  // No counter yet ⇒ no registration yet: nothing to count, and no counter doc is created ahead of publish.
  if (!snap.exists) return { ok: true }
  const before = snap.data() as Record<string, unknown>
  const eventSnap = await adminDb.collection('events').doc(slug).get()
  const passes = (eventSnap.data()?.pricing as { passes?: Array<{ id?: unknown }> } | undefined)?.passes ?? []
  const passIds = [...new Set([
    ...passes.map(p => String(p.id ?? '')).filter(Boolean),
    ...Object.keys((before.passCounts as Record<string, unknown>) ?? {}),
    ...Object.keys((before.reservedPassCounts as Record<string, unknown>) ?? {}),
  ])]
  const counts = await computeTeamExtraCounts(slug, passIds)
  return adminDb.runTransaction<BackfillOutcome>(async txn => {
    const now = await txn.get(counterRef)
    const nowData = now.exists ? now.data() as Record<string, unknown> : {}
    // No counted field (bookings, reservations, the extras themselves) may have moved since the snapshot.
    if (!protectedCounterFieldsUnchanged(before, nowData)) return { ok: false, reason: 'concurrent_change' }
    txn.set(counterRef, { eventSlug: slug, ...counts, peopleCountedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }, { merge: true })
    return { ok: true }
  })
}
