// Notification catalog — the strongly-typed source of truth for every business
// event that results in an outbound notification. Business code references these
// symbols (never raw strings, never provider method names, never template ids).
//
// Each type is bound to its payload shape via NotificationPayloadMap, so
// `notificationEngine.send(NotificationType.X, payload)` is fully type-checked:
// the wrong payload for a type is a compile error.
//
// Payload interfaces are REUSED verbatim from the existing email provider contract
// (lib/email/provider) — the engine adds an intent layer above them, it does not
// re-model them.

import type {
  OtpEmailParams,
  WelcomeEmailParams,
  RegistrationEmailParams,
  TicketEmailParams,
  EventCancelledEmailParams,
  EventUpdatedEmailParams,
  CertificateEmailParams,
  RegistrationRejectedEmailParams,
  RegistrationCancelledEmailParams,
  RefundConfirmationEmailParams,
  WaitlistJoinedEmailParams,
  SpotAvailableEmailParams,
  DonationReceiptEmailParams,
  Donation80GEmailParams,
  ApplicationReceivedEmailParams,
  ApplicationStatusEmailParams,
  SettlementApprovedEmailParams,
  SettlementRejectedEmailParams,
  SettlementPaidEmailParams,
  PayoutProfileVerifiedEmailParams,
  PayoutProfileRejectedEmailParams,
  CustomEmailParams,
} from '@/lib/email/provider'
import { NotificationChannel } from './channels'
import type { RegistrationPendingApprovalParams } from './templates/pendingApproval'

// Params for the event-review family. The engine owns the template (subject +
// HTML) for these; callers pass only the business facts.
export interface ReviewNotificationParams {
  to:        string
  eventName: string
  reason?:   string   // rejection reason
  comment?:  string   // changes-requested comment
  eventUrl?: string   // RD-REVIEW-01 — absolute link to the event in the organizer dashboard
}

// Billing lifecycle params (platform → organizer). The engine owns the email
// template for these; callers pass only the business facts.
export interface LicensePurchasedEmailParams {
  to:            string
  organizerName: string
  eventName:     string
  tierName:      string
  amountPaise:   number
}

export interface WalletRechargedEmailParams {
  to:              string
  organizerName:   string
  amountPaise:     number
  newBalancePaise: number
  /** EMAIL-REL-3 — the payment / order reference of the credit (shown when present). */
  reference?:      string
}

/**
 * RD-ORGANIZER-NOTIFY-03 · the platform's own notice that a signup completed.
 *
 * This is the first notification in the catalog addressed to the PLATFORM rather than
 * to an organizer or an attendee: `to` is the configured support inbox, never a value
 * a signup can influence. Everything else on it is organizer-supplied text, so the
 * renderer escapes all of it. There is deliberately no OTP, no token, no password and
 * no trust score here — an operational notice needs to say who registered, not how
 * they proved it.
 */
/**
 * RD-CAPACITY-01 · "your event is N% full".
 *
 * `capacity` and `registrations` are the numbers the threshold was computed FROM, carried
 * so the message states them rather than only the percentage — an organizer deciding whether
 * to buy more capacity needs the counts, not a ratio.
 */
export interface CapacityThresholdEmailParams {
  to:            string
  organizerName: string
  eventName:     string
  eventSlug:     string
  threshold:     number   // 50 | 70 | 85 | 95 | 100
  capacity:      number
  registrations: number
}

/** One line of a verified event-service purchase (capacity or a prepaid service). */
export interface ServicePurchaseLine {
  label:      string
  quantity:   number
  basePaise:  number | null
  gstPaise:   number | null
  totalPaise: number
}
/** A balance after the purchase was applied (null when not measurable). */
export interface ServicePurchaseBalance { label: string; purchased: number | null; used: number | null; remaining: number | null }

/** Wallet-02 — a verified, applied purchase of event service quantities (organizer copy). */
export interface ServicePurchasedEmailParams {
  to:             string
  organizerName:  string
  eventName:      string
  lines:          ServicePurchaseLine[]
  /** What was actually collected for the whole order (incl. GST). */
  amountPaise:    number
  gstPaise:       number | null
  discountPaise:  number | null
  /** RD-COUPON-COMBINED — the discount row label for a v2 order (absent ⇒ "Activation discount"). */
  discountLabel?: string
  orderId:        string
  paymentId:      string | null
  purchasedAt:    string
  balances:       ServicePurchaseBalance[]
  walletUrl:      string
  /** EMAIL-REL-3 — the order ACTIVATED the event's licence (its first purchase): the email says so. */
  licenceActivation?: boolean
}

