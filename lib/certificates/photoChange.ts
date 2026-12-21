// Changing the photo on a certificate record. Server-only.
//
// One transaction swaps the reference and files the photo it replaced, so two changes at once can neither lose the
// current photo nor strand an old one. The old picture is KEPT for a while: a wrong or malicious change can be undone by
// pointing the certificate back at it. The existing cleanup (tempPhotoCleanup) deletes it after that, and deleting the
// certificate deletes it at once, because both already work from this collection.

import { randomUUID } from 'node:crypto'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import type { PhotoProof } from './photoGrant'

/** A replaced photo waiting to be deleted. Not a grant: verifyCertificatePhotoGrant refuses any other purpose. */
export const PREVIOUS_PHOTO_PURPOSE = 'certificate_photo_previous' as const
export const PREVIOUS_PHOTO_KEEP_MS = 30 * 24 * 60 * 60 * 1_000

export async function changeCertificatePhoto(a: {
  certificateId: string
  eventSlug:     string
  /** The new object, or null to remove the photo. */
  photoKey:      string | null
  via:           PhotoProof
}): Promise<void> {
  const ref = adminDb.collection(COLLECTIONS.CERTIFICATES).doc(a.certificateId)
  await adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    const cert = snap.exists ? snap.data() as { status?: unknown; attendeePhotoKey?: unknown } : null
    if (!cert || cert.status === 'revoked' || cert.status === 'replaced') throw new Error('certificate_unavailable')
    const previous = typeof cert.attendeePhotoKey === 'string' ? cert.attendeePhotoKey : ''
    if (previous && previous !== a.photoKey) {
      txn.set(adminDb.collection('certificatePhotoGrants').doc(`previous_${randomUUID()}`), {
        purpose: PREVIOUS_PHOTO_PURPOSE, certificateId: a.certificateId, eventSlug: a.eventSlug, photoKey: previous,
        replacedVia: a.via, action: a.photoKey ? 'replaced' : 'removed',
        expiresAt: new Date(Date.now() + PREVIOUS_PHOTO_KEEP_MS), createdAt: FieldValue.serverTimestamp(),
      })
    }
    txn.update(ref, {
      attendeePhotoKey: a.photoKey ?? FieldValue.delete(),
      // Who changed it, as far as it was proved. No address or other personal detail.
      attendeePhotoChangedVia: a.via, attendeePhotoChangedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    })
  })
}
