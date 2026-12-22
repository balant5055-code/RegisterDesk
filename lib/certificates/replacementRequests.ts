// Requests for the 3rd design replacement of ONE issued certificate, and the Super Admin's decision. Server-only.
//
//   certificateReplacementRequests/{certificateId}~3~{attempt}
//     { certificateId, rootCertificateId, eventId, eventSlug, eventName, organizerUid, requestedBy, registrationId,
//       participantName, certificateType, replacement: 3, attempt, reason, status, createdAt,
//       decidedBy?, decidedAt?, decisionReason?, usedAt?, usedBy? }
//
// The allowance itself (2 free, the 3rd only once approved, nothing agreed after it) is lib/certificates/designAllowance.ts,
// enforced where a replacement is claimed and saved (firestore.ts claimDesignUpdate / commitDesignUpdate). This module only
// moves a request through pending → approved | rejected; an approved one becomes `used` in the replacement's own commit.
//
// Every change is ONE transaction with its record: the request, the certificate's pointer (designReplacementRequest), the
// certificate history and — on submit — the Super Admin email + in-app item (one outbox message, staged with it), or — on a
// decision — the admin audit row. Ids are deterministic, so a repeated or concurrent submit makes one request, and a
// decision is taken once. Nobody else is notified: the participant never hears about a request or a decision.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { certificateReplacementAlert } from '@/lib/notifications/actionAlerts'
import { istNow, scheduleOutboxDelivery, stageOutboxMessage } from '@/lib/notifications/outbox'
import { resolveOrganizerEmailIdentity } from '@/lib/organizer/emailIdentity'
import { COLLECTIONS, CERTIFICATE_TYPE_LABELS } from './constants'
import {
  APPROVABLE_REPLACEMENT, DESIGN_DECISION_REASON_MAX, DESIGN_DECISION_REASON_MIN, DESIGN_REQUEST_REASON_MAX, DESIGN_REQUEST_REASON_MIN,
  designAllowance, designAllowanceRefusal, FREE_DESIGN_REPLACEMENTS, type DesignAllowance, type DesignRequestRef, type DesignRequestStatus,
} from './designAllowance'
import { listCertificateHistory, rootCertificateId, stageHistory } from './history'
import { certificateStands, type Certificate, type CertificateHistoryEntry } from './types'

const requests = () => adminDb.collection(COLLECTIONS.REPLACEMENT_REQUESTS)
const certificates = () => adminDb.collection(COLLECTIONS.CERTIFICATES)

export class ReplacementRequestError extends Error {
  constructor(public status: 400 | 403 | 404 | 409, message: string, public code?: string) {
    super(message)
    this.name = 'ReplacementRequestError'
  }
}

export const REQUEST_ID_RE = /^[\w-]{1,64}~3~\d{1,4}$/

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const iso = (v: unknown): string | null =>
  v && typeof (v as { toDate?: () => Date }).toDate === 'function' ? (v as { toDate: () => Date }).toDate().toISOString() : null

// ─── Organizer: ask ────────────────────────────────────────────────────────────

/**
 * Asks for the 3rd design replacement of one certificate of the organizer's event. Only when its 2 free replacements are
 * used, it has no approval, and no request is waiting; after a rejection it can be asked again. A repeat while one is
 * waiting returns that one (`created: false`).
 */
