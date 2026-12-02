// Team Registration 2.0 · Phase 3 — historical migration of embedded team bookings into `registrationMembers`.
//
// ONE EVENT PER RUN, DRY RUN BY DEFAULT. Operated through scripts/migrate-team-members-v2.ts.
//
// What a run does, per team booking of the selected event (`registrationType: 'team'`, no `memberModel`):
//   • classifies it — individual (excluded), already member-model (Phase 1 or an earlier run: skipped and
//     validated), inactive (cancelled / rejected / refunded: skipped — see below), invalid (skipped with the
//     exact reason; never guessed at), or eligible;
//   • for an eligible booking, in ONE transaction: re-reads and re-classifies it, refuses if member documents
//     already exist for its deterministic ids, refuses if the lead's ticket claim belongs to someone else,
//     creates m1..mN with the SAME planner Phase 1 uses (m1 adopts the booking's ticketCode; m2..mN get new
//     codes whose claims are checked in the read phase — a collision retries with fresh codes), adds the
//     booking's additive marker fields, and writes the run-ledger item that records exactly what it created;
//   • never touches payment, refund, capacity, pricing, counters, check-in history, `team` or `updatedAt`.
//
// CHECK-IN, WITHOUT INVENTING ATTENDANCE (the blueprint's legacy-group model). A booking checked in before
// members existed was admitted AS A GROUP. Every member gets `checkin.state: 'legacy_group'` carrying the
// booking's own recorded time, operator and source (null where the booking has none). No member is ever
// marked `checked_in`, no individual time or operator is created, and attendance counters are not touched
// (the booking was already counted once).
//
// INACTIVE BOOKINGS. Phase 1 members have one status, `active`. Creating `active` members for a cancelled,
// rejected or refunded booking would say those people are still coming, so such bookings are skipped and
// reported; the member-lifecycle phase can migrate them with a real status.
//
// ROLLBACK undoes ONE run for ONE explicitly confirmed event, using only the run ledger: it deletes the member
// documents and claims that run created, restores the lead's claim and the booking's fields to exactly what
// they were, and refuses any booking whose members have since changed (checked in, cancelled or edited). The
// ledger itself is kept — marked rolled back — as audit evidence.

import { FieldPath, FieldValue, Timestamp, type DocumentSnapshot, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { generateTicketCode, TicketCodeCollisionError } from '@/lib/registrations/ticketCode'
import { TEAM_LIMITS, type TeamRecord } from '@/lib/registrations/teamRegistration'
import {
  planTeamMembers, REGISTRATION_MEMBERS_COLLECTION, MEMBER_MODEL_V2,
  type MemberCheckin, type RegistrationMemberDoc,
} from '@/lib/registrations/teamMembers'

export const MIGRATION_RUNS_COLLECTION = 'migrationRuns'
export const MIGRATION_KIND = 'teamMembersV2'
export const MIGRATED_FROM = 'legacy-embedded' as const
const PAGE = 300
const CODE_ATTEMPTS = 5

export const runDocId = (runId: string) => `${MIGRATION_KIND}_${runId}`

/** A run id that sorts by time and cannot collide between two operators starting at the same second. */
export function newRunId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)
  return `${stamp}_${Math.random().toString(36).slice(2, 8)}`
}

// ─── Classification (PURE) ───────────────────────────────────────────────────────

export type InvalidCode =
  | 'TEAM_MISSING' | 'MEMBERS_NOT_ARRAY' | 'MEMBER_NAME_MISSING' | 'SIZE_MISMATCH' | 'TOO_MANY_MEMBERS'
  | 'LEADER_NAME_MISSING' | 'TICKET_CODE_MISSING' | 'OWNERSHIP_MISSING' | 'PASS_MISSING'

export type Classification =
  | { kind: 'individual' }
  | { kind: 'already_member_model'; migrationRunId: string | null }
  | { kind: 'inactive'; reason: 'cancelled' | 'rejected' | 'refunded' }
  | { kind: 'invalid'; code: InvalidCode; detail: string }
  | { kind: 'eligible'; team: TeamRecord; ticketCode: string; warnings: string[] }

