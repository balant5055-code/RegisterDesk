// lib/notifications/replay.ts
// RD-SRCH-NTF WP2 · CP1 — the notification REPLAY queue (durability core). Server-only.
//
// ═══ WHAT IT IS FOR ═══════════════════════════════════════════════════════════
// A notification write that failed even after its bounded in-line retries (lib/notifications/inbox/write.ts), or an
// admin alert whose outbox enqueue failed, is handed to this queue instead of being lost. A cron drain (wired in a
// later checkpoint) re-applies it.
//
//   notificationReplay/{id}
//     kind            'organizer_inbox' | 'admin_outbox'
//     status          'pending' | 'dead' | 'conflict'          (a successful replay DELETES the record)
//     organizerUid    workspace uid (organizer_inbox) — also the field the organizer deletion manifest deletes by
//     notificationId  the inbox item id (organizer_inbox)
//     inbox           the item's immutable content (organizer_inbox) — never re-derived
//     intendedCreatedAt  when the item should have been created (keeps its place in the feed)
//     outbox          the OutboxMessageInput (admin_outbox) — identities / statuses / amounts only (outbox content rule)
//     attempts, maxAttempts, attemptToken, lastErrorCode, nextAttemptAt, createdAt, expiresAt, reason
//
// ═══ SAFETY RULES ════════════════════════════════════════════════════════════
//   • CLAIM then APPLY, two transactions. The claim counts the attempt, rotates `attemptToken` and pushes
//     `nextAttemptAt` out by the backoff (that is the lease). The apply runs only while the record still carries THAT
//     token — a late apply from an abandoned run, after a newer claim, reads a different token and writes nothing.
//   • Every write is create-only against a target read as ABSENT in the same transaction. A target that already exists
//     is compared on its IMMUTABLE fields: equal → done; different → the record parks as 'conflict' and the existing
//     document is never touched (no overwrite, no read-state reset).
//   • ORGANIZER DELETION BARRIER: an organizer_inbox apply reads organizerDeletionJobs/orgdel_{uid} and users/{uid} in
//     the SAME transaction that would create the item. The deletion job is created before any deletion step runs and is
//     never deleted, so a replay either commits before the job exists (and the deletion walk then removes the item) or
//     sees the job and writes nothing. It never recreates a deleted workspace's notification.
//   • Expiry is enforced HERE (no Firestore TTL is relied upon): dead / conflict records are parked with
//     nextAttemptAt = expiresAt, so the drain meets them at expiry and expireReplayTxn deletes them after re-checking.
//   • A unit can be abandoned by its caller (signal.abandoned): each transaction checks it on entry and throws, which
//     also stops the SDK from re-running it after abandonment.
//   • No provider call, email or WhatsApp send ever happens here.

import { randomUUID, createHash } from 'crypto'
import { FieldValue, Timestamp, type Transaction } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { captureError } from '@/lib/monitoring/sentry'
import { ORGANIZER_DELETION_JOBS } from '@/lib/admin/organizerDeletionManifest'
import type { OutboxMessageInput } from './outbox'

export const NOTIFICATION_REPLAY = 'notificationReplay'
export const REPLAY_MAX_ATTEMPTS = 8
export const REPLAY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
/** A drain unit is only STARTED when the caller's budget still fits this much (no Firestore call is cancellable). */
export const REPLAY_UNIT_RESERVE_MS = 3_000
const BACKOFF_BASE_MS = 10 * 60_000
const BACKOFF_CAP_MS  = 6 * 60 * 60_000
const DEFER_WRITE_ATTEMPTS = 2

const col = () => adminDb.collection(NOTIFICATION_REPLAY)

/** RD-SRCH-NTF WP2 · CP5 — 'service_purchase' (id purchase_{orderId}): an order handed from reconciliation to replay.
 *  It is never deleted on success: it becomes a 'done' TOMBSTONE until 30 days after completion, so the order can
 *  never return to the cursor path while an abandoned call from either path could still commit. */
export type ReplayKind   = 'organizer_inbox' | 'admin_outbox' | 'service_purchase'
export type ReplayStatus = 'pending' | 'dead' | 'conflict' | 'done'

