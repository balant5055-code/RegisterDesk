// RD-CHECKIN-AUDIT remediation (2026-11-11) — the pure decisions behind H1, H2, M2, M3 and L4.
//
// The offline replay runs here end to end against an in-memory queue and a fake scan server that admits a
// ticket AT MOST ONCE (as the real route's transaction does), so "a retry never creates a second admission"
// is proven, not assumed. IndexedDB itself is not available under Node; what it is ALLOWED to delete is
// decided by the pure `prunableQueueIds`, and the source pins at the end hold offlineDb to calling only that.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'

// Nothing under test touches the database; history.ts / exportColumns.ts import the Admin SDK at module load.
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import {
  classifyReplay, runOfflineSync, isReplayable, replayBody, retryDelayMs, type SyncDeps,
} from '@/lib/checkin/offlineSync'
import { prunableQueueIds, type QueueItem } from '@/lib/checkin/offlineDb'
import {
  decideWalkinPayment, allowedWalkinModes, defaultWalkinMode, resolveWalkinMode,
} from '@/lib/checkin/walkinPayment'
import { normalizeDeviceScannedAt, toCheckinMethod } from '@/lib/checkin/history'
import { checkedInByLabel } from '@/lib/registrations/exportColumns'

// ─── harness ────────────────────────────────────────────────────────────────────

const item = (id: number, over: Partial<QueueItem> = {}): QueueItem => ({
  id, ticketCode: `RD-T${id}`, registrationId: `r${id}`, attendeeName: `Person ${id}`, eventSlug: 'ev-a',
  scannedAt: '2026-11-11T04:00:00.000Z', source: 'offline', status: 'pending', operatorUid: 'op-1', ...over,
})

function memoryStore(items: QueueItem[]) {
  const rows = new Map(items.map(i => [i.id!, { ...i }]))
  return {
    rows,
    store: {
      list:   async () => [...rows.values()].map(r => ({ ...r })),
      update: async (id: number, patch: Partial<QueueItem>) => { rows.set(id, { ...rows.get(id)!, ...patch }) },
    },
  }
}

type Reply = { status: number; body?: unknown } | 'network'
/**
 * A scan server: admits each ticket once (idempotent like the real transaction), unless a scripted reply
 * for that call says otherwise. `commitThenDrop` admits and THEN loses the response — the lost-ack case.
 */
function fakeServer(script: Reply[] = [], opts: { commitThenDrop?: number[] } = {}) {
  const admitted = new Set<string>()
  const calls: Array<{ body: Record<string, unknown>; token: string }> = []
  const postScan: SyncDeps['postScan'] = async (body, token) => {
    const n = calls.length
    calls.push({ body, token })
    const scripted = script[n]
    if (scripted === 'network') throw new TypeError('fetch failed')
    if (scripted) return { status: scripted.status, json: async () => scripted.body ?? {} }
    const code = String(body.ticketCode)
    const already = admitted.has(code)
    admitted.add(code)
    if (opts.commitThenDrop?.includes(n)) throw new TypeError('connection reset after commit')
    return { status: 200, json: async () => ({ success: true, alreadyCheckedIn: already }) }
  }
  return { postScan, calls, admitted }
}

function deps(store: SyncDeps['store'], server: ReturnType<typeof fakeServer>, over: Partial<SyncDeps> = {}): SyncDeps {
  let n = 0
  return {
    store, operatorUid: 'op-1', postScan: server.postScan,
    getToken: async force => (force ? `fresh-${++n}` : 'tok'),
    now: () => '2026-11-11T05:00:00.000Z',
    ...over,
  }
}

// ─── H2 · classification ────────────────────────────────────────────────────────

