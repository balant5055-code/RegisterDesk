// Shared registration types.
// Safe to import from both client and server — no SDK dependencies.

import type { RegistrationDocumentRecord } from './participantUploads'

// ─── Capacity Plan ────────────────────────────────────────────────────────────

// RD-LICENSE-01B: pack_200 + pack_2500 added additively for the V2 catalog's Free (200)
// and Professional (2,500) registration limits. Historical plans are unchanged.
export type CapacityPlan =
  | 'free' | 'pack_200' | 'pack_500' | 'pack_1000' | 'pack_2500' | 'pack_5000' | 'unlimited'

// free_event  → default capacityPlan='free'      (100 limit, upgradeable via packs)
// paid_event  → default capacityPlan='unlimited'  (no cap by default)
export type PlanType = 'free_event' | 'paid_event'

export interface CapacityPlanMeta {
  label:    string
  limit:    number | null   // null = unlimited
  // priceINR will live in the billing module when capacity packs are sold
}

// ─── Registration lifecycle ───────────────────────────────────────────────────

export type RegistrationStatus = 'confirmed' | 'cancelled' | 'waitlisted' | 'pending' | 'rejected'
export type PaymentStatus      = 'not_required' | 'pending' | 'paid' | 'refund_pending' | 'refunded'

/**
 * RD-FIN-02 · THE definition of a "Paid registration": the attendee was CHARGED. Whatever happened
 * to the money afterwards (a refund keeps status 'confirmed'; a cancellation keeps paymentStatus) is
 * answered by the Refunds figures, not by un-counting the payment. Dashboard, Finance and Analytics
 * "Paid" all mean exactly this population.
 */
export const PAID_PAYMENT_STATUSES = ['paid', 'refund_pending', 'refunded'] as const satisfies readonly PaymentStatus[]

// Origin of a registration (Phase C). Absent ⇒ 'online' for legacy records.
export type RegistrationSource     = 'online' | 'walkin'
// Walk-in payment mode collected at the gate (no Razorpay involvement).
export type WalkInPaymentMethod    = 'cash' | 'upi' | 'complimentary'

// ─── Firestore document shapes ────────────────────────────────────────────────

/**
 * registrations/{registrationId}
 *
 * Written atomically with registrationCounters update inside a transaction.
 * Attendee-facing data lives here. Organizer queries by eventSlug or organizerUid.
 */
