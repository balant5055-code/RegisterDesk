// Attendee Auth · Batch F — against the Firestore + Auth EMULATORS (real transactions, real queries).
//   F1  Email-OTP sign-in issues an epoch-stamped session; "sign out of all devices" revokes every session for the
//       email (old and legacy), leaves other emails and organizers untouched; a new sign-in works again.
//   F3  The rolling 24-hour wrong-code cap through the REAL route: concurrent wrong codes counted exactly, the cap
//       refuses even a right code with the generic answer, ageing-out frees it; expiry and single-use unchanged.
//   F4  Code eligibility, the donation list and the summary count only PAID donations.
//   F5  Runner-photo identity resolves for a live session and is refused for a revoked or expired one.
// External effects are faked exactly as in attendeeOtpAuth.emu: email sending is captured, `after()` is run by hand,
// the per-IP limiter always allows (it is covered elsewhere), and the cookie jar is in memory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `bF${process.pid}`

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sent:  [] as Array<{ to: string; code: string }>,
  jar:   new Map<string, string>(),
}))

vi.mock('next/server', async orig => ({
  ...(await orig<typeof import('next/server')>()),
  after: (fn: () => unknown) => { h.after.push(fn) },
}))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (h.jar.has(name) ? { name, value: h.jar.get(name)! } : undefined),
    set: (name: string, value: string, opts?: { maxAge?: number }) => {
      if (opts?.maxAge === 0 || value === '') h.jar.delete(name)
      else h.jar.set(name, value)
    },
  }),
}))
vi.mock('@/lib/rateLimit/shared', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/shared')>()),
  consumeSharedLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => true,
      send: async (_type: unknown, payload: { to: string; code: string }) => {
        h.sent.push({ to: payload.to, code: payload.code })
        return { success: true, messageId: `msg-${payload.to}` }
      },
    },
  }
})

