// Team Registration 2.0 · Phase 4 — the organizer's READ side of `registrationMembers`: roster, search, detail.
//
// Server-only. Every function takes the workspace and the event slug the route has ALREADY proven the caller
// may see (lib/registrations/teamMembersAccess.ts), and re-checks both on every document it returns:
//   • a member is returned only if member.organizerUid === workspace AND member.eventSlug === event, AND its
//     parent booking exists with the same owner and event — a stale or foreign document is simply not found;
//   • the parent booking decides whether a member is a LIVE participant (effectiveStatus): a member of a
//     cancelled, rejected, refunded or still-pending booking is shown as such, never as active;
//   • no financial field is ever projected: the booking stays the financial source of truth, and a member
//     view carries only the booking's status.
//
// Queries are bounded and paginated; nothing loads an event's members into memory. Each query shape is served
// by a composite index declared in firestore.indexes.json (organizerUid, eventSlug, <field>).

import { FieldPath, type DocumentSnapshot, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { foldForSearch, normalizeEmail, normalizePhone, normalizeTicket } from '@/lib/registrations/search'
import { resolveOperatorNames } from '@/lib/checkin/operators'
import { REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2, type RegistrationMemberDoc } from '@/lib/registrations/teamMembers'

export const MEMBER_PAGE_DEFAULT = 25
export const MEMBER_PAGE_MAX = 50
/** Upper bound on documents read to fill ONE page when inactive members are filtered out. */
const MAX_SCAN_PER_PAGE = 400

// ─── Views (what the browser receives) ──────────────────────────────────────────

/**
 * A member's status AS A PARTICIPANT. The member document says `active`; the BOOKING decides whether that
 * person is actually coming. Only `active` is a live participant.
 */
export type EffectiveMemberStatus =
  | 'active' | 'booking_pending' | 'booking_cancelled' | 'booking_rejected' | 'booking_refunded' | 'booking_missing' | 'member_inactive'

export type MemberCheckinView =
  | { state: 'not_checked_in' }
  | { state: 'legacy_group'; admittedAt: string | null; admittedBy: string | null; admittedByName: string | null; source: string | null }
  // Phase 10 — an individual admission (Phase 5 scan / walk-in), which this view used to show as 'unknown'.
  | { state: 'checked_in'; at: string | null }
  | { state: 'unknown' }

export interface MemberView {
  memberId:        string
  memberIndex:     number
  role:            'leader' | 'member'
  isCaptain:       boolean
  name:            string
  email:           string | null
  phone:           string | null
  teamName:        string
  teamSize:        number
  ticketCode:      string
  qrValue:         string | null
  memberStatus:    string
  effectiveStatus: EffectiveMemberStatus
  checkin:         MemberCheckinView
  migrated:        boolean
  /** The parent booking — reference and status only. Never an amount, a payment or a refund. */
  registration: { id: string; ticketCode: string | null; status: string | null }
  /** Phase 10 — member lifecycle (absent on an untouched member). */
  cancellation?:     { at: string | null; reason: string }
  replacedBy?:       string
  replacesMemberId?: string
  /** Phase 10 — the refund REQUEST raised for a cancelled member's place: its id and requested amount only. */
  refundRequest?:    { requestId: string; amountPaise: number }
}

type Raw = Record<string, unknown>

function iso(v: unknown): string | null {
  const t = v as { toDate?: () => Date } | null
  return t && typeof t.toDate === 'function' ? t.toDate().toISOString() : typeof v === 'string' ? v : null
}

/** PURE — the parent booking decides whether a member is a live participant. */
export function effectiveMemberStatus(member: Pick<RegistrationMemberDoc, 'status'>, parent: Raw | null): EffectiveMemberStatus {
  if (!parent) return 'booking_missing'
  if (parent.status === 'cancelled') return 'booking_cancelled'
  if (parent.status === 'rejected') return 'booking_rejected'
  if (parent.paymentStatus === 'refunded') return 'booking_refunded'
  if (parent.status === 'pending') return 'booking_pending'
  if (member.status !== 'active') return 'member_inactive'
  return 'active'
}

/** PURE — the browser view of one member. `names` resolves a legacy-group operator uid to a display name. */
export function toMemberView(m: RegistrationMemberDoc, parent: Raw | null, names: Record<string, string | null> = {}): MemberView {
  const c = m.checkin as { state?: string; groupAdmittedAt?: unknown; groupAdmittedBy?: string | null; groupSource?: string | null } | undefined
  const checkin: MemberCheckinView =
    c?.state === 'not_checked_in' ? { state: 'not_checked_in' }
    : c?.state === 'checked_in' ? { state: 'checked_in', at: iso((c as { at?: unknown }).at) }
    : c?.state === 'legacy_group' ? {
        state: 'legacy_group', admittedAt: iso(c.groupAdmittedAt), admittedBy: c.groupAdmittedBy ?? null,
        admittedByName: c.groupAdmittedBy ? names[c.groupAdmittedBy] ?? null : null, source: c.groupSource ?? null,
      }
    : { state: 'unknown' }
  return {
    memberId: m.memberId, memberIndex: m.memberIndex, role: m.role, isCaptain: m.isCaptain === true,
    name: m.name, email: m.email ?? null, phone: m.phoneNormalized ?? null,
    teamName: m.teamName, teamSize: m.teamSize, ticketCode: m.ticketCode, qrValue: m.qrValue ?? null,
    memberStatus: m.status, effectiveStatus: effectiveMemberStatus(m, parent), checkin, migrated: !!m.migratedFrom,
    registration: {
      id: m.registrationId,
      ticketCode: parent && typeof parent.ticketCode === 'string' ? parent.ticketCode : null,
      status: parent && typeof parent.status === 'string' ? parent.status : null,
    },
    ...(m.cancellation ? { cancellation: { at: iso(m.cancellation.at), reason: String(m.cancellation.reason ?? '') } } : {}),
    ...(m.replacedBy ? { replacedBy: m.replacedBy } : {}),
    ...(m.replacesMemberId ? { replacesMemberId: m.replacesMemberId } : {}),
    ...(m.memberRefund ? { refundRequest: { requestId: m.memberRefund.requestId, amountPaise: m.memberRefund.amountPaise } } : {}),
  }
}

/** A member belongs to (workspace, event) — and so does its parent booking. Anything else is "not found". */
function belongs(m: RegistrationMemberDoc, parent: Raw | null, workspaceUid: string, eventSlug: string): boolean {
  if (m.organizerUid !== workspaceUid || m.eventSlug !== eventSlug) return false
  if (parent && (parent.organizerUid !== workspaceUid || parent.eventSlug !== eventSlug)) return false
  return true
}

async function parentsOf(members: RegistrationMemberDoc[]): Promise<Map<string, Raw | null>> {
  const ids = [...new Set(members.map(m => m.registrationId))]
  const out = new Map<string, Raw | null>()
  if (!ids.length) return out
  const snaps = await adminDb.getAll(...ids.map(id => adminDb.collection('registrations').doc(id)))
  snaps.forEach((s, i) => out.set(ids[i], s.exists ? s.data() as Raw : null))
  return out
}

async function operatorNames(members: RegistrationMemberDoc[]): Promise<Record<string, string | null>> {
  const uids = members.map(m => (m.checkin as { groupAdmittedBy?: string | null })?.groupAdmittedBy).filter((u): u is string => !!u)
  return uids.length ? resolveOperatorNames(uids) : {}
}

async function views(members: RegistrationMemberDoc[], workspaceUid: string, eventSlug: string): Promise<MemberView[]> {
  const [parents, names] = await Promise.all([parentsOf(members), operatorNames(members)])
  return members
    .filter(m => belongs(m, parents.get(m.registrationId) ?? null, workspaceUid, eventSlug))
    .map(m => toMemberView(m, parents.get(m.registrationId) ?? null, names))
}

// ─── Search / list ──────────────────────────────────────────────────────────────

export type MemberSearchField = 'name' | 'email' | 'phone' | 'ticket' | 'team' | 'registration'
export const MEMBER_SEARCH_FIELDS: readonly MemberSearchField[] = ['name', 'email', 'phone', 'ticket', 'team', 'registration']

export interface MemberListInput {
  workspaceUid:    string
  eventSlug:       string
  field?:          MemberSearchField
  q?:              string
  cursor?:         string | null
  limit?:          number
  /** Default false: only LIVE participants (effectiveStatus 'active'). */
  includeInactive?: boolean
}

export interface MemberListResult {
  members:    MemberView[]
  nextCursor: string | null
  /** How the query was answered — for the UI to say so. */
  mode:       'list' | MemberSearchField
}

/** Cursor = the last scanned member's order value and id, opaque to the browser. */
type Cursor = { v: string | null; id: string }
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url')
function decodeCursor(raw: string | null | undefined): Cursor | null {
  if (!raw) return null
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Cursor
    return typeof c?.id === 'string' && c.id.length < 400 && (c.v === null || typeof c.v === 'string') ? c : null
  } catch { return null }
}

