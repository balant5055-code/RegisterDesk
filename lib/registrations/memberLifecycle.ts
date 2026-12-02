// Team Registration 2.0 · Phase 10 — member CANCELLATION and REPLACEMENT. Server-only.
//
// The parent booking stays the one payment / refund / approval record; nothing here moves money (a member's refund
// is a separate organizer REQUEST through the existing refund workflow — lib/refunds/refundRequests). Each action is
// ONE Firestore transaction over the member, the booking, the event and the registration counter:
//
//   CANCEL   member.status 'active' → 'cancelled' (+ who / when / why). Its ticket-code claim is KEPT, so the code
//            can never be issued again and every check-in path (online scan, search, offline device after its next
//            cache refresh, offline replay) refuses it as MEMBER_INACTIVE. Check-in history is never touched.
//            The booking's places shrink by one: `headcount` −1 (the booking's people — Phase 9 capacity reads it),
//            `headcountAdjust` −1 and `cancelledMemberCount` +1 (what the reconciler and analytics aggregate), and the
//            counter's team-extra people −1 (always moved, like every Phase 9 path; it only COUNTS on a people-based
//            event with the flag on — a booking-based event keeps its one booking unit while the booking is active).
//   REPLACE  a cancelled member → 'replaced' (+ replacedBy), and a NEW member `{registrationId}_m{n+1}` (never a reused
//            id) with a NEW ticket code and claim (the existing F1 uniqueness mechanism). One place is consumed again
//            under the event's capacity method, checked in the same transaction. The booking's price, amount and
//            payment are untouched; the replacement inherits no contact verification or consent.
//
// Refused, never guessed: the LEADER (member 1 — it carries the booking's own ticket code; there is no leader
// transfer workflow), a member already ADMITTED (attendance evidence; cancelling it would turn an attendance into a
// cancellation), a captain on an event whose rules require one, any booking that is not confirmed, and a replacement
// for a member whose place has been refunded (a refunded place has no payment behind it).
//
// Every action appends to the booking's existing audit log in the same commit.

import { FieldValue, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { buildQrValue } from '@/lib/tickets/generate'
import { generateTicketCode, TicketCodeCollisionError } from '@/lib/registrations/ticketCode'
import { foldForSearch, normalizeEmail, normalizePhone } from '@/lib/registrations/search'
import {
  isTeamMembersV2Enabled, memberDocId, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2, MEMBER_SCHEMA_VERSION,
  type RegistrationMemberDoc,
} from '@/lib/registrations/teamMembers'
import { TEAM_LIMITS, teamSizeBounds, type TeamSettingsInput } from '@/lib/registrations/teamRegistration'
import { deriveStoredEventCapacity } from '@/lib/registrations/capacity'
import { seatsTaken, type CapacityCounter } from '@/lib/registrations/capacityReservation'
import { effectiveCapacityUnit, exceedsCapacity } from '@/lib/registrations/capacityUnit'
import { teamExtraDelta, writeCheckinDelta } from '@/lib/firebase/firestore/registrationCounters'
import { stageDailyStatsIncrement } from '@/lib/dashboard/dailyStatsAdmin'
import { OPEN_REQUEST_STATUSES, REFUND_REQUESTS, type RefundRequestStatus } from '@/lib/refunds/refundRequests'

type Raw = Record<string, unknown>
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

export type MemberActionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; status: number; code: string; error: string }

const fail = (status: number, code: string, error: string) => ({ ok: false as const, status, code, error })

export const MEMBER_REASON_MIN = 3
export const MEMBER_REASON_MAX = 500

/** PURE — the reason every member action records. */
export function parseMemberReason(v: unknown): { ok: true; reason: string } | { ok: false; error: string } {
  const r = text(v)
  if (r.length < MEMBER_REASON_MIN) return { ok: false, error: `Enter a reason (at least ${MEMBER_REASON_MIN} characters).` }
  if (r.length > MEMBER_REASON_MAX) return { ok: false, error: `Keep the reason under ${MEMBER_REASON_MAX} characters.` }
  return { ok: true, reason: r }
}

