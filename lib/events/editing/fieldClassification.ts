// RD-PRODUCT-01F — Post-publish edit field classification. PURE, single source of truth.
//
// Classifies every field an organizer might submit when editing a LIVE event into:
//   • safe       — freely editable post-publish (content: banner, description, speakers…)
//   • restricted — identity/commercial fields frozen after publish (eventType, currency,
//                  pricing model, license, slug…). Changing these would break historical
//                  integrity, so they are rejected on the edit path.
//   • locked     — never touched by ANY edit; belong to immutable financial / attendee
//                  records that live in SEPARATE collections (orders, snapshots, payments,
//                  registrations, ticket/QR IDs, coupons, certificates, wallet, finance).
//
// The edit route already restricts by OMISSION; this module adds explicit, enforceable
// classification (defense-in-depth) and drives the "notify registered attendees" gate.
// It is pure so it can be unit-tested and imported anywhere (client or server).

export type EditClassification = 'safe' | 'restricted' | 'locked' | 'unknown'

// ─── SAFE — the editable content set (mirrors EventEditPayload) ─────────────────────

export const SAFE_EDIT_KEYS: readonly string[] = [
  'name', 'tagline', 'shortDesc', 'fullDesc', 'bannerUrl', 'logoUrl',
  'startDate', 'startTime', 'endDate', 'endTime', 'timezone',
  'venueType', 'venueName', 'venueCity', 'venueAddress', 'venueState',
  'venueCountry', 'venuePincode', 'venueMapsLink', 'onlinePlatform', 'onlineMeetingUrl',
  'organizerName', 'organizerEmail', 'organizerPhone', 'organizerWebsite',
  'speakers', 'sponsors', 'galleryImages',
  'metaTitle', 'metaDescription', 'keywords',
  'passCapacityUpdates',
  // RD-FEE-RESTORE-01 — `feeModel` is editable again (it was, under RD-EVENT-COMMERCE-05E, until
  // RD-PHASE4-S3 · Q1 removed it). Classifying it 'safe' only means the key is not rejected as
  // unknown; whether it may actually be WRITTEN is decided twice downstream — the edit route
  // returns 403 PRICING_NOT_ORGANIZER_EDITABLE while the pricing engine is off, and the pure
  // mapper throws for the same reason. Nothing here grants permission.
  'feeModel',
  // RD-LICENSE-LOCK-02 — the prepaid service flags of a submitted event. 'safe' means only that
  // the key is not rejected as unknown; the route decides who may send it and the mapper writes
  // flags only. Quantities are deliberately absent — those are priced through the licensing
  // quote and paid for, never changed by a content edit.
  'whatsappEnabled', 'certEnabled', 'smsEnabled',
  // Phase 5F.2 — the event-cancellation WhatsApp switch: a flag like the three above (organizer, own event, via PATCH /edit).
  'whatsappCancellationEnabled',
  // Team Registration 2.0 · Phase 9 — the capacity counting method. 'safe' only means the key is not rejected as
  // unknown: the route refuses it while teamMembersV2 is off, and the mapper throws unless the route allowed it.
  'capacityUnit',
] as const

/**
 * ATTENDEE-IMPACTFUL safe fields — editable, but a change materially affects people who
 * already registered (where/when the event happens). Editing any of these REQUIRES the
 * organizer to be offered "Notify Registered Attendees" (Phase 3). Matches the impactful
 * set the edit route already detects.
 */
export const IMPACTFUL_EDIT_KEYS: readonly string[] = [
  'startDate', 'startTime', 'endDate', 'endTime',
  'venueType', 'venueName', 'venueCity', 'venueAddress',
  'onlinePlatform', 'onlineMeetingUrl',
] as const

// ─── RESTRICTED — identity/commercial fields frozen after publish ──────────────────

export const RESTRICTED_EDIT_KEYS: readonly string[] = [
  'eventType', 'eventSubtype', 'campaignType', 'visibility', 'currency',
  'organizer', 'organizerUid', 'uid', 'registrationMode', 'pricingModel',
  'license', 'licenseTier', 'tier', 'planType', 'passPrice', 'passPrices',
  'price', 'prices', 'urlSlug', 'slug',
] as const

