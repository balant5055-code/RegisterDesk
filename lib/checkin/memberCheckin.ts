// Team Registration 2.0 · Phase 5 — individual member check-in at the gate.
//
// ═══ WHEN THIS PATH RUNS ═══════════════════════════════════════════════════════
// Only with the teamMembersV2 flag ON, and only for a ticket code whose `ticketCodeClaims/{code}` names a
// member (`memberId`). That is every code of a member-model team booking — including the LEAD's original
// booking code, whose claim names m1 — and nothing else. Individual bookings and team bookings not yet migrated
// have claims without `memberId`, so they keep today's path untouched. A claim that names a member is NEVER
// handed to the booking-level path: a member code can admit one person or nobody, never a whole team.
//
// ═══ WHAT AN ADMISSION IS ═════════════════════════════════════════════════════
// One transaction re-reads the claim, the member, its booking and the booking's members, and re-verifies every
// ownership link from the server's own records (the browser sends only a ticket code and the gate's event):
//   claim.memberId → member (same registration) → booking (member-model, lists the member) → the caller's
//   workspace and event scope; booking eligible (not cancelled / rejected / refunded / pending); member active.
// Then ONLY that member becomes `checked_in` (time, operator, workspace, event, source). A repeat scan is
// "already checked in" and writes nothing. A `legacy_group` member (the team was admitted together before
// members existed — Phase 3) is ALSO "already admitted": its historical record is never overwritten and never
// turned into an individual check-in.
//
// ═══ HOW THE BOOKING'S OWN STATUS COEXISTS ════════════════════════════════════
//   • The booking gains `memberCheckin: { admitted, total, complete, lastAt }` — a summary updated in the same
//     transaction. Partial attendance is "admitted of total", e.g. 3 of 5.
//   • The booking's legacy `checkedIn` flag becomes true ONLY when EVERY member has been admitted — one member
//     never marks the whole booking as checked in. At that moment, and only then, the booking-level attendance
//     counter and daily rollup move by one (their existing meaning — bookings checked in — is unchanged), and
//     checkedInBy / checkedInAt name the admission that completed the team (checkedInSource 'members').
//   • Payment, refund, capacity and pricing are never touched.
// Every admission appends an individual CHECK_IN entry to the booking's append-only history, in the same
// transaction, carrying the member's id and name.

import { FieldValue, type DocumentSnapshot } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { writeCheckinDelta } from '@/lib/firebase/firestore/registrationCounters'
import { stageDailyStatsIncrement } from '@/lib/dashboard/dailyStatsAdmin'
import { checkInBlockReason, type CheckInBlockReason } from '@/lib/registrations/checkinEligibility'
import { CHECKIN_HISTORY_SUBCOLLECTION, toCheckinMethod } from '@/lib/checkin/history'
import { isEventSlugInScope } from '@/lib/team/eventScope'
import { isEventOpenForCheckin } from '@/lib/checkin/readiness'
import { resolveOperatorNames } from '@/lib/checkin/operators'
import { verifyHandoverForScan } from '@/lib/checkin/handover'
import { isTeamMembersV2Enabled, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2, type RegistrationMemberDoc } from '@/lib/registrations/teamMembers'
import type { RegistrationDocument } from '@/lib/registrations/types'
import type { WorkspaceContext } from '@/lib/team/workspace'

type Raw = Record<string, unknown>

/** What the gate shows about the person a member code belongs to. No money. */
export interface MemberTicketInfo {
  memberId:       string
  memberIndex:    number
  teamSize:       number
  teamName:       string
  role:           'leader' | 'member'
  isCaptain:      boolean
  /** The parent booking's own reference (its ticket code). */
  bookingRef:     string | null
  registrationId: string
  /** The member's own check-in state. `legacy_group` = admitted with the team before members existed. */
  checkin:        { state: 'not_checked_in' } | { state: 'checked_in'; at: string | null; by: string | null; byName: string | null }
                | { state: 'legacy_group'; at: string | null; by: string | null; byName: string | null }
}

const iso = (v: unknown) => { const t = v as { toDate?: () => Date } | null; return t && typeof t.toDate === 'function' ? t.toDate().toISOString() : null }

export function memberInfo(m: RegistrationMemberDoc, reg: Raw, names: Record<string, string | null> = {}): MemberTicketInfo {
  const c = m.checkin as Raw | undefined
  const st = c?.state
  const checkin: MemberTicketInfo['checkin'] =
    st === 'checked_in' ? { state: 'checked_in', at: iso(c?.at), by: (c?.by as string) ?? null, byName: names[(c?.by as string) ?? ''] ?? null }
    : st === 'legacy_group' ? { state: 'legacy_group', at: iso(c?.groupAdmittedAt), by: (c?.groupAdmittedBy as string) ?? null, byName: names[(c?.groupAdmittedBy as string) ?? ''] ?? null }
    : { state: 'not_checked_in' }
  return {
    memberId: m.memberId, memberIndex: m.memberIndex, teamSize: m.teamSize, teamName: m.teamName, role: m.role, isCaptain: m.isCaptain === true,
    bookingRef: typeof reg.ticketCode === 'string' ? reg.ticketCode : null, registrationId: m.registrationId, checkin,
  }
}

