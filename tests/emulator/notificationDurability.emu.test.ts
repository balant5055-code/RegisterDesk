// RD-SRCH-NTF WP2 · CP1 — notification durability core against REAL Firestore (emulator).
//
//   • replay claim → apply, fenced by attemptToken (a stale token writes nothing)
//   • create-only targets: equal existing content = done (read state preserved); different = parked 'conflict'
//   • organizer deletion barrier: a deletion job (or a missing profile) means NOTHING is written
//   • attempts exhausted → 'dead', parked until expiry; expiry deletes only when re-checked as expired
//   • an abandoned unit throws on entry and writes nothing
//   • admin_outbox replays stage the outbox message + feed item once
//   • writeNotification / writeAdminNotification / enqueueOutboxMessage report a DIFFERENT item under a taken id and
//     never modify it

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip

const h = vi.hoisted(() => ({
  sentry: [] as Array<{ msg: string; ctx: Record<string, unknown> }>,
  // CP3 — a recording email engine (no provider is ever contacted) and a stub critical-alert set
  sends: [] as Array<{ type: string; to: string; deadlineAt?: number; payload?: Record<string, unknown> }>,
  sendImpl: null as null | ((to: string) => Promise<Record<string, unknown>>),
  critical: [] as Array<{ id: string; severity: string; message: string }>,
  // CP4 — the Super Admin recipients WITH their source keys (the private recipient mode)
  sources: [] as Array<{ key: string; email: string }>,
}))
// CP4 — after() is a no-op here: every delivery in these tests is driven explicitly (no fire-and-forget race).
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/monitoring/sentry', async orig => ({
  ...(await orig<typeof import('@/lib/monitoring/sentry')>()),
  captureError: (e: Error, ctx: Record<string, unknown>) => { h.sentry.push({ msg: e?.message ?? String(e), ctx }) },
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => true,
      send: async (type: string, payload: { to: string }, _p?: unknown, opts?: { deadlineAt?: number }) => {
        h.sends.push({ type, to: payload.to, deadlineAt: opts?.deadlineAt, payload: payload as Record<string, unknown> })
        return h.sendImpl ? h.sendImpl(payload.to) : { success: true, messageId: `m-${h.sends.length}` }
      },
    },
  }
})
vi.mock('@/lib/notifications/superAdminRecipients', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/superAdminRecipients')>()),
  superAdminRecipients: async () => ['admin-one@example.test', 'admin-two@example.test'],
  superAdminRecipientSources: async () => [...h.sources],
}))
vi.mock('@/lib/operations/healthMetrics', async orig => ({
  ...(await orig<typeof import('@/lib/operations/healthMetrics')>()),
  getOperationsHealth: async () => ({ generatedAt: new Date().toISOString() }),
  evaluateAlerts: () => h.critical,
}))
vi.mock('@/lib/config/resolveBrandingConfig', async orig => ({
  ...(await orig<typeof import('@/lib/config/resolveBrandingConfig')>()),
  getBrandingConfig: async () => ({ platformName: 'RD Test', supportEmail: 'ops@example.test' }),
}))
// CP5 — the R1 route's Super Admin gate (the identity check itself is covered by the existing guard suites)
vi.mock('@/lib/admin/financialGuard', async orig => ({
  ...(await orig<typeof import('@/lib/admin/financialGuard')>()),
  requireSuperAdmin: async () => ({ uid: 'sa-test' }),
}))
vi.mock('@/lib/cron/auth', () => ({ isAuthorizedCron: () => true, cronUnauthorized: () => new Response('no', { status: 401 }) }))

const P = `ndur${Date.now().toString(36)}`
const UID = `${P}-org`, UID_GONE = `${P}-org-gone`, UID_DEL = `${P}-org-del`
const MIN = 60_000, DAY = 24 * 60 * MIN

