// P2.3 · WS4-D2 — dispute webhook DELIVERY evidence: the PURE rules (no Admin SDK; node:crypto only).
//
// Delivery key (P2.3 · WS4-D2.1). PRIMARY: Razorpay's `x-razorpay-event-id` header — documented as "unique per event"
// and the way to "identify the duplicate webhooks" (razorpay.com/docs/webhooks/validate-test). Its format is not
// documented, so it is validated generically (trimmed, 1–128 printable ASCII characters, no whitespace) and NEVER used as a
// document path: the key is SHA-256("razorpay_event_id:" + id) — a namespace no body hash can collide with.
// FALLBACK (no usable header): the SHA-256 of the EXACT raw request body — the bytes the signature was verified against,
// never a re-serialised object. The body hash is kept on every record as supporting evidence, and is ALSO the key of every
// record written before D2.1 (and of every header-less delivery), which is why a provider-keyed delivery checks it too.
//
// Timestamps (the webhook's top-level `created_at`, Unix seconds) are EVIDENCE ONLY: stored as received, normalised when
// valid, flagged when not — never used to order, prefer, reverse, release or apply anything.

import { createHash } from 'node:crypto'

export type DeliveryKeySource = 'provider_event_id' | 'body_sha256'
export interface DeliveryKey {
  /** the canonical record key (64 hex characters) */
  key: string
  source: DeliveryKeySource
  /** SHA-256 of the exact raw body — always computed (evidence; the legacy / fallback key) */
  bodySha256: string
  /** the validated provider event id (only when source is provider_event_id) */
  providerEventId: string | null
}
export const PROVIDER_EVENT_ID_HEADER = 'x-razorpay-event-id'
export const PROVIDER_EVENT_ID_MAX = 128
const PROVIDER_EVENT_ID_RE = /^[\x21-\x7E]+$/                                  // printable ASCII, no whitespace / control
export const DELIVERY_KEY_RE = /^[a-f0-9]{64}$/

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/** PURE — a usable provider event id (trimmed), or null when absent / empty / malformed / oversized. */
export function parseProviderEventId(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim()
  return t.length >= 1 && t.length <= PROVIDER_EVENT_ID_MAX && PROVIDER_EVENT_ID_RE.test(t) ? t : null
}

/** PURE — the Firestore-safe key of a provider event id (never the raw header value). */
export const providerEventKey = (eventId: string) => sha256(`razorpay_event_id:${eventId}`)

/**
 * PURE — the delivery key: the provider event id's key when the header is usable, else the exact-body SHA-256.
 * `providerEventIdHeader` is the header value as received (Headers.get is case-insensitive on the name).
 */
export function deliveryKeyFor(rawBody: string, providerEventIdHeader: unknown): DeliveryKey {
  const bodySha256 = sha256(rawBody)
  const id = parseProviderEventId(providerEventIdHeader)
  return id ? { key: providerEventKey(id), source: 'provider_event_id', bodySha256, providerEventId: id } : { key: bodySha256, source: 'body_sha256', bodySha256, providerEventId: null }
}

/** The pre-D2.1 / header-less key: the exact-body SHA-256 only. */
export function deliveryKeyFromRawBody(rawBody: string): DeliveryKey {
  return deliveryKeyFor(rawBody, null)
}

/**
 * PURE — every record key that proves this delivery was already processed: its own key and, for a provider-keyed
 * delivery, the legacy body-hash key (a record written before D2.1, or by a header-less delivery of the same bytes).
 */
export function replayLookupKeys(k: DeliveryKey): string[] {
  return k.source === 'provider_event_id' && k.bodySha256 !== k.key ? [k.key, k.bodySha256] : [k.key]
}

/** 2015-01-01T00:00:00Z — older is not a plausible Razorpay event time. */
const MIN_PROVIDER_SEC = 1_420_070_400
/** A provider time more than this far in the future (clock skew allowance) is invalid evidence. */
const MAX_FUTURE_SKEW_SEC = 24 * 3600

export interface ProviderTimestamp {
  /** exactly what was received (a number, or a string capped at 40 characters), or null when absent */
  raw: number | string | null
  valid: boolean
  /** ISO time when valid */
  iso: string | null
  /** why it is invalid (absent / not_integer_seconds / out_of_range) */
  invalidReason: string | null
}

