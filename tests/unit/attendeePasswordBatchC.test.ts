// Attendee Auth · Batch C — unit tests: the pure helpers (password policy, reset link, reset page state machine, error
// mapping), the account-state rule on an in-memory Admin fake, the password-session ROUTE with its dependencies
// mocked (revocation order, failure ⇒ no session, only the verified account's sessions), the reset email template,
// the login / reset form markup, and source contracts. Real-Firebase behaviour: tests/emulator/attendeePasswordBatchC.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  docs:  new Map<string, Record<string, unknown>>(),
  users: new Map<string, { uid: string; email: string; disabled: boolean; customClaims?: Record<string, unknown> }>(),
  readFails: false,
  verify:  { ok: true, uid: 'att_1', email: 'a@x.test' } as { ok: true; uid: string; email: string } | { ok: false; kind: 'invalid' | 'disabled' | 'unavailable' },
  credentialsChanged: false,
  revokeFails: false,
  calls: [] as string[],
}))

vi.mock('@/lib/firebase/admin', () => {
  const ref = (path: string) => ({
    get: async () => { if (h.readFails) throw new Error('read failed'); const d = h.docs.get(path); return { exists: !!d, data: () => d } },
    set: async (v: Record<string, unknown>, o?: { merge?: boolean }) => { h.docs.set(path, o?.merge ? { ...(h.docs.get(path) ?? {}), ...v } : v) },
  })
  return {
    adminDb: { collection: (c: string) => ({ doc: (id: string) => ref(`${c}/${id}`) }), doc: (p: string) => ref(p) },
    adminAuth: {
      getUser: async (uid: string) => { const u = h.users.get(uid); if (!u) throw Object.assign(new Error('nf'), { code: 'auth/user-not-found' }); return u },
      updateUser: async (uid: string, p: { disabled?: boolean }) => { h.calls.push(`updateUser:${uid}:${p.disabled}`); Object.assign(h.users.get(uid)!, p) },
      revokeRefreshTokens: async (uid: string) => { h.calls.push(`revokeRefresh:${uid}`) },
    },
  }
})
vi.mock('firebase-admin/firestore', () => ({ FieldValue: { serverTimestamp: () => '__ST__' } }))
vi.mock('@/lib/rateLimit/shared', () => ({ consumeSharedLimit: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) }))
vi.mock('@/lib/attendee/auth', () => ({
  revokeAttendeeSessions: async (email: string, reason: string) => { if (h.revokeFails) throw new Error('epoch'); h.calls.push(`revoke:${email}:${reason}`); return 1 },
  createAttendeeSession: async (i: { normalizedEmail: string; uid?: string; authMethod?: string }) => { h.calls.push(`session:${i.normalizedEmail}:${i.uid}:${i.authMethod}`); return { sessionId: 's', email: i.normalizedEmail, normalizedEmail: i.normalizedEmail } },
}))
vi.mock('@/lib/attendee/passwordSession', () => ({
  verifyAttendeePasswordToken: async () => h.verify,
  revokeIfCredentialsChanged: async (_uid: string, email: string) => { if (h.credentialsChanged) h.calls.push(`revoke:${email}:credentials_changed`); return h.credentialsChanged },
}))
// the browser helpers import the Firebase CLIENT SDK; nothing here reaches Firebase
vi.mock('@/lib/firebase/attendeeApp', () => ({ attendeeAuth: () => ({}) }))
vi.mock('firebase/auth', () => ({ signInWithEmailAndPassword: vi.fn(), signOut: vi.fn(async () => undefined), verifyPasswordResetCode: vi.fn(), confirmPasswordReset: vi.fn() }))

import { attendeePasswordProblem, ATTENDEE_PASSWORD_MIN, ATTENDEE_PASSWORD_MAX } from '@/lib/attendee/passwordPolicy'
import { attendeeResetUrl, resetCodeFromSearch } from '@/lib/attendee/passwordReset'
import { afterApply, afterSecure, canSubmitReset, canRetrySecure, RESET_FLOW_MESSAGES, type ResetView } from '@/lib/attendee/resetFlow'
import { passwordSignInError, passwordSessionError, classifyResetApplyError, PASSWORD_MESSAGES } from '@/lib/attendee/passwordClient'
import { attendeeAccountStateLight, attendeeAccountState, attendeeAccountUidForEmail, setAttendeeAccountDisabled, ACCOUNT_LEASES_COLLECTION } from '@/lib/attendee/accountState'
import { ATTENDEE_ACCOUNT_CLAIMS_COLLECTION } from '@/lib/attendee/accountProvisioning'
import { otpTemplate } from '@/lib/email/templates/otp'
import { AttendeeResetForm } from '@/components/attendee/AttendeeResetForm'
import { AttendeeLoginForm, type AttendeeLoginFormProps } from '@/components/attendee/AttendeeLoginForm'
import { verifyOtpOutcome, MESSAGES } from '@/lib/attendee/loginPolicy'