describeEmu('WP2 CP1 · notification durability (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let R: typeof import('@/lib/notifications/replay')
  const docs = new Set<string>()
  const track = (p: string) => { docs.add(p); return p }

  const payload = (over: Record<string, unknown> = {}) => ({
    category: 'settlement', type: 'SETTLEMENT_APPROVED', title: 'Payout approved', body: 'Your payout was approved.',
    severity: 'success', actionRequired: false, link: '/dashboard/finance/settlements', eventId: null, eventName: null, ...over,
  })
  const notifPath = (uid: string, id: string) => track(`users/${uid}/notifications/${id}`)
  const recPath = (id: string) => track(`notificationReplay/${id}`)

  async function deferInbox(uid: string, nid: string, over: Record<string, unknown> = {}, now = Date.now()) {
    recPath(R.inboxReplayId(uid, nid)); notifPath(uid, nid)
    expect(await R.deferInboxReplay({ workspaceUid: uid, notificationId: nid, item: payload(over) as never, permanent: false, errorCode: '14', now })).toBe(true)
    return R.inboxReplayId(uid, nid)
  }

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
    R = await import('@/lib/notifications/replay')
    await Promise.all([
      db.doc(track(`users/${UID}`)).set({ role: 'organizer', name: 'Org' }),
      db.doc(track(`users/${UID_DEL}`)).set({ role: 'organizer', name: 'Org being deleted' }),
      db.doc(track(`organizerDeletionJobs/orgdel_${UID_DEL}`)).set({ status: 'processing', organizerUid: UID_DEL }),
    ])
  }, 60_000)
  afterAll(async () => { await Promise.all([...docs].map(p => db.doc(p).delete().catch(() => {}))) })
  beforeEach(() => { h.sentry = [] })

  // ── claim / apply (organizer_inbox) ────────────────────────────────────────
  it('defers once, claims with a token + backoff, applies only with THAT token, keeping the intended time', async () => {
    const t0 = Date.now()
    const id = await deferInbox(UID, `${P}-n1`, {}, t0)
    expect(await R.deferInboxReplay({ workspaceUid: UID, notificationId: `${P}-n1`, item: payload() as never, permanent: false, errorCode: '14' })).toBe(true)
    const rec0 = (await db.doc(`notificationReplay/${id}`).get()).data()!
    expect(rec0).toMatchObject({ kind: 'organizer_inbox', status: 'pending', organizerUid: UID, attempts: 0, attemptToken: null })

    const c = await R.claimReplayTxn(id, { now: t0 + 1 })
    expect(c.outcome).toBe('claimed')
    const rec1 = (await db.doc(`notificationReplay/${id}`).get()).data()!
    expect(rec1.attempts).toBe(1)
    expect(rec1.nextAttemptAt.toMillis()).toBe(t0 + 1 + 10 * MIN)
    expect((await R.claimReplayTxn(id, { now: t0 + 2 })).outcome).toBe('not_due')

    expect(await R.applyReplayTxn(id, 'not-the-token', { now: t0 + 3 })).toBe('lost')
    expect((await db.doc(`users/${UID}/notifications/${P}-n1`).get()).exists).toBe(false)

    expect(await R.applyReplayTxn(id, (c as { token: string }).token, { now: t0 + 4 })).toBe('applied')
    const item = (await db.doc(`users/${UID}/notifications/${P}-n1`).get()).data()!
    expect(item).toMatchObject({ ...payload(), read: false })
    expect(item.createdAt.toMillis()).toBe(t0)
    expect((await db.doc(`notificationReplay/${id}`).get()).exists).toBe(false)
  }, 30_000)

  it('a newer claim rotates the token: the older claim\'s late apply writes nothing', async () => {
    const t0 = Date.now()
    const id = await deferInbox(UID, `${P}-n2`, {}, t0)
    const c1 = await R.claimReplayTxn(id, { now: t0 + 1 }) as { token: string }
    const c2 = await R.claimReplayTxn(id, { now: t0 + 1 + 11 * MIN }) as { token: string }
    expect(c2.token).not.toBe(c1.token)
    expect(await R.applyReplayTxn(id, c1.token)).toBe('lost')
    expect((await db.doc(`users/${UID}/notifications/${P}-n2`).get()).exists).toBe(false)
    expect(await R.applyReplayTxn(id, c2.token)).toBe('applied')
  }, 30_000)

  it('an existing item with EQUAL content completes the replay and keeps its read state', async () => {
    const id = await deferInbox(UID, `${P}-n3`)
    await db.doc(`users/${UID}/notifications/${P}-n3`).set({ ...payload(), read: true, createdAt: FS.Timestamp.now(), updatedAt: FS.Timestamp.now() })
    const c = await R.claimReplayTxn(id, { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(id, c.token)).toBe('already_present')
    expect((await db.doc(`users/${UID}/notifications/${P}-n3`).get()).get('read')).toBe(true)
    expect((await db.doc(`notificationReplay/${id}`).get()).exists).toBe(false)
  }, 30_000)

  it('an existing item with DIFFERENT content is never touched; the record parks as conflict until expiry', async () => {
    const id = await deferInbox(UID, `${P}-n4`)
    const original = { ...payload({ title: 'Original title' }), read: true }
    await db.doc(`users/${UID}/notifications/${P}-n4`).set(original)
    const now = Date.now() + 1
    const c = await R.claimReplayTxn(id, { now }) as { token: string }
    expect(await R.applyReplayTxn(id, c.token, { now })).toBe('conflict')
    expect((await db.doc(`users/${UID}/notifications/${P}-n4`).get()).data()).toEqual(original)
    const rec = (await db.doc(`notificationReplay/${id}`).get()).data()!
    expect(rec).toMatchObject({ status: 'conflict', attemptToken: null, reason: 'content_mismatch' })
    expect(rec.nextAttemptAt.toMillis()).toBe(rec.expiresAt.toMillis())
    expect(rec.expiresAt.toMillis()).toBe(now + 30 * DAY)
  }, 30_000)

  // ── deletion barrier ───────────────────────────────────────────────────────
  it('a running organizer deletion blocks the write: nothing is created, the record is removed', async () => {
    const id = await deferInbox(UID_DEL, `${P}-n5`)
    const c = await R.claimReplayTxn(id, { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(id, c.token)).toBe('organizer_deleted')
    expect((await db.doc(`users/${UID_DEL}/notifications/${P}-n5`).get()).exists).toBe(false)
    expect((await db.doc(`notificationReplay/${id}`).get()).exists).toBe(false)
  }, 30_000)

  it('a deleted organizer profile blocks the write too', async () => {
    const id = await deferInbox(UID_GONE, `${P}-n6`)
    const c = await R.claimReplayTxn(id, { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(id, c.token)).toBe('organizer_deleted')
    expect((await db.doc(`users/${UID_GONE}/notifications/${P}-n6`).get()).exists).toBe(false)
  }, 30_000)

  it('the barrier is re-read inside the apply: a deletion job created AFTER the claim still blocks it', async () => {
    const uid = `${P}-org-late`
    await db.doc(track(`users/${uid}`)).set({ role: 'organizer' })
    const id = await deferInbox(uid, `${P}-n7`)
    const c = await R.claimReplayTxn(id, { now: Date.now() + 1 }) as { token: string }
    await db.doc(track(`organizerDeletionJobs/orgdel_${uid}`)).set({ status: 'pending', organizerUid: uid })
    expect(await R.applyReplayTxn(id, c.token)).toBe('organizer_deleted')
    expect((await db.doc(`users/${uid}/notifications/${P}-n7`).get()).exists).toBe(false)
  }, 30_000)

  // ── limits, abandonment, expiry ────────────────────────────────────────────
  it('at the attempt limit the record parks as dead (token cleared, parked until expiry)', async () => {
    const id = await deferInbox(UID, `${P}-n8`)
    await db.doc(`notificationReplay/${id}`).update({ attempts: 8 })
    const now = Date.now() + 1
    expect((await R.claimReplayTxn(id, { now })).outcome).toBe('dead')
    const rec = (await db.doc(`notificationReplay/${id}`).get()).data()!
    expect(rec).toMatchObject({ status: 'dead', attemptToken: null, reason: 'attempts_exhausted' })
    expect(rec.nextAttemptAt.toMillis()).toBe(now + 30 * DAY)
  }, 30_000)

  it('an abandoned unit throws on entry and writes nothing', async () => {
    const id = await deferInbox(UID, `${P}-n9`)
    const before = (await db.doc(`notificationReplay/${id}`).get()).data()
    await expect(R.claimReplayTxn(id, { now: Date.now() + 1, signal: { abandoned: true } })).rejects.toBeInstanceOf(R.ReplayUnitAbandonedError)
    expect((await db.doc(`notificationReplay/${id}`).get()).data()).toEqual(before)
  }, 30_000)

  it('expiry deletes a parked record only once it is really due, and keeps everything else', async () => {
    const now = Date.now()
    const dead = await deferInbox(UID, `${P}-e1`)
    const live = await deferInbox(UID, `${P}-e2`)
    const past = FS.Timestamp.fromMillis(now - 1)
    await db.doc(`notificationReplay/${dead}`).update({ status: 'dead', expiresAt: past, nextAttemptAt: past })
    await db.doc(`notificationReplay/${live}`).update({ status: 'dead', expiresAt: FS.Timestamp.fromMillis(now + DAY), nextAttemptAt: FS.Timestamp.fromMillis(now + DAY) })
    expect(await R.expireReplayTxn(dead, { now })).toBe('deleted')
    expect(await R.expireReplayTxn(live, { now })).toBe('kept')
    expect((await db.doc(`notificationReplay/${live}`).get()).exists).toBe(true)
  }, 30_000)

  // ── admin_outbox ───────────────────────────────────────────────────────────
  const msg = (id: string, subject = 'Refund needs review') => ({
    id, audience: { kind: 'super_admins' as const }, subject, heading: 'Refund needs review', intro: 'A refund needs a human.',
    facts: [{ label: 'Registration', value: 'r-1' }], path: '/admin/finance', ctaLabel: 'Open Finance',
    adminKind: 'refund_attention' as const, metadata: { registrationId: 'r-1' },
  })
  it('admin_outbox: stages the message + feed item once; a repeat is already_present; different content conflicts', async () => {
    const oid = `${P}-attn1`
    track(`notificationOutbox/${oid}`); track(`adminNotifications/${oid}`); recPath(R.outboxReplayId(oid))
    expect(await R.deferOutboxReplay(msg(oid), '14')).toBe(true)
    let c = await R.claimReplayTxn(R.outboxReplayId(oid), { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(R.outboxReplayId(oid), c.token)).toBe('applied')
    expect((await db.doc(`notificationOutbox/${oid}`).get()).get('status')).toBe('pending')
    expect((await db.doc(`adminNotifications/${oid}`).get()).get('kind')).toBe('refund_attention')

    expect(await R.deferOutboxReplay(msg(oid), '14')).toBe(true)
    c = await R.claimReplayTxn(R.outboxReplayId(oid), { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(R.outboxReplayId(oid), c.token)).toBe('already_present')

    expect(await R.deferOutboxReplay(msg(oid, 'Something different'), '14')).toBe(true)
    c = await R.claimReplayTxn(R.outboxReplayId(oid), { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(R.outboxReplayId(oid), c.token)).toBe('conflict')
    expect((await db.doc(`notificationOutbox/${oid}`).get()).get('subject')).toBe('Refund needs review')
  }, 30_000)

  it('admin_outbox: a feed item without its message is a conflict, never an overwrite', async () => {
    const oid = `${P}-attn2`
    track(`notificationOutbox/${oid}`); recPath(R.outboxReplayId(oid))
    await db.doc(track(`adminNotifications/${oid}`)).set({ kind: 'refund_attention', title: 'x', body: 'y', href: null, metadata: {}, readBy: { a: true } })
    expect(await R.deferOutboxReplay(msg(oid), '14')).toBe(true)
    const c = await R.claimReplayTxn(R.outboxReplayId(oid), { now: Date.now() + 1 }) as { token: string }
    expect(await R.applyReplayTxn(R.outboxReplayId(oid), c.token)).toBe('conflict')
    expect((await db.doc(`notificationOutbox/${oid}`).get()).exists).toBe(false)
    expect((await db.doc(`adminNotifications/${oid}`).get()).get('readBy')).toEqual({ a: true })
  }, 30_000)

  // ── drain ──────────────────────────────────────────────────────────────────
  it('drainReplay applies due records, and starts nothing once the caller\'s budget is spent', async () => {
    const t0 = Date.now()
    await deferInbox(UID, `${P}-d1`, {}, t0)
    await deferInbox(UID, `${P}-d2`, {}, t0)
    const none = await R.drainReplay({ now: t0 + 1, limit: 500, fits: () => false })
    expect(none.deferred).toBe(true)
    expect(none.applied).toBe(0)
    const r = await R.drainReplay({ now: t0 + 1, limit: 500 })
    expect(r.applied).toBeGreaterThanOrEqual(2)
    for (const n of ['d1', 'd2']) expect((await db.doc(`users/${UID}/notifications/${P}-${n}`).get()).exists).toBe(true)
  }, 60_000)

  // ── conflict reports on the existing write paths ───────────────────────────
  it('writeNotification: equal repeat is silent; a different item under the id is reported and untouched', async () => {
    const { writeNotification } = await import('@/lib/notifications/inbox/write')
    const base = { workspaceUid: UID, category: 'settlement' as const, type: 'SETTLEMENT_PAID', title: 'Payout paid', body: 'b', dedupeId: `${P}-w1` }
    notifPath(UID, `${P}-w1`)
    expect(await writeNotification(base)).toBe(`${P}-w1`)
    await db.doc(`users/${UID}/notifications/${P}-w1`).update({ read: true })
    expect(await writeNotification(base)).toBe(`${P}-w1`)
    expect(h.sentry).toHaveLength(0)
    expect(await writeNotification({ ...base, title: 'Something else' })).toBe(`${P}-w1`)
    expect(h.sentry.map(s => s.ctx.scope)).toEqual(['notifications.durability.id_conflict'])
    expect((await db.doc(`users/${UID}/notifications/${P}-w1`).get()).data()).toMatchObject({ title: 'Payout paid', read: true })
  }, 30_000)

  it('writeAdminNotification and enqueueOutboxMessage report a different item under a taken id, and keep returning their usual values', async () => {
    const { writeAdminNotification } = await import('@/lib/notifications/adminInbox')
    const { enqueueOutboxMessage } = await import('@/lib/notifications/outbox')
    const fid = `${P}-f1`; track(`adminNotifications/${fid}`)
    const n = { dedupeId: fid, kind: 'service_purchase' as const, title: 't', body: 'b', href: null, metadata: { orderId: 'o' } }
    expect(await writeAdminNotification(n)).toBe(true)
    await db.doc(`adminNotifications/${fid}`).update({ 'readBy.adm': true })
    expect(await writeAdminNotification(n)).toBe(false)
    expect(h.sentry).toHaveLength(0)
    expect(await writeAdminNotification({ ...n, title: 'different' })).toBe(false)
    expect(h.sentry.map(s => s.ctx.scope)).toEqual(['notifications.durability.id_conflict'])
    expect((await db.doc(`adminNotifications/${fid}`).get()).get('readBy')).toEqual({ adm: true })

    h.sentry = []
    const oid = `${P}-q1`; track(`notificationOutbox/${oid}`); track(`adminNotifications/${oid}`)
    expect(await enqueueOutboxMessage(msg(oid))).toBe('queued')
    expect(await enqueueOutboxMessage(msg(oid))).toBe('duplicate')
    expect(h.sentry).toHaveLength(0)
    expect(await enqueueOutboxMessage(msg(oid, 'Different subject'))).toBe('duplicate')
    expect(h.sentry.map(s => s.ctx.scope)).toEqual(['notifications.durability.id_conflict'])
    expect((await db.doc(`notificationOutbox/${oid}`).get()).get('subject')).toBe('Refund needs review')
  }, 30_000)
})

// ─── CP3 · bounded execution layer ───────────────────────────────────────────
describeEmu('WP2 CP3 · bounded cron execution (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const P3 = `cp3${Date.now().toString(36)}`
  const docs = new Set<string>()
  const track = (p: string) => { docs.add(p); return p }
  const RUN_STATE = 'notificationReplay/_state_cron'
  const ALERT_STATE = 'operationsMetrics/_alertState'

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
  }, 60_000)
  afterAll(async () => { await Promise.all([...docs, RUN_STATE, ALERT_STATE].map(p => db.doc(p).delete().catch(() => {}))) })
  beforeEach(() => { h.sends = []; h.sendImpl = null; h.critical = []; h.sentry = [] })

  // ── run lease ───────────────────────────────────────────────────────────────
  it('run lease: exactly one of two concurrent acquisitions wins; order and rotation advance in the same commit', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    await db.doc(RUN_STATE).delete().catch(() => {})
    const now = Date.now()
    const [a, b] = await Promise.all([S.acquireRunLease(now), S.acquireRunLease(now)])
    expect([a.acquired, b.acquired].filter(Boolean)).toHaveLength(1)
    const won = (a.acquired ? a : b) as Extract<typeof a, { acquired: true }>
    expect(won).toMatchObject({ order: 'P2_FIRST', rotation: 0, fence: 1 })
    expect((await db.doc(RUN_STATE).get()).data()).toMatchObject({ nextOrder: 'P3_FIRST', p1Rotation: 1, fence: 1 })
    expect((await S.acquireRunLease(now + 1)).acquired).toBe(false)                  // live lease => overlap
    expect(await S.releaseRunLease('someone-else', won.fence)).toBe('not_ours')        // foreign release refused
    expect(await S.releaseRunLease(won.leaseId, won.fence)).toBe('released')
    const next = await S.acquireRunLease(now + 2)
    expect(next).toMatchObject({ acquired: true, order: 'P3_FIRST', rotation: 1, fence: 2 })
  }, 30_000)

  it('run lease: a crashed run (lease never released) is taken over after expiry, and its order flip already happened', async () => {
    const S = await import('@/lib/notifications/recoveryScheduler')
    await db.doc(RUN_STATE).delete().catch(() => {})
    const t = Date.now()
    const crashed = await S.acquireRunLease(t) as { acquired: true; order: string; fence: number; leaseId: string }
    expect((await S.acquireRunLease(t + S.RUN_LEASE_MS - 1)).acquired).toBe(false)
    const after = await S.acquireRunLease(t + S.RUN_LEASE_MS + 1) as { acquired: true; order: string; fence: number }
    expect(after.acquired).toBe(true)
    expect(after.order).not.toBe(crashed.order)
    expect(after.fence).toBe(crashed.fence + 1)
    expect(await S.releaseRunLease(crashed.leaseId, crashed.fence)).toBe('not_ours')  // the crashed run cannot clear it
  }, 30_000)

  // ── outbox deadline ─────────────────────────────────────────────────────────
  const adminMsg = (id: string) => ({
    id, audience: { kind: 'super_admins' as const }, subject: 'Payout request', heading: 'Payout request', intro: 'x',
    facts: [], path: '/admin/finance', ctaLabel: 'Open', adminKind: 'settlement_request' as const, metadata: {},
  })
  async function queued(id: string) {
    const { enqueueOutboxMessage } = await import('@/lib/notifications/outbox')
    track(`notificationOutbox/${id}`); track(`adminNotifications/${id}`)
    expect(await enqueueOutboxMessage(adminMsg(id) as never)).toBe('queued')
    return (await db.doc(`notificationOutbox/${id}`).get()).data()!
  }

  it('outbox: no message is started without time for a recipient worst case (nothing sent, nothing counted)', async () => {
    const { drainOutbox } = await import('@/lib/notifications/outbox')
    const id = `${P3}-o1`
    const before = await queued(id)
    const r = await drainOutbox(500, Date.now() + 1, Date.now() + 1_000)
    expect(r.stoppedAtDeadline).toBe(true)
    expect(h.sends).toHaveLength(0)
    const after = (await db.doc(`notificationOutbox/${id}`).get()).data()!
    expect(after).toMatchObject({ status: 'pending', attempts: 0 })
    expect(after.nextAttemptAt.toMillis()).toBe(before.nextAttemptAt.toMillis())
  }, 30_000)

  it('outbox: a recipient the deadline cannot fit is not started; the message is released UNCHANGED (no attempt, due time restored)', async () => {
    const { deliverOutboxMessage, OUTBOX_SEND_RESERVE_MS } = await import('@/lib/notifications/outbox')
    const id = `${P3}-o2`
    const before = await queued(id)
    h.sendImpl = async () => { await new Promise(r => setTimeout(r, 300)); return { success: true, messageId: 'ok' } }
    const deadlineAt = Date.now() + OUTBOX_SEND_RESERVE_MS + 150          // fits the first recipient, not the second
    expect(await deliverOutboxMessage(id, Date.now(), deadlineAt)).toBe('deferred')
    expect(h.sends.map(s => s.to)).toEqual(['admin-one@example.test'])
    expect(h.sends[0].deadlineAt).toBe(deadlineAt)                          // the engine got the deadline
    const d = (await db.doc(`notificationOutbox/${id}`).get()).data()!
    expect(d).toMatchObject({ status: 'pending', attempts: 0 })
    expect(Object.keys(d.delivered)).toHaveLength(1)
    expect(d.inflight ?? {}).toEqual({})
    expect(d.leaseId).toBeUndefined()
    expect(d.nextAttemptAt.toMillis()).toBe(before.nextAttemptAt.toMillis())
    // the next run delivers the rest, and never re-sends the delivered one
    h.sends = []; h.sendImpl = null
    expect(await deliverOutboxMessage(id, Date.now())).toBe('sent')
    expect(h.sends.map(s => s.to)).toEqual(['admin-two@example.test'])
  }, 30_000)

  it('outbox: an engine-level deferral (provider not called) clears the in-flight mark and counts no attempt', async () => {
    const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
    const id = `${P3}-o3`
    await queued(id)
    h.sendImpl = async () => ({ success: false, error: 'deferred_deadline', deferred: true })
    expect(await deliverOutboxMessage(id, Date.now(), Date.now() + 60_000)).toBe('deferred')
    const d = (await db.doc(`notificationOutbox/${id}`).get()).data()!
    expect(d).toMatchObject({ status: 'pending', attempts: 0 })
    expect(d.delivered ?? {}).toEqual({})
    expect(d.skipped ?? {}).toEqual({})
    expect(d.inflight ?? {}).toEqual({})
  }, 30_000)

  it('outbox: a definite rejection still counts an attempt (retry later); an ambiguous one is never re-sent', async () => {
    const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
    const id = `${P3}-o4`
    await queued(id)
    h.sendImpl = async to => (to.startsWith('admin-one') ? { success: false, error: 'rejected' } : { success: false, deliveryUnknown: true, error: 'timeout' })
    expect(await deliverOutboxMessage(id, Date.now(), Date.now() + 120_000)).toBe('retry')
    const d = (await db.doc(`notificationOutbox/${id}`).get()).data()!
    expect(d.attempts).toBe(1)
    expect(Object.values(d.skipped)).toEqual(['unconfirmed'])
    h.sends = []; h.sendImpl = null
    await db.doc(`notificationOutbox/${id}`).update({ nextAttemptAt: FS.Timestamp.fromMillis(Date.now() - 1) })
    await deliverOutboxMessage(id, Date.now())
    expect(h.sends.map(s => s.to)).toEqual(['admin-one@example.test'])     // the ambiguous recipient is never re-sent
  }, 30_000)

  it('durable enqueue: an enqueue that keeps failing goes to the replay queue instead of being lost', async () => {
    const { enqueueOutboxDurably } = await import('@/lib/notifications/outbox')
    const bad = `${P3} invalid id`                                          // refused by the id check => 'failed'
    track(`notificationReplay/outbox_${bad}`)
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await enqueueOutboxDurably(adminMsg(bad) as never)).toBe('deferred')
    err.mockRestore()
    const rec = (await db.collection('notificationReplay').where('lastErrorCode', '==', 'enqueue_failed').get()).docs
      .filter(d => JSON.stringify(d.data()).includes(bad))
    rec.forEach(d => track(`notificationReplay/${d.id}`))
    expect(rec).toHaveLength(1)
    expect(rec[0].data()).toMatchObject({ status: 'pending' })
  }, 30_000)

  // ── critical alerts ─────────────────────────────────────────────────────────
  it('alerts: too little time => the claim is released BEFORE any channel is called; the next run delivers', async () => {
    const { deliverCriticalAlerts } = await import('@/lib/operations/alertDelivery')
    await db.doc(ALERT_STATE).delete().catch(() => {})
    h.critical = [{ id: `${P3}-crit`, severity: 'critical', message: 'x' }]
    const short = await deliverCriticalAlerts(Date.now(), Date.now() + 1_000)
    expect(short.reason).toBe('deferred')
    expect(h.sends).toHaveLength(0)
    expect((await db.doc(ALERT_STATE).get()).get('claim')).toBeUndefined()
    const ok = await deliverCriticalAlerts(Date.now(), Date.now() + 55_000)
    expect(ok.reason).toBe('sent')
    expect(h.sends.map(s => s.to)).toEqual(['admin@registerdesk.com'])   // RD-NOTIFY-ADMIN-01 — the one admin inbox
    expect(h.sends[0].deadlineAt).toBeGreaterThan(Date.now())
  }, 30_000)

  // ── the route ───────────────────────────────────────────────────────────────
  it('route: a live lease => 200 overlap with nothing done; successive runs alternate P2/P3', async () => {
    const { GET } = await import('@/app/api/cron/ops-alerts/route')
    const { NextRequest } = await import('next/server')
    const call = async () => { const r = await GET(new NextRequest('http://localhost/api/cron/ops-alerts')); return { status: r.status, body: await r.json() as Record<string, unknown> } }
    await db.doc(RUN_STATE).set({ leaseId: 'other', leaseUntil: FS.Timestamp.fromMillis(Date.now() + 60_000), fence: 7 })
    expect(await call()).toEqual({ status: 200, body: { skipped: 'overlap' } })
    await db.doc(RUN_STATE).delete()
    const r1 = await call(), r2 = await call()
    expect(r1.status).toBe(200); expect(r2.status).toBe(200)
    expect([r1.body.order, r2.body.order]).toEqual(['P2_FIRST', 'P3_FIRST'])
    expect(r1.body).toHaveProperty('outbox'); expect(r1.body).toHaveProperty('recovery')
    expect((await db.doc(RUN_STATE).get()).get('leaseId')).toBeUndefined()   // released after each run
  }, 60_000)
})

