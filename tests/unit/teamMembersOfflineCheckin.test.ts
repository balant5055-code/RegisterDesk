// Team Registration 2.0 · Phase 6 — the PURE decisions of offline member check-in: what a replay sends, how its
// answer is classified, and the per-scan state the gate shows. Server behaviour:
// tests/emulator/teamMembersOfflineCheckin.emu.test.ts. Real Chromium + IndexedDB: scripts/qa/teamMembersOfflineBrowserQa.ts.

import { describe, it, expect } from 'vitest'
import { classifyReplay, replayBody, scanSyncState, runOfflineSync, isReplayable } from '@/lib/checkin/offlineSync'
import type { QueueItem } from '@/lib/checkin/offlineDb'

const item = (o: Partial<QueueItem> = {}): QueueItem => ({
  id: 1, ticketCode: 'RD-M3', registrationId: 'r1', attendeeName: 'Bala', eventSlug: 'ev', scannedAt: '2026-11-12T04:00:00.000Z',
  source: 'offline', status: 'pending', operatorUid: 'op-1', idempotencyKey: 'k-0000-0001', deviceId: 'dev-00000001', gateSessionId: 'gate-0000001',
  memberId: 'r1_m3', memberIndex: 3, teamSize: 5, teamName: 'Rockets', bookingRef: 'RD-LEAD', organizerUid: 'org', ...o,
})

describe('replay body — what the device sends for a team member', () => {
  it('names the member (a consistency check), the scan key, the device and the gate session; keeps the device time', () => {
    expect(replayBody(item())).toEqual({
      ticketCode: 'RD-M3', source: 'offline-sync', eventSlug: 'ev', skipIdentifier: true, scannedAt: '2026-11-12T04:00:00.000Z',
      idempotencyKey: 'k-0000-0001', deviceId: 'dev-00000001', gateSessionId: 'gate-0000001', memberId: 'r1_m3',
    })
  })
  it('never sends an operator uid of its own: the server takes the caller (or a verified handover)', () => {
    expect(replayBody(item())).not.toHaveProperty('operatorUid')
    expect(replayBody(item({ handover: { id: 'h1', approvedBy: 'mgr', reason: 'r', approvedAt: '', expiresAtMs: 1 } })))
      .toMatchObject({ handoverId: 'h1', originalOperatorUid: 'op-1' })
  })
  it('an individual ticket and an older build’s item carry no member fields', () => {
    const b = replayBody(item({ memberId: undefined, idempotencyKey: undefined, deviceId: undefined, gateSessionId: undefined }))
    expect(b).not.toHaveProperty('memberId')
    expect(b).not.toHaveProperty('idempotencyKey')
  })
})

describe('classifying the answer', () => {
  it('"already checked in" for THIS scan (lost answer) is synced; for someone else’s scan it is a duplicate', () => {
    expect(classifyReplay({ status: 200, body: { success: true, alreadyCheckedIn: true, sameScan: true } })).toEqual({ kind: 'synced', sameScan: true })
    expect(classifyReplay({ status: 200, body: { success: true, alreadyCheckedIn: true } })).toEqual({ kind: 'duplicate' })
  })
  it('member refusals are conflicts (kept, listed), never dropped', () => {
    for (const error of ['MEMBER_MISMATCH', 'MEMBER_CHECKIN_UNAVAILABLE']) {
      expect(classifyReplay({ status: 409, body: { success: false, error } })).toEqual({ kind: 'conflict', reason: error })
    }
    expect(classifyReplay({ status: 422, body: { success: false, error: 'REGISTRATION_REFUNDED' } })).toEqual({ kind: 'conflict', reason: 'REGISTRATION_REFUNDED' })
  })
  it('a network failure mid-sync is a retry: the item stays pending', () => {
    expect(classifyReplay({ networkError: true })).toEqual({ kind: 'retry', reason: 'NETWORK_ERROR' })
  })
})

describe('per-scan state on the gate', () => {
  it.each([
    [{ status: 'pending' as const }, 'pending'],
    [{ status: 'failed' as const }, 'pending'],
    [{ status: 'synced' as const, syncResult: 'admitted' as const }, 'synced'],
    [{ status: 'synced' as const, syncResult: 'same_scan' as const }, 'synced'],
    [{ status: 'synced' as const, syncResult: 'duplicate' as const }, 'duplicate'],
    [{ status: 'synced' as const, message: 'Already checked in on the server' }, 'duplicate'],   // older build
    [{ status: 'conflict' as const, message: 'REGISTRATION_CANCELLED' }, 'conflict'],
  ])('%j → %s', (o, want) => expect(scanSyncState(item(o))).toBe(want))
})

describe('runOfflineSync records each scan’s own result', () => {
  it('admitted / same-scan / duplicate / conflict, one item each; nothing deleted, nobody else’s items replayed', async () => {
    const q: QueueItem[] = [
      item({ id: 1, ticketCode: 'A' }), item({ id: 2, ticketCode: 'B' }), item({ id: 3, ticketCode: 'C' }), item({ id: 4, ticketCode: 'D' }),
      item({ id: 5, ticketCode: 'E', operatorUid: 'someone-else' }),
    ]
    const answers: Record<string, { status: number; body: unknown }> = {
      A: { status: 200, body: { success: true, alreadyCheckedIn: false } },
      B: { status: 200, body: { success: true, alreadyCheckedIn: true, sameScan: true } },
      C: { status: 200, body: { success: true, alreadyCheckedIn: true } },
      D: { status: 422, body: { success: false, error: 'REGISTRATION_CANCELLED' } },
    }
    const sent: string[] = []
    const out = await runOfflineSync({
      operatorUid: 'op-1',
      store: { list: async () => q, update: async (id, patch) => { Object.assign(q.find(i => i.id === id)!, patch) } },
      getToken: async () => 't',
      postScan: async (body) => { sent.push(body.ticketCode as string); const a = answers[body.ticketCode as string]; return { status: a.status, json: async () => a.body } },
      now: () => '2026-11-12T05:00:00.000Z',
    })
    expect(sent).toEqual(['A', 'B', 'C', 'D'])
    expect(out).toMatchObject({ synced: 2, duplicates: 1, conflicts: 1 })
    expect(q.map(scanSyncState)).toEqual(['synced', 'synced', 'duplicate', 'conflict', 'pending'])
    expect(q.map(i => i.syncResult)).toEqual(['admitted', 'same_scan', 'duplicate', undefined, undefined])
    expect(q).toHaveLength(5)
    expect(isReplayable(q[4], 'op-1')).toBe(false)
  })
})
