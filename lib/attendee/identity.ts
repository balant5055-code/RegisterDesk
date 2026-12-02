// Attendee identity resolution — server-only.
// An attendee is identified by the email used during registration or donation.

import { adminDb } from '@/lib/firebase/admin'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION } from '@/lib/registrations/teamMembers'

/** Canonical email form used for lookups + storage (matches registration/submit). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * Attendee Auth Batch F (F4 · L-10) — the donation statuses that are a REAL, PAID donation: verified
 * ('successful') or paid and later refunded ('refunded' — the donor still has a receipt and history).
 * 'initiated' / 'pending' / 'failed' are attempts that never paid: typing an email into a donation
 * widget must not make that email eligible for a sign-in code, nor appear as donation history.
 */
export const PAID_DONATION_STATUSES = ['successful', 'refunded'] as const

export function isPaidDonationStatus(status: unknown): boolean {
  return typeof status === 'string' && (PAID_DONATION_STATUSES as readonly string[]).includes(status)
}

/**
 * Returns true if the normalized email appears as a registration attendee or as the donor of a
 * PAID donation (F4). Equality-only queries (single-field indexes merge) — no composite index.
 * Registration eligibility is unchanged.
 */
export async function attendeeEmailExists(normalizedEmail: string): Promise<boolean> {
  const donations = adminDb.collection('donations').where('donorEmail', '==', normalizedEmail)
  const [regSnap, ...donSnaps] = await Promise.all([
    adminDb.collection('registrations').where('attendee.email', '==', normalizedEmail).limit(1).get(),
    ...PAID_DONATION_STATUSES.map(s => donations.where('status', '==', s).limit(1).get()),
  ])
  if (!regSnap.empty || donSnaps.some(s => !s.empty)) return true
  // Team Registration 2.0 · Phase 7 — a team member whose own email is on the booking may sign in (email OTP proves
  // they own it) to reach THEIR ticket. Flag off: exactly as before.
  if (!await isTeamMembersV2Enabled()) return false
  const memSnap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).where('email', '==', normalizedEmail).limit(1).get()
  return !memSnap.empty
}
