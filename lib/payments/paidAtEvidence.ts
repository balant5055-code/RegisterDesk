// PAID_AT-1 · WHEN a paid registration's payment was taken — the ONE rule. Pure, server-only.
//
// `paidAt` + `paidAtSource` are written to the registration AND its payment intent, together, only in the settlement
// transaction that creates the registration (lib/payments/settleCapturedRegistration.ts). They are never rewritten:
// a replayed verify / webhook / sweep never reaches that write, and no refund path touches them.
//
// Sources, in order of preference:
//   • 'gateway_capture' — a capture time the PROVIDER DOCUMENTS as such, from a payment the caller has already verified
//     captured on this order (never from a request body, never a browser clock). It must pass the checks below.
//   • 'settlement'      — the trusted server time of the settlement commit (FieldValue.serverTimestamp(), the same
//     clock as registeredAt). Used whenever no documented capture time is available or the evidence is rejected.
//
// Razorpay (checked against its Payment entity reference, 2026-11): the payment entity carries ONE timestamp,
// `created_at` — "Timestamp, in UNIX format, on which the payment was created" — and NO capture timestamp; the webhook
// envelope's `created_at` is undocumented. Neither is a capture time, so NO Razorpay path supplies gateway evidence
// (the adapter's NormalizedPayment.capturedAtMs is that creation time and must never be passed here): every Razorpay
// settlement records 'settlement'. A provider that documents a capture time can pass it as `GatewayCaptureEvidence`.

/** milliseconds a provider clock may run ahead of ours, or a capture may precede the intent's recorded creation */
export const PAID_AT_CLOCK_SKEW_MS = 5 * 60_000
/** older than this is implausible for a capture being settled now (stranded captures are recovered well within it) */
export const PAID_AT_MAX_AGE_MS = 180 * 24 * 3_600_000
/** 2001-09-09 — anything below is a seconds value, a zero or junk, never a millisecond capture time */
const MIN_PLAUSIBLE_MS = 1_000_000_000_000

export type PaidAtSource = 'gateway_capture' | 'settlement'

/** A capture time the provider DOCUMENTS as the capture time, from a payment already verified as captured. */
export interface GatewayCaptureEvidence {
  provider: string
  /** epoch milliseconds, or a Firestore Timestamp-like value with toMillis() */
  capturedAt: unknown
}

export type PaidAtRejection = 'malformed' | 'negative' | 'implausibly_old' | 'before_intent_created' | 'in_future'

export type PaidAtDecision =
  | { source: 'gateway_capture'; atMs: number }
  | { source: 'settlement'; rejected: PaidAtRejection | null }

/** epoch ms from a number or a well-formed Timestamp-like value; NaN for anything else */
function millisOf(v: unknown): number {
  if (typeof v === 'number') return v
  if (v && typeof v === 'object' && typeof (v as { toMillis?: unknown }).toMillis === 'function') {
    try { const ms = (v as { toMillis: () => unknown }).toMillis(); return typeof ms === 'number' ? ms : NaN } catch { return NaN }
  }
  return NaN
}

/**
 * PURE — the payment time to record. Gateway evidence is used only when it is a finite, positive, integer millisecond
 * value, not implausibly old, not before the intent was created (beyond the skew) and not in the future (beyond the
 * skew); anything else falls back to the settlement time, with the reason. `intentCreatedAt` unknown → only the
 * age / future bounds apply.
 */
export function resolvePaidAt(input: { evidence?: GatewayCaptureEvidence | null; intentCreatedAt?: unknown; nowMs: number }): PaidAtDecision {
  if (!input.evidence) return { source: 'settlement', rejected: null }
  const ms = millisOf(input.evidence.capturedAt)
  if (!Number.isFinite(ms) || !Number.isInteger(ms)) return { source: 'settlement', rejected: 'malformed' }
  if (ms < 0) return { source: 'settlement', rejected: 'negative' }
  if (ms < MIN_PLAUSIBLE_MS) return { source: 'settlement', rejected: 'malformed' }
  if (ms < input.nowMs - PAID_AT_MAX_AGE_MS) return { source: 'settlement', rejected: 'implausibly_old' }
  if (ms > input.nowMs + PAID_AT_CLOCK_SKEW_MS) return { source: 'settlement', rejected: 'in_future' }
  const created = millisOf(input.intentCreatedAt)
  if (Number.isFinite(created) && created >= MIN_PLAUSIBLE_MS && ms < created - PAID_AT_CLOCK_SKEW_MS) return { source: 'settlement', rejected: 'before_intent_created' }
  return { source: 'gateway_capture', atMs: ms }
}
