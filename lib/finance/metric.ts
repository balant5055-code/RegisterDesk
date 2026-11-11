// P2.1B · the Financial Operations metric contract. PURE — no Admin SDK.
//
// Every figure the Super Admin overview shows carries its value AND how much it can be trusted:
//   exact        — every read succeeded and was complete (a genuine 0 is exact)
//   lower_bound  — a capped read: the value is the minimum (the cap is named in `issues`)
//   incomplete   — read, but some source records lacked the summed field: the sum excludes them (named)
//   unavailable  — no authoritative source, or not computed (named)
//   failed       — a read failed (query error, missing index): NO value — never shown as 0
// Amounts are integer paise, INR. Nothing here is stored.

export type MetricState = 'exact' | 'lower_bound' | 'incomplete' | 'unavailable' | 'failed'

export interface Metric {
  /** 'count' — a count-only metric (no amount field exists to sum): `count` IS the value and valuePaise is null */
  unit?: 'paise' | 'count'
  /** integer paise; null when unavailable / failed (and for count-only metrics) */
  valuePaise: number | null
  /** lower_bound metrics that also know a maximum */
  upperBoundPaise?: number | null
  /** how many records the value covers (null when unknown) */
  count: number | null
  currency: 'INR'
  state: MetricState
  /** ISO time this metric was calculated */
  calculatedAt: string
  /** one-line calculation basis (the authoritative source and formula) */
  basis: string
  /** why the metric is not exact (empty when exact) */
  issues: string[]
}

const now = () => new Date().toISOString()

export function failedMetric(basis: string, issue: string): Metric {
  return { valuePaise: null, count: null, currency: 'INR', state: 'failed', calculatedAt: now(), basis, issues: [issue] }
}
export function unavailableMetric(basis: string, issue: string): Metric {
  return { valuePaise: null, count: null, currency: 'INR', state: 'unavailable', calculatedAt: now(), basis, issues: [issue] }
}

/** A raw aggregate read: null = the read failed. */
export type Read = number | null

/**
 * PURE — a "Σ field over a query" metric from its reads:
 *   count          — count() of the query
 *   indexedCount   — count() of the query ordered by the summed field (the rows the amount index holds); null = not
 *                    checked (the field is optional and absent means 0)
 *   sums           — the single-field sums whose signed total is the value (e.g. net − manual − partial)
 * Any failed read ⇒ failed. Rows missing from the amount index ⇒ incomplete (named). A non-integer total ⇒ incomplete.
 */
export function composeSumMetric(input: {
  basis: string
  count: Read
  indexedCount?: Read | undefined
  sums: Array<{ label: string; value: Read; sign?: 1 | -1 }>
}): Metric {
  const failedReads = [
    ...(input.count === null ? ['count'] : []),
    ...(input.indexedCount === null ? ['completeness count'] : []),
    ...input.sums.filter(s => s.value === null).map(s => `sum of ${s.label}`),
  ]
  if (failedReads.length) return failedMetric(input.basis, `read failed: ${failedReads.join(', ')}`)
  const issues: string[] = []
  const total = input.sums.reduce((t, s) => t + (s.sign ?? 1) * (s.value as number), 0)
  if (typeof input.indexedCount === 'number' && input.indexedCount !== input.count) {
    issues.push(`${(input.count as number) - input.indexedCount} record(s) carry no usable amount — the sum excludes them`)
  }
  if (!Number.isSafeInteger(total)) issues.push('the total is not a whole number of paise')
  return {
    valuePaise: Number.isSafeInteger(total) ? Math.max(0, total) : Math.max(0, Math.round(total)),
    count: input.count, currency: 'INR', state: issues.length ? 'incomplete' : 'exact', calculatedAt: now(), basis: input.basis, issues,
  }
}

/** PURE — a count-only metric (null read = failed). */
export function composeCountMetric(basis: string, count: Read): Metric {
  if (count === null) return { ...failedMetric(basis, 'read failed: count'), unit: 'count' }
  return { unit: 'count', valuePaise: null, count, currency: 'INR', state: 'exact', calculatedAt: now(), basis, issues: [] }
}

/** PURE — the weakest of several states (for a metric built from parts). */
export function weakestState(states: MetricState[]): MetricState {
  const order: MetricState[] = ['failed', 'unavailable', 'incomplete', 'lower_bound', 'exact']
  for (const s of order) if (states.includes(s)) return s
  return 'exact'
}

/** PURE — add two metrics' values (both must be numeric); the state is the weakest. Used only for parts that are
 *  disjoint by construction (e.g. non-dispute-held + dispute-only-held rows). */
export function addMetrics(basis: string, parts: Metric[]): Metric {
  const state = weakestState(parts.map(p => p.state))
  const issues = parts.flatMap(p => p.issues)
  if (state === 'failed' || state === 'unavailable' || parts.some(p => p.valuePaise === null)) {
    return { valuePaise: null, count: null, currency: 'INR', state: state === 'unavailable' ? 'unavailable' : 'failed', calculatedAt: now(), basis, issues }
  }
  const count = parts.every(p => typeof p.count === 'number') ? parts.reduce((t, p) => t + (p.count as number), 0) : null
  return { valuePaise: parts.reduce((t, p) => t + (p.valuePaise as number), 0), count, currency: 'INR', state, calculatedAt: now(), basis, issues }
}
