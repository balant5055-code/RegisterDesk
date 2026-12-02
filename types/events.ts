// Shared event types used across client, server, and API routes.

// ─── Event Lifecycle ──────────────────────────────────────────────────────────

export type EventLifecycleStatus =
  | 'draft'
  | 'pending_review'          // submitted, awaiting admin approval (manual-approval mode)
  | 'changes_requested'       // admin asked for changes; organizer edits and resubmits
  | 'published'
  | 'registration_closed'
  | 'completed'
  | 'cancelled'
  | 'archived'
  | 'unpublished'             // RECOGNITION ONLY (Phase L2): a previously-published event
                              // taken offline. Recognized across the type system + UI so a
                              // future phase can emit it safely — nothing writes it yet, and
                              // it participates in NO lifecycle transition.

export type LifecycleAction =
  | 'close_registrations'
  | 'reopen_registrations'
  | 'complete'
  | 'cancel'
  | 'archive'
  | 'unpublish'
  | 'approve'                 // admin: pending_review → published
  | 'reject'                  // admin: pending_review → draft (with reason)
  | 'request_changes'         // admin: pending_review → changes_requested (with comment)
  | 'resubmit'                // organizer: changes_requested / rejected-draft → pending_review
  | 'republish'               // organizer: unpublished → pending_review (reuses the existing paid license; no payment)
  | 'restore'                 // organizer: archived → unpublished (stays private; reuses license; re-launch via republish)
  | 'close_review'            // organizer (owner): changes_requested → cancelled, recorded as a review closure
  | 'expire_review'           // system: changes_requested (Action Required) → cancelled once the second deadline passed

// RD-REVIEW-02 — the two 24-hour windows after a change request. Action Required is a PHASE of
// 'changes_requested', never a lifecycle status of its own: the registration gate and the broadcast
// guard deny by listing the not-live statuses, so any new status would read as live.
export type ReviewDeadlinePhase = 'changes_requested' | 'action_required'

// RD-REVIEW-02 — who ended a review by closing the event (stored on `reviewClosure.source`).
export type ReviewClosureSource = 'organizer' | 'deadline_expired'

// Outcome of the last admin review, surfaced to the organizer.
export type EventReviewStatus = 'rejected' | 'changes_requested'

export interface EventReviewMeta {
  rejectionReason?:   string
  rejectionCategory?: string
  rejectionNotes?:    string
  changesComment?:    string
}

export interface StatusChangeResponse {
  success:          boolean
  lifecycleStatus?: EventLifecycleStatus
  error?:           string
}

export interface DuplicateEventResponse {
  success:  boolean
  draftId?: string
  error?:   string
}

