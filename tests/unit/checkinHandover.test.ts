// RD-CHECKIN-AUDIT Gap B (offline handover) and Gap A (atomic complimentary record) — the pure rules and the
// source pins. The server behaviour is in tests/emulator/checkinAuditRemediation.emu.test.ts; real IndexedDB
// persistence and recovery is exercised in a real browser by scripts/qa/checkinQueueBrowser.mjs.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  isReplayable, isOwnConflict, isHandoverConflict, recoveryGroups, replayBody, runOfflineSync,
  isLegacyItem, queueItemState,
} from '@/lib/checkin/offlineSync'
import { canApproveHandover, normalizeHandoverTicket, HANDOVER_TTL_MS } from '@/lib/checkin/handoverRules'
import type { QueueItem } from '@/lib/checkin/offlineDb'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

const HO = { id: 'ho123456789', approvedBy: 'mgr', reason: 'left early', approvedAt: '2026-11-11T10:00:00Z', expiresAtMs: 9e15 }
const item = (over: Partial<QueueItem>): QueueItem => ({
  id: 1, ticketCode: 'RD-A1', registrationId: 'r1', attendeeName: 'A', eventSlug: 'ev-a', scannedAt: '2026-11-11T09:00:00.000Z',
  source: 'offline', status: 'pending', operatorUid: 'gone', operatorName: 'Ravi', ...over,
})

describe('Gap B · who may replay a queued scan', () => {
  it('the original operator — unchanged', () => {
    expect(isReplayable(item({}), 'gone')).toBe(true)
  })
  it('another operator may NOT, without a handover', () => {
    expect(isReplayable(item({}), 'mgr')).toBe(false)
  })
  it('the approver of a handover may; nobody else may use it', () => {
    expect(isReplayable(item({ handover: HO }), 'mgr')).toBe(true)
    expect(isReplayable(item({ handover: HO }), 'someone-else')).toBe(false)
    expect(isReplayable(item({ handover: HO }), null)).toBe(false)
  })
  it('a synced or conflicted item is never replayed automatically, handover or not', () => {
    expect(isReplayable(item({ handover: HO, status: 'synced' }), 'mgr')).toBe(false)
    expect(isReplayable(item({ handover: HO, status: 'conflict' }), 'mgr')).toBe(false)
  })
  it('the approver sees the conflicts of a handover they approved', () => {
    expect(isOwnConflict(item({ status: 'conflict', handover: HO }), 'mgr')).toBe(true)
    expect(isOwnConflict(item({ status: 'conflict' }), 'mgr')).toBe(false)
  })
  it('a conflict CAUSED by the handover needs a fresh approval; any other conflict does not', () => {
    expect(isHandoverConflict(item({ status: 'conflict', handover: HO, message: 'HANDOVER_EXPIRED' }))).toBe(true)
    expect(isHandoverConflict(item({ status: 'conflict', handover: HO, message: 'REGISTRATION_REFUNDED' }))).toBe(false)
  })
})

describe('Gap B · the replay body keeps the original operator and scan time', () => {
  it('a handover replay names the approval and the ORIGINAL operator; scannedAt is the device time', () => {
    const b = replayBody(item({ handover: HO }))
    expect(b).toMatchObject({
      ticketCode: 'RD-A1', eventSlug: 'ev-a', source: 'offline-sync', scannedAt: '2026-11-11T09:00:00.000Z',
      handoverId: 'ho123456789', originalOperatorUid: 'gone',
    })
  })
  it('an own replay carries no handover fields', () => {
    const b = replayBody(item({}))
    expect(b).not.toHaveProperty('handoverId')
    expect(b).not.toHaveProperty('originalOperatorUid')
  })
})

