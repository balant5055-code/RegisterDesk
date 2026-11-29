// RD-SRCH-NTF WP2 · CP1 — notification durability core (pure parts + the in-line write path).
//
//   • error classification (only transient status codes are retried; ALREADY_EXISTS is "already recorded")
//   • canonical comparison of IMMUTABLE fields (mutable read/updatedAt/createdAt never count as a conflict)
//   • writeNotification: create-only, bounded retry, conflict report on an existing id, replay fallback, the LOST
//     report carries ids and codes only — and it never throws
//   • the organizer deletion manifest removes replay records, before the inbox, by organizerUid

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// ─── A scriptable fake Firestore for the write path ───────────────────────────
const h = vi.hoisted(() => ({
  createScript: [] as Array<'ok' | number>,           // per create() call: 'ok' or an error code to throw
  existing: null as Record<string, unknown> | null,   // what ref.get() returns
  creates: 0, sets: 0,
  deferArgs: [] as unknown[], deferResult: true,
  sentry: [] as Array<{ msg: string; ctx: Record<string, unknown> }>,
}))
vi.mock('@/lib/firebase/admin', () => {
  let n = 0
  const doc = (id?: string) => ({
    id: id ?? `auto${++n}`,
    create: async () => {
      h.creates++
      const step = h.createScript.shift() ?? 'ok'
      if (step !== 'ok') throw Object.assign(new Error(`code ${step}`), { code: step })
    },
    set: async () => { h.sets++ },
    get: async () => ({ exists: h.existing !== null, data: () => h.existing ?? undefined }),
  })
  return { adminDb: { collection: () => ({ doc }) } }
})
vi.mock('@/lib/monitoring/sentry', () => ({
  captureError: (e: Error, ctx: Record<string, unknown>) => { h.sentry.push({ msg: e.message, ctx }) },
}))
vi.mock('@/lib/notifications/replay', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/replay')>()),
  deferInboxReplay: async (a: unknown) => { h.deferArgs.push(a); return h.deferResult },
}))

const replay = await import('@/lib/notifications/replay')
const { writeNotification } = await import('@/lib/notifications/inbox/write')
const { buildOrganizerDeletionManifest } = await import('@/lib/admin/organizerDeletionManifest')

const item = (over: Record<string, unknown> = {}) => ({
  workspaceUid: 'ws-1', category: 'settlement' as const, type: 'SETTLEMENT_APPROVED',
  title: 'Payout approved', body: 'Your payout of ₹10.00 was approved.', link: '/dashboard/finance/settlements', ...over,
})

beforeEach(() => {
  h.createScript = []; h.existing = null; h.creates = 0; h.sets = 0
  h.deferArgs = []; h.deferResult = true; h.sentry = []
})

describe('error classification', () => {
  it('retries ONLY transient status codes (numeric and named)', () => {
    for (const c of [4, 8, 10, 13, 14, 'deadline-exceeded', 'resource-exhausted', 'aborted', 'internal', 'unavailable']) {
      expect(replay.isTransientFirestoreError({ code: c }), String(c)).toBe(true)
    }
    for (const c of [3, 5, 6, 7, 9, 16, 'permission-denied', 'invalid-argument', undefined]) {
      expect(replay.isTransientFirestoreError({ code: c }), String(c)).toBe(false)
    }
    expect(replay.isTransientFirestoreError(null)).toBe(false)
  })
  it('recognises ALREADY_EXISTS by code or message', () => {
    expect(replay.isAlreadyExistsError({ code: 6 })).toBe(true)
    expect(replay.isAlreadyExistsError({ code: 'already-exists' })).toBe(true)
    expect(replay.isAlreadyExistsError(new Error('6 ALREADY_EXISTS: Document already exists'))).toBe(true)
    expect(replay.isAlreadyExistsError({ code: 14 })).toBe(false)
  })
  it('normalises the code to a short string', () => {
    expect(replay.firestoreErrorCode({ code: 14 })).toBe('14')
    expect(replay.firestoreErrorCode({ code: 'unavailable' })).toBe('unavailable')
    expect(replay.firestoreErrorCode(new Error('x'))).toBe('unknown')
  })
})