/** The organizer inbox item's immutable content — exactly what the replay creates (timestamps are stamped at apply). */
export interface InboxReplayPayload {
  category:       string
  type:           string
  title:          string
  body:           string
  severity:       string
  actionRequired: boolean
  link:           string | null
  eventId:        string | null
  eventName:      string | null
}

interface ReplayDoc {
  kind:               ReplayKind
  status:             ReplayStatus
  organizerUid?:      string
  notificationId?:    string
  inbox?:             InboxReplayPayload
  intendedCreatedAt?: Timestamp
  outbox?:            OutboxMessageInput
  orderId?:           string
  attempts:           number
  maxAttempts:        number
  attemptToken:       string | null
  lastErrorCode:      string | null
  nextAttemptAt:      Timestamp
  createdAt:          Timestamp
  expiresAt:          Timestamp
  reason?:            string
}

/** A caller-owned flag: set when the caller stopped waiting for the unit (it is NOT a cancellation). */
export interface UnitSignal { abandoned: boolean }
export class ReplayUnitAbandonedError extends Error {
  constructor() { super('replay unit abandoned by its caller'); this.name = 'ReplayUnitAbandonedError' }
}
const guard = (signal?: UnitSignal) => { if (signal?.abandoned) throw new ReplayUnitAbandonedError() }

// ─── Pure helpers ─────────────────────────────────────────────────────────────

const TRANSIENT_NUMERIC = new Set([4, 8, 10, 13, 14])   // DEADLINE_EXCEEDED, RESOURCE_EXHAUSTED, ABORTED, INTERNAL, UNAVAILABLE
const TRANSIENT_NAMED   = new Set(['deadline-exceeded', 'resource-exhausted', 'aborted', 'internal', 'unavailable'])

/** The gRPC / Firestore status code of an error, normalised to a short string ('6', 'unavailable', …), or 'unknown'. */
export function firestoreErrorCode(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code
  if (typeof c === 'number' || typeof c === 'string') return String(c)
  return 'unknown'
}

/** True only for the status codes a bounded retry can fix. */
export function isTransientFirestoreError(err: unknown): boolean {
  const c = (err as { code?: unknown } | null)?.code
  if (typeof c === 'number') return TRANSIENT_NUMERIC.has(c)
  if (typeof c === 'string') return TRANSIENT_NAMED.has(c)
  return false
}

/** True when a create() failed because the document already exists. */
export function isAlreadyExistsError(err: unknown): boolean {
  const c = (err as { code?: unknown } | null)?.code
  return c === 6 || c === 'already-exists' || /already exists/i.test(String((err as Error | null)?.message ?? ''))
}

/** Deterministic JSON: object keys sorted, undefined dropped — for comparing immutable content. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (v === undefined) return undefined
    if (v === null || typeof v !== 'object') return v
    if (Array.isArray(v)) return v.map(x => (x === undefined ? null : norm(x)))
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as Record<string, unknown>).sort()) {
      const x = norm((v as Record<string, unknown>)[k])
      if (x !== undefined) out[k] = x
    }
    return out
  }
  return JSON.stringify(norm(value))
}

/** The IMMUTABLE fields of an organizer inbox item (read / updatedAt / createdAt are mutable or server-stamped). */
export function inboxImmutable(d: Record<string, unknown> | null | undefined): InboxReplayPayload {
  const x = d ?? {}
  const s = (v: unknown) => (typeof v === 'string' ? v : '')
  const n = (v: unknown) => (typeof v === 'string' ? v : null)
  return {
    category: s(x.category), type: s(x.type), title: s(x.title), body: s(x.body), severity: s(x.severity),
    actionRequired: x.actionRequired === true, link: n(x.link), eventId: n(x.eventId), eventName: n(x.eventName),
  }
}

/** Backoff after the n-th attempt (n ≥ 1): 10 min · 2^(n−1), capped at 6 h. */
export function replayBackoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1), BACKOFF_CAP_MS)
}

export const inboxReplayId  = (workspaceUid: string, notificationId: string) => `inbox_${workspaceUid}_${notificationId}`
export const outboxReplayId = (outboxId: string) => `outbox_${outboxId}`

/** A short, non-reversible tag for logs / Sentry (never the uid itself next to content). */
export const uidTag = (uid: string) => createHash('sha256').update(uid).digest('hex').slice(0, 12)

// ─── Deferring (the fallback of an in-line write) ─────────────────────────────

