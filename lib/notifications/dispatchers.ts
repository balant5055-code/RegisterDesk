// Email dispatch registry — maps each NotificationType to the concrete provider
// call that fulfils it. This is the ONLY module that knows which EmailProvider
// method / template a notification type resolves to. Business code never does.
//
// The mapped-type signature makes this table EXHAUSTIVE: adding a NotificationType
// without wiring a dispatcher here is a compile error, and each dispatcher is
// type-checked against that type's payload.

import type { EmailProvider, EmailResult } from '@/lib/email/provider'
import type { NotificationType, NotificationPayloadMap } from './catalog'
import { renderReviewEmail } from './templates/review'
import { renderPendingApprovalEmail } from './templates/pendingApproval'
import {
  renderLicensePurchasedEmail,
  renderOrganizerRegisteredEmail,
  renderCapacityThresholdEmail,
  renderWalletRechargedEmail,
  renderServicePurchasedEmail,
  renderServicePurchaseAdminEmail,
} from './templates/organizer'

export type EmailDispatcher<T extends NotificationType> = (
  provider: EmailProvider,
  payload:  NotificationPayloadMap[T],
) => Promise<EmailResult>

/**
 * A notification type that is deliberately WhatsApp-only. Returns the ordinary failure
 * shape rather than throwing, so an accidental email dispatch degrades exactly like any
 * other provider refusal instead of taking a request down.
 */
const NO_EMAIL_TRANSPORT = async (): Promise<EmailResult> => ({
  success: false,
  error:   'This notification is delivered on WhatsApp only.',
})

export const EMAIL_DISPATCHERS: { [T in NotificationType]: EmailDispatcher<T> } = {
  // Auth & onboarding
  EMAIL_VERIFICATION:        (p, x) => p.sendOtpEmail(x),
  ACCOUNT_WELCOME:           (p, x) => p.sendWelcomeEmail(x),

  // Event review — template owned by the engine (renderReviewEmail)
  EVENT_SUBMITTED:           (p, x) => p.sendCustomEmail(renderReviewEmail('submitted', x)),
  EVENT_APPROVED:            (p, x) => p.sendCustomEmail(renderReviewEmail('approved', x)),
  EVENT_REJECTED:            (p, x) => p.sendCustomEmail(renderReviewEmail('rejected', x)),
  EVENT_CHANGES_REQUESTED:   (p, x) => p.sendCustomEmail(renderReviewEmail('changes_requested', x)),
  EVENT_RESUBMITTED:         (p, x) => p.sendCustomEmail(renderReviewEmail('resubmitted', x)),

  // Registration lifecycle
  REGISTRATION_CONFIRMATION: (p, x) => p.sendRegistrationEmail(x),
  REGISTRATION_APPROVED:     (p, x) => p.sendRegistrationEmail(x),
  REGISTRATION_REJECTED:     (p, x) => p.sendRegistrationRejectedEmail(x),
  REGISTRATION_CANCELLED:    (p, x) => p.sendRegistrationCancelledEmail(x),
  TICKET_RESENT:             (p, x) => p.sendTicketEmail(x),
  EVENT_CANCELLED:           (p, x) => p.sendEventCancelledEmail(x),
  EVENT_UPDATED:             (p, x) => p.sendEventUpdatedEmail(x),
  REFUND_SUCCESS:            (p, x) => p.sendRefundConfirmationEmail(x),
  REGISTRATION_PENDING_APPROVAL: (p, x) => p.sendCustomEmail(renderPendingApprovalEmail(x)),
  WAITLIST_JOINED:           (p, x) => p.sendWaitlistJoinedEmail(x),
  WAITLIST_SPOT_AVAILABLE:   (p, x) => p.sendSpotAvailableEmail(x),
  CERTIFICATE_READY:         (p, x) => p.sendCertificateEmail(x),

  // Donations
  DONATION_RECEIPT:          (p, x) => p.sendDonationReceiptEmail(x),
  DONATION_80G_RECEIPT:      (p, x) => p.sendDonation80GEmail(x),

  // Applications
  APPLICATION_RECEIVED:      (p, x) => p.sendApplicationReceivedEmail(x),
  APPLICATION_STATUS:        (p, x) => p.sendApplicationStatusEmail(x),

  // Settlement & payout
  SETTLEMENT_APPROVED:       (p, x) => p.sendSettlementApprovedEmail(x),
  SETTLEMENT_REJECTED:       (p, x) => p.sendSettlementRejectedEmail(x),
  SETTLEMENT_PAID:           (p, x) => p.sendSettlementPaidEmail(x),
  PAYOUT_PROFILE_VERIFIED:   (p, x) => p.sendPayoutProfileVerifiedEmail(x),
  PAYOUT_PROFILE_REJECTED:   (p, x) => p.sendPayoutProfileRejectedEmail(x),

  // Billing lifecycle — engine-owned templates rendered to custom HTML
  LICENSE_PURCHASED:         (p, x) => p.sendCustomEmail(renderLicensePurchasedEmail(x)),
  WALLET_RECHARGED:          (p, x) => p.sendCustomEmail(renderWalletRechargedEmail(x)),
  SERVICE_PURCHASED:         (p, x) => p.sendCustomEmail(renderServicePurchasedEmail(x)),
  SERVICE_PURCHASE_ADMIN:    (p, x) => p.sendCustomEmail(renderServicePurchaseAdminEmail(x)),

  // Marketing / free-form
  // Platform → platform. Rendered here, like the other engine-owned templates, so the
  // route passes business facts only and never composes email content.
  ORGANIZER_REGISTERED:      (p, x) => p.sendCustomEmail(renderOrganizerRegisteredEmail(x)),
  CAPACITY_THRESHOLD:        (p, x) => p.sendCustomEmail(renderCapacityThresholdEmail(x)),

  CUSTOM_EMAIL:              (p, x) => p.sendCustomEmail(x),
  BROADCAST:                 (p, x) => p.sendCustomEmail(x),

  // ── WhatsApp-only notification types (RD-WA-BROADCAST-02) ──────────────────
  //
  // All THREE below are delivered on WhatsApp and have no email counterpart. The two
  // broadcast types give the composer an approved-template contract; the v2 registration
  // template is a dormant successor awaiting Meta approval and is not dispatched at all.
  //
  // This table is exhaustive by design, so they must appear here — and what they must NOT
  // do is silently fall back to a generic email, which would send an unstyled message
  // nobody wrote. They refuse instead, in the shape every caller already handles.
  //
  // The LIVE REGISTRATION_CONFIRMATION dispatcher above is untouched.
  REGISTRATION_CONFIRMATION_V2: NO_EMAIL_TRANSPORT,
  EVENT_TICKET_QR:           NO_EMAIL_TRANSPORT,
  CERTIFICATE_READY_V4:      NO_EMAIL_TRANSPORT,
  CERTIFICATE_READY_V4_NO_ORG: NO_EMAIL_TRANSPORT,
  KIT_COLLECTION:            NO_EMAIL_TRANSPORT,
  EVENT_LOCATION:            NO_EMAIL_TRANSPORT,
}