/** PURE — what the migration may do with one registration document. Never guesses at bad data. */
export function classifyBooking(raw: Record<string, unknown>): Classification {
  if (raw.registrationType !== 'team') return { kind: 'individual' }
  if (raw.memberModel !== undefined) {
    const mig = raw.memberMigration as { runId?: unknown } | undefined
    return { kind: 'already_member_model', migrationRunId: typeof mig?.runId === 'string' ? mig.runId : null }
  }
  if (raw.status === 'cancelled') return { kind: 'inactive', reason: 'cancelled' }
  if (raw.status === 'rejected')  return { kind: 'inactive', reason: 'rejected' }
  if (raw.paymentStatus === 'refunded') return { kind: 'inactive', reason: 'refunded' }

  const bad = (code: InvalidCode, detail: string): Classification => ({ kind: 'invalid', code, detail })
  if (typeof raw.organizerUid !== 'string' || !raw.organizerUid || typeof raw.eventSlug !== 'string' || !raw.eventSlug) {
    return bad('OWNERSHIP_MISSING', 'organizerUid / eventSlug missing')
  }
  if (typeof raw.passId !== 'string' || !raw.passId) return bad('PASS_MISSING', 'passId missing')
  if (typeof raw.ticketCode !== 'string' || !raw.ticketCode) return bad('TICKET_CODE_MISSING', 'the booking has no ticketCode for the lead to keep')
  const attendee = raw.attendee as { name?: unknown } | undefined
  if (typeof attendee?.name !== 'string' || !attendee.name.trim()) return bad('LEADER_NAME_MISSING', 'attendee.name missing')
  const t = raw.team as Record<string, unknown> | undefined
  if (!t || typeof t !== 'object' || Array.isArray(t)) return bad('TEAM_MISSING', 'registrationType is team but there is no team record')
  if (!Array.isArray(t.members)) return bad('MEMBERS_NOT_ARRAY', 'team.members is not a list')
  if (t.members.length > TEAM_LIMITS.maxMembers) return bad('TOO_MANY_MEMBERS', `${t.members.length} > ${TEAM_LIMITS.maxMembers}`)
  const members: TeamRecord['members'] = []
  for (const [i, m] of (t.members as unknown[]).entries()) {
    const r = m && typeof m === 'object' ? m as Record<string, unknown> : null
    if (typeof r?.name !== 'string' || !r.name.trim()) return bad('MEMBER_NAME_MISSING', `team.members[${i}] has no name`)
    members.push({ name: r.name.trim(), ...(typeof r.email === 'string' && r.email ? { email: r.email } : {}), ...(typeof r.phone === 'string' && r.phone ? { phone: r.phone } : {}) })
  }
  const size = typeof t.size === 'number' ? t.size : NaN
  if (size !== members.length + 1) return bad('SIZE_MISMATCH', `team.size ${String(t.size)} but ${members.length + 1} people listed`)

  const warnings: string[] = []
  let captainIndex: number | undefined
  if (t.captainIndex !== undefined) {
    if (typeof t.captainIndex === 'number' && Number.isInteger(t.captainIndex) && t.captainIndex >= 0 && t.captainIndex < size) captainIndex = t.captainIndex
    else warnings.push('CAPTAIN_INDEX_INVALID: ignored')
  }
  if (!(raw.attendee as { email?: unknown }).email) warnings.push('LEADER_EMAIL_MISSING')
  const team: TeamRecord = { name: typeof t.name === 'string' ? t.name : '', members, size, ...(captainIndex !== undefined ? { captainIndex } : {}) }
  if (!team.name) warnings.push('TEAM_NAME_MISSING')
  return { kind: 'eligible', team, ticketCode: raw.ticketCode, warnings }
}