async function createRecord(id: string, doc: Record<string, unknown>): Promise<boolean> {
  for (let i = 0; i < DEFER_WRITE_ATTEMPTS; i++) {
    try {
      await col().doc(id).create(doc)
      return true
    } catch (err) {
      if (isAlreadyExistsError(err)) return true          // already queued — the queue owns it
      if (!isTransientFirestoreError(err)) return false
    }
  }
  return false
}

function baseRecord(now: number, permanent: boolean, errorCode: string): Record<string, unknown> {
  const expiresAt = Timestamp.fromMillis(now + REPLAY_RETENTION_MS)
  return {
    status: permanent ? 'dead' : 'pending',
    attempts: 0, maxAttempts: REPLAY_MAX_ATTEMPTS, attemptToken: null, lastErrorCode: errorCode,
    // A permanent failure is parked until expiry (visible, never retried); a transient one is due now.
    nextAttemptAt: permanent ? expiresAt : Timestamp.fromMillis(now),
    createdAt: Timestamp.fromMillis(now), expiresAt,
    ...(permanent ? { reason: 'permanent_error' } : {}),
  }
}

/**
 * Hands an organizer inbox item to the replay queue. Returns true when the record exists (created now or already),
 * false when even the queue write failed. Never throws.
 */
export async function deferInboxReplay(a: {
  workspaceUid: string; notificationId: string; item: InboxReplayPayload; permanent: boolean; errorCode: string; now?: number
}): Promise<boolean> {
  try {
    const now = a.now ?? Date.now()
    const ok = await createRecord(inboxReplayId(a.workspaceUid, a.notificationId), {
      kind: 'organizer_inbox', organizerUid: a.workspaceUid, notificationId: a.notificationId,
      inbox: a.item, intendedCreatedAt: Timestamp.fromMillis(now),
      ...baseRecord(now, a.permanent, a.errorCode),
    })
    if (ok && a.permanent) {
      captureError(new Error('notification parked as dead (permanent write error)'), {
        scope: 'notifications.durability.dead', kind: 'organizer_inbox', notificationId: a.notificationId,
        workspace: uidTag(a.workspaceUid), code: a.errorCode,
      })
    }
    return ok
  } catch {
    return false
  }
}

/** Hands an admin outbox message to the replay queue (for an enqueue that failed). Never throws. */
export async function deferOutboxReplay(m: OutboxMessageInput, errorCode: string, now = Date.now()): Promise<boolean> {
  try {
    return await createRecord(outboxReplayId(m.id), { kind: 'admin_outbox', outbox: m, ...baseRecord(now, false, errorCode) })
  } catch {
    return false
  }
}

// ─── Claim / apply / expire (each one transaction) ────────────────────────────

export type ClaimOutcome =
  | { outcome: 'claimed'; token: string; kind: ReplayKind }
  | { outcome: 'missing' | 'not_pending' | 'not_due' | 'dead' }

/**
 * Counts an attempt and leases the record: attempts + 1, a NEW attemptToken, nextAttemptAt = now + backoff. At the
 * attempt limit the record is parked 'dead' (token cleared) instead. A late commit of this transaction only consumes
 * one attempt and delays the record — it can never apply anything.
 */
export async function claimReplayTxn(id: string, opts: { now?: number; signal?: UnitSignal } = {}): Promise<ClaimOutcome> {
  const now = opts.now ?? Date.now()
  const ref = col().doc(id)
  return adminDb.runTransaction(async tx => {
    guard(opts.signal)
    const s = await tx.get(ref)
    if (!s.exists) return { outcome: 'missing' as const }
    const d = s.data() as ReplayDoc
    if (d.status !== 'pending') return { outcome: 'not_pending' as const }
    if (d.nextAttemptAt.toMillis() > now) return { outcome: 'not_due' as const }
    const attempts = (d.attempts ?? 0) + 1
    if (attempts > (d.maxAttempts ?? REPLAY_MAX_ATTEMPTS)) {
      const expiresAt = Timestamp.fromMillis(now + REPLAY_RETENTION_MS)
      tx.update(ref, { status: 'dead', attemptToken: null, nextAttemptAt: expiresAt, expiresAt, reason: 'attempts_exhausted' })
      return { outcome: 'dead' as const }
    }
    const token = randomUUID()
    tx.update(ref, { attempts, attemptToken: token, nextAttemptAt: Timestamp.fromMillis(now + replayBackoffMs(attempts)) })
    return { outcome: 'claimed' as const, token, kind: d.kind }
  })
}

