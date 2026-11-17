// RD-CHECKIN-AUDIT Gap B — the organizer-approved HANDOVER of a removed operator's offline scans.
//
// THE PROBLEM. An offline admission is queued on the gate device under the operator who scanned it, and it
// replays under that operator's account only (lib/checkin/offlineSync.isReplayable). Removing a staff member
// deletes their sign-in, so their unsynced admissions could never reach the server: real people let in at
// the gate, stranded on one device with no owner.
//
// THE RULE. An owner or manager — a holder of `registrations`, the same authority that may waive a price —
// explicitly approves a handover, with a reason, for ONE removed operator at ONE event, naming the exact
// tickets it covers. The approval is a server record (`checkinHandovers/{id}`), not a browser flag:
//
//   • the scan route admits a handover replay only against that record — same workspace, same event, the
//     same original operator, a ticket the record names, the approver as the caller, not expired;
//   • the admission is attributed to the ORIGINAL operator (`checkedInBy`, history `operatorUid`), and the
//     approver is recorded beside it as the one who synchronised it (`checkedInSyncedBy`, `syncedByUid`),
//     with the handover id — the original operator is never silently replaced;
//   • only an operator the server can show was REMOVED from this workspace qualifies. An active or suspended
//     account is refused (it can still sign in and sync its own scans), and an account with no link to this
//     workspace is indistinguishable from "not found" — no cross-workspace handover, no name leak.
//
// Duplicate admission stays impossible: the scan transaction re-reads `checkedIn`, so a handover replay of an
// attendee already admitted answers "already checked in" and records nothing.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb, adminAuth } from '@/lib/firebase/admin'
import { resolveTeamAccess } from '@/lib/team/access'
import type { WorkspaceContext } from '@/lib/team/workspace'
import {
  HANDOVER_TTL_MS, HANDOVER_MAX_TICKETS, HANDOVER_REASON_MIN, HANDOVER_REASON_MAX,
  canApproveHandover, normalizeHandoverTicket,
} from '@/lib/checkin/handoverRules'

export { canApproveHandover, normalizeHandoverTicket }

export const HANDOVER_COLLECTION  = 'checkinHandovers'

/**
 * How "removed from this workspace" was established:
 *   staff_tombstone    — staffAccounts/{uid} status 'removed', owned by this workspace
 *   team_audit         — this workspace's `staff.removed` audit entry names the staff id (profile hard-deleted)
 *   member_audit       — this workspace's `team.removed` audit entry names the member's uid (removals from now on)
 *   member_audit_email — a removal recorded before the uid was logged: this workspace's `team.removed` entry
 *                        names an email, and that uid's Firebase sign-in email is the SAME address AND verified
 */
export type RemovalEvidence = 'staff_tombstone' | 'team_audit' | 'member_audit' | 'member_audit_email'

export type OperatorStanding =
  | { standing: 'removed';          name: string | null; evidence: RemovalEvidence }
  | { standing: 'active' | 'suspended' | 'owner'; name: string | null }
  | { standing: 'not_in_workspace' }

/**
 * Where an operator stands in THIS workspace, decided from server records only.
 *
 * "Removed" needs positive evidence that the account was a staff operator of this workspace and was removed:
 *   • a `staffAccounts/{uid}` tombstone (status 'removed') owned by this workspace — the Staff remediation's
 *     model, which keeps the profile so historical names survive; or
 *   • where the profile was hard-deleted (the model before it), the workspace's own `staff.removed` team
 *     audit entry naming that staff id.
 * And in both cases no ACTIVE membership in the workspace remains.
 *
 * RD-CHECKIN-RELEASE B — an INVITED team member (their own Firebase identity, not a gate credential) is removed
 * by deleting their `teamMembers` row. Removals from now on log the member's uid; older ones logged only the
 * email, so for those the link is the uid's VERIFIED sign-in email. No verified match → not removed here →
 * no handover: the scans stay on the device in the recovery-required state. Never a guess.
 */
