// F-06 — the counter repair's write guard (lib/reconciliation/events.ts) is a PURE comparison of the protected counter
// fields between the pre-count snapshot and the counter re-read in the guarded transaction. Behaviour on real Firestore
// races: tests/emulator/financialF06CounterRepairGuard.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { protectedCounterFieldsUnchanged, countMapsEqual, PROTECTED_COUNTER_FIELDS, PROTECTED_COUNTER_MAPS } from '@/lib/reconciliation/events'

const base = {
  totalCount: 2, pendingCount: 1, cancelledCount: 0, rejectedCount: 0, reservedCount: 1, revenuePaise: 100_000,
  passCounts: { p1: 2 }, reservedPassCounts: { p1: 1 },
  // Team Registration 2.0 · Phase 9 — the people beyond one per team booking are protected the same way.
  teamExtraCount: 3, reservedTeamExtraCount: 1, passTeamExtraCounts: { p1: 3 }, reservedPassTeamExtraCounts: { p1: 1 },
}

describe('F-06 · the counter repair guard', () => {
  it('protects exactly the fields the repair writes as absolute values', () => {
    expect([...PROTECTED_COUNTER_FIELDS].sort()).toEqual(['cancelledCount', 'pendingCount', 'rejectedCount', 'reservedCount', 'reservedTeamExtraCount', 'revenuePaise', 'teamExtraCount', 'totalCount'])
    expect([...PROTECTED_COUNTER_MAPS].sort()).toEqual(['passCounts', 'passTeamExtraCounts', 'reservedPassCounts', 'reservedPassTeamExtraCounts'])
  })

  it('unchanged ⇒ true; any protected scalar changed ⇒ false', () => {
    expect(protectedCounterFieldsUnchanged(base, { ...base })).toBe(true)
    for (const f of PROTECTED_COUNTER_FIELDS) expect(protectedCounterFieldsUnchanged(base, { ...base, [f]: (base[f] as number) + 1 }), f).toBe(false)
  })

  it('compares the NESTED pass maps per key — a pass-only change is detected even when every total is unchanged', () => {
    expect(protectedCounterFieldsUnchanged(base, { ...base, passCounts: { p1: 1, p2: 1 } })).toBe(false)          // a registration moved between passes
    expect(protectedCounterFieldsUnchanged(base, { ...base, reservedPassCounts: { p1: 0, p2: 1 } })).toBe(false)
    expect(protectedCounterFieldsUnchanged(base, { ...base, passCounts: { p1: 2, p2: 0 } })).toBe(true)           // a zero key is no change
  })

  it('missing fields and missing maps count as 0 / empty (legacy counters)', () => {
    expect(protectedCounterFieldsUnchanged({ totalCount: 0 }, {})).toBe(true)
    expect(protectedCounterFieldsUnchanged({}, { passCounts: {}, reservedCount: 0 })).toBe(true)
    expect(protectedCounterFieldsUnchanged({}, { totalCount: 1 })).toBe(false)
    expect(countMapsEqual(undefined, { p1: 0 })).toBe(true)
    expect(countMapsEqual(undefined, { p1: 1 })).toBe(false)
  })

  it('ignores fields the repair does not write as absolutes (attendance, timestamps, statsVersion, eventSlug)', () => {
    expect(protectedCounterFieldsUnchanged(base, { ...base, checkedInCount: 9, passCheckedInCounts: { p1: 9 }, updatedAt: 'x', statsVersion: 9, eventSlug: 'e' })).toBe(true)
  })

  it('a counter that disappeared (or never existed) never passes', () => {
    expect(protectedCounterFieldsUnchanged(base, undefined)).toBe(false)
    expect(protectedCounterFieldsUnchanged(undefined, base)).toBe(false)
  })
})
