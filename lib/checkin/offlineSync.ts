// Offline check-in replay — the DECISIONS, separated from IndexedDB and React so they can be tested.
//
// RD-CHECKIN-AUDIT H2 (2026-11-11). The replay loop used to treat EVERY non-OK answer other than 429 / 401
// as a permanent conflict: a 500 or 503 from one Firestore blip turned a real admission at the gate into a
// "conflict" that was never retried — and a 401 marked the item `failed` and dropped it from the sync path.
// A person physically let in could therefore never reach the server's record.
//
// The rule now:
//   • network error, 5xx, 429           → RETRY   — the item stays pending; the loop stops and backs off
//   • 401, and a 403 that is not a refusal → AUTH  — the item stays pending until the operator signs back in
//   • a definite refusal (400 / 404 / 409 / 422, and the two 403s that name the ticket or the event)
//                                         → CONFLICT — kept, listed with its reason, and retryable by hand
//   • success                             → SYNCED; "already checked in" → also synced (DUPLICATE): the scan
//     route admits inside a transaction, so a retry can never produce a second admission — a duplicate
//     answer means the first attempt (or another device) already recorded it.
//
// Nothing here ever deletes an item, and nothing trusts the device's clock for a decision: `scannedAt` is
// sent as EVIDENCE for the history record only (see app/api/checkin/scan/route.ts).

import type { QueueItem } from '@/lib/checkin/offlineDb'
import type { CheckInResult } from '@/app/api/checkin/scan/route'

export type ReplayVerdict =
  /** `sameScan` (Phase 6): the server already holds THIS scan — a retry whose first answer was lost. */
  | { kind: 'synced'; sameScan?: boolean }
  | { kind: 'duplicate' }
  | { kind: 'retry';    reason: string }
  | { kind: 'auth';     reason: string }
  | { kind: 'conflict'; reason: string }

/** 403 codes that are a REFUSAL of this ticket at this gate — not a credential problem. */
const DEFINITIVE_403 = new Set(['UNAUTHORIZED', 'EVENT_NOT_ASSIGNED'])

/** PURE — what one replay answer means for the queued item. */
export function classifyReplay(r: { networkError: true } | { status: number; body: CheckInResult | null }): ReplayVerdict {
  if ('networkError' in r) return { kind: 'retry', reason: 'NETWORK_ERROR' }
  const { status, body } = r
  if (status >= 500 || status === 429) return { kind: 'retry', reason: `HTTP_${status}` }
  if (status === 401) return { kind: 'auth', reason: 'SESSION_EXPIRED' }
  if (status === 403) {
    const code = body?.error ?? ''
    return DEFINITIVE_403.has(code) ? { kind: 'conflict', reason: code } : { kind: 'auth', reason: code || 'FORBIDDEN' }
  }
  if (status >= 200 && status < 300) {
    // A 2xx we cannot read is not proof of anything: retry — the server is idempotent.
    if (!body) return { kind: 'retry', reason: 'UNREADABLE_RESPONSE' }
    // Phase 6 — "already checked in" is this very scan when the server says so (idempotency key), otherwise a
    // genuine duplicate: someone — another device, another operator — admitted that person first.
    if (body.success && body.alreadyCheckedIn) return body.sameScan ? { kind: 'synced', sameScan: true } : { kind: 'duplicate' }
    if (body.success) return { kind: 'synced' }
    return { kind: 'conflict', reason: body.error ?? 'REJECTED' }
  }
  return { kind: 'conflict', reason: body?.error ?? `HTTP_${status}` }
}

/**
 * Items the CURRENT operator may replay: pending (and the legacy `failed` 401 state) that are their own — or
 * that carry a handover THEY approved (the server re-checks that approval on every replay).
 *
 * RD-CHECKIN-RELEASE A — an item from an older build with NO `operatorUid` used to be replayed by whoever was
 * signed in, which credited a stranger's admission to that account. It is now replayed by NOBODY until an
 * owner / manager approves a legacy handover, under which the server records the operator as UNKNOWN.
 */
export function isReplayable(item: QueueItem, operatorUid: string | null): boolean {
  if (item.status !== 'pending' && item.status !== 'failed') return false
  if (!operatorUid) return false
  if (item.operatorUid && item.operatorUid === operatorUid) return true
  return item.handover?.approvedBy === operatorUid
}

/** RD-CHECKIN-RELEASE A — queued by an older build that never recorded who scanned it. */
export function isLegacyItem(item: QueueItem): boolean {
  return !item.operatorUid
}

