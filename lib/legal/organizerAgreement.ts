// RD-EVENT-COMMERCE-05F — the organizer's PUBLISH AGREEMENT, validated on the server. PURE.
//
// The wizard's final step (License & Services) has always shown this agreement — four explicit
// items, none pre-checked — but the consent never left the browser: the publish route and the
// draft purchase route (which creates the Razorpay order) accepted any request. This module is
// the server half. It adds NO legal wording: the items are the existing wizard statements, and the
// documents are the existing /terms ("Terms of Service") and /privacy ("Privacy Policy") pages.
//
// ═══ RD-B7 Task 9 · VERSIONING AND EVIDENCE ═══════════════════════════════════
// ORGANIZER_AGREEMENT_VERSION identifies the agreement AS SHOWN: the four statements, the linked
// documents and the fee / settlement summary behind the fee-policy item (SETTLEMENT_SUMMARY below).
// Bump it whenever any of those changes materially. Every act that publishes or re-submits an event
// (publish, the draft purchase, resubmit, republish, a donation-campaign publish) must carry the
// CURRENT version with every item ticked — an acceptance of an earlier version is never reused for a
// new act; the organizer is asked again. The record is built ONLY on the server (identity from the
// verified caller, time from the server clock); the browser contributes nothing but the ticks and
// the version it displayed. Admin approval does not re-ask the organizer: it requires that the
// submission it approves carries a recorded acceptance (hasRecordedAcceptance).

/** The existing statements, keyed. `settlementFeePolicy` exists only for a PAID event. */
export const PUBLISH_AGREEMENT_ITEMS = ['accurateInformation', 'settlementFeePolicy', 'termsOfService', 'privacyPolicy'] as const
export type PublishAgreementItem = typeof PUBLISH_AGREEMENT_ITEMS[number]

/**
 * The agreement version currently shown. 2026-10-30: first versioned edition — the settlement summary
 * now states what the platform actually does (see SETTLEMENT_SUMMARY), replacing an unimplemented
 * "review within 24h of event end · funds T+3 business days after event" timeline.
 */
export const ORGANIZER_AGREEMENT_VERSION = '2026-10-30'

/** What the browser sends: one explicit `true` per item the organizer ticked, and the version shown. */
export type PublishAgreementInput = Partial<Record<PublishAgreementItem, boolean>> & { version?: string }

/** The approved documents the agreement links to (existing public pages). */
export const PUBLISH_AGREEMENT_DOCUMENTS = { termsOfService: '/terms', privacyPolicy: '/privacy' } as const

/**
 * RD-B7 Task 9 — the settlement facts behind "settlement timelines and fee policy", as implemented:
 * lib/settlements/releaseFunds.ts (net proceeds become available 48 hours after payment) and the
 * settlement request → Super Admin review → payment to the VERIFIED bank account flow. No payout date
 * is promised because none is implemented. ⚠ Wording pending qualified Indian legal review.
 */
export const SETTLEMENT_SUMMARY = [
  { label: 'Payment received',   sub: 'An attendee pays through the payment gateway' },
  { label: 'Funds available',    sub: 'Net proceeds become available for settlement 48 hours after each payment' },
  { label: 'Settlement request', sub: 'You request a settlement from your Wallet' },
  { label: 'Bank transfer',      sub: 'RegisterDesk reviews the request and pays it to your verified bank account — no fixed payout date is guaranteed' },
] as const

export const AGREEMENT_REQUIRED_MESSAGE =
  'Please accept the Publish Agreement on License & Services before publishing. Nothing was charged or published.'
export const AGREEMENT_STALE_MESSAGE =
  'The Publish Agreement has been updated. Please reload the page, review it and accept it again. Nothing was charged or published.'

/** Paid ⇔ not explicitly free — the SAME rule the wizard uses (`pricing.eventType === 'free'`). */
export function isPaidEventPricing(pricing: unknown): boolean {
  return !(pricing && typeof pricing === 'object' && (pricing as Record<string, unknown>).eventType === 'free')
}

/**
 * RD-B11 D3 — THE rule for whether the settlement & fee-policy item applies, shared by every
 * publishing act (publish, draft purchase, resubmit, republish), admin approval and the dialogs:
 * the event takes PAID registrations, or it collects DONATIONS through a linked campaign (donations
 * go through settlement too — the rule campaigns/publish already applies to a standalone campaign).
 * Accepts a draft (`campaignType` + `linkedCampaign.enabled`) or a live event (`linkedCampaignSlug`).
 */
