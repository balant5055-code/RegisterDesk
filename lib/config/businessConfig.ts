// Business Configuration — schema, code defaults, validators, and
// the pure layered resolver. FOUNDATION ONLY (Phase RD-CONF-01).
//
// This is the shared, CLIENT-SAFE core of the Business Configuration Engine: pure
// data + types + validation, no Firestore/server imports. The server-only service
// (lib/config/businessConfigService.ts) loads/caches/persists using these pieces.
//
// IMPORTANT: nothing consumes this engine yet. It changes no runtime behaviour.
// It does NOT duplicate or override existing sources of truth — license tier
// pricing/limits stay in lib/licensing/eventLicense.ts and the platform fee table
// stays in lib/fees/config.ts. The sections below hold only operational settings
// (and mirror a few current constants as faithful defaults) so future phases can
// migrate values here one at a time WITHOUT a code deploy.

import {
  isEventLicenseTier,
  isEventLicenseTierV2,
  type EventLicenseTier,
  type EventLicenseTierV2,
  type EventLicenseFeature,
} from '@/lib/licensing/eventLicense'
import {
  DEFAULT_COMMERCIAL_TERMS,
  validateCommercialTerms,
  type CommercialTerms,
} from '@/lib/licensing/capacityCommercial'
import {
  DEFAULT_SERVICE_ALLOWANCES,
  validateServiceAllowances,
  type ServiceAllowancesConfig,
} from '@/lib/licensing/serviceAllowances'
import {
  DEFAULT_PRINT_BADGE_BILLING,
  validatePrintBadgeBilling,
  type PrintBadgeBillingConfig,
} from '@/lib/licensing/printBadgeCommercial'
import { DEFAULT_PRINT_BADGE_PILOT, validatePrintBadgePilot, type PrintBadgePilotConfig } from '@/lib/licensing/printBadgePilot'
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
import { REFUND_WINDOW_HOURS, REFUND_WINDOW_MIN_HOURS, REFUND_WINDOW_MAX_HOURS, isValidRefundWindowHours } from '@/lib/wallet/serviceRequestRules'

// ─── Section schemas ────────────────────────────────────────────────────────────

/**
 * Per-tier licensing override (RD-CONF-03). Every field is OPTIONAL — an absent
 * field inherits the code default from lib/licensing/eventLicense.ts. Numeric
 * limits use `null` to mean "unlimited" (Firestore cannot store Infinity); the
 * server resolver maps null → Infinity. This carries only DELTAS on top of the
 * frozen defaults, so an empty override map behaves identically to code.
 */
export interface LicenseTierOverride {
  name?:                   string
  licensePricePaise?:      number
  transactionFeePercent?:  number
  transactionFeeCapPaise?: number
  maxRegistrations?:       number | null
  maxTeamMembers?:         number | null
  maxBroadcastRecipients?: number | null
  features?:               Partial<Record<EventLicenseFeature, boolean>>
  featureList?:            string[]
}

/**
 * RD-LICENSE-01B — per-tier override for the V2 catalog. Same delta semantics as
 * LicenseTierOverride, plus the regular/offer price split. Keyed by V2 tiers
 * (free/starter/professional/business/enterprise). Additive + optional.
 */
export interface LicenseTierOverrideV2 {
  name?:                   string
  licensePricePaise?:      number   // charged price (kept === offerPricePaise)
  regularPricePaise?:      number   // list / strike-through price
  offerPricePaise?:        number   // charged price
  transactionFeePercent?:  number
  transactionFeeCapPaise?: number
  maxRegistrations?:       number | null
  maxTeamMembers?:         number | null
  maxBroadcastRecipients?: number | null
  features?:               Partial<Record<EventLicenseFeature, boolean>>
  featureList?:            string[]
}

/** License-coupon policy (EA-4 S2). Master switch OFF by default; caps bound what
 *  any single coupon may discount. `allowStacking` is reserved (stacking is NOT
 *  supported in S2) so the flag exists without a redesign later. */
export interface LicenseCouponsConfig {
  enabled:               boolean   // master switch — default OFF
  maxPercentageDiscount: number    // 0–100
  maxFixedDiscountPaise: number    // paise; 0 = no cap
  allowFreeLicense:      boolean    // permit 100%-off / free-license coupons
  allowStacking:         boolean    // reserved (future) — unused in S2
  /**
   * RD-COUPON-COMBINED (D9) — permit a COMBINED coupon to bring a licence/service purchase to ₹0
   * (settled without a payment). Default OFF. Optional in storage: a stored section written before
   * this field existed resolves it from the default (deepMerge), i.e. OFF.
   */
  allowFreeOrder?:       boolean
}

/** Operational licensing settings + optional per-tier overrides. Tier definitions
 *  (prices/limits/features) default to lib/licensing/eventLicense.ts; `tierOverrides`
 *  is the runtime-editable delta layer resolved by lib/licensing/resolveCatalog. */
export interface LicensingConfig {
  defaultCurrency:  string   // ISO 4217, e.g. 'INR'
  purchasesEnabled: boolean  // master switch for self-serve license purchase
  tierOverrides:    Partial<Record<EventLicenseTier, LicenseTierOverride>>
  // RD-LICENSE-01B — OPTIONAL V2 override layer (V2 catalog). Absent on existing config
  // docs → resolves to the V2 code defaults. Never affects V1 resolution.
  tierOverridesV2?: Partial<Record<EventLicenseTierV2, LicenseTierOverrideV2>>
  coupons:          LicenseCouponsConfig
  /**
   * RD-CAPACITY-01 — the GLOBAL DEFAULTS for the capacity-based commercial model
   * (free capacity, activation rate, GST, attendee transaction fee, decrease fee,
   * maximum capacity). Super Admin editable; the shape and its validation live in
   * lib/licensing/capacityCommercial.ts so the same six values can also be stored as a
   * per-event override and as an immutable snapshot on every order.
   *
   * These are DEFAULTS, not the effective terms for any given event: an event resolves
   * its own terms through lib/licensing/resolveCommercialTerms (global ⊕ event override)
   * and an already-paid order reads its own snapshot, never this.
   */
  commercial:       CommercialTerms
  /**
   * RD-EVENT-COMMERCE-02 — prepaid per-event service allowances sold on the License &
   * Services step (WhatsApp messages, certificates). OPTIONAL: absent on existing config
   * docs ⇒ every service is unconfigured and NOT for sale. Nothing here has a code default
   * price — see lib/licensing/serviceAllowances.ts.
   */
  serviceAllowances?: ServiceAllowancesConfig
  /**
   * RD-PRINT-BILL-P2 — the global switch for PAID badge generation (off ⇒ badges are free).
   * OPTIONAL: absent on existing config docs ⇒ the default (off). Locked off until paid
   * generation is released in code (PAID_BADGE_GENERATION_RELEASED) — see
   * lib/licensing/printBadgeCommercial.ts.
   */
  printBadgeBilling?: PrintBadgeBillingConfig
  /**
   * RD-PRINT-P8 (W5) — the paid ID-badge PILOT: the workspace-owner uids that may buy badge units and
   * use paid generation. OPTIONAL: absent ⇒ enforced with nobody listed. Authorization reads the
   * STORED value only (lib/licensing/printBadgePilotServer.ts), never this resolved default.
   */
  printBadgePilot?: PrintBadgePilotConfig
  /**
   * 2026-11-02 (owner: "show the offer price — regular ₹2, now ₹1.50"). The REGULAR per-registration
   * rate, in paise, shown struck through beside the activation rate on the public pricing page.
   * DISPLAY ONLY: never charged, never quoted, never copied onto an order — and deliberately NOT a
   * CommercialTerms field, because those are snapshotted onto every order as what was charged.
   * Default 200 (₹2). The page shows it only while it EXCEEDS the live rate, so 0 hides the offer.
   */
  regularActivationRatePaise?: number
}

/** Per-channel communication policy + per-message cost (paise). Email is free. */
/** Channel billing mode (GA-3 S4A). Presentation/policy — the actual wallet-debit
 *  engine is unchanged; this documents how a channel is charged. */
export type CommunicationBillingMode = 'free' | 'wallet' | 'settlement'

/** Fields every communication channel exposes (GA-3 S4A completion). Presentation +
 *  pricing policy; additive, backward-compatible (defaults preserve prior behaviour). */
export interface ChannelCommercialFields {
  displayName:   string
  description:   string
  billingMode:   CommunicationBillingMode
  pricePaise:    number   // per unit; 0 = free
  freeAllowance: number   // free units before wallet billing; 0 = none
  walletBilling: boolean  // debit the wallet for paid units
}

/** Email channel settings (SES). Email is free on every license. */
export interface EmailCommunicationConfig extends ChannelCommercialFields {
  enabled:            boolean
  provider:           string   // e.g. 'ses'
  fromName:           string
  replyTo:            string
  dailyLimit:         number   // 0 = unlimited
  hourlyLimit:        number   // 0 = unlimited
  freeForAllLicenses: boolean
  sesRegion:          string
  sesSender:          string   // from-address; '' = fall back to env default
  sesReplyTo:         string
}

/** WhatsApp channel settings (Meta). Wallet-billed per message. */
export interface WhatsappCommunicationConfig extends ChannelCommercialFields {
  enabled:                           boolean
  provider:                          string   // e.g. 'meta'
  freeOrganizerNotifications:        boolean
  walletChargeAttendeeNotifications: boolean
  defaultLanguage:                   string
  apiVersion:                        string
  dailyLimit:                        number   // 0 = unlimited
  hourlyLimit:                       number   // 0 = unlimited
  /**
   * Phase 5F.2 — the event-cancellation WhatsApp: platform switch + verified Meta approval record. ABSENT BY DEFAULT
   * (absent ⇒ off). Deliberately NOT in the defaults and NOT checked by validateCommunication: this section resolves
   * all-or-nothing, so a malformed block there would revert every WhatsApp price and switch to code defaults. Instead
   * lib/whatsapp/eventCancellationPolicy.parseEventCancellationWhatsApp reads it STRICTLY (malformed ⇒ off), its one
   * writer is /api/admin/whatsapp/event-cancellation, and the generic config POST refuses to change it.
   */
  eventCancellation?:                Record<string, unknown>
}

/** SMS channel settings. Wallet-billed per message. */
export interface SmsCommunicationConfig extends ChannelCommercialFields {
  enabled:     boolean
  provider:    string
  dailyLimit:  number   // 0 = unlimited
  hourlyLimit: number   // 0 = unlimited
}

/** Certificate channel settings (GA-3 S4A). Wallet-billed per generated certificate.
 *  Was previously a hardcoded per-certificate rate in the event wizard. */
export interface CertificateCommunicationConfig extends ChannelCommercialFields {
  enabled:  boolean
  provider: string   // future provider metadata (e.g. 'registerdesk')
}

/** Cross-channel delivery settings. */
export interface GeneralCommunicationConfig {
  retryEnabled:            boolean
  retryCount:              number
  queueEnabled:            boolean
  communicationLogEnabled: boolean
}

/** Communication policy + per-channel settings (RD-CONF-04; certificates GA-3 S4A). */
export interface CommunicationConfig {
  email:        EmailCommunicationConfig
  whatsapp:     WhatsappCommunicationConfig
  sms:          SmsCommunicationConfig
  certificates: CertificateCommunicationConfig
  general:      GeneralCommunicationConfig
}

/** Organizer wallet limits (paise). */
/** How the wallet participates in checkout (GA-3 S4C). Default 'wallet_first'
 *  matches today's license-purchase behaviour (spend wallet, gateway covers the
 *  remainder). 'wallet_only' / 'hybrid' / 'manual' are reserved for future flows. */
export type WalletMode = 'wallet_first' | 'wallet_only' | 'gateway_only' | 'hybrid' | 'manual'
/** Where a refund is returned (GA-3 S4C). Default 'wallet'. 'original' / 'bank' /
 *  'mixed' are reserved for the Settlements/refund subsystem. */
export type WalletRefundDestination = 'wallet' | 'original' | 'bank' | 'mixed'

export interface WalletConfig {
  enabled:                     boolean
  currency:                    string   // ISO 4217, e.g. 'INR'
  precision:                   number   // decimal places for display (e.g. 2)
  minimumTopupPaise:           number
  maximumTopupPaise:           number
  lowBalanceThresholdPaise:    number
  minimumRequiredBalancePaise: number   // 0 = none
  allowNegativeBalance:        boolean
  allowWalletPayments:         boolean
  allowWalletRefunds:          boolean
  autoCreateWallet:            boolean
  showLowBalanceWarning:       boolean
  // ── Mode + presentation (GA-3 S4C) ──
  mode:                        WalletMode
  displayName:                 string
  description:                 string
  // ── Balance policy ──
  maximumBalancePaise:         number   // 0 = uncapped
  frozen:                      boolean  // true = suspend wallet payments + top-ups
  autoDeductEnabled:           boolean  // reserved: auto-deduct charges from wallet
  // ── Auto top-up (reserved / future-ready) ──
  autoTopupEnabled:            boolean
  autoTopupThresholdPaise:     number
  autoTopupAmountPaise:        number
  // ── Wallet expiry (reserved / future-ready) ──
  walletExpiryEnabled:         boolean
  walletExpiryDays:            number   // 0 = never
  // ── Refund routing ──
  refundDestination:           WalletRefundDestination
  // ── RD-RRW · Event Wallet service refunds ──
  /**
   * The refund request window a NEW event receives at its first publish (hours, 1–720): how long after the event is
   * completed / cancelled / archived its organizer may request refunds of unused prepaid Event Wallet services.
   * Super Admin only (CENTRAL_PRICING_FIELDS). Events published before RD-RRW keep 24 hours; changing this never
   * moves an existing event's window.
   */
  serviceRefundWindowHours:    number
  // ── Free-form future metadata ──
  metadata:                    Record<string, unknown>
}

