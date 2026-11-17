// EMAIL-REL-4 — the two one-time organizer onboarding reminders, end to end on REAL Firestore + the REAL Auth emulator
// (private project): the REAL cron pass (runOnboardingReminders) and route, the REAL per-account staging transaction,
// the REAL outbox worker / drain with its delivery-time re-check. Stubbed: the email ENGINE (sends recorded, results
// scripted) and next/server after(). No provider is reachable.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 240_000
const P = `er4${process.pid}`

type SendResult = { success: boolean; error?: string }
const h = vi.hoisted(() => ({
  sends: [] as Array<{ type: string; to: string; p: Record<string, unknown> }>,
  failTo: new Map<string, number>(),
  afters: [] as Array<() => unknown>,
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: Record<string, unknown>): Promise<SendResult> => {
        h.sends.push({ type, to: String(p.to), p })
        const n = h.failTo.get(String(p.to)) ?? 0
        if (n > 0) { h.failTo.set(String(p.to), n - 1); return { success: false, error: 'throttled' } }
        return { success: true }
      },
    },
  }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (fn: () => unknown) => { h.afters.push(fn) } }))
// lib/env reads CRON_SECRET once at import: the route's bearer check is pinned to this suite's own token instead
vi.mock('@/lib/cron/auth', async orig => ({
  ...(await orig<typeof import('@/lib/cron/auth')>()),
  isAuthorizedCron: (req: Request) => req.headers.get('authorization') === 'Bearer er4-secret',
}))

const H = 3_600_000, D = 24 * H, MIN = 60_000