describe('immutable-content comparison', () => {
  it('canonicalJson ignores key order and undefined', () => {
    expect(replay.canonicalJson({ b: 1, a: { d: 2, c: [1, { y: 1, x: 2 }] }, z: undefined }))
      .toBe(replay.canonicalJson({ a: { c: [1, { x: 2, y: 1 }], d: 2 }, b: 1 }))
  })
  it('inboxImmutable keeps the 9 content fields and drops read / timestamps', () => {
    const stored = { category: 'payment', type: 'PAYMENT_SUCCESS', title: 't', body: 'b', severity: 'success',
      actionRequired: false, link: '/x', eventId: null, eventName: null, read: true, createdAt: 1, updatedAt: 2 }
    const fresh  = { ...stored, read: false, createdAt: 9, updatedAt: 9 }
    expect(replay.canonicalJson(replay.inboxImmutable(stored))).toBe(replay.canonicalJson(replay.inboxImmutable(fresh)))
    expect(Object.keys(replay.inboxImmutable(stored)).sort())
      .toEqual(['actionRequired', 'body', 'category', 'eventId', 'eventName', 'link', 'severity', 'title', 'type'])
  })
  it.each(['category', 'type', 'title', 'body', 'severity', 'link', 'eventId', 'eventName'])('a change in %s is a conflict', f => {
    const a = { category: 'payment', type: 'T', title: 't', body: 'b', severity: 'info', actionRequired: false, link: '/x', eventId: 'e', eventName: 'E' }
    const b = { ...a, [f]: 'different' }
    expect(replay.canonicalJson(replay.inboxImmutable(a))).not.toBe(replay.canonicalJson(replay.inboxImmutable(b)))
  })
  it('a change in actionRequired is a conflict', () => {
    const a = { title: 't', actionRequired: false }
    expect(replay.canonicalJson(replay.inboxImmutable(a))).not.toBe(replay.canonicalJson(replay.inboxImmutable({ ...a, actionRequired: true })))
  })
})

describe('backoff, ids, tags', () => {
  it('backs off 10 min · 2^(n−1), capped at 6 h', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].map(replay.replayBackoffMs).map(ms => ms / 60_000)).toEqual([10, 20, 40, 80, 160, 320, 360, 360])
  })
  it('builds deterministic record ids', () => {
    expect(replay.inboxReplayId('ws-1', 'payment-r1')).toBe('inbox_ws-1_payment-r1')
    expect(replay.outboxReplayId('refund-attn_review_x')).toBe('outbox_refund-attn_review_x')
  })
  it('uidTag is a short, stable, non-reversible tag', () => {
    expect(replay.uidTag('ws-1')).toMatch(/^[0-9a-f]{12}$/)
    expect(replay.uidTag('ws-1')).toBe(replay.uidTag('ws-1'))
    expect(replay.uidTag('ws-1')).not.toContain('ws-1')
  })
})