/** Platform fee knobs. The full fee rate table remains in lib/fees/config.ts. */
export type FeeRoundingMode = 'round' | 'floor' | 'ceil'
/** How a percentage-vs-flat fee component is computed (GA-3 S4B). */
export type FeeCalcType = 'percentage' | 'flat'
/** Who bears the platform/gateway fees (GA-3 S4B). 'mixed' is future-ready. */
export type FeeCollectionMethod = 'attendee' | 'organizer' | 'mixed'

/** Platform fee knobs. The per-license fee RATE matrix stays in lib/fees/config.ts;
 *  `platformFeePercent`/`donationPlatformFee` are OPTIONAL global overrides — `null`
 *  means "inherit the per-tier matrix" (so an empty config is identical to code).
 *  GA-3 S4B adds the enable/type/flat/min/max/description/displayName completion
 *  fields + GST enable/inclusive + an explicit fee-collection method. All additive;
 *  defaults preserve prior behaviour and the fee CALCULATION is unchanged. */
export interface FeesConfig {
  platformFeePercent:      number | null   // null = per-license fee matrix
  gstPercent:              number          // 0–100
  gatewayFeeEnabled:       boolean
  gatewayFeePercent:       number          // 0–100
  convenienceFeeEnabled:   boolean
  convenienceFeePercent:   number          // 0–100
  allowOrganizerAbsorbFee: boolean
  allowAttendeeAbsorbFee:  boolean
  refundProcessingFee:     number          // paise
  donationPlatformFee:     number | null   // null = per-tier matrix donation rate
  currency:                string
  roundingMode:            FeeRoundingMode
  // ── Platform fee (completion) ──
  platformFeeEnabled:      boolean
  platformFeeType:         FeeCalcType
  platformFeeFlatPaise:    number          // used when platformFeeType = 'flat'
  platformFeeMinPaise:     number          // global min override; 0 = inherit matrix
  platformFeeMaxPaise:     number          // global max override; 0 = uncapped/inherit
  platformFeeDisplayName:  string
  platformFeeDescription:  string
  // ── Gateway fee (completion) ──
  gatewayFeeType:          FeeCalcType
  gatewayFeeFlatPaise:     number
  gatewayProvider:         string          // e.g. 'razorpay'
  gatewayFeeMinPaise:      number
  gatewayFeeMaxPaise:      number          // 0 = uncapped
  gatewayFeeDescription:   string
  // ── GST (completion) ──
  gstEnabled:              boolean
  gstInclusive:            boolean          // true = tax-inclusive pricing (future)
  gstDescription:          string
  // ── Fee collection method ──
  feeCollectionMethod:     FeeCollectionMethod
  feeCollectionDescription: string
}

/** Settlement / fund-release policy. */
/** Payout cadence the admin selects (GA-3 S4D). Default 'manual' matches today's
 *  request-driven organizer payouts (the T+N auto-RELEASE cron is a separate axis
 *  governed by `autoRelease`). daily/weekly/monthly/custom are reserved. */
export type SettlementSchedule = 'manual' | 'daily' | 'weekly' | 'monthly' | 'custom'
/** High-level settlement mode (GA-3 S4D). 'automatic' aligns with autoRelease=true. */
export type SettlementMode = 'automatic' | 'manual'
/** How in-window refunds affect settlements (GA-3 S4D). Default matches the current
 *  reconcile behaviour (holds are rebuilt from the live balance). Reserved. */
export type SettlementRefundHandling = 'deduct_from_balance' | 'separate' | 'manual'
/** How chargebacks are recovered (GA-3 S4D). Reserved / future-ready. */
export type SettlementChargebackHandling = 'deduct_from_balance' | 'manual'

export interface SettlementsConfig {
  enabled:                      boolean
  holdHours:                    number   // T+N hold before pending → available
  autoRelease:                  boolean  // cron auto-releases held funds — default false (fail-closed; RD-FIN-AUTOREL)
  manualApprovalRequired:       boolean
  minimumSettlementAmountPaise: number
  maximumSettlementAmountPaise: number   // 0 = no cap
  maximumDailySettlements:      number    // 0 = no cap
  maximumSettlementsPerRun:     number
  allowPartialSettlement:       boolean
  allowWeekendSettlement:       boolean
  allowHolidaySettlement:       boolean
  currency:                     string
  // ── Presentation + mode (GA-3 S4D) ──
  displayName:                  string
  description:                  string
  schedule:                     SettlementSchedule
  mode:                         SettlementMode
  frozen:                       boolean  // true = suspend new requests + auto-release
  // ── Fee / tax on settlement (reserved / future-ready) ──
  settlementFeePercent:         number   // 0 = none
  settlementFeeFlatPaise:       number
  settlementTaxPercent:         number   // 0 = none
  // ── Retry policy (reserved; the release cron already retries hourly) ──
  retryEnabled:                 boolean
  retryMaxAttempts:             number
  // ── Settlement window (reserved / future-ready), 0..24 hours ──
  settlementWindowStartHour:    number
  settlementWindowEndHour:      number
  // ── Refund / chargeback routing (reserved / future-ready) ──
  refundHandling:               SettlementRefundHandling
  chargebackHandling:           SettlementChargebackHandling
  // ── Free-form future metadata ──
  metadata:                     Record<string, unknown>
}

/** Platform identity, contact, SEO and locale defaults (RD-CONF-10).
 *  The single source for platform branding once resolved via getBrandingConfig
 *  (server) / useBranding (client). Optional-string fields (supportPhone,
 *  defaultReplyTo) may be empty; every other string must be non-empty. */
export interface BrandingConfig {
  platformName:     string
  platformTagline:  string   // short marketing slogan (SEO / JSON-LD)
  legalName:        string   // registered legal entity name (invoices / legal copy)
  supportEmail:     string
  supportPhone:     string   // may be empty
  baseUrl:          string   // absolute site URL, no trailing slash
  logoUrl:          string   // absolute URL or root-relative path
  ogImageUrl:       string   // absolute URL or root-relative path
  defaultFromName:  string
  defaultReplyTo:   string   // may be empty
  defaultCountry:   string   // ISO 3166-1 alpha-2
  defaultTimezone:  string   // IANA tz
  defaultCurrency:  string   // ISO 4217
  defaultLocale:    string   // BCP-47, e.g. en-IN
}

/** Platform-level feature toggles (RD-CONF-08). Each is a GLOBAL master switch
 *  layered ABOVE any per-license / per-channel gate — it never replaces them.
 *  Default true = current behaviour. */
export interface FeatureFlagsConfig {
  earlyBird:         boolean
  coupons:           boolean
  donations:         boolean
  certificates:      boolean
  crm:               boolean
  broadcast:         boolean
  customDomains:     boolean
  whiteLabel:        boolean
  publicApi:         boolean
  sms:               boolean
  whatsapp:          boolean
  pushNotifications: boolean
  analytics:         boolean
  marketing:         boolean
  betaFeatures:      boolean
  aiAssistant:       boolean
  /**
   * WhatsApp Inbox (two-way attendee messaging). The ONE flag that is default FALSE: it is
   * new, not current behaviour. Inbound messages are persisted and routed regardless (so
   * nothing is lost before launch); this flag gates what organizers can READ — the Inbox
   * APIs (404 while off), the page's content and new-message notifications. The sidebar row
   * stays visible to owners/admins so they can reach the page's "not switched on" state.
   */
  whatsappInbox:     boolean
  /**
   * EMAIL-REL-4 — the two one-time organizer onboarding reminders (lib/organizers/onboardingReminders). DEFAULT
   * FALSE: new behaviour, off until a Super Admin turns it on (only a Super Admin may change it —
   * app/api/admin/business-config). Off: no new reminder is staged; a message already staged is still delivered
   * if the account still qualifies.
   */
  organizerOnboardingReminders: boolean
  /**
   * Team Registration 2.0 — Phase 1 (member data foundation). Default FALSE, like whatsappInbox: new
   * behaviour, not current. When ON, a NEW team booking also writes one `registrationMembers` document
   * and one ticket-code claim per person, in the same transaction as the booking (lib/registrations/
   * teamMembers.ts). Nothing reads members yet, so turning it on changes nothing an organizer or attendee
   * sees; turning it off again leaves any members already written inert. Individual registrations are never
   * affected. Deliberately NOT on the Business Configuration screen until a phase makes it useful.
   */
  teamMembersV2:     boolean
  /**
   * The registration WhatsApp carries the attendee's entry QR as an image (lib/registrations/whatsappTicketQr)
   * instead of the text-only confirmation. Default FALSE. It has no effect until Meta approves the template and
   * the registry records that (EVENT_TICKET_QR.metaStatus). Off: the text confirmation, exactly as before.
   */
  whatsappTicketQr:  boolean
  /**
   * Tickets may carry the organizer's logo, name and contact number instead of the RegisterDesk design: the WhatsApp
   * QR ticket image and the ticket PDF (lib/tickets/ticketBranding). Default FALSE. Off: the existing designs, exactly
   * as before. It changes only how a ticket looks — it never sends a message or turns whatsappTicketQr on.
   */
  brandedTickets:    boolean
  /**
   * Certificate WhatsApp deliveries the organizer starts use the corrected Meta templates (RD-CERT-WA-V4):
   * `certificate_ready_v4` (attendee, event, certificate link, registration ID, signed with the workspace organisation
   * name) or `certificate_ready_v4_no_org` (no sign-off, when the workspace has no organisation name), instead of
   * `certificate_ready_v2`. Default FALSE: v2 stays the live template — the fallback — until both v4 templates are
   * approved and verified with Meta. The key keeps its original name so stored configuration stays valid. Organizer
   * broadcasts are not affected, and generating certificates never sends anything either way.
   */
  whatsappCertificateV3: boolean
}

export const FEATURE_FLAG_KEYS: (keyof FeatureFlagsConfig)[] = [
  'earlyBird', 'coupons', 'donations', 'certificates', 'crm', 'broadcast',
  'customDomains', 'whiteLabel', 'publicApi', 'sms', 'whatsapp',
  'pushNotifications', 'analytics', 'marketing', 'betaFeatures', 'aiAssistant',
  'whatsappInbox', 'organizerOnboardingReminders', 'teamMembersV2',
  'whatsappTicketQr', 'brandedTickets', 'whatsappCertificateV3',
]

/** Non-secret integration OPERATIONAL policy (RD-CONF-12). Secrets/tokens/keys
 *  stay in lib/env.ts / env vars — only provider selection + tunables live here. */
export interface IntegrationsConfig {
  paymentGateway:  string   // e.g. 'razorpay'
  whatsappProvider: string  // e.g. 'meta'
  metaApiVersion:  string    // Meta Graph API version, e.g. v21.0
  metaApiTimeoutMs: number   // Meta Graph API request timeout (ms)
  emailProvider:   string   // NOT read (RD-EMAIL-PROVIDER-03): event mail defaults to SES, override is per event
  /**
   * RD-WA-TEMPLATES-01 — how organizer WhatsApp templates reach Meta: 'manual' (default — a Super
   * Admin approves each version first) or 'automatic' (server validation, then straight to Meta).
   * Meta's own approval is required in BOTH modes before a template can be broadcast. Changed only
   * through the Super Admin WhatsApp Templates page (reason required, audited).
   */
  whatsappTemplateReviewMode: 'manual' | 'automatic'
  /**
   * RD-WA-MARKETING-01 — may organizers create or edit MARKETING-category templates? Default false.
   * Utility templates are never affected, and existing templates (and anything already approved /
   * sent) are untouched. Changed only through the Super Admin WhatsApp Templates page (reason
   * required, audited); enforced by the template service on create, edit and new version.
   */
  whatsappMarketingTemplatesEnabled: boolean
}

/** Auth/session/OTP security POLICY knobs (RD-CONF-11). Policy only — never
 *  secrets (those stay in lib/env.ts / environment variables). */
export interface SecurityConfig {
  otpDigits:                 number
  otpTtlSeconds:             number
  otpMaxAttempts:            number
  otpResendWaitSeconds:      number
  otpMaxSendsPerHour:        number
  sessionIdleTimeoutMinutes: number
  sessionWarnBeforeMinutes:  number
  /**
   * Phase 7.6 (M-8) — the public ticket lookup's EVENT-WIDE cap on phone-only lookups per hour (the layer that stops a
   * distributed sweep of one event's attendee list). Effective cap = min(HARD CEILING, max(base, ⌈registrations ×
   * perRegistration⌉)) — so a large event's ticket-day rush is not blocked while a small event keeps the tight base.
   * The per-number and per-client limits are NOT configurable here and always apply.
   */
  ticketLookupEventPhoneBasePerHour:        number
  ticketLookupEventPhonePerRegistration:    number
}

/** The full modular configuration — one object, nine sections. */
// ─── Media Studio (RD-MEDIA-08) ───────────────────────────────────────────────
//
// EVERY Media Studio limit lives here. Nothing in features/media-studio or
// features/public-gallery may hardcode one; they read the resolved value from
// lib/config/resolveMediaConfig.ts.
//
// The numbers below are DEFAULTS, not policy. A Super Admin edits them through the existing
// generic business-config endpoint — this section registers like every other one, so it
// needed no new admin route and no new admin logic.

