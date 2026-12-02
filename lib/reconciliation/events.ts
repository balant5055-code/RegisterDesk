// Event + pass counter reconciliation (Phase G.5). Source of truth: registrations.
//
//   registrationCounters/{eventSlug}.totalCount       = # confirmed registrations
//   registrationCounters/{eventSlug}.checkedInCount   = # registrations checkedIn
//   registrationCounters/{eventSlug}.passCounts[pid]  = # confirmed for that pass
//   registrationCounters/{eventSlug}.reservedCount    = # PENDING registrations holding a reserved seat
//   registrationCounters/{eventSlug}.reservedPassCounts[pid] = the same, for that pass   (RD-B11 R1)
//
// One projected scan per event (eventSlug is globally unique → single-field auto
// index) computes all three, so reconcileEvents/reconcilePasses share the path and
// the cron's reconcileEventsAndPasses scans each event exactly once.

import { FieldValue, FieldPath } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureError } from '@/lib/monitoring/sentry'
import { mismatch, unverifiable, RECON_PAGE_DEFAULT, RECON_BUDGET_MS, RECON_CURSOR_FLUSH, type CounterMismatch, type ReconcileOptions, type ReconcileResult, type ReconcileUnverifiable } from '@/lib/reconciliation/types'
import { readCursor, writeCursor } from '@/lib/reconciliation/cursor'
import { EVENT_STATS_VERSION } from '@/lib/registrations/types'
import { getAttendanceShardSums, attendanceReconShardRef, sumConfirmedRevenueFromLedgerChecked, ATTENDANCE_COUNTER_SHARDS } from '@/lib/firebase/firestore/registrationCounters'

const COUNTERS = 'registrationCounters'

// Cheap aggregation helpers (no document reads) — the wallet-reconciler pattern.
async function countQ(q: FirebaseFirestore.Query): Promise<number> {
  const snap = await q.count().get()
  return snap.data().count
}

interface CounterData {
  totalCount?: number; checkedInCount?: number; passCounts?: Record<string, number>
  // EA-2 S1 denormalized statistics
  statsVersion?: number; revenuePaise?: number; pendingCount?: number; cancelledCount?: number; rejectedCount?: number
  // EA-2 S2 per-pass attendance
  passCheckedInCounts?: Record<string, number>
  // RD-B11 R1 — seats reserved by paid registrations awaiting approval (separate from confirmed)
  reservedCount?: number; reservedPassCounts?: Record<string, number>
  // Team Registration 2.0 · Phase 9 — people beyond one per team booking
  teamExtraCount?: number; reservedTeamExtraCount?: number
  passTeamExtraCounts?: Record<string, number>; reservedPassTeamExtraCounts?: Record<string, number>
}

// ─── F-06 · the guarded write ───────────────────────────────────────────────────────────────────
//
// The aggregates above are computed OUTSIDE any transaction, AFTER the counter snapshot `c` was read. Writing their
// absolute values blindly lost every live change that committed in between (a registration landing between the snapshot
// and the counts made a field "mismatch"; one landing between the counts and the write was then OVERWRITTEN — an
// oversell even on a counter that was correct). The repair is now applied only in a short transaction that re-reads the
// counter and finds every PROTECTED field exactly as it was in the snapshot. Every live mutation of a registration's
// status, pass, reservation or revenue changes one of these fields in the SAME transaction as the registration, so
// "unchanged since the snapshot" ⇒ no counted registration changed since ⇒ the aggregates are exact. Any change ⇒
// nothing is written (no partial repair) and the mismatches are reported 'concurrent_change'; the next quiet run
// repairs. The transaction reads the counter, so it conflicts with — and serializes against — every live counter write.

// The guard lives in ./counterGuard (shared with the Team Registration 2.0 people-count backfill); re-exported here
// unchanged so every existing importer keeps working.
import { PROTECTED_COUNTER_FIELDS, PROTECTED_COUNTER_MAPS, countMapsEqual, protectedCounterFieldsUnchanged } from './counterGuard'
import { computeTeamExtraCounts } from '@/lib/registrations/teamExtraCounts'
export { PROTECTED_COUNTER_FIELDS, PROTECTED_COUNTER_MAPS, countMapsEqual, protectedCounterFieldsUnchanged }
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const asMap = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {})
/** The EFFECTIVE check-in values (base counter + every attendance shard), for the attendance guard. */
function effectiveAttendance(base: Record<string, unknown> | undefined, shards: Array<Record<string, unknown> | undefined>) {
  let checkedIn = num(base?.checkedInCount)
  const pass: Record<string, number> = {}
  for (const [k, v] of Object.entries(asMap(base?.passCheckedInCounts))) pass[k] = (pass[k] ?? 0) + num(v)
  for (const s of shards) {
    checkedIn += num(s?.checkedInCount)
    for (const [k, v] of Object.entries(asMap(s?.passCheckedInCounts))) pass[k] = (pass[k] ?? 0) + num(v)
  }
  return { checkedIn, pass }
}