// ─── CP4 · service-purchase admin email through the outbox ───────────────────
describeEmu('WP2 CP4 · purchase S1–S3 and source-keyed outbox delivery (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  const P4 = `cp4${Date.now().toString(36)}`
  let n = 0
  const SOURCES = [
    { key: 'support', email: 'support@example.test' },
    { key: 'uid_sa1', email: 'sa-one@example.test' },
    { key: 'uid_sa2', email: 'sa-two@example.test' },
  ]
  const ADMIN = 'SERVICE_PURCHASE_ADMIN'
  /** the admin purchase emails sent for ONE order (other cases may leave due messages that a drain also delivers) */
  const adminSends = (orderId?: string) => h.sends.filter(s => s.type === ADMIN && (!orderId || s.payload?.orderId === orderId)).map(s => s.to)

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
  }, 60_000)
  beforeEach(() => { h.sends = []; h.sendImpl = null; h.sentry = []; h.sources = SOURCES.map(s => ({ ...s })) })

  async function paidOrder(extra: Record<string, unknown> = {}) {
    const tag = `${P4}-${++n}`
    const uid = `${tag}-org`, orderId = `lic_${tag.replace(/[^A-Za-z0-9_-]/g, '_')}`
    await db.doc(`users/${uid}`).set({ uid, name: 'Org Name', email: `${tag}@org.example.test` })
    await db.doc(`licenseOrders/${orderId}`).set({
      status: 'paid', organizerUid: uid, eventId: `${tag}-draft`, amountPaise: 17_700, razorpayPaymentId: `pay_${n}`,
      paidAt: FS.Timestamp.now(),
      capacityChange: { operation: 'activation', capacity: 200, previousCapacity: 0, basePaise: 15_000, gstPaise: 2_700, totalPaise: 17_700 },
      ...extra,
    })
    return { orderId, uid }
  }
  const sp = () => import('@/lib/notifications/servicePurchase')
  const ob = () => import('@/lib/notifications/outbox')
  const adminId = (o: string) => `svc-purchase-admin_${o}`
  const doc = async (p: string) => (await db.doc(p).get()).data()

  it('live path: S1 notice, S2 feed item, S3 claim v2 + ONE private outbox message; nothing sent inline', async () => {
    const { orderId } = await paidOrder()
    expect(await (await sp()).notifyServicePurchase(orderId)).toBe('sent')
    expect(h.sends).toHaveLength(0)                                                       // no inline email
    expect(await doc(`notificationOutbox/svc_purchase_${orderId}`)).toBeDefined()         // S1
    expect(await doc(`adminNotifications/purchase-${orderId}`)).toMatchObject({ kind: 'service_purchase' })   // S2
    expect(await doc(`purchaseNotifications/${orderId}`)).toMatchObject({
      status: 'queued_outbox', schemaVersion: 2, outboxId: adminId(orderId), organizerNoticeId: `svc_purchase_${orderId}`, errors: [],
    })
    const m = (await doc(`notificationOutbox/${adminId(orderId)}`))!
    expect(m).toMatchObject({ status: 'pending', attempts: 0, template: 'service_purchase_admin', templateRef: { orderId }, recipientKeying: 'source', feedMirror: false })
    expect(JSON.stringify(m)).not.toMatch(/@/)
    expect(await doc(`adminNotifications/${adminId(orderId)}`)).toBeUndefined()            // no second feed entry
  }, 30_000)

  it('delivery: one email per source, keyed `support` / `uid_*`, rendered from the order; the record holds no address', async () => {
    const { orderId, uid } = await paidOrder()
    await (await sp()).notifyServicePurchase(orderId)
    expect(await (await ob()).deliverOutboxMessage(adminId(orderId))).toBe('sent')
    expect(adminSends()).toEqual(SOURCES.map(s => s.email))
    const p = h.sends.find(s => s.type === ADMIN)!
    expect(p.payload).toMatchObject({ orderId, organizerUid: uid, organizerName: 'Org Name', amountPaise: 17_700, paymentId: `pay_${n}` })
    const m = (await doc(`notificationOutbox/${adminId(orderId)}`))!
    expect(Object.keys(m.delivered).sort()).toEqual(['support', 'uid_sa1', 'uid_sa2'])
    expect(JSON.stringify(m)).not.toMatch(/@/)
    // a repeat delivery (cron after the after() run) sends nothing
    h.sends = []
    expect(await (await ob()).deliverOutboxMessage(adminId(orderId))).toBe('done')
    expect(h.sends).toHaveLength(0)
  }, 30_000)

  it('three concurrent triggers: exactly one claim, one message, one email per recipient', async () => {
    const { orderId } = await paidOrder()
    const r = await Promise.all([1, 2, 3].map(async () => (await sp()).notifyServicePurchase(orderId)))
    expect(r.filter(x => x === 'sent')).toHaveLength(1)
    expect(r.filter(x => x === 'duplicate')).toHaveLength(2)
    const { drainOutbox } = await ob()
    await drainOutbox(500); await drainOutbox(500)
    expect(adminSends(orderId)).toEqual(SOURCES.map(s => s.email))
    expect(await (await sp()).notifyServicePurchase(orderId)).toBe('duplicate')
    await drainOutbox(500)
    expect(adminSends(orderId)).toHaveLength(3)
  }, 60_000)

  it('legacy claims are honoured: never enqueued, never re-sent', async () => {
    const { notifyServicePurchase } = await sp()
    const veryOld = await paidOrder()                                                      // no organizerNoticeId
    await db.doc(`purchaseNotifications/${veryOld.orderId}`).set({ orderId: veryOld.orderId, status: 'sent' })
    expect(await notifyServicePurchase(veryOld.orderId)).toBe('duplicate')
    expect(await doc(`notificationOutbox/svc_purchase_${veryOld.orderId}`)).toBeUndefined()
    for (const status of ['sending', 'failed', 'sent']) {                                   // direct-send era, with a notice id
      const o = await paidOrder()
      await db.doc(`purchaseNotifications/${o.orderId}`).set({ orderId: o.orderId, status, organizerNoticeId: `svc_purchase_${o.orderId}`, errors: ['admin x: not sent'] })
      expect(await notifyServicePurchase(o.orderId)).toBe('duplicate')
      expect(await doc(`notificationOutbox/${adminId(o.orderId)}`)).toBeUndefined()
      expect((await doc(`purchaseNotifications/${o.orderId}`))!.status).toBe(status)          // untouched
    }
    expect(h.sends).toHaveLength(0)
  }, 60_000)

  it('crash points: before S3 the email is still owed (a re-run enqueues it once); after S3 the cron delivers it', async () => {
    const { notifyServicePurchase } = await sp()
    const { drainOutbox, deliverOutboxMessage } = await ob()
    // A — crashed after S1/S2, before S3: no claim, no message → the next trigger enqueues (first and only attempt)
    const a = await paidOrder()
    await notifyServicePurchase(a.orderId)
    await db.doc(`purchaseNotifications/${a.orderId}`).delete()
    await db.doc(`notificationOutbox/${adminId(a.orderId)}`).delete()
    expect(await notifyServicePurchase(a.orderId)).toBe('sent')
    expect((await doc(`notificationOutbox/${adminId(a.orderId)}`))!.status).toBe('pending')
    // B — crashed after S3 commit (after() never ran): the cron drain delivers it
    await drainOutbox(500)
    expect(adminSends(a.orderId)).toEqual(SOURCES.map(s => s.email))
    // C — killed mid-send (a recipient left in flight): settled 'unconfirmed', never re-sent
    h.sends = []
    const c = await paidOrder()
    await notifyServicePurchase(c.orderId)
    await db.doc(`notificationOutbox/${adminId(c.orderId)}`).update({
      status: 'sending', leaseId: 'dead', leaseUntil: FS.Timestamp.fromMillis(Date.now() - 1), 'inflight.support': 'dead',
    })
    expect(await deliverOutboxMessage(adminId(c.orderId))).toBe('unconfirmed')
    expect(adminSends()).toEqual(['sa-one@example.test', 'sa-two@example.test'])
    const m = (await doc(`notificationOutbox/${adminId(c.orderId)}`))!
    expect(m.skipped).toEqual({ support: 'unconfirmed' })
    expect(m.lastError).toContain('support: no definite answer')
    expect(m.lastError).not.toMatch(/@/)
  }, 60_000)

  it('an ambiguous outcome is final (unconfirmed, never re-sent); a definite rejection retries; reasons are scrubbed', async () => {
    const { orderId } = await paidOrder()
    await (await sp()).notifyServicePurchase(orderId)
    const { deliverOutboxMessage } = await ob()
    h.sendImpl = async to => (to === 'sa-one@example.test' ? { success: false, deliveryUnknown: true, error: 'timeout' }
      : to === 'sa-two@example.test' ? { success: false, error: 'rejected: mailbox sa-two@example.test unavailable' } : { success: true, messageId: 'x' })
    expect(await deliverOutboxMessage(adminId(orderId))).toBe('retry')
    let m = (await doc(`notificationOutbox/${adminId(orderId)}`))!
    expect(m).toMatchObject({ attempts: 1, delivered: { support: true }, skipped: { uid_sa1: 'unconfirmed' } })
    expect(m.lastError).toBe('uid_sa2: rejected: mailbox [address] unavailable')
    h.sends = []; h.sendImpl = null
    await db.doc(`notificationOutbox/${adminId(orderId)}`).update({ nextAttemptAt: FS.Timestamp.fromMillis(Date.now() - 1) })
    expect(await deliverOutboxMessage(adminId(orderId))).toBe('unconfirmed')
    expect(adminSends()).toEqual(['sa-two@example.test'])                                    // only the definite rejection
    m = (await doc(`notificationOutbox/${adminId(orderId)}`))!
    expect(m.lastError).toBe('uid_sa1: no definite answer from the email provider (not re-sent)')
    expect(JSON.stringify(m)).not.toMatch(/@/)
  }, 30_000)

  it('an order that is no longer paid at delivery: the message settles skipped, nothing sent', async () => {
    const { orderId } = await paidOrder()
    await (await sp()).notifyServicePurchase(orderId)
    await db.doc(`licenseOrders/${orderId}`).update({ status: 'refunded' })
    expect(await (await ob()).deliverOutboxMessage(adminId(orderId))).toBe('skipped')
    expect(h.sends).toHaveLength(0)
    expect(await doc(`notificationOutbox/${adminId(orderId)}`)).toMatchObject({ status: 'skipped', skipReason: 'order_not_paid' })
  }, 30_000)

  it('more than two recipients across deadline-limited runs: each run starts only what fits; every source exactly once', async () => {
    h.sources = [...SOURCES, { key: 'uid_sa3', email: 'sa-three@example.test' }, { key: 'uid_sa4', email: 'sa-four@example.test' }]
    const { orderId } = await paidOrder()
    await (await sp()).notifyServicePurchase(orderId)
    const { deliverOutboxMessage, OUTBOX_SEND_RESERVE_MS } = await ob()
    // each run has time to START one send (0.6 s margin), never a second: a send takes longer than the margin
    h.sendImpl = async () => { await new Promise(r => setTimeout(r, 900)); return { success: true, messageId: 'ok' } }
    const outcomes: string[] = []
    for (let run = 0; run < 20 && adminSends(orderId).length < 5; run++) {
      outcomes.push(await deliverOutboxMessage(adminId(orderId), Date.now(), Date.now() + OUTBOX_SEND_RESERVE_MS + 600))
    }
    expect(adminSends(orderId)).toEqual(h.sources.map(s => s.email))
    expect(outcomes.length).toBeGreaterThan(1)                                 // in order, once each
    expect(outcomes.slice(0, -1).every(o => o === 'deferred')).toBe(true)
    expect(outcomes[outcomes.length - 1]).toBe('sent')
    const m = (await doc(`notificationOutbox/${adminId(orderId)}`))!
    expect(m.attempts).toBe(0)                                                               // deferrals count no attempt
    expect(Object.keys(m.delivered)).toHaveLength(5)
  }, 60_000)

  it('a changed admin list between attempts: delivered sources are not re-sent; a new source is reached; a removed one is not', async () => {
    const { orderId } = await paidOrder()
    await (await sp()).notifyServicePurchase(orderId)
    const { deliverOutboxMessage } = await ob()
    h.sendImpl = async to => (to === 'sa-two@example.test' ? { success: false, error: 'rejected' } : { success: true, messageId: 'ok' })
    expect(await deliverOutboxMessage(adminId(orderId))).toBe('retry')
    h.sends = []; h.sendImpl = null
    h.sources = [SOURCES[0], { key: 'uid_sa9', email: 'sa-nine@example.test' }]               // sa1, sa2 removed; sa9 added
    await db.doc(`notificationOutbox/${adminId(orderId)}`).update({ nextAttemptAt: FS.Timestamp.fromMillis(Date.now() - 1) })
    expect(await deliverOutboxMessage(adminId(orderId))).toBe('sent')
    expect(adminSends()).toEqual(['sa-nine@example.test'])
  }, 30_000)
})