export interface RegistrationDocument {
  id:           string
  eventSlug:    string
  passId:       string
  passName:     string
  eventName:    string        // denormalized — avoids extra read on attendee dashboard
  organizerUid: string        // denormalized — enables organizer dashboard queries
  attendee: {
    name:            string
    email:           string
    phone?:          string
    formResponses?:  Record<string, unknown>  // answers from registration form
  }
  status:        RegistrationStatus
  paymentStatus: PaymentStatus
  amount:        number        // paise; 0 for free events
  /** RD-REG-DOCS-01 — participant documents attached at registration (absent on every older record).
   *  No storage key or URL: access goes through the organizer documents route. */
  documents?:    RegistrationDocumentRecord[]
  // ── Razorpay identifiers ────────────────────────────────────────────────────
  // TYPE-MODEL CORRECTION (RD-REGISTRATIONS-DATA-AND-EXPORT): both fields have been
  // written by app/api/registrations/verify-payment since the paid path shipped, but
  // were never declared here — so they were invisible to every TypeScript consumer and
  // silently dropped by the API/table/export layers even though the data was present.
  // Declaring them changes NO runtime behaviour and migrates NOTHING.
  //
  // Present ONLY on the Razorpay path. Free, walk-in and imported registrations go
  // through createRegistration(), which never writes them — hence optional.
  //
  // Note the asymmetric names: these are the ACTUAL persisted keys, kept verbatim
  // rather than normalised, because renaming would orphan existing documents and
  // break the admin support lookup that queries `paymentId` directly.
  paymentId?:       string   // provider payment id — Razorpay "pay_…", Cashfree cf_payment_id
  /**
   * LEGACY, and now Razorpay-ONLY.
   *
   * It held whichever provider's order id settled the registration, so a Cashfree order id
   * could land in a field named for Razorpay. New writes put the order id in
   * `paymentOrderId` and only mirror it here when the provider really is Razorpay, which
   * keeps every existing reader and export working unchanged.
   *
   * Read it through `resolveRegistrationOrderId()` rather than directly — that helper knows
   * the precedence and the legacy fallback.
   */
  razorpayOrderId?: string   // Razorpay order id   — "order_…"
  /**
   * The provider-neutral order id, written on every new paid registration.
   *
   * Absent on historical records, where `razorpayOrderId` is the value — and is genuinely a
   * Razorpay id, because Cashfree has never been the active provider in any deployment.
   */
  paymentOrderId?:  string
  /**
   * Which gateway took the money. Absent on historical records ⇒ Razorpay, the same
   * statement-of-fact the payment intent's `readProvider` makes.
   */
  paymentProvider?: import('@/lib/payments/providers/types').PaymentProvider
  // Origin of the registration. Absent on pre-Phase-C records ⇒ treat as 'online'.
  registrationSource?: RegistrationSource
  // Walk-in payment mode (gate registration). Absent for online registrations.
  paymentMethod?:      WalkInPaymentMethod
  referenceNumber?:    string   // optional UPI/cash reference captured at the gate
  ticketCode:    string        // "RD-XXXXXXXX" — used for QR check-in
  // Ticket fields — populated at registration creation
  ticket?: {
    ticketId:      string    // equals registrationId
    qrValue:       string    // "RD:{slug}:{registrationId}:{ticketCode}"
    qrGeneratedAt: unknown   // Firestore Timestamp
  }
  /**
   * RD-CERT-PHOTO-01 — object-storage KEY of the attendee's certificate photo.
   *
   * OPTIONAL and absent on every existing registration; absent ⇒ the attendee simply has no
   * photo and their certificate renders exactly as it always did. A key, never a URL: storing
   * a URL would either be permanent-public (unacceptable for a photograph of a named person)
   * or an expiring string that rots in the database. The renderer reads the bytes server-side
   * via `storage.download(key)`; the attendee's own UI gets a short-lived signed URL issued
   * only after an ownership check.
   */
  attendeePhotoKey?: string

