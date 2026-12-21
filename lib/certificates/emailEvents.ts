// What the email provider reports later about a certificate email: delivered, or returned. Server-only.
//
// Found by the provider's own message id, recorded when the email was accepted (firestore recordCertificateEmail), so it
// always concerns the LATEST email of that certificate; a report about an earlier one finds nothing. Called by the
// signature-checked webhooks only. Order-safe and repeatable.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import type { Certificate, EmailHistoryEntry } from './types'

export async function applyCertificateEmailEvent(messageId: string, event: 'delivered' | 'bounced'): Promise<{ organizerUid: string; email: string } | null> {
  if (!messageId) return null
  const found = await adminDb.collection(COLLECTIONS.CERTIFICATES).where('emailMessageId', '==', messageId).limit(1).get()
  if (found.empty) return null
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(found.docs[0].ref)
    if (!snap.exists) return null
    const c = snap.data() as Certificate
    const status = event === 'delivered' ? 'delivered' as const : 'failed' as const
    // A returned email is final: a delivery report that arrives after it changes nothing.
    if (c.emailMessageId === messageId && (c.emailStatus === 'sent' || (c.emailStatus === 'delivered' && status === 'failed'))) {
      const entry: EmailHistoryEntry = {
        recipient: c.attendeeEmail, provider: c.emailHistory?.findLast(h => h.messageId === messageId)?.provider ?? 'email',
        status, timestamp: new Date().toISOString(), messageId, ...(status === 'failed' ? { error: 'The email was returned: this address does not accept it.' } : {}),
      }
      tx.update(snap.ref, { emailStatus: status, emailHistory: FieldValue.arrayUnion(entry) })
    }
    return { organizerUid: c.organizerUid, email: c.attendeeEmail }
  })
}
