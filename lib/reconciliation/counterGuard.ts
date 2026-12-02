// F-06 · the counter-repair guard — PURE. Moved out of lib/reconciliation/events (which re-exports every name) so the
// Team Registration 2.0 people-count backfill (lib/registrations/teamExtraCounts) can use the SAME guard without an
// import cycle. Behaviour unchanged except for the Phase 9 fields added to the protected sets.

/** Fields the repair writes as ABSOLUTE values, recomputed from the registrations. */
export const PROTECTED_COUNTER_FIELDS = [
  'totalCount', 'pendingCount', 'cancelledCount', 'rejectedCount', 'reservedCount', 'revenuePaise',
  // Team Registration 2.0 · Phase 9 — people beyond one per team booking (confirmed / reserved).
  'teamExtraCount', 'reservedTeamExtraCount',
] as const
export const PROTECTED_COUNTER_MAPS = ['passCounts', 'reservedPassCounts', 'passTeamExtraCounts', 'reservedPassTeamExtraCounts'] as const

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const asMap = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {})

/** Two count maps are equal when every pass id has the same count (a missing key counts as 0). */
export function countMapsEqual(a: unknown, b: unknown): boolean {
  const x = asMap(a), y = asMap(b)
  for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) if (num(x[k]) !== num(y[k])) return false
  return true
}

/** PURE — every protected counter field still holds its snapshot value (missing ⇒ 0; nested pass maps per key). */
export function protectedCounterFieldsUnchanged(before: Record<string, unknown> | undefined, now: Record<string, unknown> | undefined): boolean {
  if (!before || !now) return false
  return PROTECTED_COUNTER_FIELDS.every(f => num(before[f]) === num(now[f]))
    && PROTECTED_COUNTER_MAPS.every(f => countMapsEqual(before[f], now[f]))
}