// ─── CP5 · purchase reconciliation, quarantine, replay tombstone, sweep, legacy pass, R1 ─────────────────────
describeEmu('WP2 CP5 · purchase recovery (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let PR: typeof import('@/lib/notifications/purchaseRecovery')
  const P5 = `cp5${Date.now().toString(36)}`
  let n = 0
  const MIN = 60_000
  const RECON = 'notificationReplay/_state_purchaseReconcile'
  const SWEEP = 'notificationReplay/_state_staleClaimSweep'
  const doc = async (p: string) => (await db.doc(p).get()).data()
  const exists = async (p: string) => (await db.doc(p).get()).exists

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
    PR = await import('@/lib/notifications/purchaseRecovery')
  }, 60_000)
  beforeEach(async () => {
    h.sends = []; h.sendImpl = null; h.sentry = []
    h.sources = [{ key: 'support', email: 'support@example.test' }]
    await Promise.all([db.doc(RECON).delete(), db.doc(SWEEP).delete()])
  })

  async function order(o: { paidAgoMs?: number; status?: string } = {}) {
    const tag = `${P5}-${++n}`
    const uid = `${tag}-org`, orderId = `lic_${tag}`
    await db.doc(`users/${uid}`).set({ uid, name: 'Org', email: `${tag}@org.example.test` })
    await db.doc(`licenseOrders/${orderId}`).set({
      status: o.status ?? 'paid', organizerUid: uid, eventId: `${tag}-draft`, amountPaise: 11_800, razorpayPaymentId: `pay_${n}`,
      paidAt: FS.Timestamp.fromMillis(Date.now() - (o.paidAgoMs ?? 20 * MIN)),
      capacityChange: { operation: 'activation', capacity: 100, previousCapacity: 0, basePaise: 10_000, gstPaise: 1_800, totalPaise: 11_800 },
    })
    return orderId
  }
  const reconcileRun = async () => {
    const { runP1 } = await import('@/lib/notifications/recoveryScheduler')
    const op = PR.reconcileOp(Date.now())
    const report = await runP1([op], 0, Date.now() + 12_000)
    return { report: report.reconcile, outcomes: op.outcomes }
  }
  const sweepRun = async () => {
    const { runP1 } = await import('@/lib/notifications/recoveryScheduler')
    const op = PR.sweepOp(Date.now())
    const report = await runP1([op], 0, Date.now() + 12_000)
    return { report: report.sweep, outcomes: op.outcomes }
  }
  const pieces = async (o: string) => ({
    claim: await doc(`purchaseNotifications/${o}`),
    notice: await exists(`notificationOutbox/svc_purchase_${o}`),
    item: await exists(`adminNotifications/purchase-${o}`),
    adminMsg: await exists(`notificationOutbox/svc-purchase-admin_${o}`),
    reviewItem: await exists(`adminNotifications/purchase-review-${o}`),
  })

  it('reconciliation repairs a purchase that crashed before any write: S1, S2, claim v2 + admin message; nothing sent', async () => {
    const o = await order()
    const run = await reconcileRun()
    expect(run.report).toMatchObject({ tainted: false, done: true })
    const p = await pieces(o)
    expect(p).toMatchObject({ notice: true, item: true, adminMsg: true, reviewItem: false })
    expect(p.claim).toMatchObject({ status: 'queued_outbox', schemaVersion: 2, recoveredBy: 'reconcile', outboxId: `svc-purchase-admin_${o}` })
    expect(h.sends).toHaveLength(0)
    const st = (await doc(RECON))!
    expect(st.cursor.id >= o || st.cursor.paidAt.toMillis() >= Date.now() - 25 * MIN).toBe(true)
    expect(st.leaseUntil).toBeUndefined()                                    // released
    // a second walk from the start writes nothing new
    await db.doc(RECON).delete()
    const again = await reconcileRun()
    expect(again.outcomes.repaired ?? 0).toBe(0)
  }, 60_000)

  it('legacy claims: never re-sent; an uncertain one gets ONE review marker + feed item; missing pieces are filled', async () => {
    const sending = await order(), legacySent = await order(), v2NoMsg = await order(), unpaid = await order({ status: 'created' })
    await db.doc(`purchaseNotifications/${sending}`).set({ orderId: sending, status: 'sending', organizerNoticeId: `svc_purchase_${sending}`, createdAt: FS.Timestamp.now() })
    await db.doc(`purchaseNotifications/${legacySent}`).set({ orderId: legacySent, status: 'sent', errors: [], sent: { admins: 1 } })   // very old: no notice id
    await db.doc(`purchaseNotifications/${v2NoMsg}`).set({ orderId: v2NoMsg, status: 'queued_outbox', schemaVersion: 2, organizerNoticeId: `svc_purchase_${v2NoMsg}` })
    await reconcileRun()
    const a = await pieces(sending)
    expect(a).toMatchObject({ notice: true, item: true, adminMsg: false, reviewItem: true })
    expect(a.claim!.status).toBe('sending')                                   // the legacy status is never rewritten
    expect(a.claim!.review).toMatchObject({ state: 'needs_review', reason: 'legacy_sending', adminErrorCount: 0 })
    const b = await pieces(legacySent)
    expect(b).toMatchObject({ notice: false, item: true, adminMsg: false, reviewItem: false })   // organizer was emailed directly
    expect(b.claim!.review).toBeUndefined()
    const c = await pieces(v2NoMsg)
    expect(c).toMatchObject({ adminMsg: true, notice: true, item: true })     // provably never attempted → enqueued
    expect(await pieces(unpaid)).toMatchObject({ claim: undefined, notice: false, item: false, adminMsg: false })
    // a second walk: the marker is written once (detectedAt unchanged), nothing is enqueued for the legacy claim
    const detected = a.claim!.review.detectedAt.toMillis()
    await db.doc(RECON).delete()
    await reconcileRun()
    expect((await doc(`purchaseNotifications/${sending}`))!.review.detectedAt.toMillis()).toBe(detected)
    expect(await exists(`notificationOutbox/svc-purchase-admin_${sending}`)).toBe(false)
    expect(h.sends).toHaveLength(0)
  }, 60_000)

  it('ownership and fencing: a replay record owns the order (repair writes nothing); a stale fence writes nothing', async () => {
    const owned = await order(), other = await order()
    const l = await PR.acquireOpLease(PR.RECONCILE_STATE_ID) as { acquired: true; fence: number }
    await db.doc(`notificationReplay/purchase_${owned}`).set({ kind: 'service_purchase', orderId: owned, status: 'pending', nextAttemptAt: FS.Timestamp.fromMillis(Date.now() + 60 * MIN), expiresAt: FS.Timestamp.fromMillis(Date.now() + 60 * MIN) })
    expect(await PR.repairOrderTxn(owned, l.fence)).toBe('replay_owned')
    expect(await pieces(owned)).toMatchObject({ claim: undefined, item: false, adminMsg: false })
    expect(await PR.repairOrderTxn(other, l.fence - 1)).toBe('fenced')
    expect(await pieces(other)).toMatchObject({ claim: undefined, item: false })
    await db.doc(`notificationReplay/purchase_${owned}`).delete()
  }, 30_000)

  it('quarantine: the 3rd stuck count moves the order to the replay queue in the SAME commit as the cursor; then repair aborts', async () => {
    const x = await order()
    const l = await PR.acquireOpLease(PR.RECONCILE_STATE_ID) as { acquired: true; fence: number }
    const start = { paidAt: PR.RECONCILE_EPOCH, id: '' }
    const at = { paidAt: (await doc(`licenseOrders/${x}`))!.paidAt, id: x }
    for (const expected of ['counted', 'counted']) {
      expect(await PR.recordReconcileStuckTxn({ fence: l.fence, expected: start, prev: start, at, quarantineNow: false })).toBe(expected)
      expect(await exists(`notificationReplay/purchase_${x}`)).toBe(false)
    }
    expect((await doc(RECON))!.stuck).toMatchObject({ count: 2 })
    expect(await PR.recordReconcileStuckTxn({ fence: l.fence, expected: start, prev: start, at, quarantineNow: false })).toBe('quarantined')
    expect(await doc(`notificationReplay/purchase_${x}`)).toMatchObject({ kind: 'service_purchase', orderId: x, status: 'pending', reason: 'unit_timeout' })
    const st = (await doc(RECON))!
    expect(st.cursor.id).toBe(x); expect(st.stuck).toBeNull()
    expect(await PR.repairOrderTxn(x, l.fence)).toBe('replay_owned')          // a late repair can no longer act
    // a stale counter write (wrong expected cursor) is refused
    expect(await PR.recordReconcileStuckTxn({ fence: l.fence, expected: start, prev: start, at, quarantineNow: false })).toBe('aborted')
  }, 60_000)

  it('repair first, then quarantine: the order is handled, so the quarantine only passes it (no replay record)', async () => {
    const x = await order()
    const l = await PR.acquireOpLease(PR.RECONCILE_STATE_ID) as { acquired: true; fence: number }
    const start = { paidAt: PR.RECONCILE_EPOCH, id: '' }
    expect(await PR.repairOrderTxn(x, l.fence)).toBe('repaired')
    const at = { paidAt: (await doc(`licenseOrders/${x}`))!.paidAt, id: x }
    expect(await PR.recordReconcileStuckTxn({ fence: l.fence, expected: start, prev: start, at, quarantineNow: true })).toBe('passed_handled')
    expect(await exists(`notificationReplay/purchase_${x}`)).toBe(false)
  }, 30_000)

  it('replay apply: the quarantined order is repaired by the replay path and kept as a tombstone 30 days AFTER completion', async () => {
    const { processReplayRecord, expireReplayTxn, REPLAY_RETENTION_MS } = await import('@/lib/notifications/replay')
    const x = await order()
    const l = await PR.acquireOpLease(PR.RECONCILE_STATE_ID) as { acquired: true; fence: number }
    const start = { paidAt: PR.RECONCILE_EPOCH, id: '' }
    const at = { paidAt: (await doc(`licenseOrders/${x}`))!.paidAt, id: x }
    await PR.recordReconcileStuckTxn({ fence: l.fence, expected: start, prev: start, at, quarantineNow: true })
    const id = `purchase_${x}`
    const now = Date.now()
    expect(await processReplayRecord(id, (await doc(`notificationReplay/${id}`))!, { now })).toBe('applied')
    const rec = (await doc(`notificationReplay/${id}`))!
    expect(rec).toMatchObject({ status: 'done', attemptToken: null })
    expect(rec.completedAt.toMillis()).toBe(now)
    expect(rec.expiresAt.toMillis()).toBe(now + REPLAY_RETENTION_MS)
    expect(rec.nextAttemptAt.toMillis()).toBe(rec.expiresAt.toMillis())
    expect(await pieces(x)).toMatchObject({ notice: true, item: true, adminMsg: true, claim: expect.objectContaining({ recoveredBy: 'replay', schemaVersion: 2 }) })
    expect(await PR.repairOrderTxn(x, l.fence)).toBe('replay_owned')          // the tombstone still owns the order
    expect(await expireReplayTxn(id, { now: now + REPLAY_RETENTION_MS - 1 })).toBe('kept')
    expect(await expireReplayTxn(id, { now: now + REPLAY_RETENTION_MS })).toBe('deleted')
    expect(h.sends).toHaveLength(0)
  }, 60_000)

  it('sweep: a stale legacy `sending` claim becomes interrupted + review; young, v2 and same-run-skipped claims are untouched', async () => {
    const old = `${P5}-sw-old`, young = `${P5}-sw-young`, v2 = `${P5}-sw-v2`
    await db.doc(`purchaseNotifications/${old}`).set({ orderId: old, status: 'sending', organizerNoticeId: 'n', createdAt: FS.Timestamp.fromMillis(Date.now() - 40 * MIN) })
    await db.doc(`purchaseNotifications/${young}`).set({ orderId: young, status: 'sending', organizerNoticeId: 'n', createdAt: FS.Timestamp.fromMillis(Date.now() - 5 * MIN) })
    await db.doc(`purchaseNotifications/${v2}`).set({ orderId: v2, status: 'sending', schemaVersion: 2, createdAt: FS.Timestamp.fromMillis(Date.now() - 40 * MIN) })
    const run = await sweepRun()
    expect(run.report.tainted).toBe(false)
    expect(await doc(`purchaseNotifications/${old}`)).toMatchObject({ status: 'interrupted', recipientStateUnknown: true, review: { state: 'needs_review', reason: 'interrupted' } })
    expect(await exists(`adminNotifications/purchase-review-${old}`)).toBe(true)
    expect((await doc(`purchaseNotifications/${young}`))!.status).toBe('sending')
    expect((await doc(`purchaseNotifications/${v2}`))!.status).toBe('sending')
    const st = (await doc(SWEEP))!
    expect(st).toMatchObject({ cursor: '', lapsCompleted: 1 })
    expect(st.leaseUntil).toBeUndefined()
    // a transition left over from the run that SKIPPED the claim (sweepSkipFence) aborts
    const skipped = `${P5}-sw-skip`
    const l = await PR.acquireOpLease(PR.SWEEP_STATE_ID) as { acquired: true; fence: number }
    await db.doc(`purchaseNotifications/${skipped}`).set({ orderId: skipped, status: 'sending', createdAt: FS.Timestamp.fromMillis(Date.now() - 40 * MIN), sweepSkipFence: l.fence })
    expect(await PR.transitionClaimTxn(skipped, l.fence)).toBe('not_eligible')
    expect(await PR.transitionClaimTxn(skipped, l.fence - 1)).toBe('fenced')
    expect((await doc(`purchaseNotifications/${skipped}`))!.status).toBe('sending')
    expect(h.sends).toHaveLength(0)
  }, 60_000)

  it('sweep stuck counter: the 3rd count skips the claim for this lap (sweepSkipFence) — it stays `sending`, revisited next lap', async () => {
    const c = `${P5}-stuck`
    await db.doc(`purchaseNotifications/${c}`).set({ orderId: c, status: 'sending', createdAt: FS.Timestamp.fromMillis(Date.now() - 40 * MIN) })
    const l = await PR.acquireOpLease(PR.SWEEP_STATE_ID) as { acquired: true; fence: number }
    expect(await PR.recordSweepStuckTxn({ pass: 'stale', fence: l.fence, expected: '', prev: '', at: c })).toBe('counted')
    expect(await PR.recordSweepStuckTxn({ pass: 'stale', fence: l.fence, expected: '', prev: '', at: c })).toBe('counted')
    expect(await PR.recordSweepStuckTxn({ pass: 'stale', fence: l.fence, expected: '', prev: '', at: c })).toBe('skipped')
    expect(await doc(`purchaseNotifications/${c}`)).toMatchObject({ status: 'sending', sweepSkipFence: l.fence })
    expect(await doc(SWEEP)).toMatchObject({ cursor: c, stuck: null, stuckSkipped: 1 })
    expect(await PR.transitionClaimTxn(c, l.fence)).toBe('not_eligible')       // same run: refused
    await PR.releaseOpLease(PR.SWEEP_STATE_ID, l.fence)
    const next = await PR.acquireOpLease(PR.SWEEP_STATE_ID) as { acquired: true; fence: number }
    expect(await PR.transitionClaimTxn(c, next.fence)).toBe('interrupted')     // a later run handles it
  }, 60_000)

  it('legacy failed-claim pass: one lap, claims created before the epoch only, each re-checked in its transaction', async () => {
    const before = FS.Timestamp.fromDate(new Date(PR.RECONCILE_EPOCH.toMillis() - 7 * 24 * 60 * MIN))
    const amb = `${P5}-f-amb`, settled = `${P5}-f-ok`, zero = `${P5}-f-zero`, after = `${P5}-f-after`, v2 = `${P5}-f-v2`
    await db.doc(`purchaseNotifications/${amb}`).set({ orderId: amb, status: 'failed', createdAt: before, errors: ['admin ops@example.test: not sent'], sent: { admins: 2 } })
    await db.doc(`purchaseNotifications/${settled}`).set({ orderId: settled, status: 'failed', createdAt: before, errors: ['inbox: down'], sent: { admins: 1 } })
    await db.doc(`purchaseNotifications/${zero}`).set({ orderId: zero, status: 'failed', createdAt: before, errors: ['inbox: down'], sent: { admins: 0 } })
    await db.doc(`purchaseNotifications/${after}`).set({ orderId: after, status: 'failed', createdAt: FS.Timestamp.now(), errors: ['admin x: not sent'], sent: { admins: 1 } })
    await db.doc(`purchaseNotifications/${v2}`).set({ orderId: v2, status: 'failed', schemaVersion: 2, createdAt: before, errors: [] })
    await db.doc(SWEEP).set({ legacyQuietAfter: FS.Timestamp.fromMillis(Date.now() - 1) })   // the deploy wait is over
    await sweepRun()
    const a = (await doc(`purchaseNotifications/${amb}`))!
    expect(a.review).toMatchObject({ state: 'needs_review', reason: 'legacy_failed_ambiguous', adminErrorCount: 1 })
    expect(a.reviewClassifiedAt).toBeDefined()
    expect(JSON.stringify((await doc(`adminNotifications/purchase-review-${amb}`))!)).not.toMatch(/@/)   // the address is not copied
    expect(await doc(`purchaseNotifications/${settled}`)).toMatchObject({ reviewClassifiedFence: expect.any(Number) })
    expect((await doc(`purchaseNotifications/${settled}`))!.review).toBeUndefined()
    expect((await doc(`purchaseNotifications/${zero}`))!.review).toMatchObject({ reason: 'no_admin_recipients' })
    expect((await doc(`purchaseNotifications/${after}`))!.reviewClassifiedAt).toBeUndefined()   // after the epoch: never legacy-classified
    expect((await doc(`purchaseNotifications/${v2}`))!.reviewClassifiedAt).toBeUndefined()
    expect(await doc(SWEEP)).toMatchObject({ classificationComplete: true })
    // complete for good: a later claim of the same kind is not classified by the pass again
    const late = `${P5}-f-late`
    await db.doc(`purchaseNotifications/${late}`).set({ orderId: late, status: 'failed', createdAt: before, errors: ['admin y: not sent'], sent: { admins: 1 } })
    await db.doc(SWEEP).update({ leaseUntil: FS.FieldValue.delete() })
    const again = await sweepRun()
    expect(Object.keys(again.outcomes).some(k => k.startsWith('classify_'))).toBe(false)
    expect((await doc(`purchaseNotifications/${late}`))!.reviewClassifiedAt).toBeUndefined()
    // and a direct, stale classification of an already-classified claim is refused in its transaction
    const l = await PR.acquireOpLease(PR.SWEEP_STATE_ID) as { acquired: true; fence: number }
    expect(await PR.classifyLegacyFailedTxn(amb, l.fence)).toBe('not_eligible')
  }, 60_000)

  it('the cron route runs all three recovery operations in P1 and releases every lease', async () => {
    await db.doc('notificationReplay/_state_cron').delete().catch(() => {})
    const o = await order()
    const { GET } = await import('@/app/api/cron/ops-alerts/route')
    const { NextRequest } = await import('next/server')
    const r = await GET(new NextRequest('http://localhost/api/cron/ops-alerts'))
    const body = await r.json() as { recovery: Record<string, unknown> }
    expect(r.status).toBe(200)
    expect(body.recovery).toHaveProperty('sweep'); expect(body.recovery).toHaveProperty('replay'); expect(body.recovery).toHaveProperty('reconcile')
    expect(await pieces(o)).toMatchObject({ item: true, adminMsg: true })
    for (const s of [RECON, SWEEP, 'notificationReplay/_state_cron']) expect((await doc(s))?.leaseUntil).toBeUndefined()
  }, 60_000)

  it('R1: lists open reviews without addresses or error text; resolution needs the attestation; audited; never sends', async () => {
    const { GET, POST } = await import('@/app/api/admin/purchase-email-reviews/route')
    const { NextRequest } = await import('next/server')
    const o = await order()
    await db.doc(`purchaseNotifications/${o}`).set({
      orderId: o, status: 'failed', errors: ['admin ops@example.test: provider said no'], sent: { admins: 1 },
      review: { state: 'needs_review', reason: 'legacy_failed_ambiguous', detectedAt: FS.Timestamp.now(), adminErrorCount: 1 },
    })
    const post = (b: unknown) => POST(new NextRequest('http://localhost/api/admin/purchase-email-reviews', { method: 'POST', body: JSON.stringify(b) }))
    const list = await GET(new NextRequest('http://localhost/api/admin/purchase-email-reviews'))
    const lb = await list.json() as { reviews: Array<Record<string, unknown>> }
    expect(list.status).toBe(200)
    expect(lb.reviews.find(r => r.orderId === o)).toMatchObject({ reason: 'legacy_failed_ambiguous', adminErrorCount: 1, eventId: expect.stringContaining('-draft') })
    expect(JSON.stringify(lb)).not.toMatch(/@|provider said no/)
    expect((await post({ orderId: o, resolution: 'resent_manually', note: 'Re-sent from the support mailbox' })).status).toBe(400)   // no confirmation
    expect((await post({ orderId: o, resolution: 'resent_manually', operatorConfirmed: true, note: 'sent' })).status).toBe(400)      // note too short
    expect((await post({ orderId: o, resolution: 'delete' })).status).toBe(400)
    const ok = await post({ orderId: o, resolution: 'resent_manually', operatorConfirmed: true, note: 'Re-sent from the support mailbox on 23 Nov' })
    expect(ok.status).toBe(200)
    const c = (await doc(`purchaseNotifications/${o}`))!
    expect(c.review).toMatchObject({ state: 'resolved', resolution: 'resent_manually', operatorConfirmed: true, resolvedBy: 'sa-test', reason: 'legacy_failed_ambiguous' })
    expect(c.errors).toEqual(['admin ops@example.test: provider said no'])      // history kept
    expect((await post({ orderId: o, resolution: 'acknowledged' })).status).toBe(409)
    expect((await post({ orderId: `${o}-none`, resolution: 'acknowledged' })).status).toBe(404)
    const audit = await db.collection('adminAuditLogs').where('entityId', '==', o).get()
    expect(audit.docs.map(d => d.get('action'))).toEqual(['purchase_email.review_resolved'])
    expect(audit.docs[0].get('metadata')).toMatchObject({ resolution: 'resent_manually', operatorConfirmed: true })
    const open = await db.collection('purchaseNotifications').where('review.state', '==', 'needs_review').get()
    expect(open.docs.some(d => d.id === o)).toBe(false)                         // the Platform Monitor count drops
    expect(h.sends).toHaveLength(0)
  }, 60_000)
})

