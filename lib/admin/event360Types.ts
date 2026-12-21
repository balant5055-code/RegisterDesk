// Client-safe types for the Enterprise Event 360 Console (GA-2 S1).
// NO firebase-admin / server imports — shared by the page and the API layer.
//
// The console is READ-ONLY over four thin admin-gated endpoints:
//   GET …/360        → overview + permanent health (O(1) counters, loads first)
//   GET …/analytics  → per-event analytics (Operations + Business, lazy)
//   GET …/governance → publish baseline + license overlay (Governance, lazy)
//   GET …/timeline   → merged chronological trail (Governance, lazy)
// All MUTATIONS reuse existing admin routes — no new mutation logic here.

import type { EmailProviderName } from '@/lib/email/providerName'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { LicenseDetail, LicenseRefundStateView } from '@/lib/admin/licenseAdminTypes'
import type { RestrictableService, ServiceRestriction } from '@/lib/events/serviceRestrictions'

// ─── Health Panel ───────────────────────────────────────────────────────────
// A permanent green/yellow/red (+neutral “not yet evaluated”) strip. The core
// four indicators (License, Payments, Registrations, Attendance) are derived
// from O(1) counters + the license row in /360 and shown immediately. The
// heavier ones (Certificates, Communications, Analytics) start `neutral` and are
// upgraded client-side once the analytics endpoint is fetched — reusing that one
// bounded query rather than adding a new scan. Print stays `neutral` (its signal
// lives in its own workspace).

export type HealthLevel = 'green' | 'yellow' | 'red' | 'neutral'

// RD-E360-P1 · eight indicators, each derived from data the /360 route actually read (counters, the
// licence row, the event's allowance ledger, the photo counters and the platform switches). `print`
// and `analytics` are gone: the first never left "Open Operations", the second was a figure, not a state.
export type HealthKey =
  | 'registrations' | 'payments' | 'communications' | 'tickets'
  | 'attendance' | 'certificates' | 'media' | 'license'

/** Where an admin goes about an indicator: another workspace of THIS console, or an event-filtered admin page. */
export type HealthTarget =
  | { kind: 'tab';  tab: 'overview' | 'operations' | 'business' | 'governance'; label: string }
  | { kind: 'link'; href: string; label: string }

export interface HealthIndicator {
  key:    HealthKey
  label:  string
  level:  HealthLevel
  detail: string
  /** RD-E360-P1 — why the level is not green, in a sentence (absent when there is nothing to explain). */
  explanation?: string | null
  /** RD-E360-P1 — where to act on it (absent when no admin destination exists). */
  target?:      HealthTarget | null
}

// ─── RD-E360-P1 · Service allowances (Overview) ─────────────────────────────
// One card per metered service. Every figure comes from ONE source named in `source`:
//   registrations → eventLicenses/{slug} (limit) + registrationCounters/{slug}.totalCount (confirmed)
//   whatsapp / certificates → eventServiceAllowances/{draftId}.<service> (the prepaid ledger)
//   media → the ledger's media line (capacity) + mediaAssets count() aggregates (photos holding a unit)
// Nothing is estimated: a source that could not be read is `unavailable`, never 0.

export type ServiceKey = 'registrations' | 'whatsapp' | 'certificates' | 'media'

export type ServiceState =
  | 'available'      // units left, below 90 % used
  | 'low'            // 90 % or more used, some left
  | 'exhausted'      // nothing left to use
  | 'not_purchased'  // nothing was ever allocated to this event (an allowance of zero)
  | 'unlimited'      // no limit applies (registrations only)
  | 'no_license'     // registrations: the event has no licence record
  | 'unavailable'    // the source could not be read, or does not belong to this event's owner

export interface ServiceUsage {
  key:          ServiceKey
  label:        string
  state:        ServiceState
  /** Units allocated to this event (bought + carried in). null = unlimited or unavailable. */
  allocated:    number | null
  /** Units used. null = unavailable. */
  consumed:     number | null
  /** Units a NEW use may take now (after held units). null = unlimited or unavailable. */
  remaining:    number | null
  /** consumed ÷ allocated, rounded. null when there is no finite allocation. */
  usagePercent: number | null
  /** Units that cannot be used now: held by a licence refund in progress or an external payment reversal. */
  heldUnits:    number
  /** Units that left this event: carried forward to another event or returned by an approved request. */
  movedOutUnits: number
  /** Units carried INTO this event from another one (already inside `allocated`). */
  carriedInUnits: number
  /** One extra fact, e.g. seats held for paid registrations awaiting approval. */
  note:         string | null
  /** The document(s) the figures were read from. */
  source:       string
}

// ─── RD-E360-P1 · Effective feature status (Overview) ───────────────────────
// What attendees of THIS event actually get, resolved with the SAME rules the send / checkout /
// upload paths apply (each `source` names them). on / off are decisions someone made; not_configured
// means nothing was set up; not_available means a platform switch, missing capacity or a missing
// prerequisite stops it whatever the organizer chooses.

export type FeatureKey =
  | 'whatsappQr' | 'whatsappNotifications' | 'pdfBranding' | 'coupons'
  | 'participantUploads' | 'certificates' | 'photoUploads' | 'waitlist'

export type FeatureState = 'on' | 'off' | 'not_configured' | 'not_available'

export interface FeatureStatus {
  key:    FeatureKey
  label:  string
  state:  FeatureState
  reason: string
  source: string
}

// ─── Overview payload (/360) ────────────────────────────────────────────────

