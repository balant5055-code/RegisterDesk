// The certificate audit trail. Server-only.
//
// certificateHistory/{eventId}~{newest-first time}~{random} — one entry per lifecycle change, written in the SAME
// transaction as the change, and never updated. It is separate from the certificate on purpose: deleting a certificate
// removes its record and its file, not what happened to it. Clients cannot read it (Firestore rules deny by default); the
// organizer reads it through …/certificates/history, and the public verification page never does.

import { randomBytes } from 'crypto'
import { FieldPath, FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import type { Certificate, CertificateHistoryAction, CertificateHistoryEntry } from './types'

const col = () => adminDb.collection(COLLECTIONS.HISTORY)

/** The first certificate of a chain of replacements. Every entry of the chain carries it. */
export const rootCertificateId = (c: Pick<Certificate, 'certificateId' | 'rootCertificateId'>): string => c.rootCertificateId ?? c.certificateId

type Subject = Pick<Certificate, 'certificateId' | 'eventId' | 'organizerUid' | 'registrationId' | 'certificateType' | 'attendeeName'>
  & Partial<Pick<Certificate, 'rootCertificateId' | 'memberId'>>

/** Ids sort newest first within an event, so a page needs no composite index. `at` (server time) is the record. */
const historyId = (eventId: string) => `${eventId}~${String(1e14 - Date.now()).padStart(15, '0')}~${randomBytes(5).toString('hex')}`

export function stageHistory(
  tx: FirebaseFirestore.Transaction, cert: Subject, action: CertificateHistoryAction, actorUid: string | null,
  extra: Partial<Pick<CertificateHistoryEntry, 'reason' | 'previousCertificateId' | 'changes' | 'templateVersionId' | 'previousTemplateVersionId' | 'jobId' | 'requestId'>> = {},
): void {
  tx.create(col().doc(historyId(cert.eventId)), {
    action, certificateId: cert.certificateId, rootCertificateId: rootCertificateId(cert),
    eventId: cert.eventId, organizerUid: cert.organizerUid, registrationId: cert.registrationId,
    ...(cert.memberId ? { memberId: cert.memberId } : {}),
    certificateType: cert.certificateType, participantName: cert.attendeeName ?? '',
    actorUid, ...extra, at: FieldValue.serverTimestamp(),
  })
}

/** One page of an event's history, newest first — certificates that were deleted since included. */
export async function listEventHistory(
  eventId: string, organizerUid: string, opts: { limit: number; cursor?: string | null },
): Promise<{ entries: (CertificateHistoryEntry & { id: string })[]; nextCursor: string | null }> {
  const prefix = `${eventId}~`
  let q = col().orderBy(FieldPath.documentId())
  q = opts.cursor?.startsWith(prefix) ? q.startAfter(opts.cursor) : q.startAt(prefix)
  const snap = await q.endBefore(`${eventId}~~`).limit(opts.limit).get()
  return {
    entries: snap.docs.map(d => ({ ...(d.data() as CertificateHistoryEntry), id: d.id })).filter(e => e.organizerUid === organizerUid),
    nextCursor: snap.size === opts.limit ? snap.docs[snap.docs.length - 1].id : null,
  }
}

/** Everything recorded about one certificate and the ones it replaced or was replaced by, newest first. */
export async function listCertificateHistory(
  eventId: string, organizerUid: string, root: string,
): Promise<(CertificateHistoryEntry & { id: string })[]> {
  const snap = await col().where('rootCertificateId', '==', root).limit(200).get()
  return snap.docs.map(d => ({ ...(d.data() as CertificateHistoryEntry), id: d.id }))
    .filter(e => e.eventId === eventId && e.organizerUid === organizerUid)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}
