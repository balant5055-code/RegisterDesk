// lib/notifications/adminAlertRecipient.ts
// RD-NOTIFY-ADMIN-01 — THE one address every platform ADMIN alert is emailed to (owner decision, 2026-12-22).
//
// Every Super Admin alert used to go to TWO places: the support inbox (branding.supportEmail) AND every ADMIN_UIDS
// account email. Recipients were de-duplicated by mailbox, but the support inbox forwards to an admin's own address —
// a mail-server setting this code cannot see — so every alert arrived twice in one inbox, with different To: lines.
//
// Now there is exactly one admin recipient. It covers every admin alert path:
//   • the notification outbox, audience { kind: 'super_admins' } (both recipient modes — superAdminRecipients.ts)
//   • the critical operations alert (lib/operations/alertDelivery.ts)
//   • the new-organizer notice (app/api/auth/verify-otp/route.ts)
// It does NOT cover organizer, attendee, contact-enquiry (SUPPORT_EMAIL) or other transactional email.
//
// Server-side only and deliberately not in Business Configuration: every config section that would fit is published
// to browsers by /api/config/public. PURE — no Firebase, no config — so any sender can import it.

/** The admin alert inbox. One address, one copy per notification. */
export const ADMIN_ALERT_EMAIL = 'admin@registerdesk.com'

/** The outbox delivery key for that recipient (the outbox's source-keyed mode records `delivered.admin`). */
export const ADMIN_ALERT_RECIPIENT_KEY = 'admin'
