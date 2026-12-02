// Team Registration 2.0 · Phase 9 — the ONE booking-price rule. PURE.
//
// A booking is priced per participant at the selected pass's price: an individual pays the pass price, a team of N
// pays N × the pass price (every member holds the same pass — a booking has one passId, so mixed passes do not
// exist). There is no separate team price, no per-booking price and no pricingUnit setting.
//
// Only while teamMembersV2 is on. With it off a team booking is priced exactly as before Phase 9 (one pass price for
// the whole booking), so nothing changes for any event until the flag is turned on.
//
// The result is the UNDISCOUNTED subtotal: coupons (lib/coupons/validate) and fees (lib/fees/checkoutCharge) are
// applied to it by the existing engines, unchanged. Integer paise throughout.

import { bookingHeadcount } from '@/lib/registrations/capacityUnit'
import { resolveRegistrationMode, teamSizeBounds, type TeamSettingsInput } from '@/lib/registrations/teamRegistration'

export interface BookingPrice {
  /** The selected pass's price for one participant (early bird already resolved), paise. */
  unitPaise:     number
  /** Participants priced: the team's size, or 1. */
  quantity:      number
  /** unitPaise × quantity — the amount coupons and fees are applied to, paise. */
  subtotalPaise: number
}

/**
 * PURE — the booking's undiscounted price. `team` must be the SERVER-VALIDATED team (validateTeamSubmission), or the
 * stored one; it is never taken from a request body directly.
 */
export function bookingPrice(
  unitPaise: number,
  team: { size?: unknown } | null | undefined,
  teamMembersOn: boolean,
): BookingPrice {
  if (!Number.isSafeInteger(unitPaise) || unitPaise < 0) throw new RangeError('Pass price must be whole paise.')
  const quantity = teamMembersOn && team ? bookingHeadcount({ registrationType: 'team', team }) : 1
  const subtotalPaise = unitPaise * quantity
  if (!Number.isSafeInteger(subtotalPaise)) throw new RangeError('Booking total is out of range.')
  return { unitPaise, quantity, subtotalPaise }
}

/**
 * PURE — the team size a PREVIEW may price (fee-preview, validate-coupon). Untrusted input: honoured only when the
 * flag is on and the event takes teams, and clamped to the event's own size bounds. Anything else prices one
 * participant. Never authoritative — create-order and submit price the validated team.
 */
export function previewTeamSize(
  raw: unknown,
  rules: { registrationMode?: unknown; teamSettings?: TeamSettingsInput | null } | null | undefined,
  teamMembersOn: boolean,
): number {
  if (!teamMembersOn || resolveRegistrationMode(rules) === 'individual') return 1
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 2) return 1   // < 2 = an individual entry
  const { min, max } = teamSizeBounds(rules?.teamSettings ?? null)
  return Math.min(max, Math.max(min, raw))
}