describe('H2 · what a replay answer means', () => {
  it.each([
    ['network error',        { networkError: true } as const,               'retry'],
    ['500',                  { status: 500, body: null },                   'retry'],
    ['503',                  { status: 503, body: null },                   'retry'],
    ['429',                  { status: 429, body: null },                   'retry'],
    ['401',                  { status: 401, body: null },                   'auth'],
    ['403 not a refusal',    { status: 403, body: { success: false, error: 'PASSWORD_CHANGE_REQUIRED' } }, 'auth'],
    ['403 EVENT_NOT_ASSIGNED', { status: 403, body: { success: false, error: 'EVENT_NOT_ASSIGNED' } }, 'conflict'],
    ['403 UNAUTHORIZED',     { status: 403, body: { success: false, error: 'UNAUTHORIZED' } },        'conflict'],
    ['404 ticket',           { status: 404, body: { success: false, error: 'TICKET_NOT_FOUND' } },     'conflict'],
    ['422 refunded',         { status: 422, body: { success: false, error: 'REGISTRATION_REFUNDED' } },'conflict'],
    ['200 admitted',         { status: 200, body: { success: true } },                                 'synced'],
    ['200 already',          { status: 200, body: { success: true, alreadyCheckedIn: true } },         'duplicate'],
    ['200 unreadable',       { status: 200, body: null },                                              'retry'],
  ])('%s → %s', (_l, input, kind) => {
    expect(classifyReplay(input as Parameters<typeof classifyReplay>[0]).kind).toBe(kind)
  })
})

// ─── H2 · the replay loop ───────────────────────────────────────────────────────

describe('H2 · retryable failures keep the admission pending and stop the run', () => {
  it.each([
    ['500',     { status: 500 }],
    ['503',     { status: 503 }],
    ['429',     { status: 429 }],
    ['network', 'network' as const],
  ])('%s → still pending, nothing after it attempted, and a later run syncs it once', async (_l, reply) => {
    const { rows, store } = memoryStore([item(1), item(2)])
    const server = fakeServer([reply as Reply])
    const first = await runOfflineSync(deps(store, server))
    expect(first.retryLater).toBe(true)
    expect(rows.get(1)!.status).toBe('pending')
    expect(rows.get(1)!.lastError).toBeTruthy()
    expect(rows.get(2)!.status).toBe('pending')
    expect(server.calls).toHaveLength(1)                  // stopped — did not burn through the queue

    const second = await runOfflineSync(deps(store, server))
    expect(second.retryLater).toBe(false)
    expect([rows.get(1)!.status, rows.get(2)!.status]).toEqual(['synced', 'synced'])
    expect(server.admitted).toEqual(new Set(['RD-T1', 'RD-T2']))
  })
})

describe('H2 · 401 — refresh once, otherwise wait for the operator to sign in again', () => {
  it('an expired token is refreshed and the same item syncs on the fresh one', async () => {
    const { rows, store } = memoryStore([item(1)])
    const server = fakeServer([{ status: 401 }])
    const out = await runOfflineSync(deps(store, server))
    expect(out.authRequired).toBe(false)
    expect(rows.get(1)!.status).toBe('synced')
    expect(server.calls.map(c => c.token)).toEqual(['tok', 'fresh-1'])
  })

  it('still 401 after the refresh → authRequired; the item stays PENDING (never failed, never dropped)', async () => {
    const { rows, store } = memoryStore([item(1), item(2)])
    const server = fakeServer([{ status: 401 }, { status: 401 }])
    const out = await runOfflineSync(deps(store, server))
    expect(out.authRequired).toBe(true)
    expect(rows.get(1)!.status).toBe('pending')
    expect(rows.get(2)!.status).toBe('pending')
    // …and after signing back in, everything syncs.
    const after = await runOfflineSync(deps(store, server))
    expect(after.authRequired).toBe(false)
    expect([rows.get(1)!.status, rows.get(2)!.status]).toEqual(['synced', 'synced'])
  })

  it('signed out (no token at all) → authRequired, nothing attempted, nothing changed', async () => {
    const { rows, store } = memoryStore([item(1)])
    const server = fakeServer()
    const out = await runOfflineSync(deps(store, server, { getToken: async () => null }))
    expect(out.authRequired).toBe(true)
    expect(server.calls).toHaveLength(0)
    expect(rows.get(1)!.status).toBe('pending')
  })
})

