// Attendee email-OTP sign-in (Phase 0A + 0B) — against the REAL Firestore emulator.
//
// Why the emulator and not a mocked Firestore: the defect being fixed is a Firestore
// TRANSACTION semantic — writes scheduled in a callback that throws are discarded. A mock
// would only restate our assumption about that; the emulator enforces it, including the
// contention/retry behaviour concurrent guesses depend on.
//
// Real: both OTP routes, lib/attendee/auth (session create/verify/destroy), lib/otp,
// getSecurityConfig, Firestore. Stubbed: rate limiters (so the per-OTP counter is what is
// measured), the email transport (to capture the code), `after()` (queued and drained by
// the test, so deferral itself is observable) and the cookie jar (no request scope here).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `aotp${process.pid}`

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
// Phase 1A: the routes' per-IP limits are shared (Firestore) and would count every request
// this file makes from its one test IP. They are stubbed here exactly as the in-process
// limiter was, so this file keeps measuring the per-code attempt counter; the real shared
// limiter is exercised in tests/emulator/sharedRateLimit + attendeeOtpIssuance.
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

type Json = Record<string, unknown>

describeEmu('attendee email OTP — attempt cap, uniform failures, session', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp:  (r: NextRequest) => Promise<Response>
  let logout:     () => Promise<Response>
  let me:         () => Promise<Response>
  let auth:       typeof import('@/lib/attendee/auth')
  let otpLib:     typeof import('@/lib/otp')
  let sec:        { otpDigits: number; otpMaxAttempts: number }
  let seq = 0
  const emails: string[] = []
  const regIds: string[] = []

  const post = (path: string, body: Json) => new NextRequest(`http://x/api/attendee/auth/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.9.9', 'user-agent': 'vitest' },
    body: JSON.stringify(body),
  })
  const call = async (route: (r: NextRequest) => Promise<Response>, path: string, body: Json) => {
    const res = await route(post(path, body))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const verify = (email: string, otp: string) => call(verifyOtp, 'verify-otp', { email, otp })
  const otpDoc = (email: string) => adminDb.doc(`attendeeOtpRequests/${email}`).get()
  const drainAfter = async () => { while (h.after.length) await h.after.shift()!() }
  const wrongCode = (code: string) => code.split('').map((c, i) => (i === 0 ? String((Number(c) + 1) % 10) : c)).join('')
  const sessionsFor = async (email: string) =>
    (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', email).get()).docs

  /** A registered attendee email (so request-otp actually issues a code). */
  async function attendee(): Promise<string> {
    const email = `${P}-${++seq}@rd.test`
    emails.push(email)
    const id = `${P}-reg-${seq}`
    regIds.push(id)
    await adminDb.doc(`registrations/${id}`).set({ attendee: { email, name: 'OTP Test' }, eventSlug: `${P}-evt`, status: 'confirmed' })
    return email
  }

  /** Real request-otp → drains the deferred work → returns the code that was "emailed". */
  async function issue(email: string): Promise<string> {
    const r = await call(requestOtp, 'request-otp', { email })
    expect(r).toEqual({ status: 200, body: { success: true } })
    await drainAfter()
    const sent = h.sent.filter(s => s.to === email).at(-1)
    if (!sent) throw new Error('no OTP was issued')
    return sent.code
  }

  /** Plants an OTP record directly (for expiry), using the route's own hashing. */
  async function plant(email: string, code: string, fields: Json = {}) {
    const salt = otpLib.generateSalt()
    await adminDb.doc(`attendeeOtpRequests/${email}`).set({
      normalizedEmail: email, codeHash: otpLib.hashCode(code, salt), salt,
      expiresAt: new Date(Date.now() + 600_000), attempts: 0, createdAt: new Date(), ip: 'test', ...fields,
    })
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    ;({ POST: logout } = await import('@/app/api/attendee/logout/route') as never)
    ;({ GET: me } = await import('@/app/api/attendee/me/route') as never)
    auth   = await import('@/lib/attendee/auth')
    otpLib = await import('@/lib/otp')
    // Read the EFFECTIVE policy rather than hard-coding 5/6 — the shared emulator may hold
    // a runtime override, and the routes obey whatever it says.
    const { getSecurityConfig } = await import('@/lib/config/resolveSecurityConfig')
    sec = await getSecurityConfig()
    expect(sec.otpMaxAttempts).toBeGreaterThanOrEqual(2)
  }, T)

  beforeEach(() => { h.after.length = 0; h.sent.length = 0; h.jar.clear() })

  afterAll(async () => {
    for (const e of emails) {
      await adminDb.doc(`attendeeOtpRequests/${e}`).delete().catch(() => null)
      await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
      for (const s of await sessionsFor(e).catch(() => [])) await s.ref.delete().catch(() => null)
      // Phase 1A delivery log rows (keyed by the HMAC email tag, never the address).
      const { attendeeEmailTag } = await import('@/lib/attendee/authEmailLog')
      const logs = await adminDb.collection('attendeeAuthEmailLogs').where('emailTag', '==', attendeeEmailTag(e)).get().catch(() => null)
      for (const l of logs?.docs ?? []) await l.ref.delete().catch(() => null)
    }
    for (const id of regIds) await adminDb.doc(`registrations/${id}`).delete().catch(() => null)
  }, T)

  // ── Task 1 · the attempt counter is persisted and enforced ────────────────

  it('a wrong code PERSISTS the attempt counter (it used to be rolled back)', async () => {
    const email = await attendee()
    const code  = await issue(email)
    expect((await otpDoc(email)).data()?.attempts).toBe(0)

    await verify(email, wrongCode(code))
    expect((await otpDoc(email)).data()?.attempts).toBe(1)
    await verify(email, wrongCode(code))
    expect((await otpDoc(email)).data()?.attempts).toBe(2)
  }, T)

  it('after the configured maximum, even the CORRECT code is refused and the record is burnt', async () => {
    const email = await attendee()
    const code  = await issue(email)
    for (let i = 0; i < sec.otpMaxAttempts; i++) await verify(email, wrongCode(code))
    expect((await otpDoc(email)).data()?.attempts).toBe(sec.otpMaxAttempts)

    const r = await verify(email, code)
    expect(r.status).toBe(400)
    expect(r.body).toEqual({ error: 'Invalid or expired code.' })
    expect((await otpDoc(email)).exists).toBe(false)          // locked-out record deleted
    expect(h.jar.size).toBe(0)                                // no cookie
    expect(await sessionsFor(email)).toHaveLength(0)          // no session

    // …and it stays unusable: the next try finds nothing.
    expect((await verify(email, code)).status).toBe(400)
  }, T)

  it('an expired code cannot authenticate, and the expired record is deleted', async () => {
    const email = await attendee()
    await plant(email, '1'.repeat(sec.otpDigits), { expiresAt: new Date(Date.now() - 1_000) })

    const r = await verify(email, '1'.repeat(sec.otpDigits))
    expect(r).toEqual({ status: 400, body: { error: 'Invalid or expired code.' } })
    expect((await otpDoc(email)).exists).toBe(false)
    expect(await sessionsFor(email)).toHaveLength(0)
  }, T)

  it('a correct code works ONCE — a replay of the same code is refused', async () => {
    const email = await attendee()
    const code  = await issue(email)

    const ok = await verify(email, code)
    expect(ok).toEqual({ status: 200, body: { authenticated: true, email } })
    expect((await otpDoc(email)).exists).toBe(false)

    h.jar.clear()
    const replay = await verify(email, code)
    expect(replay).toEqual({ status: 400, body: { error: 'Invalid or expired code.' } })
    expect(h.jar.size).toBe(0)
    expect(await sessionsFor(email)).toHaveLength(1)          // only the first one
  }, T)

  it('concurrent wrong guesses are all counted (no lost updates) — the right code still works below the cap', async () => {
    const email = await attendee()
    const code  = await issue(email)
    const n = sec.otpMaxAttempts - 1

    const results = await Promise.all(Array.from({ length: n }, () => verify(email, wrongCode(code))))
    expect(results.every(r => r.status === 400)).toBe(true)
    expect((await otpDoc(email)).data()?.attempts).toBe(n)

    expect((await verify(email, code)).status).toBe(200)
  }, T)

  it('a concurrent burst far above the cap cannot get past it — the right code is refused afterwards', async () => {
    const email = await attendee()
    const code  = await issue(email)

    const burst = await Promise.all(Array.from({ length: sec.otpMaxAttempts * 3 }, () => verify(email, wrongCode(code))))
    expect(burst.every(r => r.status === 400 && r.body.error === 'Invalid or expired code.')).toBe(true)

    const after = await otpDoc(email)
    if (after.exists) expect(after.data()?.attempts).toBeLessThanOrEqual(sec.otpMaxAttempts)

    const r = await verify(email, code)
    expect(r.status).toBe(400)
    expect(await sessionsFor(email)).toHaveLength(0)
  }, T)

  // ── Task 2 · one public failure, whatever the reason ──────────────────────

  it('missing, wrong, expired and locked-out codes return the IDENTICAL status and body', async () => {
    const otp = '2'.repeat(sec.otpDigits)

    const missing = await verify(`${P}-never-sent@rd.test`, otp)

    const wrongEmail = await attendee()
    await plant(wrongEmail, '3'.repeat(sec.otpDigits))
    const wrong = await verify(wrongEmail, otp)

    const expiredEmail = await attendee()
    await plant(expiredEmail, otp, { expiresAt: new Date(Date.now() - 1_000) })
    const expired = await verify(expiredEmail, otp)

    const lockedEmail = await attendee()
    await plant(lockedEmail, otp, { attempts: sec.otpMaxAttempts })
    const locked = await verify(lockedEmail, otp)

    const expected = { status: 400, body: { error: 'Invalid or expired code.' } }
    expect(missing).toEqual(expected)
    expect(wrong).toEqual(expected)
    expect(expired).toEqual(expected)
    expect(locked).toEqual(expected)
    // Explicitly: nothing that would distinguish the cases.
    for (const r of [missing, wrong, expired, locked]) {
      expect(r.body).not.toHaveProperty('attemptsLeft')
      expect(r.body).not.toHaveProperty('code')
    }
  }, T)

  it('every failure honours the response-time floor, including the read-only "missing" case', async () => {
    const t0 = Date.now()
    await verify(`${P}-floor@rd.test`, '4'.repeat(sec.otpDigits))
    expect(Date.now() - t0).toBeGreaterThanOrEqual(290)
  }, T)

  it('the 500 path (transaction failure) honours the same response-time floor and creates no session', async () => {
    // The shared limiter is stubbed in this file, so the route's first transaction IS the
    // OTP check-and-consume; making it fail exercises the infrastructure-error branch.
    const spy = vi.spyOn(adminDb, 'runTransaction').mockRejectedValueOnce(new Error('firestore unavailable'))
    try {
      const t0 = Date.now()
      const r  = await verify(`${P}-floor500@rd.test`, '5'.repeat(sec.otpDigits))
      const elapsed = Date.now() - t0
      expect(spy).toHaveBeenCalledTimes(1)
      expect(r).toEqual({ status: 500, body: { error: 'Could not verify the code. Please try again.' } })
      expect(elapsed).toBeGreaterThanOrEqual(290)
      expect(h.jar.size).toBe(0)
    } finally {
      spy.mockRestore()
    }
  }, T)

  it('request-otp answers identically for unknown and registered emails, and defers ALL email-dependent work', async () => {
    const known   = await attendee()
    const unknown = `${P}-unknown@rd.test`
    emails.push(unknown)

    const a = await call(requestOtp, 'request-otp', { email: known })
    const b = await call(requestOtp, 'request-otp', { email: unknown })
    expect(a).toEqual(b)
    expect(a).toEqual({ status: 200, body: { success: true } })

    // Nothing has been written yet — the work is queued, not done.
    expect(h.after).toHaveLength(2)
    expect((await otpDoc(known)).exists).toBe(false)

    await drainAfter()
    expect((await otpDoc(known)).exists).toBe(true)
    expect((await otpDoc(unknown)).exists).toBe(false)
    expect(h.sent.map(s => s.to)).toEqual([known])
  }, T)

  // ── Session behaviour is unchanged ────────────────────────────────────────

  it('a successful verification creates a valid server-side session; logout destroys it', async () => {
    const email = await attendee()
    const code  = await issue(email)
    expect((await verify(email, code)).status).toBe(200)

    // Signed cookie set, backed by an attendeeSessions record.
    const cookie = h.jar.get(auth.ATTENDEE_COOKIE)
    expect(cookie).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/)
    const [sessionId] = cookie!.split('.')
    const rec = await adminDb.doc(`attendeeSessions/${sessionId}`).get()
    expect(rec.exists).toBe(true)
    expect(rec.data()?.attendeeEmailNormalized).toBe(email)

    expect(await auth.verifyAttendeeSession()).toEqual({ sessionId, email, normalizedEmail: email })
    expect(await (await me()).json()).toEqual({ authenticated: true, email })

    // A tampered signature is refused.
    h.jar.set(auth.ATTENDEE_COOKIE, `${sessionId}.${'0'.repeat(64)}`)
    expect(await auth.verifyAttendeeSession()).toBeNull()
    h.jar.set(auth.ATTENDEE_COOKIE, cookie!)

    expect(await (await logout()).json()).toEqual({ success: true })
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(false)
    expect((await adminDb.doc(`attendeeSessions/${sessionId}`).get()).exists).toBe(false)
    expect(await auth.verifyAttendeeSession()).toBeNull()
    expect(await (await me()).json()).toEqual({ authenticated: false })

    // Re-presenting the old cookie after logout does not revive the session.
    h.jar.set(auth.ATTENDEE_COOKIE, cookie!)
    expect(await auth.verifyAttendeeSession()).toBeNull()
  }, T)
})
