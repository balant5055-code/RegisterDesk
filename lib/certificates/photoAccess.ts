// WHO may see or change the photo on a certificate. Server-only. The one place this is decided.
//
// A public lookup needs a single value (an email, a mobile, a bib printed on the results page), so it proves nothing about
// who is asking. It opens the certificate WITHOUT a photo and nothing more. A photo — uploading, replacing, removing,
// viewing, or downloading a PDF that contains one — needs one of:
//   • the ticket code of THIS certificate's own ticket (a team member's own code for a member certificate), or
//   • a signed-in attendee whose email owns the registration (as before), or
//   • the organizer, or the certificate's permanent link token, for downloads (as before).
// No account and no emailed code is required.
//
// KNOWN LIMIT (accepted by the owner, 2026-12-17): the public ticket lookup returns the ticket code to someone who knows
// the registered mobile number. The code therefore stops guessing by bib, name, email or certificate number; it does not
// stop a person who has that number.

import { adminDb } from '@/lib/firebase/admin'
import { requireAttendee } from '@/lib/attendee/auth'
import { loadOwnedRegistration } from '@/lib/registrations/attendeePhoto'
import { REGISTRATION_MEMBERS_COLLECTION } from '@/lib/registrations/teamMembers'
import { consumeSharedLimit, type SharedLimitResult } from '@/lib/rateLimit/shared'
import { timingSafeEqualStr } from '@/lib/security/timingSafe'
import { verifyPhotoDownloadCapability } from './downloadCapability'
import type { Certificate, CertificateLayout } from './types'

type CertificateRef = Pick<Certificate, 'certificateId' | 'eventSlug' | 'registrationId'> & { memberId?: string | null }

// ─── Limits shared by every server instance, and independent of the caller's address ─────

/** Ticket-code attempts for one certificate. A code is ~5x10^11 combinations; this only bounds noise. */
export const consumeTicketCodeAttempt = (c: CertificateRef): Promise<SharedLimitResult> =>
  consumeSharedLimit({ scope: 'cert-photo-ticket-code-hour', key: `${c.eventSlug}|${c.certificateId}`, limit: 10, windowSeconds: 60 * 60 })

/** Photo changes (upload, replace, remove) for one certificate. */
export const consumePhotoChange = (c: { eventSlug: string; certificateId: string }): Promise<SharedLimitResult> =>
  consumeSharedLimit({ scope: 'cert-photo-change-day', key: `${c.eventSlug}|${c.certificateId}`, limit: 10, windowSeconds: 24 * 60 * 60 })

// ─── Proofs ────────────────────────────────────────────────────────────────────────

const normalizeCode = (v: unknown): string => typeof v === 'string' ? v.replace(/\s+/g, '').toUpperCase() : ''

/**
 * Is `supplied` the code of this certificate's own ticket? The ticket is found from the certificate record, never from
 * the code, so another person's valid code is simply a wrong one.
 */
export async function ticketCodeMatches(cert: CertificateRef, supplied: string): Promise<boolean> {
  const code = normalizeCode(supplied)
  if (!code || code.length > 64 || !cert.registrationId) return false
  const snap = cert.memberId
    ? await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(cert.memberId).get()
    : await adminDb.collection('registrations').doc(cert.registrationId).get()
  const ticket = snap.exists ? snap.data() as { eventSlug?: unknown; registrationId?: unknown; ticketCode?: unknown } : null
  if (!ticket || ticket.eventSlug !== cert.eventSlug) return false
  if (cert.memberId && ticket.registrationId !== cert.registrationId) return false
  const stored = normalizeCode(ticket.ticketCode)
  return stored !== '' && timingSafeEqualStr(code, stored)
}

/**
 * Does the design print something that gives the ticket away? The certificate itself is public to anyone with a bib, so a
 * printed ticket code — or a registration id, whose ticket page shows the code — is no longer a secret. Such a
 * certificate takes the signed-in proof only.
 */
export function layoutRevealsTicket(layout: CertificateLayout | null | undefined): boolean {
  return /\{\{\s*(ticketCode|registrationId)\s*\}\}/.test(JSON.stringify(layout?.elements ?? []))
}

/** A signed-in attendee whose verified email owns the certificate's registration. */
export async function attendeeOwnsCertificate(cert: Pick<Certificate, 'registrationId'>): Promise<'owner' | 'other' | 'signed_out'> {
  const session = await requireAttendee()
  if (!session) return 'signed_out'
  if (!cert.registrationId) return 'other'
  return (await loadOwnedRegistration(cert.registrationId, session.normalizedEmail)).ok ? 'owner' : 'other'
}

/** May this (non-organizer) download contain a photo? */
export async function mayDownloadWithPhoto(cert: Certificate, token: string): Promise<boolean> {
  if (verifyPhotoDownloadCapability(cert.certificateId, cert.eventSlug, token)) return true
  if (token && cert.verificationToken && timingSafeEqualStr(token, cert.verificationToken)) return true
  // A session that cannot be read is no proof: the certificate is still served, without the photo.
  return (await attendeeOwnsCertificate(cert).catch(() => 'signed_out')) === 'owner'
}

/** A photo was already printed into the stored PDF when the certificate was issued. */
export function issuedWithPhoto(cert: Pick<Certificate, 'data'>): boolean {
  const key = (cert.data as { attendeePhotoKey?: unknown } | null | undefined)?.attendeePhotoKey
  return typeof key === 'string' && key.trim() !== ''
}