export async function resolveOperatorStanding(workspaceUid: string, operatorUid: string): Promise<OperatorStanding> {
  if (!operatorUid) return { standing: 'not_in_workspace' }
  if (operatorUid === workspaceUid) return { standing: 'owner', name: null }

  const [staffSnap, access] = await Promise.all([
    adminDb.collection('staffAccounts').doc(operatorUid).get(),
    resolveTeamAccess(operatorUid, workspaceUid),
  ])
  const staff = staffSnap.exists ? staffSnap.data() as { organizerUid?: string; status?: string; displayName?: string } : null

  if (staff) {
    if (staff.organizerUid !== workspaceUid) return { standing: 'not_in_workspace' }
    const name = typeof staff.displayName === 'string' && staff.displayName ? staff.displayName : null
    if (access) return { standing: 'active', name }
    if (staff.status === 'removed') return { standing: 'removed', name, evidence: 'staff_tombstone' }
    return { standing: staff.status === 'suspended' ? 'suspended' : 'active', name }
  }

  if (access) return { standing: 'active', name: null }

  // Each query below is (organizerUid ==, action ==, metadata.<field> == / in): a composite index declared in
  // firestore.indexes.json (collection teamAuditLogs) per metadata field.
  const removalLog = (action: 'staff.removed' | 'team.removed', field: string, value: string | string[]) => {
    const q = adminDb.collection('teamAuditLogs')
      .where('organizerUid', '==', workspaceUid)
      .where('action', '==', action)
    return (Array.isArray(value) ? q.where(field, 'in', value) : q.where(field, '==', value)).limit(1).get()
  }

  const staffLog = await removalLog('staff.removed', 'metadata.staffId', operatorUid)
  if (!staffLog.empty) {
    const meta = staffLog.docs[0].data().metadata as { username?: unknown } | undefined
    return { standing: 'removed', name: typeof meta?.username === 'string' ? meta.username : null, evidence: 'team_audit' }
  }

  const memberLog = await removalLog('team.removed', 'metadata.memberUid', operatorUid)
  if (!memberLog.empty) {
    const meta = memberLog.docs[0].data().metadata as { email?: unknown } | undefined
    return { standing: 'removed', name: typeof meta?.email === 'string' ? meta.email : null, evidence: 'member_audit' }
  }

  // An older removal: only the email was logged. The uid's sign-in must carry that exact address, verified.
  let email: string | null = null
  try {
    const user = await adminAuth.getUser(operatorUid)
    email = user.emailVerified && typeof user.email === 'string' ? user.email : null
  } catch { email = null }   // no such sign-in: nothing links this uid to an email — not provable
  if (!email) return { standing: 'not_in_workspace' }
  const emailLog = await removalLog('team.removed', 'metadata.email', [...new Set([email, email.toLowerCase()])])
  if (emailLog.empty) return { standing: 'not_in_workspace' }
  return { standing: 'removed', name: email, evidence: 'member_audit_email' }
}

/**
 * RD-CHECKIN-RELEASE A — the two kinds of approval:
 *   removed_operator    — a provably removed operator's scans; attributed to that operator
 *   legacy_unattributed — scans queued by an OLDER build that never recorded who scanned them. The original
 *                         operator is UNKNOWN and is recorded as unknown: never guessed, never the approver.
 */
export type HandoverKind = 'removed_operator' | 'legacy_unattributed'

export interface HandoverRecord {
  /** written on every record; a record without it reads as 'removed_operator' */
  kind:                HandoverKind
  workspaceUid:        string
  eventSlug:           string
  /** null ONLY for legacy_unattributed */
  originalOperatorUid: string | null
  originalOperatorName: string | null
  evidence:            RemovalEvidence | 'legacy_unattributed'
  approvedBy:          string
  reason:              string
  approvedAt:          unknown
  /** epoch ms */
  expiresAtMs:         number
  ticketCodes:         string[]
}

export type CreateHandoverResult =
  | { ok: true; handoverId: string; originalOperatorName: string | null; expiresAtMs: number; ticketCount: number }
  | { ok: false; status: number; error: string }

/**
 * Records ONE approval. The caller has already been authorized for `checkin` on this workspace, and scoped
 * to the event; this re-checks the approver's authority, validates the reason and the tickets, and requires
 * the operator to be provably removed from THIS workspace. Written once, never updated.
 */