/** Quantitative caps. `null` means unlimited. */
export interface MediaLimitsConfig {
  /** Photos an event may hold in total, across every gallery. */
  maxPhotosPerEvent:      number | null
  /** Files an organizer may queue or scan for duplicates in one request. */
  maxUploadBatchSize:     number
  /** Largest single stored rendition. Bounded by the storage layer's own ceiling. */
  maxUploadFileSizeBytes: number
  maxGalleriesPerEvent:   number
  maxAlbumsPerGallery:    number
}

/** Behavioural defaults a workspace inherits when it has not chosen its own. */
export interface MediaDefaultsConfig {
  defaultCompressionProfileId: string
  generateThumbnail:      boolean
  generateMedium:         boolean
  keepOriginal:           boolean
  defaultVisibility:      'PUBLIC' | 'SIGNED_URL'
  /** Seconds a signed media URL stays valid. */
  signedUrlExpirySeconds: number
  /** Master switch for /events/{slug}/gallery. Off ⇒ no event has a public gallery. */
  publicGalleryEnabled:   boolean
}

/**
 * MC-01 · Media Credits policy.
 *
 * Attached to `MediaStudioConfig` — the SECTION — and deliberately NOT to
 * `MediaOverridableConfig`.
 *
 * WHY NOT the overridable union: `mergeMediaLayers` builds its result by looping
 * `OVERRIDABLE_KEYS`. Widening the union without widening that array would make the
 * resolver's RETURN TYPE promise fields it never copies — present to the compiler, absent at
 * runtime. Credits are therefore GLOBAL-ONLY in MC-01, and `resolveMediaConfig` and
 * `mergeMediaLayers` are untouched, exactly as the sprint requires.
 *
 * NOTE FOR MC-02: `OVERRIDABLE_KEYS` in mediaLimitLayers.ts is also the ORGANIZER-writable
 * set (app/api/organizer/media-studio/overrides/route.ts). Business rule 8 forbids
 * organizers changing pricing, so the pricing keys below must NOT be added to that array
 * without a second, narrower allow-list. MC-01 therefore adds them to the config TYPE and
 * to validation, but deliberately NOT to OVERRIDABLE_KEYS.
 */
export interface MediaCreditsConfig {
  /** Master switch. FALSE ⇒ credits are inert and the upload path is untouched. */
  creditsEnabled:       boolean
  /** Credits charged per stored photo. */
  creditsPerPhoto:      number
  /** Price of one credit, in paise. */
  creditUnitPricePaise: number
  refundsEnabled:       boolean
  /** Days after purchase within which a refund may be requested. */
  refundWindowDays:     number
  /** Smallest purchasable quantity. */
  minCreditPurchase:    number

  // ─── MC-05 · Refund service charge ────────────────────────────────────────
  // What the platform keeps when a purchase is refunded. Admin-only, like every other
  // pricing key: an organizer must not be able to reduce the charge on their own refund.
  /** How the charge is computed. `percent_plus_fixed` applies both. */
  refundServiceChargeMethod:     'percent' | 'fixed' | 'percent_plus_fixed'
  /** Whole percent of the purchase amount. Ignored when the method is `fixed`. */
  refundServiceChargePercent:    number
  /** Flat paise. Ignored when the method is `percent`. */
  refundServiceChargeFixedPaise: number
  /** A refund returning less than this is refused as not worth processing. */
  minRefundablePaise:            number

  // ─── MC-11 · Refund policy ────────────────────────────────────────────────
  // Every threshold the refund engine applies now lives here. Nothing about HOW a refund is
  // computed changed — these bound WHICH requests are accepted.
  //
  // Three rules the brief asked to make configurable are deliberately absent, because each
  // would remove a financial invariant rather than tune one:
  //   • partial refunds       — the ledger does not attribute consumption to a purchase lot,
  //                             so a part-refund price is unknowable without a second
  //                             counting system (see refundService's header).
  //   • unused-credits-only   — turning it off would refund credits already spent.
  //   • admin-approval-always — turning it off would pay out with no human decision.
  // They are fixed policy and the config editor states them as such.
  /**
   * Smallest purchase, in CREDITS, that may be refunded at all. 0 disables the check.
   *
   * Separate from `minRefundablePaise`: that one bounds the money returned, this one bounds
   * the size of the purchase. A 5-credit purchase can be worth refunding at ₹100/credit and
   * not worth it at ₹1/credit, and an operator should be able to say so in either unit.
   */
  minRefundCredits:              number
  /** Largest refund one request may return, in paise. 0 means no ceiling. */
  maxRefundPerRequestPaise:      number
  /**
   * Days a `requested` refund may sit before the sweep rejects it. 0 disables auto-rejection.
   *
   * Rejection touches no wallet and no ledger — it is the one refund transition that moves no
   * money — so an automatic one cannot cost anybody anything.
   */
  refundAutoRejectDays:          number
  /** Whether the organizer must give a reason. */
  refundReasonRequired:          boolean
  /** Whether an admin must write a note when approving or rejecting. */
  refundNoteRequired:            boolean
}

/** Anything a licence tier or a single event may override. */
export type MediaOverridableConfig = MediaLimitsConfig & MediaDefaultsConfig

/**
 * The Media Studio section.
 *
 * `tierLimits` is the LICENCE layer. It is keyed by the V2 licence tiers
 * (free/starter/professional/business/enterprise) and holds DELTAS — an absent key means
 * "inherit the global value", exactly like `licensing.tierOverridesV2`.
 *
 * Deliberately NOT stored on the licence catalog: `EventLicenseDefinitionV2.limits` is a
 * frozen shape, and putting media limits there would mean editing the licensing model to
 * change a photo cap. Keeping them here means the licence system is only ever READ.
 */
export interface MediaStudioConfig extends MediaOverridableConfig, MediaCreditsConfig {
  tierLimits: Partial<Record<EventLicenseTierV2, Partial<MediaOverridableConfig>>>

  /**
   * RD-MS-CLOSURE-01 · platform master switch for photo branding.
   *
   * GLOBAL ONLY, and deliberately NOT in `MediaOverridableConfig`. Every other branding
   * decision already belongs to the organizer — which artwork, whether it is enabled for
   * their event, when to remove it. This is the platform's, and an organizer being able to
   * override a platform kill switch would make it not a kill switch.
   *
   * Off means: no new branding is applied at import, and the Branding page says why. Photos
   * already imported are UNAFFECTED — their overlay is baked into the stored bytes and there
   * is nothing to switch off. That is the honest behaviour, and the copy says so rather than
   * implying existing photos change.
   */
  brandingEnabled: boolean
}

/**
 * payments — which gateway NEW payment orders are created with.
 *
 * ═══ WHY THIS IS ITS OWN SECTION ═════════════════════════════════════════════
 * Two gateway-ish settings already existed and neither means this:
 *   · `fees.gatewayProvider` sits among gatewayFeeType/Min/Max — it describes the FEE
 *     SCHEDULE being modelled, not where an attendee's money is sent;
 *   · `pricing.gateway.provider` is hard-validated to 'razorpay' and its own header says
 *     nothing consumes it.
 * Overloading either would conflate fee modelling with payment ROUTING, and they would then
 * be free to disagree with each other.
 *
 * ROUTING ONLY. It selects the gateway for orders that do not exist yet. It is never
 * consulted to decide what an EXISTING payment was taken through — that is the provider
 * persisted on the payment intent, and nothing here may override it.
 */
export interface PaymentsConfig {
  /**
   * The gateway new orders are created with. Razorpay is the default and the safe value:
   * an absent, unreadable or invalid setting resolves to it.
   *
   * Selecting 'cashfree' is NOT sufficient to reach Cashfree — the provider gates
   * (`isCashfreeEnabled`) still apply, so an unconfigured or unactivated environment
   * continues on Razorpay rather than failing every payment.
   */
  activeProvider: 'razorpay' | 'cashfree'
}

export interface BusinessConfigSections {
  mediaStudio:   MediaStudioConfig
  licensing:     LicensingConfig
  communication: CommunicationConfig
  wallet:        WalletConfig
  fees:          FeesConfig
  payments:      PaymentsConfig
  settlements:   SettlementsConfig
  branding:      BrandingConfig
  featureFlags:  FeatureFlagsConfig
  integrations:  IntegrationsConfig
  security:      SecurityConfig
}

export type BusinessConfigSectionKey = keyof BusinessConfigSections

/** Versioning + audit metadata stored alongside the sections in the config doc. */
export interface BusinessConfigMeta {
  version:   number         // bumped on every committed update
  updatedAt: string | null  // ISO 8601
  updatedBy: string | null  // actor uid
}

/** The persisted Firestore document shape: sections + meta. */
export interface StoredBusinessConfig extends BusinessConfigSections {
  _meta: BusinessConfigMeta
}

export const CONFIG_SECTION_KEYS: BusinessConfigSectionKey[] = [
  'licensing', 'communication', 'wallet', 'fees', 'payments', 'settlements',
  'branding', 'featureFlags', 'integrations', 'security', 'mediaStudio',
]

// ─── Code defaults (faithful to current in-code constants) ──────────────────────
//
// Sourced from: lib/communications/pricing.ts (email 0 / sms 25 / whatsapp 50),
// app/api/organizer/wallet/topup (min 100 / max 10_000_000), lib/fees/config.ts
// (gst 18), lib/settlements/releaseFunds.ts (48h / 500 / 2000), lib/env.ts +
// lib/calendar/ics.ts (RegisterDesk / registerdesk.in / Asia/Kolkata), lib/otp +
// lib/session (OTP + idle-timeout), lib/whatsapp/config.ts (meta v21.0).