const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ')

beforeEach(() => {
  h.docs.clear(); h.users.clear(); h.calls.length = 0
  h.readFails = false; h.revokeFails = false; h.credentialsChanged = false
  h.verify = { ok: true, uid: 'att_1', email: 'a@x.test' }
})

// ─── pure helpers ─────────────────────────────────────────────────────────────────────────────────────────────

describe('password policy (shared by browser and server)', () => {
  it('accepts 8–128 characters; refuses short, long, blank and non-strings; never echoes the password', () => {
    expect(attendeePasswordProblem('x'.repeat(ATTENDEE_PASSWORD_MIN))).toBeNull()
    expect(attendeePasswordProblem('x'.repeat(ATTENDEE_PASSWORD_MAX))).toBeNull()
    for (const bad of ['short', 'x'.repeat(ATTENDEE_PASSWORD_MAX + 1), '         ', 42, null, undefined]) {
      const m = attendeePasswordProblem(bad)
      expect(m, String(bad)).toBeTruthy()
      if (typeof bad === 'string' && bad.trim()) expect(m).not.toContain(bad)
    }
  })
})

describe('reset link: only Firebase\'s one-time code is forwarded, to OUR page', () => {
  it('extracts oobCode and drops everything else of Firebase\'s link', () => {
    const fb = 'http://127.0.0.1:9099/emulator/action?mode=resetPassword&lang=en&oobCode=AbC_def-1234567890&apiKey=SECRETISH&continueUrl=https%3A%2F%2Fevil.example'
    const url = attendeeResetUrl(fb, 'https://registerdesk.in/')!
    expect(url).toBe('https://registerdesk.in/attendee/reset?oobCode=AbC_def-1234567890')
    expect(url).not.toMatch(/apiKey|continueUrl|evil|mode=/)
  })
  it('refuses links without a well-formed code; the page reads the same shape back', () => {
    expect(attendeeResetUrl('https://x/a?mode=resetPassword', 'https://r')).toBeNull()
    expect(attendeeResetUrl('not a url', 'https://r')).toBeNull()
    expect(attendeeResetUrl('https://x/a?oobCode=%3Cscript%3E', 'https://r')).toBeNull()
    expect(resetCodeFromSearch('?oobCode=AbC_def-1234567890')).toBe('AbC_def-1234567890')
    expect(resetCodeFromSearch('?oobCode=<x>')).toBeNull()
    expect(resetCodeFromSearch('')).toBeNull()
  })
})

