// One WhatsApp attempt of one certificate: taken in a transaction before anything is reserved or sent, and recorded
// after. Server-only. The same rules as the email claim (./firestore claimCertificateEmail): two senders never both
// proceed, a message already sent is sent again only on an explicit resend, and an attempt whose outcome is unknown
// only after the organizer reviewed it.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { WhatsAppStatusEvent } from '@/lib/whatsapp/webhookStatus'
import { COLLECTIONS } from './constants'
import { MAX_DELIVERY_ATTEMPTS, whatsappState, type DeliveryIntent } from './delivery'
import { certificateStands, type Certificate, type CertificateWhatsAppStatus, type WhatsAppHistoryEntry } from './types'

const ref = (certificateId: string) => adminDb.collection(COLLECTIONS.CERTIFICATES).doc(certificateId)

/** The allowance record of attempt `n`. The first keeps the key used before CERT-P4, so an earlier message is found. */
export const whatsappUnitKey = (certificateId: string, attempt: number): string =>
  `wa_cert_${certificateId}${attempt > 1 ? `_a${attempt}` : ''}`
/** Is this key one of this certificate's own attempts? (It comes back from Meta with the delivery report.) */
export const isUnitKeyOf = (certificateId: string, key: string): boolean =>
  key === `wa_cert_${certificateId}` || new RegExp(`^wa_cert_${certificateId.replace(/[^\w-]/g, '')}_a[1-9][0-9]{0,2}$`).test(key)

export type WhatsAppRefusal = 'not_found' | 'not_valid' | 'busy' | 'needs_review' | 'already_sent' | 'not_failed' | 'too_soon' | 'too_many'
export interface WhatsAppClaim { unitKey: string; certificate: Certificate; previous: CertificateWhatsAppStatus | null }

export async function claimCertificateWhatsApp(
  certificateId: string, opts: { intent: DeliveryIntent; leaseMs: number; jobId?: string; minGapMs?: number },
): Promise<{ ok: true; claim: WhatsAppClaim } | { ok: false; reason: WhatsAppRefusal }> {
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref(certificateId))
    if (!snap.exists) return { ok: false as const, reason: 'not_found' as const }
    const c = snap.data() as Certificate
    if (!certificateStands(c)) return { ok: false as const, reason: 'not_valid' as const }
    const now = Date.now(), state = whatsappState(c, now)
    if (state === 'sending') return { ok: false as const, reason: 'busy' as const }
    // This run already took it: replaying the run sends nothing.
    if (opts.jobId && c.whatsappJobId === opts.jobId) return { ok: false as const, reason: state === 'unknown' ? 'needs_review' as const : 'already_sent' as const }
    if (state === 'unknown' && opts.intent !== 'resend_after_review') return { ok: false as const, reason: 'needs_review' as const }
    const resend = opts.intent === 'resend' || opts.intent === 'resend_after_review'
    if ((state === 'sent' || state === 'delivered') && !resend) return { ok: false as const, reason: 'already_sent' as const }
    if (opts.intent === 'retry_failed' && state !== 'failed') return { ok: false as const, reason: 'not_failed' as const }
    const last = c.whatsappAt instanceof Timestamp ? c.whatsappAt.toMillis() : 0
    if (resend && opts.minGapMs && now - last < opts.minGapMs) return { ok: false as const, reason: 'too_soon' as const }
    const attempts = c.whatsappAttempts ?? 0
    if (attempts >= MAX_DELIVERY_ATTEMPTS) return { ok: false as const, reason: 'too_many' as const }
    const unitKey = whatsappUnitKey(certificateId, attempts + 1)
    tx.update(ref(certificateId), {
      whatsappStatus: 'processing', whatsappLeaseExpiresAt: Timestamp.fromMillis(now + opts.leaseMs), whatsappAttempts: attempts + 1,
      whatsappUnitKey: unitKey, whatsappJobId: opts.jobId ?? null, whatsappAt: FieldValue.serverTimestamp(),
    })
    return { ok: true as const, claim: { unitKey, certificate: c, previous: c.whatsappStatus ?? null } }
  })
}

/** Nothing was attempted after all (no messages left, a switch was turned off): the certificate is as it was. */
export async function undoWhatsAppClaim(certificateId: string, claim: WhatsAppClaim): Promise<void> {
  const before = claim.certificate
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref(certificateId))
    const c = snap.data() as Certificate | undefined
    if (c?.whatsappStatus !== 'processing' || c.whatsappUnitKey !== claim.unitKey) return
    tx.update(ref(certificateId), {
      whatsappStatus: claim.previous, whatsappLeaseExpiresAt: null, whatsappAttempts: before.whatsappAttempts ?? 0,
      whatsappUnitKey: before.whatsappUnitKey ?? null, whatsappJobId: before.whatsappJobId ?? null, whatsappAt: before.whatsappAt ?? null,
    })
  })
}

/** Records how the attempt ended. A report from Meta that arrived first is never overwritten by the sender's own. */
export async function recordCertificateWhatsApp(certificateId: string, unitKey: string, entry: WhatsAppHistoryEntry): Promise<void> {
  await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref(certificateId))
    if (!snap.exists) return
    const c = snap.data() as Certificate
    const current = c.whatsappUnitKey === unitKey && c.whatsappStatus === 'processing'
    // Meta's own report of the same acceptance can arrive first.
    if (!current && entry.messageId && c.whatsappHistory?.some(h => h.messageId === entry.messageId)) return
    tx.update(ref(certificateId), {
      whatsappHistory: FieldValue.arrayUnion(entry),
      ...(current ? {
        whatsappStatus: entry.status, whatsappLeaseExpiresAt: null, whatsappAt: FieldValue.serverTimestamp(), whatsappMessageId: entry.messageId ?? null,
      } : {}),
    })
  })
}

const RANK: Record<CertificateWhatsAppStatus, number> = { processing: 0, unknown: 0, sent: 1, failed: 2, delivered: 3 }

/**
 * Meta's own report about a certificate message (the webhook verified who sent it). Applies only to the LATEST attempt:
 * a late report about an earlier message must not change what the organizer sees now. Order-safe and repeatable.
 */
export async function applyCertificateWhatsAppStatus(a: { certificateId: string; unitKey: string | null; event: WhatsAppStatusEvent }): Promise<boolean> {
  const { event } = a
  const status: CertificateWhatsAppStatus = event.status === 'read' ? 'delivered' : event.status
  const unitKey = a.unitKey ?? whatsappUnitKey(a.certificateId, 1)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref(a.certificateId))
    if (!snap.exists) return false
    const c = snap.data() as Certificate
    if (c.whatsappUnitKey ? c.whatsappUnitKey !== unitKey : unitKey !== whatsappUnitKey(a.certificateId, 1)) return false
    if (c.whatsappStatus && RANK[status] <= RANK[c.whatsappStatus]) return false
    const entry: WhatsAppHistoryEntry = {
      recipient: c.whatsappHistory?.at(-1)?.recipient ?? '', status, messageId: event.wamid,
      timestamp: new Date(event.timestampMs > 0 ? event.timestampMs : Date.now()).toISOString(),
      ...(status === 'failed' ? { error: event.error || 'WhatsApp could not deliver the message.' } : {}),
    }
    tx.update(ref(a.certificateId), {
      whatsappStatus: status, whatsappLeaseExpiresAt: null, whatsappAt: FieldValue.serverTimestamp(), whatsappMessageId: event.wamid,
      whatsappUnitKey: unitKey, whatsappAttempts: Math.max(1, c.whatsappAttempts ?? 0), whatsappHistory: FieldValue.arrayUnion(entry),
    })
    return true
  })
}