export interface EventEditPayload {
  // RD-EMAIL-PROVIDER — emailProvider is deliberately ABSENT from this payload. The
  // transport is an ADMIN-ONLY, per-event setting written solely by
  // PATCH /api/admin/events/[slug]/email-provider. Adding it back here would re-open an
  // organizer write path to it; the edit route rejects the key outright.
  // Basic info
  name?:      string
  tagline?:   string
  shortDesc?: string
  fullDesc?:  string
  bannerUrl?: string
  logoUrl?:   string
  // Schedule — impactful: triggers change record
  startDate?: string
  startTime?: string
  endDate?:   string
  endTime?:   string
  timezone?:  string
  // Venue — impactful: triggers change record
  venueType?:        string
  venueName?:        string
  venueCity?:        string
  venueAddress?:     string
  venueState?:       string
  venueCountry?:     string
  venuePincode?:     string
  venueMapsLink?:    string
  onlinePlatform?:   string
  onlineMeetingUrl?: string
  // Organizer contact
  organizerName?:    string
  organizerEmail?:   string
  organizerPhone?:   string
  organizerWebsite?: string
  // Content arrays (full replacement)
  speakers?: Array<{
    id: string; name: string; title: string; company: string
    bio: string; photoUrl: string; order: number
  }>
  sponsors?: Array<{
    id: string; name: string; logoUrl: string
    website: string; tier: string; order: number
  }>
  galleryImages?: string[]
  // SEO — slug excluded (locked)
  metaTitle?:       string
  metaDescription?: string
  keywords?:        string[]
  // Pass capacity updates
  passCapacityUpdates?: Array<{ passId: string; newCapacity: number | null }>
  // RD-EVENT-COMMERCE-05E — Fee Collection Method (pricing.feeModel); future checkouts only.
  feeModel?: 'attendee_pays' | 'organizer_absorbs'
  /**
   * RD-LICENSE-LOCK-02 — the prepaid SERVICE FLAGS of a submitted event.
   *
   * These gate whether anything is sent at all (`pricing.whatsappEnabled` is read by every
   * WhatsApp sender), and until now the wizard wrote them straight to the draft with the client
   * SDK — so the only server check was firestore.rules, and the live event they actually govern
   * was updated by a separate Save Changes the organizer might never press.
   *
   * Routing them here puts them behind the same gate as every other post-publish edit:
   * authenticated caller, verified draft AND live ownership of the SAME event, one batch across
   * both documents, one edit-history row. They are flags only — no quantity, order, allowance or
   * billing record is reachable from this payload.
   *
   * `smsEnabled` is accepted for shape fidelity with the wizard's flag set and is inert: SMS has
   * no transport, so the value is stored and nothing sends either way.
   */
  whatsappEnabled?: boolean
  certEnabled?:     boolean
  smsEnabled?:      boolean
  /** Phase 5F.2 — the event-cancellation WhatsApp switch (one gate of several; never enables anything alone). */
  whatsappCancellationEnabled?: boolean
  /**
   * Team Registration 2.0 · Phase 9 — how the event's capacity is counted: 'person' (each participant is one
   * unit; a team of five uses five) or 'registration' (each booking is one unit, whatever its size). Accepted
   * only while teamMembersV2 is on; a switch to 'person' first counts the event's earlier team bookings in.
   */
  capacityUnit?:    'person' | 'registration'
  // RD-PRODUCT-01F — optional edit reason, recorded in version history (not a field edit).
  reason?: string
}

export interface EventEditResponse {
  success: boolean
  error?:  string
  /** RD-PHASE4-S3 — a stable machine code for a refusal (e.g. PRICING_NOT_ORGANIZER_EDITABLE). */
  code?:   string
  // RD-PRODUCT-01F — post-publish edit metadata.
  changedFields?:        string[]
  impactfulFields?:      string[]
  /** True when an attendee-impactful field (schedule/venue) changed → offer "Notify Attendees". */
  notificationRequired?: boolean
}

// Written to events/{slug}/changeLog when impactful fields (schedule/venue) change
export interface EventChangeRecord {
  changedFields: string[]
  changedAt:     unknown   // Firestore Timestamp
  changedBy:     string    // organizer UID
}



export interface EventCommunication {
  emailEnabled:        boolean
  whatsappEnabled:     boolean
  smsEnabled:          boolean
  certificatesEnabled: boolean
}

export interface CommunicationBilling {
  required:    boolean
  amount:      number        // in paise (₹1 = 100 paise)
  status:      CommunicationBillingStatus
  paymentId:   string | null
  purchasedAt: unknown       // Firestore Timestamp (server) | null (client)
}

export type CommunicationBillingStatus = 'not_required' | 'pending' | 'paid'

export interface CommunicationCostResult {
  estimatedMessages: number
  whatsappCost:      number   // in rupees
  smsCost:           number   // in rupees
  totalCost:         number   // in rupees
  totalPaise:        number   // for Razorpay (minimum currency unit)
}

// Structured, renderable publish blocker (Phase 5). Mirrors PublishBlocker in
// lib/events/publishRequirements (kept local to avoid a lib→types import cycle).
export interface PublishBlockerInfo {
  id:          string
  title:       string
  description: string
  step:        string
}

export type PublishValidationResult =
  | { canPublish: true }
  | { canPublish: false; reason: PublishBlockReason; blockers?: PublishBlockerInfo[] }

