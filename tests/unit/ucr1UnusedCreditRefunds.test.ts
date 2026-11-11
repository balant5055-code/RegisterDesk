// UCR-1 — the pure rules: the 2% deduction (integer paise, once on the total), the exact proportional split of the net
// across purchase lines, the manual-closure rule and the closure instant. Behaviour on real Firestore and the gateway
// mock: tests/emulator/ucr1UnusedCreditRefunds.emu.test.ts.

import { describe, it, expect } from 'vitest'
import {
  REFUND_DEDUCTION_PERCENT, DEDUCTION_SERVICES, refundDeductionPaise, refundDeduction, allocateProportionally,
  eventClosedAtMs, requestEligibility, type ServiceState,
} from '@/lib/wallet/serviceRequestRules'

describe('the 2% deduction', () => {
  it('is 2%, rounded half up, in integer paise — on WhatsApp, certificates and photos only', () => {
    expect(REFUND_DEDUCTION_PERCENT).toBe(2)
    expect([...DEDUCTION_SERVICES]).toEqual(['whatsapp', 'certificates', 'media'])
    expect(refundDeductionPaise(29_500)).toBe(590)
    expect(refundDeductionPaise(25)).toBe(1)          // 0.5 → 1
    expect(refundDeductionPaise(24)).toBe(0)          // 0.48 → 0
    expect(refundDeductionPaise(0)).toBe(0)
    expect(refundDeduction('whatsapp', 29_500)).toEqual({ percent: 2, grossPaise: 29_500, deductionPaise: 590, netPaise: 28_910 })
    expect(refundDeduction('registrations', 29_500)).toBeNull()
    expect(refundDeduction('print_badges', 29_500)).toBeNull()
  })
  it('net + deduction always equals gross (never charged twice, never a fraction of a paisa)', () => {
    for (let g = 0; g < 5_000; g += 37) {
      const d = refundDeduction('media', g)!
      expect(d.netPaise + d.deductionPaise).toBe(g)
      expect(Number.isInteger(d.deductionPaise)).toBe(true)
    }
  })
})

describe('allocateProportionally — the approved net across the original purchases', () => {
  it('splits exactly (largest remainder) — the parts always sum to the total', () => {
    expect(allocateProportionally(28_910, [5_900, 23_600])).toEqual([5_782, 23_128])
    expect(allocateProportionally(100, [1, 1, 1])).toEqual([34, 33, 33])
    for (const total of [1, 99, 1_001, 28_910]) {
      const out = allocateProportionally(total, [7, 13, 29, 51])
      expect(out.reduce((n, x) => n + x, 0)).toBe(total)
    }
    expect(allocateProportionally(500, [0, 0])).toEqual([0, 0])
  })
})

describe('manual closure', () => {
  const s: ServiceState = {
    service: 'whatsapp', applicable: true, notApplicableReason: null, purchased: 500, used: 250, carriedIn: 0, carriedOut: 0, refunded: 0,
    remaining: 250, ownUnused: 250, paidPaise: 59_000, lots: [{ orderId: 'lic_x', at: 1, quantity: 300, totalPaise: 35_400 }, { orderId: 'add_x', at: 2, quantity: 200, totalPaise: 23_600 }],
    usedFront: 250, removedBack: 0, problem: null, facts: {},
  }
  const NOW = 1_800_000_000_000
  it('an automatic (review-deadline) cancellation is refused for a refund; the same event once archived is eligible with the deduction', () => {
    expect(requestEligibility('refund', s, { lifecycle: 'cancelled', campaignType: null, openRequest: false, closedAtMs: NOW - 3_600_000, windowAt: NOW, approvedPaise: 0, closedAutomatically: true }))
      .toMatchObject({ eligible: false, code: 'CLOSURE_NOT_MANUAL' })
    expect(requestEligibility('refund', s, { lifecycle: 'archived', campaignType: null, openRequest: false, closedAtMs: NOW - 3_600_000, windowAt: NOW, approvedPaise: 0 }))
      .toMatchObject({ eligible: true, quantity: 250, upperBoundPaise: 29_500, deduction: { netPaise: 28_910 } })
    expect(requestEligibility('refund', s, { lifecycle: 'published', campaignType: null, openRequest: false, closedAtMs: null, windowAt: NOW, approvedPaise: 0 }))
      .toMatchObject({ eligible: false, code: 'EVENT_NOT_CLOSED' })
  })
  it('the automatic cancellation never starts the 24-hour window; the organizer\'s archive does', () => {
    expect(eventClosedAtMs({ completedAt: null, cancelledAt: 100, archivedAt: 500, restoredAt: null, cancelledAutomatically: true })).toBe(500)
    expect(eventClosedAtMs({ completedAt: null, cancelledAt: 100, archivedAt: null, restoredAt: null, cancelledAutomatically: true })).toBeNull()
    expect(eventClosedAtMs({ completedAt: null, cancelledAt: 100, archivedAt: 500, restoredAt: null })).toBe(100)   // a manual cancellation still does
  })
})