/** Does this code belong to a member? (Only asked when the flag is on.) */
export async function memberClaimFor(ticketCode: string): Promise<{ memberId: string; registrationId: string } | null> {
  if (!await isTeamMembersV2Enabled()) return null
  const claim = (await adminDb.collection('ticketCodeClaims').doc(ticketCode).get()).data() as { memberId?: unknown; registrationId?: unknown } | undefined
  return typeof claim?.memberId === 'string' && typeof claim.registrationId === 'string'
    ? { memberId: claim.memberId, registrationId: claim.registrationId } : null
}

// ─── Lookup (the gate's confirmation card) ──────────────────────────────────────

export type MemberLookup =
  | { ok: true; member: RegistrationMemberDoc; reg: RegistrationDocument & Raw; info: MemberTicketInfo }
  | { ok: false }

/** A member code resolved for THIS workspace and event, or nothing (indistinguishable from an unknown code). */
export async function lookupMemberTicket(claim: { memberId: string; registrationId: string }, workspaceUid: string, eventSlug: string): Promise<MemberLookup> {
  const [mSnap, rSnap] = await adminDb.getAll(
    adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(claim.memberId), adminDb.collection('registrations').doc(claim.registrationId))
  const m = mSnap.exists ? mSnap.data() as RegistrationMemberDoc : null
  const reg = rSnap.exists ? rSnap.data() as RegistrationDocument & Raw : null
  if (!m || !reg || !linked(m, reg, claim, workspaceUid) || reg.eventSlug !== eventSlug) return { ok: false }
  const c = m.checkin as Raw
  const uid = (c?.by ?? c?.groupAdmittedBy) as string | undefined
  const names = uid ? await resolveOperatorNames([uid]) : {}
  return { ok: true, member: m, reg, info: memberInfo(m, reg, names) }
}

function linked(m: RegistrationMemberDoc, reg: Raw, claim: { memberId: string; registrationId: string }, workspaceUid: string): boolean {
  return m.memberId === claim.memberId && m.registrationId === claim.registrationId
    && m.organizerUid === workspaceUid && reg.organizerUid === workspaceUid && m.eventSlug === reg.eventSlug
    && reg.memberModel === MEMBER_MODEL_V2 && Array.isArray(reg.memberIds) && (reg.memberIds as unknown[]).includes(m.memberId)
}

// ─── Admission ──────────────────────────────────────────────────────────────────

export type MemberAdmission =
  | { kind: 'admitted'; info: MemberTicketInfo; name: string; passName: string; eventName: string; at: string; bookingCompleted: boolean }
  | { kind: 'already'; info: MemberTicketInfo; name: string; passName: string; eventName: string; at: string | null
      /** Phase 6 — the stored admission carries THIS request's idempotency key: a replay of the same scan whose
       *  first answer was lost, not a second scan. */
      sameScan: boolean }
  | { kind: 'refused'; status: number; error: string }

const BLOCK_ERROR: Record<CheckInBlockReason, string> = {
  CANCELLED: 'REGISTRATION_CANCELLED', PENDING: 'REGISTRATION_PENDING', REJECTED: 'REGISTRATION_REJECTED', REFUNDED: 'REGISTRATION_REFUNDED',
}

/**
 * Team Registration 2.0 · Phase 6 — what an OFFLINE replay carries. Every field is a claim from the device and is
 * either verified here or recorded as evidence only; none of it can widen what the caller may do.
 */
export interface MemberOfflineReplay {
  /** The member the device believed it scanned. Must equal the server's claim — never used to find the member. */
  memberId:        string | null
  /** Device scan time, already normalised (lib/checkin/history.normalizeDeviceScannedAt). Evidence only. */
  deviceScannedAt: string | null
  idempotencyKey:  string | null
  deviceId:        string | null
  gateSessionId:   string | null
  /** Gap B — a removed operator's scan, replayed under an approval; verified against the stored record. */
  handover:        { id: unknown; originalOperatorUid: unknown } | null
}