/** Wallet-02 — the same purchase, for the platform support inbox (branding.supportEmail). */
export interface ServicePurchaseAdminEmailParams {
  to:             string
  organizerName:  string
  organizerEmail: string
  organizerUid:   string
  eventName:      string
  lines:          ServicePurchaseLine[]
  amountPaise:    number
  orderId:        string
  paymentId:      string | null
  purchasedAt:    string
}

export interface OrganizerRegisteredEmailParams {
  /** The platform support inbox (branding.supportEmail). Server-resolved. */
  to:               string
  organizerName:    string
  organizationName: string
  organizerEmail:   string
  /** The organizer's uid — the key an admin searches by. */
  uid:              string
  /** ISO 8601, taken from the request clock at activation. */
  registeredAt:     string
}

// ─── Catalog ──────────────────────────────────────────────────────────────────

export const NotificationType = {
  // Auth & onboarding (platform → user)
  EMAIL_VERIFICATION:       'EMAIL_VERIFICATION',
  ACCOUNT_WELCOME:          'ACCOUNT_WELCOME',

  // Event review workflow (platform → organizer)
  EVENT_SUBMITTED:          'EVENT_SUBMITTED',
  EVENT_APPROVED:           'EVENT_APPROVED',
  EVENT_REJECTED:           'EVENT_REJECTED',
  EVENT_CHANGES_REQUESTED:  'EVENT_CHANGES_REQUESTED',
  EVENT_RESUBMITTED:        'EVENT_RESUBMITTED',

  // Registration lifecycle (organizer → attendee)
  REGISTRATION_CONFIRMATION:'REGISTRATION_CONFIRMATION',
  REGISTRATION_APPROVED:    'REGISTRATION_APPROVED',
  REGISTRATION_REJECTED:    'REGISTRATION_REJECTED',
  REGISTRATION_CANCELLED:   'REGISTRATION_CANCELLED',
  TICKET_RESENT:            'TICKET_RESENT',
  EVENT_CANCELLED:          'EVENT_CANCELLED',
  EVENT_UPDATED:            'EVENT_UPDATED',
  REFUND_SUCCESS:           'REFUND_SUCCESS',
  /** EMAIL-REL-2 — paid, awaiting organizer approval: payment received, NOT confirmed (no ticket) */
  REGISTRATION_PENDING_APPROVAL: 'REGISTRATION_PENDING_APPROVAL',
  WAITLIST_JOINED:          'WAITLIST_JOINED',
  WAITLIST_SPOT_AVAILABLE:  'WAITLIST_SPOT_AVAILABLE',
  CERTIFICATE_READY:        'CERTIFICATE_READY',

  // RD-WA-BROADCAST-02 — the SUCCESSOR registration-confirmation template, held
  // deliberately DORMANT while Meta reviews it. It exists so the future migration is a
  // one-line switch rather than a fresh catalog addition; nothing dispatches it today,
  // and REGISTRATION_CONFIRMATION above remains the live path.
  REGISTRATION_CONFIRMATION_V2: 'REGISTRATION_CONFIRMATION_V2',

  // The registration WhatsApp carrying the attendee's entry QR (lib/registrations/whatsappTicketQr). WhatsApp-only;
  // off until Meta approves the template and the `whatsappTicketQr` flag is turned on.
  EVENT_TICKET_QR:          'EVENT_TICKET_QR',

  // RD-CERT-WA-V4 — the corrected certificate WhatsApp, sent by lib/certificates/whatsapp.ts in place of
  // CERTIFICATE_READY only while the `whatsappCertificateV3` flag is on: Meta `certificate_ready_v4` (signed with the
  // workspace's organisation name) or, when the workspace has none, `certificate_ready_v4_no_org` (no sign-off).
  // WhatsApp-only; organizer broadcasts keep CERTIFICATE_READY. (`certificate_ready_v3` is retired — never sent.)
  CERTIFICATE_READY_V4:        'CERTIFICATE_READY_V4',
  CERTIFICATE_READY_V4_NO_ORG: 'CERTIFICATE_READY_V4_NO_ORG',

  // Organizer → attendee OPERATIONAL broadcasts (RD-WA-BROADCAST-02). WhatsApp-only:
  // they exist to give the broadcast composer an approved-template contract, and have
  // no email counterpart — see the payload note below.
  KIT_COLLECTION:           'KIT_COLLECTION',
  EVENT_LOCATION:           'EVENT_LOCATION',

  // Donations (organizer → donor)
  DONATION_RECEIPT:         'DONATION_RECEIPT',
  DONATION_80G_RECEIPT:     'DONATION_80G_RECEIPT',

  // Speaker / sponsor applications
  APPLICATION_RECEIVED:     'APPLICATION_RECEIVED',
  APPLICATION_STATUS:       'APPLICATION_STATUS',

  // Settlement & payout (platform → organizer)
  SETTLEMENT_APPROVED:      'SETTLEMENT_APPROVED',
  SETTLEMENT_REJECTED:      'SETTLEMENT_REJECTED',
  SETTLEMENT_PAID:          'SETTLEMENT_PAID',
  PAYOUT_PROFILE_VERIFIED:  'PAYOUT_PROFILE_VERIFIED',
  PAYOUT_PROFILE_REJECTED:  'PAYOUT_PROFILE_REJECTED',

  // Billing lifecycle (platform → organizer)
  LICENSE_PURCHASED:        'LICENSE_PURCHASED',
  WALLET_RECHARGED:         'WALLET_RECHARGED',
  // Wallet-02 — every verified purchase of event service quantities (capacity, WhatsApp,
  // certificates, photos): the organizer's copy, and the platform support inbox's copy.
  SERVICE_PURCHASED:        'SERVICE_PURCHASED',
  SERVICE_PURCHASE_ADMIN:   'SERVICE_PURCHASE_ADMIN',

  // Platform operations (platform → platform). Addressed to the support inbox, not
  // to a user — the only notification in this catalog the platform sends to itself.
  ORGANIZER_REGISTERED:     'ORGANIZER_REGISTERED',

  // Capacity utilisation (platform → organizer). RD-CAPACITY-01: the organizer is told as
  // their event fills, and told at 100% that registrations are being refused.
  CAPACITY_THRESHOLD:       'CAPACITY_THRESHOLD',

  // Marketing / free-form (organizer → attendee)
  CUSTOM_EMAIL:             'CUSTOM_EMAIL',
  BROADCAST:                'BROADCAST',
} as const

