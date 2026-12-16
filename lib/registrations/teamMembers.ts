// Team Registration 2.0 · Phase 1 — the individual member data foundation.
//
// One TEAM booking stays one `registrations/{id}` document: payer, payment, refunds, approval and the
// frozen `team` snapshot are untouched. Behind the `teamMembersV2` platform flag, the SAME transaction that
// writes the booking now also writes one `registrationMembers/{registrationId}_m{n}` document per person and
// one `ticketCodeClaims/{code}` per member code — so every person has a stable identity and a ticket of
// their own, without a second payment ledger.
//
//   • Deterministic ids. `{registrationId}_m{n}`, n = position at creation, m1 = the lead (the registering
//     attendee). A retried settlement writes the SAME ids, and the documents are CREATED (not set), so a
//     second copy cannot exist even in theory: creation is exactly-once by construction.
//   • Codes. m1 ADOPTS the booking's existing ticketCode — every ticket, QR and link already sent keeps
//     working, and today's lookup by `registrations.ticketCode` still finds the lead. m2..mN get fresh codes,
//     each claimed in `ticketCodeClaims` inside the transaction (the existing F1 uniqueness mechanism); a
//     collision throws TicketCodeCollisionError, which the callers' existing 5-attempt loops already retry
//     with all-new codes. QR format is unchanged: RD:{slug}:{registrationId}:{code}.
//   • No money. A member carries no amounts and no payment fields; financial truth stays on the booking.
//   • No invented history. Every member starts `not_checked_in`; nothing is back-filled.
//   • Nothing reads members yet (Phase 1). The guarded reader below exists for the next phases and refuses
//     while the flag is off.
//
// Only TEAM bookings get members. An individual registration is written exactly as before.

