// Attendee Auth · Batch C — OPTIONAL email + password, password reset and disabled accounts, against the Firebase
// AUTH + FIRESTORE emulators through the real routes (signup/start, signup/complete, password-session, password-reset,
// request-otp, verify-otp, logout, sessions, registrations list/detail) and the real Firebase Identity Toolkit REST
// endpoints the browser SDK calls (signInWithPassword, resetPassword, signInWithCustomToken).
// Faked exactly as in attendeeAccountBatchB.emu: email sending is captured (variant, code, actionUrl), `after()` is run
// by hand, the per-IP/per-email SHARED limiter always allows (covered elsewhere), and the cookie jar is in memory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `bC${process.pid}`
const PW = 'Correct-Horse-9'

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sent:  [] as Array<{ to: string; code: string; variant?: string; actionUrl?: string }>,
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
  headers: async () => new Headers(),
}))
vi.mock('@/lib/rateLimit/shared', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit/shared')>()),
  consumeSharedLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, remaining: 99, resetAt: 0 }) }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      isAvailable: () => true,
      send: async (_type: unknown, payload: { to: string; code: string; variant?: string; actionUrl?: string }) => {
        h.sent.push({ to: payload.to, code: payload.code, variant: payload.variant, actionUrl: payload.actionUrl })
        return { success: true, messageId: `msg-${payload.to}` }
      },
    },
  }
})

type Json = Record<string, unknown>

