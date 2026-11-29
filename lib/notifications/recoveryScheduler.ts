// lib/notifications/recoveryScheduler.ts
// RD-SRCH-NTF WP2 · CP3 — the bounded execution layer of the ops-alerts cron. Server-only.
//
// ═══ ONE RUN, 55 s OF WORK, 60 s PLATFORM LIMIT ═══════════════════════════════
//   t0 ──► P1 recovery (always first, window 12 s) ──► P2 critical alerts ◄─► P3 outbox drain ──► 55 s ──► flush ──► 60 s
//   • The order of P2 and P3 ALTERNATES every acquired run (nextOrder flips atomically when the run lease is taken), so
//     neither can starve the other: each runs first at least every other tick.
//   • P1 gives every recovery operation its own quota (4 s) in a rotating order, then spare time in the same order.
//     P1 holds three operations (CP5): the stale-claim sweep, the replay drain and purchase reconciliation
//     (lib/notifications/purchaseRecovery.ts), rotated so a different one leads each run.
//
// ═══ RUN LEASE (notificationReplay/_state_cron) ═══════════════════════════════
//   One transaction takes the lease (leaseUntil = now + 75 s > maxDuration), increments `fence`, reads this run's order
//   and P1 rotation and WRITES the next ones in the same commit — a run that crashes later has still advanced them. A
//   live lease means another invocation (e.g. the cron's curl retry) owns this tick: the caller answers 'overlap'.
//   The release is fenced (fence AND leaseId must still match), so a stale run can never clear a newer lease.
//   The state document has no `nextAttemptAt` and no `organizerUid`, so the replay drain and the organizer deletion
//   manifest never select it.
//
// ═══ UNITS ARE ABANDONED, NEVER CANCELLED ═════════════════════════════════════
//   No Firestore call can be cancelled (SDK timeouts are 60–300 s). withUnitTimeout stops WAITING after 3 s and sets
//   the unit's signal; the unit's transactions throw on entry once it is set, so the abandoned unit starts nothing new,
//   and any write already in flight is fenced in its own transaction (lib/notifications/replay.ts). An operation whose
//   unit was abandoned is TAINTED for the rest of the run: none of its units start again until the next run.

import { randomUUID } from 'crypto'
import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureError } from '@/lib/monitoring/sentry'
import { NOTIFICATION_REPLAY, processReplayRecord, firestoreErrorCode, type UnitSignal, type ReplayRecordOutcome } from './replay'

export const RUN_STATE_DOC_ID     = '_state_cron'
export const RUN_LEASE_MS         = 75_000
export const WORK_DEADLINE_MS     = 55_000
export const P1_WINDOW_MS         = 12_000
export const P1_OP_QUOTA_MS       = 4_000
export const UNIT_TIMEOUT_MS      = 3_000
/**
 * Owner decision 2026-11-29 — acquiring the RUN lease gets 10 s, not the 3 s unit limit. On a cold instance the first
 * Firestore transaction can exceed 3 s; the run then gave up (500) while the abandoned transaction still committed the
 * lease, so the cron's curl retry 5 s later saw 'overlap' and the whole 10-minute tick did nothing. Every other unit
 * keeps UNIT_TIMEOUT_MS; all deadlines are still measured from the run's start, so the 60 s route limit is unchanged.
 */
export const RUN_LEASE_ACQUIRE_TIMEOUT_MS = 10_000
/** When P3 runs first it stops starting work here, so P2's health check and webhook (≤ 10 s) still fit. */
export const P3_FIRST_DEADLINE_MS = 43_000

export type RunOrder = 'P2_FIRST' | 'P3_FIRST'
const flip = (o: RunOrder): RunOrder => (o === 'P2_FIRST' ? 'P3_FIRST' : 'P2_FIRST')
const stateRef = () => adminDb.collection(NOTIFICATION_REPLAY).doc(RUN_STATE_DOC_ID)

// ─── Run lease ────────────────────────────────────────────────────────────────

export type RunLease =
  | { acquired: true; leaseId: string; fence: number; order: RunOrder; rotation: number }
  | { acquired: false }