describe('reset page state machine (lib/attendee/resetFlow)', () => {
  const form = (over: Partial<Extract<ResetView, { kind: 'form' }>> = {}): Extract<ResetView, { kind: 'form' }> =>
    ({ kind: 'form', oobCode: 'CODE123456', email: 'a@x.test', error: null, uncertain: false, ...over })

  it('apply ok → securing (never "done" yet); secure ok → secured', () => {
    const s = afterApply(form(), { ok: true })
    expect(s).toEqual({ kind: 'securing', oobCode: 'CODE123456', email: 'a@x.test', probe: false })
    expect(afterSecure(s as Extract<ResetView, { kind: 'securing' }>, { ok: true })).toEqual({ kind: 'secured' })
  })

  it('secure FAILS → a visible, retryable "password changed, other devices not signed out yet" state', () => {
    const s = afterApply(form(), { ok: true }) as Extract<ResetView, { kind: 'securing' }>
    const f = afterSecure(s, { ok: false, error: PASSWORD_MESSAGES.unavailable })
    expect(f.kind).toBe('secure_failed')
    expect((f as { error: string }).error).toContain(RESET_FLOW_MESSAGES.secureFailed)
    expect(canRetrySecure(f, false)).toBe(true)
    expect(canRetrySecure(f, true)).toBe(false)                                   // no double retry while busy
    expect(canSubmitReset(f, false)).toBe(false)                                  // the reset code is never re-applied
  })

  it('duplicate submissions: only the form may submit, and only when not busy', () => {
    expect(canSubmitReset(form(), false)).toBe(true)
    expect(canSubmitReset(form(), true)).toBe(false)
    for (const v of [{ kind: 'checking' }, { kind: 'securing', oobCode: 'c', email: 'e', probe: false }, { kind: 'secured' }, { kind: 'invalid', error: 'x' }] as ResetView[]) {
      expect(canSubmitReset(v, false), v.kind).toBe(false)
    }
  })

  it('weak / invalid passwords stay on the form; an expired / used code is invalid', () => {
    expect(afterApply(form(), { ok: false, kind: 'weak', error: 'w' })).toMatchObject({ kind: 'form', error: 'w' })
    expect(afterApply(form(), { ok: false, kind: 'invalid_password', error: 'p' })).toMatchObject({ kind: 'form', error: 'p' })
    expect(afterApply(form(), { ok: false, kind: 'link', error: 'l' })).toEqual({ kind: 'invalid', error: RESET_FLOW_MESSAGES.linkInvalid })
  })

  it('network failure is UNCERTAIN: a later "used code" probes by securing; a refused probe proves the link is spent', () => {
    const net = afterApply(form(), { ok: false, kind: 'network', error: 'n' })
    expect(net).toMatchObject({ kind: 'form', uncertain: true, error: 'n' })
    const probe = afterApply(net as Extract<ResetView, { kind: 'form' }>, { ok: false, kind: 'link', error: 'l' })
    expect(probe).toMatchObject({ kind: 'securing', probe: true })
    expect(afterSecure(probe as Extract<ResetView, { kind: 'securing' }>, { ok: false, error: 'wrong', wrongPassword: true }))
      .toEqual({ kind: 'invalid', error: RESET_FLOW_MESSAGES.linkInvalid })
    expect(afterSecure(probe as Extract<ResetView, { kind: 'securing' }>, { ok: true })).toEqual({ kind: 'secured' })
    // a non-probe secure failure is never mistaken for an invalid link
    expect(afterSecure({ kind: 'securing', oobCode: 'c', email: 'e', probe: false }, { ok: false, error: 'wrong', wrongPassword: true }).kind).toBe('secure_failed')
  })
})

describe('browser error mapping never reveals whether an email has an account', () => {
  it('every credential failure is the same message; disabled / rate / network are distinct', () => {
    for (const c of ['auth/wrong-password', 'auth/user-not-found', 'auth/invalid-credential', 'auth/invalid-login-credentials', 'auth/invalid-email', undefined, 'auth/something-new']) {
      expect(passwordSignInError(c), String(c)).toBe(PASSWORD_MESSAGES.wrong)
    }
    expect(passwordSignInError('auth/user-disabled')).toBe(PASSWORD_MESSAGES.disabled)
    expect(passwordSignInError('auth/too-many-requests')).toBe(PASSWORD_MESSAGES.tooMany)
    expect(passwordSessionError(401, { error: 'x' })).toBe(PASSWORD_MESSAGES.wrong)
    expect(passwordSessionError(403, { reason: 'ACCOUNT_DISABLED' })).toBe(PASSWORD_MESSAGES.disabled)
    expect(passwordSessionError(403, {})).toBe(PASSWORD_MESSAGES.wrong)
    expect(passwordSessionError(503, {})).toBe(PASSWORD_MESSAGES.unavailable)
  })
  it('reset-apply errors: only network is retryable; expired / used / unknown codes are "invalid link"', () => {
    expect(classifyResetApplyError('auth/network-request-failed').kind).toBe('network')
    expect(classifyResetApplyError('auth/weak-password').kind).toBe('weak')
    for (const c of ['auth/expired-action-code', 'auth/invalid-action-code', 'auth/user-disabled', undefined]) expect(classifyResetApplyError(c).kind).toBe('link')
  })
  it('email-code verification: a disabled account (code verified) is told so; other failures stay generic', () => {
    expect(verifyOtpOutcome(403, { reason: 'ACCOUNT_DISABLED' })).toEqual({ ok: false, error: MESSAGES.accountDisabled })
    expect(verifyOtpOutcome(403, {})).toEqual({ ok: false, error: MESSAGES.verifyFailed })
    expect(verifyOtpOutcome(400, {})).toEqual({ ok: false, error: MESSAGES.verifyFailed })
  })
})

// ─── account state on an in-memory Admin fake ──────────────────────────────────────────────────────────────────

