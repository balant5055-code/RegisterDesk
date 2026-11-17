// Attendee Auth Batch E (G2) — may an APPROVED CONTACT of one event receive an attendee email code?
// Server-only.
//
// Before: a code went only to an email that already had a registration or a paid donation, so a person
// listed on an approved-contacts event — who must VERIFY their email before they may register — could
// never receive one (the only way out was creating an organizer account). This is the narrow fix.
//
// THE RULE — every condition must hold, decided from server data only:
//   1. The slug is well-formed and names an event whose access control is 'approved_contacts'.
//   2. The email is on that event's LIVE approved-contact list (lib/registrations/approvedContactAccess
//      · approvedContactEmails — the same normalisation the registration check uses). A contact the
//      organizer has removed is simply not on the list any more: removal revokes it.
//   3. The event is accepting registrations right now for at least one pass, judged by the EXISTING
//      registration gate (lib/registrations/gate · checkRegistrationGate): published (not draft /
//      pending review / cancelled / closed / archived), not taken down, licence active, registration
//      and pass sales windows open, and capacity not exhausted. No second copy of those rules exists.
//   4. ANY read failure answers false — fail CLOSED.
//
// It writes nothing (no registration, no donation, no account) and grants nothing by itself: a code only
// proves the email. The attendee portal stays scoped to that email's own records, and registering for the
// event still goes through the same approved-contact check on submit / create-order.

import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { checkRegistrationGate } from '@/lib/registrations/gate'
import { approvedContactEmails } from '@/lib/registrations/approvedContactAccess'

/** Event slugs are produced by slugify (lowercase a-z, 0-9, '-'); the wider charset only refuses less. */
export const EVENT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

/** Bounds the gate reads for an event with very many passes (the first open one is enough). */
export const MAX_PASSES_CHECKED = 20

export function isWellFormedEventSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && EVENT_SLUG_RE.test(slug)
}

/**
 * True only when `normalizedEmail` is an approved contact of the live, open event `eventSlug`.
 * Never throws: every failure is `false`.
 */
export async function approvedContactOtpEligible(eventSlug: unknown, normalizedEmail: string): Promise<boolean> {
  try {
    if (!isWellFormedEventSlug(eventSlug) || !normalizedEmail) return false

    const event = await getEventBySlug(eventSlug)
    if (!event) return false
    const accessControl = (event as { accessControl?: unknown }).accessControl
    if ((accessControl as { type?: unknown } | null)?.type !== 'approved_contacts') return false
    if (!approvedContactEmails(accessControl).has(normalizedEmail)) return false

    const passes = (event.pricing as { passes?: unknown } | null)?.passes
    const passIds = (Array.isArray(passes) ? passes : [])
      .map(p => (p && typeof p === 'object' ? (p as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string' && id !== '')
      .slice(0, MAX_PASSES_CHECKED)
    for (const passId of passIds) {
      if ((await checkRegistrationGate(eventSlug, passId)).allowed) return true
    }
    return false
  } catch {
    return false
  }
}