/** PURE — validate a provider `created_at` (Unix SECONDS, integer). Never invents a value. */
export function parseProviderTimestamp(v: unknown, nowMs: number): ProviderTimestamp {
  if (v === undefined || v === null) return { raw: null, valid: false, iso: null, invalidReason: 'absent' }
  const raw = typeof v === 'number' ? v : typeof v === 'string' ? v.slice(0, 40) : String(typeof v).slice(0, 40)
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return { raw, valid: false, iso: null, invalidReason: 'not_integer_seconds' }
  if (v < MIN_PROVIDER_SEC || v > Math.floor(nowMs / 1000) + MAX_FUTURE_SKEW_SEC) return { raw, valid: false, iso: null, invalidReason: 'out_of_range' }
  return { raw, valid: true, iso: new Date(v * 1000).toISOString(), invalidReason: null }
}

/** PURE — a gateway amount as validated integer paise (≥ 0), else null. A missing / invalid amount is NEVER zero. */
export function gatewayPaise(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null
}

export type LostAmountComparison = 'same' | 'changed' | 'ambiguous'

/**
 * PURE — does a LOST delivery state different amounts from the LOST already recorded?
 * Comparable fields: the dispute entity's `amount` (disputed amount) and `amount_deducted`, both integer paise.
 *   both values valid and different            → changed
 *   one valid, the other missing / invalid      → ambiguous (never assumed to be 0)
 *   both missing / invalid, or both equal       → same (for that field)
 * Any field changed → 'changed'; otherwise any field ambiguous → 'ambiguous'; otherwise 'same'.
 */
export function compareLostAmounts(recorded: { amountPaise: unknown; amountDeductedPaise: unknown }, next: { amountPaise: unknown; amountDeductedPaise: unknown }): LostAmountComparison {
  const field = (a: number | null, b: number | null): LostAmountComparison => (a === null && b === null ? 'same' : a === null || b === null ? 'ambiguous' : a === b ? 'same' : 'changed')
  // a recorded disputed amount of 0 was an invalid payload (the parser records 0 for a missing amount): not comparable
  const amt = (v: unknown) => { const p = gatewayPaise(v); return p === 0 ? null : p }
  const r = [field(amt(recorded.amountPaise), amt(next.amountPaise)), field(gatewayPaise(recorded.amountDeductedPaise), gatewayPaise(next.amountDeductedPaise))]
  return r.includes('changed') ? 'changed' : r.includes('ambiguous') ? 'ambiguous' : 'same'
}
export const LOST_AMOUNT_REASON: Record<Exclude<LostAmountComparison, 'same'>, string> = { changed: 'lost_amount_changed', ambiguous: 'lost_amount_ambiguous' }

/** The processing effect recorded on a delivery — only what the committed transaction actually did. */
export const DELIVERY_EFFECTS = ['protected', 're_protected', 'released', 'loss_pending', 'review', 'duplicate', 'evidence_only', 'not_applicable'] as const
export type DeliveryEffect = (typeof DELIVERY_EFFECTS)[number]

/**
 * PURE — the effect of one (non-replayed) delivery from its transaction's outcome. `loss_pending`: the dispute was marked
 * lost and its reversal is the NEXT, separate step (the reversal's own result is recorded on the dispute's `loss`, never
 * claimed here before it commits).
 */
export function deliveryEffect(change: string, statusAfter: string, restoredAfterWon: boolean): DeliveryEffect {
  switch (change) {
    case 'protected': return restoredAfterWon ? 're_protected' : 'protected'
    case 'released': return 'released'
    case 'loss_applied': return 'loss_pending'
    case 'review': return 'review'
    case 'duplicate': return 'duplicate'
    case 'updated': return 'evidence_only'
    case 'created': return 'not_applicable'
    default: return statusAfter === 'review' ? 'review' : 'evidence_only'
  }
}

/** The compact event reference kept on the dispute (lastOutcomeEvent / lastDeliveredEvent). */
export interface EventRef { deliveryKey: string | null; eventType: string; entityStatus: string | null; providerCreatedAt: string | null }

