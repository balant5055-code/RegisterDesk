// Attendee Auth · Batch B — explicit attendee account creation: provisioning (in-memory Firebase Auth + Firestore with
// FAULT INJECTION, transactions serialized like Firestore), classification, code purpose, the email variants, and the
// source order of the two signup routes. Real-emulator behaviour: tests/emulator/attendeeAccountBatchB.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

type U = { uid: string; email: string; emailVerified: boolean; disabled: boolean; customClaims?: Record<string, unknown> }
const h = vi.hoisted(() => ({
  users: new Map<string, U>(),
  docs: new Map<string, Record<string, unknown>>(),
  ops: [] as string[],
  failOnce: new Set<string>(),
  failAttendeesWrite: false,
  txQueue: Promise.resolve() as Promise<unknown>,
}))
const authErr = (code: string) => Object.assign(new Error(code), { code })
const maybeFail = (op: string) => { if (h.failOnce.has(op)) { h.failOnce.delete(op); throw new Error(`injected failure: ${op}`) } }

vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => '__ST__' } }))
vi.mock('@/lib/firebase/admin', () => {
  const ref = (path: string) => ({
    path,
    get: async () => { const d = h.docs.get(path); return { exists: d !== undefined, data: () => d } },
    set: async (d: Record<string, unknown>, o?: { merge?: boolean }) => { maybeFail(`set:${path.split('/')[0]}`); h.docs.set(path, o?.merge ? { ...(h.docs.get(path) ?? {}), ...d } : { ...d }) },
    delete: async () => { h.docs.delete(path) },
  })
  return {
    adminDb: {
      collection: (c: string) => ({ doc: (id: string) => ref(`${c}/${id}`) }),
      doc: (p: string) => ref(p),
      runTransaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        const run = h.txQueue.then(async () => {
          const pending: Array<() => void> = []
          const tx = {
            get: async (r: { get: () => Promise<unknown> }) => r.get(),
            set: (r: { path: string }, d: Record<string, unknown>, o?: { merge?: boolean }) => pending.push(() => {
              if (h.failAttendeesWrite && r.path.startsWith('attendees/')) { h.failAttendeesWrite = false; throw new Error('injected failure: attendees') }
              h.docs.set(r.path, o?.merge ? { ...(h.docs.get(r.path) ?? {}), ...d } : { ...d })
            }),
            delete: (r: { path: string }) => pending.push(() => h.docs.delete(r.path)),
          }
          const out = await fn(tx)
          for (const p of pending) p()
          return out
        })
        h.txQueue = run.catch(() => undefined)
        return run
      },
    },
    adminAuth: {
      getUserByEmail: async (email: string) => { const u = [...h.users.values()].find(x => x.email === email); if (!u) throw authErr('auth/user-not-found'); return { ...u } },
      getUser: async (uid: string) => { const u = h.users.get(uid); if (!u) throw authErr('auth/user-not-found'); return { ...u } },
      createUser: async (p: U) => {
        maybeFail('createUser')
        if (h.users.has(p.uid)) throw authErr('auth/uid-already-exists')
        if ([...h.users.values()].some(x => x.email === p.email)) throw authErr('auth/email-already-exists')
        h.users.set(p.uid, { ...p }); h.ops.push(`createUser disabled=${p.disabled}`); return { ...p }
      },
      setCustomUserClaims: async (uid: string, c: Record<string, unknown>) => { maybeFail('setClaims'); h.users.get(uid)!.customClaims = { ...c }; h.ops.push('setClaims') },
      updateUser: async (uid: string, p: Partial<U>) => { maybeFail('updateUser'); Object.assign(h.users.get(uid)!, p); h.ops.push(`updateUser disabled=${p.disabled}`) },
    },
  }
})

import { provisionAttendeeAccount, classifySignupEmail, ATTENDEE_ACCOUNT_CLAIMS_COLLECTION, ATTENDEE_ACCOUNT_CONSENT_VERSION } from '@/lib/attendee/accountProvisioning'
import { storedOtpPurpose } from '@/lib/attendee/otpVerification'
import { otpTemplate } from '@/lib/email/templates/otp'

const EMAIL = 'new.attendee@example.test'
const consent = { consentAcceptedAt: new Date('2026-11-16T09:00:00Z') }
const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const usersFor = (email: string) => [...h.users.values()].filter(u => u.email === email)
const expireLease = (email: string) => { const k = `${ATTENDEE_ACCOUNT_CLAIMS_COLLECTION}/${email}`; h.docs.set(k, { ...h.docs.get(k)!, leaseUntil: 0 }) }

