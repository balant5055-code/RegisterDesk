// Server-only: Firebase Admin SDK.

import { FieldValue, AggregateField }  from 'firebase-admin/firestore'
import type { Transaction, DocumentReference } from 'firebase-admin/firestore'
import { adminDb }     from '@/lib/firebase/admin'
import { ATTENDEE_FEE_FIELD } from '@/lib/registrations/revenueBasis'
import { EVENT_STATS_VERSION, type RegistrationCounter } from '@/lib/registrations/types'
import { teamExtraOf } from '@/lib/registrations/capacityUnit'

const col = () => adminDb.collection('registrationCounters')

// ─── Distributed ATTENDANCE (check-in) counter (GA-5 S3) ──────────────────────
//
// ONLY the check-in / attendance fields (checkedInCount, passCheckedInCounts) are
// sharded — they are the genuine mass-burst write path (gate scanning) and, unlike
// totalCount/passCounts, are NEVER read inside a transaction to gate capacity, so
// distributing their writes cannot cause overselling. totalCount/passCounts/revenue
// stay on the single base doc BY DESIGN: the registration transaction reads them to
// enforce capacity, and that single serialization point is what prevents overselling.
//
// Model (backward-compatible, migration-free): the base doc keeps holding any legacy
// check-in counts; NEW gate check-ins increment one of N deterministic shard docs
// under `registrationCounters/{slug}/attendanceShards/{k}`, plus a `recon` shard for
// reconciliation corrections. Every read SUMS base + shards, so old events (no shards)
// and new events (base=0, shards accumulate) both read correctly with no migration.

export const ATTENDANCE_COUNTER_SHARDS = 10

const attendanceShardsCol = (eventSlug: string) =>
  col().doc(eventSlug).collection('attendanceShards')

// Deterministic, well-distributed shard index from the registration id — so a
// check-in and its later undo target the SAME shard (per-shard stays non-negative).
function attendanceShardIndex(registrationId: string): number {
  let h = 0
  for (let i = 0; i < registrationId.length; i++) h = (h * 31 + registrationId.charCodeAt(i)) | 0
  return Math.abs(h) % ATTENDANCE_COUNTER_SHARDS
}

/** The deterministic attendance shard doc for a registration's check-in delta. */
export function attendanceShardRef(eventSlug: string, registrationId: string): DocumentReference {
  return attendanceShardsCol(eventSlug).doc(String(attendanceShardIndex(registrationId)))
}

/** A dedicated shard for RECONCILIATION corrections (kept out of the hot numeric
 *  shard range). Summed by getAttendanceShardSums like any other shard. */
export function attendanceReconShardRef(eventSlug: string): DocumentReference {
  return attendanceShardsCol(eventSlug).doc('recon')
}

interface AttendanceShardData { checkedInCount?: number; passCheckedInCounts?: Record<string, number> }

/**
 * RD-DASH-11B — the shape `getAttendanceShardSums` already returned, given a name.
 *
 * Purely additive: a caller that folds the shards itself (the dashboard route now folds each
 * slug exactly once and shares the result with two consumers) needs to type the value it is
 * carrying. No new query, no new helper, no behaviour change.
 */
export interface AttendanceShardSums {
  checkedInCount:      number
  passCheckedInCounts: Record<string, number>
}

/** Sums the check-in fields across all attendance shards for an event. */
export async function getAttendanceShardSums(
  eventSlug: string,
): Promise<AttendanceShardSums> {
  const snap = await attendanceShardsCol(eventSlug).get()
  let checkedInCount = 0
  const passCheckedInCounts: Record<string, number> = {}
  for (const s of snap.docs) {
    const d = s.data() as AttendanceShardData
    checkedInCount += d.checkedInCount ?? 0
    for (const [pid, n] of Object.entries(d.passCheckedInCounts ?? {})) {
      passCheckedInCounts[pid] = (passCheckedInCounts[pid] ?? 0) + (n ?? 0)
    }
  }
  return { checkedInCount, passCheckedInCounts }
}