describe('Gap B · recovery groups', () => {
  const q: QueueItem[] = [
    item({ id: 1 }),
    item({ id: 2, ticketCode: 'RD-A2', scannedAt: '2026-11-11T08:00:00.000Z' }),
    item({ id: 3, eventSlug: 'ev-b', ticketCode: 'RD-B1' }),
    item({ id: 4, operatorUid: 'mgr', ticketCode: 'RD-OWN' }),             // the viewer's own
    item({ id: 5, status: 'synced', ticketCode: 'RD-DONE' }),              // already on the server
    item({ id: 6, operatorUid: undefined, operatorName: undefined, ticketCode: 'RD-LEGACY' }),   // legacy — nobody replays it
    item({ id: 7, status: 'conflict', ticketCode: 'RD-CONF' }),            // not pending
    item({ id: 8, handover: HO, ticketCode: 'RD-HANDED' }),                // already handed to the viewer
  ]
  it('one group per (original operator, event), with exactly the pending items, oldest scan first', () => {
    const g = recoveryGroups(q, 'mgr').filter(x => !x.legacy)
    expect(g).toHaveLength(2)
    const a = g.find(x => x.eventSlug === 'ev-a')!
    expect(a).toMatchObject({ operatorUid: 'gone', operatorName: 'Ravi', ids: [1, 2], ticketCodes: ['RD-A1', 'RD-A2'] })
    expect(a.oldestScanAt).toBe('2026-11-11T08:00:00.000Z')
    expect(g.find(x => x.eventSlug === 'ev-b')!.ids).toEqual([3])
  })
  it('the original operator signing back in sees no recovery — their scans are simply theirs', () => {
    const g = recoveryGroups(q, 'gone')
    expect(g.some(x => x.operatorUid === 'gone')).toBe(false)
    // …while the OTHER account's pending scan is, from their side, someone else's — and the legacy one is nobody's.
    expect(g.filter(x => !x.legacy).map(x => x.operatorUid)).toEqual(['mgr'])
  })
})

describe('Gap B · a handover sync, end to end through the replay loop', () => {
  it('stamped items replay under the approver, carry the approval, and a lost answer never double-admits', async () => {
    const store = [item({ id: 1, handover: HO }), item({ id: 2, ticketCode: 'RD-A2', handover: HO })]
    const sent: Record<string, unknown>[] = []
    const answers = [
      { status: 200, body: { success: true, alreadyCheckedIn: false } },
      { status: 200, body: { success: true, alreadyCheckedIn: true } },   // the earlier attempt had committed
    ]
    const out = await runOfflineSync({
      operatorUid: 'mgr',
      store: {
        list: async () => store.map(i => ({ ...i })),
        update: async (id, patch) => { Object.assign(store.find(i => i.id === id)!, patch) },
      },
      getToken: async () => 'tok',
      postScan: async (body) => { sent.push(body); const a = answers.shift()!; return { status: a.status, json: async () => a.body } },
      now: () => '2026-11-11T12:00:00.000Z',
    })
    expect(out).toMatchObject({ synced: 1, duplicates: 1, conflicts: 0 })
    expect(sent.every(b => b.handoverId === HO.id && b.originalOperatorUid === 'gone')).toBe(true)
    expect(store.every(i => i.status === 'synced' && i.operatorUid === 'gone')).toBe(true)   // owner never rewritten
  })
})

