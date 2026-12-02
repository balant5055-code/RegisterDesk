// Team Registration 2.0 · Phase 9 — HOW an event's capacity is counted. PURE (no I/O): safe for client, server, tests.
//
// Two methods (confirmed business decision):
//   • 'person'        — people-based: one individual = 1 unit; a team of five = 5 units. The DEFAULT for NEW events.
//   • 'registration'  — booking-based: one booking = 1 unit, whatever the team size. Today's behaviour.
//
// RESOLUTION — never a silent reinterpretation of an existing event:
//   • a stored 'person' is people-based; ANYTHING else (absent, legacy, unknown) is booking-based;
//   • the method only takes effect with teamMembersV2 ON. With the flag off every event counts bookings, exactly
//     as before — the flag stays the switch for all Team Registration 2.0 behaviour.
//
// COUNTING — the existing booking counters are untouched. Beside them, every path that moves a team booking's seat
// also moves `teamExtraCount` (+ per pass, + the reserved variants) by the people BEYOND one per booking (size − 1),
// in the SAME transaction, always (whatever the flag). People = bookings + extras. For an individual registration
// both methods are identical by construction.

export type CapacityUnit = 'person' | 'registration'

export const CAPACITY_UNITS: readonly CapacityUnit[] = ['person', 'registration'] as const

/** The method a NEW event is created with. */
export const NEW_EVENT_CAPACITY_UNIT: CapacityUnit = 'person'

/** PURE — the method STORED on an event (or its draft). Absent / unknown ⇒ booking-based (the legacy behaviour). */
export function storedCapacityUnit(event: { capacityUnit?: unknown } | null | undefined): CapacityUnit {
  return event?.capacityUnit === 'person' ? 'person' : 'registration'
}

/** PURE — the method IN EFFECT: the stored one with Team Registration 2.0 on; booking-based with it off. */
export function effectiveCapacityUnit(event: { capacityUnit?: unknown } | null | undefined, teamMembersOn: boolean): CapacityUnit {
  return teamMembersOn ? storedCapacityUnit(event) : 'registration'
}

/**
 * PURE — how many PEOPLE a booking is. A team booking is its recorded size (≥ 1); anything else is one person.
 * Read from the booking itself (`team.size`, or `headcount` on a member-model booking) so the number every path
 * counts is the one the booking was created with.
 */
export function bookingHeadcount(reg: { registrationType?: unknown; team?: { size?: unknown } | null; headcount?: unknown } | null | undefined): number {
  if (!reg) return 1
  const h = reg.headcount
  if (typeof h === 'number' && Number.isInteger(h) && h >= 1) return h
  const s = reg.team?.size
  if ((reg.registrationType === 'team' || reg.team) && typeof s === 'number' && Number.isInteger(s) && s >= 1) return s
  return 1
}

/** PURE — the people beyond one per booking (what `teamExtraCount` tracks). 0 for an individual. */
export function teamExtraOf(reg: Parameters<typeof bookingHeadcount>[0]): number {
  return bookingHeadcount(reg) - 1
}

/** PURE — capacity units a booking of `headcount` people consumes under `unit`. */
export function capacityUnitsFor(unit: CapacityUnit, headcount: number): number {
  return unit === 'person' ? Math.max(1, Math.floor(headcount)) : 1
}

/**
 * PURE — does a booking of `units` fit? `taken` already includes reserved seats. For `units` = 1 this is exactly the
 * historical `taken >= capacity` refusal; null capacity = uncapped.
 */
export function exceedsCapacity(taken: number, units: number, capacity: number | null): boolean {
  return capacity !== null && taken + units > capacity
}

/** Organizer-facing labels (never the stored values). */
export const CAPACITY_UNIT_LABEL: Record<CapacityUnit, string> = {
  person:       'People-based',
  registration: 'Booking-based',
}