export type ApplyOutcome = 'applied' | 'already_present' | 'conflict' | 'organizer_deleted' | 'lost'

function parkConflict(tx: Transaction, ref: FirebaseFirestore.DocumentReference, now: number, reason: string): void {
  const expiresAt = Timestamp.fromMillis(now + REPLAY_RETENTION_MS)
  tx.update(ref, { status: 'conflict', attemptToken: null, nextAttemptAt: expiresAt, expiresAt, reason })
}

/**
 * Applies a claimed record, fenced by its attemptToken (read and checked in THIS transaction). Every target is created
 * only when read as absent here; an existing target is compared on its immutable fields and never modified.
 */
export async function applyReplayTxn(id: string, token: string, opts: { now?: number; signal?: UnitSignal } = {}): Promise<ApplyOutcome> {
  const now = opts.now ?? Date.now()
  const ref = col().doc(id)
  // Loaded before the transaction: the outbox module imports this one's neighbour (inbox/write), so it is loaded
  // lazily to keep the module graph acyclic.
  const ob = await import('./outbox')
  const { ADMIN_NOTIFICATIONS } = await import('./adminInbox')
  const pr = await import('./purchaseRecovery')
  return adminDb.runTransaction(async tx => {
    guard(opts.signal)
    const s = await tx.get(ref)
    if (!s.exists) return 'lost' as const
    const d = s.data() as ReplayDoc
    if (d.status !== 'pending' || d.attemptToken !== token) return 'lost' as const

    // RD-SRCH-NTF WP2 · CP5 — the same reads and missing-only writes as the reconciliation repair (purchaseState),
    // then the record becomes a 'done' tombstone, kept 30 days AFTER completion. Never sends.
    if (d.kind === 'service_purchase') {
      const orderId = typeof d.orderId === 'string' ? d.orderId : ''
      if (!orderId) { parkConflict(tx, ref, now, 'malformed_record'); return 'conflict' as const }
      const r = await pr.readPurchase(tx, orderId)
      const eff = pr.stagePurchaseEffects(tx, r, 'replay')
      const expiresAt = Timestamp.fromMillis(now + REPLAY_RETENTION_MS)
      tx.update(ref, {
        status: 'done', attemptToken: null, completedAt: Timestamp.fromMillis(now), expiresAt, nextAttemptAt: expiresAt,
        ...(eff.needsReview ? { needsReview: true } : {}),
      })
      return eff.wrote ? 'applied' as const : 'already_present' as const
    }

    if (d.kind === 'organizer_inbox') {
      const uid = d.organizerUid ?? '', nid = d.notificationId ?? ''
      if (!uid || !nid || !d.inbox) { parkConflict(tx, ref, now, 'malformed_record'); return 'conflict' as const }
      const jobRef   = adminDb.collection(ORGANIZER_DELETION_JOBS).doc(`orgdel_${uid}`)
      const userRef  = adminDb.doc(`users/${uid}`)
      const notifRef = adminDb.collection(`users/${uid}/notifications`).doc(nid)
      const [job, user, notif] = [await tx.get(jobRef), await tx.get(userRef), await tx.get(notifRef)]
      const deleting = job.exists && job.get('status') !== 'cancelled'
      if (deleting || !user.exists) { tx.delete(ref); return 'organizer_deleted' as const }
      if (notif.exists) {
        if (canonicalJson(inboxImmutable(notif.data())) === canonicalJson(inboxImmutable(d.inbox as unknown as Record<string, unknown>))) {
          tx.delete(ref); return 'already_present' as const
        }
        parkConflict(tx, ref, now, 'content_mismatch'); return 'conflict' as const
      }
      tx.create(notifRef, {
        ...d.inbox, read: false,
        createdAt: d.intendedCreatedAt ?? FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      })
      tx.delete(ref)
      return 'applied' as const
    }

    // admin_outbox
    const m = d.outbox
    if (!m || !m.id) { parkConflict(tx, ref, now, 'malformed_record'); return 'conflict' as const }
    const outSnap = await tx.get(ob.outboxRef(m.id))
    const mirrorSnap = m.audience.kind === 'super_admins' ? await tx.get(adminDb.collection(ADMIN_NOTIFICATIONS).doc(m.id)) : null
    if (outSnap.exists) {
      if (canonicalJson(ob.storedOutboxImmutable(outSnap.data())) === canonicalJson(ob.outboxImmutable(m))) {
        tx.delete(ref); return 'already_present' as const
      }
      parkConflict(tx, ref, now, 'content_mismatch'); return 'conflict' as const
    }
    // The outbox message is absent but its feed item exists: not something a create can repair without overwriting.
    if (mirrorSnap?.exists) { parkConflict(tx, ref, now, 'feed_item_without_message'); return 'conflict' as const }
    ob.stageOutboxMessage(tx, m)
    tx.delete(ref)
    return 'applied' as const
  })
}

