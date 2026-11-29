// RD-STORAGE-09 · P2.3 WP-8 — bounded retry for TRANSIENT per-event Firestore errors (execution plan §7, §9, §10.1).
//
// Before WP-8, any per-event source failure was recorded as non-resumable and forced a complete re-extraction.
// Now a per-event READ (one event document, one media-settings document, one media-asset page) is re-tried a
// bounded number of times when — and only when — its failure is transient. The rules:
//
//   • BOUNDED: at most `maxAttempts` attempts in total (default 3, hard ceiling 5); exponential backoff
//     baseDelayMs · 2^(n−1), capped at maxDelayMs (ceiling 30 s). No unbounded loop exists.
//   • TRANSIENT ONLY: a timeout, a 429 / 500 / 502 / 503 / 504, or a gRPC-style UNAVAILABLE / DEADLINE_EXCEEDED /
//     RESOURCE_EXHAUSTED / ABORTED / INTERNAL. Anything else — permission denied, not found, an unknown error, and
//     ALWAYS a tripwire — is final at once (a tripwire is re-thrown untouched: it aborts the extraction).
//   • NO DUPLICATE WORK: only the single failed read is repeated (same document / same page cursor). Its result is
//     used only after it succeeds, so a retried page can never add a record twice, and other events are not re-read.
//   • EXHAUSTION keeps the existing behaviour: the caller records the LAST cause and a non-resumable incomplete entry.
//   • Read-only: retrying a read changes nothing in the source. A timed-out attempt is not cancellable (the source
//     API has none), so at most `maxAttempts` reads of one item can overlap — still bounded.
//
// Nothing here touches the dataset schema: retries are an execution detail, not a recorded field.

import { InventoryTripwireError } from '../inventoryGuards'

export interface TransientRetryPolicy {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs:  number
}

export const DEFAULT_TRANSIENT_RETRY: Readonly<TransientRetryPolicy> = Object.freeze({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 4_000 })
export const RETRY_CEILING = Object.freeze({ maxAttempts: 5, maxDelayMs: 30_000 })

const TRANSIENT_HTTP = new Set([429, 500, 502, 503, 504])
const TRANSIENT_CODES = new Set(['TIMEOUT', 'UNAVAILABLE', 'DEADLINE_EXCEEDED', 'RESOURCE_EXHAUSTED', 'ABORTED', 'INTERNAL'])

/** True only for failures a later identical read can reasonably succeed at. A tripwire is never transient. */
export function isTransientSourceError(err: unknown): boolean {
  if (err instanceof InventoryTripwireError) return false
  const code = (err as { code?: unknown } | null)?.code
  if (typeof code === 'number') return TRANSIENT_HTTP.has(code)
  if (typeof code === 'string') return TRANSIENT_CODES.has(code.toUpperCase().replace(/-/g, '_'))
  return false
}

/** Validates a policy (fail closed: a missing, non-integer or out-of-ceiling value is refused, never clamped silently). */
export function resolveRetryPolicy(p?: Partial<TransientRetryPolicy>): TransientRetryPolicy {
  const r = { ...DEFAULT_TRANSIENT_RETRY, ...(p ?? {}) }
  const int = (v: unknown) => typeof v === 'number' && Number.isInteger(v)
  if (!int(r.maxAttempts) || r.maxAttempts < 1 || r.maxAttempts > RETRY_CEILING.maxAttempts) throw new Error(`retry policy refused: maxAttempts must be an integer from 1 to ${RETRY_CEILING.maxAttempts}`)
  if (!int(r.baseDelayMs) || r.baseDelayMs < 0 || r.baseDelayMs > RETRY_CEILING.maxDelayMs) throw new Error('retry policy refused: baseDelayMs out of range')
  if (!int(r.maxDelayMs) || r.maxDelayMs < r.baseDelayMs || r.maxDelayMs > RETRY_CEILING.maxDelayMs) throw new Error('retry policy refused: maxDelayMs out of range')
  return r
}

/** Delay before attempt `n + 1` (n ≥ 1): base · 2^(n−1), capped. */
export function retryDelayMs(policy: TransientRetryPolicy, failedAttempt: number): number {
  return Math.min(policy.baseDelayMs * 2 ** Math.max(0, failedAttempt - 1), policy.maxDelayMs)
}

export type RetryOutcome<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; error: unknown; attempts: number; transient: boolean }

const realSleep = (ms: number) => new Promise<void>(res => setTimeout(res, ms))

/**
 * Runs `read` up to policy.maxAttempts times, re-trying only transient failures. A tripwire is re-thrown at once.
 * Never throws anything else: the final failure is RETURNED (with whether it was transient) for the caller to record.
 */
export async function retryTransientRead<T>(
  read: () => Promise<T>,
  policy: TransientRetryPolicy,
  sleep: (ms: number) => Promise<void> = realSleep,
): Promise<RetryOutcome<T>> {
  let attempts = 0
  for (;;) {
    attempts += 1
    try {
      return { ok: true, value: await read(), attempts }
    } catch (err) {
      if (err instanceof InventoryTripwireError) throw err
      const transient = isTransientSourceError(err)
      if (!transient || attempts >= policy.maxAttempts) return { ok: false, error: err, attempts, transient }
      await sleep(retryDelayMs(policy, attempts))
    }
  }
}