export const BUSINESS_CONFIG_DEFAULTS: BusinessConfigSections = {
  licensing: {
    defaultCurrency:  'INR',
    purchasesEnabled: true,
    tierOverrides:    {},   // no overrides → tier definitions come from eventLicense.ts
    tierOverridesV2:  {},   // RD-LICENSE-01B — no V2 overrides → V2 defs come from eventLicense.ts
    coupons: {
      enabled:               false,   // OFF by default — coupons are an opt-in enhancement
      maxPercentageDiscount: 100,
      maxFixedDiscountPaise: 0,       // 0 = no cap
      allowFreeLicense:      true,
      allowStacking:         false,   // reserved — stacking not supported in S2
      allowFreeOrder:        false,   // RD-COUPON-COMBINED (D9) — ₹0 combined-coupon orders: OFF by default
    },
    // RD-CAPACITY-01 — capacity-based commercial defaults (100 free · ₹1.50/registration ·
    // 18% GST · 2.5% attendee fee · 1% decrease charge · 200,000 ceiling).
    commercial: { ...DEFAULT_COMMERCIAL_TERMS },
    // 2026-11-02 (owner) — the launch offer: ₹2 regular, struck through above the ₹1.50 charged.
    // DISPLAY ONLY. A Super Admin may change it; 0 (or any value not above the rate) hides the offer.
    regularActivationRatePaise: 200,
    // RD-EVENT-COMMERCE-02 — every prepaid service UNCONFIGURED (not for sale) by default.
    serviceAllowances: {
      whatsapp:     { ...DEFAULT_SERVICE_ALLOWANCES.whatsapp,     presets: [] },
      certificates: { ...DEFAULT_SERVICE_ALLOWANCES.certificates, presets: [] },
      media:        { ...DEFAULT_SERVICE_ALLOWANCES.media,        presets: [] },
      // RD-PRINT-BILL-P1 — registered, NOT for sale (disabled; catalog-only, see serviceAllowances.ts).
      print_badges: { ...DEFAULT_SERVICE_ALLOWANCES.print_badges, presets: [] },
    },
    // RD-PRINT-BILL-P2 — paid badge generation OFF (badges are free) until released.
    printBadgeBilling: { ...DEFAULT_PRINT_BADGE_BILLING },
    // RD-PRINT-P8 (W5) — the pilot: enforced, nobody listed.
    printBadgePilot: { ...DEFAULT_PRINT_BADGE_PILOT, organizerUids: [] },
  },
  communication: {
    email: {
      enabled: true, provider: 'ses', fromName: 'RegisterDesk', replyTo: '',
      dailyLimit: 0, hourlyLimit: 0, freeForAllLicenses: true,
      sesRegion: 'us-east-1', sesSender: '', sesReplyTo: '',
      displayName: 'Email', description: 'Transactional & broadcast emails — free on every license.',
      billingMode: 'free', pricePaise: 0, freeAllowance: 0, walletBilling: false,
    },
    whatsapp: {
      enabled: true, provider: 'meta',
      freeOrganizerNotifications: true, walletChargeAttendeeNotifications: true,
      defaultLanguage: 'en_US', apiVersion: 'v21.0', dailyLimit: 0, hourlyLimit: 0,
      displayName: 'WhatsApp', description: 'Meta WhatsApp messages — wallet-billed per message.',
      billingMode: 'wallet', pricePaise: 50, freeAllowance: 0, walletBilling: true,
    },
    sms: {
      enabled: false, provider: 'none', dailyLimit: 0, hourlyLimit: 0,
      displayName: 'SMS', description: 'SMS messages — wallet-billed per message.',
      billingMode: 'wallet', pricePaise: 25, freeAllowance: 0, walletBilling: true,
    },
    certificates: {
      enabled: true, provider: 'registerdesk',
      displayName: 'Certificates', description: 'Generated certificates — wallet-billed per certificate.',
      billingMode: 'wallet', pricePaise: 200, freeAllowance: 0, walletBilling: true,
    },
    general: {
      retryEnabled: true, retryCount: 3, queueEnabled: true, communicationLogEnabled: true,
    },
  },
  wallet: {
    enabled:                     true,
    currency:                    'INR',
    precision:                   2,
    minimumTopupPaise:           100,          // ₹1
    maximumTopupPaise:           10_000_000,    // ₹1,00,000
    lowBalanceThresholdPaise:    10_000,        // ₹100
    minimumRequiredBalancePaise: 0,
    allowNegativeBalance:        false,
    allowWalletPayments:         true,
    allowWalletRefunds:          true,
    autoCreateWallet:            true,
    showLowBalanceWarning:       true,
    // Mode + presentation — 'wallet_first' preserves current license-purchase split.
    mode:                        'wallet_first',
    displayName:                 'Wallet',
    description:                 '',
    // Balance policy — all no-op at defaults (uncapped, not frozen, auto-deduct on).
    maximumBalancePaise:         0,
    frozen:                      false,
    autoDeductEnabled:           true,
    // Auto top-up — reserved / disabled by default.
    autoTopupEnabled:            false,
    autoTopupThresholdPaise:     0,
    autoTopupAmountPaise:        0,
    // Wallet expiry — reserved / disabled by default.
    walletExpiryEnabled:         false,
    walletExpiryDays:            0,
    // Refund routing — wallet-paid funds return to the wallet (current behaviour).
    refundDestination:           'wallet',
    // RD-RRW — the window new events receive (24 h = today's rule; a stored config without it resolves here).
    serviceRefundWindowHours:    REFUND_WINDOW_HOURS,
    // Future metadata bucket.
    metadata:                    {},
  },
  fees: {
    platformFeePercent:      null,   // null → paid tickets use licensing.commercial.attendeeTransactionFeePercent (lib/fees/resolveFeeConfig); the tier matrix is only a last-resort fallback
    gstPercent:              18,
    gatewayFeeEnabled:       true,
    gatewayFeePercent:       2.0,     // 200 bps — matches lib/fees/config.ts
    convenienceFeeEnabled:   false,
    convenienceFeePercent:   0,
    allowOrganizerAbsorbFee: true,
    allowAttendeeAbsorbFee:  true,
    refundProcessingFee:     0,
    donationPlatformFee:     null,    // inherit the per-tier matrix donation rate
    currency:                'INR',
    roundingMode:            'round',
    // Platform fee completion — defaults preserve prior behaviour (enabled, percentage, uncapped).
    platformFeeEnabled:      true,
    platformFeeType:         'percentage',
    platformFeeFlatPaise:    0,
    platformFeeMinPaise:     0,
    platformFeeMaxPaise:     0,
    platformFeeDisplayName:  'Platform Fee',
    platformFeeDescription:  '',
    // Gateway fee completion.
    gatewayFeeType:          'percentage',
    gatewayFeeFlatPaise:     0,
    gatewayProvider:         'razorpay',
    gatewayFeeMinPaise:      0,
    gatewayFeeMaxPaise:      0,
    gatewayFeeDescription:   '',
    // GST completion — enabled + exclusive (added on top) matches current behaviour.
    gstEnabled:              true,
    gstInclusive:            false,
    gstDescription:          '',
    // Fee collection — attendee pays by default (matches the wizard's default model).
    feeCollectionMethod:     'attendee',
    feeCollectionDescription: '',
  },
  // Razorpay is the code default, and the default is the safe one: an environment with no
  // stored config, an unreadable document or a corrupted value all resolve to the gateway
  // that is in production today.
  payments: {
    activeProvider: 'razorpay',
  },
  settlements: {
    enabled:                      true,
    holdHours:                    48,
    // RD-FIN-AUTOREL — FAIL-CLOSED. This default is what a MISSING config document, an UNREADABLE one (read
    // error), a missing settlements section / field, or an INVALID settlements section resolves to
    // (resolveSection falls back to code defaults; settlements is not groupwise). None of those may switch the
    // hourly release cron on: automatic release runs only when autoRelease: true is STORED and valid.
    // The manual Super Admin release never reads this flag and is unaffected.
    autoRelease:                  false,
    manualApprovalRequired:       false,
    minimumSettlementAmountPaise: 0,
    maximumSettlementAmountPaise: 0,
    maximumDailySettlements:      0,
    maximumSettlementsPerRun:     2000,
    allowPartialSettlement:       true,
    allowWeekendSettlement:       true,
    allowHolidaySettlement:       true,
    currency:                     'INR',
    // Presentation + mode — 'manual' schedule / 'automatic' mode preserve behaviour.
    displayName:                  'Settlements',
    description:                  '',
    schedule:                     'manual',
    mode:                         'automatic',
    frozen:                       false,
    // Fee / tax on settlement — none charged today (reserved).
    settlementFeePercent:         0,
    settlementFeeFlatPaise:       0,
    settlementTaxPercent:         0,
    // Retry policy — reserved (the release cron already retries hourly).
    retryEnabled:                 true,
    retryMaxAttempts:             3,
    // Settlement window — full day (no restriction); reserved.
    settlementWindowStartHour:    0,
    settlementWindowEndHour:      24,
    // Refund / chargeback routing — reserved / future-ready.
    refundHandling:               'deduct_from_balance',
    chargebackHandling:           'manual',
    // Future metadata bucket.
    metadata:                     {},
  },
  branding: {
    platformName:    'RegisterDesk',
    // RD-SEO-8E · SEO-34 — the SAME tagline the visible brand lockup prints (BrandLockup BRAND_TAGLINE), for
    // structured data. It was "The Event Operations Platform", a second slogan no page showed.
    platformTagline: 'Create. Connect. Celebrate.',
    // RD-LAUNCH-03 — the registered operating entity. RegisterDesk stays the public
    // product brand everywhere; this is the legal person behind it, and is the ONE
    // source for every ownership statement (see lib/marketing/ownership.ts).
    legalName:       'VARDHINI PRIME ENTERPRISES',
    supportEmail:    'support@registerdesk.in',
    supportPhone:    '',
    // Env seeds the default deployment URL (NEXT_PUBLIC_* are inlined at build);
    // a stored config override wins at runtime. One source of truth for the base URL.
    // RD-SEO-8F.1 · SEO-12 — the ONE public base URL (lib/seo/canonicalBase). It no longer falls back to NEXT_PUBLIC_APP_URL,
    // the deployment's own origin (a preview or localhost), which made canonicals disagree when NEXT_PUBLIC_BASE_URL was unset.
    // A stored runtime override of this field is no longer read by any canonical / sitemap / robots / JSON-LD path.
    baseUrl:         PUBLIC_BASE_URL,
    logoUrl:         '/logo/RegisterDesk-Mark.png',   // 2026-11-28 rebrand: the gradient RD ticket (was the R monogram SVG)
    // RD-SEO-8D · SEO-35 — a JPEG under 300 KB: WhatsApp drops link-preview images above roughly
    // 300 KB. 2026-11-29 — the RD ticket artwork, 1200×630 (SITE.ogImage). The old R-monogram
    // public/og-image.png is retired (owner decision) and no longer served.
    ogImageUrl:      '/og-image.jpg',
    defaultFromName: 'RegisterDesk',
    defaultReplyTo:  '',
    defaultCountry:  'IN',
    defaultTimezone: 'Asia/Kolkata',
    defaultCurrency: 'INR',
    defaultLocale:   'en-IN',
  },
  featureFlags: {
    earlyBird: true, coupons: true, donations: true, certificates: true,
    crm: true, broadcast: true, customDomains: true, whiteLabel: true,
    publicApi: true, sms: true, whatsapp: true, pushNotifications: true,
    analytics: true, marketing: true, betaFeatures: true, aiAssistant: true,
    whatsappInbox: false,
    organizerOnboardingReminders: false,
    teamMembersV2: false,
    whatsappTicketQr: false,
    brandedTickets: false,
    whatsappCertificateV3: false,
  },
  integrations: {
    paymentGateway:   'razorpay',
    whatsappProvider: 'meta',
    // Env seeds the default (server); a stored config override wins at runtime.
    // One source of truth for the Meta API version (was quadruplicated).
    metaApiVersion:   process.env.META_API_VERSION || 'v21.0',
    metaApiTimeoutMs: 10_000,
    emailProvider:    'ses',
    whatsappTemplateReviewMode: 'manual',
    // RD-WA-MARKETING-01 — organizer MARKETING templates are off until a Super Admin turns them on.
    whatsappMarketingTemplatesEnabled: false,
  },
  // RD-MEDIA-08 — faithful to the constants these replaced, so adding the section changed
  // no behaviour: 50 MB (platform-storage event-photo-original), 2000 (the duplicate-scan
  // cap), 200/200 (the gallery and album list caps), and DEFAULT_MEDIA_SETTINGS.
  mediaStudio: {
    maxPhotosPerEvent:      500,
    maxUploadBatchSize:     2_000,
    maxUploadFileSizeBytes: 50 * 1024 * 1024,
    maxGalleriesPerEvent:   200,
    maxAlbumsPerGallery:    200,
    defaultCompressionProfileId: 'balanced',
    generateThumbnail:      true,
    generateMedium:         true,
    keepOriginal:           true,
    defaultVisibility:      'PUBLIC',
    signedUrlExpirySeconds: 900,
    publicGalleryEnabled:   true,
    // Every tier is listed EXPLICITLY, even where it equals the global value, so a Super
    // Admin editing one tier never has to reason about which ones are inheriting.
    // RD-MS-CLOSURE-01 — photo branding. ON by default, because it is a shipped feature
    // organizers already use; this exists to be turned OFF during an incident.
    brandingEnabled:      true,
    // MC-01 — Media Credits. `creditsEnabled: false` is the fail-safe: with it off, no
    // credit code is reachable and Media Studio behaves exactly as it did before MC-01.
    // The two prices are PLACEHOLDERS pending a business decision (see the MC-01 report).
    creditsEnabled:       false,
    creditsPerPhoto:      1,
    creditUnitPricePaise: 100,
    refundsEnabled:       false,
    refundWindowDays:     30,
    minCreditPurchase:    1,
    // MC-05 — PLACEHOLDERS pending a business decision, same status as creditUnitPricePaise.
    // 10% is a plausible payment-processing recovery, not an approved number.
    refundServiceChargeMethod:     'percent',
    refundServiceChargePercent:    10,
    refundServiceChargeFixedPaise: 0,
    minRefundablePaise:            100,   // ₹1
    // MC-11 · Defaults chosen to change NOTHING about today's behaviour: every threshold is
    // off, and the two booleans match what the code already hardcoded.
    minRefundCredits:              0,      // no minimum
    maxRefundPerRequestPaise:      0,      // no ceiling
    refundAutoRejectDays:          0,      // never auto-reject
    refundReasonRequired:          true,   // matches the existing hardcoded check
    refundNoteRequired:            false,  // matches today: the admin note is optional
    tierLimits: {
      free:         { maxPhotosPerEvent: 50 },
      starter:      { maxPhotosPerEvent: 500 },
      professional: { maxPhotosPerEvent: 2_000 },
      business:     { maxPhotosPerEvent: 3_000 },
      enterprise:   { maxPhotosPerEvent: 5_000 },
    },
  } satisfies MediaStudioConfig,

  security: {
    otpDigits:                 6,
    otpTtlSeconds:             600,
    otpMaxAttempts:            5,
    otpResendWaitSeconds:      60,
    otpMaxSendsPerHour:        5,
    sessionIdleTimeoutMinutes: 60,
    sessionWarnBeforeMinutes:  5,
    ticketLookupEventPhoneBasePerHour:     300,
    ticketLookupEventPhonePerRegistration: 0.1,
  },
}

// ─── Validation ─────────────────────────────────────────────────────────────────

export interface ConfigValidationResult {
  valid:  boolean
  errors: string[]
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'
const isStr  = (v: unknown): v is string  => typeof v === 'string' && v.length > 0
const isInt  = (v: unknown): v is number  => typeof v === 'number' && Number.isInteger(v)
const isNonNegInt = (v: unknown): v is number => isInt(v) && v >= 0

function collect(checks: Array<[boolean, string]>): ConfigValidationResult {
  const errors = checks.filter(([pass]) => !pass).map(([, msg]) => msg)
  return { valid: errors.length === 0, errors }
}

const isNumOrNullNonNeg = (v: unknown): boolean =>
  v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0)