import { FieldValue, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { buildQrValue } from '@/lib/tickets/generate'
import { TicketCodeCollisionError } from '@/lib/registrations/ticketCode'
import { foldForSearch, normalizePhone, normalizeEmail } from '@/lib/registrations/search'
import { getFeatureFlags } from '@/lib/config/resolveFeatureFlags'
import type { TeamRecord } from '@/lib/registrations/teamRegistration'

export const REGISTRATION_MEMBERS_COLLECTION = 'registrationMembers'
export const MEMBER_SCHEMA_VERSION = 1
/** The booking-level marker that this booking HAS member documents (absent on every other booking). */
export const MEMBER_MODEL_V2 = 'v2' as const

// ─── Feature switch ────────────────────────────────────────────────────────────

/**
 * Is Team Registration 2.0's member foundation ON? The `teamMembersV2` platform flag (Config Engine,
 * default false). FAIL-CLOSED: a config that cannot be read means OFF — a booking is then written exactly
 * as it always was, which is always safe.
 */
export async function isTeamMembersV2Enabled(): Promise<boolean> {
  try {
    return (await getFeatureFlags()).teamMembersV2 === true
  } catch {
    return false
  }
}

// ─── Identity ──────────────────────────────────────────────────────────────────

/** PURE — the deterministic member document id. `n` is 1-based; m1 is the lead. */
export function memberDocId(registrationId: string, n: number): string {
  if (!registrationId || !Number.isInteger(n) || n < 1) throw new Error('memberDocId: invalid arguments')
  return `${registrationId}_m${n}`
}

export type MemberRole = 'leader' | 'member'
/**
 * Phase 10 — 'cancelled': removed from the team by the organizer (its code stays claimed and is refused everywhere);
 * 'replaced': a cancelled member whose place was given to a NEW member (`replacedBy`). Only 'active' is admitted,
 * ticketed, certified or printed — every reader already checks exactly that.
 */
export type MemberStatus = 'active' | 'cancelled' | 'replaced'

/** The stored member document. Optional contact fields are OMITTED when absent (Firestore rejects undefined). */
export interface RegistrationMemberDoc {
  memberId:        string
  registrationId:  string
  memberIndex:     number
  role:            MemberRole
  /** True for the team's named captain (TeamRecord.captainIndex), whoever that is. */
  isCaptain:       boolean
  organizerUid:    string
  eventSlug:       string
  passId:          string
  passName:        string
  name:            string
  nameLower:       string
  email?:          string
  phoneNormalized?: string
  teamName:        string
  teamNameLower:   string
  teamSize:        number
  ticketCode:      string
  qrValue:         string
  status:          MemberStatus
  checkin:         MemberCheckin
  schemaVersion:   number
  /**
   * Phase 7 — the member's own VERIFIED-contact consent (lib/registrations/memberContact). Written only from an
   * attendee-portal session that proved this address; absent ⇒ the member is never contacted directly.
   */
  contactConsent?: { email?: import('./memberContact').MemberEmailConsent }
  /** Phase 7 — when the member's own ticket email was accepted by the provider. */
  ticketEmailSentAt?: unknown
  /** The member's own WhatsApp QR ticket: last outcome, and whose number it went to (lib/whatsapp/memberTicketQr). */
  whatsappTicket?: { status: 'sent' | 'failed' | 'unknown' | 'skipped'; via?: 'member' | 'lead'; reason?: string; messageId?: string; at: unknown }
  /** Phase 10 — who cancelled the member, when and why. */
  cancellation?:   { at: unknown; by: string; workspaceUid: string; reason: string }
  /** Phase 10 — set on a 'replaced' member: the NEW member that took the place. */
  replacedBy?:     string
  /** Phase 10 — set on a replacement: the cancelled member whose place it took. */
  replacesMemberId?: string
  /** Phase 10 — the refund request raised for this cancelled member's place (lib/refunds/refundRequests). */
  memberRefund?:   { requestId: string; amountPaise: number; requestedAt: unknown; requestedBy: string }
  /** Phase 3 — present only on members created by the historical migration. */
  migratedFrom?:   'legacy-embedded'
  migrationRunId?: string
  createdAt?:      unknown
  updatedAt?:      unknown
}

/**
 * A member's check-in state.
 *
 *   not_checked_in — nobody has admitted this person.
 *   legacy_group   — Phase 3 migration ONLY: the BOOKING was checked in before members existed. The team was
 *                    admitted as a group; this person was never individually checked in, so they are NOT
 *                    `checked_in`. The group* fields copy the booking's own record (time, operator, source),
 *                    or null where the booking has none — nothing is invented.
 */
export type MemberCheckin =
  | { state: 'not_checked_in' }
  | { state: 'legacy_group'; groupAdmittedAt: unknown; groupAdmittedBy: string | null; groupSource: string | null }

export interface TeamMemberPlan {
  registrationId: string
  eventSlug:      string
  leaderTicketCode: string
  /** In member order: m1 (lead) first. */
  members:        RegistrationMemberDoc[]
}

export interface PlanTeamMembersInput {
  registrationId:   string
  eventSlug:        string
  organizerUid:     string
  passId:           string
  passName:         string
  /** The booking's own ticketCode — m1 adopts it. */
  leaderTicketCode: string
  attendee:         { name: string; email?: string; phone?: string }
  team:             TeamRecord
  /** Injected so tests can force collisions; production passes generateTicketCode. */
  generateCode:     () => string
}

/**
 * PURE — the member documents for one team booking. m1 is the registering attendee; m2..mN are
 * `team.members` in their submitted order. Member codes are distinct from each other and from the lead's.
 */
export function planTeamMembers(input: PlanTeamMembersInput): TeamMemberPlan {
  const { registrationId, eventSlug, team } = input
  const teamName      = team.name ?? ''
  const teamNameLower = foldForSearch(teamName)
  const people = [
    { name: input.attendee.name, email: input.attendee.email, phone: input.attendee.phone },
    ...team.members.map(m => ({ name: m.name, email: m.email, phone: m.phone })),
  ]
  // The roster is the authority for how many PEOPLE there are; `team.size` was validated to equal it at
  // submit / create-order, and is recorded as written.
  const used = new Set<string>([input.leaderTicketCode])
  const members = people.map((p, i): RegistrationMemberDoc => {
    const n = i + 1
    let code = input.leaderTicketCode
    if (n > 1) {
      // Distinct within this booking; uniqueness across the platform is the claim read in the transaction.
      let tries = 0
      do { code = input.generateCode(); tries++ } while (used.has(code) && tries < 20)
      if (used.has(code)) throw new TicketCodeCollisionError()
      used.add(code)
    }
    const email = p.email ? normalizeEmail(p.email) : ''
    const phone = p.phone ? normalizePhone(p.phone) : ''
    return {
      memberId:       memberDocId(registrationId, n),
      registrationId,
      memberIndex:    n,
      role:           n === 1 ? 'leader' : 'member',
      isCaptain:      typeof team.captainIndex === 'number' && team.captainIndex === i,
      organizerUid:   input.organizerUid,
      eventSlug,
      passId:         input.passId,
      passName:       input.passName,
      name:           p.name,
      nameLower:      foldForSearch(p.name ?? ''),
      ...(email ? { email } : {}),
      ...(phone ? { phoneNormalized: phone } : {}),
      teamName,
      teamNameLower,
      teamSize:       team.size,
      ticketCode:     code,
      qrValue:        buildQrValue(eventSlug, registrationId, code),
      status:         'active',
      checkin:        { state: 'not_checked_in' },
      schemaVersion:  MEMBER_SCHEMA_VERSION,
    }
  })
  return { registrationId, eventSlug, leaderTicketCode: input.leaderTicketCode, members }
}

/** PURE — the additive booking fields of a member-model team booking (nothing else on the booking changes). */
export function memberModelBookingFields(plan: TeamMemberPlan): { memberModel: typeof MEMBER_MODEL_V2; headcount: number; memberIds: string[] } {
  return { memberModel: MEMBER_MODEL_V2, headcount: plan.members.length, memberIds: plan.members.map(m => m.memberId) }
}

/** PURE — what the LEAD's existing ticket-code claim gains: which member it belongs to. */
export function leaderClaimFields(plan: TeamMemberPlan): { memberId: string } {
  return { memberId: plan.members[0].memberId }
}

// ─── In-transaction (callers: createRegistration, settleCapturedRegistration) ──

/**
 * READ PHASE. Reads the claim of every NEW member code (m2..mN) in the caller's transaction and refuses a
 * collision with TicketCodeCollisionError — the error both callers already retry with fresh codes. Must run
 * before the caller's first write (Firestore: all reads before writes).
 */
export async function assertMemberCodesUnclaimed(txn: Transaction, plan: TeamMemberPlan): Promise<void> {
  const refs = plan.members.slice(1).map(m => adminDb.collection('ticketCodeClaims').doc(m.ticketCode))
  if (refs.length === 0) return
  const snaps = await txn.getAll(...refs)
  if (snaps.some(s => s.exists)) throw new TicketCodeCollisionError()
}

/**
 * WRITE PHASE. Creates every member document and the claims for m2..mN, in the caller's transaction. Uses
 * `create`, never `set`: a member document that somehow already existed fails the whole transaction instead
 * of being silently overwritten. The lead's claim is written by the caller (with leaderClaimFields).
 */
export function stageTeamMembers(txn: Transaction, plan: TeamMemberPlan): void {
  const now = FieldValue.serverTimestamp()
  for (const m of plan.members) {
    txn.create(adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(m.memberId), { ...m, createdAt: now, updatedAt: now })
    if (m.memberIndex > 1) {
      txn.create(adminDb.collection('ticketCodeClaims').doc(m.ticketCode), {
        registrationId: plan.registrationId, memberId: m.memberId, eventSlug: plan.eventSlug, createdAt: now,
      })
    }
  }
}

// ─── Final-audit H5 · member attendance on the BOOKING (flag-independent) ─────

const millisOf = (v: unknown): number | null => {
  const t = v as { toMillis?: () => number } | null | undefined
  if (t && typeof t.toMillis === 'function') return t.toMillis()
  if (v instanceof Date) return v.getTime()
  return typeof v === 'number' ? v : null
}

/**
 * PURE — does this booking already carry attendance kept PER MEMBER? True when any member has been individually
 * admitted (`memberCheckin.admitted > 0`, written only by member admissions), or when the team was migrated with a
 * group admission that predates the migration (Phase 3 `legacy_group`: checked in at booking level BEFORE
 * `memberMigration.migratedAt`). Such a booking must never be checked in or undone at booking level — whatever the
 * state of teamMembersV2 — or its counters and its members' attendance would disagree when the flag returns.
 */
export function memberAttendanceRecorded(reg: Record<string, unknown> | null | undefined): boolean {
  if (!reg) return false
  const admitted = (reg.memberCheckin as { admitted?: unknown } | undefined)?.admitted
  if (typeof admitted === 'number' && admitted > 0) return true
  if (reg.memberModel !== MEMBER_MODEL_V2 || reg.checkedIn !== true || reg.checkedInSource === 'members') return false
  const migratedAt = millisOf((reg.memberMigration as { migratedAt?: unknown } | undefined)?.migratedAt)
  const checkedInAt = millisOf(reg.checkedInAt)
  return migratedAt !== null && checkedInAt !== null && checkedInAt <= migratedAt
}

// ─── Guarded server read (for the next phases; unused by any route in Phase 1) ──

export type MembersRead =
  | { ok: true; members: RegistrationMemberDoc[] }
  | { ok: false; reason: 'DISABLED' | 'NOT_FOUND' | 'NOT_MEMBER_MODEL' }

/**
 * The members of ONE booking, for ONE workspace. Refuses while the flag is off; answers NOT_FOUND for a booking
 * of any other workspace (indistinguishable from a missing one). Reads the ids the booking itself lists — no
 * query, so no index is needed and no other booking's member can be returned.
 */
export async function readRegistrationMembers(registrationId: string, workspaceUid: string): Promise<MembersRead> {
  if (!await isTeamMembersV2Enabled()) return { ok: false, reason: 'DISABLED' }
  const reg = await adminDb.collection('registrations').doc(registrationId).get()
  const data = reg.exists ? reg.data() as { organizerUid?: string; memberModel?: string; memberIds?: unknown } : null
  if (!data || data.organizerUid !== workspaceUid) return { ok: false, reason: 'NOT_FOUND' }
  if (data.memberModel !== MEMBER_MODEL_V2 || !Array.isArray(data.memberIds) || data.memberIds.length === 0) {
    return { ok: false, reason: 'NOT_MEMBER_MODEL' }
  }
  const ids = (data.memberIds as unknown[]).filter((x): x is string => typeof x === 'string')
  const snaps = await adminDb.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id)))
  const members = snaps
    .filter(s => s.exists)
    .map(s => s.data() as RegistrationMemberDoc)
    // Defence in depth: a member is returned only if it belongs to THIS booking and THIS workspace.
    .filter(m => m.registrationId === registrationId && m.organizerUid === workspaceUid)
    .sort((a, b) => a.memberIndex - b.memberIndex)
  return { ok: true, members }
}