  // Check-in fields
  checkedIn:        boolean   // false at creation; true once scanned at gate
  checkedInAt?:     unknown   // Firestore Timestamp — set when checked in
  checkedInBy?:     string    // operator uid who performed the check-in (attribution)
  checkedInWorkspaceUid?: string  // workspace the check-in belongs to
  checkedInSource?: string    // 'qr' | 'manual' | 'search' | 'bulk' | 'walkin'
  registeredAt:  unknown       // Firestore Timestamp
  /** PAID_AT-1 — when the payment was taken (settlement commit time unless documented gateway capture evidence); absent on legacy registrations */
  paidAt?:       unknown       // Firestore Timestamp
  paidAtSource?: 'gateway_capture' | 'settlement'
  updatedAt:     unknown       // Firestore Timestamp
  uid?:          string        // Firebase Auth uid if attendee was signed in
  // Email delivery fields
  emailStatus?:        'pending' | 'sent' | 'failed'
  emailSentAt?:        unknown  // Firestore Timestamp — set when successfully sent
  emailFailureReason?: string   // last failure message if emailStatus === 'failed'
  // WhatsApp confirmation fields (Phase G3.4) — attendee WhatsApp is wallet-charged.
  /**
   * `unknown` = the Meta request TIMED OUT or the network failed, so RegisterDesk aborted
   * before Meta answered. It is NOT a delivery failure: the abort happens client-side and
   * cannot cancel a request Meta may already have accepted, and the wamid — which only
   * arrives in the response we never got — is absent, so no webhook can reconcile the row.
   * Treating that as `failed` is what allowed a retry to send the attendee a second
   * WhatsApp. Additive value only: no existing document carries it and nothing is migrated.
   */
  whatsappStatus?:        'sent' | 'failed' | 'unknown' | 'skipped_no_phone' | 'skipped_insufficient_balance'
                        // RD-EVENT-COMMERCE-02 — the event's PREPAID WhatsApp allowance is used up and its
                        // exhaustion policy is 'block'. Recorded (and logged) — never a silent skip.
                        | 'skipped_allowance_exhausted'
                        // Phase 5B — the attendee's number replied STOP: the confirmation was SUPPRESSED (Meta
                        // never called, nothing reserved or charged). A distinct value because every other
                        // skip names a different cause (no phone / balance / capacity). Additive only.
                        | 'skipped_opted_out'
                        // The organizer turned this confirmation off for the event (lib/whatsapp/notificationPreferences):
                        // nothing sent, reserved or charged. Recorded so turning it on later never sends it.
                        | 'skipped_by_organizer'
                        // RD-E360-P5 — a Super Admin restricted WhatsApp for this event: nothing sent, reserved or charged.
                        | 'skipped_by_admin'
  whatsappSentAt?:        unknown  // Firestore Timestamp — set when successfully sent
  whatsappMessageId?:     string   // Meta wamid when sent
  whatsappFailureReason?: string   // normalized reason when failed / skipped
  /** Which form the latest registration WhatsApp took while QR tickets are on; `reason` says why the QR was not used. */
  whatsappTicketQr?:      { format: 'qr' | 'text'; reason?: string; at: unknown }
  /** RD-B11 R1 — a paid registration awaiting approval HOLDS a seat (registrationCounters.reservedCount). */
  capacityReserved?:      boolean
  /** RD-B11 D2 — the approval WhatsApp: queued with the approval, 'sending' while dispatched, then 'done'. */
  approvalWhatsAppState?: 'queued' | 'sending' | 'done'
  approvalWhatsAppAt?:    unknown
  // Refund fields — populated when organizer issues a refund
  refundId?:     string   // Razorpay refund ID
  refundAmount?: number   // paise — the CUMULATIVE amount refunded once refunded (equals amount for a full gateway refund)
  /** P1-B review — mirror of the payment's cumulative COUNTED gateway refunds (partial refunds included; never in-flight ones) */
  gatewayRefundedPaise?: number
  refundedAt?:   unknown  // Firestore Timestamp
  // Coupon fields — populated when a promo code was applied at registration
  couponCode?:      string  // normalized uppercase code
  discountAmount?:  number  // paise discount applied
  originalAmount?:  number  // paise before discount
  // Conference session selection (Phase G.3 / P1-1)
  selectedSessions?:   string[]   // sessions the attendee currently holds a seat in
  releasedSessions?:   string[]   // sessions released on cancel/reject/refund — kept for
                                   // audit history + to restore allocations on re-activation
  sessionsReleasedAt?: unknown    // Firestore Timestamp — last release
  sessionsRestoredAt?: unknown    // Firestore Timestamp — last restore
  // Sports-specific fields
  bibNumber?:        string | null  // assigned bib number (e.g. "0042")
  bibCategory?:      string | null  // race category label at time of assignment

