// lib/notifications/superAdminRecipients.ts
// The Super Admin email recipients, in a dependency-light module (moved out of servicePurchase so the
// notification outbox can use it without importing the licensing stack). Server-only.

import { adminAuth } from '@/lib/firebase/admin'
import { getBrandingConfig } from '@/lib/config/resolveBrandingConfig'
import { uniqueMailboxes, canonicalMailbox } from './mailbox'

// Re-exported for callers that already import them from here.
export { canonicalMailbox, uniqueMailboxes } from './mailbox'

/** RD-SRCH-NTF WP2 · CP4 — one Super Admin recipient with the SOURCE it came from (never derived from the address). */
export interface SuperAdminRecipientSource {
  /** `support` (the branding support inbox) or `uid_<adminUid>` (an ADMIN_UIDS account): an internal id, no address. */
  key: string
  email: string
}

/** Every configured address in list order, with its source: the support inbox first, then each ADMIN_UIDS account. */
async function collectSuperAdminAddresses(): Promise<SuperAdminRecipientSource[]> {
  const found: SuperAdminRecipientSource[] = []
  const support = (await getBrandingConfig().catch(() => null))?.supportEmail
  if (typeof support === 'string') found.push({ key: 'support', email: support })
  const uids = [...new Set((process.env.ADMIN_UIDS ?? '').split(',').map(u => u.trim()).filter(Boolean))].slice(0, 100)
  if (uids.length) {
    const res = await adminAuth.getUsers(uids.map(uid => ({ uid }))).catch(() => null)
    for (const u of res?.users ?? []) if (!u.disabled && u.email) found.push({ key: `uid_${u.uid.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 140)}`, email: u.email })
  }
  return found
}

/**
 * The Super Admin email recipients: the platform support inbox (branding.supportEmail) plus the
 * account email of every uid in ADMIN_UIDS (the Super Admin list — never the legacy admin:true claim).
 * De-duplicated by MAILBOX (canonicalMailbox); an address that cannot be resolved is skipped, never
 * guessed. A support inbox that FORWARDS to an admin's address is a mail-server setting this code
 * cannot see: that still delivers two copies, by configuration, not by a repeated send.
 */
export async function superAdminRecipients(): Promise<string[]> {
  return uniqueMailboxes((await collectSuperAdminAddresses()).map(r => r.email))
}

/**
 * RD-SRCH-NTF WP2 · CP4 — the same recipients as superAdminRecipients(), in the same order and de-duplicated the same
 * way (by mailbox, first one wins), each with its SOURCE key. Used by messages in the outbox's private recipient mode
 * (the service-purchase admin email), whose delivery records carry these keys instead of address-derived ones.
 */
export async function superAdminRecipientSources(): Promise<SuperAdminRecipientSource[]> {
  const seen = new Set<string>()
  const out: SuperAdminRecipientSource[] = []
  for (const r of await collectSuperAdminAddresses()) {
    const email = typeof r.email === 'string' ? r.email.trim() : ''
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) continue                // the same validity rule as uniqueMailboxes
    const mailbox = canonicalMailbox(email)
    if (seen.has(mailbox)) continue
    seen.add(mailbox)
    out.push({ key: r.key, email })
  }
  return out
}