/** PURE — the normalized search value for a field, exactly as the member documents store it (or null). */
export function normalizeMemberQuery(field: MemberSearchField, q: string): string | null {
  const s = q.trim()
  if (!s) return null
  switch (field) {
    case 'name': case 'team': { const f = foldForSearch(s); return f || null }
    case 'email': return normalizeEmail(s) || null
    case 'phone': { const d = normalizePhone(s); return d.length >= 5 ? d : null }
    case 'ticket': return normalizeTicket(s) || null
    case 'registration': return /^[A-Za-z0-9_-]{4,128}$/.test(s) ? s : null
  }
}

export async function listEventMembers(input: MemberListInput): Promise<MemberListResult> {
  const { workspaceUid, eventSlug } = input
  const limit = Math.min(Math.max(Math.floor(input.limit ?? MEMBER_PAGE_DEFAULT), 1), MEMBER_PAGE_MAX)
  const field = input.field ?? 'name'
  const value = input.q ? normalizeMemberQuery(field, input.q) : null
  const keep = (v: MemberView) => input.includeInactive === true || v.effectiveStatus === 'active'

  // Point lookups — no index, at most one booking's members.
  if (value && field === 'ticket') {
    const claim = (await adminDb.collection('ticketCodeClaims').doc(value).get()).data() as { memberId?: string; registrationId?: string } | undefined
    let memberId = claim?.memberId
    if (!memberId && claim?.registrationId) {
      // A booking code whose claim predates members: m1 holds it on a member-model booking.
      const reg = (await adminDb.collection('registrations').doc(claim.registrationId).get()).data()
      if (reg?.memberModel === MEMBER_MODEL_V2 && reg.ticketCode === value) memberId = `${claim.registrationId}_m1`
    }
    if (!memberId) return { members: [], nextCursor: null, mode: 'ticket' }
    const snap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(memberId).get()
    const v = snap.exists ? await views([snap.data() as RegistrationMemberDoc], workspaceUid, eventSlug) : []
    return { members: v.filter(keep), nextCursor: null, mode: 'ticket' }
  }
  if (value && field === 'registration') {
    const roster = await getBookingRoster({ workspaceUid, eventSlug, registrationId: value })
    return { members: roster.state === 'ok' ? roster.members.filter(keep) : [], nextCursor: null, mode: 'registration' }
  }
  if (input.q && !value) return { members: [], nextCursor: null, mode: field }

  // Indexed queries — (organizerUid, eventSlug, <field>) — paginated by (order value, document id).
  const base = adminDb.collection(REGISTRATION_MEMBERS_COLLECTION)
    .where('organizerUid', '==', workspaceUid).where('eventSlug', '==', eventSlug)
  let q: Query
  let orderField: 'nameLower' | 'teamNameLower' | null
  if (!value) { q = base.orderBy('nameLower'); orderField = 'nameLower' }
  else if (field === 'name') { q = base.where('nameLower', '>=', value).where('nameLower', '<', `${value}`).orderBy('nameLower'); orderField = 'nameLower' }
  else if (field === 'team') { q = base.where('teamNameLower', '>=', value).where('teamNameLower', '<', `${value}`).orderBy('teamNameLower'); orderField = 'teamNameLower' }
  else if (field === 'email') { q = base.where('email', '==', value); orderField = null }
  else { q = base.where('phoneNormalized', '==', value); orderField = null }
  q = q.orderBy(FieldPath.documentId())

  const out: MemberView[] = []
  let cursor = decodeCursor(input.cursor)
  let scanned = 0
  let exhausted = false
  while (out.length < limit && scanned < MAX_SCAN_PER_PAGE) {
    let page = q
    if (cursor) page = orderField ? page.startAfter(cursor.v ?? '', cursor.id) : page.startAfter(cursor.id)
    const want = limit - out.length
    const snap = await page.limit(Math.min(want * 2, 100)).get()
    if (snap.empty) { exhausted = true; break }
    scanned += snap.size
    const docs = snap.docs.map(d => d.data() as RegistrationMemberDoc)
    const vs = await views(docs, workspaceUid, eventSlug)
    const byId = new Map(vs.map(v => [v.memberId, v]))
    for (const [i, d] of snap.docs.entries()) {
      const v = byId.get(d.id)
      cursor = { v: orderField ? String((docs[i] as unknown as Raw)[orderField] ?? '') : null, id: d.id }
      if (v && keep(v)) out.push(v)
      if (out.length >= limit) break
    }
    if (snap.size < Math.min(want * 2, 100) && out.length < limit) { exhausted = true; break }
  }
  return { members: out, nextCursor: exhausted || !cursor ? null : encodeCursor(cursor), mode: value ? field : 'list' }
}