// ── RD-CHECKIN-RELEASE A · legacy (unattributed) queue items ─────────────────────
describe('Release A · items an older build queued without an operator', () => {
  const legacy = (over: Partial<QueueItem> = {}) => item({ operatorUid: undefined, operatorName: undefined, ...over })
  const LHO = { ...HO, id: 'hoLEGACY12345' }

  it('are recognised, and shown as "legacy recovery required" — not as ordinary pending scans', () => {
    expect(isLegacyItem(legacy())).toBe(true)
    expect(queueItemState(legacy())).toBe('legacy_recovery_required')
    expect(queueItemState(item({}))).toBe('pending')
    expect(queueItemState(legacy({ handover: LHO }))).toBe('handover_approved')
  })
  it('no signed-in operator may replay one — not the manager, not a gate operator, not a signed-out device', () => {
    for (const who of ['mgr', 'gone', 'lead', null]) expect(isReplayable(legacy(), who), String(who)).toBe(false)
  })
  it('only the approver of a legacy handover may — and the body names NO operator (none is invented)', () => {
    expect(isReplayable(legacy({ handover: LHO }), 'mgr')).toBe(true)
    expect(isReplayable(legacy({ handover: LHO }), 'lead')).toBe(false)
    const b = replayBody(legacy({ handover: LHO }))
    expect(b).toMatchObject({ handoverId: LHO.id, scannedAt: '2026-11-11T09:00:00.000Z', eventSlug: 'ev-a', ticketCode: 'RD-A1' })
    expect(b).not.toHaveProperty('originalOperatorUid')
  })
  it('form their own recovery group per event, never merged with a named operator', () => {
    const g = recoveryGroups([legacy({ id: 1 }), legacy({ id: 2, ticketCode: 'RD-A2' }), item({ id: 3, ticketCode: 'RD-N1' })], 'mgr')
    const lg = g.find(x => x.legacy)!
    expect(lg).toMatchObject({ legacy: true, operatorUid: null, operatorName: null, ids: [1, 2], eventSlug: 'ev-a' })
    expect(g.find(x => !x.legacy)!).toMatchObject({ operatorUid: 'gone', ids: [3] })
  })
  it('a running sync skips them entirely: nothing is sent, nothing changes', async () => {
    const store = [legacy({ id: 1 }), legacy({ id: 2, status: 'failed' })]
    const sent: unknown[] = []
    const out = await runOfflineSync({
      operatorUid: 'mgr',
      store: { list: async () => store.map(i => ({ ...i })), update: async () => { throw new Error('must not update') } },
      getToken: async () => 'tok',
      postScan: async (body) => { sent.push(body); return { status: 200, json: async () => ({ success: true }) } },
      now: () => '2026-11-11T12:00:00.000Z',
    })
    expect(sent).toEqual([])
    expect(out).toMatchObject({ synced: 0, conflicts: 0 })
  })
  it('server pins: a legacy approval names no operator, and the admission records the operator as UNKNOWN', () => {
    const h = src('lib/checkin/handover.ts')
    expect(h).toContain("kind = 'legacy_unattributed'")
    expect(h).toContain("if (originalOperatorUid !== null) return { ok: false, status: 400, error: 'INVALID_REQUEST' }")
    expect(h).toContain("record.originalOperatorUid === null && (args.originalOperatorUid === undefined || args.originalOperatorUid === null)")
    const scan = src('app/api/checkin/scan/route.ts')
    expect(scan).toContain('...(admittedBy ? {} : { operatorUnknown: true })')
    expect(scan).not.toMatch(/checkedInBy:\s+callerUid/)
  })
})

// ── RD-CHECKIN-RELEASE B · removed invited members ───────────────────────────────
describe('Release B · an invited member removal is provable, never guessed', () => {
  const h = src('lib/checkin/handover.ts')
  it('removals from now on log the member uid', () => {
    expect(src('lib/team/service.ts')).toContain("metadata: { email: m.email, role: m.role, ...(m.memberUid ? { memberUid: m.memberUid } : {}) },")
  })
  it('older removals need the uid\'s sign-in email to be the SAME address and VERIFIED', () => {
    expect(h).toContain("email = user.emailVerified && typeof user.email === 'string' ? user.email : null")
    expect(h).toContain("removalLog('team.removed', 'metadata.memberUid', operatorUid)")
    expect(h).toContain("removalLog('team.removed', 'metadata.email',")
  })
  it('the three removal queries each have a composite index in the deployment manifest', () => {
    const idx = JSON.parse(src('firestore.indexes.json')) as { indexes: { collectionGroup: string; queryScope: string; fields: { fieldPath: string; order: string }[] }[] }
    for (const f of ['metadata.staffId', 'metadata.memberUid', 'metadata.email']) {
      expect(idx.indexes.some(i => i.collectionGroup === 'teamAuditLogs' && i.queryScope === 'COLLECTION'
        && JSON.stringify(i.fields) === JSON.stringify([
          { fieldPath: 'organizerUid', order: 'ASCENDING' }, { fieldPath: 'action', order: 'ASCENDING' }, { fieldPath: f, order: 'ASCENDING' },
        ])), f).toBe(true)
    }
  })
})

