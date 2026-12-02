// Team Registration 2.0 · Phase 9 — capacity counting and team pricing: the PURE rules and source pins.
// Behaviour against Firestore: tests/emulator/teamCapacityPricing.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  storedCapacityUnit, effectiveCapacityUnit, bookingHeadcount, teamExtraOf, capacityUnitsFor, exceedsCapacity,
  NEW_EVENT_CAPACITY_UNIT, CAPACITY_UNIT_LABEL,
} from '@/lib/registrations/capacityUnit'
import { seatsTaken } from '@/lib/registrations/capacityReservation'
import { bookingPrice, previewTeamSize } from '@/lib/registrations/teamPricing'
import { computeDiscount } from '@/lib/coupons/validate'
import { protectedCounterFieldsUnchanged, PROTECTED_COUNTER_FIELDS, PROTECTED_COUNTER_MAPS } from '@/lib/reconciliation/counterGuard'
import * as reconExports from '@/lib/reconciliation/events'
import { buildEventEditUpdate } from '@/lib/events/editing/applyEdit'
import { classifyEditKey } from '@/lib/events/editing/fieldClassification'
import { BOOKING_BASED_WARNING } from '@/components/dashboard/CapacityCountingSection'
import type { CouponDocument } from '@/lib/coupons/types'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const team = (size: number) => ({ registrationType: 'team', team: { size } })

describe('capacity method — stored, effective, units', () => {
  it('new events are people-based; a missing / unknown setting is the legacy booking-based method', () => {
    expect(NEW_EVENT_CAPACITY_UNIT).toBe('person')
    expect(storedCapacityUnit({ capacityUnit: 'person' })).toBe('person')
    expect(storedCapacityUnit({ capacityUnit: 'registration' })).toBe('registration')
    expect(storedCapacityUnit({})).toBe('registration')
    expect(storedCapacityUnit({ capacityUnit: 'seats' })).toBe('registration')
    expect(storedCapacityUnit(null)).toBe('registration')
  })
  it('flag off ⇒ booking-based whatever is stored', () => {
    expect(effectiveCapacityUnit({ capacityUnit: 'person' }, false)).toBe('registration')
    expect(effectiveCapacityUnit({ capacityUnit: 'person' }, true)).toBe('person')
  })
  it('an individual is 1 unit in both modes; a team of 5 is 5 (people) or 1 (booking)', () => {
    expect(capacityUnitsFor('person', bookingHeadcount({}))).toBe(1)
    expect(capacityUnitsFor('registration', bookingHeadcount({}))).toBe(1)
    expect(capacityUnitsFor('person', bookingHeadcount(team(5)))).toBe(5)
    expect(capacityUnitsFor('registration', bookingHeadcount(team(5)))).toBe(1)
  })
  it('headcount: member-model headcount wins, else team.size, else 1; extras = headcount − 1', () => {
    expect(bookingHeadcount({ headcount: 4, ...team(9) })).toBe(4)
    expect(bookingHeadcount(team(3))).toBe(3)
    expect(bookingHeadcount({ registrationType: 'team', team: { size: 0 } })).toBe(1)
    expect(bookingHeadcount({ team: null })).toBe(1)
    expect(teamExtraOf(team(5))).toBe(4)
    expect(teamExtraOf({})).toBe(0)
  })
  it('exceedsCapacity: units = 1 is exactly the historical taken >= cap; null = uncapped', () => {
    for (const taken of [0, 9, 10, 11]) expect(exceedsCapacity(taken, 1, 10)).toBe(taken >= 10)
    expect(exceedsCapacity(5, 5, 10)).toBe(false)   // 5 + 5 = 10 fits exactly
    expect(exceedsCapacity(6, 5, 10)).toBe(true)
    expect(exceedsCapacity(1e6, 5, null)).toBe(false)
  })
  it('labels are plain language', () => {
    expect(CAPACITY_UNIT_LABEL).toEqual({ person: 'People-based', registration: 'Booking-based' })
  })
})

describe('seatsTaken — people add the team extras; booking-based is unchanged', () => {
  const counter = {
    totalCount: 3, reservedCount: 1, passCounts: { p1: 3 }, reservedPassCounts: { p1: 1 },
    teamExtraCount: 6, reservedTeamExtraCount: 2, passTeamExtraCounts: { p1: 6 }, reservedPassTeamExtraCounts: { p1: 2 },
  }
  it('booking-based ignores the extras (default unit)', () => {
    expect(seatsTaken(counter, 'p1')).toEqual({ event: 4, pass: 4 })
    expect(seatsTaken(counter, 'p1', 'registration')).toEqual({ event: 4, pass: 4 })
  })
  it('people-based counts confirmed + reserved people', () => {
    expect(seatsTaken(counter, 'p1', 'person')).toEqual({ event: 12, pass: 12 })
  })
  it('a legacy counter without extras reads as bookings', () => {
    expect(seatsTaken({ totalCount: 2, passCounts: { p1: 2 } }, 'p1', 'person')).toEqual({ event: 2, pass: 2 })
  })
})