export async function createHandover(args: {
  ctx:                 WorkspaceContext
  eventSlug:           string
  /** null with `legacy: true` — an older build's unattributed scans */
  originalOperatorUid: string | null
  legacy?:             boolean
  reason:              unknown
  ticketCodes:         unknown
  nowMs:               number
}): Promise<CreateHandoverResult> {
  const { ctx, eventSlug, originalOperatorUid, nowMs } = args
  if (!canApproveHandover(ctx)) return { ok: false, status: 403, error: 'HANDOVER_NOT_PERMITTED' }

  const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
  if (reason.length < HANDOVER_REASON_MIN) return { ok: false, status: 400, error: 'REASON_REQUIRED' }

  if (!Array.isArray(args.ticketCodes) || args.ticketCodes.length === 0) {
    return { ok: false, status: 400, error: 'NO_TICKETS' }
  }
  if (args.ticketCodes.length > HANDOVER_MAX_TICKETS) return { ok: false, status: 400, error: 'TOO_MANY_TICKETS' }
  const tickets = [...new Set(args.ticketCodes.map(normalizeHandoverTicket))]
  if (tickets.some(t => t === null)) return { ok: false, status: 400, error: 'INVALID_TICKET' }

  let kind: HandoverKind
  let originalOperatorName: string | null = null
  let evidence: HandoverRecord['evidence']
  if (args.legacy === true) {
    // Nothing to prove about an operator nobody recorded — and nothing is invented: the record says UNKNOWN.
    if (originalOperatorUid !== null) return { ok: false, status: 400, error: 'INVALID_REQUEST' }
    kind = 'legacy_unattributed'
    evidence = 'legacy_unattributed'
  } else {
    if (!originalOperatorUid) return { ok: false, status: 400, error: 'INVALID_REQUEST' }
    if (originalOperatorUid === ctx.callerUid) return { ok: false, status: 400, error: 'OWN_QUEUE' }
    const standing = await resolveOperatorStanding(ctx.workspaceUid, originalOperatorUid)
    if (standing.standing === 'not_in_workspace') return { ok: false, status: 404, error: 'OPERATOR_NOT_FOUND' }
    if (standing.standing !== 'removed') return { ok: false, status: 409, error: 'OPERATOR_NOT_REMOVED' }
    kind = 'removed_operator'
    originalOperatorName = standing.name
    evidence = standing.evidence
  }

  const ref = adminDb.collection(HANDOVER_COLLECTION).doc()
  const expiresAtMs = nowMs + HANDOVER_TTL_MS
  const record: HandoverRecord = {
    kind,
    workspaceUid:         ctx.workspaceUid,
    eventSlug,
    originalOperatorUid,
    originalOperatorName,
    evidence,
    approvedBy:           ctx.callerUid,
    reason:               reason.slice(0, HANDOVER_REASON_MAX),
    approvedAt:           FieldValue.serverTimestamp(),
    expiresAtMs,
    ticketCodes:          tickets as string[],
  }
  // create(), not set(): an approval is written exactly once.
  await ref.create(record)
  return { ok: true, handoverId: ref.id, originalOperatorName, expiresAtMs, ticketCount: tickets.length }
}

export type HandoverCheck =
  | { ok: true; record: HandoverRecord }
  | { ok: false; error: 'HANDOVER_INVALID' | 'HANDOVER_EXPIRED' | 'HANDOVER_NOT_PERMITTED' }

/**
 * The scan route's gate for a handover replay. Every field the request names must match the stored approval;
 * the request can narrow nothing and widen nothing. `HANDOVER_INVALID` deliberately does not say WHICH check
 * failed.
 */
export async function verifyHandoverForScan(args: {
  handoverId:          unknown
  ctx:                 WorkspaceContext
  eventSlug:           string        // the REGISTRATION's event (from the stored document)
  originalOperatorUid: unknown
  ticketCode:          string
  nowMs:               number
}): Promise<HandoverCheck> {
  const { ctx } = args
  if (typeof args.handoverId !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(args.handoverId)) {
    return { ok: false, error: 'HANDOVER_INVALID' }
  }
  // The approver must STILL hold the authority that approved it (a demoted manager's approval dies with it).
  if (!canApproveHandover(ctx)) return { ok: false, error: 'HANDOVER_NOT_PERMITTED' }

  const snap = await adminDb.collection(HANDOVER_COLLECTION).doc(args.handoverId).get()
  if (!snap.exists) return { ok: false, error: 'HANDOVER_INVALID' }
  const record = snap.data() as HandoverRecord
  const kind: HandoverKind = record.kind === 'legacy_unattributed' ? 'legacy_unattributed' : 'removed_operator'
  // A legacy approval names NO operator and the request must not name one either; a removed-operator approval
  // must be matched exactly. Neither can be passed off as the other.
  const operatorMatches = kind === 'legacy_unattributed'
    ? record.originalOperatorUid === null && (args.originalOperatorUid === undefined || args.originalOperatorUid === null)
    : typeof record.originalOperatorUid === 'string' && record.originalOperatorUid === args.originalOperatorUid
  if (
    record.workspaceUid        !== ctx.workspaceUid ||
    record.approvedBy          !== ctx.callerUid ||
    record.eventSlug           !== args.eventSlug ||
    !operatorMatches ||
    !Array.isArray(record.ticketCodes) || !record.ticketCodes.includes(args.ticketCode)
  ) {
    return { ok: false, error: 'HANDOVER_INVALID' }
  }
  if (typeof record.expiresAtMs !== 'number' || args.nowMs > record.expiresAtMs) {
    return { ok: false, error: 'HANDOVER_EXPIRED' }
  }
  return { ok: true, record: { ...record, kind } }
}