/** Takes the run lease and, in the SAME commit, advances the order and the P1 rotation for the next run. */
export async function acquireRunLease(now = Date.now(), signal?: UnitSignal): Promise<RunLease> {
  const ref = stateRef()
  return adminDb.runTransaction(async tx => {
    if (signal?.abandoned) throw new Error('run lease acquisition abandoned')
    const s = await tx.get(ref)
    const d = (s.exists ? s.data() : {}) as { leaseUntil?: Timestamp; fence?: number; nextOrder?: RunOrder; p1Rotation?: number }
    if (d.leaseUntil instanceof Timestamp && d.leaseUntil.toMillis() > now) return { acquired: false as const }
    const order: RunOrder = d.nextOrder === 'P3_FIRST' ? 'P3_FIRST' : 'P2_FIRST'
    const rotation = Number.isInteger(d.p1Rotation) ? (d.p1Rotation as number) : 0
    const fence = (Number.isInteger(d.fence) ? (d.fence as number) : 0) + 1
    const leaseId = randomUUID()
    tx.set(ref, {
      leaseId, leaseUntil: Timestamp.fromMillis(now + RUN_LEASE_MS), fence,
      nextOrder: flip(order), p1Rotation: (rotation + 1) % 3, updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true })
    return { acquired: true as const, leaseId, fence, order, rotation }
  })
}

/** Releases the lease only while BOTH the fence and the leaseId are still this run's. Never throws. */
export async function releaseRunLease(leaseId: string, fence: number): Promise<'released' | 'not_ours'> {
  try {
    const ref = stateRef()
    return await adminDb.runTransaction(async tx => {
      const s = await tx.get(ref)
      const d = (s.exists ? s.data() : {}) as { leaseId?: string; fence?: number }
      if (d.leaseId !== leaseId || d.fence !== fence) return 'not_ours' as const
      tx.update(ref, { leaseId: FieldValue.delete(), leaseUntil: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })
      return 'released' as const
    })
  } catch {
    return 'not_ours'
  }
}

// ─── Units ────────────────────────────────────────────────────────────────────

export type UnitResult<T> = { ok: true; value: T } | { ok: false; reason: 'timeout' | 'error'; error?: unknown }

/**
 * Runs one unit, waiting at most `ms`. On timeout the unit's signal is set (it starts nothing new) and the caller
 * moves on — the unit itself is NOT cancelled. Its promise always gets a rejection handler. Never throws.
 */