/** Folds attendance shard sums into a base counter object (pure). */
export function foldAttendanceShards(
  base: RegistrationCounter,
  shards: AttendanceShardSums,
): RegistrationCounter {
  if (shards.checkedInCount === 0 && Object.keys(shards.passCheckedInCounts).length === 0) return base
  const passCI: Record<string, number> = { ...(base.passCheckedInCounts ?? {}) }
  for (const [pid, n] of Object.entries(shards.passCheckedInCounts)) passCI[pid] = (passCI[pid] ?? 0) + n
  return { ...base, checkedInCount: (base.checkedInCount ?? 0) + shards.checkedInCount, passCheckedInCounts: passCI }
}

// ─── Reads ────────────────────────────────────────────────────────────────────

/**
 * Returns the live registration counter for an event — with the distributed
 * attendance shards folded in, so `checkedInCount` / `passCheckedInCounts` reflect
 * every gate check-in. Returns null (not 0) when the event has no counter at all
 * (callers treat null as all-zero). Backward-compatible: an event with no shards
 * reads exactly as before.
 */
export interface CounterReadOptions {
  /**
   * F6 · false skips the attendanceShards query (one subcollection read per event) for callers
   * that never read check-in figures — the events list. The returned counter then carries the
   * base document's check-in fields only, unfolded; every other field is identical. Default
   * true: every existing caller is unchanged.
   */
  attendance?: boolean
}

export async function getRegistrationCounter(
  eventSlug: string,
  opts: CounterReadOptions = {},
): Promise<RegistrationCounter | null> {
  const baseRef = col().doc(eventSlug)
  if (opts.attendance === false) {
    const snap = await baseRef.get()
    return snap.exists ? (snap.data() as RegistrationCounter) : null
  }
  const [snap, shards] = await Promise.all([baseRef.get(), getAttendanceShardSums(eventSlug)])
  if (!snap.exists) {
    // No base doc: only surface a value if shards somehow exist (defensive).
    if (shards.checkedInCount === 0 && Object.keys(shards.passCheckedInCounts).length === 0) return null
    return foldAttendanceShards({ eventSlug } as RegistrationCounter, shards)
  }
  return foldAttendanceShards(snap.data() as RegistrationCounter, shards)
}

/**
 * EA-2 S1 — read the per-event statistics doc together with a `complete` flag
 * indicating whether its denormalized aggregates (revenuePaise, status counts)
 * are trustworthy (i.e. the doc has been backfilled to the current stats
 * version). When `complete` is false, callers MUST fall back to a
 * source-of-truth computation rather than trusting the aggregate fields; the
 * always-maintained fields (totalCount, passCounts, checkedInCount) remain
 * reliable regardless.
 */
export async function getEventStats(
  eventSlug: string,
  opts: CounterReadOptions = {},
): Promise<{ counter: RegistrationCounter | null; complete: boolean }> {
  const counter = await getRegistrationCounter(eventSlug, opts)
  const complete = !!counter && (counter.statsVersion ?? 0) >= EVENT_STATS_VERSION
  return { counter, complete }
}

/**
 * RD-EVENTS-01 Phase 1 — the canonical source-of-truth CONFIRMED revenue for an event,
 * recomputed from the ledger: Σ `amount` over CONFIRMED registrations. This is the SAME
 * refund-stable definition the denormalized `revenuePaise` counter field maintains (a refund
 * keeps status 'confirmed' and does not change `amount`), so a complete counter and this
 * fallback reconcile to the identical figure. It is the ONE fallback used when a counter is
 * not yet backfilled (getEventStats().complete === false) — mirroring the dashboard's reader
 * (app/api/organizer/dashboard/route.ts) so Events, Dashboard and Finance never diverge.
 * Never throws (returns 0 on aggregate failure). Served by the existing (eventSlug, status) index.
 */
export async function sumConfirmedRevenueFromLedger(eventSlug: string): Promise<number> {
  return (await sumConfirmedRevenueFromLedgerChecked(eventSlug)).value
}