describe('H2 · a definite refusal is a CONFLICT — kept, with its reason — and the run continues', () => {
  it('422 → conflict with the code; the next item still syncs', async () => {
    const { rows, store } = memoryStore([item(1), item(2)])
    const server = fakeServer([{ status: 422, body: { success: false, error: 'REGISTRATION_REFUNDED' } }])
    const out = await runOfflineSync(deps(store, server))
    expect(out).toMatchObject({ conflicts: 1, synced: 1, retryLater: false })
    expect(rows.get(1)).toMatchObject({ status: 'conflict', message: 'REGISTRATION_REFUNDED' })
    expect(rows.get(2)!.status).toBe('synced')
  })

  it('a conflict is not replayed again by itself (only an explicit retry sends it back)', async () => {
    const { store } = memoryStore([item(1, { status: 'conflict', message: 'REGISTRATION_REFUNDED' })])
    const server = fakeServer()
    await runOfflineSync(deps(store, server))
    expect(server.calls).toHaveLength(0)
  })
})

describe('H2 · retries can never create a duplicate admission', () => {
  it('the server committed but the answer was lost → next run gets "already checked in" → synced, ONE admission', async () => {
    const { rows, store } = memoryStore([item(1)])
    const server = fakeServer([], { commitThenDrop: [0] })
    const first = await runOfflineSync(deps(store, server))
    expect(first.retryLater).toBe(true)
    expect(rows.get(1)!.status).toBe('pending')
    const second = await runOfflineSync(deps(store, server))
    expect(second).toMatchObject({ duplicates: 1, conflicts: 0 })
    expect(rows.get(1)).toMatchObject({ status: 'synced', message: 'Already checked in on the server' })
    expect(server.admitted.size).toBe(1)
  })

  it('an item synced once is never sent again', async () => {
    const { store } = memoryStore([item(1)])
    const server = fakeServer()
    await runOfflineSync(deps(store, server))
    await runOfflineSync(deps(store, server))
    expect(server.calls).toHaveLength(1)
  })
})

describe('H1 / L7 · ownership on a shared device, and legacy items', () => {
  it('another operator’s queued scans are kept and not replayed under this account', async () => {
    const { rows, store } = memoryStore([item(1, { operatorUid: 'op-2' }), item(2)])
    const server = fakeServer()
    await runOfflineSync(deps(store, server))
    expect(rows.get(1)!.status).toBe('pending')
    expect(rows.get(2)!.status).toBe('synced')
    expect(server.calls.map(c => c.body.ticketCode)).toEqual(['RD-T2'])
  })

  // RD-CHECKIN-RELEASE A — an older build's item names no operator. It used to be replayed by WHOEVER was signed
  // in, crediting that account with a stranger's admission; now nobody replays it without a legacy handover.
  it('items from an older build (no operator) are replayed by NOBODY; the legacy `failed` 401 state still is', () => {
    expect(isReplayable(item(1, { operatorUid: undefined }), 'op-9')).toBe(false)
    expect(isReplayable(item(1, { operatorUid: undefined }), 'op-1')).toBe(false)
    expect(isReplayable(item(1, { status: 'failed' }), 'op-1')).toBe(true)
    expect(isReplayable(item(1, { status: 'synced' }), 'op-1')).toBe(false)
    expect(isReplayable(item(1, { status: 'conflict' }), 'op-1')).toBe(false)
  })

  it('housekeeping (event switch, sign-out) may delete ONLY server-confirmed items', () => {
    const q = [
      item(1, { status: 'pending' }), item(2, { status: 'conflict' }), item(3, { status: 'failed' }),
      item(4, { status: 'synced' }), item(5, { status: 'synced', eventSlug: 'ev-b' }),
    ]
    expect(prunableQueueIds(q)).toEqual([4, 5])
  })
})