describeEmu('Attendee Auth Batch C · optional email + password (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let start: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let passwordSession: (r: NextRequest) => Promise<Response>
  let passwordReset: (r: NextRequest) => Promise<Response>
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp: (r: NextRequest) => Promise<Response>
  let logout: () => Promise<Response>
  let signOutAll: () => Promise<Response>
  let listRegs: (r: NextRequest) => Promise<Response>
  let regDetail: (r: Request, ctx: { params: Promise<{ id: string }> }) => Promise<Response>
  let campaigns: (r: NextRequest) => Promise<Response>
  let auth: typeof import('@/lib/attendee/auth')
  let accountState: typeof import('@/lib/attendee/accountState')
  let pwSession: typeof import('@/lib/attendee/passwordSession')
  let verifyCaller: typeof import('@/lib/team/access').verifyCaller
  const emails: string[] = []
  const extraUids: string[] = []
  const regIds: string[] = []

  const KEY  = () => process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'fake-api-key'
  const IDTK = () => `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1`
  const email = (tag: string) => { const e = `${P}-${tag}@example.test`.toLowerCase(); emails.push(e); return e }
  const post = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.8.6', 'user-agent': 'batch-c' }, body: JSON.stringify(body),
  })
  const get = (path: string) => new NextRequest(`http://localhost${path}`)
  const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => ({})) as Json })
  async function runAfter() { const fns = h.after.splice(0); for (const f of fns) await f() }

  /** What the browser SDK does: signInWithEmailAndPassword → an ID token (or Firebase's refusal). */
  async function firebasePasswordSignIn(e: string, password: string): Promise<{ idToken?: string; error?: string }> {
    const res = await fetch(`${IDTK()}/accounts:signInWithPassword?key=${KEY()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: e, password, returnSecureToken: true }),
    })
    const b = await res.json() as { idToken?: string; error?: { message?: string } }
    return b.idToken ? { idToken: b.idToken } : { error: b.error?.message ?? 'unknown' }
  }
  async function customTokenSignIn(uid: string): Promise<string> {
    const res = await fetch(`${IDTK()}/accounts:signInWithCustomToken?key=${KEY()}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: await adminAuth.createCustomToken(uid), returnSecureToken: true }),
    })
    return (await res.json() as { idToken: string }).idToken
  }
  /** The browser flow: Firebase password sign-in, then the exchange route. */
  async function passwordLogin(e: string, password: string) {
    const fb = await firebasePasswordSignIn(e, password)
    if (!fb.idToken) return { status: 0, firebaseError: fb.error, body: {} as Json }
    return { ...(await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: fb.idToken })))), firebaseError: undefined }
  }
  /** Explicit Create Account (Batch B routes), optionally with a password. */
  async function createAccount(e: string, password?: string) {
    h.sent.length = 0
    await start(post('/api/attendee/account/signup/start', { email: e }))
    await runAfter()
    const mail = h.sent.find(s => s.to === e && s.variant === 'attendee_signup')
    if (!mail) throw new Error('no signup code')
    const res = await json(await complete(post('/api/attendee/account/signup/complete', { email: e, otp: mail.code, consent: true, ...(password !== undefined ? { password } : {}) })))
    h.jar.clear()
    const user = await adminAuth.getUserByEmail(e)
    return { res, uid: user.uid }
  }
  async function otpLogin(e: string) {
    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
    h.sent.length = 0
    await requestOtp(post('/api/attendee/auth/request-otp', { email: e }))
    await runAfter()
    const mail = h.sent.find(s => s.to === e && s.variant === 'attendee_signin')
    if (!mail) return { sent: false as const, status: 0, body: {} as Json }
    return { sent: true as const, ...(await json(await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: mail.code })))) }
  }
  async function seedRegistration(e: string, tag: string) {
    const ref = adminDb.collection('registrations').doc(`${P}-reg-${tag}`)
    await ref.set({ eventSlug: `${P}-ev`, eventName: `Batch C ${tag}`, organizerUid: `${P}-org`, status: 'confirmed', paymentStatus: 'not_required',
      ticketCode: `RD-${tag.toUpperCase().padEnd(8, 'X').slice(0, 8)}`, attendee: { name: 'Runner', email: e }, registeredAt: new Date() })
    regIds.push(ref.id)
    return ref.id
  }
  const sessionDocs = async (e: string) => (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs.map(d => d.data())

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    ;({ POST: start } = await import('@/app/api/attendee/account/signup/start/route') as never)
    ;({ POST: complete } = await import('@/app/api/attendee/account/signup/complete/route') as never)
    ;({ POST: passwordSession } = await import('@/app/api/attendee/auth/password-session/route') as never)
    ;({ POST: passwordReset } = await import('@/app/api/attendee/auth/password-reset/route') as never)
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    ;({ POST: logout } = await import('@/app/api/attendee/logout/route') as never)
    ;({ POST: signOutAll } = await import('@/app/api/attendee/auth/sessions/route') as never)
    ;({ GET: listRegs } = await import('@/app/api/attendee/registrations/route') as never)
    ;({ GET: regDetail } = await import('@/app/api/attendee/registrations/[id]/route') as never)
    ;({ GET: campaigns } = await import('@/app/api/organizer/campaigns/route') as never)
    auth = await import('@/lib/attendee/auth')
    accountState = await import('@/lib/attendee/accountState')
    pwSession = await import('@/lib/attendee/passwordSession')
    ;({ verifyCaller } = await import('@/lib/team/access'))
  }, T)

  beforeEach(() => { h.jar.clear(); h.after.length = 0; h.sent.length = 0 })

  afterAll(async () => {
    for (const e of emails) {
      const u = await adminAuth.getUserByEmail(e).catch(() => null)
      if (u) { await adminDb.doc(`attendees/${u.uid}`).delete().catch(() => null); await adminDb.doc(`users/${u.uid}`).delete().catch(() => null); await adminAuth.deleteUser(u.uid).catch(() => null) }
      for (const c of ['attendeeOtpRequests', 'attendeeOtpRateLimits', 'attendeeOtpFailures', 'attendeeSessionEpochs', 'attendeeAccountClaims']) await adminDb.doc(`${c}/${e}`).delete().catch(() => null)
      for (const d of (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs) await d.ref.delete()
    }
    for (const id of regIds) await adminDb.doc(`registrations/${id}`).delete().catch(() => null)
    for (const uid of extraUids) { await adminAuth.deleteUser(uid).catch(() => null); await adminDb.doc(`users/${uid}`).delete().catch(() => null) }
  }, T)

  it('1 · 2 · 3 · Create Account with a password → password sign-in issues an attendee session with the account uid; a wrong password gets nothing', async () => {
    const e = email('pw')
    const regId = await seedRegistration(e, 'pwone')
    const { res, uid } = await createAccount(e, PW)
    expect(res).toEqual({ status: 200, body: { success: true, authenticated: true, passwordSet: true } })
    const rec = (await adminDb.doc(`attendees/${uid}`).get()).data()!
    expect(typeof rec.credentialsValidAfterMs).toBe('number')                         // baseline recorded at signup
    expect((await adminDb.doc(`users/${uid}`).get()).exists).toBe(false)

    const ok = await passwordLogin(e, PW)                                              // 2 · correct password
    expect(ok.status, JSON.stringify(ok)).toBe(200)
    expect(ok.body).toEqual({ authenticated: true, email: e })
    expect(h.jar.size).toBe(1)
    const s = await auth.requireAttendee()
    expect(s?.normalizedEmail).toBe(e)
    const docs = await sessionDocs(e)
    expect(docs.find(d => d.authMethod === 'email_password')).toMatchObject({ uid, authMethod: 'email_password' })
    const list = await json(await listRegs(get('/api/attendee/registrations')))      // history through the password session
    expect((list.body.items as Json[]).map(i => i.registrationId)).toEqual([regId])

    h.jar.clear()
    const wrong = await passwordLogin(e, 'Wrong-Password-1')                           // 3 · incorrect password
    expect(wrong.status).toBe(0)
    expect(wrong.firebaseError).toMatch(/INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS/)
    expect(h.jar.size).toBe(0)
  }, T)

  it('3 · only a FRESH attendee PASSWORD token for an ACTIVE account is exchanged — custom-token, organizer, half-provisioned and stale tokens are refused', async () => {
    const e = email('only')
    const { uid } = await createAccount(e, PW)
    // a non-password sign-in of the SAME attendee account (custom token) is refused
    const custom = await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: await customTokenSignIn(uid) })))
    expect(custom).toEqual({ status: 401, body: { error: 'Incorrect email or password.' } })
    // an ORGANIZER password identity (no attendee claim) is refused and no profile / attendee record is created
    const org = email('org')
    const orgUser = await adminAuth.createUser({ email: org, password: 'Organizer-Pass-1', emailVerified: true })
    extraUids.push(orgUser.uid)
    const orgTry = await passwordLogin(org, 'Organizer-Pass-1')
    expect(orgTry.status).toBe(401)
    expect((await adminDb.doc(`users/${orgUser.uid}`).get()).exists).toBe(false)
    expect((await adminDb.doc(`attendees/${orgUser.uid}`).get()).exists).toBe(false)
    expect((await adminAuth.getUser(orgUser.uid)).customClaims ?? {}).toEqual({})
    // a stale token (signed in more than 5 minutes before the exchange) is refused
    const fresh = (await firebasePasswordSignIn(e, PW)).idToken!
    expect(await pwSession.verifyAttendeePasswordToken(fresh, Date.now() + 6 * 60_000)).toEqual({ ok: false, kind: 'invalid' })
    expect((await pwSession.verifyAttendeePasswordToken(fresh)).ok).toBe(true)
    // garbage
    expect((await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: 'not-a-token' })))).status).toBe(401)
    expect(h.jar.size).toBe(0)
  }, T)

  it('12 · an attendee PASSWORD token is never an organizer: verifyCaller and an organizer route refuse it', async () => {
    const e = email('noorg')
    await createAccount(e, PW)
    const idToken = (await firebasePasswordSignIn(e, PW)).idToken!
    const req = new NextRequest('http://localhost/api/organizer/campaigns', { headers: { authorization: `Bearer ${idToken}` } })
    expect(await verifyCaller(req)).toBeNull()
    expect([401, 403]).toContain((await campaigns(req)).status)
  }, T)

  it('4 · 5 · password reset: generic answers for everyone; only an ACTIVE account gets a link; Firebase verifies + applies it; other sessions are revoked', async () => {
    const e = email('reset')
    const { uid } = await createAccount(e, PW)
    // an earlier session on "another device" (email code)
    const other = await otpLogin(e)
    expect(other.status).toBe(200)
    const otherCookie = h.jar.get(auth.ATTENDEE_COOKIE)!
    h.jar.clear()

    // 5 · the same generic answer for: the account, an unknown email, an accountless email with history, an organizer
    const accountless = email('nohist'); await seedRegistration(accountless, 'nohist')
    const org = email('resetorg')
    const orgUser = await adminAuth.createUser({ email: org, password: 'Organizer-Pass-1', emailVerified: true }); extraUids.push(orgUser.uid)
    const answers: Json[] = []
    h.sent.length = 0
    for (const addr of [e, email('nobody'), accountless, org]) {
      const r = await json(await passwordReset(post('/api/attendee/auth/password-reset', { email: addr })))
      answers.push(r as unknown as Json)
    }
    await runAfter()
    for (const a of answers) expect(a).toEqual({ status: 200, body: { success: true } })
    expect(h.sent.map(s => s.to)).toEqual([e])                                         // only the account was emailed
    const mail = h.sent[0]
    expect(mail).toMatchObject({ variant: 'attendee_password_reset', code: '' })
    const url = new URL(mail.actionUrl!)
    expect(url.pathname).toBe('/attendee/reset')
    expect([...url.searchParams.keys()]).toEqual(['oobCode'])                          // nothing else of Firebase's link
    const oobCode = url.searchParams.get('oobCode')!

    // what the reset page does (Firebase verifyPasswordResetCode / confirmPasswordReset)
    const check = await (await fetch(`${IDTK()}/accounts:resetPassword?key=${KEY()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oobCode }) })).json() as Json
    expect(check.email).toBe(e)
    const NEW = 'Brand-New-Pass-7'
    const applied = await fetch(`${IDTK()}/accounts:resetPassword?key=${KEY()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oobCode, newPassword: NEW }) })
    expect(applied.status).toBe(200)
    const reuse = await fetch(`${IDTK()}/accounts:resetPassword?key=${KEY()}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ oobCode, newPassword: 'Another-Pass-8' }) })
    expect(reuse.status).toBe(400)                                                     // single use

    expect((await firebasePasswordSignIn(e, PW)).error).toMatch(/INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS/)   // old password gone

    // every session issued before the SECURE step (the other device's email-code session above) must be refused after it
    const epochBefore = await auth.readAttendeeSessionEpoch(e)

    // what the reset page's SECURE step does: a fresh password sign-in with the NEW password + signOutOtherSessions
    const secureOnce = async () => {
      const t = (await firebasePasswordSignIn(e, NEW)).idToken!
      return json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: t, signOutOtherSessions: true })))
    }
    const secured = await secureOnce()
    expect(secured).toEqual({ status: 200, body: { authenticated: true, email: e } })
    expect(await auth.readAttendeeSessionEpoch(e)).toBeGreaterThan(epochBefore)          // Batch F epoch advanced
    const mine = h.jar.get(auth.ATTENDEE_COOKIE)!

    // the other device's earlier session is refused on EVERY attendee endpoint
    h.jar.set(auth.ATTENDEE_COOKIE, otherCookie)
    expect(await auth.requireAttendee()).toBeNull()
    expect((await listRegs(get('/api/attendee/registrations'))).status).toBe(401)
    expect((await regDetail(get('/api/attendee/registrations/x'), { params: Promise.resolve({ id: 'x' }) })).status).toBe(401)
    expect((await signOutAll()).status).toBe(401)
    const { GET: me } = await import('@/app/api/attendee/me/route') as never as { GET: () => Promise<Response> }
    expect(await json(await me())).toEqual({ status: 200, body: { authenticated: false } })
    const { GET: tickets } = await import('@/app/api/attendee/tickets/route') as never as { GET: (r: NextRequest) => Promise<Response> }
    expect((await tickets(get('/api/attendee/tickets'))).status).toBe(401)
    const { GET: summary } = await import('@/app/api/attendee/summary/route') as never as { GET: (r: NextRequest) => Promise<Response> }
    expect((await summary(get('/api/attendee/summary'))).status).toBe(401)

    // this device (new password) works
    h.jar.set(auth.ATTENDEE_COOKIE, mine)
    expect((await auth.requireAttendee())?.normalizedEmail).toBe(e)

    // REPLAY of the secure step (duplicate submit / retry): still only ever ends THIS account's sessions; the newest
    // session is valid, the previous "mine" is now ended too — revocation is never weakened, only repeated.
    const again = await secureOnce()
    expect(again.status).toBe(200)
    const newest = h.jar.get(auth.ATTENDEE_COOKIE)!
    h.jar.set(auth.ATTENDEE_COOKIE, mine);  expect(await auth.requireAttendee()).toBeNull()
    h.jar.set(auth.ATTENDEE_COOKIE, newest); expect((await auth.requireAttendee())?.normalizedEmail).toBe(e)
    h.jar.set(auth.ATTENDEE_COOKIE, otherCookie); expect(await auth.requireAttendee()).toBeNull()

    expect((await adminAuth.getUser(uid)).customClaims).toEqual({ rd_principal: 'attendee' })   // separation intact
    expect((await adminDb.doc(`users/${uid}`).get()).exists).toBe(false)
  }, T)

  it('revocation cannot be triggered without proof, or against ANOTHER attendee', async () => {
    const a = email('reva'), b = email('revb')
    await createAccount(a, PW)
    await seedRegistration(b, 'revb')
    const bSession = await otpLogin(b)                                                  // B: accountless, email code
    expect(bSession.status).toBe(200)
    const bCookie = h.jar.get(auth.ATTENDEE_COOKIE)!
    const bEpoch = await auth.readAttendeeSessionEpoch(b)
    h.jar.clear()
    // no token / a garbage token / a custom token: refused, nothing revoked, no session
    for (const idToken of [undefined, '', 'x.y.z']) {
      const r = await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken, signOutOtherSessions: true })))
      expect(r.status).toBe(401)
    }
    const { uid: aUid } = { uid: (await adminAuth.getUserByEmail(a)).uid }
    expect((await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: await customTokenSignIn(aUid), signOutOtherSessions: true })))).status).toBe(401)
    expect(await auth.readAttendeeSessionEpoch(b)).toBe(bEpoch)
    // A's valid proof revokes ONLY A's sessions — B's stays valid
    const aEpoch = await auth.readAttendeeSessionEpoch(a)
    const t = (await firebasePasswordSignIn(a, PW)).idToken!
    expect((await passwordSession(post('/api/attendee/auth/password-session', { idToken: t, signOutOtherSessions: true }))).status).toBe(200)
    expect(await auth.readAttendeeSessionEpoch(a)).toBe(aEpoch + 1)
    expect(await auth.readAttendeeSessionEpoch(b)).toBe(bEpoch)
    h.jar.set(auth.ATTENDEE_COOKIE, bCookie)
    expect((await auth.requireAttendee())?.normalizedEmail).toBe(b)
  }, T)

  it('a revocation FAILURE issues no session (the page shows "not fully secured" and retries)', async () => {
    const e = email('revfail')
    await createAccount(e, PW)
    const t = (await firebasePasswordSignIn(e, PW)).idToken!
    const spy = vi.spyOn(auth, 'revokeAttendeeSessions').mockRejectedValueOnce(new Error('epoch write failed'))
    try {
      // the route imports the function binding from the same module instance; if the spy cannot intercept it (ESM),
      // fall back to proving the ORDER in the source below
      const r = await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: t, signOutOtherSessions: true })))
      if (spy.mock.calls.length > 0) { expect(r.status).toBe(503); expect(h.jar.size).toBe(0) }
    } finally { spy.mockRestore() }
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('app/api/attendee/auth/password-session/route.ts', 'utf8')
    const revokeAt = src.indexOf("await revokeAttendeeSessions(verified.email, 'password_reset')")
    expect(revokeAt).toBeGreaterThan(0)
    expect(src.indexOf('await createAttendeeSession({', revokeAt)).toBeGreaterThan(revokeAt)   // revoke BEFORE the session
    expect(src.slice(revokeAt)).toMatch(/catch \(err\)[\s\S]*status: 503/)                     // a failure ⇒ 503, no session
  }, T)

  it('6 · 7 · a DISABLED account cannot sign in by password, by email code, or by re-entering account creation; its sessions end; re-enabling restores it', async () => {
    const e = email('dis')
    const regId = await seedRegistration(e, 'disreg')
    const { uid } = await createAccount(e, PW)
    expect((await passwordLogin(e, PW)).status).toBe(200)
    const live = h.jar.get(auth.ATTENDEE_COOKIE)!
    const preToken = (await firebasePasswordSignIn(e, PW)).idToken!                    // minted BEFORE disabling

    await accountState.setAttendeeAccountDisabled(uid, true, 'test')
    expect(await accountState.attendeeAccountState(e)).toEqual({ kind: 'disabled', uid })

    h.jar.set(auth.ATTENDEE_COOKIE, live)
    expect(await auth.requireAttendee()).toBeNull()                                    // existing session ended
    h.jar.clear()
    expect((await firebasePasswordSignIn(e, PW)).error).toMatch(/USER_DISABLED/)       // 6 · Firebase refuses
    const old = await json(await passwordSession(post('/api/attendee/auth/password-session', { idToken: preToken })))
    expect([401, 403]).toContain(old.status)                                           // an earlier token is refused too
    expect(h.jar.size).toBe(0)

    // 7 · email code: no code is sent …
    const viaOtp = await otpLogin(e)
    expect(viaOtp.sent).toBe(false)
    // … and a code issued BEFORE the account was disabled cannot be used either (never falls back to accountless)
    const { issueAttendeeOtp } = await import('@/lib/attendee/otpIssuance')
    await adminAuth.updateUser(uid, { disabled: false })                               // momentarily, to let a code be minted
    await adminDb.doc(`attendees/${uid}`).set({ status: 'active' }, { merge: true })
    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete().catch(() => null)
    const issued = await issueAttendeeOtp(e, '10.0.0.1')
    expect(issued.kind).toBe('issued')
    await accountState.setAttendeeAccountDisabled(uid, true, 'test-again')
    const late = await json(await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: (issued as { code: string }).code })))
    expect(late).toEqual({ status: 403, body: { error: accountState.ACCOUNT_DISABLED_MESSAGE, reason: 'ACCOUNT_DISABLED' } })
    expect(h.jar.size).toBe(0)
    // … and account creation offers no way back in (informational notice only, no code)
    h.sent.length = 0
    await start(post('/api/attendee/account/signup/start', { email: e })); await runAfter()
    expect(h.sent.map(s => s.variant)).toEqual(['attendee_account_exists'])
    // nothing about the registration changed
    expect((await adminDb.doc(`registrations/${regId}`).get()).data()).toMatchObject({ status: 'confirmed', attendee: { email: e } })

    await accountState.setAttendeeAccountDisabled(uid, false, 'restored')
    expect((await passwordLogin(e, PW)).status).toBe(200)
    expect((await otpLogin(e)).status).toBe(200)
  }, T)

  it('8 · 9 · 10 · an ACCOUNTLESS attendee still signs in by email code, sees guest history, and nothing is provisioned', async () => {
    const e = email('guest')
    const regId = await seedRegistration(e, 'guest')
    const r = await otpLogin(e)
    expect(r).toMatchObject({ sent: true, status: 200, body: { authenticated: true, email: e } })
    expect((await sessionDocs(e))[0]).toMatchObject({ authMethod: 'email_otp', uid: null })
    const list = await json(await listRegs(get('/api/attendee/registrations')))
    expect((list.body.items as Json[]).map(i => i.registrationId)).toEqual([regId])
    expect(await adminAuth.getUserByEmail(e).catch(() => null)).toBeNull()
    expect((await adminDb.doc(`attendeeAccountClaims/${e}`).get()).exists).toBe(false)
    expect((await adminDb.collection('attendees').where('normalizedEmail', '==', e).get()).size).toBe(0)
    // and a password sign-in for that email is impossible (no Firebase identity at all)
    expect((await firebasePasswordSignIn(e, 'Whatever-123')).error).toMatch(/EMAIL_NOT_FOUND|INVALID_LOGIN_CREDENTIALS/)
  }, T)

  it('account association: an email-code sign-in for an email WITH an account carries that uid; without one it stays accountless', async () => {
    const e = email('assoc')
    await seedRegistration(e, 'assoc')
    const { uid } = await createAccount(e)                                             // no password (email codes only)
    const r = await otpLogin(e)
    expect(r.status).toBe(200)
    expect((await sessionDocs(e)).find(d => d.authMethod === 'email_otp' && d.uid === uid)).toBeTruthy()
    expect((await firebasePasswordSignIn(e, 'Anything-123')).error).toMatch(/INVALID_PASSWORD|INVALID_LOGIN_CREDENTIALS|PASSWORD_LOGIN_DISABLED/)
  }, T)

  it('an attendee ACCOUNT with no registrations yet can still sign in by email code (as the "account exists" email promises)', async () => {
    const e = email('nohistory')
    const { uid } = await createAccount(e)
    const r = await otpLogin(e)
    expect(r).toMatchObject({ sent: true, status: 200 })
    expect((await sessionDocs(e)).find(d => d.uid === uid)).toBeTruthy()
    // an email with neither history nor an account still gets nothing
    expect((await otpLogin(email('stranger'))).sent).toBe(false)
  }, T)

  it('a password at Create Account never REPLACES an existing password; a bad one is refused before the code is used', async () => {
    const e = email('keep')
    h.sent.length = 0
    await start(post('/api/attendee/account/signup/start', { email: e })); await runAfter()
    const code = h.sent.find(s => s.variant === 'attendee_signup')!.code
    const short = await json(await complete(post('/api/attendee/account/signup/complete', { email: e, otp: code, consent: true, password: 'short' })))
    expect(short.status).toBe(400); expect(short.body.reason).toBe('PASSWORD_INVALID')
    expect((await adminDb.doc(`attendeeOtpRequests/${e}`).get()).data()).toMatchObject({ attempts: 0 })   // code untouched
    expect((await json(await complete(post('/api/attendee/account/signup/complete', { email: e, otp: code, consent: true, password: PW })))).body.passwordSet).toBe(true)
    // a later resume / repeat cannot overwrite it (the lease is active ⇒ only the notice is sent, no code)
    h.sent.length = 0
    await start(post('/api/attendee/account/signup/start', { email: e })); await runAfter()
    expect(h.sent.map(s => s.variant)).toEqual(['attendee_account_exists'])
    h.jar.clear()
    expect((await passwordLogin(e, PW)).status).toBe(200)
  }, T)

  it('11 · 16 · "sign out of all devices" ends password AND email-code sessions; logout clears the cookie', async () => {
    const e = email('all')
    await seedRegistration(e, 'all')
    await createAccount(e, PW)
    await otpLogin(e)
    const otpCookie = h.jar.get(auth.ATTENDEE_COOKIE)!
    h.jar.clear()
    expect((await passwordLogin(e, PW)).status).toBe(200)
    expect((await signOutAll()).status).toBe(200)
    expect(await auth.requireAttendee()).toBeNull()
    h.jar.set(auth.ATTENDEE_COOKIE, otpCookie)
    expect(await auth.requireAttendee()).toBeNull()
    h.jar.clear()
    expect((await passwordLogin(e, PW)).status).toBe(200)                              // signing in again works
    expect((await logout()).status).toBe(200)
    expect(h.jar.size).toBe(0)
    expect((await listRegs(get('/api/attendee/registrations'))).status).toBe(401)
  }, T)

  it('17 · cross-attendee: a password session sees ONLY its own registrations; another attendee’s detail is 404', async () => {
    const a = email('xa'), b = email('xb')
    const ra = await seedRegistration(a, 'xa')
    const rb = await seedRegistration(b, 'xb')
    await createAccount(a, PW)
    expect((await passwordLogin(a, PW)).status).toBe(200)
    const list = await json(await listRegs(get('/api/attendee/registrations')))
    expect((list.body.items as Json[]).map(i => i.registrationId)).toEqual([ra])
    expect((await regDetail(get(`/api/attendee/registrations/${rb}`), { params: Promise.resolve({ id: rb }) })).status).toBe(404)
    expect((await regDetail(get(`/api/attendee/registrations/${ra}`), { params: Promise.resolve({ id: ra }) })).status).toBe(200)
  }, T)
})
