// RD-STORAGE Commit 1 — the PURE provenance and freshness rules (no imports, no I/O), shared by the import marker,
// the scan, the merge and the backfill planner (which must stay free of emulator / storage modules).
// Times are compared as UTC epoch milliseconds from ISO-8601 strings that carry an explicit zone, so the result never
// depends on the machine's time zone.

const DAY_MS = 24 * 60 * 60 * 1000
/** Scans and merges refuse a dataset older than this (the D10 30-day retention). */
export const MAX_DATASET_AGE_FOR_SCAN_MS = 30 * DAY_MS
/** A plan built from a dataset older than this is NOT_READY. */
export const MAX_DATASET_AGE_FOR_PLAN_MS = 7 * DAY_MS
/** Tolerated clock skew for an extraction time that lies in the future. */
export const FUTURE_SKEW_MS = 5 * 60 * 1000

/** What every downstream artefact records about its source dataset. */
export interface DatasetProvenance {
  datasetId:      string
  extractedAt:    string   // ISO-8601 with an explicit zone
  datasetTag:     string   // the dataset's own HMAC integrity tag
  fixtureSha256:  string
}

const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** UTC epoch ms of an ISO-8601 timestamp WITH an explicit zone, or null. */
export function isoToEpochMs(iso: unknown): number | null {
  if (typeof iso !== 'string' || !ISO_WITH_ZONE.test(iso)) return null
  const t = Date.parse(iso)
  return Number.isFinite(t) ? t : null
}

/** Why a dataset extracted at `extractedAt` may not be used at `nowMs` with `maxAgeMs`, or null. */
export function datasetFreshnessError(extractedAt: unknown, nowMs: number, maxAgeMs: number): string | null {
  const t = isoToEpochMs(extractedAt)
  if (t === null) return 'the dataset extraction time is missing or not an ISO-8601 timestamp with a time zone'
  if (t - nowMs > FUTURE_SKEW_MS) return 'the dataset extraction time lies in the future'
  const age = nowMs - t
  if (age > maxAgeMs) return `the dataset is ${Math.floor(age / DAY_MS)} day(s) old (the limit is ${Math.round(maxAgeMs / DAY_MS)} days) — extract a fresh one`
  return null
}

export function isDatasetProvenance(v: unknown): v is DatasetProvenance {
  if (!v || typeof v !== 'object') return false
  const p = v as Record<string, unknown>
  return typeof p.datasetId === 'string' && /^ds_[a-z0-9]{6,14}_[a-f0-9]{8}$/.test(p.datasetId)
    && isoToEpochMs(p.extractedAt) !== null
    && typeof p.datasetTag === 'string' && /^[a-f0-9]{64}$/.test(p.datasetTag)
    && typeof p.fixtureSha256 === 'string' && /^[a-f0-9]{64}$/.test(p.fixtureSha256)
    && Object.keys(p).length === 4
}