beforeEach(() => { h.users.clear(); h.docs.clear(); h.ops = []; h.failOnce.clear(); h.failAttendeesWrite = false })

describe('9–12 · provisioning creates a complete attendee identity, enabled LAST', () => {
  it('Firebase user (disabled → claim → attendees record → enabled), principal claim, minimal record, NO users/{uid}', async () => {
    const r = await provisionAttendeeAccount(EMAIL, consent)
    expect(r).toMatchObject({ ok: true, created: true })
    const uid = (r as { uid: string }).uid
    expect(uid).toMatch(/^att_[0-9a-f]{28}$/)
    expect(h.ops).toEqual(['createUser disabled=true', 'setClaims', 'updateUser disabled=false'])   // 12 · enabled only at the end
    expect(h.users.get(uid)).toMatchObject({ email: EMAIL, emailVerified: true, disabled: false, customClaims: { rd_principal: 'attendee' } })
    expect(h.docs.get(`attendees/${uid}`)).toMatchObject({
      uid, email: EMAIL, normalizedEmail: EMAIL, principal: 'attendee', status: 'active', emailVerified: true,
      consent: { version: ATTENDEE_ACCOUNT_CONSENT_VERSION, acceptedAt: consent.consentAcceptedAt }, createdVia: 'email_code_signup',
      provisioning: { state: 'complete' },
    })
    expect(Object.keys(h.docs.get(`attendees/${uid}`)!).sort()).toEqual(
      ['consent', 'createdAt', 'createdVia', 'email', 'emailVerified', 'emailVerifiedAt', 'normalizedEmail', 'principal', 'provisioning', 'status', 'uid', 'updatedAt'])
    expect(h.docs.has(`users/${uid}`)).toBe(false)                                                  // 11
    expect(h.docs.get(`${ATTENDEE_ACCOUNT_CLAIMS_COLLECTION}/${EMAIL}`)).toMatchObject({ state: 'active', uid })
  })
})

describe('13–15 · partial failure, retry and concurrency', () => {
  for (const [label, arm] of [
    ['after the user was created (claim step failed)',     () => { h.failOnce.add('setClaims') }],
    ['after the claim (attendee record write failed)',      () => { h.failAttendeesWrite = true }],
    ['after the record (enabling failed)',                  () => { h.failOnce.add('updateUser') }],
  ] as const) {
    it(`13 · a stop ${label} leaves the account DISABLED; the retry resumes with the SAME uid and completes`, async () => {
      arm()
      expect(await provisionAttendeeAccount(EMAIL, consent)).toEqual({ ok: false, reason: 'failed' })
      const [u] = usersFor(EMAIL)
      expect(u.disabled).toBe(true)                                                                 // never an active half-account
      expireLease(EMAIL)
      expect(await provisionAttendeeAccount(EMAIL, consent)).toEqual({ ok: true, uid: u.uid, created: false })
      expect(usersFor(EMAIL)).toHaveLength(1)
      expect(h.users.get(u.uid)).toMatchObject({ disabled: false, customClaims: { rd_principal: 'attendee' } })
      expect(h.docs.get(`attendees/${u.uid}`)).toMatchObject({ status: 'active' })
    })
  }

  it('13 · a stop BEFORE the user was created (createUser failed) resumes with the reserved uid', async () => {
    h.failOnce.add('createUser')
    expect(await provisionAttendeeAccount(EMAIL, consent)).toEqual({ ok: false, reason: 'failed' })
    const reserved = h.docs.get(`${ATTENDEE_ACCOUNT_CLAIMS_COLLECTION}/${EMAIL}`)!.uid
    expireLease(EMAIL)
    expect(await provisionAttendeeAccount(EMAIL, consent)).toMatchObject({ ok: true, uid: reserved })
  })

  it('14 · retrying a COMPLETE account is idempotent: same uid, no second identity, nothing rewritten', async () => {
    const a = await provisionAttendeeAccount(EMAIL, consent) as { uid: string }
    const opsBefore = h.ops.length
    expect(await provisionAttendeeAccount(EMAIL, consent)).toEqual({ ok: true, uid: a.uid, created: false })
    expect(usersFor(EMAIL)).toHaveLength(1)
    expect(h.ops.length).toBe(opsBefore)
  })

  it('15 · concurrent attempts: exactly ONE identity; the other attempt is told busy, then sees the same account', async () => {
    const [x, y] = await Promise.all([provisionAttendeeAccount(EMAIL, consent), provisionAttendeeAccount(EMAIL, consent)])
    const results = [x, y]
    expect(results.filter(r => r.ok)).toHaveLength(1)
    expect(results.filter(r => !r.ok)).toEqual([{ ok: false, reason: 'busy' }])
    expect(usersFor(EMAIL)).toHaveLength(1)
    expect(await provisionAttendeeAccount(EMAIL, consent)).toMatchObject({ ok: true, uid: usersFor(EMAIL)[0].uid })
  })
})

