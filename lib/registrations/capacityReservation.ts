// RD-B11 R1 · seats HELD by paid registrations awaiting approval — PURE.
//
// A paid registration on a manual-approval event used to take no seat until approved, so a full
// event kept taking money for seats it could never confirm (approval then failed on capacity and
// every extra payer needed a manual refund). Now settlement RESERVES the seat atomically with the
// registration: `registrationCounters/{slug}.reservedCount` (+ `reservedPassCounts[passId]`), and
// the registration carries `capacityReserved: true`. Every capacity decision counts confirmed AND
// reserved seats. Approval converts the reservation into a confirmed seat (reserved −1, total +1 —
// never both); rejection / cancellation (which require a completed refund) releases it — exactly
// once, because the flag is cleared in the same transaction. Free pending registrations are
// unchanged: they reserve nothing and are checked at approval, as before.

export interface CapacityCounter {
  totalCount?:         unknown
  passCounts?:         unknown
  reservedCount?:      unknown
  reservedPassCounts?: unknown
  /** Team Registration 2.0 · Phase 9 — people beyond one per booking (lib/registrations/capacityUnit). */
  teamExtraCount?:              unknown
  passTeamExtraCounts?:         unknown
  reservedTeamExtraCount?:      unknown
  reservedPassTeamExtraCounts?: unknown
}

const n = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0
const map = (v: unknown): Record<string, unknown> => v && typeof v === 'object' ? v as Record<string, unknown> : {}

/**
 * Seats taken for capacity purposes: confirmed + reserved, event-wide and for this pass. Booking-based (the default,
 * every existing caller): BOOKINGS, exactly as before. People-based (Team Registration 2.0 · Phase 9): bookings plus
 * the people beyond one per team booking — i.e. people.
 */
export function seatsTaken(counter: CapacityCounter | null | undefined, passId: string, unit: 'person' | 'registration' = 'registration'): { event: number; pass: number } {
  const bookings = {
    event: n(counter?.totalCount) + n(counter?.reservedCount),
    pass:  n(map(counter?.passCounts)[passId]) + n(map(counter?.reservedPassCounts)[passId]),
  }
  if (unit !== 'person') return bookings
  return {
    event: bookings.event + n(counter?.teamExtraCount) + n(counter?.reservedTeamExtraCount),
    pass:  bookings.pass + n(map(counter?.passTeamExtraCounts)[passId]) + n(map(counter?.reservedPassTeamExtraCounts)[passId]),
  }
}

/** Reserved seats only (event-wide). */
export function reservedSeats(counter: CapacityCounter | null | undefined): number {
  return n(counter?.reservedCount)
}