/** Exported for tests (RD-FIN-02). */
export async function reconcileOneEvent(
  slug: string, scope: { events: boolean; passes: boolean }, repair: boolean,
  /** Final-audit B1 — checks that could not complete are appended here (report-only; absent ⇒ not collected). */
  incomplete?: ReconcileUnverifiable[],
): Promise<CounterMismatch[]> {
  const counterSnap = await adminDb.collection(COUNTERS).doc(slug).get()
  if (!counterSnap.exists) return []
  const c = counterSnap.data() as CounterData

  // GA-5 S3: the check-in fields are distributed across attendance shards, so compare
  // against the EFFECTIVE value (base + shards) and repair via a corrective delta to
  // the recon shard — never an absolute base write (which would double-count).
  const shardSums = await getAttendanceShardSums(slug)
  // F-06 — the effective attendance this run's corrections are computed against (compared again in the guarded write)
  const attendanceSnapshot = effectiveAttendance(c as Record<string, unknown>, [shardSums as unknown as Record<string, unknown>])
  const effCheckedIn = (c.checkedInCount ?? 0) + shardSums.checkedInCount
  const effPassCI = (pid: string): number => (c.passCheckedInCounts?.[pid] ?? 0) + (shardSums.passCheckedInCounts[pid] ?? 0)
  const shardRepairs: Record<string, unknown> = {}

  // GA-7C P1-1: recompute the denormalized statistics with cheap COUNT/SUM
  // aggregation queries (no document reads, constant memory) instead of the former
  // O(attendees) projected scan that OOM'd / timed out on 50k+ events. Same wallet-
  // reconciler pattern; results are identical to the scan for real data. Also still
  // the BACKFILL path — stamping statsVersion below flips a legacy event to "trusted".
  const regsCol = adminDb.collection('registrations').where('eventSlug', '==', slug)

  // Candidate pass IDs.
  //
  // RD-PAY-P0-4: this used to be ONLY the union of passes already tracked on the
  // counter/shards, resting on "a confirmed registration always increments its pass key
  // atomically". That assumption was false while `buildCounterIncrement` emitted a dotted
  // key under `set({merge:true})` — the dot was taken literally, so `passCounts` stayed
  // `{}` and the union was EMPTY. The reconciler therefore found no passes to check and
  // silently repaired nothing, which is exactly the state a rebuild has to fix.
  //
  // The event's own configured passes are now included. That set is authoritative, tiny
  // (a handful per event) and costs ONE extra document read, so a counter whose per-pass
  // map was lost can be rebuilt from the registrations without an O(attendees) scan.
  const eventSnap = await adminDb.collection('events').doc(slug).get()
  const rawPricing = (eventSnap.data()?.pricing ?? null) as Record<string, unknown> | null
  const configuredPassIds = Array.isArray(rawPricing?.passes)
    ? (rawPricing.passes as Record<string, unknown>[]).map(p => String(p.id ?? '')).filter(Boolean)
    : []

  const passIds = [...new Set<string>([
    ...Object.keys(c.passCounts ?? {}),
    ...Object.keys(c.reservedPassCounts ?? {}),
    ...Object.keys(c.passCheckedInCounts ?? {}),
    ...Object.keys(shardSums.passCheckedInCounts),
    ...configuredPassIds,
  ])]

  // RD-B11 R1 — a reservation is held exactly while a registration is PENDING with capacityReserved
  // (settlement sets it; approval converts it; a completed refund, rejection or cancellation clears it).
  const reservedQ = regsCol.where('status', '==', 'pending').where('capacityReserved', '==', true)
  const [total, pending, cancelled, rejected, checkedIn, revenuePaise, perPass, reserved, extras] = await Promise.all([
    countQ(regsCol.where('status', '==', 'confirmed')),
    countQ(regsCol.where('status', '==', 'pending')),
    countQ(regsCol.where('status', '==', 'cancelled')),
    countQ(regsCol.where('status', '==', 'rejected')),
    countQ(regsCol.where('checkedIn', '==', true)),
    // RD-FIN-02 B5 · the SAME ticket-basis definition the counter maintains (Σ amount − Σ attendee
    // fees). Throws on an unreadable aggregate so the counter is never "repaired" to a guess.
    sumConfirmedRevenueFromLedgerChecked(slug).then(r => { if (!r.ok) throw new Error('revenue_aggregate_failed'); return r.value }),
    // Per-pass confirmed + checked-in counts (bounded by pass count, all in parallel).
    Promise.all(passIds.map(async pid => {
      const [pc, pci, pr] = await Promise.all([
        countQ(regsCol.where('status', '==', 'confirmed').where('passId', '==', pid)),
        countQ(regsCol.where('checkedIn', '==', true).where('passId', '==', pid)),
        countQ(reservedQ.where('passId', '==', pid)),
      ])
      return [pid, pc, pci, pr] as const
    })),
    countQ(reservedQ),
    // Team Registration 2.0 · Phase 9 — people beyond one per team booking, recounted the same way.
    // Final-audit B1 — ISOLATED: a failure of these aggregates (e.g. a composite index not yet deployed) must not stop
    // the event's other counters being verified and repaired. It resolves to null instead: the four team fields are
    // then neither compared nor written (their stored values are kept) and the run reports them as unverifiable.
    computeTeamExtraCounts(slug, passIds).catch((err: unknown) => {
      captureError(err, { scope: 'global_reconciliation', entityType: 'event', eventSlug: slug, check: 'teamExtraCounts' })
      incomplete?.push(unverifiable('event', slug, 'teamExtraCounts',
        `aggregate_failed:${err instanceof Error ? err.message : 'unknown'}`))
      return null
    }),
  ])
  const passCounts: Record<string, number> = {}
  const passCheckedIn: Record<string, number> = {}
  const passReserved: Record<string, number> = {}
  for (const [pid, pc, pci, pr] of perPass) { passCounts[pid] = pc; passCheckedIn[pid] = pci; passReserved[pid] = pr }

  const out: CounterMismatch[] = []
  const repairs: Record<string, unknown> = {}

  if (scope.events) {
    if ((c.totalCount ?? 0) !== total) { out.push(mismatch('event', slug, 'totalCount', total, c.totalCount ?? 0, repair)); if (repair) repairs.totalCount = total }
    // Attendance is sharded: compare effective, repair via corrective delta to the recon shard.
    if (effCheckedIn !== checkedIn) { out.push(mismatch('event', slug, 'checkedInCount', checkedIn, effCheckedIn, repair)); if (repair) shardRepairs.checkedInCount = FieldValue.increment(checkedIn - effCheckedIn) }
    if ((c.revenuePaise ?? 0) !== revenuePaise) { out.push(mismatch('event', slug, 'revenuePaise', revenuePaise, c.revenuePaise ?? 0, repair)); if (repair) repairs.revenuePaise = revenuePaise }
    if ((c.pendingCount ?? 0) !== pending) { out.push(mismatch('event', slug, 'pendingCount', pending, c.pendingCount ?? 0, repair)); if (repair) repairs.pendingCount = pending }
    if ((c.cancelledCount ?? 0) !== cancelled) { out.push(mismatch('event', slug, 'cancelledCount', cancelled, c.cancelledCount ?? 0, repair)); if (repair) repairs.cancelledCount = cancelled }
    if ((c.rejectedCount ?? 0) !== rejected) { out.push(mismatch('event', slug, 'rejectedCount', rejected, c.rejectedCount ?? 0, repair)); if (repair) repairs.rejectedCount = rejected }
    // RD-B11 R1 — reserved seats, reconciled on their own (never folded into totalCount / revenue).
    if ((c.reservedCount ?? 0) !== reserved) { out.push(mismatch('event', slug, 'reservedCount', reserved, c.reservedCount ?? 0, repair)); if (repair) repairs.reservedCount = reserved }
    // Phase 9 — the team-extra people, confirmed and reserved (skipped — values kept — when they could not be recounted).
    if (extras && num(c.teamExtraCount) !== extras.teamExtraCount) { out.push(mismatch('event', slug, 'teamExtraCount', extras.teamExtraCount, num(c.teamExtraCount), repair)); if (repair) repairs.teamExtraCount = extras.teamExtraCount }
    if (extras && num(c.reservedTeamExtraCount) !== extras.reservedTeamExtraCount) { out.push(mismatch('event', slug, 'reservedTeamExtraCount', extras.reservedTeamExtraCount, num(c.reservedTeamExtraCount), repair)); if (repair) repairs.reservedTeamExtraCount = extras.reservedTeamExtraCount }
    // EA-2 S2: per-pass checked-in — repaired alongside the event stats (not gated
    // on scope.passes) so statsVersion completeness always implies it is correct.
    const storedPassCI = c.passCheckedInCounts ?? {}
    for (const pid of new Set([...Object.keys(storedPassCI), ...Object.keys(shardSums.passCheckedInCounts), ...Object.keys(passCheckedIn)])) {
      const exp = passCheckedIn[pid] ?? 0, act = effPassCI(pid)
      // RD-PAY-P0-4: nested, not dotted — the repair below is a set({merge:true}), where a
      // dotted key is a literal field name and would re-create the very corruption being
      // repaired. Merged per-key, so sibling passes are untouched.
      if (exp !== act) {
        out.push(mismatch('pass', `${slug}:${pid}`, 'checkedInCount', exp, act, repair))
        if (repair) {
          const m = (shardRepairs.passCheckedInCounts ?? {}) as Record<string, unknown>
          m[pid] = FieldValue.increment(exp - act)
          shardRepairs.passCheckedInCounts = m
        }
      }
    }
    // Stamp the stats version once the aggregates are known-good — this is what
    // flips a legacy doc to "complete" so readers trust it (forces a write even
    // when every count already matched, e.g. a free event with zero revenue).
    if (repair && (c.statsVersion ?? 0) < EVENT_STATS_VERSION) repairs.statsVersion = EVENT_STATS_VERSION
  }
  if (scope.passes) {
    const stored = c.passCounts ?? {}
    for (const pid of new Set([...Object.keys(stored), ...Object.keys(passCounts)])) {
      const exp = passCounts[pid] ?? 0, act = stored[pid] ?? 0
      // RD-PAY-P0-4: nested, not dotted — same reason as passCheckedInCounts above. This
      // is THE write that rebuilds a per-pass map lost to the dotted-key bug.
      if (exp !== act) {
        out.push(mismatch('pass', `${slug}:${pid}`, 'registrationCount', exp, act, repair))
        if (repair) {
          const m = (repairs.passCounts ?? {}) as Record<string, unknown>
          m[pid] = exp
          repairs.passCounts = m
        }
      }
    }
    // Phase 9 — per-pass team-extra people (confirmed / reserved); nested maps, merged per key.
    for (const [field, expMap] of (extras ? [['passTeamExtraCounts', extras.passTeamExtraCounts], ['reservedPassTeamExtraCounts', extras.reservedPassTeamExtraCounts]] as const : [])) {
      const storedMap = (c[field] ?? {}) as Record<string, number>
      for (const pid of new Set([...Object.keys(storedMap), ...Object.keys(expMap)])) {
        const exp = expMap[pid] ?? 0, act = num(storedMap[pid])
        if (exp !== act) {
          out.push(mismatch('pass', `${slug}:${pid}`, field, exp, act, repair))
          if (repair) {
            const m = (repairs[field] ?? {}) as Record<string, unknown>
            m[pid] = exp
            repairs[field] = m
          }
        }
      }
    }
    // RD-B11 R1 — per-pass reserved seats; nested map (merged per key) for the same reason as above.
    const storedReserved = c.reservedPassCounts ?? {}
    for (const pid of new Set([...Object.keys(storedReserved), ...Object.keys(passReserved)])) {
      const exp = passReserved[pid] ?? 0, act = storedReserved[pid] ?? 0
      if (exp !== act) {
        out.push(mismatch('pass', `${slug}:${pid}`, 'reservedCount', exp, act, repair))
        if (repair) {
          const m = (repairs.reservedPassCounts ?? {}) as Record<string, unknown>
          m[pid] = exp
          repairs.reservedPassCounts = m
        }
      }
    }
  }

  // F-06 — ONE guarded transaction for both writes (see the note above reconcileOneEvent). Attendance corrections still
  // go to the recon shard as deltas (GA-5 S3), applied only if the EFFECTIVE attendance (base + every shard, each read in
  // the transaction — a concurrent check-in writes one of them, so it conflicts) is still the snapshot's.
  const counterNeeded = repair && Object.keys(repairs).length > 0
  const shardNeeded = repair && Object.keys(shardRepairs).length > 0
  if (counterNeeded || shardNeeded) {
    const counterRef = adminDb.collection(COUNTERS).doc(slug)
    const reconRef = attendanceReconShardRef(slug)
    const shardRefs = shardNeeded
      ? [...Array.from({ length: ATTENDANCE_COUNTER_SHARDS }, (_, i) => reconRef.parent.doc(String(i))), reconRef]
      : []
    const verdict = await adminDb.runTransaction(async txn => {
      const now = await txn.get(counterRef)
      const shardSnaps = shardRefs.length ? await Promise.all(shardRefs.map(r => txn.get(r))) : []
      const nowData = now.exists ? now.data() as Record<string, unknown> : undefined
      const counterOk = counterNeeded && protectedCounterFieldsUnchanged(c as Record<string, unknown>, nowData)
      let shardOk = false
      if (shardNeeded && nowData) {
        const eff = effectiveAttendance(nowData, shardSnaps.map(s => (s.exists ? s.data() : undefined)))
        shardOk = eff.checkedIn === attendanceSnapshot.checkedIn && countMapsEqual(eff.pass, attendanceSnapshot.pass)
      }
      if (counterOk) txn.set(counterRef, { ...repairs, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      if (shardOk) txn.set(reconRef, { ...shardRepairs, updatedAt: FieldValue.serverTimestamp() }, { merge: true })
      return { counterOk, shardOk }
    })
    for (const m of out) {
      const attendance = m.field === 'checkedInCount'
      if (attendance ? (shardNeeded && !verdict.shardOk) : (counterNeeded && !verdict.counterOk)) { m.repaired = false; m.skipped = 'concurrent_change' }
    }
  }
  return out
}

async function run(scope: { events: boolean; passes: boolean }, opts?: ReconcileOptions): Promise<ReconcileResult> {
  const repair = opts?.repair ?? true
  const pageSize = opts?.limit ?? RECON_PAGE_DEFAULT
  const budgetMs = opts?.budgetMs ?? RECON_BUDGET_MS
  const start = Date.now()
  const entityType = scope.events && scope.passes ? 'event+pass' : scope.events ? 'event' : 'pass'
  const cursorKey = `recon:${entityType}`

  // Bounded, cursor-resumed page (ids only, ordered by document id) — replaces the
  // former full-collection scan so a single run can't overrun the function timeout.
  const after = await readCursor(cursorKey)
  let q = adminDb.collection(COUNTERS).orderBy(FieldPath.documentId()).limit(pageSize)
  if (after) q = q.startAfter(after)
  const counters = await q.select().get()

  const all: CounterMismatch[] = []
  const incomplete: ReconcileUnverifiable[] = []
  let scanned = 0
  let lastCompletedId: string | null = null
  let budgetHit = false
  for (const doc of counters.docs) {
    // GA-7C P1-1: stop before the function timeout and persist progress, so a heavy
    // page can never leave the cursor unadvanced (which previously re-processed the
    // same page forever and starved later events).
    if (Date.now() - start > budgetMs) { budgetHit = true; break }
    scanned++
    try { all.push(...await reconcileOneEvent(doc.id, scope, repair, incomplete)) }
    catch (err) { captureError(err, { scope: 'global_reconciliation', entityType: 'event', eventSlug: doc.id }) }
    lastCompletedId = doc.id
    // Incremental cursor persistence — even an unexpected kill still advances.
    // Gated on `repair`: see the cursor note below.
    if (repair && scanned % RECON_CURSOR_FLUSH === 0) await writeCursor(cursorKey, lastCompletedId)
  }

  // Advance the cursor:
  //  - budget hit mid-page  → resume AFTER the last completed entity next run
  //    (fall back to the existing cursor if nothing completed, never reset to start).
  //  - full page completed  → resume after its last id.
  //  - short page (end)     → clear the cursor to wrap to the start.
  //
  // ONLY WHEN REPAIRING. `repair: false` is the report-only mode, and it was not actually
  // read-only: these writes land in `reconciliationCursors` regardless of what
  // reconcileOneEvent does, so a dry-run mutated the shared paging state of the real
  // scheduled run — it could skip events past the cursor, or wrap it back to the start.
  // A report must not be able to change what the next repairing run covers.
  //
  // Trade-off, deliberate: a dry-run therefore never advances the cursor, so it always
  // inspects the page starting at the CURRENT cursor position and cannot page through a
  // collection larger than `pageSize` across successive calls. That is the correct
  // behaviour for an inspection — pass `limit` to widen the window instead.
  if (repair) {
    if (budgetHit) {
      await writeCursor(cursorKey, lastCompletedId ?? after)
    } else {
      const lastId = counters.docs.length ? counters.docs[counters.docs.length - 1].id : null
      await writeCursor(cursorKey, counters.size === pageSize ? lastId : null)
    }
  }

  return { entityType, scanned, mismatches: all, repaired: all.filter(m => m.repaired).length, ...(incomplete.length ? { unverifiable: incomplete } : {}) }
}

export const reconcileEvents          = (opts?: ReconcileOptions) => run({ events: true,  passes: false }, opts)
export const reconcilePasses          = (opts?: ReconcileOptions) => run({ events: false, passes: true  }, opts)
export const reconcileEventsAndPasses = (opts?: ReconcileOptions) => run({ events: true,  passes: true  }, opts)
