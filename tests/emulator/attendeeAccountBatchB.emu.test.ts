// Attendee Auth · Batch B — explicit attendee account creation against the Firebase AUTH + FIRESTORE emulators,
// through the real routes (signup/start, signup/complete, request-otp, verify-otp).
// External effects are faked exactly as in attendeeOtpAuth.emu: email sending is captured (with its variant), `after()`
// is run by hand, the per-IP limiter always allows (covered elsewhere; per-EMAIL cooldown/caps are NOT mocked), and the
// cookie jar is in memory.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST && process.env.FIREBASE_AUTH_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `bB${process.pid}`

const h = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  sent:  [] as Array<{ to: string; code: string; variant?: string }>,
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
      send: async (_type: unknown, payload: { to: string; code: string; variant?: string }) => {
        h.sent.push({ to: payload.to, code: payload.code, variant: payload.variant })
        return { success: true, messageId: `msg-${payload.to}` }
      },
    },
  }
})

describeEmu('Attendee Auth Batch B · explicit account creation (emulator)', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let adminAuth: import('firebase-admin/auth').Auth
  let start: (r: NextRequest) => Promise<Response>
  let complete: (r: NextRequest) => Promise<Response>
  let requestOtp: (r: NextRequest) => Promise<Response>
  let verifyOtp: (r: NextRequest) => Promise<Response>
  let auth: typeof import('@/lib/attendee/auth')
  let provisioning: typeof import('@/lib/attendee/accountProvisioning')
  let verifyCaller: typeof import('@/lib/team/access').verifyCaller
  const emails: string[] = []
  const extraUids: string[] = []

  const email = (tag: string) => { const e = `${P}-${tag}@example.test`.toLowerCase(); emails.push(e); return e }
  const post = (path: string, body: unknown) => new NextRequest(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.9.8.5' }, body: JSON.stringify(body),
  })
  async function runAfter() { const fns = h.after.splice(0); for (const f of fns) await f() }
  async function startFor(e: string) {
    h.sent.length = 0
    const res = await start(post('/api/attendee/account/signup/start', { email: e }))
    const body = await res.json()
    await runAfter()
    return { status: res.status, body, mail: h.sent.find(s => s.to === e) ?? null }
  }
  const completeFor = async (e: string, otp: string, consent: unknown = true) => {
    const res = await complete(post('/api/attendee/account/signup/complete', { email: e, otp, consent }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> }
  }
  const wrong = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(code.length, '0')
  const userFor = async (e: string) => adminAuth.getUserByEmail(e).catch(() => null)
  async function idTokenFor(uid: string): Promise<string> {
    const key = process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? 'fake-api-key'
    const res = await fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${key}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: await adminAuth.createCustomToken(uid), returnSecureToken: true }) })
    return (await res.json() as { idToken: string }).idToken
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb, adminAuth } = await import('@/lib/firebase/admin'))
    ;({ POST: start } = await import('@/app/api/attendee/account/signup/start/route') as never)
    ;({ POST: complete } = await import('@/app/api/attendee/account/signup/complete/route') as never)
    ;({ POST: requestOtp } = await import('@/app/api/attendee/auth/request-otp/route') as never)
    ;({ POST: verifyOtp } = await import('@/app/api/attendee/auth/verify-otp/route') as never)
    auth = await import('@/lib/attendee/auth')
    provisioning = await import('@/lib/attendee/accountProvisioning')
    ;({ verifyCaller } = await import('@/lib/team/access'))
  }, T)

  beforeEach(() => { h.jar.clear(); h.after.length = 0; h.sent.length = 0 })

  afterAll(async () => {
    for (const e of emails) {
      const u = await userFor(e)
      if (u) { await adminDb.doc(`attendees/${u.uid}`).delete().catch(() => null); await adminDb.doc(`users/${u.uid}`).delete().catch(() => null); await adminAuth.deleteUser(u.uid).catch(() => null) }
      for (const c of ['attendeeOtpRequests', 'attendeeOtpRateLimits', 'attendeeOtpFailures', 'attendeeSessionEpochs', 'attendeeAccountClaims']) await adminDb.doc(`${c}/${e}`).delete().catch(() => null)
      for (const d of (await adminDb.collection('attendeeSessions').where('attendeeEmailNormalized', '==', e).get()).docs) await d.ref.delete()
      for (const d of (await adminDb.collection('registrations').where('attendee.email', '==', e).get()).docs) await d.ref.delete()
    }
    for (const uid of extraUids) { await adminAuth.deleteUser(uid).catch(() => null); await adminDb.doc(`attendees/${uid}`).delete().catch(() => null) }
  }, T)

  it('1, 2, 3, 9–12 · consent and a correct code are BOTH required; then a complete, enabled attendee identity + session', async () => {
    const e = email('happy')
    const s = await startFor(e)
    expect(s.status).toBe(200); expect(s.body).toEqual({ success: true })
    expect(s.mail).toMatchObject({ variant: 'attendee_signup' })
    const code = s.mail!.code
    expect(await userFor(e)).toBeNull()                                                     // nothing created at start

    const noConsent = await completeFor(e, code, false)                                     // 2 · consent first
    expect(noConsent.status).toBe(400); expect(noConsent.body.reason).toBe('CONSENT_REQUIRED')
    expect((await adminDb.doc(`attendeeOtpRequests/${e}`).get()).data()).toMatchObject({ attempts: 0, purpose: 'signup' })   // code untouched
    for (const c of [null, 'true', 1, 'yes']) expect((await completeFor(e, code, c)).body.reason).toBe('CONSENT_REQUIRED')   // only the literal true
    expect(await userFor(e)).toBeNull()

    const bad = await completeFor(e, wrong(code))                                            // 3 · wrong code
    expect(bad.status).toBe(400); expect(bad.body).toEqual({ error: 'Invalid or expired code.' })
    expect(await userFor(e)).toBeNull()

    const ok = await completeFor(e, code)
    expect(ok.status).toBe(200); expect(ok.body).toEqual({ success: true, authenticated: true })
    const u = (await userFor(e))!
    expect(u.disabled).toBe(false); expect(u.emailVerified).toBe(true)
    expect(u.customClaims).toEqual({ rd_principal: 'attendee' })                            // 9
    expect((await adminDb.doc(`attendees/${u.uid}`).get()).data()).toMatchObject({         // 10
      uid: u.uid, normalizedEmail: e, principal: 'attendee', status: 'active', createdVia: 'email_code_signup', consent: { version: 'attendee-account-v1' },
    })
    expect((await adminDb.doc(`users/${u.uid}`).get()).exists).toBe(false)                 // 11
    const sid = h.jar.get(auth.ATTENDEE_COOKIE)!.split('.')[0]                              // Batch F session, with the account uid
    expect((await adminDb.doc(`attendeeSessions/${sid}`).get()).data()).toMatchObject({ attendeeEmailNormalized: e, authMethod: 'email_otp', uid: u.uid, epoch: 0 })
    expect(await auth.requireAttendee()).not.toBeNull()
    // Batch A: the new attendee principal is never an organizer
    expect(await verifyCaller(new Request('http://x/api/organizer/events', { headers: { authorization: `Bearer ${await idTokenFor(u.uid)}` } }))).toBeNull()

    // 5 · the code is single-use
    expect((await completeFor(e, code)).status).toBe(400)
    // 23 · Batch F revocation still applies to the account's session
    await auth.revokeAttendeeSessions(e, 'batch-b-test')
    expect(await auth.requireAttendee()).toBeNull()
  }, T)

  it('4 · an expired account code is rejected and creates nothing', async () => {
    const e = email('expired')
    const { mail } = await startFor(e)
    await adminDb.doc(`attendeeOtpRequests/${e}`).update({ expiresAt: new Date(Date.now() - 1000) })
    expect((await completeFor(e, mail!.code)).status).toBe(400)
    expect(await userFor(e)).toBeNull()
  }, T)

  it('6 · the existing per-email cooldown applies (a second start inside it sends no new code, same answer)', async () => {
    const e = email('cooldown')
    expect((await startFor(e)).mail).not.toBeNull()
    const again = await startFor(e)
    expect(again.body).toEqual({ success: true })
    expect(again.mail).toBeNull()
  }, T)

  it('7 · the rolling 24 h wrong-code cap applies to account codes too (the right code is refused at the cap)', async () => {
    const e = email('cap')
    const { mail } = await startFor(e)
    const now = Date.now()
    await adminDb.doc(`attendeeOtpFailures/${e}`).set({ failures: Array.from({ length: 20 }, (_, i) => now - (i + 1) * 60_000) })
    const r = await completeFor(e, mail!.code)
    expect(r.status).toBe(400); expect(r.body).toEqual({ error: 'Invalid or expired code.' })
    expect(await userFor(e)).toBeNull()
  }, T)

  it('code purpose · a SIGN-IN code never creates an account, and an ACCOUNT code never signs in (neither is consumed)', async () => {
    const e = email('purpose')
    const reg = adminDb.collection('registrations').doc()
    await reg.set({ eventSlug: `${P}-ev`, organizerUid: `${P}-o`, status: 'confirmed', attendee: { name: 'R', email: e } })
    h.sent.length = 0
    await requestOtp(post('/api/attendee/auth/request-otp', { email: e })); await runAfter()
    const loginCode = h.sent.find(s => s.to === e)!.code
    expect((await completeFor(e, loginCode)).status).toBe(400)                                 // not an account code
    expect(await userFor(e)).toBeNull()
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: loginCode }))).status).toBe(200)   // still a valid sign-in code
    h.jar.clear()

    await adminDb.doc(`attendeeOtpRateLimits/${e}`).delete()
    const { mail } = await startFor(e)
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: mail!.code }))).status).toBe(400)   // not a sign-in code
    expect(h.jar.has(auth.ATTENDEE_COOKIE)).toBe(false)
    expect((await completeFor(e, mail!.code)).status).toBe(200)                                // still a valid account code
  }, T)

  it('8, 16, 17 · same answer for every address; an existing account and an organizer get notices, never a code or a conversion', async () => {
    // an existing attendee account
    const existing = email('existing')
    const s1 = await startFor(existing); await completeFor(existing, s1.mail!.code)
    await adminDb.doc(`attendeeOtpRateLimits/${existing}`).delete()
    const again = await startFor(existing)
    expect(again.body).toEqual({ success: true })
    expect(again.mail).toMatchObject({ variant: 'attendee_account_exists', code: '' })

    // an organizer identity (Firebase user + users/{uid}, no attendee claim)
    const org = email('organizer')
    const orgUser = await adminAuth.createUser({ email: org, password: 'OrganizerPassw0rd!', emailVerified: true })
    await adminDb.doc(`users/${orgUser.uid}`).set({ uid: orgUser.uid, role: 'organizer', accountStatus: 'active' })
    const orgStart = await startFor(org)
    expect(orgStart.body).toEqual({ success: true })
    expect(orgStart.mail).toMatchObject({ variant: 'attendee_use_email_code', code: '' })
    expect(await completeFor(org, '123456')).toMatchObject({ status: 400 })                 // no account code exists for it
    const orgAfter = await adminAuth.getUser(orgUser.uid)
    expect(orgAfter.customClaims ?? {}).toEqual({})                                           // never converted
    expect(orgAfter.disabled).toBe(false)
    expect((await adminDb.doc(`attendees/${orgUser.uid}`).get()).exists).toBe(false)
    expect(await provisioning.provisionAttendeeAccount(org, { consentAcceptedAt: new Date() })).toEqual({ ok: false, reason: 'conflict' })

    // a staff credential address (no mailbox): nothing sent, same answer
    const staff = `${P}-gate@staff.registerdesk.invalid`.toLowerCase()
    const st = await startFor(staff)
    expect(st.body).toEqual({ success: true })
    expect(st.mail).toBeNull()

    // a brand-new address: the identical answer
    expect((await startFor(email('brand-new'))).body).toEqual({ success: true })
  }, T)

  it('13 · a stop right after the Firebase user was created is RESUMED: same uid, enabled only at the end', async () => {
    const e = email('resume')
    const uid = `att_${P.toLowerCase()}resume`
    extraUids.push(uid)
    // the state a crash leaves behind: an expired lease holding the reserved uid + a DISABLED user without the claim
    await adminDb.doc(`attendeeAccountClaims/${e}`).set({ email: e, uid, state: 'provisioning', leaseUntil: 0, attempts: 1 })
    await adminAuth.createUser({ uid, email: e, emailVerified: true, disabled: true })
    const s = await startFor(e)
    expect(s.mail).toMatchObject({ variant: 'attendee_signup' })                               // classified as OUR half-account
    expect((await completeFor(e, s.mail!.code)).status).toBe(200)
    const u = await adminAuth.getUser(uid)
    expect(u.disabled).toBe(false)
    expect(u.customClaims).toEqual({ rd_principal: 'attendee' })
    expect((await userFor(e))!.uid).toBe(uid)                                                  // no second identity
  }, T)

  it('14, 15 · concurrent and repeated provisioning yields exactly ONE identity', async () => {
    const e = email('race')
    const results = await Promise.all([1, 2, 3].map(() => provisioning.provisionAttendeeAccount(e, { consentAcceptedAt: new Date() })))
    // Depending on how the emulator interleaves them, a later attempt is either told "busy" (lease held) or finds the
    // finished account (ok, created:false). Either way: exactly ONE creation, one uid, never a conflict or failure.
    const oks = results.filter((r): r is { ok: true; uid: string; created: boolean } => r.ok)
    expect(oks.filter(r => r.created)).toHaveLength(1)
    expect(new Set(oks.map(r => r.uid)).size).toBe(1)
    for (const r of results.filter(r => !r.ok)) expect(r).toEqual({ ok: false, reason: 'busy' })
    const uid = oks[0].uid
    expect(await provisioning.provisionAttendeeAccount(e, { consentAcceptedAt: new Date() })).toEqual({ ok: true, uid, created: false })
    const all = await adminAuth.getUsers([{ email: e }])
    expect(all.users).toHaveLength(1)
  }, T)

  it('18, 19 · plain email-code sign-in for a registrant still works with NO account (none is created)', async () => {
    const e = email('legacy-signin')
    const reg = adminDb.collection('registrations').doc()
    await reg.set({ eventSlug: `${P}-ev2`, organizerUid: `${P}-o`, status: 'confirmed', attendee: { name: 'R', email: e } })
    h.sent.length = 0
    await requestOtp(post('/api/attendee/auth/request-otp', { email: e })); await runAfter()
    const code = h.sent.find(s => s.to === e)!.code
    expect((await verifyOtp(post('/api/attendee/auth/verify-otp', { email: e, otp: code }))).status).toBe(200)
    expect(await auth.requireAttendee()).not.toBeNull()
    expect(await userFor(e)).toBeNull()                                                        // sign-in never creates an account
  }, T)
})