describe('bookingPrice — pass price × participants, integer paise', () => {
  it('individual unchanged', () => {
    expect(bookingPrice(50000, null, true)).toEqual({ unitPaise: 50000, quantity: 1, subtotalPaise: 50000 })
  })
  it('3 × ₹500 = ₹1,500; 5 × ₹500 = ₹2,500', () => {
    expect(bookingPrice(50000, { size: 3 }, true).subtotalPaise).toBe(150000)
    expect(bookingPrice(50000, { size: 5 }, true)).toEqual({ unitPaise: 50000, quantity: 5, subtotalPaise: 250000 })
  })
  it('flag off: a team is priced as one pass (legacy)', () => {
    expect(bookingPrice(50000, { size: 5 }, false)).toEqual({ unitPaise: 50000, quantity: 1, subtotalPaise: 50000 })
  })
  it('free pass stays free for any team', () => {
    expect(bookingPrice(0, { size: 5 }, true).subtotalPaise).toBe(0)
  })
  it('refuses fractional paise and overflow', () => {
    expect(() => bookingPrice(100.5, null, true)).toThrow(RangeError)
    expect(() => bookingPrice(-1, null, true)).toThrow(RangeError)
    expect(() => bookingPrice(Number.MAX_SAFE_INTEGER, { size: 3 }, true)).toThrow(RangeError)
  })
})

describe('previewTeamSize — untrusted, clamped, preview only', () => {
  const rules = { registrationMode: 'both', teamSettings: { minTeamSize: 2, maxTeamSize: 6 } }
  it('honoured only with the flag on and a team-taking event', () => {
    expect(previewTeamSize(5, rules, true)).toBe(5)
    expect(previewTeamSize(5, rules, false)).toBe(1)
    expect(previewTeamSize(5, { registrationMode: 'individual' }, true)).toBe(1)
  })
  it('clamped to the event bounds; junk is an individual', () => {
    expect(previewTeamSize(500, rules, true)).toBe(6)
    expect(previewTeamSize(1, rules, true)).toBe(1)
    expect(previewTeamSize('5', rules, true)).toBe(1)
    expect(previewTeamSize(2.5, rules, true)).toBe(1)
  })
})

describe('coupons on the team total — the existing engine, unchanged', () => {
  const c = (type: CouponDocument['type'], value: number) => ({ type, value } as CouponDocument)
  it('5 × ₹500 − ₹250 fixed = ₹2,250', () => {
    const total = bookingPrice(50000, { size: 5 }, true).subtotalPaise
    expect(total - computeDiscount(c('fixed', 25000), total)).toBe(225000)
  })
  it('percentage floors on the total; fixed never exceeds it; free zeroes it', () => {
    expect(computeDiscount(c('percentage', 10), 150000)).toBe(15000)
    expect(computeDiscount(c('percentage', 33), 100001)).toBe(33000)
    expect(computeDiscount(c('fixed', 999999), 150000)).toBe(150000)
    expect(computeDiscount(c('free', 0), 250000)).toBe(250000)
  })
})

describe('counter guard — the Phase 9 fields are protected', () => {
  it('includes the team-extra counters and maps', () => {
    expect(PROTECTED_COUNTER_FIELDS).toEqual(expect.arrayContaining(['teamExtraCount', 'reservedTeamExtraCount', 'totalCount']))
    expect(PROTECTED_COUNTER_MAPS).toEqual(expect.arrayContaining(['passTeamExtraCounts', 'reservedPassTeamExtraCounts', 'passCounts']))
  })
  it('a moved extra is a conflict; equal (missing ⇒ 0) is not', () => {
    expect(protectedCounterFieldsUnchanged({ totalCount: 2 }, { totalCount: 2, teamExtraCount: 0 })).toBe(true)
    expect(protectedCounterFieldsUnchanged({ teamExtraCount: 4 }, { teamExtraCount: 5 })).toBe(false)
    expect(protectedCounterFieldsUnchanged({ passTeamExtraCounts: { p: 1 } }, { passTeamExtraCounts: { p: 2 } })).toBe(false)
  })
  it('reconciliation still re-exports the guard (existing importers keep working)', () => {
    expect(reconExports.protectedCounterFieldsUnchanged).toBe(protectedCounterFieldsUnchanged)
  })
})

