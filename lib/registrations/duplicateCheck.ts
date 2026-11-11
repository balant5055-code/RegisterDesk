// RD-ATTENDEE-03A H2 — the ONE canonical duplicate-registration check.
//
// (RD-B3 Task 5 adds the Warn Only policy below — a reported match, never a block.)
//
// A registration is a "duplicate" when the organizer enabled limitPerEmail /
// limitPerMobile and a non-cancelled registration already exists for this event with
// the same email / phone. This single helper is reused by:
//   • the pre-payment pre-check route (check-duplicate) — blocks BEFORE payment,
//   • create-order + submit — the authoritative gate at registration time,
// so the rule lives in exactly one place. Server-only (Admin SDK). Never throws — a
// query failure (e.g. a missing index) degrades to "not a duplicate" so a transient
// infra issue never blocks a legitimate registration (the atomic transaction remains
// the final backstop).

import { adminDb } from '@/lib/firebase/admin'

export interface DuplicateCheckInput {
  slug:           string
  email?:         string
  phone?:         string
  limitPerEmail:  boolean
  limitPerMobile: boolean
}

export interface DuplicateCheckResult {
  duplicate: boolean
  field?:    'email' | 'mobile'
}

async function hasActiveRegistration(slug: string, field: 'email' | 'phone', value: string): Promise<boolean> {
  try {
    const snap = await adminDb
      .collection('registrations')
      .where('eventSlug', '==', slug)
      .where(`attendee.${field}`, '==', value)
      .limit(5)
      .get()
    // A cancelled registration frees the slot, so only a non-cancelled row counts.
    return snap.docs.some(d => d.data().status !== 'cancelled')
  } catch (err) {
    console.warn(`[duplicateCheck] ${field} query failed (missing index?):`, err)
    return false
  }
}

// ─── RD-B3 Task 5 · Duplicate Registration Handling ───────────────────────────
//
// The form builder's `duplicatePolicy` ('block' | 'warn' | 'allow') was configuration only.
//   warn   NOW IMPLEMENTED: a registration matching an existing active one (same email, or same
//          phone) is ALLOWED — the attendee is told first and confirms, and the registration is
//          stamped `duplicateWarning` so the organizer can see it. It never becomes a block.
//   block / allow / unset   unchanged: what refuses a duplicate is the per-email / per-mobile LIMIT
//          above (limitPerEmail / limitPerMobile), exactly as before. Enforcing 'block' as a new hard
//          rule would start refusing registrations on live events that never refused them.
// A LIMIT always wins: with limitPerEmail on, a same-email registration is refused whatever the policy.

export type DuplicatePolicy = 'block' | 'warn' | 'allow'

/** The stored policy, or null when a (legacy) form has none. */
export function resolveDuplicatePolicy(rules: { duplicatePolicy?: unknown } | null | undefined): DuplicatePolicy | null {
  const p = rules?.duplicatePolicy
  return p === 'block' || p === 'warn' || p === 'allow' ? p : null
}

export interface DuplicateWarning { field: 'email' | 'mobile' }

/**
 * Warn Only: does an active registration already use this email / phone? Checks only what a limit
 * does not already refuse. Never throws and never blocks — a query failure means "no warning".
 */
export async function findDuplicateWarning(input: DuplicateCheckInput & { policy: DuplicatePolicy | null }): Promise<DuplicateWarning | null> {
  if (input.policy !== 'warn') return null
  const email = input.email?.trim().toLowerCase()
  const phone = input.phone?.trim()
  if (!input.limitPerEmail && email && await hasActiveRegistration(input.slug, 'email', email)) return { field: 'email' }
  if (!input.limitPerMobile && phone && await hasActiveRegistration(input.slug, 'phone', phone)) return { field: 'mobile' }
  return null
}

/**
 * Returns whether registering would violate the event's per-email / per-mobile limit.
 * Email is matched case-insensitively (normalised to lowercase, matching how the
 * registration is stored); phone is matched on its trimmed value.
 */
export async function checkDuplicateRegistration(input: DuplicateCheckInput): Promise<DuplicateCheckResult> {
  const { slug, email, phone, limitPerEmail, limitPerMobile } = input

  if (limitPerEmail && email?.trim()) {
    if (await hasActiveRegistration(slug, 'email', email.trim().toLowerCase())) {
      return { duplicate: true, field: 'email' }
    }
  }
  if (limitPerMobile && phone?.trim()) {
    if (await hasActiveRegistration(slug, 'phone', phone.trim())) {
      return { duplicate: true, field: 'mobile' }
    }
  }
  return { duplicate: false }
}

/**
 * RD-B11 R2 — Warn Only must not turn the public duplicate pre-check into a lookup of who is
 * registered. A warning is only ever computed for identifiers the CALLER has proven they own: the
 * email when it equals the signed-in user's VERIFIED email, the mobile when it equals the user's
 * verified phone number (both from a verified Firebase ID token). Anyone else — a guest, or a
 * signed-in user typing someone else's address — gets no warning (the registration itself is
 * unaffected: Warn Only never blocks). Limit-based BLOCKING is unchanged: it must answer before
 * payment, and exists only where the organizer turned a limit on.
 */
export function warningLookupScope(
  input:  { email?: string; phone?: string },
  caller: { email?: string | null; emailVerified?: boolean; phone?: string | null } | null,
): { email?: string; phone?: string } {
  if (!caller) return {}
  const email = input.email?.trim().toLowerCase()
  const phone = input.phone?.trim()
  const ownEmail = caller.emailVerified === true && typeof caller.email === 'string' ? caller.email.trim().toLowerCase() : null
  const ownPhone = typeof caller.phone === 'string' && caller.phone.trim() ? caller.phone.trim() : null
  return {
    ...(email && ownEmail && email === ownEmail ? { email } : {}),
    ...(phone && ownPhone && phone === ownPhone ? { phone } : {}),
  }
}