export async function submitDesignReplacementRequest(a: {
  eventId: string; organizerUid: string; callerUid: string; certificateId: string; reason: unknown
}): Promise<{ request: DesignRequestRef; created: boolean; allowance: DesignAllowance }> {
  const reason = clean(a.reason, DESIGN_REQUEST_REASON_MAX)
  if (reason.length < DESIGN_REQUEST_REASON_MIN) {
    throw new ReplacementRequestError(400, `Say why this certificate needs another design (at least ${DESIGN_REQUEST_REASON_MIN} characters).`)
  }
  const identity = await resolveOrganizerEmailIdentity(a.organizerUid).catch(() => ({ name: '', email: '' }))
  const certRef = certificates().doc(a.certificateId)
  const out = await adminDb.runTransaction(async tx => {
    const snap = await tx.get(certRef)
    const c = snap.exists ? snap.data() as Certificate : null
    if (!c || c.organizerUid !== a.organizerUid || c.eventId !== a.eventId) throw new ReplacementRequestError(404, 'Certificate not found')
    if (!certificateStands(c)) throw new ReplacementRequestError(409, 'This certificate is revoked or was replaced, so its design can’t be replaced.')
    const allowance = designAllowance(c)
    if (allowance.state === 'pending' && allowance.request) return { request: allowance.request, created: false, allowance, alertId: null }
    if (!allowance.canRequest) {
      throw new ReplacementRequestError(409, allowance.canReplace
        ? 'This certificate can still be replaced without approval.'
        : designAllowanceRefusal(allowance) ?? 'This certificate can’t be replaced again.')
    }
    const attempt = (allowance.request?.status === 'rejected' ? allowance.request.attempt : 0) + 1
    const requestId = `${c.certificateId}~3~${attempt}`
    const request: DesignRequestRef = { requestId, status: 'pending', reason, requestedAt: new Date().toISOString(), attempt }
    tx.create(requests().doc(requestId), {
      certificateId: c.certificateId, rootCertificateId: rootCertificateId(c), eventId: c.eventId, eventSlug: c.eventSlug,
      eventName: c.eventName ?? '', organizerUid: c.organizerUid, requestedBy: a.callerUid, registrationId: c.registrationId,
      participantName: c.attendeeName ?? '', certificateType: c.certificateType,
      replacement: APPROVABLE_REPLACEMENT, attempt, reason, status: 'pending' satisfies DesignRequestStatus,
      replacementsAtRequest: allowance.used, createdAt: FieldValue.serverTimestamp(),
    })
    tx.update(certRef, { designReplacementRequest: request, updatedAt: FieldValue.serverTimestamp() })
    stageHistory(tx, c, 'design_replacement_requested', a.callerUid, { reason, requestId })
    const alert = certificateReplacementAlert({
      requestId, certificateId: c.certificateId, attempt, eventId: c.eventId, eventName: c.eventName ?? '',
      organizer: { uid: c.organizerUid, name: identity.name, email: identity.email }, when: istNow(),
    })
    stageOutboxMessage(tx, alert)
    return { request, created: true, allowance: { ...allowance, state: 'pending' as const, canRequest: false, request }, alertId: alert.id }
  })
  if (out.alertId) scheduleOutboxDelivery(out.alertId)
  return { request: out.request, created: out.created, allowance: out.allowance }
}

// ─── Super Admin: decide ───────────────────────────────────────────────────────

export type DesignDecision = 'approve' | 'reject'

/**
 * Approves or rejects ONE pending request, with a reason. Approving allows exactly one more design replacement of the
 * certificate in the request, and only while it still needs it (2 replacements used, no approval yet). Taken once: the
 * same decision again returns `changed: false`; the other decision is refused. A Super Admin can't decide a request
 * of their own workspace, or one they asked for.
 */
