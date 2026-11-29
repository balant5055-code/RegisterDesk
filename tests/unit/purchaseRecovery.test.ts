// RD-SRCH-NTF WP2 · CP5 — purchase recovery: pure parts, scheduler hooks, Platform Monitor rules, R1 contracts.
//
//   • purchaseState: a review an operator already RESOLVED is recorded (never re-announced)
//   • the review feed item carries ids and a reason only
//   • the (paidAt, id) cursor keeps Firestore's full precision
//   • runP1: a tainted op records ONE bookkeeping unit (onAbandon) and never finishes; an untainted op finishes
//   • the three Platform Monitor warnings
//   • source contracts: fenced repair, ownership by the replay record, enqueue only when OWED, the tombstone, R1 never sends

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: (c: string) => ({ doc: (id: string) => ({ path: `${c}/${id}`, id }) }) },
  adminAuth: {},
}))
const sentry = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('@/lib/monitoring/sentry', async orig => ({
  ...(await orig<typeof import('@/lib/monitoring/sentry')>()),
  captureError: (_e: unknown, ctx: Record<string, unknown>) => { sentry.push(ctx) },
}))

const { purchaseState } = await import('@/lib/notifications/replay')
const { purchaseReviewFeedItem, compareCursor, RECONCILE_EPOCH, purchaseReplayId, purchaseReviewItemId } = await import('@/lib/notifications/purchaseRecovery')
const { runP1 } = await import('@/lib/notifications/recoveryScheduler')
const { evaluateAlerts } = await import('@/lib/operations/healthMetrics')
const { Timestamp } = await import('firebase-admin/firestore')

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('purchaseState — a resolved review is recorded', () => {
  const base = {
    order: 'ok' as const, organizerUid: 'u', feedItemExists: true, organizerNoticeExists: true,
    adminOutboxExists: false, reviewItemExists: false,
  }
  const sending = { status: 'sending', organizerNoticeId: 'n' }
  it('an OPEN review still needs its feed item', () => {
    expect(purchaseState({ ...base, claim: { ...sending, review: { state: 'needs_review' } } }).handled).toBe(false)
  })
  it('a RESOLVED review is handled even without its feed item (the repair never re-announces it)', () => {
    expect(purchaseState({ ...base, claim: { ...sending, review: { state: 'resolved' } } })).toMatchObject({ handled: true, reviewRecorded: true })
  })
  it('a resolved review never makes the email "delivered" or owed', () => {
    expect(purchaseState({ ...base, claim: { ...sending, review: { state: 'resolved' } } }).adminEmail).toEqual({ state: 'needs_review', reason: 'legacy_sending' })
  })
})

describe('review feed item and ids', () => {
  it('ids and a reason only — no address, no stored error text', () => {
    const i = purchaseReviewFeedItem('lic_evt1', 'legacy_failed_ambiguous')
    expect(i).toMatchObject({ dedupeId: 'purchase-review-lic_evt1', kind: 'service_purchase', metadata: { orderId: 'lic_evt1', reason: 'legacy_failed_ambiguous' } })
    expect(JSON.stringify(i)).not.toMatch(/@/)
    expect(i.body).toMatch(/never re-sent automatically/)
    expect(purchaseReviewItemId('x')).toBe('purchase-review-x')
    expect(purchaseReplayId('x')).toBe('purchase_x')
  })
  it('the reconciliation epoch is the fixed historical boundary 2026-11-23T00:00:00Z (never moved forward casually)', () => {
    expect(RECONCILE_EPOCH.toDate().toISOString()).toBe('2026-11-23T00:00:00.000Z')
    expect(src('lib/notifications/purchaseRecovery.ts')).toContain('It is intentionally fixed and must NOT be moved forward casually')
  })
})