describe('M2 · the device scan time travels as evidence, and only as evidence', () => {
  it('the replay body carries scannedAt, the offline source and skipIdentifier', () => {
    expect(replayBody(item(1))).toEqual({
      ticketCode: 'RD-T1', source: 'offline-sync', eventSlug: 'ev-a', skipIdentifier: true,
      scannedAt: '2026-11-11T04:00:00.000Z',
    })
  })

  it('normalizeDeviceScannedAt keeps a plausible time and drops anything the server cannot believe', () => {
    const now = Date.parse('2026-11-11T06:00:00.000Z')
    expect(normalizeDeviceScannedAt('2026-11-11T04:00:00.000Z', now)).toBe('2026-11-11T04:00:00.000Z')
    expect(normalizeDeviceScannedAt('2026-11-11T06:03:00.000Z', now)).toBe('2026-11-11T06:03:00.000Z') // skew ok
    expect(normalizeDeviceScannedAt('2026-11-11T07:00:00.000Z', now)).toBeNull()   // the future
    expect(normalizeDeviceScannedAt('2026-09-01T00:00:00.000Z', now)).toBeNull()   // implausibly old
    expect(normalizeDeviceScannedAt('yesterday', now)).toBeNull()
    expect(normalizeDeviceScannedAt(1731300000000, now)).toBeNull()
  })

  it("the offline replay is recorded as method 'offline', not 'unknown'", () => {
    expect(toCheckinMethod('offline-sync')).toBe('offline')
    expect(toCheckinMethod('qr')).toBe('qr')
  })

  it('backoff grows and is capped', () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(retryDelayMs)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000])
  })
})

// ─── M3 · walk-in payment ───────────────────────────────────────────────────────

describe('M3 · walk-in payment is decided against the pass price and the caller', () => {
  it('a FREE pass takes Free only', () => {
    expect(decideWalkinPayment({ pricePaise: 0, mode: 'free', canComp: false })).toMatchObject({ ok: true, paymentStatus: 'not_required', amountPaise: 0 })
    for (const mode of ['cash', 'upi', 'complimentary']) {
      expect(decideWalkinPayment({ pricePaise: 0, mode, canComp: true })).toMatchObject({ ok: false, error: 'PAYMENT_MODE_NOT_ALLOWED' })
    }
  })

  it('a PAID pass: Cash / UPI record the pass price as paid; Free is refused', () => {
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'cash', canComp: false })).toMatchObject({ ok: true, paymentStatus: 'paid', amountPaise: 50_000, paymentMethod: 'cash' })
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'upi',  canComp: false })).toMatchObject({ ok: true, paymentStatus: 'paid', amountPaise: 50_000, paymentMethod: 'upi' })
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'free', canComp: true })).toMatchObject({ ok: false, status: 400, error: 'PAYMENT_MODE_NOT_ALLOWED' })
  })

  it('Complimentary on a paid pass: refused without authority, refused without a reason, recorded with both', () => {
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'complimentary', canComp: false, reason: 'VIP' }))
      .toMatchObject({ ok: false, status: 403, error: 'COMPLIMENTARY_NOT_PERMITTED' })
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'complimentary', canComp: true, reason: '  ' }))
      .toMatchObject({ ok: false, status: 400, error: 'REASON_REQUIRED' })
    expect(decideWalkinPayment({ pricePaise: 50_000, mode: 'complimentary', canComp: true, reason: ' Sponsor guest ' }))
      .toMatchObject({ ok: true, paymentStatus: 'not_required', amountPaise: 0, paymentMethod: 'complimentary', complimentary: true, reason: 'Sponsor guest' })
  })

  it('a manipulated mode is refused outright', () => {
    for (const mode of ['FREE', 'paid', '', null, 0, { mode: 'cash' }]) {
      expect(decideWalkinPayment({ pricePaise: 50_000, mode, canComp: true })).toMatchObject({ ok: false, error: 'INVALID_PAYMENT_MODE' })
    }
  })

  it('the panel offers and defaults from the same rule', () => {
    expect(allowedWalkinModes(0, true)).toEqual(['free'])
    expect(allowedWalkinModes(50_000, false)).toEqual(['cash', 'upi'])
    expect(allowedWalkinModes(50_000, true)).toEqual(['cash', 'upi', 'complimentary'])
    expect(defaultWalkinMode(50_000)).toBe('cash')
    expect(defaultWalkinMode(0)).toBe('free')
    // a stale "Free" on a paid pass resolves to Cash; a gate lead's "Complimentary" resolves to Cash
    expect(resolveWalkinMode('free', 50_000, false)).toBe('cash')
    expect(resolveWalkinMode('complimentary', 50_000, false)).toBe('cash')
    expect(resolveWalkinMode('upi', 0, true)).toBe('free')
  })
})