  // ── Participant identity mirrors (RD-EVENT-20) ─────────────────────────────
  //
  // Both have been WRITTEN to the registration for some time — `identifier` since
  // the identity engine shipped, `timingTag` since RD-EVENT-19F-B — inside the same
  // transaction as their authoritative lock. Neither was declared here, so they were
  // invisible to every TypeScript consumer of `RegistrationDocument` (and therefore
  // to `SerializedRegistration`, which is `Omit`-derived from it), exactly as
  // `paymentId`/`razorpayOrderId` were before they were declared above.
  //
  // Declaring them changes NO runtime behaviour and migrates NOTHING. The
  // AUTHORITY remains the lock in each case — `identifierLocks` and
  // `identifierTagLocks` — and these stay read-only mirrors.
  identifier?:  import('@/lib/identifiers/types').RegistrationIdentifier | null
  timingTag?:   import('@/lib/identifiers/timingTags').RegistrationTimingTag | null
  waiverAcceptedAt?: string | null  // ISO timestamp when participant accepted the waiver
  // RD-WAIVER-01 · present only on registrations of an event that required a waiver when they
  // were written (lib/registrations/waiver.ts). Absent on every other registration.
  waiverRequired?:   boolean
  waiverAccepted?:   boolean        // false = written without the attendee (walk-in, import)
  waiverTextHash?:   string         // sha256 of the exact wording shown and accepted
  // Exhibition-specific fields (extracted from formResponses at submission time)
  companyName?:      string | null
  designation?:      string | null
  website?:          string | null
  industry?:         string | null
  passType?:         string | null  // mirrors passName for exhibition events
}

/**
 * registrationCounters/{eventSlug} — the per-event statistics SSOT (EA-2).
 *
 * Single document per event. Updated inside the registration lifecycle
 * transactions with FieldValue.increment() — atomic and consistent up to
 * ~1 write / second per document, which is sufficient for most events. For
 * high-throughput events (concerts etc.) the WRITE path is a candidate for
 * sharded counters (EA-2 Sprint 2); this sprint makes the READ path O(1).
 *
 * EA-2 S1 — denormalized aggregates (revenuePaise, status breakdown) are
 * maintained atomically alongside totalCount/passCounts so dashboards and list
 * views no longer scan the registrations collection. `statsVersion` marks the
 * doc as fully backfilled: it is stamped ONLY by publish-time init (new events,
 * whose zero stats are trivially complete) and by reconciliation after a
 * full-history recompute — NEVER by an increment, so a partially-incremented
 * legacy doc is never mistaken for a complete one. Readers MUST treat
 * `statsVersion < EVENT_STATS_VERSION` as "not yet backfilled" and fall back to
 * source-of-truth (see the dashboard / list routes).
 */
export interface RegistrationCounter {
  eventSlug:      string
  totalCount:     number                   // all confirmed registrations for this event
  passCounts:     Record<string, number>   // per-pass confirmed registration counts
  checkedInCount?: number                  // incremented atomically at each check-in
  // ── EA-2 S1: denormalized statistics (optional ⇒ backward compatible) ───────
  statsVersion?:   number                  // present + >= EVENT_STATS_VERSION ⇒ fields below are complete
  revenuePaise?:   number                  // Σ amount over CONFIRMED registrations (refund-stable)
  pendingCount?:   number                  // registrations awaiting manual approval
  reservedCount?:  number                  // RD-B11 R1 — seats held by PAID registrations awaiting approval
  reservedPassCounts?: Record<string, number>
  cancelledCount?: number                  // cancelled registrations
  rejectedCount?:  number                  // rejected (manual-approval) registrations
  // ── EA-2 S2: per-pass attendance (event-level checkedInCount already exists) ─
  passCheckedInCounts?: Record<string, number>  // per-pass CHECKED-IN counts
  updatedAt:      unknown                  // Firestore Timestamp
}

/**
 * Bump when the shape/semantics of the denormalized statistics change so that
 * older docs are re-backfilled by reconciliation before being trusted. v2 adds
 * passCheckedInCounts (EA-2 S2) — a v1 doc is treated as incomplete until
 * reconciliation recomputes and re-stamps it, so per-pass attendance never reads
 * a missing field as zero.
 */
export const EVENT_STATS_VERSION = 2

// ─── Availability ─────────────────────────────────────────────────────────────

export type AvailabilityStatus = 'available' | 'low' | 'sold_out'

/**
 * Computed per-pass availability — not stored in Firestore, derived on read.
 */