export async function admitMember(args: {
  claim:             { memberId: string; registrationId: string }
  ticketCode:        string
  ctx:               WorkspaceContext
  expectedEventSlug: string | undefined
  source:            string | undefined
  /** Phase 6 — present on an offline replay (source 'offline-sync'). */
  offline?:          MemberOfflineReplay
}): Promise<MemberAdmission> {
  const { claim, ctx } = args
  const uid = ctx.workspaceUid, callerUid = ctx.callerUid
  const off = args.offline ?? null
  // Phase 6 — the device's idea of WHO it scanned must match the server's. A mismatch is refused, never resolved
  // in either direction: the code decides the member, and a disagreement means the device's cache is wrong.
  if (off?.memberId && off.memberId !== claim.memberId) return { kind: 'refused', status: 409, error: 'MEMBER_MISMATCH' }
  const claimRef = adminDb.collection('ticketCodeClaims').doc(args.ticketCode)
  const memberRef = adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(claim.memberId)
  const regRef = adminDb.collection('registrations').doc(claim.registrationId)

  // Pre-checks on a plain read (ownership, scope, event readiness) — then everything is decided AGAIN inside
  // the transaction on fresh documents. Refusal codes match the booking path so the gate's copy is shared.
  const pre = await lookupMemberTicket(claim, uid, (await regRef.get()).data()?.eventSlug as string ?? '')
  if (!pre.ok) return { kind: 'refused', status: 404, error: 'TICKET_NOT_FOUND' }
  if (pre.reg.organizerUid !== uid) return { kind: 'refused', status: 403, error: 'UNAUTHORIZED' }
  if (args.expectedEventSlug && pre.reg.eventSlug !== args.expectedEventSlug) return { kind: 'refused', status: 422, error: 'WRONG_EVENT' }
  if (!await isEventSlugInScope(ctx, pre.reg.eventSlug)) return { kind: 'refused', status: 403, error: 'EVENT_NOT_ASSIGNED' }
  if (!await isEventOpenForCheckin(pre.reg.eventSlug)) return { kind: 'refused', status: 422, error: 'EVENT_NOT_ACCEPTING_CHECKINS' }

  // Phase 6 · Gap B — a removed operator's queued scan, replayed by the owner / manager who approved its handover.
  // The same verification the booking path uses, against the member's own booking event and ticket code.
  let handover: { id: string; originalOperatorUid: string | null; approvedBy: string; reason: string } | null = null
  if (off?.handover && off.handover.id !== undefined && off.handover.id !== null) {
    if (toCheckinMethod(args.source) !== 'offline') return { kind: 'refused', status: 422, error: 'HANDOVER_INVALID' }
    const check = await verifyHandoverForScan({
      handoverId: off.handover.id, ctx, eventSlug: pre.reg.eventSlug,
      originalOperatorUid: off.handover.originalOperatorUid, ticketCode: args.ticketCode, nowMs: Date.now(),
    })
    if (!check.ok) return { kind: 'refused', status: 422, error: check.error }
    handover = { id: off.handover.id as string, originalOperatorUid: check.record.originalOperatorUid, approvedBy: check.record.approvedBy, reason: check.record.reason }
  }
  /** Who admitted this person at the gate: the caller — or, under a handover, the ORIGINAL operator (null = unknown). */
  const admittedBy: string | null = handover ? handover.originalOperatorUid : callerUid
  const isOffline = toCheckinMethod(args.source) === 'offline'

  type V = { kind: 'admitted'; completed: boolean } | { kind: 'already'; sameScan: boolean } | { kind: 'refused'; status: number; error: string }
  const verdict = await adminDb.runTransaction<V>(async txn => {
    const [cSnap, mSnap, rSnap] = await txn.getAll(claimRef, memberRef, regRef)
    const c = cSnap.data() as { memberId?: string; registrationId?: string } | undefined
    const m = mSnap.exists ? mSnap.data() as RegistrationMemberDoc : null
    const reg = rSnap.exists ? rSnap.data() as RegistrationDocument & Raw : null
    if (!c || c.memberId !== claim.memberId || c.registrationId !== claim.registrationId || !m || !reg || !linked(m, reg, claim, uid)) {
      return { kind: 'refused', status: 404, error: 'TICKET_NOT_FOUND' }
    }
    if (reg.eventSlug !== pre.reg.eventSlug) return { kind: 'refused', status: 422, error: 'WRONG_EVENT' }
    const block = checkInBlockReason(reg)
    if (block) return { kind: 'refused', status: 422, error: BLOCK_ERROR[block] }
    if (m.status !== 'active') return { kind: 'refused', status: 422, error: 'MEMBER_INACTIVE' }
    // Final-audit H5 — the booking itself was admitted as a group (not completed by its members): everyone on it is in.
    if (reg.checkedIn === true && reg.checkedInSource !== 'members') return { kind: 'already', sameScan: false }
    const state = (m.checkin as Raw | undefined)?.state
    if (state === 'checked_in' || state === 'legacy_group') {
      // idempotent; history untouched. Phase 6 — the same scan replayed (its first answer lost) is told so.
      const stored = (m.checkin as Raw | undefined)?.idempotencyKey
      return { kind: 'already', sameScan: !!off?.idempotencyKey && stored === off.idempotencyKey }
    }

    // Every member of the booking, for the booking summary (≤ 101 reads; read phase).
    const ids = (reg.memberIds as string[])
    const all: DocumentSnapshot[] = await txn.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id)))
    const active = all.filter(s => s.exists && (s.data() as RegistrationMemberDoc).status === 'active')
    const admittedBefore = active.filter(s => {
      const st = ((s.data() as RegistrationMemberDoc).checkin as Raw | undefined)?.state
      return st === 'checked_in' || st === 'legacy_group'
    }).length
    const admitted = admittedBefore + 1
    const complete = admitted >= active.length
    const now = FieldValue.serverTimestamp()
    const source = args.source ?? 'qr'

    // The member — and only the member.
    // Phase 6 — `at` is the SERVER's time (when the admission was recorded); an offline scan's device time sits
    // beside it as evidence, with who delivered it — never instead of who scanned it.
    txn.update(memberRef, {
      checkin: {
        state: 'checked_in', at: now, by: admittedBy, workspaceUid: uid, eventSlug: reg.eventSlug, source,
        ...(admittedBy ? {} : { operatorUnknown: true }),
        ...(isOffline ? {
          syncedBy: callerUid,
          deviceScannedAt: off?.deviceScannedAt ?? null,
          ...(off?.idempotencyKey ? { idempotencyKey: off.idempotencyKey } : {}),
          ...(off?.deviceId ? { deviceId: off.deviceId } : {}),
          ...(off?.gateSessionId ? { gateSessionId: off.gateSessionId } : {}),
        } : {}),
        ...(handover ? { handoverId: handover.id } : {}),
      },
      updatedAt: now,
    })
    // The booking's summary; its legacy flag only when the WHOLE team is in (and only if not already set).
    const completesBooking = complete && reg.checkedIn !== true
    txn.update(regRef, {
      memberCheckin: { admitted, total: active.length, complete, lastAt: now },
      ...(completesBooking ? {
        checkedIn: true, checkedInAt: now, checkedInWorkspaceUid: uid, checkedInSource: 'members',
        ...(admittedBy ? { checkedInBy: admittedBy } : { checkedInOperatorUnknown: true }),
      } : {}),
      updatedAt: now,
    })
    if (completesBooking) {
      // Exactly the booking-level attendance meaning of today: one booking checked in, counted once.
      writeCheckinDelta(txn, reg.eventSlug, regRef.id, reg.passId, 1)
      stageDailyStatsIncrement(txn, uid, reg.eventSlug, Date.now(), { action: 'checkin' })
    }
    // Append-only, in the same commit as the admission.
    txn.create(regRef.collection(CHECKIN_HISTORY_SUBCOLLECTION).doc(), {
      action: 'CHECK_IN', registrationId: regRef.id, eventSlug: reg.eventSlug, organizerUid: uid,
      operatorUid: admittedBy, workspaceUid: uid, method: toCheckinMethod(source),
      ...(admittedBy ? {} : { operatorUnknown: true }),
      identifierValue: null, reason: handover ? `Offline handover: ${handover.reason}` : null,
      // Phase 6 — an offline replay: who delivered it, when the DEVICE scanned it, and which scan it was.
      ...(isOffline ? {
        syncedByUid: callerUid,
        deviceScannedAt: off?.deviceScannedAt ?? null,
        ...(off?.idempotencyKey ? { idempotencyKey: off.idempotencyKey } : {}),
        ...(off?.deviceId ? { deviceId: off.deviceId } : {}),
        ...(off?.gateSessionId ? { gateSessionId: off.gateSessionId } : {}),
      } : {}),
      ...(handover ? { handoverId: handover.id, handoverApprovedBy: handover.approvedBy } : {}),
      memberId: m.memberId, memberName: m.name, memberIndex: m.memberIndex, memberTicketCode: m.ticketCode, scope: 'member',
      ...(completesBooking ? { bookingCompleted: true } : {}),
      occurredAt: now,
    })
    return { kind: 'admitted', completed: completesBooking }
  })

  if (verdict.kind === 'refused') return verdict
  const after = await lookupMemberTicket(claim, uid, pre.reg.eventSlug)
  if (!after.ok) return { kind: 'refused', status: 404, error: 'TICKET_NOT_FOUND' }
  const common = { info: after.info, name: after.member.name, passName: after.reg.passName, eventName: after.reg.eventName }
  if (verdict.kind === 'already') {
    const at = after.info.checkin.state === 'not_checked_in' ? null : after.info.checkin.at
    return { kind: 'already', ...common, at, sameScan: verdict.sameScan }
  }
  const at = after.info.checkin.state === 'checked_in' ? after.info.checkin.at ?? new Date().toISOString() : new Date().toISOString()
  return { kind: 'admitted', ...common, at, bookingCompleted: verdict.completed }
}
