// lib/notifications/superAdminRecipients.ts
// The Super Admin email recipients, in a dependency-light module (moved out of servicePurchase so the
// notification outbox can use it without importing the licensing stack). Server-only.
//
// RD-NOTIFY-ADMIN-01 (2026-12-22) — every admin alert now goes to ONE address, ADMIN_ALERT_EMAIL. It used to go to
// the support inbox AND every ADMIN_UIDS account email; the support inbox forwards to an admin's own address, so each
// alert arrived twice in one inbox. The two functions keep their names and shapes so the outbox and every caller are
// unchanged; only the list they return changed. ADMIN_UIDS still decides who IS a Super Admin — it no longer decides
// who is emailed.

// RD-NOTIFY-ADMIN-02 — read through adminAlertRecipient(): an address outside the platform's own mail domains yields NO
// recipient (the outbox then records "no recipient email address" and retries — visible, never mailed elsewhere).
import { adminAlertRecipient, ADMIN_ALERT_RECIPIENT_KEY } from './adminAlertRecipient'

// Re-exported for callers that already import them from here.
export { canonicalMailbox, uniqueMailboxes } from './mailbox'

/** RD-SRCH-NTF WP2 · CP4 — one Super Admin recipient with the SOURCE it came from (never derived from the address). */
export interface SuperAdminRecipientSource {
  /** An internal id, no address: `admin` (ADMIN_ALERT_RECIPIENT_KEY). Older messages may hold `support` / `uid_<uid>`. */
  key: string
  email: string
}

/** The admin alert recipients: exactly one, ADMIN_ALERT_EMAIL — or none when it is not on a platform domain. */
export async function superAdminRecipients(): Promise<string[]> {
  const to = adminAlertRecipient()
  return to ? [to] : []
}

/**
 * RD-SRCH-NTF WP2 · CP4 — the same single recipient with its SOURCE key, for messages in the outbox's private
 * recipient mode (the service-purchase admin email), whose delivery records carry this key instead of the address.
 */
export async function superAdminRecipientSources(): Promise<SuperAdminRecipientSource[]> {
  const to = adminAlertRecipient()
  return to ? [{ key: ADMIN_ALERT_RECIPIENT_KEY, email: to }] : []
}