function validateTierOverride(tier: string, o: unknown, errors: string[]): void {
  const p = `licensing.tierOverrides.${tier}`
  if (!isEventLicenseTier(tier)) { errors.push(`licensing.tierOverrides has unknown tier '${tier}'`); return }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) { errors.push(`${p} must be an object`); return }
  const ov = o as Record<string, unknown>
  if ('name' in ov && !isStr(ov.name)) errors.push(`${p}.name must be a non-empty string`)
  if ('licensePricePaise' in ov && !isNonNegInt(ov.licensePricePaise)) errors.push(`${p}.licensePricePaise must be a non-negative integer`)
  if ('transactionFeePercent' in ov && !(typeof ov.transactionFeePercent === 'number' && ov.transactionFeePercent >= 0 && ov.transactionFeePercent <= 100)) errors.push(`${p}.transactionFeePercent must be 0..100`)
  if ('transactionFeeCapPaise' in ov && !isNonNegInt(ov.transactionFeeCapPaise)) errors.push(`${p}.transactionFeeCapPaise must be a non-negative integer`)
  for (const k of ['maxRegistrations', 'maxTeamMembers', 'maxBroadcastRecipients'] as const) {
    if (k in ov && !isNumOrNullNonNeg(ov[k])) errors.push(`${p}.${k} must be a non-negative number or null (unlimited)`)
  }
  if ('features' in ov) {
    const f = ov.features
    if (typeof f !== 'object' || f === null || Array.isArray(f) || Object.values(f).some(x => typeof x !== 'boolean')) {
      errors.push(`${p}.features must be a map of booleans`)
    }
  }
  if ('featureList' in ov && !(Array.isArray(ov.featureList) && ov.featureList.every(s => typeof s === 'string'))) {
    errors.push(`${p}.featureList must be an array of strings`)
  }
}

/**
 * RD-LICENSE-01B — validate a V2 per-tier override. Keyed by V2 tiers; supports the
 * regular/offer split (offer must not exceed regular). Additive: only invoked when the
 * optional `tierOverridesV2` map is present, so existing config docs are unaffected.
 */
function validateTierOverrideV2(tier: string, o: unknown, errors: string[]): void {
  const p = `licensing.tierOverridesV2.${tier}`
  if (!isEventLicenseTierV2(tier)) { errors.push(`licensing.tierOverridesV2 has unknown V2 tier '${tier}'`); return }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) { errors.push(`${p} must be an object`); return }
  const ov = o as Record<string, unknown>
  if ('name' in ov && !isStr(ov.name)) errors.push(`${p}.name must be a non-empty string`)
  for (const k of ['licensePricePaise', 'regularPricePaise', 'offerPricePaise', 'transactionFeeCapPaise'] as const) {
    if (k in ov && !isNonNegInt(ov[k])) errors.push(`${p}.${k} must be a non-negative integer`)
  }
  if ('transactionFeePercent' in ov && !(typeof ov.transactionFeePercent === 'number' && ov.transactionFeePercent >= 0 && ov.transactionFeePercent <= 100)) errors.push(`${p}.transactionFeePercent must be 0..100`)
  if (isInt(ov.regularPricePaise) && isInt(ov.offerPricePaise) && (ov.offerPricePaise as number) > (ov.regularPricePaise as number)) {
    errors.push(`${p}.offerPricePaise cannot exceed regularPricePaise`)
  }
  for (const k of ['maxRegistrations', 'maxTeamMembers', 'maxBroadcastRecipients'] as const) {
    if (k in ov && !isNumOrNullNonNeg(ov[k])) errors.push(`${p}.${k} must be a non-negative number or null (unlimited)`)
  }
  if ('features' in ov) {
    const f = ov.features
    if (typeof f !== 'object' || f === null || Array.isArray(f) || Object.values(f).some(x => typeof x !== 'boolean')) {
      errors.push(`${p}.features must be a map of booleans`)
    }
  }
  if ('featureList' in ov && !(Array.isArray(ov.featureList) && ov.featureList.every(s => typeof s === 'string'))) {
    errors.push(`${p}.featureList must be an array of strings`)
  }
}

function validateLicensing(v: unknown): ConfigValidationResult {
  const c = v as Partial<LicensingConfig>
  const errors: string[] = []
  if (!isStr(c?.defaultCurrency))   errors.push('licensing.defaultCurrency must be a non-empty string')
  if (!isBool(c?.purchasesEnabled)) errors.push('licensing.purchasesEnabled must be a boolean')
  const overrides = c?.tierOverrides
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides)) {
    errors.push('licensing.tierOverrides must be an object map')
  } else {
    for (const [tier, o] of Object.entries(overrides)) validateTierOverride(tier, o, errors)
  }
  // Additive: only validate V2 overrides when the optional map is present.
  const overridesV2 = c?.tierOverridesV2
  if (overridesV2 !== undefined) {
    if (typeof overridesV2 !== 'object' || overridesV2 === null || Array.isArray(overridesV2)) {
      errors.push('licensing.tierOverridesV2 must be an object map')
    } else {
      for (const [tier, o] of Object.entries(overridesV2)) validateTierOverrideV2(tier, o, errors)
    }
  }
  const cp = c?.coupons as Partial<LicenseCouponsConfig> | undefined
  if (typeof cp !== 'object' || cp === null || Array.isArray(cp)) {
    errors.push('licensing.coupons must be an object')
  } else {
    if (!isBool(cp.enabled)) errors.push('licensing.coupons.enabled must be a boolean')
    if (!(typeof cp.maxPercentageDiscount === 'number' && cp.maxPercentageDiscount >= 0 && cp.maxPercentageDiscount <= 100)) errors.push('licensing.coupons.maxPercentageDiscount must be 0..100')
    if (!isNonNegInt(cp.maxFixedDiscountPaise)) errors.push('licensing.coupons.maxFixedDiscountPaise must be a non-negative integer')
    if (!isBool(cp.allowFreeLicense)) errors.push('licensing.coupons.allowFreeLicense must be a boolean')
    if (!isBool(cp.allowStacking)) errors.push('licensing.coupons.allowStacking must be a boolean')
    if (cp.allowFreeOrder !== undefined && !isBool(cp.allowFreeOrder)) errors.push('licensing.coupons.allowFreeOrder must be a boolean')
  }
  // RD-CAPACITY-01 — the capacity commercial defaults. Validated by the shared validator
  // that also guards the per-event override, so global and per-event terms can never
  // disagree about what a legal value is.
  errors.push(...validateCommercialTerms(c?.commercial, 'licensing.commercial'))
  // Additive: only validated when present, so existing config docs stay valid.
  // RD-PRINT-BILL-P2 — catalog-only services (print_badges) are EXCLUDED here: an invalid stored
  // one must never revert the whole serviceAllowances group (the live WhatsApp/certificate/photo
  // prices) to defaults, nor block unrelated licensing saves. They are validated per service — the
  // catalog resolver fails them closed, and the Business Configuration route refuses an invalid
  // CHANGE to one (lib/licensing/printBadgeSettings.ts).
  if (c?.serviceAllowances !== undefined) errors.push(...validateServiceAllowances(c.serviceAllowances, 'licensing.serviceAllowances', { catalogOnly: 'exclude' }))
  // RD-PRINT-BILL-P2 — additive: validated only when present.
  if (c?.printBadgeBilling !== undefined) errors.push(...validatePrintBadgeBilling(c.printBadgeBilling))
  // RD-PRINT-P8 (W5) — additive: validated only when present.
  if (c?.printBadgePilot !== undefined) errors.push(...validatePrintBadgePilot(c.printBadgePilot))
  // Additive and display-only: validated only when present. Whether it EXCEEDS the live rate is
  // decided where it is shown, so a stale value can only hide the offer — never block a save.
  if (c?.regularActivationRatePaise !== undefined && !isNonNegInt(c.regularActivationRatePaise)) {
    errors.push('licensing.regularActivationRatePaise must be a non-negative integer number of paise')
  }
  return { valid: errors.length === 0, errors }
}

const BILLING_MODES: CommunicationBillingMode[] = ['free', 'wallet', 'settlement']
// Shared commercial-field checks every channel exposes (GA-3 S4A).
function channelChecks(ch: string, x: Partial<ChannelCommercialFields> | undefined): Array<[boolean, string]> {
  return [
    [isStr(x?.displayName), `communication.${ch}.displayName must be a non-empty string`],
    [typeof x?.description === 'string', `communication.${ch}.description must be a string`],
    [typeof x?.billingMode === 'string' && (BILLING_MODES as string[]).includes(x.billingMode), `communication.${ch}.billingMode must be one of ${BILLING_MODES.join(' | ')}`],
    [isNonNegInt(x?.pricePaise), `communication.${ch}.pricePaise must be a non-negative integer`],
    [isNonNegInt(x?.freeAllowance), `communication.${ch}.freeAllowance must be a non-negative integer`],
    [isBool(x?.walletBilling), `communication.${ch}.walletBilling must be a boolean`],
  ]
}

// Exported (RD-COMMS-01 Phase 3) so the communication configuration resolver can reuse the
// SAME validator when merging organizer/event override layers — no duplicated validation.
export function validateCommunication(v: unknown): ConfigValidationResult {
  const c = (typeof v === 'object' && v !== null ? v : {}) as Partial<CommunicationConfig>
  const e = c.email        as Partial<EmailCommunicationConfig>       | undefined
  const w = c.whatsapp     as Partial<WhatsappCommunicationConfig>    | undefined
  const s = c.sms          as Partial<SmsCommunicationConfig>         | undefined
  const cert = c.certificates as Partial<CertificateCommunicationConfig> | undefined
  const g = c.general      as Partial<GeneralCommunicationConfig>     | undefined
  return collect([
    // email
    [isBool(e?.enabled), 'communication.email.enabled must be a boolean'],
    [isStr(e?.provider), 'communication.email.provider must be a non-empty string'],
    [isStr(e?.fromName), 'communication.email.fromName must be a non-empty string'],
    [typeof e?.replyTo === 'string', 'communication.email.replyTo must be a string'],
    [isNonNegInt(e?.dailyLimit), 'communication.email.dailyLimit must be a non-negative integer'],
    [isNonNegInt(e?.hourlyLimit), 'communication.email.hourlyLimit must be a non-negative integer'],
    [isBool(e?.freeForAllLicenses), 'communication.email.freeForAllLicenses must be a boolean'],
    [isStr(e?.sesRegion), 'communication.email.sesRegion must be a non-empty string'],
    [typeof e?.sesSender === 'string', 'communication.email.sesSender must be a string'],
    [typeof e?.sesReplyTo === 'string', 'communication.email.sesReplyTo must be a string'],
    ...channelChecks('email', e),
    // whatsapp
    [isBool(w?.enabled), 'communication.whatsapp.enabled must be a boolean'],
    [isStr(w?.provider), 'communication.whatsapp.provider must be a non-empty string'],
    [isBool(w?.freeOrganizerNotifications), 'communication.whatsapp.freeOrganizerNotifications must be a boolean'],
    [isBool(w?.walletChargeAttendeeNotifications), 'communication.whatsapp.walletChargeAttendeeNotifications must be a boolean'],
    [isStr(w?.defaultLanguage), 'communication.whatsapp.defaultLanguage must be a non-empty string'],
    [isStr(w?.apiVersion), 'communication.whatsapp.apiVersion must be a non-empty string'],
    [isNonNegInt(w?.dailyLimit), 'communication.whatsapp.dailyLimit must be a non-negative integer'],
    [isNonNegInt(w?.hourlyLimit), 'communication.whatsapp.hourlyLimit must be a non-negative integer'],
    ...channelChecks('whatsapp', w),
    // sms
    [isBool(s?.enabled), 'communication.sms.enabled must be a boolean'],
    [isStr(s?.provider), 'communication.sms.provider must be a non-empty string'],
    [isNonNegInt(s?.dailyLimit), 'communication.sms.dailyLimit must be a non-negative integer'],
    [isNonNegInt(s?.hourlyLimit), 'communication.sms.hourlyLimit must be a non-negative integer'],
    ...channelChecks('sms', s),
    // certificates
    [isBool(cert?.enabled), 'communication.certificates.enabled must be a boolean'],
    [isStr(cert?.provider), 'communication.certificates.provider must be a non-empty string'],
    ...channelChecks('certificates', cert),
    // general
    [isBool(g?.retryEnabled), 'communication.general.retryEnabled must be a boolean'],
    [isNonNegInt(g?.retryCount), 'communication.general.retryCount must be a non-negative integer'],
    [isBool(g?.queueEnabled), 'communication.general.queueEnabled must be a boolean'],
    [isBool(g?.communicationLogEnabled), 'communication.general.communicationLogEnabled must be a boolean'],
  ])
}