export type NotificationType =
  typeof NotificationType[keyof typeof NotificationType]

// ─── WhatsApp-only broadcast payloads (RD-WA-BROADCAST-02) ───────────────────
//
// Declared locally rather than in lib/email/provider: every params interface in that
// module is paired with a `sendXEmail()` method on the provider contract, so adding
// these there would assert an email transport that does not exist. They are reached
// only through the WhatsApp template registry, which maps them to positional Meta
// template variables — the field NAMES below must match that registry's
// `requiredVariables`, which is what the broadcast composer renders inputs from.

/** The WhatsApp ticket message; its QR image travels as the template header, not as a variable. */
export interface EventTicketQrParams {
  attendeeName: string
  eventName:    string
}

/** Meta `certificate_ready_v4_no_org` — {{1}}…{{4}} in this order (registry CERTIFICATE_READY_V4_NO_ORG.requiredVariables). */
export interface CertificateReadyV4NoOrgParams {
  attendeeName:   string
  eventName:      string
  certificateUrl: string
  /** {{4}}, shown as "Registration ID": the registration's ticketCode ("RD-XXXXXXXX") — never its Firestore document id. */
  ticketId:       string
}

/** Meta `certificate_ready_v4` — {{1}}…{{5}} in this order; {{5}} is users/{workspace}.organizationName, never a person. */
export interface CertificateReadyV4Params extends CertificateReadyV4NoOrgParams {
  organizationName: string
}

/** Where and when an attendee collects their kit / race t-shirt. */
export interface KitCollectionParams {
  attendeeName:       string
  eventName:          string
  collectionDate:     string
  collectionTime:     string
  collectionLocation: string
  mapsUrl:            string
}

