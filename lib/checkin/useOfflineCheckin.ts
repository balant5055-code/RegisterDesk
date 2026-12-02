'use client'

// Offline check-in orchestration hook.
//
//   online  → caller uses the live /api/checkin/scan API directly.
//   offline → caller calls scanOffline(): validate against IndexedDB, queue the
//             action, return a result the existing ResultCard can render.
//   reconnect → queued actions replay against the (idempotent) scan API through
//             lib/checkin/offlineSync — the server decides every admission.
//
// RD-CHECKIN-AUDIT H1 / H2 / M2 (2026-11-11):
//   • switching events keeps the queue (offlineDb.setCurrentEvent) — no unsynced admission is lost;
//   • a network error, 5xx or 429 leaves the item PENDING and retries with backoff; a 401 refreshes the
//     credential once and otherwise waits for the operator to sign in again; only a definite refusal is a
//     conflict, and conflicts are LISTED (attendee, event, ticket, reason) and can be retried by hand;
//   • each item remembers the operator who scanned it and is replayed under that account only;
//   • the device's scan time travels with the replay as evidence for the history record — it never decides
//     anything (checkedInAt stays the server's own time).

import { useCallback, useEffect, useRef, useState } from 'react'
import {
  setCurrentEvent, replaceAttendees, getAttendee, markLocalCheckedIn,
  countAttendees, enqueue, getQueue, updateQueueItem, isQueued, stampHandover, getDeviceId, newScanId,
  type QueueItem,
} from '@/lib/checkin/offlineDb'
import type { MemberTicketInfo } from '@/lib/checkin/memberCheckin'
import {
  runOfflineSync, isReplayable, isOwnConflict, isHandoverConflict, recoveryGroups, retryDelayMs,
  type RecoveryGroup,
} from '@/lib/checkin/offlineSync'
import { checkInBlockReason, type CheckInBlockReason } from '@/lib/registrations/checkinEligibility'
import type { CacheResponse } from '@/app/api/checkin/cache/route'
import type { CheckInResult } from '@/app/api/checkin/scan/route'

// Offline pre-check → scan error codes (the authoritative gate is /api/checkin/scan on replay).
const OFFLINE_BLOCK_ERROR: Record<CheckInBlockReason, string> = {
  CANCELLED: 'REGISTRATION_CANCELLED',
  PENDING:   'REGISTRATION_PENDING',
  REJECTED:  'REGISTRATION_REJECTED',
  REFUNDED:  'REGISTRATION_REFUNDED',
}

interface Params {
  eventSlug:   string
  /** Shown in the conflict list next to each queued scan. */
  eventName?:  string
  token:       string
  /** Fresh credential for each sync (forceRefresh after a 401). Falls back to `token` when absent. */
  getToken?:   (forceRefresh?: boolean) => Promise<string | null>
  /** The signed-in operator — queued scans are owned by, and replayed under, this account. */
  operatorUid?: string | null
  /** Gap B — stored with each queued scan so a later recovery screen can name who made it. */
  operatorName?: string | null
  onSynced?:   () => void
}

/** Gap B — the server's view of a recovery group's original operator (GET /api/checkin/offline-handover). */
export interface RecoveryStanding {
  standing:   'removed' | 'active' | 'suspended' | 'owner' | 'not_in_workspace' | 'legacy'
  name:       string | null
  canApprove: boolean
}

export interface OfflineCheckin {
  online:        boolean
  cachedCount:   number
  /** This operator's scans waiting for the server (every event on this device). */
  pendingCount:  number
  conflictCount: number
  /** Conflicts this operator can act on: attendee, event, ticket and the server's reason. */
  conflicts:     QueueItem[]
  /** Pending scans that belong to ANOTHER operator on this device — kept for their next session. */
  otherOperatorPending: number
  /** The server refused the credential even after a refresh — sign in again to finish syncing. */
  authRequired:  boolean
  /** A retryable failure stopped the last sync; an automatic retry is scheduled. */
  retryScheduled: boolean
  truncated:     boolean
  syncing:       boolean
  cacheError:    string | null
  refreshCache:  () => void
  scanOffline:   (ticketCode: string) => Promise<CheckInResult>
  syncNow:       () => void
  /** Send one conflicted scan back to the queue (the server decides again). */
  retryConflict: (id: number) => void
  /** Gap B — other operators' unsynced scans on this device, per (original operator, event). */
  recovery:      RecoveryGroup[]
  /** Gap B — where a group's original operator stands, and whether this account may approve a handover. */
  /** operatorUid null = a legacy (unattributed) group */
  checkRecovery: (eventSlug: string, operatorUid: string | null) => Promise<RecoveryStanding | null>
  /** Gap B — record an approval on the server, attach it to the group's items, and sync them. */
  approveHandover: (group: RecoveryGroup, reason: string) => Promise<{ ok: true; stamped: number } | { ok: false; error: string }>
  /** Team Registration 2.0 · Phase 6 — this operator's latest offline scans at THIS event, newest first, each with
   *  its own state (pending / synced / duplicate / conflict). */
  scans:         QueueItem[]
}

