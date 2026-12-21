// The issued certificates a booking's own holder may download. Server-only; only reads.
//
// Found by the registration itself, so it does not matter whether the event ever had the old certificate settings
// record: events set up in the Certificate Center have none, and their tickets used to say "not enabled". A team member's
// certificate is never among them — the booking page belongs to the leader; members have their own.

import { Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import { isHolderCertificate } from './deliveryRecipients'
import type { Certificate } from './types'

export interface RegistrationCertificates {
  /** Valid ones, newest first. */
  standing: Certificate[]
  /** Certificates were issued and none is valid any more. `revoked` when one of them was revoked. */
  withdrawn: 'revoked' | 'replaced' | null
}

export async function registrationCertificates(registrationId: string, reg: { organizerUid?: string; eventSlug?: string }): Promise<RegistrationCertificates> {
  if (!reg.organizerUid) return { standing: [], withdrawn: null }
  const snap = await adminDb.collection(COLLECTIONS.CERTIFICATES)
    .where('organizerUid', '==', reg.organizerUid).where('registrationId', '==', registrationId).limit(60).get()
  const own = snap.docs.map(d => d.data() as Certificate).filter(c => isHolderCertificate(c) && c.eventSlug === reg.eventSlug)
  const at = (c: Certificate) => (c.generatedAt instanceof Timestamp ? c.generatedAt.toMillis() : 0)
  const standing = own.filter(c => c.status !== 'revoked' && c.status !== 'replaced').sort((a, b) => at(b) - at(a))
  return { standing, withdrawn: standing.length || !own.length ? null : own.some(c => c.status === 'revoked') ? 'revoked' : 'replaced' }
}