/** Venue and timing for the event itself. */
export interface EventLocationParams {
  attendeeName: string
  eventName:    string
  eventDate:    string
  eventTime:    string
  venue:        string
  mapsUrl:      string
}

// Binds each notification type to its payload shape. Keys MUST equal the
// NotificationType values (asserted at the bottom of this file).
export type NotificationPayloadMap = {
  EMAIL_VERIFICATION:        OtpEmailParams
  ACCOUNT_WELCOME:           WelcomeEmailParams

  EVENT_SUBMITTED:           ReviewNotificationParams
  EVENT_APPROVED:            ReviewNotificationParams
  EVENT_REJECTED:            ReviewNotificationParams
  EVENT_CHANGES_REQUESTED:   ReviewNotificationParams
  EVENT_RESUBMITTED:         ReviewNotificationParams

  REGISTRATION_CONFIRMATION: RegistrationEmailParams
  REGISTRATION_APPROVED:     RegistrationEmailParams
  REGISTRATION_REJECTED:     RegistrationRejectedEmailParams
  REGISTRATION_CANCELLED:    RegistrationCancelledEmailParams
  TICKET_RESENT:             TicketEmailParams
  EVENT_CANCELLED:           EventCancelledEmailParams
  EVENT_UPDATED:             EventUpdatedEmailParams
  REFUND_SUCCESS:            RefundConfirmationEmailParams
  REGISTRATION_PENDING_APPROVAL: RegistrationPendingApprovalParams
  WAITLIST_JOINED:           WaitlistJoinedEmailParams
  WAITLIST_SPOT_AVAILABLE:   SpotAvailableEmailParams
  CERTIFICATE_READY:         CertificateEmailParams
  REGISTRATION_CONFIRMATION_V2: RegistrationEmailParams
  EVENT_TICKET_QR:           EventTicketQrParams
  CERTIFICATE_READY_V4:      CertificateReadyV4Params
  CERTIFICATE_READY_V4_NO_ORG: CertificateReadyV4NoOrgParams
  KIT_COLLECTION:            KitCollectionParams
  EVENT_LOCATION:            EventLocationParams

  DONATION_RECEIPT:          DonationReceiptEmailParams
  DONATION_80G_RECEIPT:      Donation80GEmailParams

  APPLICATION_RECEIVED:      ApplicationReceivedEmailParams
  APPLICATION_STATUS:        ApplicationStatusEmailParams

  SETTLEMENT_APPROVED:       SettlementApprovedEmailParams
  SETTLEMENT_REJECTED:       SettlementRejectedEmailParams
  SETTLEMENT_PAID:           SettlementPaidEmailParams
  PAYOUT_PROFILE_VERIFIED:   PayoutProfileVerifiedEmailParams
  PAYOUT_PROFILE_REJECTED:   PayoutProfileRejectedEmailParams

  LICENSE_PURCHASED:         LicensePurchasedEmailParams
  WALLET_RECHARGED:          WalletRechargedEmailParams
  SERVICE_PURCHASED:         ServicePurchasedEmailParams
  SERVICE_PURCHASE_ADMIN:    ServicePurchaseAdminEmailParams

  ORGANIZER_REGISTERED:      OrganizerRegisteredEmailParams
  CAPACITY_THRESHOLD:        CapacityThresholdEmailParams

  CUSTOM_EMAIL:              CustomEmailParams
  BROADCAST:                 CustomEmailParams
}

// Audience grouping mirrors the Phase G1.0 charging audit (Group A/B/C). Only the
// channel is consumed by the engine today; `group` is metadata for future wallet
// gating and logging — it changes no behaviour now.
export type NotificationGroup = 'platform' | 'attendee' | 'marketing'

export interface NotificationMeta {
  channel: NotificationChannel
  group:   NotificationGroup
}

const PLATFORM = (): NotificationMeta => ({ channel: NotificationChannel.EMAIL, group: 'platform'  })
const ATTENDEE = (): NotificationMeta => ({ channel: NotificationChannel.EMAIL, group: 'attendee'  })
const MARKETING = (): NotificationMeta => ({ channel: NotificationChannel.EMAIL, group: 'marketing' })