describe('writeNotification — durable in-line write', () => {
  it('creates once and returns the id (auto-id items use create, never set)', async () => {
    const id = await writeNotification(item())
    expect(id).toMatch(/^auto/)
    expect(h.creates).toBe(1)
    expect(h.sets).toBe(0)
    expect(h.deferArgs).toHaveLength(0)
  })
  it('retries a transient failure on the SAME reference, then succeeds', async () => {
    h.createScript = [14, 'ok']
    expect(await writeNotification(item({ dedupeId: 'settlement-s1-approved' }))).toBe('settlement-s1-approved')
    expect(h.creates).toBe(2)
    expect(h.deferArgs).toHaveLength(0)
  })
  it('after 3 transient failures, hands the item to the replay queue (pending)', async () => {
    h.createScript = [14, 4, 10]
    expect(await writeNotification(item({ dedupeId: 'payment-r1' }))).toBe('')
    expect(h.creates).toBe(3)
    expect(h.deferArgs).toEqual([expect.objectContaining({
      workspaceUid: 'ws-1', notificationId: 'payment-r1', permanent: false, errorCode: '10',
      item: expect.objectContaining({ title: 'Payout approved', category: 'settlement' }),
    })])
  })
  it('a permanent failure is not retried and is parked as permanent', async () => {
    h.createScript = [7]
    expect(await writeNotification(item({ dedupeId: 'p-1' }))).toBe('')
    expect(h.creates).toBe(1)
    expect(h.deferArgs).toEqual([expect.objectContaining({ permanent: true, errorCode: '7' })])
  })
  it('an id that already exists with EQUAL content is the expected repeat (no report)', async () => {
    h.createScript = [6]
    h.existing = { category: 'settlement', type: 'SETTLEMENT_APPROVED', title: 'Payout approved', body: 'Your payout of ₹10.00 was approved.',
      severity: 'success', actionRequired: false, link: '/dashboard/finance/settlements', eventId: null, eventName: null, read: true }
    expect(await writeNotification(item({ dedupeId: 'settlement-s1-approved', severity: 'success' }))).toBe('settlement-s1-approved')
    expect(h.sentry).toHaveLength(0)
    expect(h.sets).toBe(0)                         // the existing (read) item is never touched
  })
  it('an id that already exists with DIFFERENT content is reported — ids only — and left untouched', async () => {
    h.createScript = [6]
    h.existing = { category: 'settlement', type: 'SETTLEMENT_APPROVED', title: 'Something else', body: 'secret body text',
      severity: 'success', actionRequired: false, link: null, eventId: null, eventName: null, read: true }
    expect(await writeNotification(item({ dedupeId: 'settlement-s1-approved' }))).toBe('settlement-s1-approved')
    expect(h.sentry).toHaveLength(1)
    expect(h.sentry[0].ctx).toMatchObject({ scope: 'notifications.durability.id_conflict', notificationId: 'settlement-s1-approved' })
    expect(JSON.stringify(h.sentry[0])).not.toMatch(/secret body|Payout approved/)
    expect(h.sets).toBe(0)
  })
  it('when even the replay record fails: LOST is logged and reported with ids and codes only', async () => {
    h.createScript = [14, 14, 14]
    h.deferResult = false
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await writeNotification(item({ dedupeId: 'payment-r9', title: 'Asha Rao paid', body: 'Asha Rao paid ₹500' }))).toBe('')
    expect(h.sentry).toHaveLength(1)
    expect(h.sentry[0].ctx).toMatchObject({ scope: 'notifications.durability.lost', notificationId: 'payment-r9', code: '14' })
    const logged = JSON.stringify({ s: h.sentry, c: err.mock.calls })
    expect(logged).not.toMatch(/Asha|₹500/)
    expect(logged).not.toContain('ws-1')            // the workspace appears only as a hash tag
    err.mockRestore()
  })
  it('never throws (no workspace, or an unexpected failure)', async () => {
    await expect(writeNotification(item({ workspaceUid: '' }))).resolves.toBe('')
    h.createScript = [14, 14, 14]
    h.deferResult = false
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(writeNotification(item())).resolves.toBe('')
    err.mockRestore()
  })
})