function validateWallet(v: unknown): ConfigValidationResult {
  const c = v as Partial<WalletConfig>
  const minOk = isNonNegInt(c?.minimumTopupPaise)
  const maxOk = isNonNegInt(c?.maximumTopupPaise)
  return collect([
    [isBool(c?.enabled), 'wallet.enabled must be a boolean'],
    [isStr(c?.currency), 'wallet.currency must be a non-empty string'],
    [isNonNegInt(c?.precision), 'wallet.precision must be a non-negative integer'],
    [minOk, 'wallet.minimumTopupPaise must be a non-negative integer'],
    [maxOk, 'wallet.maximumTopupPaise must be a non-negative integer'],
    [minOk && maxOk ? (c!.minimumTopupPaise as number) <= (c!.maximumTopupPaise as number) : true, 'wallet.minimumTopupPaise must be <= maximumTopupPaise'],
    [isNonNegInt(c?.lowBalanceThresholdPaise), 'wallet.lowBalanceThresholdPaise must be a non-negative integer'],
    [isNonNegInt(c?.minimumRequiredBalancePaise), 'wallet.minimumRequiredBalancePaise must be a non-negative integer'],
    [isBool(c?.allowNegativeBalance), 'wallet.allowNegativeBalance must be a boolean'],
    [isBool(c?.allowWalletPayments), 'wallet.allowWalletPayments must be a boolean'],
    [isBool(c?.allowWalletRefunds), 'wallet.allowWalletRefunds must be a boolean'],
    [isBool(c?.autoCreateWallet), 'wallet.autoCreateWallet must be a boolean'],
    [isBool(c?.showLowBalanceWarning), 'wallet.showLowBalanceWarning must be a boolean'],
    // Mode + presentation (GA-3 S4C).
    [c?.mode === 'wallet_first' || c?.mode === 'wallet_only' || c?.mode === 'gateway_only' || c?.mode === 'hybrid' || c?.mode === 'manual', "wallet.mode must be one of 'wallet_first', 'wallet_only', 'gateway_only', 'hybrid', 'manual'"],
    [isStr(c?.displayName), 'wallet.displayName must be a non-empty string'],
    [typeof c?.description === 'string', 'wallet.description must be a string'],
    // Balance policy.
    [isNonNegInt(c?.maximumBalancePaise), 'wallet.maximumBalancePaise must be a non-negative integer (0 = uncapped)'],
    [isBool(c?.frozen), 'wallet.frozen must be a boolean'],
    [isBool(c?.autoDeductEnabled), 'wallet.autoDeductEnabled must be a boolean'],
    // Auto top-up (reserved).
    [isBool(c?.autoTopupEnabled), 'wallet.autoTopupEnabled must be a boolean'],
    [isNonNegInt(c?.autoTopupThresholdPaise), 'wallet.autoTopupThresholdPaise must be a non-negative integer'],
    [isNonNegInt(c?.autoTopupAmountPaise), 'wallet.autoTopupAmountPaise must be a non-negative integer'],
    // Wallet expiry (reserved).
    [isBool(c?.walletExpiryEnabled), 'wallet.walletExpiryEnabled must be a boolean'],
    [isNonNegInt(c?.walletExpiryDays), 'wallet.walletExpiryDays must be a non-negative integer (0 = never)'],
    // Refund routing.
    [c?.refundDestination === 'wallet' || c?.refundDestination === 'original' || c?.refundDestination === 'bank' || c?.refundDestination === 'mixed', "wallet.refundDestination must be one of 'wallet', 'original', 'bank', 'mixed'"],
    // RD-RRW — whole hours, 1–720 (the same range an event's own window is held to).
    [isValidRefundWindowHours(c?.serviceRefundWindowHours), `wallet.serviceRefundWindowHours must be a whole number of hours from ${REFUND_WINDOW_MIN_HOURS} to ${REFUND_WINDOW_MAX_HOURS}`],
    [typeof c?.metadata === 'object' && c?.metadata !== null && !Array.isArray(c?.metadata), 'wallet.metadata must be an object'],
  ])
}

function validateFees(v: unknown): ConfigValidationResult {
  const c = v as Partial<FeesConfig>
  const pct       = (x: unknown): boolean => typeof x === 'number' && x >= 0 && x <= 100
  const pctOrNull = (x: unknown): boolean => x === null || pct(x)
  return collect([
    [pctOrNull(c?.platformFeePercent), 'fees.platformFeePercent must be null or a number 0..100'],
    [pct(c?.gstPercent), 'fees.gstPercent must be a number 0..100'],
    [isBool(c?.gatewayFeeEnabled), 'fees.gatewayFeeEnabled must be a boolean'],
    [pct(c?.gatewayFeePercent), 'fees.gatewayFeePercent must be a number 0..100'],
    [isBool(c?.convenienceFeeEnabled), 'fees.convenienceFeeEnabled must be a boolean'],
    [pct(c?.convenienceFeePercent), 'fees.convenienceFeePercent must be a number 0..100'],
    [isBool(c?.allowOrganizerAbsorbFee), 'fees.allowOrganizerAbsorbFee must be a boolean'],
    [isBool(c?.allowAttendeeAbsorbFee), 'fees.allowAttendeeAbsorbFee must be a boolean'],
    [isNonNegInt(c?.refundProcessingFee), 'fees.refundProcessingFee must be a non-negative integer (paise)'],
    [pctOrNull(c?.donationPlatformFee), 'fees.donationPlatformFee must be null or a number 0..100'],
    [isStr(c?.currency), 'fees.currency must be a non-empty string'],
    [c?.roundingMode === 'round' || c?.roundingMode === 'floor' || c?.roundingMode === 'ceil', "fees.roundingMode must be 'round', 'floor', or 'ceil'"],
    // Platform fee completion.
    [isBool(c?.platformFeeEnabled), 'fees.platformFeeEnabled must be a boolean'],
    [c?.platformFeeType === 'percentage' || c?.platformFeeType === 'flat', "fees.platformFeeType must be 'percentage' or 'flat'"],
    [isNonNegInt(c?.platformFeeFlatPaise), 'fees.platformFeeFlatPaise must be a non-negative integer (paise)'],
    [isNonNegInt(c?.platformFeeMinPaise), 'fees.platformFeeMinPaise must be a non-negative integer (paise)'],
    [isNonNegInt(c?.platformFeeMaxPaise), 'fees.platformFeeMaxPaise must be a non-negative integer (paise)'],
    [isStr(c?.platformFeeDisplayName), 'fees.platformFeeDisplayName must be a non-empty string'],
    [typeof c?.platformFeeDescription === 'string', 'fees.platformFeeDescription must be a string'],
    // Gateway fee completion.
    [c?.gatewayFeeType === 'percentage' || c?.gatewayFeeType === 'flat', "fees.gatewayFeeType must be 'percentage' or 'flat'"],
    [isNonNegInt(c?.gatewayFeeFlatPaise), 'fees.gatewayFeeFlatPaise must be a non-negative integer (paise)'],
    [isStr(c?.gatewayProvider), 'fees.gatewayProvider must be a non-empty string'],
    [isNonNegInt(c?.gatewayFeeMinPaise), 'fees.gatewayFeeMinPaise must be a non-negative integer (paise)'],
    [isNonNegInt(c?.gatewayFeeMaxPaise), 'fees.gatewayFeeMaxPaise must be a non-negative integer (paise)'],
    [typeof c?.gatewayFeeDescription === 'string', 'fees.gatewayFeeDescription must be a string'],
    // GST completion.
    [isBool(c?.gstEnabled), 'fees.gstEnabled must be a boolean'],
    [isBool(c?.gstInclusive), 'fees.gstInclusive must be a boolean'],
    [typeof c?.gstDescription === 'string', 'fees.gstDescription must be a string'],
    // Fee collection method.
    [c?.feeCollectionMethod === 'attendee' || c?.feeCollectionMethod === 'organizer' || c?.feeCollectionMethod === 'mixed', "fees.feeCollectionMethod must be 'attendee', 'organizer', or 'mixed'"],
    [typeof c?.feeCollectionDescription === 'string', 'fees.feeCollectionDescription must be a string'],
  ])
}

function validatePayments(v: unknown): ConfigValidationResult {
  const c = v as Partial<PaymentsConfig>
  // An explicit allow-list, not a string check. This value decides where attendee money is
  // sent, so anything outside the two supported providers is rejected at the write — the
  // admin API cannot persist a typo, an unsupported gateway, or an injected value.
  return collect([
    [c?.activeProvider === 'razorpay' || c?.activeProvider === 'cashfree',
      "payments.activeProvider must be 'razorpay' or 'cashfree'"],
  ])
}

function validateSettlements(v: unknown): ConfigValidationResult {
  const c = v as Partial<SettlementsConfig>
  const perRun = c?.maximumSettlementsPerRun
  return collect([
    [isBool(c?.enabled), 'settlements.enabled must be a boolean'],
    [isNonNegInt(c?.holdHours), 'settlements.holdHours must be a non-negative integer'],
    [isBool(c?.autoRelease), 'settlements.autoRelease must be a boolean'],
    [isBool(c?.manualApprovalRequired), 'settlements.manualApprovalRequired must be a boolean'],
    [isNonNegInt(c?.minimumSettlementAmountPaise), 'settlements.minimumSettlementAmountPaise must be a non-negative integer'],
    [isNonNegInt(c?.maximumSettlementAmountPaise), 'settlements.maximumSettlementAmountPaise must be a non-negative integer (0 = no cap)'],
    [isNonNegInt(c?.maximumDailySettlements), 'settlements.maximumDailySettlements must be a non-negative integer (0 = no cap)'],
    [isInt(perRun) && (perRun as number) > 0, 'settlements.maximumSettlementsPerRun must be a positive integer'],
    [isBool(c?.allowPartialSettlement), 'settlements.allowPartialSettlement must be a boolean'],
    [isBool(c?.allowWeekendSettlement), 'settlements.allowWeekendSettlement must be a boolean'],
    [isBool(c?.allowHolidaySettlement), 'settlements.allowHolidaySettlement must be a boolean'],
    [isStr(c?.currency), 'settlements.currency must be a non-empty string'],
    // Presentation + mode (GA-3 S4D).
    [isStr(c?.displayName), 'settlements.displayName must be a non-empty string'],
    [typeof c?.description === 'string', 'settlements.description must be a string'],
    [c?.schedule === 'manual' || c?.schedule === 'daily' || c?.schedule === 'weekly' || c?.schedule === 'monthly' || c?.schedule === 'custom', "settlements.schedule must be one of 'manual', 'daily', 'weekly', 'monthly', 'custom'"],
    [c?.mode === 'automatic' || c?.mode === 'manual', "settlements.mode must be 'automatic' or 'manual'"],
    [isBool(c?.frozen), 'settlements.frozen must be a boolean'],
    // Fee / tax (reserved).
    [typeof c?.settlementFeePercent === 'number' && c.settlementFeePercent >= 0 && c.settlementFeePercent <= 100, 'settlements.settlementFeePercent must be a number 0..100'],
    [isNonNegInt(c?.settlementFeeFlatPaise), 'settlements.settlementFeeFlatPaise must be a non-negative integer (paise)'],
    [typeof c?.settlementTaxPercent === 'number' && c.settlementTaxPercent >= 0 && c.settlementTaxPercent <= 100, 'settlements.settlementTaxPercent must be a number 0..100'],
    // Retry policy (reserved).
    [isBool(c?.retryEnabled), 'settlements.retryEnabled must be a boolean'],
    [isNonNegInt(c?.retryMaxAttempts), 'settlements.retryMaxAttempts must be a non-negative integer'],
    // Settlement window (reserved), 0..24.
    [isNonNegInt(c?.settlementWindowStartHour) && (c!.settlementWindowStartHour as number) <= 24, 'settlements.settlementWindowStartHour must be an integer 0..24'],
    [isNonNegInt(c?.settlementWindowEndHour) && (c!.settlementWindowEndHour as number) <= 24, 'settlements.settlementWindowEndHour must be an integer 0..24'],
    // Refund / chargeback routing (reserved).
    [c?.refundHandling === 'deduct_from_balance' || c?.refundHandling === 'separate' || c?.refundHandling === 'manual', "settlements.refundHandling must be one of 'deduct_from_balance', 'separate', 'manual'"],
    [c?.chargebackHandling === 'deduct_from_balance' || c?.chargebackHandling === 'manual', "settlements.chargebackHandling must be 'deduct_from_balance' or 'manual'"],
    [typeof c?.metadata === 'object' && c?.metadata !== null && !Array.isArray(c?.metadata), 'settlements.metadata must be an object'],
  ])
}

// ─── Branding format validators (RD-CONF-10, Step 7) ──────────────────────────
// Reject malformed branding before publish. All accept the shipped defaults.
const isEmail    = (v: unknown): boolean => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
const isHttpUrl  = (v: unknown): boolean => {
  if (typeof v !== 'string' || v.length === 0) return false
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:' } catch { return false }
}
// An absolute http(s) URL or a root-relative path (e.g. /logo/x.png) for assets.
const isUrlOrPath = (v: unknown): boolean =>
  (typeof v === 'string' && v.startsWith('/') && v.length > 1) || isHttpUrl(v)
const isCurrency  = (v: unknown): boolean => typeof v === 'string' && /^[A-Z]{3}$/.test(v)
const isLocale    = (v: unknown): boolean => typeof v === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(v)
const isPhone     = (v: unknown): boolean => typeof v === 'string' && /^[+()\d][\d\s()-]{5,19}$/.test(v)
const isTimezone  = (v: unknown): boolean => {
  if (typeof v !== 'string' || v.length === 0) return false
  // Intl.DateTimeFormat validates the IANA zone and throws RangeError if unknown.
  try { Intl.DateTimeFormat('en-US', { timeZone: v }); return true } catch { return false }
}

function validateBranding(v: unknown): ConfigValidationResult {
  const c = v as Partial<BrandingConfig>
  return collect([
    [isStr(c?.platformName), 'branding.platformName must be a non-empty string'],
    [isStr(c?.platformTagline), 'branding.platformTagline must be a non-empty string'],
    [isStr(c?.legalName), 'branding.legalName must be a non-empty string'],
    [isEmail(c?.supportEmail), 'branding.supportEmail must be a valid email address'],
    [c?.supportPhone === '' || isPhone(c?.supportPhone), 'branding.supportPhone must be a valid phone number or empty'],
    [isHttpUrl(c?.baseUrl), 'branding.baseUrl must be a valid http(s) URL'],
    [isUrlOrPath(c?.logoUrl), 'branding.logoUrl must be an http(s) URL or a root-relative path'],
    [isUrlOrPath(c?.ogImageUrl), 'branding.ogImageUrl must be an http(s) URL or a root-relative path'],
    [isStr(c?.defaultFromName), 'branding.defaultFromName must be a non-empty string'],
    [c?.defaultReplyTo === '' || isEmail(c?.defaultReplyTo), 'branding.defaultReplyTo must be a valid email address or empty'],
    [typeof c?.defaultCountry === 'string' && /^[A-Z]{2}$/.test(c.defaultCountry), 'branding.defaultCountry must be a 2-letter ISO country code'],
    [isTimezone(c?.defaultTimezone), 'branding.defaultTimezone must be a valid IANA timezone'],
    [isCurrency(c?.defaultCurrency), 'branding.defaultCurrency must be a 3-letter ISO 4217 code'],
    [isLocale(c?.defaultLocale), 'branding.defaultLocale must be a BCP-47 locale, e.g. en-IN'],
  ])
}