export const NOTIFICATION_META: Record<NotificationType, NotificationMeta> = {
  EMAIL_VERIFICATION:        PLATFORM(),
  ACCOUNT_WELCOME:           PLATFORM(),
  EVENT_SUBMITTED:           PLATFORM(),
  EVENT_APPROVED:            PLATFORM(),
  EVENT_REJECTED:            PLATFORM(),
  EVENT_CHANGES_REQUESTED:   PLATFORM(),
  EVENT_RESUBMITTED:         PLATFORM(),
  REGISTRATION_CONFIRMATION: ATTENDEE(),
  REGISTRATION_APPROVED:     ATTENDEE(),
  REGISTRATION_REJECTED:     ATTENDEE(),
  REGISTRATION_CANCELLED:    ATTENDEE(),
  TICKET_RESENT:             ATTENDEE(),
  EVENT_CANCELLED:           ATTENDEE(),
  EVENT_UPDATED:             ATTENDEE(),
  REFUND_SUCCESS:            ATTENDEE(),
  REGISTRATION_PENDING_APPROVAL: ATTENDEE(),
  WAITLIST_JOINED:           ATTENDEE(),
  WAITLIST_SPOT_AVAILABLE:   ATTENDEE(),
  CERTIFICATE_READY:         ATTENDEE(),
  REGISTRATION_CONFIRMATION_V2: ATTENDEE(),
  EVENT_TICKET_QR:           ATTENDEE(),
  CERTIFICATE_READY_V4:      ATTENDEE(),
  CERTIFICATE_READY_V4_NO_ORG: ATTENDEE(),
  KIT_COLLECTION:            ATTENDEE(),
  EVENT_LOCATION:            ATTENDEE(),
  DONATION_RECEIPT:          ATTENDEE(),
  DONATION_80G_RECEIPT:      ATTENDEE(),
  APPLICATION_RECEIVED:      PLATFORM(),
  APPLICATION_STATUS:        PLATFORM(),
  SETTLEMENT_APPROVED:       PLATFORM(),
  SETTLEMENT_REJECTED:       PLATFORM(),
  SETTLEMENT_PAID:           PLATFORM(),
  PAYOUT_PROFILE_VERIFIED:   PLATFORM(),
  PAYOUT_PROFILE_REJECTED:   PLATFORM(),
  LICENSE_PURCHASED:         PLATFORM(),
  WALLET_RECHARGED:          PLATFORM(),
  SERVICE_PURCHASED:         PLATFORM(),
  SERVICE_PURCHASE_ADMIN:    PLATFORM(),
  ORGANIZER_REGISTERED:      PLATFORM(),
  CAPACITY_THRESHOLD:        PLATFORM(),
  CUSTOM_EMAIL:              MARKETING(),
  BROADCAST:                 MARKETING(),
}

// ─── Ownership scope (COM-1) ────────────────────────────────────────────────────
//
// Separates RegisterDesk PLATFORM lifecycle notifications (wallet, licensing,
// settlement, event review, auth/verification) from ORGANIZER→attendee event
// communications. This is the single ownership axis the Organizer workspace uses
// to decide which templates it may see/manage; Admin (future) will surface the
// platform-scoped ones. Derived from the existing audience `group` so there is
// ONE source of truth and NO duplicate registry.

export type NotificationScope = 'organizer' | 'platform'

export function notificationScope(type: NotificationType): NotificationScope {
  return NOTIFICATION_META[type]?.group === 'platform' ? 'platform' : 'organizer'
}

/** True when a notification type is an organizer-managed attendee communication. */
export function isOrganizerNotification(type: NotificationType): boolean {
  return notificationScope(type) === 'organizer'
}

// Reserved catalog names from the target architecture that have NO active
// dispatch path yet (Phase G1.0 confirmed these are not sent as emails today).
// Declared for documentation/forward-reference only — wiring them is a future
// phase and must not be faked here.
export const RESERVED_NOTIFICATION_TYPES = [
  'PAYMENT_SUCCESS',
  'SETTLEMENT_READY',
  'REMINDER',
  'PUSH_TEST',
] as const

// ─── Compile-time integrity: payload map ⇔ catalog must stay in lockstep ───────
type _CatalogHasPayload = NotificationType extends keyof NotificationPayloadMap ? true : never
type _PayloadHasCatalog = keyof NotificationPayloadMap extends NotificationType ? true : never
const _assertCatalog: _CatalogHasPayload = true
const _assertPayload: _PayloadHasCatalog = true
void _assertCatalog
void _assertPayload