// ─── LOCKED — immutable records, never mutated by an edit ───────────────────────────
// These name the financial/attendee domains that live in separate collections. Any key
// containing one of these tokens is rejected outright.

export const LOCKED_DOMAINS: readonly string[] = [
  'order', 'orders', 'orderSnapshot', 'pricingSnapshot', 'snapshot', 'transaction',
  'transactions', 'payment', 'payments', 'registration', 'registrations', 'ticketId',
  'ticketIds', 'qr', 'qrId', 'qrIds', 'coupon', 'coupons', 'redemption', 'redemptions',
  'certificate', 'certificates', 'wallet', 'finance', 'financial', 'settlement', 'ledger',
] as const

const SAFE_SET       = new Set(SAFE_EDIT_KEYS)
const IMPACTFUL_SET  = new Set(IMPACTFUL_EDIT_KEYS)
const RESTRICTED_SET = new Set(RESTRICTED_EDIT_KEYS)
const LOCKED_SET     = new Set(LOCKED_DOMAINS.map(t => t.toLowerCase()))

// ─── Classification ─────────────────────────────────────────────────────────────────

/** Classify a single submitted key. Unknown keys are treated conservatively (rejected). */
export function classifyEditKey(key: string): EditClassification {
  if (SAFE_SET.has(key)) return 'safe'
  const lower = key.toLowerCase()
  // Locked wins over restricted (a "couponPrice" is locked, not merely restricted).
  for (const token of LOCKED_SET) { if (lower.includes(token)) return 'locked' }
  if (RESTRICTED_SET.has(key)) return 'restricted'
  return 'unknown'
}

export interface EditKeyPartition {
  safe:       string[]
  restricted: string[]
  locked:     string[]
  unknown:    string[]
}

/** Partition submitted keys by classification (drops the reserved metadata key `reason`). */
export function partitionEditKeys(keys: string[]): EditKeyPartition {
  const out: EditKeyPartition = { safe: [], restricted: [], locked: [], unknown: [] }
  for (const key of keys) {
    if (key === 'reason') continue   // metadata, not a field edit
    out[classifyEditKey(key)].push(key)
  }
  return out
}

/**
 * Enforce the classification on a raw edit body. Returns the keys that must be rejected
 * (locked + restricted + unknown). An empty array means every submitted key is safe.
 */
export function findForbiddenEditKeys(keys: string[]): string[] {
  const p = partitionEditKeys(keys)
  return [...p.locked, ...p.restricted, ...p.unknown]
}

/** True when any changed field is attendee-impactful → attendee notification is required. */
export function requiresAttendeeNotification(changedKeys: string[]): boolean {
  return changedKeys.some(k => IMPACTFUL_SET.has(k))
}

/** The subset of changed keys that are attendee-impactful. */
export function impactfulSubset(changedKeys: string[]): string[] {
  return changedKeys.filter(k => IMPACTFUL_SET.has(k))
}

// ─── RD-SETTINGS-06 · venue-type relevance ──────────────────────────────────────────
//
// The event editor's blank venue carries `online.platform: 'zoom'` even for an in-person event, so
// the first Save Changes of an event created elsewhere reported "online platform changed" — an
// attendee notification for a field attendees of a physical event never see. A venue field is
// attendee-impactful only when the venue (before or after the change) is of a kind that uses it.

const ONLINE_VENUE_KEYS   = new Set(['onlinePlatform', 'onlineMeetingUrl'])
const PHYSICAL_VENUE_KEYS = new Set(['venueName', 'venueCity', 'venueAddress'])

/** Drop venue fields that do not apply to the venue type(s) the event had before/after the change. */
export function relevantImpactfulFields(fields: string[], venueTypes: (string | null | undefined)[]): string[] {
  const types = venueTypes.map(t => (typeof t === 'string' && t ? t : 'physical'))
  const usesOnline   = types.some(t => t === 'online' || t === 'hybrid')
  const usesPhysical = types.some(t => t === 'physical' || t === 'hybrid')
  return fields.filter(f => (!ONLINE_VENUE_KEYS.has(f) || usesOnline) && (!PHYSICAL_VENUE_KEYS.has(f) || usesPhysical))
}