/**
 * RD-CHECKIN-RELEASE A — the state a queued scan is in, as the gate presents it. Derived, not stored: a legacy
 * item keeps status 'pending' so the device still treats that attendee as admitted (isQueued) and never lets
 * the same ticket be scanned in twice; what changes is that nobody may replay it without an approval.
 */
export type QueueItemState = 'synced' | 'conflict' | 'pending' | 'legacy_recovery_required' | 'handover_approved'
export function queueItemState(item: QueueItem): QueueItemState {
  if (item.status === 'synced') return 'synced'
  if (item.status === 'conflict') return 'conflict'
  if (item.handover) return 'handover_approved'
  if (isLegacyItem(item)) return 'legacy_recovery_required'
  return 'pending'
}

/**
 * Conflicts the current operator can see and act on: their own and handovers they approved. An unowned (legacy)
 * conflict is listed too — read-only information about a refusal; retrying it only returns it to the legacy
 * recovery list, never to anyone's replay.
 */
export function isOwnConflict(item: QueueItem, operatorUid: string | null): boolean {
  if (item.status !== 'conflict') return false
  return !item.operatorUid || item.operatorUid === operatorUid
    || (!!operatorUid && item.handover?.approvedBy === operatorUid)
}

/** Gap B — a conflict caused by the handover itself (expired / no longer valid): retrying needs a NEW approval. */
export function isHandoverConflict(item: QueueItem): boolean {
  return item.status === 'conflict' && !!item.handover && (item.message ?? '').startsWith('HANDOVER_')
}

/**
 * Gap B — another operator's unsynced scans on this device, for ONE (original operator, event).
 * RD-CHECKIN-RELEASE A — or an older build's UNATTRIBUTED scans for one event: `legacy` true, operatorUid null.
 */
export interface RecoveryGroup {
  legacy:       boolean
  operatorUid:  string | null
  operatorName: string | null
  eventSlug:    string
  eventName:    string | null
  ids:          number[]
  ticketCodes:  string[]
  oldestScanAt: string
}

/**
 * Gap B — PURE. Other operators' unsynced scans on this device, grouped per (original operator, event): what
 * the recovery screen lists and what one handover approval covers. Never this operator's own items, never a
 * synced item, never an item this operator may already replay (including under a handover they approved).
 */
export function recoveryGroups(items: QueueItem[], operatorUid: string | null): RecoveryGroup[] {
  const groups = new Map<string, RecoveryGroup>()
  for (const i of items) {
    if (i.id == null) continue
    if (i.status !== 'pending' && i.status !== 'failed') continue
    if (isReplayable(i, operatorUid)) continue
    const legacy = isLegacyItem(i)
    const key = JSON.stringify([legacy ? null : i.operatorUid, i.eventSlug])
    let g = groups.get(key)
    if (!g) {
      g = {
        legacy, operatorUid: legacy ? null : i.operatorUid!, operatorName: legacy ? null : i.operatorName ?? null,
        eventSlug: i.eventSlug,
        eventName: i.eventName ?? null, ids: [], ticketCodes: [], oldestScanAt: i.scannedAt,
      }
      groups.set(key, g)
    }
    g.ids.push(i.id)
    if (!g.ticketCodes.includes(i.ticketCode)) g.ticketCodes.push(i.ticketCode)
    if (i.scannedAt < g.oldestScanAt) g.oldestScanAt = i.scannedAt
  }
  return [...groups.values()]
}

export interface SyncStore {
  list(): Promise<QueueItem[]>
  update(id: number, patch: Partial<QueueItem>): Promise<void>
}

export interface SyncDeps {
  store:       SyncStore
  operatorUid: string | null
  /** Fresh credential per attempt; `forceRefresh` after a 401. null = signed out. */
  getToken:    (forceRefresh: boolean) => Promise<string | null>
  /** One POST /api/checkin/scan. Throws on a network failure. */
  postScan:    (body: Record<string, unknown>, token: string) => Promise<{ status: number; json(): Promise<unknown> }>
  now:         () => string
}

export interface SyncOutcome {
  synced:       number
  duplicates:   number
  conflicts:    number
  /** a retryable failure stopped the run — call again later (backoff) */
  retryLater:   boolean
  /** the server refused the credential even after a refresh — the operator must sign in again */
  authRequired: boolean
}