describe('account state (lib/attendee/accountState)', () => {
  const lease = (email: string, d: Record<string, unknown>) => h.docs.set(`${ACCOUNT_LEASES_COLLECTION}/${email}`, d)
  const record = (uid: string, d: Record<string, unknown>) => h.docs.set(`attendees/${uid}`, d)
  const user = (uid: string, email: string, over: Partial<{ disabled: boolean; customClaims: Record<string, unknown> }> = {}) =>
    h.users.set(uid, { uid, email, disabled: false, customClaims: { rd_principal: 'attendee' }, ...over })

  it('reads the SAME lease collection provisioning writes', () => expect(ACCOUNT_LEASES_COLLECTION).toBe(ATTENDEE_ACCOUNT_CLAIMS_COLLECTION))

  it('no lease, or a lease still provisioning / abandoned ⇒ NO account (accountless email-code access unchanged)', async () => {
    expect(await attendeeAccountStateLight('none@x.test')).toEqual({ kind: 'none' })
    lease('half@x.test', { state: 'provisioning', uid: 'att_h' })
    expect(await attendeeAccountUidForEmail('half@x.test')).toBeNull()
    expect(await attendeeAccountState('half@x.test')).toEqual({ kind: 'none' })
    expect(await attendeeAccountUidForEmail('a/b@x.test')).toBeNull()
  })

  it('an active lease + active record + healthy user ⇒ active; anything wrong ⇒ DISABLED (never "none")', async () => {
    lease('a@x.test', { state: 'active', uid: 'att_1' })
    record('att_1', { status: 'active', normalizedEmail: 'a@x.test' })
    user('att_1', 'a@x.test')
    expect(await attendeeAccountState('A@x.test ')).toEqual({ kind: 'active', uid: 'att_1' })
    h.users.get('att_1')!.disabled = true
    expect(await attendeeAccountState('a@x.test')).toEqual({ kind: 'disabled', uid: 'att_1' })
    h.users.get('att_1')!.disabled = false; h.users.get('att_1')!.customClaims = {}
    expect(await attendeeAccountState('a@x.test')).toEqual({ kind: 'disabled', uid: 'att_1' })
    h.users.delete('att_1')
    expect(await attendeeAccountState('a@x.test')).toEqual({ kind: 'disabled', uid: 'att_1' })
    record('att_1', { status: 'disabled', normalizedEmail: 'a@x.test' })
    expect(await attendeeAccountStateLight('a@x.test')).toEqual({ kind: 'disabled', uid: 'att_1' })
  })

  it('an unreadable state THROWS (callers fail closed)', async () => {
    h.readFails = true
    await expect(attendeeAccountStateLight('a@x.test')).rejects.toThrow()
  })

  it('disabling writes the record + Firebase flag, revokes refresh tokens AND every attendee session; a non-attendee uid is refused', async () => {
    record('att_1', { status: 'active', normalizedEmail: 'a@x.test' }); user('att_1', 'a@x.test')
    await setAttendeeAccountDisabled('att_1', true, 'test')
    expect(h.docs.get('attendees/att_1')).toMatchObject({ status: 'disabled', statusReason: 'test' })
    expect(h.calls).toEqual(['updateUser:att_1:true', 'revokeRefresh:att_1', 'revoke:a@x.test:account_disabled'])
    user('org_1', 'org@x.test', { customClaims: {} }); record('org_1', { normalizedEmail: 'org@x.test' })
    await expect(setAttendeeAccountDisabled('org_1', true, 'x')).rejects.toThrow('not an attendee account')
    expect(h.users.get('org_1')!.disabled).toBe(false)
  })
})

// ─── the password-session ROUTE (dependencies mocked) ─────────────────────────────────────────────────────────