describe('deployment transition — the legacy pass waits until no old run can still write a claim', () => {
  it('classificationGate: complete → inactive; unarmed → arms now + 30 min (inactive); armed → active only once due', async () => {
    const { classificationGate, LEGACY_QUIET_MS, STALE_CLAIM_MS } = await import('@/lib/notifications/purchaseRecovery')
    const now = 1_800_000_000_000
    expect(LEGACY_QUIET_MS).toBe(STALE_CLAIM_MS)
    expect(classificationGate({ classificationComplete: true }, now, true)).toEqual({ arm: null, active: false })
    const g = classificationGate({}, now, true)
    expect(g.active).toBe(false); expect(g.arm!.toMillis()).toBe(now + LEGACY_QUIET_MS)
    expect(classificationGate({}, now, false)).toEqual({ arm: null, active: false })                     // never armed
    expect(classificationGate({ legacyQuietAfter: Timestamp.fromMillis(now + 1) }, now, true)).toEqual({ arm: null, active: false })
    expect(classificationGate({ legacyQuietAfter: Timestamp.fromMillis(now) }, now, true)).toEqual({ arm: null, active: true })
    expect(classificationGate({ legacyQuietAfter: Timestamp.fromMillis(now) }, now, false).active).toBe(true)   // armed stays armed
  })
  it('only a production deployment (or the emulator) may arm it — never a preview or a local server on production data', async () => {
    const { legacyArmingAllowed } = await import('@/lib/notifications/purchaseRecovery')
    expect(legacyArmingAllowed({ VERCEL_ENV: 'production' })).toBe(true)
    expect(legacyArmingAllowed({ VERCEL_ENV: 'preview' })).toBe(false)
    expect(legacyArmingAllowed({ VERCEL_ENV: 'development' })).toBe(false)
    expect(legacyArmingAllowed({})).toBe(false)                                            // local `next` on .env.local
    expect(legacyArmingAllowed({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' })).toBe(true)
    expect(legacyArmingAllowed({ VERCEL_ENV: 'preview', FIRESTORE_EMULATOR_HOST: 'x' })).toBe(false)
  })
  it('armed write-if-absent IN the lease commit; the classification transaction re-checks the time itself', () => {
    const pr = src('lib/notifications/purchaseRecovery.ts')
    expect(pr).toContain('const extra = init?.(d) ?? {}')
    expect(pr).toContain('tx.set(ref, { ...extra, fence, leaseUntil: Timestamp.fromMillis(now + OP_LEASE_MS)')
    expect(pr).toContain("return g.arm ? { legacyQuietAfter: g.arm } : null")
    expect(pr).toMatch(/const st = await fenced\(tx, SWEEP_STATE_ID, fence\)\s+if \(!st\) return 'fenced' as const[\s\S]{0,200}if \(!\(st\.legacyQuietAfter instanceof Timestamp\) \|\| st\.legacyQuietAfter\.toMillis\(\) > now\) return 'not_quiet' as const/)
    expect(pr).not.toMatch(/legacyQuietAfter: FieldValue\.delete|legacyQuietAfter: null/)        // never cleared or moved
  })
})

describe('the (paidAt, id) cursor keeps full precision', () => {
  it('orders by seconds, then nanoseconds, then id', () => {
    const t = (s: number, n: number) => new Timestamp(s, n)
    expect(compareCursor({ paidAt: t(10, 5), id: 'b' }, { paidAt: t(10, 6), id: 'a' })).toBeLessThan(0)   // sub-ms matters
    expect(compareCursor({ paidAt: t(10, 6), id: 'a' }, { paidAt: t(10, 6), id: 'b' })).toBeLessThan(0)
    expect(compareCursor({ paidAt: t(11, 0), id: 'a' }, { paidAt: t(10, 999_999_999), id: 'z' })).toBeGreaterThan(0)
    expect(compareCursor({ paidAt: t(10, 6), id: 'a' }, { paidAt: t(10, 6), id: 'a' })).toBe(0)
  })
})

describe('runP1 — onAbandon and finish (CP5 hooks)', () => {
  it('a failed unit taints the op: ONE onAbandon, no further step, no finish; other ops still run and finish', async () => {
    const calls: string[] = []
    const bad = {
      name: 'bad',
      step: async () => { calls.push('bad.step'); throw new Error('boom') },
      onAbandon: async (reason: string) => { calls.push(`bad.onAbandon:${reason}`) },
      finish: async () => { calls.push('bad.finish') },
    }
    let n = 0
    const good = {
      name: 'good',
      step: async () => { calls.push('good.step'); return ++n >= 2 ? 'done' as const : 'more' as const },
      finish: async () => { calls.push('good.finish') },
    }
    const report = await runP1([bad, good], 0, Date.now() + 12_000)
    expect(calls.filter(c => c.startsWith('bad.'))).toEqual(['bad.step', 'bad.onAbandon:error'])
    expect(calls.filter(c => c.startsWith('good.'))).toEqual(['good.step', 'good.step', 'good.finish'])
    expect(report.bad).toMatchObject({ tainted: true, errors: 1 })
    expect(report.good).toMatchObject({ done: true, tainted: false })
  })
  it('CP5 correction — a unit that THROWS is reported to Sentry, sanitised (no message, no error object)', async () => {
    sentry.length = 0
    const leaky = Object.assign(new Error('could not read users/u1 for ops@example.test'), { code: 9 })
    await runP1([{ name: 'reconcile', step: async () => { throw leaky } }], 0, Date.now() + 12_000)
    expect(sentry).toEqual([{ scope: 'notifications.p1_unit_failed', op: 'reconcile', phase: 'step', code: '9', errorName: 'Error' }])
    expect(JSON.stringify(sentry)).not.toMatch(/@|users\/u1/)
  })
  it('CP5 correction — a failed bookkeeping (onAbandon) or finish unit is reported with its phase', async () => {
    sentry.length = 0
    await runP1([{
      name: 'sweep', step: async () => { throw new Error('x') },
      onAbandon: async () => { throw Object.assign(new Error('y'), { code: 'aborted' }) },
    }], 0, Date.now() + 12_000)
    await runP1([{
      name: 'replay', step: async () => 'done' as const,
      finish: async () => { throw new TypeError('z') },
    }], 0, Date.now() + 12_000)
    expect(sentry.map(s => [s.op, s.phase, s.code, s.errorName])).toEqual([
      ['sweep', 'step', 'unknown', 'Error'], ['sweep', 'on_abandon', 'aborted', 'Error'], ['replay', 'finish', 'unknown', 'TypeError'],
    ])
  })
  it('CP5 correction — timeouts keep their existing report; behaviour (taint, no finish) is unchanged', async () => {
    sentry.length = 0
    vi.useFakeTimers()
    try {
      const p = runP1([{ name: 'slow', step: () => new Promise<never>(() => {}), finish: async () => { sentry.push({ finish: true }) } }], 0, Date.now() + 12_000)
      await vi.advanceTimersByTimeAsync(4_000)
      const r = await p
      expect(r.slow).toMatchObject({ tainted: true, errors: 0 })
    } finally { vi.useRealTimers() }
    expect(sentry).toEqual([{ scope: 'notifications.p1_unit_abandoned', op: 'slow' }])
  })
  it('CP5 correction — the context is sanitised whatever the error carries', async () => {
    const { unitFailureContext } = await import('@/lib/notifications/recoveryScheduler')
    expect(unitFailureContext('reconcile', 'step', Object.assign(new Error('m'), { code: 'bad code: a@b.c' }))).toMatchObject({ code: 'unknown' })
    expect(unitFailureContext('reconcile', 'step', 'not an error')).toMatchObject({ code: 'unknown', errorName: 'string' })
    expect(unitFailureContext('reconcile', 'finish', 'timeout')).toMatchObject({ code: 'timeout' })
  })
  it('an op without hooks behaves exactly as before', async () => {
    let n = 0
    const r = await runP1([{ name: 'plain', step: async () => (++n >= 3 ? 'done' as const : 'more' as const) }], 0, Date.now() + 12_000)
    expect(r.plain).toMatchObject({ units: 3, done: true, tainted: false, errors: 0 })
  })
})

describe('Platform Monitor warnings', () => {
  const health = (b: Record<string, number>) => ({
    financial: {}, webhook: { failedDeliveries: 0 }, dataIntegrity: {}, crons: [],
    broadcast: { scheduled: 0, sending: 0, failed: 0, stuckSending: 0, ...b },
  }) as never
  it('open purchase-email reviews, dead and conflicting replay records are warnings while above 0', () => {
    const a = evaluateAlerts(health({ purchaseEmailReviewsOpen: 2, notificationReplayDead: 1, notificationReplayConflict: 3 }))
    const byId = Object.fromEntries(a.map(x => [x.id, x]))
    expect(byId.purchase_email_reviews_open).toMatchObject({ severity: 'warning' })
    expect(byId.purchase_email_reviews_open.message).toMatch(/^2 service-purchase admin email/)
    expect(byId.notification_replay_dead).toMatchObject({ severity: 'warning' })
    expect(byId.notification_replay_conflict).toMatchObject({ severity: 'warning' })
  })
  it('zero, absent or unreadable (-1) counts raise nothing', () => {
    for (const b of [{}, { purchaseEmailReviewsOpen: 0, notificationReplayDead: 0, notificationReplayConflict: 0 }, { purchaseEmailReviewsOpen: -1 }]) {
      expect(evaluateAlerts(health(b)).some(x => /purchase_email|notification_replay/.test(x.id))).toBe(false)
    }
  })
  it('the counts are single-field equalities (no composite index)', () => {
    const h = src('lib/operations/healthMetrics.ts')
    expect(h).toContain("countOf(col('purchaseNotifications').where('review.state', '==', 'needs_review'))")
    expect(h).toContain("countOf(col('notificationReplay').where('status', '==', 'dead'))")
    expect(h).toContain("countOf(col('notificationReplay').where('status', '==', 'conflict'))")
  })
})

describe('source contracts', () => {
  const pr = src('lib/notifications/purchaseRecovery.ts')
  const rp = src('lib/notifications/replay.ts')
  it('repair: fence, then replay record ABSENT, then purchaseState — in one transaction; never sends', () => {
    expect(pr).toMatch(/if \(!\(await fenced\(tx, RECONCILE_STATE_ID, fence\)\)\) return 'fenced' as const\s+if \(\(await tx\.get\(replayRef\(orderId\)\)\)\.exists\) return 'replay_owned' as const\s+const r = await readPurchase\(tx, orderId\)/)
    expect(pr).not.toMatch(/notificationEngine|deliverOutboxMessage|scheduleOutboxDelivery|drainOutbox/)
  })
  it('the admin email is enqueued ONLY when owed; a needs_review claim gets a marker, never an email', () => {
    expect(pr).toMatch(/if \(email\.state === 'owed'\) \{[\s\S]{0,300}stageOutboxMessage\(tx, servicePurchaseAdminMessage\(r\.orderId\)\)/)
    expect(pr.match(/stageOutboxMessage\(/g)).toHaveLength(1)
  })
  it('quarantine: at the 3rd stuck count (or a failed repair) the record and cursor = X commit together', () => {
    expect(pr).toContain('if (count < QUARANTINE_AFTER && !a.quarantineNow) {')
    expect(pr).toMatch(/if \(!handled && !rec\.exists\) tx\.create\(replayRef\(a\.at\.id\), purchaseRecord[\s\S]{0,200}tx\.update\(stateRef\(RECONCILE_STATE_ID\), \{ cursor: a\.at, stuck: null/)
  })
  it('legacy classification re-reads every condition in its own transaction', () => {
    expect(pr).toMatch(/if \(!d \|\| d\.status !== 'failed' \|\| d\.schemaVersion !== undefined \|\| d\.reviewClassifiedAt !== undefined \|\| d\.sweepSkipFence === fence\) return 'not_eligible'/)
    // CP5 correction — before the epoch, OR at/after it for an order PAID before it (the order read in THIS transaction,
    // before any write); every other rule unchanged.
    expect(pr).toContain("if (!(d.createdAt instanceof Timestamp)) return 'not_eligible' as const")
    expect(pr).toMatch(/if \(d\.createdAt\.toMillis\(\) >= epochMs\) \{[\s\S]{0,200}const o = await tx\.get\(adminDb\.collection\(LICENSE_ORDERS_COLLECTION\)\.doc\(claimId\)\)\s+const paidAt = o\.exists \? o\.get\('paidAt'\) : undefined\s+if \(!\(paidAt instanceof Timestamp\) \|\| paidAt\.toMillis\(\) >= epochMs\) return 'not_eligible' as const/)
    expect(pr.indexOf("const o = await tx.get(adminDb.collection(LICENSE_ORDERS_COLLECTION).doc(claimId))")).toBeLessThan(pr.indexOf('const e = classifyPurchaseAdminEmail(d, false)'))
  })
  it('a service_purchase replay completes as a tombstone kept 30 days AFTER completion; cleanup re-checks it', () => {
    expect(rp).toMatch(/status: 'done', attemptToken: null, completedAt: Timestamp\.fromMillis\(now\), expiresAt, nextAttemptAt: expiresAt/)
    expect(rp).toContain("const parked  = d.status === 'dead' || d.status === 'conflict' || d.status === 'done'")
  })
  it('the cron runs all three recovery operations in P1', () => {
    expect(src('app/api/cron/ops-alerts/route.ts')).toContain('runP1([sweep, replay, reconcile], rotation, start + P1_WINDOW_MS)')
  })
  it('R1 never sends, requires an attestation for a manual re-send, and audits the resolution', () => {
    const r = src('app/api/admin/purchase-email-reviews/route.ts')
    const imports = r.split(/\r?\n/).filter(l => l.startsWith('import '))
    expect(imports.join('\n')).not.toMatch(/'@\/lib\/notifications'|notifications\/outbox|notifications\/engine|@\/lib\/email/)
    expect(r).not.toMatch(/notificationEngine\.|stageOutboxMessage|enqueueOutbox|scheduleOutboxDelivery/)
    expect(r).toContain("if (resolution === 'resent_manually' && (body.operatorConfirmed !== true || note.length < MIN_ATTESTATION)) {")
    expect(r).toContain('const MIN_ATTESTATION = 10')
    expect(r).toContain("if (review.state !== 'needs_review') return { kind: 'not_open' as const }")
    expect(r).toContain("action: 'purchase_email.review_resolved', entityType: 'purchase_notification', entityId: orderId,")
    expect(r).toMatch(/const gate = await requireSuperAdmin\(req\)\s+if \(gate\.response\) return gate\.response/)
  })
})