export interface PassAvailability {
  passId:          string
  passCapacity:    number | null   // pass.quantity; null = pass is unlimited
  passCount:       number          // confirmed registrations for this pass
  eventCapacity:   number | null   // from event capacityPlan; null = event is unlimited
  eventTotalCount: number          // total confirmed registrations across all passes
  remaining:       number | null   // effective remaining seats; null = unlimited
  status:          AvailabilityStatus
}

// ─── Audit log ────────────────────────────────────────────────────────────────

export type AuditAction =
  | 'created'
  | 'email_sent'
  | 'email_resent'
  | 'cancelled'
  | 'restored'
  | 'checked_in'
  | 'check_in_undone'
  | 'refunded'
  | 'approved'
  | 'rejected'
  | 'updated'
  | 'walkin_created'
  // RD-REG-DOCS-01 — an organizer opened one of the participant's documents.
  | 'document_viewed'

// RD-PHASE4-S4 · F4 — 'super_admin': a platform Super Admin acted (e.g. a refund), never an organizer.
export type AuditActorType = 'system' | 'organizer' | 'attendee' | 'super_admin'

/**
 * registrations/{registrationId}/auditLog/{autoId}
 *
 * Each document records a single lifecycle event on a registration.
 * Written fire-and-forget — never inside the registration transaction itself.
 */
export interface AuditEntry {
  id:        string
  action:    AuditAction
  actor:     string          // uid — 'system' when actorType === 'system'
  actorType: AuditActorType
  timestamp: unknown         // Firestore Timestamp
}

// ─── Registration gate ────────────────────────────────────────────────────────

export type RegistrationBlockReason =
  | 'EVENT_NOT_FOUND'         // no document in events collection
  | 'EVENT_NOT_PUBLISHED'     // draft status, not published
  | 'EVENT_CANCELLED'         // event was cancelled
  | 'EVENT_POSTPONED'         // event is postponed (registration blocked)
  | 'REGISTRATION_NOT_OPEN'   // registrationOpen date is in the future
  | 'REGISTRATION_CLOSED'     // registrationClose date passed OR event has ended
  | 'EVENT_CAPACITY_FULL'     // event-level counter >= totalCapacity
  | 'PASS_CAPACITY_FULL'      // pass-level counter >= pass.quantity
  | 'PASS_NOT_FOUND'          // passId not in event.pricing.passes
  | 'PASS_INACTIVE'           // pass.status === 'inactive'
  | 'PASS_SALES_NOT_OPEN'     // pass.salesStartDate is in the future
  | 'PASS_SALES_ENDED'        // pass.salesEndDate has passed
  | 'INVITE_CODE_REQUIRED'    // event requires an invite code; none provided
  | 'INVITE_CODE_INVALID'     // invite code provided but does not match
  | 'WAITLIST_AVAILABLE'      // capacity full but waitlist is open for this event
  | 'EVENT_UNAVAILABLE'       // admin took the event down (moderation)
  | 'LICENCE_INACTIVE'        // RD-SA-COMMERCE-P1 — licence suspended / cancelled / refunded
  | 'REGISTRATIONS_RESTRICTED' // RD-E360-P5 — a Super Admin paused new registrations for this event
  | 'PASS_INVITE_REQUIRED'    // RD-PASS-ACCESS S-2 — Invite Only pass; no pass invite code given
  | 'PASS_INVITE_INVALID'     // RD-PASS-ACCESS S-2 — pass invite code does not match
  | 'PASS_INVITE_NOT_CONFIGURED' // RD-PASS-ACCESS S-2 — Invite Only pass with no code set (fails closed)

export interface RegistrationGateResult {
  allowed:          boolean
  reason?:          RegistrationBlockReason
  availability?:    PassAvailability   // present when allowed === true or capacity checks ran
  waitlistEnabled?: boolean            // true when WAITLIST_AVAILABLE reason is returned
}