/** PURE — the replacement's details, under the SAME rules as a team member at registration (validateTeamSubmission). */
export function parseReplacementPerson(v: unknown): { ok: true; person: { name: string; email?: string; phone?: string } } | { ok: false; error: string } {
  const r = v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : {}
  const name = text(r.name), email = text(r.email).toLowerCase(), phone = text(r.phone)
  if (!name || name.length > TEAM_LIMITS.memberNameMax) return { ok: false, error: 'Enter the replacement’s name.' }
  if (email && (email.length > TEAM_LIMITS.emailMax || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return { ok: false, error: 'Enter a valid email or leave it blank.' }
  if (phone && (phone.length > TEAM_LIMITS.phoneMax || !/^[+\d][\d\s-]*$/.test(phone))) return { ok: false, error: 'Enter a valid phone number or leave it blank.' }
  return { ok: true, person: { name, ...(email ? { email } : {}), ...(phone ? { phone } : {}) } }
}

/** A member's admission state counts as attended (an individual check-in, or the migrated group admission). */
export function memberAdmitted(m: Pick<RegistrationMemberDoc, 'checkin'>): boolean {
  const s = (m.checkin as { state?: string } | undefined)?.state
  return s === 'checked_in' || s === 'legacy_group'
}

/** Does a member's refund request still stand (open, or completed)? A rejected / failed one does not. */
export function memberRefundStands(requestStatus: unknown): boolean {
  return typeof requestStatus === 'string' && (OPEN_REQUEST_STATUSES.has(requestStatus as RefundRequestStatus) || requestStatus === 'processed')
}

/**
 * PURE — the booking's member check-in summary after its active roster changes from `before` to `after` people.
 * Only an EXISTING summary is rewritten (a booking nobody has scanned has none; absent = 0 admitted). The Phase 5
 * rule decides completion: the booking is checked in when every ACTIVE member is.
 */
export function nextMemberCheckinSummary(summary: unknown, activeAfter: number): { admitted: number; total: number; complete: boolean } | null {
  if (!summary || typeof summary !== 'object') return null
  const admitted = num((summary as Raw).admitted)
  return { admitted, total: activeAfter, complete: activeAfter > 0 && admitted >= activeAfter }
}

interface Ctx { workspaceUid: string; eventSlug: string; memberId: string; callerUid: string }

/** Read phase shared by both actions: the member, its booking, ownership and the booking's state. */
async function readMemberAndBooking(txn: Transaction, ctx: Ctx) {
  const memberRef = adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(ctx.memberId)
  const mSnap = await txn.get(memberRef)
  const m = mSnap.exists ? mSnap.data() as RegistrationMemberDoc & Raw : null
  if (!m || m.organizerUid !== ctx.workspaceUid || m.eventSlug !== ctx.eventSlug) return { error: fail(404, 'MEMBER_NOT_FOUND', 'Member not found.') }
  const regRef = adminDb.collection('registrations').doc(m.registrationId)
  const rSnap = await txn.get(regRef)
  const reg = rSnap.exists ? rSnap.data() as Raw : null
  if (!reg || reg.organizerUid !== ctx.workspaceUid || reg.eventSlug !== ctx.eventSlug || reg.memberModel !== MEMBER_MODEL_V2
    || !Array.isArray(reg.memberIds) || !(reg.memberIds as unknown[]).includes(ctx.memberId)) {
    return { error: fail(404, 'MEMBER_NOT_FOUND', 'Member not found.') }
  }
  if (reg.status !== 'confirmed') return { error: fail(409, 'BOOKING_NOT_CONFIRMED', 'Members can be changed only on a confirmed booking.') }
  return { memberRef, m, regRef, reg }
}

function auditEntry(txn: Transaction, regRef: FirebaseFirestore.DocumentReference, action: string, ctx: Ctx, details: Record<string, string | number | boolean | null>) {
  txn.create(regRef.collection('auditLog').doc(), {
    action, actor: ctx.callerUid, actorType: 'organizer', workspaceUid: ctx.workspaceUid, details, timestamp: FieldValue.serverTimestamp(),
  })
}

// ─── Cancel ──────────────────────────────────────────────────────────────────────

export async function cancelTeamMember(ctx: Ctx & { reason: string }): Promise<MemberActionResult<{ memberId: string; bookingCompleted: boolean }>> {
  if (!await isTeamMembersV2Enabled()) return fail(404, 'TEAM_MEMBERS_DISABLED', 'Not available.')
  return adminDb.runTransaction(async txn => {
    const r = await readMemberAndBooking(txn, ctx)
    if ('error' in r) return r.error!
    const { memberRef, m, regRef, reg } = r
    const eventSnap = await txn.get(adminDb.collection('events').doc(ctx.eventSlug))
    const counterRef = adminDb.collection('registrationCounters').doc(ctx.eventSlug)
    const counterSnap = await txn.get(counterRef)

    if (m.status === 'cancelled' || m.status === 'replaced') return fail(409, 'MEMBER_ALREADY_CANCELLED', 'This member is already cancelled.')
    if (m.status !== 'active') return fail(409, 'MEMBER_INACTIVE', 'This member is not active.')
    if (m.memberIndex === 1 || m.role === 'leader') {
      return fail(409, 'LEADER_NOT_CANCELLABLE', 'The team lead holds the booking’s own ticket and cannot be cancelled on their own. Cancel the whole booking instead.')
    }
    if (memberAdmitted(m)) return fail(409, 'MEMBER_ALREADY_ADMITTED', 'This member has already been checked in, so their attendance is kept and they cannot be cancelled.')
    const rules = ((eventSnap.data()?.registrationForm as Raw | undefined)?.registrationRules ?? null) as { teamSettings?: TeamSettingsInput | null } | null
    if (m.isCaptain === true && rules?.teamSettings?.captainRequired === true) {
      return fail(409, 'CAPTAIN_REQUIRED', 'This event requires a team captain, and this member is the captain.')
    }

    const activeBefore = Math.max(1, num(reg.headcount))
    const activeAfter = activeBefore - 1
    const summary = nextMemberCheckinSummary(reg.memberCheckin, activeAfter)
    const completesBooking = !!summary?.complete && reg.checkedIn !== true
    const now = FieldValue.serverTimestamp()

    txn.update(memberRef, {
      status: 'cancelled',
      cancellation: { at: now, by: ctx.callerUid, workspaceUid: ctx.workspaceUid, reason: ctx.reason },
      updatedAt: now,
    })
    txn.update(regRef, {
      headcount:            FieldValue.increment(-1),
      headcountAdjust:      FieldValue.increment(-1),
      cancelledMemberCount: FieldValue.increment(1),
      ...(summary ? { memberCheckin: { ...(reg.memberCheckin as Raw), ...summary } } : {}),
      // Phase 5 rule: every remaining ACTIVE member is in ⇒ the booking is checked in (counted once).
      ...(completesBooking ? { checkedIn: true, checkedInAt: now, checkedInWorkspaceUid: ctx.workspaceUid, checkedInSource: 'members', checkedInBy: ctx.callerUid, checkedInCompletedBy: 'member_cancellation' } : {}),
      updatedAt: now,
    })
    // One place back: the booking's extra people −1 (guarded like cancelRegistration; the reconciler repairs drift).
    const c = counterSnap.exists ? counterSnap.data() as CapacityCounter : null
    if (c && num(c.teamExtraCount) >= 1 && num(((c.passTeamExtraCounts ?? {}) as Record<string, unknown>)[String(reg.passId)]) >= 1) {
      txn.set(counterRef, teamExtraDelta(String(reg.passId), 1, -1), { merge: true })
    }
    if (completesBooking) {
      writeCheckinDelta(txn, ctx.eventSlug, regRef.id, String(reg.passId), 1)
      stageDailyStatsIncrement(txn, ctx.workspaceUid, ctx.eventSlug, Date.now(), { action: 'checkin' })
    }
    auditEntry(txn, regRef, 'member_cancelled', ctx, {
      memberId: m.memberId, memberIndex: m.memberIndex, memberName: m.name, reason: ctx.reason, bookingCompleted: completesBooking,
    })
    return { ok: true as const, memberId: m.memberId, bookingCompleted: completesBooking }
  })
}

// ─── Replace ─────────────────────────────────────────────────────────────────────

export async function replaceTeamMember(ctx: Ctx & { reason: string; person: { name: string; email?: string; phone?: string } }): Promise<MemberActionResult<{ memberId: string; replacesMemberId: string; ticketCode: string }>> {
  if (!await isTeamMembersV2Enabled()) return fail(404, 'TEAM_MEMBERS_DISABLED', 'Not available.')
  const teamsOn = true
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateTicketCode()
    try {
      return await adminDb.runTransaction(async txn => {
        const r = await readMemberAndBooking(txn, ctx)
        if ('error' in r) return r.error!
        const { memberRef, m, regRef, reg } = r
        const eventSnap = await txn.get(adminDb.collection('events').doc(ctx.eventSlug))
        const counterRef = adminDb.collection('registrationCounters').doc(ctx.eventSlug)
        const counterSnap = await txn.get(counterRef)
        const claimRef = adminDb.collection('ticketCodeClaims').doc(code)
        const claimSnap = await txn.get(claimRef)
        const refundReq = (m.memberRefund as Raw | undefined)?.requestId
        const refundSnap = typeof refundReq === 'string' ? await txn.get(adminDb.collection(REFUND_REQUESTS).doc(refundReq)) : null

        if (m.status === 'replaced') return fail(409, 'MEMBER_ALREADY_REPLACED', 'This member has already been replaced.')
        if (m.status !== 'cancelled') return fail(409, 'MEMBER_NOT_CANCELLED', 'Only a cancelled member can be replaced.')
        if (m.memberIndex === 1 || m.role === 'leader') return fail(409, 'LEADER_NOT_REPLACEABLE', 'The team lead cannot be replaced.')
        if (refundSnap?.exists && memberRefundStands(refundSnap.get('status'))) {
          return fail(409, 'MEMBER_PLACE_REFUNDED', 'A refund was requested for this member’s place, so it has no payment behind it and cannot be given to someone else.')
        }
        if (reg.paymentStatus === 'refunded' || reg.paymentStatus === 'refund_pending') return fail(409, 'BOOKING_REFUNDED', 'This booking has been refunded.')
        if (claimSnap.exists) throw new TicketCodeCollisionError()

        const event = eventSnap.data() as Raw | undefined
        if (!event) return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')
        if (event.lifecycleStatus === 'cancelled' || event.lifecycleStatus === 'completed' || event.lifecycleStatus === 'archived') {
          return fail(409, 'EVENT_CLOSED', 'This event is closed, so its teams cannot be changed.')
        }
        // Team-size rule: never more active people than the event allows, nor than the booking paid for.
        const rules = ((event.registrationForm as Raw | undefined)?.registrationRules ?? null) as { teamSettings?: TeamSettingsInput | null } | null
        const activeBefore = num(reg.headcount)
        const paidFor = num((reg.team as Raw | undefined)?.size)
        if (activeBefore + 1 > teamSizeBounds(rules?.teamSettings ?? null).max || (paidFor > 0 && activeBefore + 1 > paidFor)) {
          return fail(409, 'TEAM_FULL', 'The team is already at its size limit.')
        }
        // One place consumed again, under the event's capacity method (the Phase 9 rule).
        const passes = Array.isArray((event.pricing as Raw | undefined)?.passes) ? (event.pricing as Raw).passes as Raw[] : []
        const pass = passes.find(p => p.id === reg.passId)
        const passCap = pass && pass.unlimited !== true && typeof pass.quantity === 'number' ? pass.quantity : null
        const unit = effectiveCapacityUnit(event as { capacityUnit?: unknown }, teamsOn)
        if (unit === 'person') {
          const taken = seatsTaken(counterSnap.exists ? counterSnap.data() as CapacityCounter : null, String(reg.passId), 'person')
          if (exceedsCapacity(taken.event, 1, deriveStoredEventCapacity(event))) return fail(409, 'EVENT_CAPACITY_FULL', 'The event is full.')
          if (exceedsCapacity(taken.pass, 1, passCap)) return fail(409, 'PASS_CAPACITY_FULL', 'This pass is full.')
        }

        const ids = (reg.memberIds as string[])
        // Final-audit · position — the replacement's IDENTITY is new (`_m{n+1}`, never a reused id or code); its POSITION on
        // the team (`memberIndex`, what every "Member X of N" shows — gate, tickets, emails, ID cards, roster) is the place
        // it fills: the replaced member's. Positions therefore never exceed the team's size. History stays explicit:
        // the cancelled member keeps its own record (status 'replaced', `replacedBy`), the new one names `replacesMemberId`.
        const newId = memberDocId(regRef.id, ids.length + 1)
        const position = m.memberIndex
        const email = ctx.person.email ? normalizeEmail(ctx.person.email) : ''
        const phone = ctx.person.phone ? normalizePhone(ctx.person.phone) : ''
        const now = FieldValue.serverTimestamp()
        const doc: RegistrationMemberDoc & Raw = {
          memberId: newId, registrationId: regRef.id, memberIndex: position, role: 'member', isCaptain: false,
          organizerUid: ctx.workspaceUid, eventSlug: ctx.eventSlug, passId: m.passId, passName: m.passName,
          name: ctx.person.name, nameLower: foldForSearch(ctx.person.name),
          ...(email ? { email } : {}), ...(phone ? { phoneNormalized: phone } : {}),
          teamName: m.teamName, teamNameLower: m.teamNameLower, teamSize: m.teamSize,
          ticketCode: code, qrValue: buildQrValue(ctx.eventSlug, regRef.id, code),
          status: 'active', checkin: { state: 'not_checked_in' }, schemaVersion: MEMBER_SCHEMA_VERSION,
          // No contactConsent / ticketEmailSentAt: a replacement inherits NO verification or consent.
          replacesMemberId: m.memberId, createdBy: ctx.callerUid, createdAt: now, updatedAt: now,
        }
        txn.create(adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(newId), doc)
        txn.create(claimRef, { registrationId: regRef.id, memberId: newId, eventSlug: ctx.eventSlug, createdAt: now })
        txn.update(memberRef, { status: 'replaced', replacedBy: newId, replacedAt: now, updatedAt: now })
        const summary = nextMemberCheckinSummary(reg.memberCheckin, activeBefore + 1)
        txn.update(regRef, {
          memberIds: FieldValue.arrayUnion(newId),
          headcount: FieldValue.increment(1),
          headcountAdjust: FieldValue.increment(1),
          replacementMemberCount: FieldValue.increment(1),
          ...(summary ? { memberCheckin: { ...(reg.memberCheckin as Raw), ...summary } } : {}),
          updatedAt: now,
        })
        txn.set(counterRef, teamExtraDelta(String(reg.passId), 1, 1), { merge: true })
        auditEntry(txn, regRef, 'member_replaced', ctx, {
          memberId: newId, replacesMemberId: m.memberId, memberIndex: position, memberName: ctx.person.name, reason: ctx.reason,
        })
        return { ok: true as const, memberId: newId, replacesMemberId: m.memberId, ticketCode: code }
      })
    } catch (err) {
      if (err instanceof TicketCodeCollisionError) continue
      throw err
    }
  }
  return fail(503, 'CODE_COLLISION', 'Could not issue a ticket code. Please try again.')
}