function validateFeatureFlags(v: unknown): ConfigValidationResult {
  const c = (typeof v === 'object' && v !== null ? v : {}) as Partial<FeatureFlagsConfig>
  const errors = FEATURE_FLAG_KEYS
    .filter(k => typeof c[k] !== 'boolean')
    .map(k => `featureFlags.${k} must be a boolean`)
  return { valid: errors.length === 0, errors }
}

function validateIntegrations(v: unknown): ConfigValidationResult {
  const c = v as Partial<IntegrationsConfig>
  return collect([
    [isStr(c?.paymentGateway), 'integrations.paymentGateway must be a non-empty string'],
    [isStr(c?.whatsappProvider), 'integrations.whatsappProvider must be a non-empty string'],
    [typeof c?.metaApiVersion === 'string' && /^v\d+\.\d+$/.test(c.metaApiVersion), 'integrations.metaApiVersion must look like a Graph API version, e.g. v21.0'],
    [isInt(c?.metaApiTimeoutMs) && (c!.metaApiTimeoutMs as number) > 0, 'integrations.metaApiTimeoutMs must be a positive integer (ms)'],
    [isStr(c?.emailProvider), 'integrations.emailProvider must be a non-empty string'],
    // Absent (a stored section written before this key) resolves to the default 'manual'.
    [c?.whatsappTemplateReviewMode === undefined || c.whatsappTemplateReviewMode === 'manual' || c.whatsappTemplateReviewMode === 'automatic', "integrations.whatsappTemplateReviewMode must be 'manual' or 'automatic'"],
    // Absent (a stored section written before this key) resolves to the default false (disabled).
    [c?.whatsappMarketingTemplatesEnabled === undefined || typeof c.whatsappMarketingTemplatesEnabled === 'boolean', 'integrations.whatsappMarketingTemplatesEnabled must be true or false'],
  ])
}

function validateSecurity(v: unknown): ConfigValidationResult {
  const c = v as Partial<SecurityConfig>
  const digits = c?.otpDigits
  return collect([
    [isInt(digits) && (digits as number) >= 4 && (digits as number) <= 10, 'security.otpDigits must be an integer in 4..10'],
    [isInt(c?.otpTtlSeconds) && (c!.otpTtlSeconds as number) > 0, 'security.otpTtlSeconds must be a positive integer'],
    [isInt(c?.otpMaxAttempts) && (c!.otpMaxAttempts as number) > 0, 'security.otpMaxAttempts must be a positive integer'],
    [isNonNegInt(c?.otpResendWaitSeconds), 'security.otpResendWaitSeconds must be a non-negative integer'],
    [isInt(c?.otpMaxSendsPerHour) && (c!.otpMaxSendsPerHour as number) > 0, 'security.otpMaxSendsPerHour must be a positive integer'],
    [isInt(c?.sessionIdleTimeoutMinutes) && (c!.sessionIdleTimeoutMinutes as number) > 0, 'security.sessionIdleTimeoutMinutes must be a positive integer'],
    [isNonNegInt(c?.sessionWarnBeforeMinutes), 'security.sessionWarnBeforeMinutes must be a non-negative integer'],
    [isInt(c?.ticketLookupEventPhoneBasePerHour) && (c!.ticketLookupEventPhoneBasePerHour as number) >= 10 && (c!.ticketLookupEventPhoneBasePerHour as number) <= 5_000,
      'security.ticketLookupEventPhoneBasePerHour must be an integer in 10..5000'],
    [typeof c?.ticketLookupEventPhonePerRegistration === 'number' && Number.isFinite(c.ticketLookupEventPhonePerRegistration)
      && c.ticketLookupEventPhonePerRegistration >= 0 && c.ticketLookupEventPhonePerRegistration <= 1,
      'security.ticketLookupEventPhonePerRegistration must be a number in 0..1'],
  ])
}

function validateMediaStudio(v: unknown): ConfigValidationResult {
  const c = v as Partial<MediaStudioConfig>
  const errors: [boolean, string][] = [
    [c?.maxPhotosPerEvent === null || (isInt(c?.maxPhotosPerEvent) && (c!.maxPhotosPerEvent as number) > 0),
      'mediaStudio.maxPhotosPerEvent must be a positive integer or null (unlimited)'],
    [isInt(c?.maxUploadBatchSize) && (c!.maxUploadBatchSize as number) > 0,
      'mediaStudio.maxUploadBatchSize must be a positive integer'],
    [isInt(c?.maxUploadFileSizeBytes) && (c!.maxUploadFileSizeBytes as number) > 0,
      'mediaStudio.maxUploadFileSizeBytes must be a positive integer'],
    [isInt(c?.maxGalleriesPerEvent) && (c!.maxGalleriesPerEvent as number) > 0,
      'mediaStudio.maxGalleriesPerEvent must be a positive integer'],
    [isInt(c?.maxAlbumsPerGallery) && (c!.maxAlbumsPerGallery as number) > 0,
      'mediaStudio.maxAlbumsPerGallery must be a positive integer'],
    [typeof c?.defaultCompressionProfileId === 'string' && c.defaultCompressionProfileId.length > 0,
      'mediaStudio.defaultCompressionProfileId must be a non-empty string'],
    [typeof c?.generateThumbnail === 'boolean', 'mediaStudio.generateThumbnail must be a boolean'],
    [typeof c?.generateMedium === 'boolean',    'mediaStudio.generateMedium must be a boolean'],
    [typeof c?.keepOriginal === 'boolean',      'mediaStudio.keepOriginal must be a boolean'],
    [c?.defaultVisibility === 'PUBLIC' || c?.defaultVisibility === 'SIGNED_URL',
      'mediaStudio.defaultVisibility must be PUBLIC or SIGNED_URL'],
    [isInt(c?.signedUrlExpirySeconds) && (c!.signedUrlExpirySeconds as number) > 0,
      'mediaStudio.signedUrlExpirySeconds must be a positive integer'],
    [typeof c?.publicGalleryEnabled === 'boolean', 'mediaStudio.publicGalleryEnabled must be a boolean'],
    // MC-01 — Media Credits policy.
    [typeof c?.creditsEnabled === 'boolean', 'mediaStudio.creditsEnabled must be a boolean'],
    [isInt(c?.creditsPerPhoto) && (c!.creditsPerPhoto as number) > 0,
      'mediaStudio.creditsPerPhoto must be a positive integer'],
    [isInt(c?.creditUnitPricePaise) && (c!.creditUnitPricePaise as number) > 0,
      'mediaStudio.creditUnitPricePaise must be a positive integer'],
    [typeof c?.refundsEnabled === 'boolean', 'mediaStudio.refundsEnabled must be a boolean'],
    [isInt(c?.refundWindowDays) && (c!.refundWindowDays as number) > 0,
      'mediaStudio.refundWindowDays must be a positive integer'],
    [isInt(c?.minCreditPurchase) && (c!.minCreditPurchase as number) > 0,
      'mediaStudio.minCreditPurchase must be a positive integer'],

    // MC-05 — refund service charge. The percent is bounded at 100 because a charge above
    // the purchase amount would compute a negative refund, and the organizer would appear
    // to owe money for asking.
    [['percent', 'fixed', 'percent_plus_fixed'].includes(c?.refundServiceChargeMethod as string),
      'mediaStudio.refundServiceChargeMethod must be percent, fixed or percent_plus_fixed'],
    [isInt(c?.refundServiceChargePercent)
      && (c!.refundServiceChargePercent as number) >= 0
      && (c!.refundServiceChargePercent as number) <= 100,
      'mediaStudio.refundServiceChargePercent must be an integer between 0 and 100'],
    [isInt(c?.refundServiceChargeFixedPaise) && (c!.refundServiceChargeFixedPaise as number) >= 0,
      'mediaStudio.refundServiceChargeFixedPaise must be a non-negative integer'],
    // MC-11
    [isNonNegInt(c?.minRefundCredits),
      'mediaStudio.minRefundCredits must be a non-negative integer'],
    [isNonNegInt(c?.maxRefundPerRequestPaise),
      'mediaStudio.maxRefundPerRequestPaise must be a non-negative integer (paise)'],
    [isNonNegInt(c?.refundAutoRejectDays),
      'mediaStudio.refundAutoRejectDays must be a non-negative integer (days)'],
    [typeof c?.refundReasonRequired === 'boolean',
      'mediaStudio.refundReasonRequired must be a boolean'],
    [typeof c?.refundNoteRequired === 'boolean',
      'mediaStudio.refundNoteRequired must be a boolean'],
    [isInt(c?.minRefundablePaise) && (c!.minRefundablePaise as number) >= 0,
      'mediaStudio.minRefundablePaise must be a non-negative integer'],
    [c?.tierLimits === undefined || (typeof c.tierLimits === 'object' && c.tierLimits !== null),
      'mediaStudio.tierLimits must be an object'],
  ]

  // Per-tier deltas are validated too: an admin typo that set a tier's cap to -1 would
  // otherwise pass here and be clamped silently at resolution time.
  for (const [tier, delta] of Object.entries(c?.tierLimits ?? {})) {
    const d = delta as Partial<MediaOverridableConfig> | undefined
    if (!d) continue
    if (d.maxPhotosPerEvent !== undefined) {
      errors.push([
        d.maxPhotosPerEvent === null || (isInt(d.maxPhotosPerEvent) && d.maxPhotosPerEvent > 0),
        `mediaStudio.tierLimits.${tier}.maxPhotosPerEvent must be a positive integer or null`,
      ])
    }
    for (const key of ['maxUploadBatchSize', 'maxUploadFileSizeBytes', 'maxGalleriesPerEvent', 'maxAlbumsPerGallery', 'signedUrlExpirySeconds'] as const) {
      if (d[key] !== undefined) {
        errors.push([isInt(d[key]) && (d[key] as number) > 0, `mediaStudio.tierLimits.${tier}.${key} must be a positive integer`])
      }
    }
    // RD-MS-CLOSURE-01 · the rendition booleans are settable per tier now, so they are
    // validated per tier too. Without this a delta of `"false"` — the string a hand-edited
    // payload would carry — would store, resolve as truthy, and silently keep generating a
    // rendition the tier was configured not to store.
    for (const key of ['keepOriginal', 'generateMedium', 'generateThumbnail', 'defaultVisibility', 'publicGalleryEnabled'] as const) {
      if (d[key] === undefined) continue
      if (key === 'defaultVisibility') {
        errors.push([
          d[key] === 'PUBLIC' || d[key] === 'SIGNED_URL',
          `mediaStudio.tierLimits.${tier}.defaultVisibility must be PUBLIC or SIGNED_URL`,
        ])
      } else {
        errors.push([
          typeof d[key] === 'boolean',
          `mediaStudio.tierLimits.${tier}.${key} must be true or false`,
        ])
      }
    }
  }

  return collect(errors)
}

/** Per-section registry: code default + validator. */
export const CONFIG_SECTION_REGISTRY: {
  [K in BusinessConfigSectionKey]: {
    default:  BusinessConfigSections[K]
    validate: (value: unknown) => ConfigValidationResult
    /**
     * RD-EVENT-COMMERCE-04A — resolve the stored section GROUP BY GROUP (top-level key) instead
     * of all-or-nothing. Only for sections whose top-level keys are independent commercial
     * groups; every other section keeps the whole-section rule.
     */
    groupwise?: true
  }
} = {
  // Licensing is groupwise: one bad field in `serviceAllowances` (or coupons, or a legacy tier
  // override) used to revert the WHOLE section — capacity pricing included — to code defaults.
  // A corrupt `commercial` group still resolves to its default here, but charging paths do not
  // trust that: resolveCommercialTerms.ts reads the RAW group and fails closed.
  licensing:     { default: BUSINESS_CONFIG_DEFAULTS.licensing,     validate: validateLicensing, groupwise: true },
  communication: { default: BUSINESS_CONFIG_DEFAULTS.communication, validate: validateCommunication },
  wallet:        { default: BUSINESS_CONFIG_DEFAULTS.wallet,        validate: validateWallet },
  fees:          { default: BUSINESS_CONFIG_DEFAULTS.fees,          validate: validateFees },
  payments:      { default: BUSINESS_CONFIG_DEFAULTS.payments,      validate: validatePayments },
  settlements:   { default: BUSINESS_CONFIG_DEFAULTS.settlements,   validate: validateSettlements },
  branding:      { default: BUSINESS_CONFIG_DEFAULTS.branding,      validate: validateBranding },
  featureFlags:  { default: BUSINESS_CONFIG_DEFAULTS.featureFlags,  validate: validateFeatureFlags },
  integrations:  { default: BUSINESS_CONFIG_DEFAULTS.integrations,  validate: validateIntegrations },
  security:      { default: BUSINESS_CONFIG_DEFAULTS.security,      validate: validateSecurity },
  mediaStudio:   { default: BUSINESS_CONFIG_DEFAULTS.mediaStudio,   validate: validateMediaStudio },
}