/** PURE — the legacy-group check-in of a booking (or none). Copies the booking's record; never invents. */
export function legacyGroupCheckin(raw: Record<string, unknown>): MemberCheckin {
  if (raw.checkedIn !== true) return { state: 'not_checked_in' }
  return {
    state:           'legacy_group',
    groupAdmittedAt: raw.checkedInAt ?? null,
    groupAdmittedBy: typeof raw.checkedInBy === 'string' ? raw.checkedInBy : null,
    groupSource:     typeof raw.checkedInSource === 'string' ? raw.checkedInSource : null,
  }
}

// ─── Report ──────────────────────────────────────────────────────────────────────

export type BookingOutcome =
  | 'planned' | 'migrated' | 'already_member_model' | 'skipped_inactive' | 'invalid' | 'conflict' | 'error'

export interface BookingReport {
  registrationId: string
  outcome:        BookingOutcome
  reason?:        string
  members?:       number
  legacyGroup?:   boolean
  warnings?:      string[]
}

export interface MigrationReport {
  kind:       typeof MIGRATION_KIND
  mode:       'dry-run' | 'execute'
  runId:      string | null
  eventSlug:  string
  startedAt:  string
  finishedAt: string
  counts: {
    scanned: number; individualExcluded: number; teamBookings: number; eligible: number
    migrated: number; alreadyMemberModel: number; skippedInactive: number; invalid: number; conflicts: number; errors: number
    membersPlanned: number; membersCreated: number; claimsCreated: number; leaderClaimsUpdated: number; leaderClaimsCreated: number
    legacyGroupBookings: number; codeCollisionsRetried: number; warnings: number
  }
  bookings: BookingReport[]
}

const emptyCounts = (): MigrationReport['counts'] => ({
  scanned: 0, individualExcluded: 0, teamBookings: 0, eligible: 0, migrated: 0, alreadyMemberModel: 0, skippedInactive: 0,
  invalid: 0, conflicts: 0, errors: 0, membersPlanned: 0, membersCreated: 0, claimsCreated: 0, leaderClaimsUpdated: 0,
  leaderClaimsCreated: 0, legacyGroupBookings: 0, codeCollisionsRetried: 0, warnings: 0,
})

// ─── Migration ───────────────────────────────────────────────────────────────────

async function* eventRegistrations(eventSlug: string): AsyncGenerator<DocumentSnapshot> {
  let last: DocumentSnapshot | null = null
  for (;;) {
    let q = adminDb.collection('registrations').where('eventSlug', '==', eventSlug).orderBy(FieldPath.documentId()).limit(PAGE)
    if (last) q = q.startAfter(last)
    const page = await q.get()
    for (const d of page.docs) yield d
    if (page.size < PAGE) return
    last = page.docs[page.docs.length - 1]
  }
}

const memberRef = (id: string) => adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).doc(id)
const claimRef  = (code: string) => adminDb.collection('ticketCodeClaims').doc(code)

/** The ledger item a migrated booking leaves behind — the rollback's only source of truth. */
export interface LedgerItem {
  registrationId: string
  eventSlug:      string
  status:         'migrated' | 'rolled_back'
  memberIds:      string[]
  /** Claims this run CREATED for m2..mN. */
  createdClaimCodes: string[]
  leaderTicketCode: string
  /** 'updated' = the existing claim gained memberId + migrationRunId; 'created' = there was none. */
  leaderClaim:    'updated' | 'created'
  legacyGroup:    boolean
  migratedAt?:    unknown
  rolledBackAt?:  unknown
}

type TxnOutcome =
  | { kind: 'migrated'; item: LedgerItem; members: number }
  | { kind: 'skip'; classification: Classification }
  | { kind: 'conflict'; reason: string }

export interface MigrateOptions {
  eventSlug: string
  /** Default false = DRY RUN: reads and reports, writes nothing at all. */
  execute?:  boolean
  runId?:    string
  /** Who ran it (recorded on the run document). */
  actor?:    string
  /** Injected in tests to force collisions. */
  generateCode?: () => string
}