/**
 * RD-EVENT-02 (H1) — the SAME aggregate as `sumConfirmedRevenueFromLedger`, reporting
 * whether it actually ran.
 *
 * The swallow-to-zero above is correct for a caller that has no way to say "unknown",
 * but it is exactly what turned an unreadable event into a confident "₹0" on the Events
 * list. This variant is now the one source of that number and the legacy export is a
 * thin projection of it, so every existing caller (Dashboard, Finance, Registrations)
 * keeps byte-identical behaviour and there is still only ONE revenue definition.
 *
 * `ok: false` means the read failed — `value` is then 0 only because a number has to be
 * returned, and a caller MUST NOT display it.
 */
export async function sumConfirmedRevenueFromLedgerChecked(
  eventSlug: string,
): Promise<{ value: number; ok: boolean }> {
  const [agg, fees] = await Promise.all([
    adminDb.collection('registrations')
      .where('eventSlug', '==', eventSlug)
      .where('status',    '==', 'confirmed')
      .aggregate({ s: AggregateField.sum('amount') })
      .get()
      .catch(() => null),
    sumConfirmedAttendeeFeesChecked(eventSlug),
  ])
  if (!agg || !fees.ok) return { value: 0, ok: false }
  // RD-FIN-02 B5 · Ticket revenue = Σ ticket base = Σ amount − Σ attendee fees (see revenueBasis.ts).
  return { value: Math.max(0, (agg.data().s ?? 0) - fees.value), ok: true }
}

// RD-FIN-02 B5 · does ANY registration on the platform carry an attendee fee? A single-field range
// query (automatic index — no deploy needed). While none does (attendee-pays has never been used) the
// per-event fee sum is exactly 0 and its composite index is never touched, so this change cannot fail
// a production read before `(eventSlug, status, attendeeFeePaise)` is deployed. Cached 60 s.
let feeExistence: { value: boolean; at: number } | null = null
async function anyAttendeeFeeExists(): Promise<boolean | null> {
  if (feeExistence && Date.now() - feeExistence.at < 60_000) return feeExistence.value
  try {
    const snap = await adminDb.collection('registrations').where(ATTENDEE_FEE_FIELD, '>', 0).limit(1).select().get()
    feeExistence = { value: !snap.empty, at: Date.now() }
    return feeExistence.value
  } catch { return null }
}
/** Test seam: forget the cached existence answer. */
export function resetAttendeeFeeExistenceCache(): void { feeExistence = null }

/** Σ attendee-borne fees over CONFIRMED registrations of one event. ok:false ⇒ unknown (never shown as 0). */
export async function sumConfirmedAttendeeFeesChecked(eventSlug: string): Promise<{ value: number; ok: boolean }> {
  const exists = await anyAttendeeFeeExists()
  if (exists === false) return { value: 0, ok: true }
  if (exists === null) return { value: 0, ok: false }
  // Its OWN aggregate (never folded into the amount sum): a doc without the field drops out of a
  // multi-field aggregate index, which would undercount `amount`.
  const agg = await adminDb.collection('registrations')
    .where('eventSlug', '==', eventSlug)
    .where('status',    '==', 'confirmed')
    .aggregate({ s: AggregateField.sum(ATTENDEE_FEE_FIELD) })
    .get()
    .catch(() => null)
  return agg ? { value: agg.data().s ?? 0, ok: true } : { value: 0, ok: false }
}

export interface RegistrationStatusCounts {
  total:      number
  confirmed:  number
  pending:    number
  cancelled:  number
  waitlisted: number
  rejected:   number
  checkedIn:  number
}

/**
 * RD-REGISTRATIONS-01 Phase 4 (M8) — the ONE source-of-truth registration statistics
 * fallback, used when a counter is not yet backfilled (getEventStats().complete === false).
 * Computes the full status breakdown + checked-in via indexed count() aggregates that transfer
 * ZERO documents — replacing the former per-registration projected scans. `checkedInAt` exists
 * IFF a registration is checked in (check-in sets it, undo-checkin FieldValue.delete()s it), so
 * ordering by it counts the checked-in exactly. Every aggregate is served by an EXISTING index
 * ((organizerUid,eventSlug), (…,status), (…,checkedInAt)) — no new index. Shared by the
 * per-event registrations LIST and the attendance dashboard so there is one implementation.
 */