describe('16 · an existing organizer / staff / legacy identity is NEVER converted', () => {
  it('a Firebase user with no claim (organizer / legacy) for the email → conflict; untouched; lease released', async () => {
    h.users.set('org-1', { uid: 'org-1', email: EMAIL, emailVerified: true, disabled: false })
    expect(await provisionAttendeeAccount(EMAIL, consent)).toEqual({ ok: false, reason: 'conflict' })
    expect(h.users.get('org-1')).toEqual({ uid: 'org-1', email: EMAIL, emailVerified: true, disabled: false })
    expect(h.ops).toEqual([])
    expect([...h.docs.keys()].filter(k => k.startsWith('attendees/'))).toEqual([])
    expect(h.docs.has(`${ATTENDEE_ACCOUNT_CLAIMS_COLLECTION}/${EMAIL}`)).toBe(false)
  })

  it('a user holding OTHER custom claims (e.g. a legacy admin claim) is never given the attendee principal', async () => {
    h.users.set('legacy-admin', { uid: 'legacy-admin', email: 'legacy@example.test', emailVerified: true, disabled: false, customClaims: { admin: true } })
    expect(await provisionAttendeeAccount('legacy@example.test', consent)).toEqual({ ok: false, reason: 'conflict' })
    expect(h.users.get('legacy-admin')!.customClaims).toEqual({ admin: true })
  })

  it('a staff credential address, a non-normalized email or one containing "/" is refused before any read', async () => {
    for (const e of ['gate1@staff.registerdesk.invalid', 'Mixed@Example.test', 'a/b@example.test', '']) {
      expect(await provisionAttendeeAccount(e, consent), e).toEqual({ ok: false, reason: 'conflict' })
    }
    expect(h.users.size).toBe(0)
  })
})

describe('17 · classification for the signup start (never shown to the requester)', () => {
  it('new / resume / account_exists / existing_identity / no_mailbox', async () => {
    expect(await classifySignupEmail('fresh@example.test')).toBe('new')
    expect(await classifySignupEmail('gate1@staff.registerdesk.invalid')).toBe('no_mailbox')
    h.users.set('org-2', { uid: 'org-2', email: 'org@example.test', emailVerified: true, disabled: false })
    expect(await classifySignupEmail('org@example.test')).toBe('existing_identity')
    const done = await provisionAttendeeAccount(EMAIL, consent) as { uid: string }
    expect(await classifySignupEmail(EMAIL)).toBe('account_exists')
    // Attendee Auth Batch C — a COMPLETED account (lease 'active') that is later DISABLED is not "half-provisioned":
    // it must never be re-entered through account creation, so it gets the informational notice, not a code.
    h.users.get(done.uid)!.disabled = true
    expect(await classifySignupEmail(EMAIL)).toBe('account_exists')
    // a disabled user carrying only the RESERVED uid (crash right after createUser) is ours → resume
    h.docs.set(`${ATTENDEE_ACCOUNT_CLAIMS_COLLECTION}/half@example.test`, { uid: 'att_half', state: 'provisioning' })
    h.users.set('att_half', { uid: 'att_half', email: 'half@example.test', emailVerified: true, disabled: true })
    expect(await classifySignupEmail('half@example.test')).toBe('resume')
  })
})

describe('code purpose · a sign-in code never creates an account; an account code never signs in', () => {
  it('a record without a purpose is a sign-in code; only "signup" is an account code', () => {
    expect(storedOtpPurpose(undefined)).toBe('login')
    expect(storedOtpPurpose('login')).toBe('login')
    expect(storedOtpPurpose('signup')).toBe('signup')
    expect(storedOtpPurpose('SIGNUP')).toBe('login')
  })
  it('the shared verifier checks the purpose BEFORE expiry / attempts / the code, writing nothing on a mismatch', () => {
    const v = src('lib/attendee/otpVerification.ts')
    const purposeAt = v.indexOf("if (storedOtpPurpose(d.purpose) !== purpose) return { kind: 'not_found' }")
    expect(purposeAt).toBeGreaterThan(0)
    for (const later of ['if (now > expiresMs)', 'isDailyCapReached(recent)', 'verifyCode(otp, d.salt, d.codeHash)']) expect(purposeAt).toBeLessThan(v.indexOf(later))
    expect(src('lib/attendee/otpIssuance.ts')).toContain("purpose,                                   // Batch B")
  })
})