describe('POST /api/attendee/auth/password-session', () => {
  const call = async (body: unknown) => {
    const { POST } = await import('@/app/api/attendee/auth/password-session/route')
    const res = await POST(new NextRequest('http://localhost/api/attendee/auth/password-session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  it('signOutOtherSessions: revokes the VERIFIED account\'s sessions FIRST, then issues this device\'s session', async () => {
    const r = await call({ idToken: 'tok', signOutOtherSessions: true, email: 'someone-else@x.test' })   // a body email is ignored
    expect(r).toEqual({ status: 200, body: { authenticated: true, email: 'a@x.test' } })
    expect(h.calls).toEqual(['revoke:a@x.test:password_reset', 'session:a@x.test:att_1:email_password'])
  })

  it('without the flag: no revocation (unless Firebase reports a credential change)', async () => {
    await call({ idToken: 'tok' })
    expect(h.calls).toEqual(['session:a@x.test:att_1:email_password'])
    h.calls.length = 0; h.credentialsChanged = true
    await call({ idToken: 'tok', signOutOtherSessions: true })
    expect(h.calls).toEqual(['revoke:a@x.test:credentials_changed', 'session:a@x.test:att_1:email_password'])   // once, not twice
  })

  it('a revocation FAILURE issues NO session (503) — never "success" while older sessions may still be valid', async () => {
    h.revokeFails = true
    const r = await call({ idToken: 'tok', signOutOtherSessions: true })
    expect(r.status).toBe(503)
    expect(h.calls.filter(c => c.startsWith('session:'))).toEqual([])
  })

  it('no proof ⇒ nothing revoked: missing / invalid / disabled / unavailable tokens', async () => {
    expect((await call({ signOutOtherSessions: true })).status).toBe(401)
    for (const [kind, status] of [['invalid', 401], ['disabled', 403], ['unavailable', 503]] as const) {
      h.verify = { ok: false, kind }
      expect((await call({ idToken: 'tok', signOutOtherSessions: true })).status, kind).toBe(status)
    }
    expect(h.calls).toEqual([])
  })
})

// ─── markup ───────────────────────────────────────────────────────────────────────────────────────────────────

describe('reset email template', () => {
  const base = { to: 'a@x.test', name: 'Ann', code: '' }
  it('the reset variant renders a button to the http(s) link, no code box, and escapes the URL', () => {
    const { subject, html } = otpTemplate({ ...base, variant: 'attendee_password_reset', actionUrl: 'https://registerdesk.in/attendee/reset?oobCode=AbC_123&x="><script>' })
    expect(subject).toBe('Reset your RegisterDesk attendee password')
    expect(html).toContain('Action button')
    expect(html).toContain('href="https://registerdesk.in/attendee/reset?oobCode=AbC_123&amp;x=%22%3E%3Cscript%3E"')
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('OTP Code box')
    expect(text(html)).toContain('expires in 1 hour')
  })
  it('a non-http link renders NO button; other variants never render one', () => {
    expect(otpTemplate({ ...base, variant: 'attendee_password_reset', actionUrl: 'javascript:alert(1)' }).html).not.toContain('Action button')
    for (const variant of ['organizer_verification', 'attendee_signin', 'attendee_signup', 'attendee_account_exists', 'attendee_use_email_code'] as const) {
      expect(otpTemplate({ ...base, code: '123456', variant, actionUrl: 'https://evil.example' }).html, variant).not.toContain('Action button')
    }
  })
})

describe('reset form markup (every state)', () => {
  const r = (view: ResetView, busy = false) => renderToStaticMarkup(createElement(AttendeeResetForm, {
    view, password: '', confirm: '', busy, minLength: 8, onPasswordChange: () => {}, onConfirmChange: () => {}, onSubmit: () => {}, onRetry: () => {},
  }))
  it('form: new + confirm fields, password-manager username, no reset code in the markup', () => {
    const html = r({ kind: 'form', oobCode: 'SECRET-CODE-123', email: 'a@x.test', error: null, uncertain: false })
    expect(html).toContain('data-testid="reset-password"'); expect(html).toContain('data-testid="reset-confirm"')
    expect(html).toMatch(/autocomplete="new-password"/i)
    expect(html).not.toContain('SECRET-CODE-123')
    expect(text(html)).toContain('For a@x.test')
  })
  it('securing / secure_failed / invalid / checking each render their own announcement; Retry only when failed', () => {
    expect(r({ kind: 'securing', oobCode: 'c', email: 'a@x.test', probe: false })).toContain('signing out your other devices')
    const failed = r({ kind: 'secure_failed', oobCode: 'c', email: 'a@x.test', error: RESET_FLOW_MESSAGES.secureFailed })
    expect(failed).toContain('data-testid="reset-retry"'); expect(failed).toContain('role="alert"')
    expect(r({ kind: 'secure_failed', oobCode: 'c', email: 'a@x.test', error: 'x' }, true)).toMatch(/data-testid="reset-retry"[^>]*disabled|disabled=""[^>]*data-testid="reset-retry"/)
    expect(r({ kind: 'invalid', error: 'bad' })).toContain('Request a new link')
    expect(r({ kind: 'checking' })).toContain('Checking your link')
    expect(r({ kind: 'form', oobCode: 'c', email: 'e', error: null, uncertain: false })).not.toContain('reset-retry')
  })
})

describe('login form: email code stays the default; password is opt-in', () => {
  const props = (over: Partial<AttendeeLoginFormProps> = {}): AttendeeLoginFormProps => ({
    step: 'email', email: '', code: '', codeLength: 6, busy: false, error: null, notice: null, resendIn: 0, policyState: 'ready',
    onRetryPolicy: () => {}, onEmailChange: () => {}, onCodeChange: () => {}, onRequest: () => {}, onVerify: () => {}, onResend: () => {}, onChangeEmail: () => {},
    ...over,
  })
  const html = (over: Partial<AttendeeLoginFormProps> = {}) => renderToStaticMarkup(createElement(AttendeeLoginForm, props(over)))
  it('without the switch wiring the markup is the email-code form only (no tabs, no password)', () => {
    const h0 = html()
    expect(h0).not.toContain('role="tablist"'); expect(h0).not.toContain('type="password"')
    expect(h0).toContain('Send code')
  })
  it('with the switch: "Email code" selected by default; Password mode shows the password form + Forgot password', () => {
    const def = html({ onModeChange: () => {} })
    expect(def).toMatch(/data-testid="login-mode-code"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-testid="login-mode-code"/)
    expect(def).toContain('Send code'); expect(def).not.toContain('type="password"')
    const pw = html({ onModeChange: () => {}, mode: 'password' })
    expect(pw).toContain('data-testid="login-password-form"')
    expect(pw).toMatch(/autocomplete="current-password"/i)
    expect(pw).toContain('href="/attendee/forgot"'); expect(pw).toContain('href="/attendee/signup"')
    expect(pw).not.toContain('Send code')
  })
})

// ─── source contracts ─────────────────────────────────────────────────────────────────────────────────────────

describe('source contracts', () => {
  it('the rd-attendee app is a separate, IN-MEMORY Firebase app — never the default (organizer) one', () => {
    const c = src('lib/firebase/attendeeApp.ts')
    expect(c).toContain("export const ATTENDEE_FIREBASE_APP = 'rd-attendee'")
    expect(c).toContain('initializeAuth(app, { persistence: inMemoryPersistence })')
    expect(c).toContain('initializeApp(firebaseConfig, ATTENDEE_FIREBASE_APP)')
    expect(c).not.toMatch(/getAuth\(|browserLocalPersistence|indexedDBLocalPersistence/)
  })
  it('the browser signs the rd-attendee app out after every password sign-in (finally)', () => {
    const c = src('lib/attendee/passwordClient.ts')
    expect(c).toMatch(/\} finally \{\n\s+await signOut\(auth\)\.catch\(\(\) => undefined\)/)
    expect(c).not.toMatch(/console\.(log|info|warn|error)/)                       // nothing (code / password) is logged
  })
  it('the reset request: generic answer, work deferred, only ACTIVE accounts, link never logged', () => {
    const c = src('app/api/attendee/auth/password-reset/route.ts')
    expect(c).toContain('after(() => sendResetIfAccount(normalized))\n  return NextResponse.json({ success: true })')
    expect(c).toContain("if ((await attendeeAccountState(normalized)).kind !== 'active') return")
    // what is actually LOGGED: the arguments of every console call — never the link, the code or the address
    const logged = [...c.matchAll(/console\.\w+\(([^\n]*)\)/g)].map(m => m[1])
    expect(logged.length).toBeGreaterThan(0)
    for (const args of logged) expect(args).not.toMatch(/actionUrl|oobCode|\bnormalized\b|firebaseLink/)
  })
  it('signup sets a password only on a NEW account or one without a password, and checks it BEFORE the code', () => {
    const c = src('app/api/attendee/account/signup/complete/route.ts')
    expect(c.indexOf("reason: 'PASSWORD_INVALID'")).toBeLessThan(c.indexOf('verifyAndConsumeAttendeeOtp('))
    expect(c).toContain('if (provisioned.created || !hasPassword) {')
  })
  it('the reset page reports success only via "secured", and Retry never re-applies the code', () => {
    const c = src('app/attendee/reset/page.tsx')
    expect(c).toContain("useEffect(() => { if (view.kind === 'secured') router.replace(ATTENDEE_HOME) }, [view.kind, router])")
    const retry = c.slice(c.indexOf('async function retry()'), c.indexOf('return (', c.indexOf('async function retry()')))
    expect(retry).not.toContain('applyAttendeePasswordReset')
    expect(retry).toContain('secure(')
    expect(c).toContain('if (lock.current || !canSubmitReset(view, busy)')
  })
})