export async function aggregateRegistrationStatusCounts(
  organizerUid: string,
  eventSlug:    string,
): Promise<RegistrationStatusCounts> {
  const base = adminDb.collection('registrations')
    .where('organizerUid', '==', organizerUid)
    .where('eventSlug',    '==', eventSlug)
  const [total, confirmed, pending, cancelled, waitlisted, rejected, checkedIn] = await Promise.all([
    base.count().get(),
    base.where('status', '==', 'confirmed').count().get(),
    base.where('status', '==', 'pending').count().get(),
    base.where('status', '==', 'cancelled').count().get(),
    base.where('status', '==', 'waitlisted').count().get(),
    base.where('status', '==', 'rejected').count().get(),
    base.orderBy('checkedInAt', 'desc').count().get(),
  ])
  return {
    total:      total.data().count,
    confirmed:  confirmed.data().count,
    pending:    pending.data().count,
    cancelled:  cancelled.data().count,
    waitlisted: waitlisted.data().count,
    rejected:   rejected.data().count,
    checkedIn:  checkedIn.data().count,
  }
}

// ─── Writes (used inside registration transaction) ────────────────────────────

/**
 * Returns a plain object suitable for use inside a Firestore transaction or
 * batch write to atomically confirm a registration: increments the total count,
 * the pass-specific count and (EA-2 S1) the denormalized confirmed revenue.
 *
 * NOTE: this deliberately does NOT stamp `statsVersion`. Only publish-time init
 * and reconciliation (which recompute from full history) may mark a doc
 * complete — an increment on a not-yet-backfilled legacy doc must never flip it
 * to "complete", or its partial revenue would be wrongly trusted.
 *
 * Usage inside a transaction:
 *   txn.set(counterRef, buildCounterIncrement(eventSlug, passId, { amountPaise }), { merge: true })
 */
export function buildCounterIncrement(
  eventSlug: string,
  passId:    string,
  opts?:     { amountPaise?: number; checkedIn?: boolean; teamExtra?: number },
): Record<string, unknown> {
  // RD-PAY-P0-3 · DOTTED KEYS ARE NOT FIELD PATHS UNDER set(). Every caller applies this
  // with `txn.set(ref, …, { merge: true })` (see the usage note above), and `set()` — unlike
  // `update()` — treats a key containing a dot as a LITERAL field name. `passCounts.p1`
  // therefore created a top-level field literally called "passCounts.p1" and left
  // `passCounts` an empty map, so every reader of `passCounts[passId]` — including the
  // PER-PASS CAPACITY GATE in verify-payment, the webhook and createRegistration — always
  // read 0 and a sold-out pass could be oversold without limit. Verified against the
  // emulator: keys were `passCounts | passCounts.p1 | totalCount`, `passCounts` = `{}`.
  //
  // The nested-map form is what `set({merge:true})` actually merges: it increments this
  // pass's key and leaves every sibling pass untouched.
  const update: Record<string, unknown> = {
    eventSlug,
    totalCount:                FieldValue.increment(1),
    passCounts:                { [passId]: FieldValue.increment(1) },
    updatedAt:                 FieldValue.serverTimestamp(),
  }
  // Confirmed revenue — refund-stable (a refund keeps status 'confirmed' and
  // does not change `amount`). Only written when there is revenue to add.
  if (opts?.amountPaise && opts.amountPaise > 0) {
    update.revenuePaise = FieldValue.increment(opts.amountPaise)
  }
  // Walk-in / check-in-on-create: count the check-in — event-level and per-pass —
  // in the same atomic write.
  if (opts?.checkedIn) {
    update.checkedInCount = FieldValue.increment(1)
    update.passCheckedInCounts = { [passId]: FieldValue.increment(1) }   // nested, not dotted
  }
  // Team Registration 2.0 · Phase 9 — the team's people beyond one booking, in the same write (people-based capacity).
  Object.assign(update, teamExtraDelta(passId, opts?.teamExtra ?? 0, 1))
  return update
}