describe('1–8 · the two routes: consent before the code, generic answers, the shared controls', () => {
  it('start: secret → IP limits → shape → ALWAYS { success: true } with all email-dependent work deferred', () => {
    const c = src('app/api/attendee/account/signup/start/route.ts')
    const order = ['if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {', "scope: 'attendee-signup-ip-minute'", "scope: 'attendee-signup-ip-hour'",
      'if (!EMAIL_RE.test(normalized)', 'after(() => handleSignupStart(normalized, ip))\n  return NextResponse.json({ success: true })']
    for (let i = 1; i < order.length; i++) expect(c.indexOf(order[i - 1]), order[i]).toBeLessThan(c.indexOf(order[i]))
    expect(c).toContain("issueAttendeeOtp(normalized, ip, { purpose: 'signup' })")                   // the ONE issuance (cooldown, hourly cap)
    expect(c).toContain("scope: 'attendee-signup-notice-email'")                                     // notices limited per email
    expect(c).not.toMatch(/createUser|provisionAttendeeAccount|setCustomUserClaims/)                  // nothing is created at start
  })
  it('complete: secret → limit → shape → CONSENT (literal true) → shared verifier (purpose signup) → provisioning → session', () => {
    const c = src('app/api/attendee/account/signup/complete/route.ts')
    const order = ['if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) {', "scope: 'attendee-signup-verify-ip-hour'", 'if (!normalized || !otpRe.test(otp))',
      'if (consent !== true) {', "verifyAndConsumeAttendeeOtp({ normalizedEmail: normalized, otp, purpose: 'signup', maxAttempts: sec.otpMaxAttempts })",
      'await provisionAttendeeAccount(normalized, { consentAcceptedAt })', 'await createAttendeeSession({']
    for (let i = 1; i < order.length; i++) expect(c.indexOf(order[i - 1]), order[i]).toBeLessThan(c.indexOf(order[i]))
    expect(c).toContain("authMethod: 'email_otp', uid: provisioned.uid,")
    expect(c).toContain('return NextResponse.json({ error: OTP_FAILURE_MESSAGE }, { status: 400 })')   // one generic code failure
  })
  it('sign-in verify uses the same verifier for purpose login (no parallel OTP system)', () => {
    expect(src('app/api/attendee/auth/verify-otp/route.ts')).toContain("verifyAndConsumeAttendeeOtp({ normalizedEmail: normalized, otp, purpose: 'login', maxAttempts: sec.otpMaxAttempts })")
  })
  it('no attendee code path writes users/{uid} or calls the organizer profile seams', () => {
    for (const p of ['lib/attendee/accountProvisioning.ts', 'app/api/attendee/account/signup/start/route.ts', 'app/api/attendee/account/signup/complete/route.ts']) {
      expect(src(p), p).not.toMatch(/collection\('users'\)|ensureOrganizerProfile|createOrganizerProfile/)
    }
  })
})

describe('17 · the email variants: a code only where intended, generic wording', () => {
  const base = { to: 'p@example.test', name: 'Pat', code: '' }
  it('the account code shows the code; the two notices show NO code box and never name an account type', () => {
    const signup = otpTemplate({ ...base, code: '123456', variant: 'attendee_signup', expiresInSeconds: 600 })
    expect(signup.subject).toBe('Your RegisterDesk account code')
    expect(signup.html).toContain('12&thinsp;·&thinsp;34&thinsp;·&thinsp;56')
    expect(signup.html).toContain('OTP Code box')
    for (const variant of ['attendee_account_exists', 'attendee_use_email_code'] as const) {
      const n = otpTemplate({ ...base, variant })
      expect(n.html, variant).not.toContain('OTP Code box')
      expect(n.html, variant).not.toContain('This code expires')
      expect(n.html, variant).not.toMatch(/organi[sz]er|staff|admin/i)
      expect(n.html, variant).toContain('one-time email code')
    }
  })
})