export async function decideDesignReplacementRequest(a: {
  adminUid: string; requestId: string; action: DesignDecision; reason: unknown
}): Promise<{ status: DesignRequestStatus; changed: boolean }> {
  if (!REQUEST_ID_RE.test(a.requestId)) throw new ReplacementRequestError(404, 'Request not found')
  const reason = clean(a.reason, DESIGN_DECISION_REASON_MAX)
  if (reason.length < DESIGN_DECISION_REASON_MIN) throw new ReplacementRequestError(400, 'A reason is required for the decision.')
  const ref = requests().doc(a.requestId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) throw new ReplacementRequestError(404, 'Request not found')
    const r = snap.data() as { certificateId: string; eventId: string; organizerUid: string; requestedBy: string; status: DesignRequestStatus }
    const certRef = certificates().doc(r.certificateId)
    const certSnap = await tx.get(certRef)
    const wanted: DesignRequestStatus = a.action === 'approve' ? 'approved' : 'rejected'
    if (r.status !== 'pending') {
      if (r.status === wanted || (wanted === 'approved' && r.status === 'used')) return { status: r.status, changed: false }
      throw new ReplacementRequestError(409, `This request was already ${r.status === 'used' ? 'approved' : r.status}.`, 'ALREADY_DECIDED')
    }
    if (a.adminUid === r.organizerUid || a.adminUid === r.requestedBy) {
      throw new ReplacementRequestError(403, 'You can’t decide a request from your own workspace. Another Super Admin has to review it.', 'OWN_REQUEST')
    }
    const c = certSnap.exists ? certSnap.data() as Certificate : null
    const current = !!c && c.eventId === r.eventId && c.organizerUid === r.organizerUid && c.designReplacementRequest?.requestId === a.requestId
    if (a.action === 'approve') {
      const allowance = c ? designAllowance(c) : null
      if (!c || !current || !certificateStands(c) || allowance?.state !== 'pending') {
        throw new ReplacementRequestError(409, 'The certificate changed since this request (it was revoked, replaced or deleted), so there is nothing to approve. Reject it instead.', 'STALE')
      }
    }
    const decidedAt = new Date().toISOString()
    tx.update(ref, { status: wanted, decidedBy: a.adminUid, decidedAt: FieldValue.serverTimestamp(), decisionReason: reason })
    if (c && current) {
      tx.update(certRef, {
        ...(a.action === 'approve' ? { designReplacementGrants: FieldValue.increment(1) } : {}),
        'designReplacementRequest.status': wanted, 'designReplacementRequest.decisionReason': reason,
        'designReplacementRequest.decidedAt': decidedAt, updatedAt: FieldValue.serverTimestamp(),
      })
      stageHistory(tx, c, a.action === 'approve' ? 'design_replacement_approved' : 'design_replacement_rejected', a.adminUid, { reason, requestId: a.requestId })
    }
    stageAdminAudit(tx, {
      adminUid: a.adminUid, actorRole: 'super_admin', action: a.action === 'approve' ? 'certificate_replacement.approved' : 'certificate_replacement.rejected',
      entityType: 'certificate_replacement_request', entityId: a.requestId, reason,
      before: { status: 'pending' }, after: { status: wanted },
      metadata: { certificateId: r.certificateId, eventId: r.eventId, organizerUid: r.organizerUid },
    })
    return { status: wanted, changed: true }
  })
}

// ─── Super Admin: read ─────────────────────────────────────────────────────────

export interface ReplacementRequestRow {
  requestId: string; certificateId: string; eventId: string; eventSlug: string; eventName: string; organizerUid: string
  participantName: string; certificateType: string; attempt: number; reason: string; status: DesignRequestStatus
  createdAt: string | null; decidedAt: string | null; decidedBy: string | null; decisionReason: string | null; usedAt: string | null
}

function row(id: string, d: FirebaseFirestore.DocumentData): ReplacementRequestRow {
  return {
    requestId: id, certificateId: String(d.certificateId ?? ''), eventId: String(d.eventId ?? ''), eventSlug: String(d.eventSlug ?? ''),
    eventName: String(d.eventName ?? ''), organizerUid: String(d.organizerUid ?? ''), participantName: String(d.participantName ?? ''),
    certificateType: String(d.certificateType ?? ''), attempt: Number(d.attempt ?? 1), reason: String(d.reason ?? ''),
    status: d.status as DesignRequestStatus, createdAt: iso(d.createdAt), decidedAt: iso(d.decidedAt),
    decidedBy: typeof d.decidedBy === 'string' ? d.decidedBy : null, decisionReason: typeof d.decisionReason === 'string' ? d.decisionReason : null,
    usedAt: iso(d.usedAt),
  }
}