// ─── CP5 correction · legacy failed claims across the epoch boundary ─────────────────────────────────────────
describeEmu('WP2 CP5 correction · failed-claim pass covers late legacy claims of pre-epoch orders (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let PR: typeof import('@/lib/notifications/purchaseRecovery')
  const P6 = `cp5b${Date.now().toString(36)}`
  const DAY = 24 * 60 * 60_000
  const SWEEP = 'notificationReplay/_state_staleClaimSweep'
  const doc = async (p: string) => (await db.doc(p).get()).data()

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
    PR = await import('@/lib/notifications/purchaseRecovery')
  }, 60_000)
  beforeEach(async () => { h.sends = []; h.sentry = []; await db.doc(SWEEP).delete() })

  const epoch = () => PR.RECONCILE_EPOCH.toMillis()
  /** a legacy `failed` claim with an ambiguous admin error; its order paid at `paidMs` (or no order at all) */
  async function legacyFailed(tag: string, createdMs: number, paidMs: number | null) {
    const id = `lic_${P6}-${tag}`
    if (paidMs !== null) await db.doc(`licenseOrders/${id}`).set({ status: 'paid', organizerUid: `${P6}-org`, paidAt: FS.Timestamp.fromMillis(paidMs) })
    await db.doc(`purchaseNotifications/${id}`).set({
      orderId: id, status: 'failed', organizerNoticeId: `svc_purchase_${id}`, createdAt: FS.Timestamp.fromMillis(createdMs),
      errors: ['admin ops@example.test: not sent'], sent: { admins: 2 },
    })
    return id
  }
  const lease = async () => {
    await db.doc(SWEEP).set({ legacyQuietAfter: FS.Timestamp.fromMillis(Date.now() - 1) }, { merge: true })   // deploy wait over
    return (await PR.acquireOpLease(PR.SWEEP_STATE_ID)) as { acquired: true; fence: number }
  }

  it('created AFTER the epoch for an order paid BEFORE it → classified (review marker + feed item, once); never sent', async () => {
    const id = await legacyFailed('late', epoch() + 2 * DAY, epoch() - 3 * DAY)
    const l = await lease()
    expect(await PR.classifyLegacyFailedTxn(id, l.fence)).toBe('classified_review')
    const c = (await doc(`purchaseNotifications/${id}`))!
    expect(c).toMatchObject({ status: 'failed', reviewClassifiedFence: l.fence, review: { state: 'needs_review', reason: 'legacy_failed_ambiguous', adminErrorCount: 1 } })
    expect(c.errors).toEqual(['admin ops@example.test: not sent'])                       // legacy record untouched
    expect(JSON.stringify((await doc(`adminNotifications/purchase-review-${id}`))!)).not.toMatch(/@/)
    expect(await PR.classifyLegacyFailedTxn(id, l.fence)).toBe('not_eligible')           // once: deduplicated
    expect((await db.doc(`notificationOutbox/svc-purchase-admin_${id}`).get()).exists).toBe(false)
    expect(h.sends).toHaveLength(0)
  }, 30_000)

  it('created AFTER the epoch for an order paid AT/AFTER it → not this pass (reconciliation owns it)', async () => {
    const atEpoch = await legacyFailed('paid-at', epoch() + 2 * DAY, epoch())
    const after = await legacyFailed('paid-after', epoch() + 2 * DAY, epoch() + DAY)
    const l = await lease()
    expect(await PR.classifyLegacyFailedTxn(atEpoch, l.fence)).toBe('not_eligible')
    expect(await PR.classifyLegacyFailedTxn(after, l.fence)).toBe('not_eligible')
    for (const id of [atEpoch, after]) expect((await doc(`purchaseNotifications/${id}`))!.reviewClassifiedAt).toBeUndefined()
  }, 30_000)

  it('created AFTER the epoch with no order, or an order without a paidAt timestamp → not classified', async () => {
    const noOrder = await legacyFailed('no-order', epoch() + DAY, null)
    const noPaid = `lic_${P6}-no-paid`
    await db.doc(`licenseOrders/${noPaid}`).set({ status: 'paid', organizerUid: 'x' })   // paidAt missing
    await db.doc(`purchaseNotifications/${noPaid}`).set({ orderId: noPaid, status: 'failed', createdAt: FS.Timestamp.fromMillis(epoch() + DAY), errors: ['admin x: not sent'], sent: { admins: 1 } })
    const l = await lease()
    expect(await PR.classifyLegacyFailedTxn(noOrder, l.fence)).toBe('not_eligible')
    expect(await PR.classifyLegacyFailedTxn(noPaid, l.fence)).toBe('not_eligible')
  }, 30_000)

  it('created BEFORE the epoch → classified as before, whatever the order says (rule unchanged)', async () => {
    const id = await legacyFailed('early', epoch() - DAY, epoch() + DAY)
    const l = await lease()
    expect(await PR.classifyLegacyFailedTxn(id, l.fence)).toBe('classified_review')
  }, 30_000)

  it('the order is re-read in the transaction: an order moved to/after the epoch before the pass is not classified', async () => {
    const id = await legacyFailed('moved', epoch() + DAY, epoch() - DAY)
    await db.doc(`licenseOrders/${id}`).update({ paidAt: FS.Timestamp.fromMillis(epoch() + DAY) })
    const l = await lease()
    expect(await PR.classifyLegacyFailedTxn(id, l.fence)).toBe('not_eligible')
    expect(await PR.classifyLegacyFailedTxn(id, l.fence - 1)).toBe('fenced')              // fencing unchanged
  }, 30_000)

  it('the one-lap pass picks the late claim up through the normal sweep', async () => {
    const id = await legacyFailed('lap', epoch() + 3 * DAY, epoch() - DAY)
    await db.doc(SWEEP).set({ legacyQuietAfter: FS.Timestamp.fromMillis(Date.now() - 1) })   // deploy wait over
    const { runP1 } = await import('@/lib/notifications/recoveryScheduler')
    await runP1([PR.sweepOp(Date.now())], 0, Date.now() + 12_000)
    expect((await doc(`purchaseNotifications/${id}`))!.review).toMatchObject({ reason: 'legacy_failed_ambiguous' })
    expect(await doc(SWEEP)).toMatchObject({ classificationComplete: true })
    expect(h.sends).toHaveLength(0)
  }, 60_000)
})