/** Records the error code of a failed apply on the record — only while the record still carries this claim's token. */
async function recordReplayError(id: string, token: string, code: string): Promise<void> {
  const ref = col().doc(id)
  await adminDb.runTransaction(async tx => {
    const s = await tx.get(ref)
    if (!s.exists || (s.data() as ReplayDoc).attemptToken !== token) return
    tx.update(ref, { lastErrorCode: code })
  })
}

/**
 * Deletes a record whose retention is over — re-checked in this transaction: a parked record ('dead' / 'conflict') or
 * a pending one past its expiry, with expiresAt AND nextAttemptAt both ≤ now. Anything else is kept.
 */
export async function expireReplayTxn(id: string, opts: { now?: number; signal?: UnitSignal } = {}): Promise<'deleted' | 'kept'> {
  const now = opts.now ?? Date.now()
  const ref = col().doc(id)
  return adminDb.runTransaction(async tx => {
    guard(opts.signal)
    const s = await tx.get(ref)
    if (!s.exists) return 'kept' as const
    const d = s.data() as ReplayDoc
    const expired = d.expiresAt instanceof Timestamp && d.expiresAt.toMillis() <= now
    const due     = d.nextAttemptAt instanceof Timestamp && d.nextAttemptAt.toMillis() <= now
    // CP5 — a 'done' tombstone too, once its 30 days AFTER completion are over (nextAttemptAt = expiresAt).
    const parked  = d.status === 'dead' || d.status === 'conflict' || d.status === 'done'
    if (!expired || !due || !(parked || d.status === 'pending')) return 'kept' as const
    tx.delete(ref)
    return 'deleted' as const
  })
}

// ─── Drain ────────────────────────────────────────────────────────────────────

export interface ReplayDrainResult {
  due: number; applied: number; alreadyPresent: number; conflicts: number; organizerDeleted: number
  dead: number; expired: number; failed: number; deferred: boolean
}

/**
 * Works through due records, oldest first. `fits(reserveMs)` is the caller's time budget: no unit starts unless it
 * returns true. Never throws. (Wired into the ops-alerts cron in a later checkpoint.)
 */
export async function drainReplay(opts: { limit?: number; now?: number; fits?: (reserveMs: number) => boolean } = {}): Promise<ReplayDrainResult> {
  const now = opts.now ?? Date.now()
  const r: ReplayDrainResult = { due: 0, applied: 0, alreadyPresent: 0, conflicts: 0, organizerDeleted: 0, dead: 0, expired: 0, failed: 0, deferred: false }
  let snap: FirebaseFirestore.QuerySnapshot
  try {
    snap = await col().where('nextAttemptAt', '<=', Timestamp.fromMillis(now)).orderBy('nextAttemptAt').limit(opts.limit ?? 50).get()
  } catch (err) {
    captureError(err, { scope: 'notifications.replay.drain_query' })
    return r
  }
  r.due = snap.size
  for (const doc of snap.docs) {
    if (opts.fits && !opts.fits(REPLAY_UNIT_RESERVE_MS)) { r.deferred = true; break }
    tally(r, await processReplayRecord(doc.id, doc.data() as Record<string, unknown>, { now }))
  }
  return r
}

export type ReplayRecordOutcome =
  | 'applied' | 'already_present' | 'conflict' | 'organizer_deleted' | 'dead' | 'expired' | 'kept' | 'skipped' | 'failed' | 'abandoned'