export function feePolicyApplies(src: unknown): boolean {
  const s = src && typeof src === 'object' ? src as Record<string, unknown> : {}
  if (isPaidEventPricing(s.pricing)) return true
  if (typeof s.linkedCampaignSlug === 'string' && s.linkedCampaignSlug !== '') return true
  const linked = s.linkedCampaign && typeof s.linkedCampaign === 'object' ? s.linkedCampaign as { enabled?: unknown } : null
  return s.campaignType === 'event_plus_donation' && linked?.enabled === true
}

export type PublishAgreementCheck =
  | { ok: true;  items: Partial<Record<PublishAgreementItem, true>>; version: string }
  | { ok: false; missing: PublishAgreementItem[]; stale: boolean }

/**
 * Every item required for this event must be the literal boolean `true`, and the agreement must be
 * the CURRENT version. A missing agreement, a missing item, `"true"`, `1` or any other value is
 * refused — consent is never inferred; a missing or earlier version is refused as stale. Items that
 * do not apply (the fee policy on a free event) are ignored, not recorded.
 */
export function checkPublishAgreement(raw: unknown, opts: { paidEvent: boolean }): PublishAgreementCheck {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
  const required = PUBLISH_AGREEMENT_ITEMS.filter(k => k !== 'settlementFeePolicy' || opts.paidEvent)
  const missing = required.filter(k => a[k] !== true)
  const stale = a.version !== ORGANIZER_AGREEMENT_VERSION
  if (missing.length > 0 || stale) return { ok: false, missing, stale }
  return { ok: true, items: Object.fromEntries(required.map(k => [k, true])) as Partial<Record<PublishAgreementItem, true>>, version: ORGANIZER_AGREEMENT_VERSION }
}

/** The refusal for a failed check: stale ⇒ 409 (reload and re-accept); otherwise 422. */
export function agreementRefusal(check: Extract<PublishAgreementCheck, { ok: false }>): { reason: 'AGREEMENT_REQUIRED' | 'AGREEMENT_VERSION_STALE'; error: string; status: 409 | 422 } {
  return check.missing.length === 0 && check.stale
    ? { reason: 'AGREEMENT_VERSION_STALE', error: AGREEMENT_STALE_MESSAGE, status: 409 }
    : { reason: 'AGREEMENT_REQUIRED', error: AGREEMENT_REQUIRED_MESSAGE, status: 422 }
}

export type AgreementAction = 'publish' | 'resubmit' | 'republish' | 'campaign_publish'

/**
 * The acceptance evidence, WITHOUT its timestamp: the caller adds `acceptedAt:
 * FieldValue.serverTimestamp()` in the write itself (this module is pure). Every identity here comes
 * from the server's verified caller and the server-loaded draft — never from the request body.
 */
export function buildAgreementRecord(p: {
  check: Extract<PublishAgreementCheck, { ok: true }>
  organizerUid: string   // the workspace that owns the event
  acceptedBy:   string   // the authenticated person who ticked the boxes
  eventId:      string   // the draft id (the event's stable id)
  action:       AgreementAction
}) {
  return {
    version:      p.check.version,
    items:        p.check.items,
    documents:    PUBLISH_AGREEMENT_DOCUMENTS,
    organizerUid: p.organizerUid,
    acceptedBy:   p.acceptedBy,
    eventId:      p.eventId,
    action:       p.action,
  }
}

/** Server-only, append-only log of every acceptance (one row per act; never updated). */
export const AGREEMENT_ACCEPTANCES_COLLECTION = 'organizerAgreementAcceptances'

/**
 * Admin approval approves a SUBMISSION, so it requires that the submission carries a recorded
 * acceptance with the statements that applied (any version: the organizer accepted the edition in
 * force when they submitted). An event with no acceptance on record is refused — request changes, and
 * the organizer's resubmission records one.
 */
export function hasRecordedAcceptance(record: unknown, opts: { paidEvent: boolean }): boolean {
  const r = record && typeof record === 'object' ? record as { items?: Record<string, unknown> } : null
  if (!r?.items || typeof r.items !== 'object') return false
  return PUBLISH_AGREEMENT_ITEMS
    .filter(k => k !== 'settlementFeePolicy' || opts.paidEvent)
    .every(k => r.items![k] === true)
}