/** The replay body: what was scanned, where, and when the DEVICE says it happened (evidence only). */
export function replayBody(item: QueueItem): Record<string, unknown> {
  return {
    ticketCode: item.ticketCode, source: 'offline-sync', eventSlug: item.eventSlug, skipIdentifier: true,
    ...(item.scannedAt ? { scannedAt: item.scannedAt } : {}),
    // Gap B — the approval and the ORIGINAL operator it covers. The server verifies both against its record.
    // A legacy item names no operator — the approval itself says "unknown".
    ...(item.handover ? { handoverId: item.handover.id, ...(item.operatorUid ? { originalOperatorUid: item.operatorUid } : {}) } : {}),
    // Team Registration 2.0 · Phase 6 — which scan this is, from which device and gate session; and, for a team
    // member's ticket, which member the device believed it admitted (a consistency check on the server).
    ...(item.idempotencyKey ? { idempotencyKey: item.idempotencyKey } : {}),
    ...(item.deviceId ? { deviceId: item.deviceId } : {}),
    ...(item.gateSessionId ? { gateSessionId: item.gateSessionId } : {}),
    ...(item.memberId ? { memberId: item.memberId } : {}),
  }
}

/**
 * Team Registration 2.0 · Phase 6 — PURE. One queued scan's state as the gate shows it in the per-scan list:
 * waiting for the server, admitted by this replay, already admitted by someone else, or refused (conflict).
 */
export type ScanSyncState = 'pending' | 'synced' | 'duplicate' | 'conflict'
export function scanSyncState(item: QueueItem): ScanSyncState {
  if (item.status === 'conflict') return 'conflict'
  if (item.status === 'synced') {
    if (item.syncResult === 'duplicate') return 'duplicate'
    // An item synced by an older build recorded the duplicate only in its message.
    if (!item.syncResult && item.message === 'Already checked in on the server') return 'duplicate'
    return 'synced'
  }
  return 'pending'
}

/**
 * Replays this operator's queued admissions, oldest first, one at a time. Stops at the first retryable or
 * credential failure so a dead network or an expired session does not burn through the queue; every item
 * it does not finish stays exactly as it was.
 */
export async function runOfflineSync(deps: SyncDeps): Promise<SyncOutcome> {
  const out: SyncOutcome = { synced: 0, duplicates: 0, conflicts: 0, retryLater: false, authRequired: false }
  const items = (await deps.store.list())
    .filter(i => i.id != null && isReplayable(i, deps.operatorUid))
    .sort((a, b) => (a.id ?? 0) - (b.id ?? 0))
  if (items.length === 0) return out

  let token = await deps.getToken(false)
  if (!token) { out.authRequired = true; return out }

  for (const item of items) {
    const attempt = async (t: string): Promise<ReplayVerdict> => {
      let res: { status: number; json(): Promise<unknown> }
      try { res = await deps.postScan(replayBody(item), t) }
      catch { return classifyReplay({ networkError: true }) }
      const body = await res.json().catch(() => null) as CheckInResult | null
      return classifyReplay({ status: res.status, body })
    }

    let verdict = await attempt(token)
    if (verdict.kind === 'auth' && verdict.reason === 'SESSION_EXPIRED') {
      // An ID token lives an hour; an offline shift is longer. Refresh ONCE, then believe the server.
      const fresh = await deps.getToken(true)
      if (fresh) { token = fresh; verdict = await attempt(token) }
    }

    const stamp = { attempts: (item.attempts ?? 0) + 1, lastAttemptAt: deps.now() }
    switch (verdict.kind) {
      case 'synced':
        await deps.store.update(item.id!, {
          ...stamp, status: 'synced', message: undefined, resolvedAt: deps.now(),
          syncResult: verdict.sameScan ? 'same_scan' : 'admitted',
        })
        out.synced++
        break
      case 'duplicate':
        await deps.store.update(item.id!, { ...stamp, status: 'synced', message: 'Already checked in on the server', resolvedAt: deps.now(), syncResult: 'duplicate' })
        out.duplicates++
        break
      case 'conflict':
        await deps.store.update(item.id!, { ...stamp, status: 'conflict', message: verdict.reason })
        out.conflicts++
        break
      case 'retry':
        await deps.store.update(item.id!, { ...stamp, status: 'pending', lastError: verdict.reason })
        out.retryLater = true
        return out
      case 'auth':
        await deps.store.update(item.id!, { ...stamp, status: 'pending', lastError: verdict.reason })
        out.authRequired = true
        return out
    }
  }
  return out
}

/** Backoff for the automatic retry after a retryable failure: 5s, 10s, 20s, 40s, 80s, then every 2 minutes. */
export function retryDelayMs(consecutiveFailures: number): number {
  return Math.min(5_000 * 2 ** Math.max(0, consecutiveFailures - 1), 120_000)
}