describe('CP2 · organizer in-app writes are awaited, never detached', () => {
  const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
  const SITES: Record<string, number> = {
    'app/api/admin/settlements/[id]/route.ts': 6,
    'app/api/organizer/settlements/route.ts': 1,
    'lib/broadcasts/finalize.ts': 1,
    'lib/certificates/jobs.ts': 1,
    'lib/payments/settleCapturedRegistration.ts': 1,
    'lib/printAssets/generationJob.ts': 1,
    'lib/printAssets/packageJob.ts': 1,
    'lib/registrations/bulkJob.ts': 1,
    'lib/registrations/importJob.ts': 1,
    'lib/reports/exportJob.ts': 1,
    'lib/settlements/releaseFunds.ts': 1,
  }
  it.each(Object.entries(SITES))('%s awaits every notify call (%i) and detaches none', (file, n) => {
    const s = src(file)
    expect(s).not.toMatch(/\bvoid notify[A-Z]/)
    expect((s.match(/\bawait notify[A-Z][A-Za-z]*\(/g) ?? []).length).toBeGreaterThanOrEqual(n)
  })
  it('the job hooks that now await are async, and the runner awaits onComplete', () => {
    expect(src('lib/certificates/jobs.ts')).toMatch(/async onComplete\(job, ctx\)/)
    expect(src('lib/registrations/bulkJob.ts')).toMatch(/async function notifyBulkOnComplete\(job: RegistrationBulkJob, action: string\): Promise<void>/)
    expect(src('lib/jobs/runner.ts')).toMatch(/await strategy\.onComplete\(/)
  })
  it.each([
    ['app/api/admin/events/[slug]/review/route.ts', 3],
    ['app/api/events/publish/route.ts', 1],
    ['app/api/organizer/events/[eventId]/resubmit/route.ts', 1],
    ['app/api/organizer/events/[eventId]/republish/route.ts', 1],
  ] as const)('%s writes the in-app review item (awaited) BEFORE scheduling the email', (file, n) => {
    const lines = src(file).split(/\r?\n/)
    let pairs = 0
    lines.forEach((l, i) => {
      if (!/after\(\(\) => sendEventReviewEmail\(/.test(l)) return
      const prev = lines[i - 1] ?? ''
      expect(prev, `line ${i}`).toMatch(/^\s*await notifyEventReviewed\(\{ workspaceUid: uid, /)
      // same arguments as the email (organizerUid → workspaceUid)
      const emailArgs = l.match(/sendEventReviewEmail\((\{.*\})\)\)/)![1].replace('organizerUid: uid', 'workspaceUid: uid')
      expect(prev).toContain(`await notifyEventReviewed(${emailArgs})`)
      pairs++
    })
    expect(pairs).toBe(n)
  })
  it('sendEventReviewEmail (run inside after()) no longer writes the in-app item', () => {
    const s = src('lib/events/reviewNotifications.ts')
    expect(s).not.toContain('notifyEventReviewed(')
    expect(s).not.toContain("from '@/lib/notifications/inbox/notify'")
  })
})

describe('CP3 · bounded execution layer (recoveryScheduler)', () => {
  it('withUnitTimeout: a slow unit is ABANDONED (its signal set) — never awaited past the timeout, never unhandled', async () => {
    const { withUnitTimeout } = await import('@/lib/notifications/recoveryScheduler')
    let seen: { abandoned: boolean } | null = null
    const t0 = Date.now()
    const r = await withUnitTimeout(async s => { seen = s; await new Promise(res => setTimeout(res, 400)); throw new Error('late failure') }, 50)
    expect(r).toEqual({ ok: false, reason: 'timeout' })
    expect(Date.now() - t0).toBeLessThan(350)
    expect(seen!.abandoned).toBe(true)
    await new Promise(res => setTimeout(res, 450))       // the late rejection must not surface as unhandled
    expect(await withUnitTimeout(async () => 7, 50)).toEqual({ ok: true, value: 7 })
    expect((await withUnitTimeout(async () => { throw new Error('x') }, 50)).ok).toBe(false)
  })

  it('runP1: every op gets its quota in pass 1, the order rotates, a tainted op stops, spare time goes round', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    let now = 0
    const clock = () => now
    const order: string[] = []
    const op = (name: string, unitMs: number, units = Infinity, hangAt = -1) => {
      let n = 0
      return { name, step: async () => {
        order.push(name); n++
        if (n === hangAt) return new Promise<'more'>(() => {})   // never settles → abandoned by the real timer
        now += unitMs
        return n >= units ? 'done' as const : 'more' as const
      } }
    }
    // a huge backlog in "sweep" cannot starve the others: each op's pass-1 slot is bounded by its own quota
    const big = op('sweep', 200), rep = op('replay', 200, 3), rec = op('reconcile', 200, 2)
    const r = await S.runP1([big, rep, rec], 0, 12_000, clock)
    expect(order.indexOf('replay')).toBeGreaterThan(-1)
    expect(order.indexOf('reconcile')).toBeGreaterThan(-1)
    const firstReplay = order.indexOf('replay'), firstReconcile = order.indexOf('reconcile')
    expect(order.slice(0, firstReplay).every(n => n === 'sweep')).toBe(true)
    expect(order.slice(0, firstReplay).length * 200).toBeLessThanOrEqual(S.P1_OP_QUOTA_MS)   // sweep stopped at its quota
    expect(firstReconcile).toBeGreaterThan(firstReplay)
    expect(r.replay.done && r.reconcile.done).toBe(true)
    // rotation 1 starts with the second op
    order.length = 0; now = 0
    await S.runP1([op('a', 100, 1), op('b', 100, 1), op('c', 100, 1)], 1, 12_000, clock)
    expect(order).toEqual(['b', 'c', 'a'])
  })

  it('runP1: an abandoned unit taints its op for the rest of the run; the other ops still get their slot', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    const order: string[] = []
    const hanging = { name: 'hang', step: () => { order.push('hang'); return new Promise<'more'>(() => {}) } }
    const fine = { name: 'fine', step: async () => { order.push('fine'); return 'done' as const } }
    const r = await S.runP1([hanging, fine], 0, Date.now() + 12_000)
    expect(r.hang).toMatchObject({ tainted: true, units: 1 })
    expect(r.fine).toMatchObject({ done: true, units: 1 })
    expect(order).toEqual(['hang', 'fine'])
  }, 10_000)

  it('the budget constants are the reviewed ones', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    expect([S.WORK_DEADLINE_MS, S.P1_WINDOW_MS, S.P1_OP_QUOTA_MS, S.UNIT_TIMEOUT_MS, S.P3_FIRST_DEADLINE_MS, S.RUN_LEASE_MS])
      .toEqual([55_000, 12_000, 4_000, 3_000, 43_000, 75_000])
  })

  // Owner decision 2026-11-29 — a cold Firestore start must not skip a whole tick: only the run-lease acquisition gets
  // 10 s; every other unit keeps 3 s, and the route's 60 s limit and the 25 s per-recipient email reserve are unchanged.
  it('the run lease is acquired with its own 10 s timeout; nothing else changes', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    const O = await import('@/lib/notifications/outbox')
    expect(S.RUN_LEASE_ACQUIRE_TIMEOUT_MS).toBe(10_000)
    expect(S.UNIT_TIMEOUT_MS).toBe(3_000)
    expect(O.OUTBOX_SEND_RESERVE_MS).toBe(25_000)
    const route = readFileSync(join(process.cwd(), 'app/api/cron/ops-alerts/route.ts'), 'utf8')
    expect(route).toContain('withUnitTimeout(signal => acquireRunLease(start, signal), RUN_LEASE_ACQUIRE_TIMEOUT_MS)')
    expect(route).toMatch(/export const maxDuration = 60\b/)
    // a lease acquisition slower than 3 s but under 10 s now completes instead of being abandoned
    const slow = await S.withUnitTimeout(() => new Promise<string>(r => setTimeout(() => r('acquired'), 3_500)), S.RUN_LEASE_ACQUIRE_TIMEOUT_MS)
    expect(slow).toMatchObject({ ok: true, value: 'acquired' })
  }, 15_000)

  it('the refund-attention alert is durable and can never throw into the webhook', () => {
    const w = readFileSync(join(process.cwd(), 'app/api/webhooks/razorpay/route.ts'), 'utf8')
    const fn = w.slice(w.indexOf('async function alertRefundAttention'), w.indexOf('// ─── Signature verification'))
    expect(fn).toContain('enqueueOutboxDurably(m)')
    expect(fn).not.toContain('enqueueOutboxMessage(')
    expect(fn).toMatch(/try \{[\s\S]*\} catch \{/)
  })

  it('the ops-alerts route: lease first, P1 first, alternating P2/P3, fenced release, same schedule', () => {
    const c = readFileSync(join(process.cwd(), 'app/api/cron/ops-alerts/route.ts'), 'utf8')
    expect(c).toContain('export const maxDuration = 60')
    expect(c).toMatch(/if \(!lease\.value\.acquired\) return NextResponse\.json\(\{ skipped: 'overlap' \}\)/)
    const iP1 = c.indexOf('runP1('), iOrder = c.indexOf("if (order === 'P2_FIRST')")
    expect(iP1).toBeGreaterThan(-1); expect(iOrder).toBeGreaterThan(iP1)
    expect(c).toContain("if (order === 'P2_FIRST') { result = await p2(); outbox = await p3(end) }")
    expect(c).toContain('else { outbox = await p3(start + P3_FIRST_DEADLINE_MS); result = await p2() }')
    expect(c).toContain('await releaseRunLease(leaseId, fence)')
  })
})

describe('organizer deletion manifest', () => {
  it('deletes the organizer\'s replay records by organizerUid, BEFORE the inbox subcollection', () => {
    const m = buildOrganizerDeletionManifest('org-1')
    const at = (label: string) => m.findIndex(s => s.label === label)
    expect(m[at('notificationReplay')]).toEqual({ kind: 'query', label: 'notificationReplay', collection: 'notificationReplay', field: 'organizerUid', value: 'org-1' })
    expect(at('notificationReplay')).toBeLessThan(at('notifications'))
    expect(m[m.length - 1].kind).toBe('auth')       // still last
  })
})