export async function migrateEventTeamMembers(opts: MigrateOptions): Promise<MigrationReport> {
  if (!opts.eventSlug || typeof opts.eventSlug !== 'string') throw new Error('An explicit eventSlug is required.')
  const execute = opts.execute === true
  const runId = execute ? (opts.runId ?? newRunId()) : null
  const gen = opts.generateCode ?? generateTicketCode
  const report: MigrationReport = {
    kind: MIGRATION_KIND, mode: execute ? 'execute' : 'dry-run', runId, eventSlug: opts.eventSlug,
    startedAt: new Date().toISOString(), finishedAt: '', counts: emptyCounts(), bookings: [],
  }
  const c = report.counts
  const runRef = runId ? adminDb.collection(MIGRATION_RUNS_COLLECTION).doc(runDocId(runId)) : null
  if (runRef) {
    // create(): a run id is used exactly once.
    await runRef.create({ kind: MIGRATION_KIND, runId, eventSlug: opts.eventSlug, actor: opts.actor ?? null,
      status: 'running', startedAt: FieldValue.serverTimestamp() })
  }

  for await (const snap of eventRegistrations(opts.eventSlug)) {
    c.scanned++
    const raw = snap.data() as Record<string, unknown>
    const cl = classifyBooking(raw)
    if (cl.kind === 'individual') { c.individualExcluded++; continue }
    c.teamBookings++
    if (cl.kind === 'already_member_model') {
      c.alreadyMemberModel++
      report.bookings.push({ registrationId: snap.id, outcome: 'already_member_model', reason: cl.migrationRunId ? `run ${cl.migrationRunId}` : 'written with members (Phase 1)' })
      continue
    }
    if (cl.kind === 'inactive') { c.skippedInactive++; report.bookings.push({ registrationId: snap.id, outcome: 'skipped_inactive', reason: cl.reason }); continue }
    if (cl.kind === 'invalid')  { c.invalid++; report.bookings.push({ registrationId: snap.id, outcome: 'invalid', reason: `${cl.code}: ${cl.detail}` }); continue }

    c.eligible++
    c.warnings += cl.warnings.length
    const legacyGroup = legacyGroupCheckin(raw).state === 'legacy_group'
    if (!execute) {
      // DRY RUN — the same pre-checks the transaction applies, read-only, so a dry run predicts conflicts.
      const ids = Array.from({ length: cl.team.size }, (_, i) => `${snap.id}_m${i + 1}`)
      const [existing, leader] = await Promise.all([adminDb.getAll(...ids.map(memberRef)), claimRef(cl.ticketCode).get()])
      const conflict = existing.some(s => s.exists) ? 'MEMBER_DOCS_EXIST'
        : leader.exists && (leader.data()?.registrationId !== snap.id) ? 'LEADER_CLAIM_CONFLICT' : null
      if (conflict) { c.conflicts++; report.bookings.push({ registrationId: snap.id, outcome: 'conflict', reason: conflict }); continue }
      c.membersPlanned += cl.team.size
      if (legacyGroup) c.legacyGroupBookings++
      report.bookings.push({ registrationId: snap.id, outcome: 'planned', members: cl.team.size, legacyGroup, ...(cl.warnings.length ? { warnings: cl.warnings } : {}) })
      continue
    }

    try {
      const out = await migrateOneBooking(snap.id, opts.eventSlug, runId!, runRef!, gen, c)
      if (out.kind === 'migrated') {
        c.migrated++; c.membersCreated += out.members; c.claimsCreated += out.item.createdClaimCodes.length
        if (out.item.leaderClaim === 'updated') c.leaderClaimsUpdated++; else c.leaderClaimsCreated++
        if (out.item.legacyGroup) c.legacyGroupBookings++
        report.bookings.push({ registrationId: snap.id, outcome: 'migrated', members: out.members, legacyGroup: out.item.legacyGroup, ...(cl.warnings.length ? { warnings: cl.warnings } : {}) })
      } else if (out.kind === 'conflict') {
        c.conflicts++; report.bookings.push({ registrationId: snap.id, outcome: 'conflict', reason: out.reason })
      } else {
        // Changed between the page read and the transaction — reported as what it is now.
        c.eligible--
        const k = out.classification.kind
        if (k === 'already_member_model') c.alreadyMemberModel++
        else if (k === 'inactive') c.skippedInactive++
        else c.invalid++
        report.bookings.push({ registrationId: snap.id, outcome: k === 'already_member_model' ? 'already_member_model' : k === 'inactive' ? 'skipped_inactive' : 'invalid', reason: 'changed during the run' })
      }
    } catch (err) {
      // One booking's failure never stops the event; it is reported and a re-run picks it up.
      c.errors++
      report.bookings.push({ registrationId: snap.id, outcome: 'error', reason: err instanceof Error ? err.message : String(err) })
    }
  }

  report.finishedAt = new Date().toISOString()
  if (runRef) {
    await runRef.update({ status: c.errors || c.conflicts ? 'completed_with_issues' : 'completed', finishedAt: FieldValue.serverTimestamp(), counts: c })
  }
  return report
}