/** Phase 6 — how many of this operator's offline scans the gate lists. */
const SCAN_LIST_LIMIT = 12

export function useOfflineCheckin({ eventSlug, eventName, token, getToken, operatorUid = null, operatorName = null, onSynced }: Params): OfflineCheckin {
  const [online,         setOnline]         = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true))
  const [cachedCount,    setCachedCount]    = useState(0)
  const [pendingCount,   setPendingCount]   = useState(0)
  const [conflicts,      setConflicts]      = useState<QueueItem[]>([])
  const [otherPending,   setOtherPending]   = useState(0)
  const [recovery,       setRecovery]       = useState<RecoveryGroup[]>([])
  const [authRequired,   setAuthRequired]   = useState(false)
  const [retryScheduled, setRetryScheduled] = useState(false)
  const [truncated,      setTruncated]      = useState(false)
  const [syncing,        setSyncing]        = useState(false)
  const [cacheError,     setCacheError]     = useState<string | null>(null)
  const [scans,          setScans]          = useState<QueueItem[]>([])
  // Phase 6 — this browser's id (kept in IndexedDB across restarts) and this gate page's own session id.
  const deviceIdRef      = useRef<string | null>(null)
  const gateSessionIdRef = useRef<string>('')
  useEffect(() => {
    if (!gateSessionIdRef.current) gateSessionIdRef.current = newScanId()
    getDeviceId().then(id => { deviceIdRef.current = id }).catch(() => { /* evidence only */ })
  }, [])
  const syncingRef  = useRef(false)
  const failuresRef = useRef(0)
  const retryTimer  = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refreshCounts = useCallback(() => {
    Promise.all([countAttendees(), getQueue()])
      .then(([attendees, queue]) => {
        setCachedCount(attendees)
        setPendingCount(queue.filter(i => isReplayable(i, operatorUid)).length)
        setOtherPending(queue.filter(i => (i.status === 'pending' || i.status === 'failed') && !isReplayable(i, operatorUid)).length)
        setConflicts(queue.filter(i => isOwnConflict(i, operatorUid)))
        setRecovery(recoveryGroups(queue, operatorUid))
        // Phase 6 — the per-scan list: this operator's own scans (and handovers they approved) at this event.
        setScans(queue
          .filter(i => i.eventSlug === eventSlug && !!operatorUid
            && (i.operatorUid === operatorUid || i.handover?.approvedBy === operatorUid))
          .sort((a, b) => (b.id ?? 0) - (a.id ?? 0))
          .slice(0, SCAN_LIST_LIMIT))
      }).catch(() => { /* counts are best-effort */ })
  }, [operatorUid, eventSlug])

  const refreshCache = useCallback(() => {
    if (!token) return
    setCacheError(null)
    // setCurrentEvent wipes any other event's ATTENDEE cache before we store this one. The queue is kept.
    setCurrentEvent(eventSlug, operatorUid)
      .then(() => fetch(`/api/checkin/cache?slug=${encodeURIComponent(eventSlug)}`, {
        headers: { authorization: `Bearer ${token}` }, cache: 'no-store',
      }))
      .then(res => { if (!res.ok) throw new Error('CACHE_FETCH_FAILED'); return res.json() as Promise<CacheResponse> })
      .then(data => {
        setTruncated(data.truncated)
        return replaceAttendees(eventSlug, data.attendees)
      })
      .then(() => refreshCounts())
      .catch(() => setCacheError('Could not refresh the offline attendee list.'))
  }, [eventSlug, token, operatorUid, refreshCounts])

  const scanOffline = useCallback(async (ticketCode: string): Promise<CheckInResult> => {
    const code = ticketCode.trim().toUpperCase()
    const att  = await getAttendee(code)
    if (!att) return { success: false, error: 'TICKET_NOT_FOUND' }

    // RD-ORGANIZER-01 P0-1: same canonical eligibility rule as the online scan/bulk paths
    // (adds the previously-missing `rejected` gate). Server scan re-validates on replay.
    const blockReason = checkInBlockReason(att)
    if (blockReason) return { success: false, error: OFFLINE_BLOCK_ERROR[blockReason] }

    const attendee = { name: att.attendeeName, passName: att.passName }
    // Phase 6 — every queued scan carries its own identity (idempotency key, device, gate session).
    const scanIdentity = {
      idempotencyKey: newScanId(),
      ...(deviceIdRef.current ? { deviceId: deviceIdRef.current } : {}),
      ...(gateSessionIdRef.current ? { gateSessionId: gateSessionIdRef.current } : {}),
    }

    // ── Team Registration 2.0 · Phase 6 — a team member's OWN ticket ─────────
    // Admits THAT member only, exactly as online (Phase 5): the device records one member, nobody else's entry
    // changes, and the replay names the member so the server can confirm it is the same person. The leader's
    // booking code is member 1's entry, so it can never admit the team.
    if (att.member) {
      const m = att.member
      if (m.memberStatus !== 'active') return { success: false, error: 'MEMBER_INACTIVE' }
      const base: Omit<MemberTicketInfo, 'checkin'> = {
        memberId: m.memberId, memberIndex: m.memberIndex, teamSize: m.teamSize, teamName: m.teamName, role: m.role,
        isCaptain: false, bookingRef: m.bookingRef, registrationId: att.registrationId,
      }
      if (m.state !== 'not_checked_in' || await isQueued(code)) {
        // legacy_group stays legacy_group: a historical team admission is never re-labelled as an individual one.
        const state = m.state === 'legacy_group' ? 'legacy_group' as const : 'checked_in' as const
        return {
          success: true, alreadyCheckedIn: true, attendee, checkedInAt: att.checkedInAt ?? undefined,
          member: { ...base, checkin: { state, at: att.checkedInAt ?? null, by: null, byName: null } },
        }
      }
      const at = new Date().toISOString()
      await markLocalCheckedIn(code, at)
      await enqueue({
        ticketCode: code, registrationId: att.registrationId, attendeeName: att.attendeeName,
        eventSlug, ...(eventName ? { eventName } : {}), scannedAt: at, source: 'offline', status: 'pending',
        ...(operatorUid ? { operatorUid } : {}),
        ...(operatorUid && operatorName ? { operatorName } : {}),
        ...scanIdentity,
        memberId: m.memberId, memberIndex: m.memberIndex, teamSize: m.teamSize, teamName: m.teamName,
        bookingRef: m.bookingRef, organizerUid: m.organizerUid,
      })
      refreshCounts()
      return {
        success: true, alreadyCheckedIn: false, attendee, checkedInAt: at,
        member: { ...base, checkin: { state: 'checked_in', at, by: operatorUid, byName: operatorName } },
      }
    }

    if (att.checkedIn || await isQueued(code)) {
      return { success: true, alreadyCheckedIn: true, attendee, checkedInAt: att.checkedInAt ?? undefined }
    }

    // ── Identifiers offline (RD-CHECKIN-BIB-01 → RD-CHECKIN-ID-OPT-02) ───────
    //
    // Identifiers are OPTIONAL at check-in, so an attendee without one is admitted
    // offline WITHOUT one. A value is still never minted on the device: assigning
    // needs the engine's uniqueness transaction against `identifierLocks`, which
    // cannot run here, so two gates can never hand out the same number. The replay
    // says `skipIdentifier` for the same reason — nothing is assigned at sync.
    const at = new Date().toISOString()
    await markLocalCheckedIn(code, at)
    await enqueue({
      ticketCode: code, registrationId: att.registrationId, attendeeName: att.attendeeName,
      eventSlug, ...(eventName ? { eventName } : {}), scannedAt: at, source: 'offline', status: 'pending',
      ...(operatorUid ? { operatorUid } : {}),
      ...(operatorUid && operatorName ? { operatorName } : {}),
      ...scanIdentity,
    })
    refreshCounts()
    return { success: true, alreadyCheckedIn: false, attendee, checkedInAt: at }
  }, [eventSlug, eventName, operatorUid, operatorName, refreshCounts])

  // `syncNow` is re-entered by its own retry timer and by listeners, so they call through a ref.
  const syncRef = useRef<() => void>(() => {})

  const syncNow = useCallback(() => {
    if (syncingRef.current) return
    if (!token && !getToken) return
    if (typeof navigator !== 'undefined' && !navigator.onLine) return
    if (retryTimer.current) { clearTimeout(retryTimer.current); retryTimer.current = null }
    syncingRef.current = true
    setSyncing(true)
    setRetryScheduled(false)

    runOfflineSync({
      operatorUid,
      store:    { list: () => getQueue(), update: (id, patch) => updateQueueItem(id, patch) },
      getToken: async force => (getToken ? await getToken(force) : token) || null,
      postScan: (body, t) => fetch('/api/checkin/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
        body: JSON.stringify(body),
      }),
      now: () => new Date().toISOString(),
    })
      .then(out => {
        setAuthRequired(out.authRequired)
        if (out.retryLater) {
          failuresRef.current += 1
          setRetryScheduled(true)
          retryTimer.current = setTimeout(() => syncRef.current(), retryDelayMs(failuresRef.current))
        } else {
          failuresRef.current = 0
        }
      })
      .catch(() => { /* a storage error — nothing was removed; the next sync reads the queue again */ })
      .finally(() => {
        syncingRef.current = false
        setSyncing(false)
        refreshCounts()
        onSynced?.()
      })
  }, [token, getToken, operatorUid, refreshCounts, onSynced])

  useEffect(() => { syncRef.current = syncNow }, [syncNow])
  useEffect(() => () => { if (retryTimer.current) clearTimeout(retryTimer.current) }, [])

  const retryConflict = useCallback((id: number) => {
    getQueue()
      .then(q => {
        const item = q.find(i => i.id === id)
        // Gap B — an expired / invalid handover cannot be retried as it is: the approval is released and the
        // scan goes back to the recovery list (still owned by its original operator) for a fresh approval.
        const patch: Partial<QueueItem> = item && isHandoverConflict(item)
          ? { status: 'pending', message: undefined, handover: undefined }
          : { status: 'pending', message: undefined }
        return updateQueueItem(id, patch)
      })
      .then(() => { refreshCounts(); syncRef.current() })
      .catch(() => { /* left as a conflict — still listed */ })
  }, [refreshCounts])

  const authHeader = useCallback(async (): Promise<string | null> => {
    const t = getToken ? await getToken(false) : token
    return t || null
  }, [getToken, token])

  const checkRecovery = useCallback(async (slug: string, originalOperatorUid: string | null): Promise<RecoveryStanding | null> => {
    const t = await authHeader()
    if (!t) return null
    try {
      const res = await fetch(
        `/api/checkin/offline-handover?slug=${encodeURIComponent(slug)}&${originalOperatorUid ? `operatorUid=${encodeURIComponent(originalOperatorUid)}` : 'legacy=1'}`,
        { headers: { authorization: `Bearer ${t}` }, cache: 'no-store' },
      )
      if (!res.ok) return null
      return await res.json() as RecoveryStanding
    } catch { return null }
  }, [authHeader])

  const approveHandover = useCallback(async (group: RecoveryGroup, reason: string) => {
    const t = await authHeader()
    if (!t || !operatorUid) return { ok: false as const, error: 'SIGNED_OUT' }
    let res: Response
    try {
      res = await fetch('/api/checkin/offline-handover', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` },
        body: JSON.stringify({
          eventSlug: group.eventSlug, originalOperatorUid: group.legacy ? null : group.operatorUid,
          ...(group.legacy ? { legacy: true } : {}), reason, ticketCodes: group.ticketCodes,
        }),
      })
    } catch { return { ok: false as const, error: 'NETWORK_ERROR' } }
    const data = await res.json().catch(() => null) as { handoverId?: string; expiresAtMs?: number; error?: string } | null
    if (!res.ok || !data?.handoverId || typeof data.expiresAtMs !== 'number') {
      return { ok: false as const, error: data?.error ?? `HTTP_${res.status}` }
    }
    const stamped = await stampHandover(group.ids, group.legacy ? null : group.operatorUid, {
      id: data.handoverId, approvedBy: operatorUid, reason: reason.trim(),
      approvedAt: new Date().toISOString(), expiresAtMs: data.expiresAtMs,
    })
    refreshCounts()
    syncRef.current()
    return { ok: true as const, stamped }
  }, [authHeader, operatorUid, refreshCounts])

  // Init: select the event (wiping any OTHER event's attendee cache — never the queue), prime counts,
  // download the list if online, and replay anything this operator left queued (from this event, another
  // event, or an earlier session on this device).
  useEffect(() => {
    const t = setTimeout(() => {
      setCurrentEvent(eventSlug, operatorUid).then(() => {
        refreshCounts()
        if (typeof navigator === 'undefined' || navigator.onLine) {
          refreshCache()
          getQueue().then(q => { if (q.some(i => isReplayable(i, operatorUid))) syncRef.current() }).catch(() => {})
        }
      }).catch(() => { /* ignore */ })
    }, 0)
    return () => clearTimeout(t)
  }, [eventSlug, operatorUid, refreshCache, refreshCounts])

  // Connectivity transitions.
  useEffect(() => {
    const goOnline  = () => { setOnline(true); syncRef.current() }
    const goOffline = () => setOnline(false)
    window.addEventListener('online', goOnline)
    window.addEventListener('offline', goOffline)
    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', goOffline)
    }
  }, [])

  return {
    online, cachedCount, pendingCount, conflictCount: conflicts.length, conflicts, otherOperatorPending: otherPending,
    authRequired, retryScheduled, truncated, syncing, cacheError, refreshCache, scanOffline, syncNow, retryConflict,
    recovery, checkRecovery, approveHandover, scans,
  }
}