/**
 * Requests of one status (bounded), or the newest of all, newest first. One status is filtered IN the query — never after
 * a limit — so an old pending request can't fall off the list behind newer decided ones. Each query uses one field only
 * (an equality filter, or one ordering): no composite index.
 */
export async function listDesignReplacementRequests(status: DesignRequestStatus | null, limit = 200): Promise<ReplacementRequestRow[]> {
  const snap = status
    ? await requests().where('status', '==', status).limit(limit).get()
    : await requests().orderBy('createdAt', 'desc').limit(limit).get()
  const rows = snap.docs.map(d => row(d.id, d.data()))
  return status ? rows.sort((a, b) => (a.createdAt ?? '') < (b.createdAt ?? '') ? 1 : -1) : rows
}

export interface ReplacementRequestDetail extends ReplacementRequestRow {
  organizer: { uid: string; name: string; email: string }
  certificateTypeLabel: string
  certificate: {
    exists: boolean; status: string | null; issuedAt: string | null; templateVersionId: string | null
    replacementsUsed: number; freeReplacements: number; approvedExtra: number; allowanceState: DesignAllowance['state'] | null
  }
  history: { id: string; action: CertificateHistoryEntry['action']; at: string | null; actorUid: string | null; reason: string | null; requestId: string | null }[]
  earlierRequests: Pick<ReplacementRequestRow, 'requestId' | 'status' | 'reason' | 'decisionReason' | 'createdAt' | 'decidedAt'>[]
}

/** Everything the Super Admin decides on: the event, organizer, participant, certificate and its replacement history. */
export async function getDesignReplacementRequest(requestId: string): Promise<ReplacementRequestDetail | null> {
  if (!REQUEST_ID_RE.test(requestId)) return null
  const snap = await requests().doc(requestId).get()
  if (!snap.exists) return null
  const r = row(snap.id, snap.data()!)
  const root = String(snap.data()!.rootCertificateId ?? r.certificateId)
  const [certSnap, organizer, history, earlier] = await Promise.all([
    certificates().doc(r.certificateId).get(),
    resolveOrganizerEmailIdentity(r.organizerUid).catch(() => ({ name: '', email: '' })),
    listCertificateHistory(r.eventId, r.organizerUid, root),
    requests().where('certificateId', '==', r.certificateId).limit(20).get(),
  ])
  const c = certSnap.exists ? certSnap.data() as Certificate : null
  const allowance = c ? designAllowance(c) : null
  return {
    ...r,
    organizer: { uid: r.organizerUid, name: organizer.name, email: organizer.email },
    certificateTypeLabel: CERTIFICATE_TYPE_LABELS[r.certificateType as keyof typeof CERTIFICATE_TYPE_LABELS] ?? r.certificateType,
    certificate: {
      exists: !!c, status: c?.status ?? null, issuedAt: iso(c?.generatedAt), templateVersionId: c?.templateVersionId ?? null,
      replacementsUsed: allowance?.used ?? 0, freeReplacements: FREE_DESIGN_REPLACEMENTS, approvedExtra: allowance?.granted ?? 0,
      allowanceState: allowance?.state ?? null,
    },
    history: history.map(e => ({
      id: e.id, action: e.action, at: iso(e.at), actorUid: e.actorUid ?? null, reason: e.reason ?? null, requestId: e.requestId ?? null,
    })),
    earlierRequests: earlier.docs.filter(d => d.id !== requestId).map(d => row(d.id, d.data()))
      .map(({ requestId: id, status, reason, decisionReason, createdAt, decidedAt }) => ({ requestId: id, status, reason, decisionReason, createdAt, decidedAt }))
      .sort((x, y) => (x.createdAt ?? '') < (y.createdAt ?? '') ? 1 : -1),
  }
}