function tally(r: ReplayDrainResult, o: ReplayRecordOutcome): void {
  if (o === 'applied') r.applied++
  else if (o === 'already_present') r.alreadyPresent++
  else if (o === 'conflict') r.conflicts++
  else if (o === 'organizer_deleted') r.organizerDeleted++
  else if (o === 'dead') r.dead++
  else if (o === 'expired') r.expired++
  else if (o === 'failed') r.failed++
}

/**
 * RD-SRCH-NTF WP2 · CP3 — ONE record, as one unit of work: expire it, or claim then apply it. The caller's signal is
 * passed to every transaction (they throw on entry once abandoned) and re-checked between claim and apply, so an
 * abandoned unit never STARTS another write. Never throws.
 */
export async function processReplayRecord(
  id: string, data: Record<string, unknown>, opts: { now?: number; signal?: UnitSignal } = {},
): Promise<ReplayRecordOutcome> {
  const now = opts.now ?? Date.now()
  const d = data as Partial<ReplayDoc>
  try {
    const expired = d.expiresAt instanceof Timestamp && d.expiresAt.toMillis() <= now
    if (d.status !== 'pending' || expired) {
      return (await expireReplayTxn(id, { now, signal: opts.signal })) === 'deleted' ? 'expired' : 'kept'
    }
    const c = await claimReplayTxn(id, { now, signal: opts.signal })
    if (c.outcome === 'dead') {
      captureError(new Error('notification replay gave up'), { scope: 'notifications.durability.dead', replayId: id, kind: d.kind })
      return 'dead'
    }
    if (c.outcome !== 'claimed') return 'skipped'
    if (opts.signal?.abandoned) return 'abandoned'          // claimed (an attempt counted) but nothing applied
    try {
      const a = await applyReplayTxn(id, c.token, { now, signal: opts.signal })
      if (a === 'conflict') {
        captureError(new Error('notification replay id conflict'), { scope: 'notifications.durability.id_conflict', replayId: id, kind: d.kind })
      }
      return a === 'lost' ? 'skipped' : a
    } catch (err) {
      if (err instanceof ReplayUnitAbandonedError) return 'abandoned'
      await recordReplayError(id, c.token, firestoreErrorCode(err)).catch(() => {})
      return 'failed'
    }
  } catch (err) {
    if (err instanceof ReplayUnitAbandonedError) return 'abandoned'
    captureError(err, { scope: 'notifications.replay.unit', replayId: id })
    return 'failed'
  }
}

// ─── Purchase state (RD-SRCH-NTF WP2 · CP4: the classifier; its writers arrive with reconciliation in CP5) ───────────

/** Pure. What an order's Super Admin purchase EMAIL needs, from its claim (Revision 13 final status table). */
export type AdminEmailState =
  | { state: 'owed' }                                     // never attempted: may be enqueued
  | { state: 'settled_outbox' }                           // the outbox owns delivery, retries and its terminal states
  | { state: 'settled_delivered' }                        // legacy: every intended admin send returned success
  | { state: 'needs_review'; reason: PurchaseReviewReason } // uncertain or unprovable: NEVER re-sent automatically

export type PurchaseReviewReason = 'no_admin_recipients' | 'legacy_failed_ambiguous' | 'legacy_sending' | 'interrupted' | 'legacy_unknown'

const LEGACY_ERROR_PREFIXES = ['admin ', 'organizer:', 'inbox:'] as const

/**
 * Pure — the admin-email part of purchaseState. `claim` is purchaseNotifications/{orderId} as read (null = absent);
 * `adminOutboxExists` is whether notificationOutbox/svc-purchase-admin_{orderId} exists.
 *
 * Legacy rules apply ONLY to claims without `schemaVersion` (written by the direct-send code). The legacy proof of
 * delivery is narrow: status 'sent' with no errors, or 'failed' whose every error is about the organizer notice or the
 * feed item, AND a numeric sent.admins ≥ 1 (sent.admins counted RESOLVED recipients; it equals the successful sends only
 * when no `admin …` error was recorded). Everything else that a legacy claim cannot prove is needs_review.
 */