async function migrateOneBooking(
  registrationId: string, eventSlug: string, runId: string,
  runRef: FirebaseFirestore.DocumentReference, gen: () => string, c: MigrationReport['counts'],
): Promise<TxnOutcome> {
  const regRef  = adminDb.collection('registrations').doc(registrationId)
  const itemRef = runRef.collection('items').doc(registrationId)
  for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt++) {
    try {
      return await adminDb.runTransaction<TxnOutcome>(async (txn: Transaction) => {
        // ── READ PHASE ────────────────────────────────────────────────────────
        const fresh = await txn.get(regRef)
        const raw = (fresh.data() ?? {}) as Record<string, unknown>
        if (!fresh.exists || raw.eventSlug !== eventSlug) return { kind: 'conflict', reason: 'BOOKING_MOVED_OR_DELETED' }
        const cl = classifyBooking(raw)
        if (cl.kind !== 'eligible') return { kind: 'skip', classification: cl }

        const plan = planTeamMembers({
          registrationId, eventSlug, organizerUid: raw.organizerUid as string,
          passId: raw.passId as string, passName: typeof raw.passName === 'string' ? raw.passName : '',
          leaderTicketCode: cl.ticketCode,
          attendee: raw.attendee as { name: string; email?: string; phone?: string },
          team: cl.team, generateCode: gen,
        })
        const checkin = legacyGroupCheckin(raw)
        const members: RegistrationMemberDoc[] = plan.members.map(m => ({ ...m, checkin, migratedFrom: MIGRATED_FROM, migrationRunId: runId }))

        const existing = await txn.getAll(...members.map(m => memberRef(m.memberId)))
        if (existing.some(s => s.exists)) return { kind: 'conflict', reason: 'MEMBER_DOCS_EXIST' }
        const leaderSnap = await txn.get(claimRef(cl.ticketCode))
        const leaderData = leaderSnap.data() as { registrationId?: string; eventSlug?: string; memberId?: string } | undefined
        if (leaderSnap.exists && (leaderData?.registrationId !== registrationId || (leaderData?.eventSlug && leaderData.eventSlug !== eventSlug))) {
          return { kind: 'conflict', reason: 'LEADER_CLAIM_CONFLICT' }
        }
        if (leaderData?.memberId && leaderData.memberId !== members[0].memberId) return { kind: 'conflict', reason: 'LEADER_CLAIM_CONFLICT' }
        const newClaims = members.slice(1).map(m => m.ticketCode)
        if (newClaims.length) {
          const snaps = await txn.getAll(...newClaims.map(claimRef))
          if (snaps.some(s => s.exists)) throw new TicketCodeCollisionError()
        }
        const itemSnap = await txn.get(itemRef)
        if (itemSnap.exists) return { kind: 'conflict', reason: 'LEDGER_ITEM_EXISTS' }

        // ── WRITE PHASE ───────────────────────────────────────────────────────
        const now = FieldValue.serverTimestamp()
        for (const m of members) txn.create(memberRef(m.memberId), { ...m, createdAt: now, updatedAt: now })
        for (const m of members.slice(1)) {
          txn.create(claimRef(m.ticketCode), { registrationId, memberId: m.memberId, eventSlug, migrationRunId: runId, createdAt: now })
        }
        const leaderClaim: LedgerItem['leaderClaim'] = leaderSnap.exists ? 'updated' : 'created'
        if (leaderSnap.exists) txn.update(claimRef(cl.ticketCode), { memberId: members[0].memberId, migrationRunId: runId })
        else txn.create(claimRef(cl.ticketCode), { registrationId, memberId: members[0].memberId, eventSlug, migrationRunId: runId, createdAt: now })
        // Additive booking fields only — payment, refunds, team, check-in fields and updatedAt are untouched.
        txn.update(regRef, {
          memberModel: MEMBER_MODEL_V2, headcount: members.length, memberIds: members.map(m => m.memberId),
          memberMigration: { runId, from: MIGRATED_FROM, migratedAt: now },
        })
        const item: LedgerItem = {
          registrationId, eventSlug, status: 'migrated', memberIds: members.map(m => m.memberId),
          createdClaimCodes: newClaims, leaderTicketCode: cl.ticketCode, leaderClaim,
          legacyGroup: checkin.state === 'legacy_group',
        }
        txn.create(itemRef, { ...item, migratedAt: now })
        return { kind: 'migrated', item, members: members.length }
      })
    } catch (err) {
      if (err instanceof TicketCodeCollisionError && attempt < CODE_ATTEMPTS - 1) { c.codeCollisionsRetried++; continue }
      throw err
    }
  }
  throw new TicketCodeCollisionError()
}