export async function withUnitTimeout<T>(run: (signal: UnitSignal) => Promise<T>, ms = UNIT_TIMEOUT_MS): Promise<UnitResult<T>> {
  const signal: UnitSignal = { abandoned: false }
  let timer: ReturnType<typeof setTimeout> | undefined
  let p: Promise<T>
  try { p = run(signal) } catch (error) { return { ok: false, reason: 'error', error } }
  p.catch(() => { /* an abandoned unit may still reject later — never unhandled */ })
  const timeout = new Promise<'__timeout__'>(resolve => { timer = setTimeout(() => resolve('__timeout__'), ms) })
  try {
    const v = await Promise.race([p, timeout])
    if (v === '__timeout__') { signal.abandoned = true; return { ok: false, reason: 'timeout' } }
    return { ok: true, value: v as T }
  } catch (error) {
    return { ok: false, reason: 'error', error }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ─── P1 ───────────────────────────────────────────────────────────────────────

/** A recovery operation: `step` does ONE unit and says whether more work remains. */
export interface P1Op {
  name: string
  step: (signal: UnitSignal) => Promise<'more' | 'done'>
  /**
   * RD-SRCH-NTF WP2 · CP5 — after a unit was abandoned or failed (the op is tainted): ONE fenced bookkeeping
   * transaction (the stuck counter / quarantine), under its own unit timeout. Never another effect.
   */
  onAbandon?: (reason: 'timeout' | 'error', signal: UnitSignal) => Promise<void>
  /** CP5 — once the window is over and the op is NOT tainted: its final fenced cursor write and lease release. */
  finish?: (signal: UnitSignal) => Promise<void>
}
export interface P1OpReport { units: number; usedMs: number; done: boolean; tainted: boolean; errors: number }

/**
 * RD-SRCH-NTF WP2 · CP5 — a recovery unit that FAILED (threw, or its bookkeeping unit failed / timed out) is reported to
 * Sentry, so a broken operation (e.g. a query the database refuses) never fails silently run after run. SANITISED: the
 * op, the phase, a short status code and the error's class name only — never the message (it can carry document
 * paths, ids or provider text) and never the error object.
 */
export function unitFailureContext(op: string, phase: 'step' | 'on_abandon' | 'finish', err: unknown): Record<string, string> {
  const raw = err === 'timeout' ? 'timeout' : firestoreErrorCode(err)
  const code = /^[A-Za-z0-9_-]{1,40}$/.test(raw) ? raw : 'unknown'
  const n = err instanceof Error ? err.name : typeof err
  const errorName = /^[A-Za-z]{1,40}$/.test(n) ? n : 'Error'
  return { scope: 'notifications.p1_unit_failed', op, phase, code, errorName }
}
function reportUnitFailure(op: string, phase: 'step' | 'on_abandon' | 'finish', err: unknown): void {
  try { captureError(new Error('recovery unit failed'), unitFailureContext(op, phase, err)) } catch { /* never fails the run */ }
}

/**
 * Pass 1: each op in the rotated order gets its quota (a unit starts only if quota AND window still fit a whole unit).
 * Pass 2: spare window time, same order. An op stops for this run when it is done or tainted. Never throws.
 */
export async function runP1(ops: P1Op[], rotation: number, windowEnd: number, clock: () => number = Date.now): Promise<Record<string, P1OpReport>> {
  const n = ops.length
  const ordered = n ? [...ops.slice(rotation % n), ...ops.slice(0, rotation % n)] : []
  const report: Record<string, P1OpReport> = Object.fromEntries(ops.map(o => [o.name, { units: 0, usedMs: 0, done: false, tainted: false, errors: 0 }]))
  const runUnit = async (op: P1Op) => {
    const r = report[op.name]
    const t = clock()
    const res = await withUnitTimeout(signal => op.step(signal))
    r.usedMs += clock() - t
    r.units++
    if (res.ok) { if (res.value === 'done') r.done = true; return }
    if (res.reason === 'timeout') {
      r.tainted = true
      captureError(new Error('recovery unit abandoned'), { scope: 'notifications.p1_unit_abandoned', op: op.name })
    } else { r.errors++; r.tainted = true; reportUnitFailure(op.name, 'step', res.error) }
    // CP5 — the op records what happened at that position (fenced), then starts nothing else this run.
    if (op.onAbandon) {
      const reason = res.reason
      const t2 = clock()
      const b = await withUnitTimeout(signal => op.onAbandon!(reason, signal))
      r.usedMs += clock() - t2
      if (!b.ok) reportUnitFailure(op.name, 'on_abandon', b.reason === 'timeout' ? 'timeout' : b.error)
    }
  }
  for (const op of ordered) {                                     // pass 1 — guaranteed quota
    const r = report[op.name]
    while (!r.done && !r.tainted && r.usedMs + UNIT_TIMEOUT_MS <= P1_OP_QUOTA_MS && windowEnd - clock() >= UNIT_TIMEOUT_MS) await runUnit(op)
  }
  for (const op of ordered) {                                     // pass 2 — spare time
    const r = report[op.name]
    while (!r.done && !r.tainted && windowEnd - clock() >= UNIT_TIMEOUT_MS) await runUnit(op)
  }
  for (const op of ordered) {                                     // CP5 — final fenced cursor write + lease release
    const r = report[op.name]
    if (r.tainted || !op.finish) continue                         // a tainted op writes nothing more: its lease expires
    const res = await withUnitTimeout(signal => op.finish!(signal))
    if (!res.ok) { r.errors++; reportUnitFailure(op.name, 'finish', res.reason === 'timeout' ? 'timeout' : res.error) }
  }
  return report
}

/** The replay drain as a P1 operation: the first unit reads the due records, each later unit handles ONE record. */
export function replayOp(now = Date.now(), limit = 50): P1Op & { outcomes: Record<string, number> } {
  let queue: Array<{ id: string; data: Record<string, unknown> }> | null = null
  let i = 0
  const outcomes: Record<string, number> = {}
  return {
    name: 'replay',
    outcomes,
    async step(signal) {
      if (queue === null) {
        const snap = await adminDb.collection(NOTIFICATION_REPLAY)
          .where('nextAttemptAt', '<=', Timestamp.fromMillis(now)).orderBy('nextAttemptAt').limit(limit).get()
        queue = snap.docs.map(d => ({ id: d.id, data: d.data() as Record<string, unknown> }))
        return queue.length ? 'more' : 'done'
      }
      if (i >= queue.length) return 'done'
      const rec = queue[i++]                                      // advanced FIRST: an abandoned record is not retried this run
      const o: ReplayRecordOutcome = await processReplayRecord(rec.id, rec.data, { now, signal })
      outcomes[o] = (outcomes[o] ?? 0) + 1
      return i < queue.length ? 'more' : 'done'
    },
  }
}