export function classifyPurchaseAdminEmail(claim: Record<string, unknown> | null, adminOutboxExists: boolean): AdminEmailState {
  if (!claim) return { state: 'owed' }
  const status = claim.status
  if (claim.schemaVersion !== undefined) {
    if (claim.schemaVersion === 2 && status === 'queued_outbox') return adminOutboxExists ? { state: 'settled_outbox' } : { state: 'owed' }
    return { state: 'needs_review', reason: 'legacy_unknown' }
  }
  if (status === 'sending') return { state: 'needs_review', reason: 'legacy_sending' }
  if (status === 'interrupted') return { state: 'needs_review', reason: 'interrupted' }
  if (status !== 'sent' && status !== 'failed') return { state: 'needs_review', reason: 'legacy_unknown' }
  const errors = claim.errors === undefined ? [] : claim.errors
  if (!Array.isArray(errors) || errors.some(e => typeof e !== 'string')) return { state: 'needs_review', reason: 'legacy_unknown' }
  const admins = (claim.sent as { admins?: unknown } | undefined)?.admins
  const adminCount = typeof admins === 'number' && Number.isInteger(admins) && admins >= 0 ? admins : null
  if (status === 'sent') {
    if (errors.length > 0 || adminCount === null) return { state: 'needs_review', reason: 'legacy_unknown' }
    return adminCount >= 1 ? { state: 'settled_delivered' } : { state: 'needs_review', reason: 'no_admin_recipients' }
  }
  // status 'failed'
  if ((errors as string[]).some(e => !LEGACY_ERROR_PREFIXES.some(p => e.startsWith(p)))) return { state: 'needs_review', reason: 'legacy_unknown' }
  if ((errors as string[]).some(e => e.startsWith('admin '))) return { state: 'needs_review', reason: 'legacy_failed_ambiguous' }
  if (adminCount === null) return { state: 'needs_review', reason: 'legacy_unknown' }
  return adminCount >= 1 ? { state: 'settled_delivered' } : { state: 'needs_review', reason: 'no_admin_recipients' }
}

/** Everything purchaseState reads — in CP5 each is read inside the transaction that acts on the result. */
export interface PurchaseStateInput {
  /** servicePurchaseContext's verdict: 'ok' = paid with something to announce */
  order: 'ok' | 'not_paid' | 'skipped'
  organizerUid: string | null
  feedItemExists: boolean                       // adminNotifications/purchase-{orderId}   (S2)
  organizerNoticeExists: boolean                // notificationOutbox/svc_purchase_{orderId} (S1)
  claim: Record<string, unknown> | null         // purchaseNotifications/{orderId}
  adminOutboxExists: boolean                    // notificationOutbox/svc-purchase-admin_{orderId} (S3)
  reviewItemExists: boolean                     // adminNotifications/purchase-review-{orderId}
}

export interface PurchaseState {
  nothingOwed: boolean
  feedItem: 'present' | 'missing'
  organizerNotice: 'satisfied' | 'missing'
  adminEmail: AdminEmailState
  /** a needs_review email whose review marker (claim.review) AND review feed item both exist */
  reviewRecorded: boolean
  /** nothing owed, or every piece present / settled / recorded for review — nothing left for automation to do */
  handled: boolean
}

/** Pure — THE single definition of "this purchase's notifications are handled" (Revision 13). Never decides to re-send. */
export function purchaseState(i: PurchaseStateInput): PurchaseState {
  const adminEmail = classifyPurchaseAdminEmail(i.claim, i.adminOutboxExists)
  const legacyNoNotice = i.claim !== null && typeof i.claim.organizerNoticeId !== 'string'   // organizer emailed directly
  const organizerNotice = i.organizerNoticeExists || legacyNoNotice || !i.organizerUid ? 'satisfied' as const : 'missing' as const
  const feedItem = i.feedItemExists ? 'present' as const : 'missing' as const
  // CP5 — a review an operator already RESOLVED counts as recorded even without its feed item (never re-announced).
  const review = (i.claim?.review ?? null) as { state?: unknown } | null
  const reviewRecorded = adminEmail.state === 'needs_review' && typeof review === 'object' && review !== null
    && (i.reviewItemExists || review.state === 'resolved')
  const nothingOwed = i.order !== 'ok'
  const emailDone = adminEmail.state === 'settled_outbox' || adminEmail.state === 'settled_delivered' || reviewRecorded
  return {
    nothingOwed, feedItem, organizerNotice, adminEmail, reviewRecorded,
    handled: nothingOwed || (feedItem === 'present' && organizerNotice === 'satisfied' && emailDone),
  }
}