// ─── L4 · export names ──────────────────────────────────────────────────────────

describe('L4 · "Checked-in By" names the operator', () => {
  it('a resolved uid → the name; unresolved → "Unknown operator"; none → blank; no map → as before', () => {
    const names = { 'u-1': 'Priya (Gate 2)', 'u-2': null }
    expect(checkedInByLabel('u-1', names)).toBe('Priya (Gate 2)')
    expect(checkedInByLabel('u-2', names)).toBe('Unknown operator')
    expect(checkedInByLabel('u-3', names)).toBe('Unknown operator')
    expect(checkedInByLabel(undefined, names)).toBeNull()
    expect(checkedInByLabel('u-1', undefined)).toBe('u-1')
  })
})

// ─── source pins: what may be deleted, and where sign-out is handled ─────────────

const code = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')

describe('H1 / L7 · no path clears the sync queue wholesale', () => {
  const db = code('lib/checkin/offlineDb.ts')
  it('the QUEUE store is never cleared — it is only pruned through prunableQueueIds', () => {
    expect(db).not.toMatch(/clearStore\(db, QUEUE\)/)
    expect(db).toMatch(/const ids = prunableQueueIds\(items\)/)
  })
  it('switching events clears the attendee cache and keeps the queue', () => {
    const fn = db.slice(db.indexOf('export async function setCurrentEvent'), db.indexOf('export async function clearDeviceCacheOnSignOut'))
    expect(fn).toContain('await clearStore(db, ATTENDEES)')
    expect(fn).toContain('await pruneSyncedQueue(db)')
  })
  it('sign-out clears the attendee cache and the event marker, never a pending scan', () => {
    const fn = db.slice(db.indexOf('export async function clearDeviceCacheOnSignOut'), db.indexOf('// ─── Attendee cache'))
    expect(fn).toContain('await clearStore(db, ATTENDEES)')
    expect(fn).toContain('await clearStore(db, META)')
    expect(fn).not.toContain('QUEUE)')
  })
  // RD-CHECKIN-RELEASE C — browser QA showed a sign-out that navigates at once kills the in-page clear, so the
  // account check now also runs on every page load (reconcileDeviceAccount), which never creates the database.
  it('every sign-out passes through AuthProvider, which reconciles the device cache on load and on every change', () => {
    const p = code('components/auth/AuthProvider.tsx')
    expect(p).toMatch(/if \(first \|\| uid !== lastUid\)/)
    expect(p).toContain('m.reconcileDeviceAccount(uid)')
    const db = code('lib/checkin/offlineDb.ts')
    const fn = db.slice(db.indexOf('export async function reconcileDeviceAccount'))
    expect(fn).toContain("if (!await checkinDbExists()) return 'absent'")
    expect(fn).toContain('await pruneSyncedQueue(db)')
    expect(fn).not.toContain('clearStore(db, QUEUE)')
  })
})