export interface Event360Overview {
  slug:            string
  eventName:       string
  tagline:         string
  eventType:       string | null
  lifecycleStatus: string | null   // published / pending_review / draft / …
  reviewStatus:    string | null
  moderationStatus: string | null
  // RD-EMAIL-PROVIDER — ADMIN-ONLY. Always a usable value: absent/legacy/invalid stored
  // data is normalised to 'ses' by the shared parser, so no event needs migrating.
  emailProvider:    EmailProviderName
  organizer: {
    uid:       string
    name:      string | null
    email:     string | null
    workspace: string | null
    phone:     string | null
  }
  schedule: {
    startDate: string | null
    startTime: string | null
    endDate:   string | null
    timezone:  string | null
  }
  venue: {
    type:  string | null
    name:  string | null
    city:  string | null
    state: string | null
  }
  license: {
    tier:              string | null
    displayStatus:     string | null
    paymentStatus:     string | null
    registrationLimit: number | null
    used:              number
    amountPaidPaise:   number
    hasOverrides:      boolean
    complimentary:     boolean
    expiresAt:         string | null
    consumed:          boolean
    /** RD-SA-COMMERCE-P1 (P1-5) — refund hold / review / refunded state (null when there is none to show). */
    refundState:       LicenseRefundStateView | null
  } | null
  /** RD-E360-P7 — true = the licence could not be read. `license` is null then too, and must not be shown as "no licence". */
  licenseUnavailable: boolean
  coupon: {
    code:            string | null
    campaign:        string | null
    discountPaise:   number
    finalPricePaise: number | null
  } | null
  counters: {
    /** registrationCounters/{slug}.totalCount — CONFIRMED registrations (the figure the licence limit counts). */
    totalRegistrations: number
    checkedIn:          number
    revenuePaise:       number
    pending:            number
    cancelled:          number
    /** RD-E360-P1 — rejected (manual approval) registrations. */
    rejected:           number
    /** RD-E360-P1 — seats held by PAID registrations awaiting approval. */
    reserved:           number
    /** RD-E360-P1 — checkedIn ÷ confirmed, rounded; null when nobody is confirmed. */
    attendancePercent:  number | null
    statsComplete:      boolean
  }
  lifecycle: {
    createdAt:   string | null
    publishedAt: string | null
    approvedAt:  string | null
  }
  health: HealthIndicator[]
  /** RD-E360-P1 — Registrations, WhatsApp, Certificates, Photos (in that order). */
  services: ServiceUsage[]
  /** RD-E360-P1 — the eight effective feature states. */
  features: FeatureStatus[]
  /** RD-E360-P6 — services a Super Admin has restricted now; null when the event's admin controls could not be read. */
  restricted: RestrictableService[] | null
}

export interface Event360Response {
  overview: Event360Overview
}

// ─── Analytics payload (/analytics) — Operations + Business ─────────────────

export interface Event360Analytics {
  analytics: EventAnalytics
}

// ─── Governance payload (/governance) ───────────────────────────────────────

export interface GovernanceBaselineView {
  eventId:         string          // draftId
  firstPublishedAt: string | null
  publishCount:    number
  identity: {
    name:    string | null
    city:    string | null
    startDate: string | null
    eventType: string | null
  } | null
  overrides: {
    publish:            boolean
    identity:           boolean
    registrationSafety: boolean
  }
}

/** RD-E360-P5 — the review state and its most recent decisions (older ones are in the history). */
export interface GovernanceReviewView {
  lifecycleStatus:   string | null
  reviewStatus:      string | null
  /** The cycle a decision must name (POST …/review); null for an event from before review cycles. */
  reviewCycleId:     string | null
  submittedAt:       string | null
  resubmissionCount: number
  decisions: {
    id: string; action: string; actorRole: string | null; actor: string | null; actorName: string | null
    text: string | null; category: string | null; notes: string | null; at: string | null
  }[]
}

export interface Event360Governance {
  baseline: GovernanceBaselineView | null
  license:  LicenseDetail | null
  /** true = the licence could not be read (license is null for an event without one, too). */
  licenseUnavailable: boolean
  review:   GovernanceReviewView
  moderation: { status: string; reason: string | null; by: string | null; byName: string | null; at: string | null }
  /** Recorded facts only; null = not readable / no record. */
  compliance: {
    agreementAccepted: boolean
    agreementVersion:  string | null
    agreementAt:       string | null
    organizerAccount:  string | null
    organizerEmail:    string | null
    payoutProfile:     'verified' | 'unverified' | 'missing' | null
  }
  /** The five per-event service restrictions; null when they could not be read. */
  restrictions: (ServiceRestriction & { updatedByName: string | null })[] | null
}

// ─── Timeline payload (/timeline) — merged chronological trail ──────────────

export type TimelineSource =
  | 'lifecycle' | 'audit' | 'license' | 'governance' | 'moderation'
  | 'review'   // RD-REVIEW-01 — events/{slug}/reviewHistory (every review decision + resubmission)

export interface Event360TimelineEntry {
  id:       string
  source:   TimelineSource
  action:   string
  detail:   string
  actor:    string | null
  /** RD-E360-P5 — the recorded profile name of `actor`, when there is one. */
  actorName?: string | null
  at:       string | null   // ISO
}

export interface Event360Timeline {
  entries: Event360TimelineEntry[]
  /** RD-E360-P5 — opaque position of the next (older) page; null on the last one. */
  nextCursor: string | null
  /** true = this event has more licence-history rows than are read (200). */
  licenceHistoryLimited: boolean
}