// ─── Validation (READ-ONLY) ──────────────────────────────────────────────────────

export interface ValidationIssue { registrationId?: string; memberId?: string; code: string; detail: string }
export interface ValidationReport {
  eventSlug: string; ok: boolean
  counts: { memberModelBookings: number; members: number; claimsChecked: number }
  issues: ValidationIssue[]
}

/**
 * Every member-model booking of the event has exactly `headcount` member documents that are its own, of this
 * event and workspace; m1 carries the booking's code; every member code is claimed by that member; no code is
 * used twice; and no member document of this event belongs to a booking that does not list it.
 */
export async function validateEventTeamMembers(eventSlug: string): Promise<ValidationReport> {
  const issues: ValidationIssue[] = []
  const counts = { memberModelBookings: 0, members: 0, claimsChecked: 0 }
  const listed = new Set<string>()
  const codes = new Map<string, string>()
  for await (const snap of eventRegistrations(eventSlug)) {
    const r = snap.data() as Record<string, unknown>
    if (r.memberModel !== MEMBER_MODEL_V2) continue
    counts.memberModelBookings++
    const ids = Array.isArray(r.memberIds) ? (r.memberIds as string[]) : []
    const team = r.team as { size?: number } | undefined
    // Phase 10 — `memberIds` lists every member ever created; `headcount` the ACTIVE ones. A cancellation moves one out
    // of headcount (cancelledMemberCount +1); a replacement adds a new id (replacementMemberCount +1).
    const cancelledN = typeof r.cancelledMemberCount === 'number' ? r.cancelledMemberCount : 0
    const replacedN = typeof r.replacementMemberCount === 'number' ? r.replacementMemberCount : 0
    if (ids.length !== Number(r.headcount) + cancelledN) issues.push({ registrationId: snap.id, code: 'HEADCOUNT_MISMATCH', detail: `${ids.length} ids vs headcount ${String(r.headcount)} + ${cancelledN} cancelled` })
    if (team?.size !== undefined && team.size !== ids.length - replacedN) issues.push({ registrationId: snap.id, code: 'TEAM_SIZE_MISMATCH', detail: `team.size ${team.size} vs ${ids.length - replacedN} original members` })
    ids.forEach((id, i) => { if (id !== `${snap.id}_m${i + 1}`) issues.push({ registrationId: snap.id, memberId: id, code: 'NON_DETERMINISTIC_ID', detail: `position ${i + 1}` }) })
    const docs = ids.length ? await adminDb.getAll(...ids.map(memberRef)) : []
    for (const [i, d] of docs.entries()) {
      listed.add(ids[i])
      if (!d.exists) { issues.push({ registrationId: snap.id, memberId: ids[i], code: 'MEMBER_MISSING', detail: 'listed but absent' }); continue }
      counts.members++
      const m = d.data() as RegistrationMemberDoc
      if (m.registrationId !== snap.id || m.eventSlug !== eventSlug || m.organizerUid !== r.organizerUid) {
        issues.push({ registrationId: snap.id, memberId: ids[i], code: 'MEMBER_OWNERSHIP_MISMATCH', detail: `${m.registrationId}/${m.eventSlug}/${m.organizerUid}` })
      }
      if (i === 0 && m.ticketCode !== r.ticketCode) issues.push({ registrationId: snap.id, memberId: ids[i], code: 'LEADER_CODE_CHANGED', detail: `${m.ticketCode} vs booking ${String(r.ticketCode)}` })
      if (m.checkin?.state === ('checked_in' as never) && m.migratedFrom) issues.push({ registrationId: snap.id, memberId: ids[i], code: 'INVENTED_ATTENDANCE', detail: 'a migrated member marked checked_in' })
      const prev = codes.get(m.ticketCode)
      if (prev) issues.push({ registrationId: snap.id, memberId: ids[i], code: 'DUPLICATE_CODE', detail: `${m.ticketCode} also on ${prev}` })
      codes.set(m.ticketCode, m.memberId)
      const claim = await claimRef(m.ticketCode).get()
      counts.claimsChecked++
      const cd = claim.data() as { registrationId?: string; memberId?: string } | undefined
      if (!claim.exists) issues.push({ registrationId: snap.id, memberId: ids[i], code: 'CLAIM_MISSING', detail: m.ticketCode })
      else if (cd?.registrationId !== snap.id || cd?.memberId !== m.memberId) issues.push({ registrationId: snap.id, memberId: ids[i], code: 'CLAIM_MISMATCH', detail: `${m.ticketCode} → ${cd?.registrationId}/${cd?.memberId}` })
    }
  }
  const all = await adminDb.collection(REGISTRATION_MEMBERS_COLLECTION).where('eventSlug', '==', eventSlug).get()
  for (const d of all.docs) if (!listed.has(d.id)) issues.push({ registrationId: (d.data() as RegistrationMemberDoc).registrationId, memberId: d.id, code: 'ORPHAN_MEMBER', detail: 'not listed by its booking' })
  return { eventSlug, ok: issues.length === 0, counts, issues }
}