describe('Gap B · approval rules', () => {
  it('owner, admin and manager (holders of registrations) may approve; gate roles never', () => {
    expect(canApproveHandover({ isOwner: true, permissions: [] })).toBe(true)
    expect(canApproveHandover({ isOwner: false, permissions: ['events', 'registrations', 'checkin'] })).toBe(true)
    expect(canApproveHandover({ isOwner: false, permissions: ['checkin', 'walkin'] })).toBe(false)
    expect(canApproveHandover({ isOwner: false, permissions: ['checkin'] })).toBe(false)
  })
  it('ticket codes are normalised exactly like the scan route, and junk is refused', () => {
    expect(normalizeHandoverTicket(' rd-ab12 ')).toBe('RD-AB12')
    expect(normalizeHandoverTicket('a/b')).toBeNull()
    expect(normalizeHandoverTicket(42)).toBeNull()
  })
  it('an approval is short-lived', () => {
    expect(HANDOVER_TTL_MS).toBeLessThanOrEqual(24 * 60 * 60_000)
  })
})

describe('Gap B · source pins — the server decides, the original operator is never replaced', () => {
  const scan = src('app/api/checkin/scan/route.ts')
  it('the scan route verifies the approval against the stored record before admitting', () => {
    expect(scan).toContain('verifyHandoverForScan({')
    expect(scan.indexOf('verifyHandoverForScan({')).toBeLessThan(scan.indexOf('adminDb.runTransaction<Verdict>'))
  })
  it('checkedInBy is the original operator; the syncing approver is recorded beside it', () => {
    expect(scan).toContain('...(admittedBy ? { checkedInBy: admittedBy } : { checkedInOperatorUnknown: true })')
    expect(scan).toContain('checkedInSyncedBy: callerUid, checkedInHandoverId: handover.id')
  })
  it('the approval is matched on workspace, approver, event, original operator, ticket and expiry', () => {
    const h = src('lib/checkin/handover.ts')
    for (const f of ['record.workspaceUid        !== ctx.workspaceUid', 'record.approvedBy          !== ctx.callerUid',
      'record.eventSlug           !== args.eventSlug', 'record.originalOperatorUid === args.originalOperatorUid',
      '!operatorMatches', 'record.ticketCodes.includes(args.ticketCode)', 'args.nowMs > record.expiresAtMs']) {
      expect(h, f).toContain(f)
    }
    expect(h).toContain('await ref.create(record)')
  })
  it('the device stamps an approval WITHOUT rewriting operatorUid', () => {
    const db = src('lib/checkin/offlineDb.ts')
    const fn = db.slice(db.indexOf('export async function stampHandover'), db.indexOf('/** Count of queue items'))
    expect(fn).toContain('(rec.operatorUid ?? null) !== originalOperatorUid')
    expect(fn).not.toMatch(/operatorUid:\s/)
  })
})

describe('Gap A · source pins — the complimentary record commits with the registration', () => {
  const reg = src('lib/firebase/firestore/registrations.ts')
  const fn  = reg.slice(reg.indexOf('export async function createRegistration('), reg.indexOf('// Organizer webhook'))
  it('refuses a complimentary registration without its reason / grantor / audit BEFORE the transaction', () => {
    expect(fn.indexOf('throw new ComplimentaryAuditRequiredError()')).toBeGreaterThan(0)
    expect(fn.indexOf('throw new ComplimentaryAuditRequiredError()')).toBeLessThan(fn.indexOf('adminDb.runTransaction'))
  })
  it('the audit entry and the history entry are created inside the transaction', () => {
    const txn = fn.slice(fn.indexOf('adminDb.runTransaction'))
    expect(txn).toContain('txn.create(auditRef, {')
    expect(txn).toContain("stageCheckinHistory(txn, { ...input.checkInHistoryOnCreate, registrationId, action: 'CHECK_IN' })")
    expect(txn).toContain('complimentary: {')
  })
  it('the walk-in route no longer writes its record after the commit', () => {
    const w = src('app/api/checkin/walkin/route.ts')
    expect(w).not.toContain('writeAuditEntry(')
    expect(w).not.toContain('appendCheckinHistorySafe(')
    expect(w).toContain('auditOnCreate: {')
    expect(w).toContain('idempotencyKey: `walkin_${idempotencyKey}`')
  })
})
