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
// RD-NOTIFY-ADMIN-02 (2026-12-31) — the address used to be on the `.com` domain. RegisterDesk does not own that domain (it is
// parked for sale, with a null MX), so every admin alert since 2026-12-22 expired in SES after ~14 h of DNS retries. The
// platform's own domain is registerdesk.in. Senders now read the address through `adminAlertRecipient()`, which refuses
// (returns null) any address outside PLATFORM_MAIL_DOMAINS: a future edit to an unrelated domain fails loudly — the
// outbox records "no recipient email address", the ops alert reports it — instead of silently mailing someone else.
//
// Server-side only and deliberately not in Business Configuration: every config section that would fit is published
// to browsers by /api/config/public. PURE — no Firebase, no config — so any sender can import it. Never import it from
// a client component (tests/unit/adminAlertRecipient.test.ts enforces this).

/** The admin alert inbox. One address, one copy per notification. */
export const ADMIN_ALERT_EMAIL = 'admin@registerdesk.in'

/** The outbox delivery key for that recipient (the outbox's source-keyed mode records `delivered.admin`). */
export const ADMIN_ALERT_RECIPIENT_KEY = 'admin'

/** The mail domains RegisterDesk owns and operates. An admin recipient outside this list is refused. */
export const PLATFORM_MAIL_DOMAINS: readonly string[] = ['registerdesk.in']

/** The domain part of an address, lower-cased ('' when the address has no single `@`). */
export function mailDomainOf(address: string): string {
  const a = address.trim().toLowerCase()
  const at = a.indexOf('@')
  if (at < 1 || at !== a.lastIndexOf('@')) return ''
  return a.slice(at + 1)
}

/** PURE — `address` is a well-formed mailbox on one of the platform's own mail domains. */
export function isPlatformMailbox(address: string): boolean {
  const a = address.trim().toLowerCase()
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+$/.test(a)) return false
  return PLATFORM_MAIL_DOMAINS.includes(mailDomainOf(a))
}

let refusalLogged = false

/**
 * The admin alert recipient every sender must use — or null when ADMIN_ALERT_EMAIL is not on a platform domain.
 * Never falls back to another address. The refusal is logged once per process, without the address.
 */
export function adminAlertRecipient(): string | null {
  if (isPlatformMailbox(ADMIN_ALERT_EMAIL)) return ADMIN_ALERT_EMAIL
  if (!refusalLogged) {
    refusalLogged = true
    console.error('[admin-alerts] ADMIN_ALERT_EMAIL is not on a platform mail domain — admin alert email is refused until it is corrected')
  }
  return null
}