describeEmu('Attendee Auth Batch F (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp: (r: NextRequest) => Promise<Response>
  let signOutAll: () => Promise<Response>
  let auth: typeof import('@/lib/attendee/auth')
  let identity: typeof import('@/lib/attendee/identity')
  let data: typeof import('@/lib/attendee/data')
  let photos: typeof import('@/features/runner-photos/services/photoAccess')
  let verifyCaller: typeof import('@/lib/team/access').verifyCaller
  const created: string[] = []
  const emails: string[] = []

  const email = (tag: string) => { const e = `${P}-${tag}@example.test`.toLowerCase(); emails.push(e); return e }
  const post = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.8.7' }, body: JSON.stringify(body),
  })
  async function runAfter() { const fns = h.after.splice(0); for (const f of fns) await f() }
  async function seedRegistration(e: string, extra: Record<string, unknown> = {}) {
    const ref = adminDb.collection('registrations').doc()
    await ref.set({ eventSlug: `${P}-run`, eventName: 'Batch F Run', organizerUid: `${P}-org`, status: 'confirmed', attendee: { name: 'Runner', email: e }, registeredAt: new Date(), ...extra })
    created.push(ref.path)
  }
  async function seedDonation(e: string, status: string) {
    const ref = adminDb.collection('donations').doc()
    await ref.set({ donorEmail: e, donorName: 'Donor', status, amountPaise: 50000, campaignTitle: 'BF Campaign', createdAt: Timestamp.now() })
    created.push(ref.path)
  }
  /** Request a code (eligibility runs in after()) and return what was sent. */
  async function sendCode(e: string): Promise<string | null> {
    h.sent.length = 0
    expect((await requestOtp(post('/api/attendee/auth/request-otp', { email: e }))).status).toBe(200)
    await runAfter()
    return h.sent.find(s => s.to === e)?.code ?? null
  }
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(code.length, '0')
  const verify = (e: string, otp: string) => verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp }))
  async function signIn(e: string): Promise<void> {
    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
    const code = await sendCode(e)
    expect(code).not.toBeNull()
    expect((await verify(e, code!)).status).toBe(200)
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    ;({ POST: signOutAll } = await import('@/app/api/attendee/auth/sessions/route') as never)
    auth = await import('@/lib/attendee/auth')
    identity = await import('@/lib/attendee/identity')
    data = await import('@/lib/attendee/data')
    photos = await import('@/features/runner-photos/services/photoAccess')
    ;({ verifyCaller } = await import('@/lib/team/access'))
  }, T)

  beforeEach(() => { h.jar.clear(); h.after.length = 0; h.sent.length = 0 })

  afterAll(async () => {
    for (const p of created) await adminDb.doc(p).delete().catch(() => null)
    for (const e of emails) {
      for (const c of ['attendeeOtpRequests', 'attendeeOtpRateLimits', 'attendeeOtpFailures', 'attendeeSessionEpochs']) await adminDb.doc(`${c}/${e}`).delete().catch(() => null)
      for (const d of (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs) await d.ref.delete()
    }
  }, T)

  // ── F1 ──────────────────────────────────────────────────────────────────────────────────────────────
  it('1, 3, 8 · OTP sign-in → epoch-stamped session; sign out of all devices revokes every session for that email only', async () => {
    const e = email('f1'); const other = email('f1-other')
    await seedRegistration(e); await seedRegistration(other)

    await signIn(e)
    const cookieA = h.jar.get(auth.ATTENDEE_COOKIE)!
    const recA = (await adminDb.collection('attendeeSessions').doc(cookieA.split('.')[0]).get()).data()!
    expect(recA).toMatchObject({ attendeeEmailNormalized: e, epoch: 0, authMethod: 'email_otp', uid: null })

    // a second device of the same attendee, and a LEGACY record (no Batch F fields) for the same email
    h.jar.clear(); await signIn(e)
    const cookieB = h.jar.get(auth.ATTENDEE_COOKIE)!
    const legacyId = 'f'.repeat(63) + '1'
    const { createHmac } = await import('node:crypto')
    const legacyCookie = `${legacyId}.${createHmac('sha256', process.env.ATTENDEE_SESSION_SECRET!).update(legacyId).digest('hex')}`
    await adminDb.doc(`attendeeSessions/${legacyId}`).set({ attendeeEmail: e, attendeeEmailNormalized: e, expiresAt: new Date(Date.now() + 86_400_000) })
    h.jar.set(auth.ATTENDEE_COOKIE, legacyCookie)
    expect(await auth.requireAttendee()).not.toBeNull()                       // 2 · legacy session valid before revocation

    // the other attendee, and an organizer (Firebase token) — both must survive the revocation
    h.jar.clear(); await signIn(other)
    const cookieOther = h.jar.get(auth.ATTENDEE_COOKIE)!
    const orgUser = await adminAuth.createUser({ email: `${P}-org@rd.test`, password: 'BatchFPassw0rd!', emailVerified: true })
    created.push(`users/${orgUser.uid}`)
    await adminDb.doc(`users/${orgUser.uid}`).set({ uid: orgUser.uid, role: 'organizer', accountStatus: 'active' })
    const key = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'fake-api-key'
    const tokRes = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${key}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: await adminAuth.createCustomToken(orgUser.uid), returnSecureToken: true }) })
    const orgToken = (await tokRes.json() as { idToken: string }).idToken
    const orgReq = () => new Request('http://localhost/api/organizer/events', { headers: { authorization: `Bearer ${orgToken}` } })
    expect(await verifyCaller(orgReq())).toMatchObject({ uid: orgUser.uid })

    // sign out of all devices — from device A
    h.jar.set(auth.ATTENDEE_COOKIE, cookieA)
    const res = await signOutAll()
    expect(res.status).toBe(200)
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(false)
    expect((await adminDb.doc(`attendeeSessionEpochs/${e}`).get()).data()).toMatchObject({ epoch: 1 })

    for (const c of [cookieA, cookieB, legacyCookie]) { h.jar.set(auth.ATTENDEE_COOKIE, c); expect(await auth.requireAttendee()).toBeNull() }
    h.jar.set(auth.ATTENDEE_COOKIE, cookieOther); expect(await auth.requireAttendee()).not.toBeNull()   // other email untouched
    expect(await verifyCaller(orgReq())).toMatchObject({ uid: orgUser.uid })                            // organizer untouched
    await adminAuth.deleteUser(orgUser.uid).catch(() => null)

    // signing in again works, at the new epoch
    h.jar.clear(); await signIn(e)
    const fresh = h.jar.get(auth.ATTENDEE_COOKIE)!
    expect((await adminDb.doc(`attendeeSessions/${fresh.split('.')[0]}`).get()).data()).toMatchObject({ epoch: 1 })
    expect(await auth.requireAttendee()).not.toBeNull()

    // without a session the route refuses
    h.jar.clear(); expect((await signOutAll()).status).toBe(401)
  }, T)

  it('5 · concurrent revocations against real Firestore never lose an increment', async () => {
    const e = email('race')
    const results = await Promise.all(Array.from({ length: 6 }, () => auth.revokeAttendeeSessions(e, 'race')))
    expect([...results].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
    expect((await adminDb.doc(`attendeeSessionEpochs/${e}`).get()).data()!.epoch).toBe(6)
  }, T)

  // ── F3 ──────────────────────────────────────────────────────────────────────────────────────────────
  it('10 · concurrent wrong codes are counted EXACTLY in the per-code attempts and the 24 h record', async () => {
    const e = email('conc'); await seedRegistration(e)
    const code = (await sendCode(e))!
    const res = await Promise.all(Array.from({ length: 5 }, () => verify(e, wrong(code))))
    for (const r of res) { expect(r.status).toBe(400); expect(await r.json()).toEqual({ error: 'Invalid or expired code.' }) }
    expect((await adminDb.doc(`attendeeOtpRequests/${e}`).get()).data()!.attempts).toBe(5)
    expect(((await adminDb.doc(`attendeeOtpFailures/${e}`).get()).data()!.failures as number[]).length).toBe(5)
  }, T)

  it('9 · the rolling 24 h cap: at 20 even the RIGHT code is refused (generic); ageing-out frees it; a sign-in then works', async () => {
    const e = email('cap'); await seedRegistration(e)
    const now = Date.now()
    await adminDb.doc(`attendeeOtpFailures/${e}`).set({ failures: Array.from({ length: 19 }, (_, i) => now - (i + 1) * 60_000) })
    const code = (await sendCode(e))!
    expect((await verify(e, wrong(code))).status).toBe(400)                                  // the 20th failure
    const capped = await verify(e, code)                                                    // RIGHT code, but capped
    expect(capped.status).toBe(400)
    expect(await capped.json()).toEqual({ error: 'Invalid or expired code.' })
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(false)
    expect((await adminDb.doc(`attendeeOtpRequests/${e}`).get()).exists).toBe(true)        // not consumed, not deleted
    // the oldest failures age out of the window (no permanent lockout) → the same code now signs in
    const aged = Array.from({ length: 19 }, (_, i) => now - 25 * 3_600_000 - i)
    await adminDb.doc(`attendeeOtpFailures/${e}`).set({ failures: aged })
    expect((await verify(e, code)).status).toBe(200)
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(true)
  }, T)

  it('11 · OTP expiry and single-use are unchanged (and neither counts as a wrong code)', async () => {
    const e = email('once'); await seedRegistration(e)
    const code = (await sendCode(e))!
    expect((await verify(e, code)).status).toBe(200)
    expect((await verify(e, code)).status).toBe(400)                                         // replay: consumed
    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete()
    const code2 = (await sendCode(e))!
    await adminDb.doc(`attendeeOtpRequests/${e}`).update({ expiresAt: new Date(Date.now() - 1000) })
    expect((await verify(e, code2)).status).toBe(400)                                        // expired
    expect((await adminDb.doc(`attendeeOtpRequests/${e}`).get()).exists).toBe(false)
    expect((await adminDb.doc(`attendeeOtpFailures/${e}`).get()).exists).toBe(false)        // nothing recorded as a failure
  }, T)

  // ── F4 ──────────────────────────────────────────────────────────────────────────────────────────────
  it('12 · an UNPAID donation (initiated / pending / failed) never makes an email eligible, nor appears as history', async () => {
    const e = email('unpaid')
    for (const s of ['initiated', 'pending', 'failed']) await seedDonation(e, s)
    expect(await identity.attendeeEmailExists(e)).toBe(false)
    expect(await sendCode(e)).toBeNull()                                                      // no code is sent
    expect((await data.listAttendeeDonations(e)).items).toEqual([])
    expect((await data.getAttendeeSummary(e)).donations).toBe(0)
  }, T)

  it('13 · PAID donations (successful, refunded) keep eligibility and history; unpaid ones are excluded beside them', async () => {
    const e = email('paid')
    await seedDonation(e, 'successful'); await seedDonation(e, 'refunded'); await seedDonation(e, 'pending')
    expect(await identity.attendeeEmailExists(e)).toBe(true)
    const list = await data.listAttendeeDonations(e)
    expect(list.items.map(d => d.status).sort()).toEqual(['refunded', 'successful'])
    expect((await data.getAttendeeSummary(e)).donations).toBe(2)
    expect(await sendCode(e)).not.toBeNull()
    // a registrant with NO donation is still eligible (registration eligibility unchanged)
    const r = email('reg-only'); await seedRegistration(r)
    expect(await identity.attendeeEmailExists(r)).toBe(true)
  }, T)

  // ── F5 ──────────────────────────────────────────────────────────────────────────────────────────────
  it('14, 15 · runner photos: a live session resolves the runner; a revoked or expired session is refused', async () => {
    const e = email('photo'); await seedRegistration(e, { bibNumber: '137' })
    await signIn(e)
    const ok = await photos.resolveRunner(`${P}-run`)
    expect(ok).toMatchObject({ ok: true, runner: { bibNumber: '137', eventSlug: `${P}-run` } })

    const cookie = h.jar.get(auth.ATTENDEE_COOKIE)!
    await adminDb.doc(`attendeeSessions/${cookie.split('.')[0]}`).update({ expiresAt: new Date(Date.now() - 1000) })
    expect(await photos.resolveRunner(`${P}-run`)).toEqual({ ok: false, outcome: { ok: false, reason: 'unverified' } })

    h.jar.clear(); await signIn(e)
    expect((await photos.resolveRunner(`${P}-run`)).ok).toBe(true)
    await auth.revokeAttendeeSessions(e, 'photo-test')
    expect(await photos.resolveRunner(`${P}-run`)).toEqual({ ok: false, outcome: { ok: false, reason: 'unverified' } })
    expect(await photos.resolvePhotoDownload(`${P}-run`, 'x'.repeat(20))).toMatchObject({ ok: false, status: 401 })
  }, T)
})
