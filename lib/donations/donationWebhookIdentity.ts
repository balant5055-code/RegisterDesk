// PL-A4 · P1-04 — the IDENTITY of a delivery to the donation webhook (app/api/razorpay/webhook). PURE (node:crypto only).
//
// Razorpay's webhook event body has NO top-level `id`: the event id travels in the `x-razorpay-event-id` header,
// documented as unique per event and as the way to identify duplicate deliveries. The route used to require `body.id`
// and answered 400 to every genuine delivery. The identity is now, in order:
//
//   1. the provider event id from the header — validated with the SAME rules the dispute webhook uses (trimmed,
//      1–128 printable ASCII, no whitespace) and never used raw as a document path: the key is
//      SHA-256("razorpay_event_id:" + id), the dispute path's namespace;
//   2. FALLBACK (no usable header): the SHA-256 of the EXACT raw request bytes the signature was verified on.
//      Deterministic, and only reachable after the signature passed — it is never invented and never taken from an
//      unsigned body field. Safe for this route because duplicate protection does NOT rest on this key alone: every
//      money transition is decided inside the donation's own transaction (completion / failure / refund), so the worst
//      a mismatched key could cause is a second, harmless no-op run of an idempotent handler.
//
// `body.id`, if a sender includes one, is deliberately ignored as an identity source.

import { createHash } from 'node:crypto'
import { parseProviderEventId, providerEventKey, PROVIDER_EVENT_ID_HEADER } from '@/lib/disputes/disputeDelivery'

export { PROVIDER_EVENT_ID_HEADER }

export interface DonationEventIdentity {
  /** the paymentEvents document id (64 hex characters) */
  key: string
  source: 'provider_event_id' | 'body_sha256'
  /** the validated provider event id, when the header was usable */
  providerEventId: string | null
  /** SHA-256 of the exact raw body — always computed (evidence for duplicate / conflict detection) */
  bodySha256: string
}

/** PURE — the delivery identity from the raw signed bytes and the `x-razorpay-event-id` header value. */
export function donationEventIdentity(rawBody: Buffer, providerEventIdHeader: unknown): DonationEventIdentity {
  const bodySha256 = createHash('sha256').update(rawBody).digest('hex')
  const id = parseProviderEventId(providerEventIdHeader)
  return id
    ? { key: providerEventKey(id), source: 'provider_event_id', providerEventId: id, bodySha256 }
    : { key: bodySha256, source: 'body_sha256', providerEventId: null, bodySha256 }
}

/**
 * PURE — a delivery that reuses an already-recorded provider event id with DIFFERENT bytes. Razorpay redelivers the
 * same event with the same payload, so this is never a legitimate retry: it is recorded for review and NOT processed.
 * Records without a stored body hash (none exist for real deliveries — the old route rejected them all) never conflict.
 */
export function isIdentityConflict(stored: { bodySha256?: unknown } | undefined, incoming: DonationEventIdentity): boolean {
  return typeof stored?.bodySha256 === 'string' && stored.bodySha256 !== incoming.bodySha256
}