export type PublishBlockReason =
  | 'COMMUNICATION_PAYMENT_REQUIRED'   // deprecated — kept for backward compat
  | 'AGREEMENT_REQUIRED'               // RD-EVENT-COMMERCE-05F — the Publish Agreement was not accepted
  | 'LEGACY_TIER_REVIEW_REQUIRED'      // OP-A3 · LIC-5 — a paid historical tier order awaits a Super Admin decision
  | 'AGREEMENT_VERSION_STALE'          // RD-B7 Task 9 — accepted an earlier agreement version (reload, re-accept)
  | 'ENTITLEMENT_ALREADY_USED'         // RD-HIGH-1 — this draft's capacity was already applied to its event
  | 'ENTITLEMENT_INVALID'              // RD-HIGH-1 — the paid activation is not this organizer's / this draft's
  | 'INCOMPLETE_REQUIRED_FIELDS'
  | 'EVENT_ALREADY_PUBLISHED'
  | 'DRAFT_NOT_FOUND'
  | 'SLUG_CONFLICT'
  | 'INVALID_TIMEZONE'
  | 'INVALID_EVENT_VALUES'             // RD-CE-FIX H1 — dates/prices/quantities/limits fail the server's value rules
  | 'PAYMENT_STATUS_UNCONFIRMED'       // RD-CE-FIX H4 — an earlier checkout's payment status could not be established
  | 'CAPACITY_BELOW_PAID'              // RD-CE-FIX M3 — capacity below what was already paid for
  | 'WRONG_FLOW'
  | 'EVENT_TYPE_UNAVAILABLE'           // RD-EVENT-TYPES-01 — the event type is "Coming Soon" (Super Admin switch)
  // EA-4 S1 — Publish Governance
  | 'IDENTITY_CHANGED'                 // major identity drift → block, offer Duplicate
  | 'IDENTITY_CONFIRMATION_REQUIRED'   // moderate drift → confirm to proceed
  | 'LICENSE_EXPIRED'                  // license expired before consumption
  // RD-CAPACITY-01 — the capacity-based commercial model.
  | 'CAPACITY_PAYMENT_REQUIRED'        // the chosen capacity is not covered by a paid order
  | 'CAPACITY_NOT_CONFIGURED'          // RD-LICENSE-E2E-03 — no capacity chosen; never inferred as free/200
  | 'SERVICES_PAYMENT_REQUIRED'        // RD-EVENT-COMMERCE-02 — selected prepaid services not covered by the allowance ledger
  | 'INVALID_CAPACITY'                 // not a whole, finite, positive number
  | 'CAPACITY_BELOW_MINIMUM'
  | 'CAPACITY_ABOVE_MAXIMUM'           // above the configured maximumEventCapacity
  | 'INVALID_TERMS'                    // the event's commercial configuration is unusable
  | 'INVALID_CURRENT_CAPACITY'
  | 'NOT_AN_INCREASE'
  | 'NOT_A_DECREASE'

// EA-4 S1 — publish-governance detail attached to a governed block/warn response.
export interface PublishGovernanceInfo {
  decision:             'block' | 'warn'
  level:                'none' | 'minor' | 'moderate' | 'major'
  changedFields:        string[]
  requiresConfirmation: boolean
  suggestDuplicate:     boolean
}

// API response shapes

export interface PublishApiResponse {
  canPublish:      boolean
  publishedAt?:    string
  slug?:           string   // resolved public slug — present on successful publish
  lifecycleStatus?: EventLifecycleStatus  // 'published' (auto) or 'pending_review' (manual approval)
  reason?:         PublishBlockReason
  // Structured, renderable blockers — present when reason is INCOMPLETE_REQUIRED_FIELDS
  // so the client shows the REAL missing fields rather than a generic message.
  blockers?:       PublishBlockerInfo[]
  error?:          string
  governance?:     PublishGovernanceInfo   // present on a governed block/warn
}

export interface CreateOrderApiResponse {
  orderId:    string
  amount:     number   // paise
  currency:   string
  draftId:    string
  breakdown:  CommunicationCostResult
}

// ─── Organizer Wallet ─────────────────────────────────────────────────────────

export interface OrganizerWallet {
  balancePaise: number   // ₹1 = 100 paise
  currency:     'INR'
  updatedAt:    unknown  // Firestore Timestamp
}

export interface WalletBalanceResponse {
  balancePaise:  number
  balanceRupees: number
}

export interface WalletTopupOrderResponse {
  orderId:  string
  amount:   number   // paise
  currency: string
  keyId:    string   // Razorpay public key id — needed to open checkout
}

export interface WalletTopupVerifyResponse {
  success:     boolean
  newBalance?: number   // paise
  error?:      string
  pending?:    boolean  // payment captured but credit deferred to reconciliation
}