// ─── Roster of one booking ──────────────────────────────────────────────────────

export type RosterResult =
  | { state: 'not_found' }
  | { state: 'not_member_model'; registration: { id: string; registrationType: string | null } }
  | {
      state: 'ok'
      registration: { id: string; ticketCode: string | null; status: string | null; teamName: string; teamSize: number | null; headcount: number }
      members: MemberView[]
      /** Listed by the booking but absent (or not this workspace's) — shown, never hidden. */
      missingMemberIds: string[]
    }

export async function getBookingRoster(input: { workspaceUid: string; eventSlug: string; registrationId: string }): Promise<RosterResult> {
  const snap = await adminDb.collection('registrations').doc(input.registrationId).get()
  const reg = snap.exists ? snap.data() as Raw : null
  if (!reg || reg.organizerUid !== input.workspaceUid || reg.eventSlug !== input.eventSlug) return { state: 'not_found' }
  if (reg.memberModel !== MEMBER_MODEL_V2 || !Array.isArray(reg.memberIds)) {
    return { state: 'not_member_model', registration: { id: snap.id, registrationType: typeof reg.registrationType === 'string' ? reg.registrationType : null } }
  }
  const ids = (reg.memberIds as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 200)
  const docs = ids.length ? await adminDb.getAll(...ids.map(id => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id))) : []
  const present = docs.filter((d: DocumentSnapshot) => d.exists).map(d => d.data() as RegistrationMemberDoc)
    .filter(m => m.registrationId === snap.id)
  const vs = (await views(present, input.workspaceUid, input.eventSlug)).sort((a, b) => a.memberIndex - b.memberIndex)
  const shown = new Set(vs.map(v => v.memberId))
  const team = reg.team as { name?: unknown; size?: unknown } | undefined
  return {
    state: 'ok',
    registration: {
      id: snap.id, ticketCode: typeof reg.ticketCode === 'string' ? reg.ticketCode : null, status: typeof reg.status === 'string' ? reg.status : null,
      teamName: typeof team?.name === 'string' ? team.name : '', teamSize: typeof team?.size === 'number' ? team.size : null,
      headcount: typeof reg.headcount === 'number' ? reg.headcount : ids.length,
    },
    members: vs,
    missingMemberIds: ids.filter(id => !shown.has(id)),
  }
}

// ─── One member ─────────────────────────────────────────────────────────────────

export async function getMemberDetail(input: { workspaceUid: string; eventSlug: string; memberId: string }): Promise<MemberView | null> {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(input.memberId)) return null
  const snap = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(input.memberId).get()
  if (!snap.exists) return null
  const [v] = await views([snap.data() as RegistrationMemberDoc], input.workspaceUid, input.eventSlug)
  return v ?? null
}