// ─── Rollback ────────────────────────────────────────────────────────────────────

export interface RollbackReport {
  runId: string; eventSlug: string
  counts: { items: number; rolledBack: number; refused: number; alreadyRolledBack: number; membersDeleted: number; claimsDeleted: number }
  bookings: { registrationId: string; outcome: 'rolled_back' | 'refused' | 'already_rolled_back'; reason?: string }[]
}

const millis = (v: unknown) => (v instanceof Timestamp ? v.toMillis() : (v as { toMillis?: () => number })?.toMillis?.() ?? NaN)

/**
 * Undoes ONE run for ONE event. `confirm` must repeat the event slug exactly — a typo or a copied command for
 * another event refuses before anything is read. Only what the run ledger says the run created is removed.
 */
export async function rollbackTeamMembersRun(opts: { eventSlug: string; runId: string; confirm: string; actor?: string }): Promise<RollbackReport> {
  if (!opts.eventSlug || !opts.runId) throw new Error('An explicit eventSlug and runId are required.')
  if (opts.confirm !== opts.eventSlug) throw new Error(`Refusing: --confirm must repeat the event slug exactly (${opts.eventSlug}).`)
  const runRef = adminDb.collection(MIGRATION_RUNS_COLLECTION).doc(runDocId(opts.runId))
  const run = await runRef.get()
  if (!run.exists) throw new Error(`No migration run ${opts.runId}.`)
  if (run.data()?.eventSlug !== opts.eventSlug) throw new Error(`Run ${opts.runId} belongs to event ${String(run.data()?.eventSlug)}, not ${opts.eventSlug}.`)

  const report: RollbackReport = { runId: opts.runId, eventSlug: opts.eventSlug,
    counts: { items: 0, rolledBack: 0, refused: 0, alreadyRolledBack: 0, membersDeleted: 0, claimsDeleted: 0 }, bookings: [] }
  const items = await runRef.collection('items').get()
  for (const itemSnap of items.docs) {
    report.counts.items++
    const item = itemSnap.data() as LedgerItem
    if (item.status === 'rolled_back') { report.counts.alreadyRolledBack++; report.bookings.push({ registrationId: item.registrationId, outcome: 'already_rolled_back' }); continue }
    const out = await adminDb.runTransaction(async txn => {
      const regRef = adminDb.collection('registrations').doc(item.registrationId)
      const [reg, memberSnaps, claimSnaps, leader] = await Promise.all([
        txn.get(regRef),
        txn.getAll(...item.memberIds.map(memberRef)),
        item.createdClaimCodes.length ? txn.getAll(...item.createdClaimCodes.map(claimRef)) : Promise.resolve([] as DocumentSnapshot[]),
        txn.get(claimRef(item.leaderTicketCode)),
      ])
      const r = reg.data() as Record<string, unknown> | undefined
      const refuse = (reason: string) => ({ ok: false as const, reason })
      if (!r || r.eventSlug !== opts.eventSlug) return refuse('BOOKING_MOVED_OR_DELETED')
      if ((r.memberMigration as { runId?: string } | undefined)?.runId !== opts.runId) return refuse('BOOKING_NOT_FROM_THIS_RUN')
      for (const s of memberSnaps) {
        const m = s.data() as RegistrationMemberDoc | undefined
        if (!m) return refuse(`MEMBER_MISSING:${s.id}`)
        if (m.migrationRunId !== opts.runId) return refuse(`MEMBER_NOT_FROM_THIS_RUN:${s.id}`)
        if (m.status !== 'active') return refuse(`MEMBER_CHANGED_STATUS:${s.id}`)
        const expected = item.legacyGroup ? 'legacy_group' : 'not_checked_in'
        if (m.checkin?.state !== expected) return refuse(`MEMBER_CHECKED_IN:${s.id}`)
        if (millis(m.updatedAt) !== millis(m.createdAt)) return refuse(`MEMBER_EDITED:${s.id}`)
      }
      for (const s of claimSnaps) if (!s.exists || (s.data() as { migrationRunId?: string }).migrationRunId !== opts.runId) return refuse(`CLAIM_NOT_FROM_THIS_RUN:${s.id}`)
      if (!leader.exists || (leader.data() as { migrationRunId?: string }).migrationRunId !== opts.runId) return refuse('LEADER_CLAIM_CHANGED')

      for (const s of memberSnaps) txn.delete(s.ref)
      for (const s of claimSnaps) txn.delete(s.ref)
      if (item.leaderClaim === 'created') txn.delete(leader.ref)
      else txn.update(leader.ref, { memberId: FieldValue.delete(), migrationRunId: FieldValue.delete() })
      txn.update(regRef, { memberModel: FieldValue.delete(), headcount: FieldValue.delete(), memberIds: FieldValue.delete(), memberMigration: FieldValue.delete() })
      // The ledger stays — marked, never deleted — as the audit evidence of both the migration and its rollback.
      txn.update(itemSnap.ref, { status: 'rolled_back', rolledBackAt: FieldValue.serverTimestamp(), rolledBackBy: opts.actor ?? null })
      return { ok: true as const, members: memberSnaps.length, claims: claimSnaps.length + (item.leaderClaim === 'created' ? 1 : 0) }
    })
    if (out.ok) {
      report.counts.rolledBack++; report.counts.membersDeleted += out.members; report.counts.claimsDeleted += out.claims
      report.bookings.push({ registrationId: item.registrationId, outcome: 'rolled_back' })
    } else {
      report.counts.refused++
      report.bookings.push({ registrationId: item.registrationId, outcome: 'refused', reason: out.reason })
    }
  }
  await runRef.update({ rollback: { at: FieldValue.serverTimestamp(), by: opts.actor ?? null, counts: report.counts } })
  return report
}