// ─── P2.3 · WS4-D2.3 — the BODY FINGERPRINT: an identity independent of the delivery key ────────────────────────────
//
// The Razorpay signature authenticates the BODY only (an HMAC of the raw body; the x-razorpay-event-id header is not
// covered), so a captured body + signature can be re-sent with a changed or removed header (WS4-D2.2). The fingerprint —
// SHA-256 of the exact raw body (= DeliveryKey.bodySha256) — is therefore recorded per dispute
// (paymentDisputes/{id}/bodyFingerprints/{bodySha256}, write-once) and checked by EVERY delivery: a body is applied to the
// dispute lifecycle at most once, whatever its header says. A provider event id already recorded with a DIFFERENT body
// is an identity CONFLICT: never processed, recorded once as evidence (deliveryConflicts/{conflictKey}), sent to review.

export const BODY_FINGERPRINTS = 'bodyFingerprints'
export const DELIVERY_CONFLICTS = 'deliveryConflicts'
export const DELIVERY_IDENTITY_CONFLICT_REASON = 'delivery_identity_conflict'

/** PURE — the deterministic, Firestore-safe key of one (provider event id, incoming body) conflict. */
export const conflictKeyFor = (providerEventId: string, bodySha256: string) => sha256(`razorpay_event_conflict:${providerEventId}:${bodySha256}`)

/** What a transaction read about an existing delivery record (only the fields the decision needs). */
export interface DeliveryRecordView { id: string; deliveryKey?: unknown; keySource?: unknown; providerEventId?: unknown; bodySha256?: unknown }

export interface FingerprintBackfill { firstDeliveryKey: string; firstDeliveryKeySource: string; firstProviderEventId: string | null }

export type IdentityDecision =
  /** a new body (no record by key, fingerprint, body-hash key or legacy bodySha256 match): process it */
  | { kind: 'new' }
  /** already processed: nothing is re-applied; `backfill` = the missing fingerprint to create write-once from the record found */
  | { kind: 'replay'; via: 'delivery_key' | 'fingerprint' | 'body_hash_record' | 'legacy_body_sha256'; backfill: FingerprintBackfill | null }
  /** the provider event id is recorded with ANOTHER body: never processed; recorded once */
  | { kind: 'conflict'; existingDeliveryKey: string; existingBodySha256: string }
  /** the same conflict seen before: nothing written */
  | { kind: 'conflict_repeat' }

const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
const backfillFrom = (r: DeliveryRecordView): FingerprintBackfill => ({
  firstDeliveryKey: s(r.deliveryKey) ?? r.id,
  firstDeliveryKeySource: s(r.keySource) ?? 'body_sha256',
  firstProviderEventId: s(r.providerEventId),
})

/**
 * PURE — the replay / conflict decision, made from transaction reads BEFORE any lifecycle logic. Priority:
 *   1. a record at the delivery key: provider-keyed with a DIFFERENT recorded bodySha256 → conflict (or its repeat);
 *      otherwise → replay (Case A / a header-less replay)
 *   2. the body fingerprint exists → replay (Case B / F: another or no provider id)
 *   3. a legacy record at the body-hash key (written before D2.1 or by a header-less delivery) → replay (Case C)
 *   4. a historical (D2.1) delivery record carrying the same bodySha256 (bounded lookup) → replay
 *   5. otherwise → new (Case E / F)
 * A replay found through a record whose fingerprint is absent backfills it (write-once) from that record.
 */
export function decideDeliveryIdentity(input: {
  key: DeliveryKey
  deliveryRecord: DeliveryRecordView | null
  bodyHashRecord: DeliveryRecordView | null
  fingerprintExists: boolean
  legacyMatch: DeliveryRecordView | null
  conflictExists: boolean
}): IdentityDecision {
  const { key, deliveryRecord: d, fingerprintExists: fp } = input
  const replay = (via: Extract<IdentityDecision, { kind: 'replay' }>['via'], r: DeliveryRecordView | null): IdentityDecision =>
    ({ kind: 'replay', via, backfill: fp || !r ? null : backfillFrom(r) })
  if (d) {
    const recorded = s(d.bodySha256)
    if (key.source === 'provider_event_id' && recorded && recorded !== key.bodySha256) {
      return input.conflictExists ? { kind: 'conflict_repeat' } : { kind: 'conflict', existingDeliveryKey: s(d.deliveryKey) ?? d.id, existingBodySha256: recorded }
    }
    return replay('delivery_key', d)
  }
  if (fp) return replay('fingerprint', null)
  if (input.bodyHashRecord) return replay('body_hash_record', input.bodyHashRecord)
  if (input.legacyMatch) return replay('legacy_body_sha256', input.legacyMatch)
  return { kind: 'new' }
}