/**
 * Team Registration 2.0 · Phase 9 — the people BEYOND one per booking (a team of N adds N − 1), moved in lockstep with
 * the booking's own seat by every path that moves it. Nested-map form, for `set({ merge: true })`. Empty for an
 * individual (`extra` 0), so every existing write is unchanged.
 */
export function teamExtraDelta(passId: string, extra: number, dir: 1 | -1, kind: 'confirmed' | 'reserved' = 'confirmed'): Record<string, unknown> {
  const x = Number.isInteger(extra) && extra > 0 ? extra : 0
  if (x === 0) return {}
  return kind === 'confirmed'
    ? { teamExtraCount: FieldValue.increment(dir * x), passTeamExtraCounts: { [passId]: FieldValue.increment(dir * x) } }
    : { reservedTeamExtraCount: FieldValue.increment(dir * x), reservedPassTeamExtraCounts: { [passId]: FieldValue.increment(dir * x) } }
}

/** Phase 9 — the same delta as dotted FIELD PATHS, for `txn.update()`. */
export function teamExtraDeltaForUpdate(passId: string, extra: number, dir: 1 | -1, kind: 'confirmed' | 'reserved' = 'confirmed'): Record<string, unknown> {
  const x = Number.isInteger(extra) && extra > 0 ? extra : 0
  if (x === 0) return {}
  return kind === 'confirmed'
    ? { teamExtraCount: FieldValue.increment(dir * x), [`passTeamExtraCounts.${passId}`]: FieldValue.increment(dir * x) }
    : { reservedTeamExtraCount: FieldValue.increment(dir * x), [`reservedPassTeamExtraCounts.${passId}`]: FieldValue.increment(dir * x) }
}

/**
 * RD-B11 R1 — a seat reservation for a paid registration awaiting approval (see
 * lib/registrations/capacityReservation). `dir` +1 reserves, −1 releases. Nested map form, for
 * `txn.set(…, { merge: true })` — the same dotted-key rule as buildCounterIncrement above.
 */
export function buildReservationDelta(passId: string, dir: 1 | -1, teamExtra = 0): Record<string, unknown> {
  return {
    reservedCount:      FieldValue.increment(dir),
    reservedPassCounts: { [passId]: FieldValue.increment(dir) },
    updatedAt:          FieldValue.serverTimestamp(),
    ...teamExtraDelta(passId, teamExtra, dir, 'reserved'),   // Phase 9 — a team's reserved people
  }
}

/**
 * RD-B11 R1 — a COMPLETED full refund releases the seat a pending paid registration reserved.
 * WRITES ONLY (call after every read of the transaction that records `paymentStatus: 'refunded'`).
 * Exactly once: it acts only while the registration still carries `capacityReserved: true`, and
 * clears the flag in this same transaction — a redelivered webhook, a second finalizer, or the later
 * rejection / cancellation all find it cleared and release nothing. A confirmed registration (its
 * reservation was converted at approval) and a legacy one without the flag are untouched.
 */
export function stageRefundedReservationRelease(
  tx:     Transaction,
  regRef: DocumentReference,
  reg:    { status?: unknown; capacityReserved?: unknown; passId?: unknown; eventSlug?: unknown; registrationType?: unknown; team?: { size?: unknown } | null; headcount?: unknown } | undefined,
): boolean {
  if (!reg || reg.status !== 'pending' || reg.capacityReserved !== true) return false
  if (typeof reg.passId !== 'string' || typeof reg.eventSlug !== 'string') return false
  tx.update(regRef, { capacityReserved: false, capacityReleasedAt: FieldValue.serverTimestamp() })
  tx.set(col().doc(reg.eventSlug), buildReservationDelta(reg.passId, -1, teamExtraOf(reg)), { merge: true })
  return true
}