describe('event edit — capacityUnit through the existing mapper', () => {
  const ctx = { feeModelEditable: false, actorUid: 'u', nowIso: '2026-11-12T00:00:00Z' }
  it('is a safe key, but the mapper refuses it unless the route allowed it (rollback, flag off)', () => {
    expect(classifyEditKey('capacityUnit')).toBe('safe')
    expect(() => buildEventEditUpdate({ capacityUnit: 'person' }, {}, {}, ctx)).toThrow(RangeError)
  })
  it('writes the top-level field only when the method actually changes', () => {
    const on = { ...ctx, capacityUnitEditable: true }
    expect(buildEventEditUpdate({ capacityUnit: 'person' }, {}, {}, on).updates).toEqual({ capacityUnit: 'person' })
    expect(buildEventEditUpdate({ capacityUnit: 'registration' }, {}, {}, on).changedFields).toEqual([])   // legacy = booking-based
    expect(buildEventEditUpdate({ capacityUnit: 'person' }, { capacityUnit: 'person' }, {}, on).changedFields).toEqual([])
    expect(buildEventEditUpdate({ capacityUnit: 'registration' }, { capacityUnit: 'person' }, {}, on).updates).toEqual({ capacityUnit: 'registration' })
  })
  it('refuses an unknown method', () => {
    expect(() => buildEventEditUpdate({ capacityUnit: 'seats' as 'person' }, {}, {}, { ...ctx, capacityUnitEditable: true })).toThrow(RangeError)
  })
})

describe('warning text — exactly as specified', () => {
  it('title, body and actions', () => {
    expect(BOOKING_BASED_WARNING.title).toBe("You're changing how event capacity is calculated")
    expect(BOOKING_BASED_WARNING.message).toBe("Booking-based capacity counts each registration as one unit, regardless of the number of team members. For example, a team of five will consume only one capacity unit instead of five. This may allow more participants than the event's stated capacity. Are you sure you want to continue?")
    expect(BOOKING_BASED_WARNING.confirmLabel).toBe('Switch to booking-based')
    expect(BOOKING_BASED_WARNING.cancelLabel).toBe('Cancel')
  })
})

describe('source pins — every path uses the shared rules', () => {
  it('capacity checks are unit-aware on every registration path', () => {
    for (const f of ['lib/firebase/firestore/registrations.ts', 'lib/payments/settleCapturedRegistration.ts', 'lib/registrations/gate.ts']) {
      expect(src(f)).toContain('exceedsCapacity(')
      expect(src(f)).toContain('effectiveCapacityUnit(')
    }
  })
  it('the booking total comes from bookingPrice on create-order, submit, fee-preview, validate-coupon and walk-in', () => {
    for (const f of ['app/api/registrations/create-order/route.ts', 'app/api/registrations/submit/route.ts',
      'app/api/registrations/fee-preview/route.ts', 'app/api/registrations/validate-coupon/route.ts', 'app/api/checkin/walkin/route.ts']) {
      expect(src(f)).toContain('bookingPrice(')
    }
  })
  it('create-order prices the VALIDATED team, after validation', () => {
    const s = src('app/api/registrations/create-order/route.ts')
    expect(s.indexOf('bookingPrice(unitPricePaise, teamCheck.team')).toBeGreaterThan(s.indexOf('const teamCheck = validateTeamSubmission'))
    expect(s.indexOf('validateCoupon(slug, couponCode, passId, originalAmountPaise)')).toBeGreaterThan(s.indexOf('bookingPrice(unitPricePaise'))
  })
  it('the edit route gates capacityUnit on the flag and counts people before switching', () => {
    const s = src('app/api/organizer/events/[eventId]/edit/route.ts')
    expect(s).toContain("code: 'TEAM_MEMBERS_V2_DISABLED'")
    expect(s).toContain('backfillTeamExtraCounters(slug)')
    expect(s).toContain("code: 'CAPACITY_COUNT_BUSY'")
  })
  it('publish carries the method; new drafts and duplicates store people-based (flag on)', () => {
    expect(src('app/api/events/publish/route.ts')).toContain('...(keepCapacityUnit ? { capacityUnit: keepCapacityUnit } : {})')
    expect(src('app/api/organizer/drafts/route.ts')).toContain('{ capacityUnit: NEW_EVENT_CAPACITY_UNIT }')
    expect(src('app/api/organizer/events/[eventId]/duplicate/route.ts')).toContain('{ capacityUnit: NEW_EVENT_CAPACITY_UNIT }')
  })
})