describeEmu('EMAIL-REL-4 · organizer onboarding reminders', () => {
  let db: import('firebase-admin/firestore').Firestore
  let auth: import('firebase-admin/auth').Auth
  let FS: typeof import('firebase-admin/firestore')
  let outbox: typeof import('@/lib/notifications/outbox')
  let ob: typeof import('@/lib/organizers/onboardingReminders')
  // the floor is the FIRST enabled run; every test's anchors lie after it, strictly increasing (the cursor only moves forward)
  const BASE = Date.now() - 60 * D
  let k = 0
  const uids: string[] = []

  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  const tick = () => new Promise(r => setTimeout(r, 60))
  const flush = async () => { for (let i = 0; i < 5; i++) { await tick(); if (!h.afters.length) break; while (h.afters.length) await h.afters.shift()!() } }
  const drainAll = async () => { await flush(); for (let i = 0; i < 4; i++) await outbox.drainOutbox(50) }
  const mine = (email: string) => h.sends.filter(s => s.to === email)

  /** An organizer whose VERIFY reminder falls due at `dueAt` (signup = dueAt − 24 h). */
  async function seedPending(o: { authVerified?: boolean; fsVerified?: boolean; status?: string } = {}) {
    const n = ++k, uid = `${P}-v${n}`, email = `${uid}@example.test`
    const dueAt = BASE + n * 10 * MIN
    await auth.createUser({ uid, email, emailVerified: o.authVerified ?? false })
    await db.doc(`users/${uid}`).set({
      uid, role: 'organizer', email, name: `Org ${n}`, accountStatus: o.status ?? 'pending', emailVerified: o.fsVerified ?? false,
      verification: { email: { verified: o.fsVerified ?? false, verifiedAt: null, verifiedMethod: null } }, createdAt: FS.Timestamp.fromMillis(dueAt - D),
    })
    uids.push(uid)
    return { uid, email, dueAt }
  }
  /** An active organizer whose PUBLISH reminder falls due at `dueAt` (verified = dueAt − 30 days). */
  async function seedActive(o: { status?: string; verifiedAt?: number | null } = {}) {
    const n = ++k, uid = `${P}-p${n}`, email = `${uid}@example.test`
    const dueAt = BASE + n * 10 * MIN
    await auth.createUser({ uid, email, emailVerified: true })
    await db.doc(`users/${uid}`).set({
      uid, role: 'organizer', email, name: `Org ${n}`, accountStatus: o.status ?? 'active', emailVerified: true,
      verification: { email: { verified: true, verifiedAt: o.verifiedAt === null ? null : FS.Timestamp.fromMillis(o.verifiedAt ?? dueAt - 30 * D), verifiedMethod: 'otp' } },
      createdAt: FS.Timestamp.fromMillis(dueAt - 31 * D),
    })
    await db.doc(`users/${uid}/eventDrafts/${uid}-d1`).set({ status: 'draft', uid })     // draft-only: still qualifies
    uids.push(uid)
    return { uid, email, dueAt }
  }
  const run = (nowMs: number, o: { enabled?: boolean; dryRun?: boolean } = {}) => ob.runOnboardingReminders({ enabled: o.enabled ?? true, dryRun: o.dryRun, nowMs, batch: 3 })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db, adminAuth: auth } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    outbox = await import('@/lib/notifications/outbox')
    ob = await import('@/lib/organizers/onboardingReminders')
    await db.doc(ob.ONBOARDING_STATE_DOC).delete().catch(() => null)
    const first = await run(BASE)                                    // records the floor; nothing is due yet
    expect(first.floorMs).toBe(BASE)
    expect(first.verify?.staged ?? 0).toBe(0)
  }, T)
  beforeEach(async () => { await flush(); h.afters.length = 0; h.sends.length = 0; h.failTo.clear() })
  afterAll(async () => {
    for (const uid of uids) await auth.deleteUser(uid).catch(() => null)
    for (const c of ['users', 'notificationOutbox', 'events']) {
      const snap = await db.collection(c).get()
      for (const d of snap.docs) if (d.id.includes(P) || JSON.stringify(d.data()).includes(P)) await d.ref.delete().catch(() => null)
    }
    await db.doc(ob.ONBOARDING_STATE_DOC).delete().catch(() => null)
  }, T)

  // ═══ Verify ═════════════════════════════════════════════════════════════════════════════════════════════
  it('verification reminder: sent ONCE, even with concurrent cron runs and later runs', async () => {
    const a = await seedPending()
    const runs = await Promise.all([run(a.dueAt + MIN), run(a.dueAt + MIN), run(a.dueAt + MIN)])
    expect(runs.reduce((n, r) => n + (r.verify?.staged ?? 0), 0)).toBe(1)
    expect((await db.doc(`users/${a.uid}`).get()).get('onboardingNudges.verify.outboxId')).toBe(`onb_verify_${a.uid}`)
    await drainAll()
    await run(a.dueAt + 2 * H); await drainAll()
    const sent = mine(a.email)
    expect(sent.map(s => s.p.subject)).toEqual(['Complete your RegisterDesk email verification'])
    expect(String(sent[0].p.html)).toContain('/verify-email')
    expect(String(sent[0].p.html)).not.toMatch(/Owned &amp; operated|Owned & operated|VARDHINI/i)
  }, T)

  it('verification completed before dispatch: the staged reminder is skipped, never sent', async () => {
    const a = await seedPending()
    await run(a.dueAt + MIN)
    await auth.updateUser(a.uid, { emailVerified: true })
    await db.doc(`users/${a.uid}`).update({ accountStatus: 'active', emailVerified: true, 'verification.email.verified': true })
    await drainAll()
    expect(await box(`onb_verify_${a.uid}`)).toMatchObject({ status: 'skipped', skipReason: 'already_verified' })
    expect(mine(a.email)).toEqual([])
  }, T)

  it('Firestore says unverified, Firebase Auth says verified: no reminder (stale record)', async () => {
    const a = await seedPending({ authVerified: true })
    const r = await run(a.dueAt + MIN)
    expect(r.verify?.skipped.auth_verified_mismatch).toBe(1)
    expect(await box(`onb_verify_${a.uid}`)).toBeUndefined()
  }, T)

  it('account suspended before dispatch: skipped', async () => {
    const a = await seedPending()
    await run(a.dueAt + MIN)
    await db.doc(`users/${a.uid}`).update({ accountStatus: 'suspended' })
    await drainAll()
    expect(await box(`onb_verify_${a.uid}`)).toMatchObject({ status: 'skipped', skipReason: 'account_suspended' })
    expect(mine(a.email)).toEqual([])
  }, T)

  it('email address changed before delivery: delivered to the CURRENT unverified (Firebase Auth) address', async () => {
    const a = await seedPending()
    await run(a.dueAt + MIN)
    // EMAIL-REL-5 — the reminder asks the organizer to verify the address the OTP goes to: the Auth email. A profile
    // (Firestore) address that differs does not redirect it; a changed Auth email does.
    const profileOnly = `${a.uid}-profile@example.test`
    await db.doc(`users/${a.uid}`).update({ email: profileOnly })
    const fresh = `${a.uid}-new@example.test`
    await auth.updateUser(a.uid, { email: fresh, emailVerified: false })
    await drainAll()
    expect(mine(a.email)).toEqual([])
    expect(mine(profileOnly)).toEqual([])
    expect(mine(fresh).map(s => s.p.subject)).toEqual(['Complete your RegisterDesk email verification'])
  }, T)

  it('a failed send is retried by the outbox and delivered once', async () => {
    const a = await seedPending()
    await run(a.dueAt + MIN)
    h.failTo.set(a.email, 1)
    expect(await outbox.deliverOutboxMessage(`onb_verify_${a.uid}`)).toBe('retry')
    expect(await box(`onb_verify_${a.uid}`)).toMatchObject({ status: 'pending', attempts: 1 })
    expect(await outbox.deliverOutboxMessage(`onb_verify_${a.uid}`)).toBe('sent')
    expect(await outbox.deliverOutboxMessage(`onb_verify_${a.uid}`)).toBe('done')
    expect(mine(a.email)).toHaveLength(2)                               // one refused attempt + one delivery
  }, T)

  // ═══ Publish ════════════════════════════════════════════════════════════════════════════════════════════
  it('first-event reminder: draft-only organizer reminded ONCE', async () => {
    const a = await seedActive()
    await Promise.all([run(a.dueAt + MIN), run(a.dueAt + MIN)])
    await drainAll()
    await run(a.dueAt + H); await drainAll()
    expect(mine(a.email).map(s => s.p.subject)).toEqual(['Ready to publish your first event on RegisterDesk?'])
    expect(String(mine(a.email)[0].p.html)).toContain('/dashboard/events/new')
  }, T)

  it('event published before dispatch cancels the staged reminder', async () => {
    const a = await seedActive()
    await run(a.dueAt + MIN)
    await db.doc(`events/${a.uid}-ev`).set({ uid: a.uid, lifecycleStatus: 'published' })
    await drainAll()
    expect(await box(`onb_publish_${a.uid}`)).toMatchObject({ status: 'skipped', skipReason: 'event_submitted' })
    expect(mine(a.email)).toEqual([])
  }, T)

  it('an event submitted and waiting for approval suppresses the reminder', async () => {
    const a = await seedActive()
    await db.doc(`events/${a.uid}-ev`).set({ uid: a.uid, lifecycleStatus: 'pending_review' })
    const r = await run(a.dueAt + MIN)
    expect(r.publish?.skipped.event_submitted).toBe(1)
    expect(await box(`onb_publish_${a.uid}`)).toBeUndefined()
  }, T)

  it('suspended / banned accounts and a missing verification timestamp are never reminded', async () => {
    const s = await seedActive({ status: 'banned' })
    const m = await seedActive({ verifiedAt: null })
    await run(s.dueAt + 2 * MIN); await run(m.dueAt + MIN)
    expect(await box(`onb_publish_${s.uid}`)).toBeUndefined()
    expect(await box(`onb_publish_${m.uid}`)).toBeUndefined()
  }, T)

  // ═══ Switch + dry run ═══════════════════════════════════════════════════════════════════════════════════
  it('switch OFF: nothing is staged — the real cron route with the default (off) configuration, and the pass itself', async () => {
    const a = await seedPending()
    const off = await run(a.dueAt + MIN, { enabled: false })
    expect(off.verify).toBeNull()
    const { POST } = await import('@/app/api/cron/onboarding-reminders/route')
    const { NextRequest } = await import('next/server')
    const res = await POST(new NextRequest('http://localhost/api/cron/onboarding-reminders', { method: 'POST', headers: { authorization: 'Bearer er4-secret' } }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ enabled: false, verify: null, publish: null })
    expect(await box(`onb_verify_${a.uid}`)).toBeUndefined()
    // the next enabled run picks it up (it is still within its lateness)
    await run(a.dueAt + 2 * MIN)
    expect(await box(`onb_verify_${a.uid}`)).toMatchObject({ status: 'pending' })
  }, T)

  it('dry run counts eligible accounts and writes NOTHING (no message, no account mark, no cursor)', async () => {
    const a = await seedPending()
    const before = (await db.doc(ob.ONBOARDING_STATE_DOC).get()).data()
    const r = await run(a.dueAt + MIN, { dryRun: true })
    expect(r.verify?.eligible).toBe(1)
    expect(r.verify?.staged).toBe(0)
    expect(await box(`onb_verify_${a.uid}`)).toBeUndefined()
    expect((await db.doc(`users/${a.uid}`).get()).get('onboardingNudges')).toBeUndefined()
    expect((await db.doc(ob.ONBOARDING_STATE_DOC).get()).data()).toEqual(before)
  }, T)

  it('no backfill: an account that fell due before the first enabled run is never reminded by the cron', async () => {
    const uid = `${P}-old`, email = `${uid}@example.test`
    await auth.createUser({ uid, email, emailVerified: false }); uids.push(uid)
    await db.doc(`users/${uid}`).set({ uid, role: 'organizer', email, accountStatus: 'pending', emailVerified: false, verification: { email: { verified: false } }, createdAt: FS.Timestamp.fromMillis(BASE - 2 * D) })
    await run(BASE + 30 * MIN)
    expect(await box(`onb_verify_${uid}`)).toBeUndefined()
    // ...but the read-only assessment counts it, and writes nothing
    const a = await ob.assessOnboardingBackfill({ nowMs: BASE + 30 * MIN })
    expect(a.eligibleVerify).toBeGreaterThanOrEqual(1)
    expect(a.suspendedBannedDeleted).toBeGreaterThanOrEqual(1)
    expect(a.withSubmittedEvent).toBeGreaterThanOrEqual(1)
    expect(a.missingOrInconsistentVerification).toBeGreaterThanOrEqual(1)
    expect(await box(`onb_verify_${uid}`)).toBeUndefined()
    expect((await db.doc(`users/${uid}`).get()).get('onboardingNudges')).toBeUndefined()
  }, T)
})
