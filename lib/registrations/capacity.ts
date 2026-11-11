import type { CapacityPlan, CapacityPlanMeta, PassAvailability, AvailabilityStatus } from './types'

// ─── Plan definitions ─────────────────────────────────────────────────────────

export const CAPACITY_PLANS: Record<CapacityPlan, CapacityPlanMeta> = {
  free:      { label: 'Free Plan',    limit: 100   },
  pack_200:  { label: '200 Pack',     limit: 200   },   // RD-LICENSE-01B — V2 Free (200)
  pack_500:  { label: '500 Pack',     limit: 500   },
  pack_1000: { label: '1,000 Pack',   limit: 1000  },
  pack_2500: { label: '2,500 Pack',   limit: 2500  },   // RD-LICENSE-01B — V2 Professional (2,500)
  pack_5000: { label: '5,000 Pack',   limit: 5000  },
  unlimited: { label: 'Unlimited',    limit: null  },
}

// Number of remaining seats below which a pass shows "Low Availability".
export const LOW_AVAILABILITY_THRESHOLD = 10

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Returns the total registrations allowed for a plan. null = unlimited. */
export function resolveTotalCapacity(plan: CapacityPlan): number | null {
  // A KNOWN plan returns its OWN limit — which is legitimately `null` for 'unlimited'.
  // Only an UNKNOWN plan (a corrupt/legacy stored value cast to CapacityPlan) falls
  // back to the Free cap. The previous `?? free.limit` wrongly treated 'unlimited''s
  // null as "unknown", capping Enterprise/unlimited events at 100 (RD-GA-HOTFIX-01).
  const meta = CAPACITY_PLANS[plan]
  return meta ? meta.limit : CAPACITY_PLANS.free.limit
}

/**
 * Effective event capacity for a STORED event doc read RAW inside a transaction (the
 * confirm/restore/approve/webhook paths use txn.get, NOT getEventBySlug, so they don't
 * get its legacy back-fill). This mirrors that back-fill so the atomic gate agrees with
 * the pre-check gate (RD-EVENT-GA-02B): a number is used as-is; an EXPLICIT `null` means
 * unlimited; an ABSENT `totalCapacity` (legacy/unstamped doc) is derived from
 * `capacityPlan`, else from `pricing.eventType` (free→100, paid→null). Without this, a
 * legacy capped event reads as uncapped in the confirm txn and can OVERSELL, because the
 * base-counter read + gate are skipped for a null (uncapped) capacity.
 */
export function deriveStoredEventCapacity(eventData: {
  totalCapacity?: unknown
  capacityPlan?:  unknown
  pricing?:       unknown
} | null | undefined): number | null {
  const tc = eventData?.totalCapacity
  if (typeof tc === 'number') return tc
  if (tc === null) return null                          // explicit unlimited
  const plan = eventData?.capacityPlan                  // absent totalCapacity → legacy derive
  if (typeof plan === 'string') return resolveTotalCapacity(plan as CapacityPlan)
  const isPaid = (eventData?.pricing as Record<string, unknown> | null)?.eventType !== 'free'
  return isPaid ? null : 100
}

// ─── RD-FIN-02 · THE capacity summary every organizer / admin surface shows ─────────────────
//
// Four surfaces used to answer "what is this event's capacity?" four ways — the dashboard from
// the LICENCE, the events list / Command Center from the client-writable DRAFT pass sums,
// analytics from `totalCapacity` only when numeric, enforcement from deriveStoredEventCapacity.
// They disagree after an admin override, for legacy tier licences, and whenever a draft is
// edited. One definition now:
//   total     = the ENFORCED capacity of the live event (deriveStoredEventCapacity — the gate's
//               and the settlement transaction's own derivation). An uncapped event whose every
//               LIVE pass is capped is bounded by Σ live pass quantities (source 'passes').
//               Never the licence, never draft pricing. No live doc ⇒ the draft's intent.
//   used      = registrationCounters.totalCount — confirmed registrations. A cancellation
//               releases a seat; a REFUND does not (the registration stays confirmed until
//               cancelled). NOTE: since RD-B11 R1 the gate and the registration transactions also
//               count seats RESERVED by paid registrations awaiting approval (seatsTaken); this
//               summary does not yet, so "remaining" can be overstated (remediation P3-a).
//   remaining = max(0, total − used); overBy flags an oversell. Uncapped ⇒ null.

export type EventCapacitySource = 'event' | 'passes' | 'unlimited' | 'draft' | 'unknown'

export interface EventCapacitySummary {
  total:     number | null
  used:      number | null
  remaining: number | null
  overBy:    number
  /** UNCLAMPED (an oversell reads > 100) — views clamp. */
  fillPct:   number | null
  source:    EventCapacitySource
}