// ─── CP5 deployment transition · the legacy pass waits for old runs; alert email definite rejection ──────────
describeEmu('WP2 CP5 transition · legacy pass waits until no old run can write; alert rejection is retried (emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let PR: typeof import('@/lib/notifications/purchaseRecovery')
  const P7 = `cp5c${Date.now().toString(36)}`
  const MIN = 60_000, DAY = 24 * 60 * MIN
  const SWEEP = 'notificationReplay/_state_staleClaimSweep'
  const doc = async (p: string) => (await db.doc(p).get()).data()

  beforeAll(async () => {
    db = (await import('@/lib/firebase/admin')).adminDb
    FS = await import('firebase-admin/firestore')
    PR = await import('@/lib/notifications/purchaseRecovery')
  }, 60_000)
  beforeEach(async () => { h.sends = []; h.sendImpl = null; h.sentry = []; h.critical = []; await db.doc(SWEEP).delete() })

  const sweepAt = async (now: number) => {
    const { runP1 } = await import('@/lib/notifications/recoveryScheduler')
    const op = PR.sweepOp(now)
    await runP1([op], 0, Date.now() + 12_000)
    return op.outcomes
  }
  async function claim(tag: string, status: string, paidBeforeEpoch = true) {
    const id = `lic_${P7}-${tag}`
    await db.doc(`licenseOrders/${id}`).set({ status: 'paid', organizerUid: `${P7}-org`, paidAt: FS.Timestamp.fromMillis(PR.RECONCILE_EPOCH.toMillis() + (paidBeforeEpoch ? -DAY : DAY)) })
    await db.doc(`purchaseNotifications/${id}`).set({ orderId: id, status, organizerNoticeId: `svc_purchase_${id}`, createdAt: FS.Timestamp.fromMillis(Date.now() - 2 * MIN) })
    return id
  }

  it('the first production sweep ARMS the wait (once) and classifies nothing; the stale sweep still runs', async () => {
    const early = await claim('armed', 'failed')
    await db.doc(`purchaseNotifications/${early}`).update({ errors: ['admin x: not sent'], sent: { admins: 1 } })
    const t0 = Date.now()
    const out = await sweepAt(t0)
    expect(out.classify_waiting).toBe(1)
    const st = (await doc(SWEEP))!
    expect(st.legacyQuietAfter.toMillis()).toBe(t0 + PR.LEGACY_QUIET_MS)
    expect(st.lapsCompleted).toBe(1)                                                     // the stale pass ran
    expect((await doc(`purchaseNotifications/${early}`))!.reviewClassifiedAt).toBeUndefined()
    // a second run before the wait ends: the time is NOT moved, still nothing classified
    await sweepAt(t0 + 5 * MIN)
    expect((await doc(SWEEP))!.legacyQuietAfter.toMillis()).toBe(t0 + PR.LEGACY_QUIET_MS)
    expect((await doc(`purchaseNotifications/${early}`))!.reviewClassifiedAt).toBeUndefined()
  }, 60_000)

  it('a claim still `sending` at arming that an old run then sets `failed` is classified ONCE after the wait', async () => {
    const id = await claim('late', 'sending')
    const t0 = Date.now()
    await sweepAt(t0)                                                                     // arms
    // the old run finishes after the arming (its unconditional merge write)
    await db.doc(`purchaseNotifications/${id}`).set({ status: 'failed', errors: ['admin ops@example.test: not sent'], sent: { admins: 2 } }, { merge: true })
    const after = t0 + PR.LEGACY_QUIET_MS + 1_000
    await sweepAt(after)
    const c = (await doc(`purchaseNotifications/${id}`))!
    expect(c.review).toMatchObject({ state: 'needs_review', reason: 'legacy_failed_ambiguous' })
    expect(await doc(SWEEP)).toMatchObject({ classificationComplete: true })
    const detected = c.review.detectedAt.toMillis()
    const next = await sweepAt(after + 15 * MIN)                                          // complete: no classification work
    expect(Object.keys(next).some(k => k.startsWith('classify_'))).toBe(false)
    expect((await doc(`purchaseNotifications/${id}`))!.review.detectedAt.toMillis()).toBe(detected)
    expect(await db.doc(`notificationOutbox/svc-purchase-admin_${id}`).get().then(s => s.exists)).toBe(false)
    expect(h.sends).toHaveLength(0)
  }, 60_000)

  it('classification is refused in its own transaction before the wait, and with a stale fence', async () => {
    const id = await claim('early-call', 'failed')
    await db.doc(`purchaseNotifications/${id}`).update({ errors: ['admin x: not sent'], sent: { admins: 1 } })
    const t0 = Date.now()
    const l = await PR.acquireOpLease(PR.SWEEP_STATE_ID, t0, undefined, () => ({ legacyQuietAfter: FS.Timestamp.fromMillis(t0 + PR.LEGACY_QUIET_MS) })) as { acquired: true; fence: number }
    expect(await PR.classifyLegacyFailedTxn(id, l.fence, undefined, t0)).toBe('not_quiet')
    expect(await PR.classifyLegacyFailedTxn(id, l.fence - 1, undefined, t0 + PR.LEGACY_QUIET_MS)).toBe('fenced')
    expect(await PR.classifyLegacyFailedTxn(id, l.fence, undefined, t0 + PR.LEGACY_QUIET_MS)).toBe('classified_review')
  }, 30_000)

  it('the wait survives a crashed run (lease never released) and a later lease does not move it', async () => {
    const t0 = Date.now()
    await PR.acquireOpLease(PR.SWEEP_STATE_ID, t0, undefined, s => (s.legacyQuietAfter ? null : { legacyQuietAfter: FS.Timestamp.fromMillis(t0 + PR.LEGACY_QUIET_MS) }))
    const later = t0 + PR.OP_LEASE_MS + 1
    await sweepAt(later)                                                                   // takes over the expired lease
    expect((await doc(SWEEP))!.legacyQuietAfter.toMillis()).toBe(t0 + PR.LEGACY_QUIET_MS)
  }, 30_000)

  it('outside production (a preview or a local server) the pass is never armed and never classifies', async () => {
    const id = await claim('preview', 'failed')
    await db.doc(`purchaseNotifications/${id}`).update({ errors: ['admin x: not sent'], sent: { admins: 1 } })
    const prev = process.env.VERCEL_ENV
    process.env.VERCEL_ENV = 'preview'
    try {
      const out = await sweepAt(Date.now())
      expect(out.classify_waiting).toBe(1)
      expect((await doc(SWEEP))!.legacyQuietAfter).toBeUndefined()
      await sweepAt(Date.now() + 2 * PR.LEGACY_QUIET_MS)
      expect((await doc(`purchaseNotifications/${id}`))!.reviewClassifiedAt).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.VERCEL_ENV; else process.env.VERCEL_ENV = prev
    }
  }, 60_000)

  it('an operator resolution before classification is kept; the marker is never rewritten', async () => {
    const id = await claim('resolved', 'failed')
    await db.doc(`purchaseNotifications/${id}`).update({
      errors: ['admin x: not sent'], sent: { admins: 1 },
      review: { state: 'resolved', reason: 'legacy_failed_ambiguous', resolution: 'acknowledged', resolvedBy: 'sa' },
    })
    const t0 = Date.now()
    const l = await PR.acquireOpLease(PR.SWEEP_STATE_ID, t0, undefined, () => ({ legacyQuietAfter: FS.Timestamp.fromMillis(t0 - 1) })) as { acquired: true; fence: number }
    expect(await PR.classifyLegacyFailedTxn(id, l.fence, undefined, t0)).toBe('classified_review')
    expect((await doc(`purchaseNotifications/${id}`))!.review).toMatchObject({ state: 'resolved', resolution: 'acknowledged' })
    expect(await db.doc(`adminNotifications/purchase-review-${id}`).get().then(s => s.exists)).toBe(false)   // not re-announced
  }, 30_000)

  // ── alertDelivery: definite rejection vs uncertain outcome ─────────────────────────────────────────────────
  it('alerts: a DEFINITE email rejection is not a delivery — reason email_failed, retried next run; an UNCERTAIN one counts as sent', async () => {
    const { deliverCriticalAlerts } = await import('@/lib/operations/alertDelivery')
    await db.doc('operationsMetrics/_alertState').delete().catch(() => {})
    h.critical = [{ id: `${P7}-crit`, severity: 'critical', message: 'x' }]
    h.sendImpl = async () => ({ success: false, error: 'rejected 400' })
    const a = await deliverCriticalAlerts(Date.now(), Date.now() + 55_000)
    expect(a).toMatchObject({ delivered: false, email: false, reason: 'email_failed' })
    expect((await doc('operationsMetrics/_alertState'))!.signature ?? '').toBe('')     // nothing recorded as sent
    h.sendImpl = async () => ({ success: false, deliveryUnknown: true, error: 'timeout' })
    const b = await deliverCriticalAlerts(Date.now(), Date.now() + 55_000)            // retried
    expect(b).toMatchObject({ delivered: true, email: true, reason: 'sent' })
    h.sendImpl = null
    expect((await deliverCriticalAlerts(Date.now(), Date.now() + 55_000)).reason).toBe('deduped')   // never re-sent
    expect(h.sends.length).toBe(2)
    h.sends = []
    h.critical = [{ id: `${P7}-crit2`, severity: 'critical', message: 'y' }]
    h.sendImpl = async () => ({ success: false, suppressed: true, error: 'suppressed' })
    expect((await deliverCriticalAlerts(Date.now(), Date.now() + 55_000)).reason).toBe('email_failed')
  }, 60_000)
})