/** Validate a full or partial config object, section by section. */
export function validateBusinessConfig(input: Partial<BusinessConfigSections>): ConfigValidationResult {
  const errors: string[] = []
  for (const key of CONFIG_SECTION_KEYS) {
    const section = input[key]
    if (section === undefined) continue   // partial updates allowed
    const res = CONFIG_SECTION_REGISTRY[key].validate(section)
    errors.push(...res.errors)
  }
  return { valid: errors.length === 0, errors }
}

// ─── Pure layered resolver ──────────────────────────────────────────────────────
//
// Resolution order (highest priority first):
//   Runtime Override → Firestore Configuration → Code Default
// Every value always resolves (the code default is complete); never undefined.

type PlainObject = Record<string, unknown>
const isPlainObject = (v: unknown): v is PlainObject =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/** Recursively merge `override` onto `base`; primitives/arrays in override win. */
export function deepMerge<T>(base: T, override: unknown): T {
  if (override === undefined || override === null) return base
  if (!isPlainObject(base) || !isPlainObject(override)) return override as T
  const out: PlainObject = { ...(base as PlainObject) }
  for (const k of Object.keys(override)) {
    out[k] = deepMerge((base as PlainObject)[k], override[k])
  }
  return out as T
}

export type DeepPartialSections = { [K in BusinessConfigSectionKey]?: Partial<BusinessConfigSections[K]> }

/**
 * Resolve ONE section through the layered sources. Generic over the section key so
 * every intermediate value keeps its exact `BusinessConfigSections[K]` type — the
 * merge/validate/override steps are all statically checked, no cast required.
 *
 * A stored section is applied only if it validates once merged onto the code
 * default; otherwise it is dropped (falling through to the default), so a bad
 * Firestore write can never corrupt a resolved value.
 */
export function resolveSection<K extends BusinessConfigSectionKey>(
  key: K,
  stored?:    DeepPartialSections,
  overrides?: DeepPartialSections,
): BusinessConfigSections[K] {
  const reg = CONFIG_SECTION_REGISTRY[key]
  // Code default (a fresh deep copy so the shared default object is never mutated).
  let resolved: BusinessConfigSections[K] = structuredClone(reg.default)
  // ← firestore (only if the merged candidate validates)
  const storedSection = stored?.[key]
  if (storedSection !== undefined) {
    if (reg.groupwise && typeof storedSection === 'object' && storedSection !== null && !Array.isArray(storedSection)) {
      // Each stored group is accepted only if the section STILL validates with it applied, so an
      // invalid group falls back to its own default without taking valid neighbours with it.
      for (const [group, value] of Object.entries(storedSection as Record<string, unknown>)) {
        const candidate = deepMerge(resolved, { [group]: value } as typeof storedSection)
        if (reg.validate(candidate).valid) resolved = candidate
      }
    } else {
      const candidate = deepMerge(resolved, storedSection)
      if (reg.validate(candidate).valid) resolved = candidate
    }
  }
  // ← runtime override (highest priority)
  const overrideSection = overrides?.[key]
  if (overrideSection !== undefined) resolved = deepMerge(resolved, overrideSection)
  return resolved
}

/**
 * Resolve the full config from the layered sources. Assembled as an explicit
 * literal so each field is checked against its exact section type.
 */
export function resolveBusinessConfig(
  stored?:    DeepPartialSections,
  overrides?: DeepPartialSections,
): BusinessConfigSections {
  return {
    licensing:     resolveSection('licensing',     stored, overrides),
    communication: resolveSection('communication', stored, overrides),
    wallet:        resolveSection('wallet',        stored, overrides),
    fees:          resolveSection('fees',          stored, overrides),
    payments:      resolveSection('payments',      stored, overrides),
    settlements:   resolveSection('settlements',   stored, overrides),
    branding:      resolveSection('branding',      stored, overrides),
    featureFlags:  resolveSection('featureFlags',  stored, overrides),
    integrations:  resolveSection('integrations',  stored, overrides),
    security:      resolveSection('security',      stored, overrides),
    mediaStudio:   resolveSection('mediaStudio',   stored, overrides),
  }
}

// ═══ RD-EVENT-COMMERCE-04B · centrally controlled pricing (Super Admin only) ════════
//
// Confirmed business rule: only a Super Admin may change CENTRALLY controlled pricing —
// licence & capacity pricing, communication rates, certificate pricing and media / extra-photo
// pricing. Organizers keep sole control of their own events' ticket and registration fees
// (those live on the event, not here). Everything else in these sections stays editable by an
// ordinary admin, so the gate is FIELD-level: only a patch that actually CHANGES a listed field
// needs a Super Admin. `'*'` means the whole section is pricing.
//
// RD-PHASE4-S2 — the confirmed rule now also covers (Super Admin only): the whole `fees` section
// (attendee platform fee, GST, gateway fee, convenience, donation fee — every field), the payment
// provider (`payments.activeProvider`), media-credit ENABLEMENT and refund BOUNDS, and the settlement
// fee / tax fields. Still NOT listed: settlement operations (holds, windows, schedules), media refund
// PROCESS settings (refundsEnabled, auto-reject days, reason/note flags), feature flags.
//
// RD-WALLET-CFG-01 — the WALLET FINANCIAL CONTROLS are now Super Admin only as well (see
// WALLET_FINANCIAL_CONTROL_FIELDS below): changing them goes through this same per-field check,
// decided inside the save transaction on the fresh stored doc.
const COMM_CHANNEL_PRICE = ['pricePaise', 'freeAllowance', 'billingMode', 'walletBilling'] as const

/**
 * RD-WALLET-CFG-01 — the wallet's financial controls: whether the balance may go negative, the
 * freeze, whether wallet refunds are allowed, and every top-up limit / balance threshold. Only a
 * Super Admin (ADMIN_UIDS — never the legacy `admin: true` claim alone) may CHANGE them (listed in
 * CENTRAL_PRICING_FIELDS) or SEE them in Business Configuration (SUPER_ADMIN_ONLY_FIELDS).
 * Every other wallet setting keeps its existing (admin) permission.
 */
export const WALLET_FINANCIAL_CONTROL_FIELDS = [
  'allowNegativeBalance', 'frozen', 'allowWalletRefunds',
  'minimumTopupPaise', 'maximumTopupPaise', 'maximumBalancePaise', 'minimumRequiredBalancePaise',
  'lowBalanceThresholdPaise', 'autoTopupThresholdPaise', 'autoTopupAmountPaise',
] as const satisfies readonly (keyof WalletConfig)[]

/** RD-RRW — the platform default Event Wallet service-refund request window: Super Admin only to CHANGE. */
export const WALLET_SERVICE_REFUND_WINDOW_FIELDS = ['serviceRefundWindowHours'] as const satisfies readonly (keyof WalletConfig)[]

/** Fields a non-Super Admin must not even SEE in the admin Business Configuration response / editor. */
export const SUPER_ADMIN_ONLY_FIELDS: Partial<Record<BusinessConfigSectionKey, readonly string[]>> = {
  wallet: WALLET_FINANCIAL_CONTROL_FIELDS,
}

/** Pure. A copy of the resolved config without the Super Admin-only fields (for any other caller). */
export function redactSuperAdminOnlyFields(config: BusinessConfigSections): BusinessConfigSections {
  const out = { ...config } as Record<string, unknown>
  for (const [section, fields] of Object.entries(SUPER_ADMIN_ONLY_FIELDS)) {
    const s = out[section]
    if (!s || typeof s !== 'object' || !fields) continue
    const copy = { ...(s as Record<string, unknown>) }
    for (const f of fields) delete copy[f]
    out[section] = copy
  }
  return out as unknown as BusinessConfigSections
}

/**
 * RD-WALLET-CFG-01 — what the PUBLIC config feed may say about the wallet: exactly what the organizer
 * product reads (the Add Funds gate, the top-up dialog's limits, the low-balance banner, labels).
 * The organizer's own top-up limits are part of that product — the top-up route states them in its
 * errors anyway. Negative balance, freeze, refunds, balance caps and auto top-up are not.
 */
export type PublicWalletConfig = Pick<WalletConfig,
  'enabled' | 'currency' | 'precision' | 'displayName' | 'description' | 'mode'
  | 'minimumTopupPaise' | 'maximumTopupPaise' | 'lowBalanceThresholdPaise' | 'showLowBalanceWarning'>
export function toPublicWalletConfig(c: WalletConfig): PublicWalletConfig {
  return {
    enabled: c.enabled, currency: c.currency, precision: c.precision, displayName: c.displayName,
    description: c.description, mode: c.mode, minimumTopupPaise: c.minimumTopupPaise,
    maximumTopupPaise: c.maximumTopupPaise, lowBalanceThresholdPaise: c.lowBalanceThresholdPaise,
    showLowBalanceWarning: c.showLowBalanceWarning,
  }
}
export const CENTRAL_PRICING_FIELDS: Partial<Record<BusinessConfigSectionKey, readonly string[] | '*'>> = {
  licensing: '*',
  communication: [
    ...(['email', 'whatsapp', 'sms', 'certificates'] as const).flatMap(ch => COMM_CHANNEL_PRICE.map(f => `${ch}.${f}`)),
    'email.freeForAllLicenses',
    'whatsapp.freeOrganizerNotifications',
    'whatsapp.walletChargeAttendeeNotifications',
  ],
  mediaStudio: [
    'creditUnitPricePaise', 'creditsPerPhoto', 'minCreditPurchase',
    'refundServiceChargeMethod', 'refundServiceChargePercent', 'refundServiceChargeFixedPaise',
    // RD-PHASE4-S2 — media-credit enablement and refund bounds
    'creditsEnabled', 'minRefundablePaise', 'minRefundCredits', 'maxRefundPerRequestPaise', 'refundWindowDays',
  ],
  // RD-PHASE4-S2 — every fee field (the attendee platform fee, GST, gateway, convenience, donation fee).
  fees: '*',
  // RD-PHASE4-S2 — which gateway (and so which gateway fees) new orders use.
  payments: ['activeProvider'],
  // RD-PHASE4-S2 — settlement fee and tax (reserved today, but money).
  // RD-PHASE4-S4 · D1 — plus the FUND-RELEASE controls: whether settlements run at all, whether
  // held funds auto-release, the T+N hold before release, and the freeze. Other settlement
  // operations (limits, windows, schedules) keep their existing permissions.
  settlements: [
    'settlementFeePercent', 'settlementFeeFlatPaise', 'settlementTaxPercent',
    'enabled', 'autoRelease', 'holdHours', 'frozen',
  ],
  // RD-WALLET-CFG-01 — the wallet's financial controls (negative balance, freeze, refunds, limits).
  // RD-RRW — plus the platform default Event Wallet service-refund request window (Super Admin only to change;
  // still visible to admins, so it is NOT in SUPER_ADMIN_ONLY_FIELDS).
  wallet: [...WALLET_FINANCIAL_CONTROL_FIELDS, ...WALLET_SERVICE_REFUND_WINDOW_FIELDS],
}

const readPath = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, k) => (o !== null && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj)

/**
 * The centrally controlled pricing fields a patch would CHANGE (compared on the merged result,
 * so re-sending an unchanged value is not a change). Empty ⇒ no Super Admin needed. Pure —
 * the server enforces it; the admin UI uses the same list to disable those inputs.
 */
export function changedCentralPricingFields(section: BusinessConfigSectionKey, current: unknown, patch: unknown): string[] {
  const fields = CENTRAL_PRICING_FIELDS[section]
  if (!fields) return []
  const next = deepMerge(current, patch)
  if (fields === '*') return JSON.stringify(next) === JSON.stringify(current) ? [] : [section]
  return fields.filter(f => JSON.stringify(readPath(next, f)) !== JSON.stringify(readPath(current, f)))
}

/** Thrown when a non-Super-Admin publish would change centrally controlled pricing. */
export class CentralPricingPermissionError extends Error {
  constructor(public readonly fields: string[]) {
    super(`Only a Super Admin can change centrally controlled pricing or financial controls: ${fields.join(', ')}`)
    this.name = 'CentralPricingPermissionError'
  }
}

/**
 * RD-EVENT-COMMERCE-05A — merge a patch onto a STORED section exactly the way Firestore's
 * `set(..., { merge: true })` will: maps merge recursively, and every other value — INCLUDING
 * null — replaces what is stored. (The config layer's `deepMerge` treats null as "keep", which is
 * right for READING a layer but wrong for predicting a WRITE: a patched null would look like "no
 * change" while Firestore stores the null.)
 */
export function firestoreMergePatch(stored: unknown, patch: unknown): unknown {
  const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
  if (!isMap(patch)) return patch === undefined ? stored : patch
  const base = isMap(stored) ? { ...stored } : {}
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) base[k] = firestoreMergePatch(base[k], v)
  return base
}

/** The centrally controlled pricing fields that differ between two RESOLVED sections. */
export function diffCentralPricingFields(section: BusinessConfigSectionKey, before: unknown, after: unknown): string[] {
  const fields = CENTRAL_PRICING_FIELDS[section]
  if (!fields) return []
  if (fields === '*') return JSON.stringify(after) === JSON.stringify(before) ? [] : [section]
  return fields.filter(f => JSON.stringify(readPath(after, f)) !== JSON.stringify(readPath(before, f)))
}