function sumLivePassCaps(pricing: unknown): number | null {
  const passes = (pricing as { passes?: unknown } | null | undefined)?.passes
  if (!Array.isArray(passes) || passes.length === 0) return null
  let sum = 0
  for (const p of passes as Array<{ unlimited?: unknown; quantity?: unknown }>) {
    if (p?.unlimited === true || typeof p?.quantity !== 'number' || !Number.isFinite(p.quantity)) return null
    sum += p.quantity
  }
  return sum
}

export function resolveEventCapacitySummary(input: {
  /** The LIVE events/{slug} data, or null when the event was never published. */
  eventDoc:            Parameters<typeof deriveStoredEventCapacity>[0]
  /** registrationCounters/{slug} data; null / absent doc ⇒ 0 used. */
  counter:             { totalCount?: unknown } | null | undefined
  /** The counter READ failed ⇒ used is unknown (never shown as 0). */
  counterUnavailable?: boolean
  /** The draft's intended capacity — consulted ONLY when there is no live doc. */
  draftIntent?:        unknown
}): EventCapacitySummary {
  let total: number | null
  let source: EventCapacitySource
  if (input.eventDoc) {
    const enforced = deriveStoredEventCapacity(input.eventDoc)
    if (enforced !== null) { total = enforced; source = 'event' }
    else { total = sumLivePassCaps(input.eventDoc.pricing); source = total === null ? 'unlimited' : 'passes' }
  } else {
    const i = input.draftIntent
    total = typeof i === 'number' && Number.isInteger(i) && i > 0 ? i : null
    source = total === null ? 'unknown' : 'draft'
  }
  const n = input.counter?.totalCount
  const used = input.counterUnavailable ? null
    : typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0
  if (total === null || used === null) return { total, used, remaining: null, overBy: 0, fillPct: null, source }
  return {
    total, used, source,
    remaining: Math.max(0, total - used),
    overBy:    Math.max(0, used - total),
    fillPct:   total > 0 ? Math.round((used / total) * 100) : 0,
  }
}

/**
 * Maps an Event License registration limit (from the license tier's
 * `limits.maxRegistrations`) to the capacity bucket that enforces it, so an event's
 * enforced capacity is driven by its purchased license — the single source of truth.
 * Both catalogs map EXACTLY: V1 (100→free, 1,000→pack_1000, 5,000→pack_5000, ∞→unlimited)
 * and V2 (200→pack_200, 1,000→pack_1000, 2,500→pack_2500, 5,000→pack_5000, ∞→unlimited);
 * any other value resolves to the smallest bucket that covers it. Historical V1 limits are
 * unchanged — none is 200 or 2,500, so no existing event's bucket shifts (RD-LICENSE-01B).
 */
export function capacityPlanForRegistrationLimit(maxRegistrations: number): CapacityPlan {
  if (!Number.isFinite(maxRegistrations)) return 'unlimited'
  // Ascending by limit — the new V2 buckets slot in so 200 and 2,500 map exactly.
  const ordered: CapacityPlan[] = ['free', 'pack_200', 'pack_500', 'pack_1000', 'pack_2500', 'pack_5000']
  for (const plan of ordered) {
    const limit = CAPACITY_PLANS[plan].limit
    if (limit != null && maxRegistrations <= limit) return plan
  }
  return 'unlimited'
}

/**
 * Computes the effective availability for a single pass, taking both
 * pass-level and event-level capacity into account.
 *
 * Remaining seats = min(passRemaining, eventRemaining).
 * Either dimension being unlimited (null) means only the other dimension binds.
 * Both unlimited → truly unlimited (remaining = null).
 */
export function computePassAvailability({
  passId,
  passCapacity,
  passCount,
  eventCapacity,
  eventTotalCount,
}: {
  passId:          string
  passCapacity:    number | null   // null = pass is unlimited
  passCount:       number
  eventCapacity:   number | null   // null = event plan is unlimited
  eventTotalCount: number
}): PassAvailability {
  const passRemaining  = passCapacity  === null ? null : Math.max(0, passCapacity  - passCount)
  const eventRemaining = eventCapacity === null ? null : Math.max(0, eventCapacity - eventTotalCount)

  let remaining: number | null
  if (passRemaining === null && eventRemaining === null) {
    remaining = null
  } else if (passRemaining === null) {
    remaining = eventRemaining
  } else if (eventRemaining === null) {
    remaining = passRemaining
  } else {
    remaining = Math.min(passRemaining, eventRemaining)
  }

  let status: AvailabilityStatus
  if (remaining !== null && remaining <= 0) {
    status = 'sold_out'
  } else if (remaining !== null && remaining <= LOW_AVAILABILITY_THRESHOLD) {
    status = 'low'
  } else {
    status = 'available'
  }

  return {
    passId,
    passCapacity,
    passCount,
    eventCapacity,
    eventTotalCount,
    remaining,
    status,
  }
}