/** The same release as its own transaction — for a refund path that marks `refunded` outside one. */
export async function releaseRefundedReservation(registrationId: string): Promise<boolean> {
  const regRef = adminDb.collection('registrations').doc(registrationId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(regRef)
    const reg = snap.data() as ({ paymentStatus?: unknown } & Parameters<typeof stageRefundedReservationRelease>[2]) | undefined
    if (!reg || reg.paymentStatus !== 'refunded') return false
    return stageRefundedReservationRelease(tx, regRef, reg)
  })
}

/** The same delta as dotted FIELD PATHS, for `txn.update()` (where dots ARE paths). */
export function buildReservationDeltaForUpdate(passId: string, dir: 1 | -1, teamExtra = 0): Record<string, unknown> {
  return {
    reservedCount:                    FieldValue.increment(dir),
    [`reservedPassCounts.${passId}`]: FieldValue.increment(dir),
    ...teamExtraDeltaForUpdate(passId, teamExtra, dir, 'reserved'),   // Phase 9
  }
}

/**
 * EA-2 S2 — the atomic attendance delta shared by every check-in / undo write
 * path (the canonical check-in transaction, the scanner, and both undo routes).
 * Centralising the shape here keeps the event-level and per-pass checked-in
 * counters in lockstep without introducing a new write path. `dir` is +1 for a
 * check-in and -1 for an undo. Callers guard against undo-below-zero via the
 * registration's own `checkedIn` flag (idempotent), exactly as before.
 */
export function buildCheckinDelta(passId: string, dir: 1 | -1): Record<string, unknown> {
  // Nested, not dotted — writeCheckinDelta applies this with set({merge:true}), where a
  // dotted key is a literal field name. See buildCounterIncrement for the full note.
  return {
    checkedInCount:      FieldValue.increment(dir),
    passCheckedInCounts: { [passId]: FieldValue.increment(dir) },
    updatedAt:           FieldValue.serverTimestamp(),
  }
}

/**
 * GA-5 S3 — applies an attendance (check-in) delta inside the caller's transaction,
 * routed to the registration's DETERMINISTIC shard so mass gate scanning spreads
 * writes across ATTENDANCE_COUNTER_SHARDS docs instead of contending one. Same
 * transaction semantics (blind, exactly-once-per-commit, idempotent) as before; the
 * only change is the write TARGET. Check-in / undo of the same registration hit the
 * same shard. Replaces the previous `txn.set(baseCounterRef, buildCheckinDelta(...))`.
 */
export function writeCheckinDelta(
  txn: Transaction, eventSlug: string, registrationId: string, passId: string, dir: 1 | -1,
): void {
  txn.set(attendanceShardRef(eventSlug, registrationId), buildCheckinDelta(passId, dir), { merge: true })
}

/**
 * Ensures a zero-valued, fully-backfilled counter document exists for an event.
 * Called once during publish — idempotent via set+merge. A brand-new event has
 * no registrations, so its zero statistics are trivially COMPLETE: we stamp
 * `statsVersion` here so every subsequent increment keeps the doc current
 * without reconciliation ever needing to backfill it. Pre-creating the document
 * also avoids a missing-document edge case during the first registration.
 */
export async function ensureCounterExists(eventSlug: string): Promise<void> {
  await col().doc(eventSlug).set(
    {
      eventSlug,
      totalCount:          0,
      passCounts:          {},
      checkedInCount:      0,
      passCheckedInCounts: {},
      revenuePaise:        0,
      pendingCount:        0,
      cancelledCount:      0,
      rejectedCount:       0,
      statsVersion:        EVENT_STATS_VERSION,
      updatedAt:           FieldValue.serverTimestamp(),
    },
    { merge: true },
  )
}

/**
 * Decrement helper — used when a confirmed registration is cancelled.
 * Never decrements below 0 via max(0, current - 1) enforced by the caller.
 */
export function buildCounterDecrement(passId: string): Record<string, unknown> {
  // Nested, not dotted — same reason as buildCounterIncrement. (Currently unreferenced;
  // corrected so it is not a trap for the next caller.)
  return {
    totalCount:                FieldValue.increment(-1),
    passCounts:                { [passId]: FieldValue.increment(-1) },
    updatedAt:                 FieldValue.serverTimestamp(),
  }
}
