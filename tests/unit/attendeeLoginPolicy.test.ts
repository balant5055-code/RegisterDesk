// M1-2 — attendee login: public policy route, configured code length, resend countdown,
// enumeration-safe messages, safe `next`, already-signed-in redirect, accessibility.
//
// Node environment (no DOM library): the route runs for real with security config mocked; the
// form renders to static markup; the pure rules (lib/attendee/loginPolicy, lib/attendee/nextPath)
// are tested directly; the page's wiring is pinned by its source.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ sec: null as null | Record<string, unknown>, fail: false }))
vi.mock('@/lib/config/resolveSecurityConfig', () => ({
  getSecurityConfig: async () => { if (h.fail) throw new Error('config unavailable'); return h.sec },
}))

import { GET as policyGET } from '@/app/api/attendee/auth/policy/route'
import { AttendeeLoginForm, POLICY_ERROR, type AttendeeLoginFormProps } from '@/components/attendee/AttendeeLoginForm'
import {
  DEFAULT_LOGIN_POLICY, MESSAGES, parseLoginPolicy, sanitizeCodeInput, isCompleteCode, codePatternAttr,
  resendSecondsLeft, requestOtpOutcome, verifyOtpOutcome, isAuthenticatedSession,
} from '@/lib/attendee/loginPolicy'
import { attendeeNextFromSearch, ATTENDEE_HOME } from '@/lib/attendee/nextPath'

// A full security section, including fields that must NEVER leave the policy route.
const SECURITY = {
  otpDigits: 8, otpTtlSeconds: 900, otpMaxAttempts: 5, otpResendWaitSeconds: 45, otpMaxSendsPerHour: 5,
  sessionIdleTimeoutMinutes: 30, sessionWarnBeforeMinutes: 2, futureSecretishField: 'must-not-leak',
}

beforeEach(() => { h.sec = { ...SECURITY }; h.fail = false })

// ─── Policy route ────────────────────────────────────────────────────────────

describe('GET /api/attendee/auth/policy', () => {
  it('returns exactly the three configured values, uncached', async () => {
    const res = await policyGET()
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ codeLength: 8, resendAfterSeconds: 45, codeTtlSeconds: 900 })
  })

  it('exposes nothing else from security config — no attempts, caps, session policy or future fields', async () => {
    const text = JSON.stringify(await (await policyGET()).json())
    for (const leak of ['otpMaxAttempts', 'otpMaxSendsPerHour', 'session', 'must-not-leak', 'secret', '@']) expect(text).not.toContain(leak)
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['codeLength', 'codeTtlSeconds', 'resendAfterSeconds'])
  })

  it('a malformed config value falls back to its code default, field by field', async () => {
    h.sec = { ...SECURITY, otpDigits: 99, otpResendWaitSeconds: -1, otpTtlSeconds: 0 }
    expect(await (await policyGET()).json()).toEqual(DEFAULT_LOGIN_POLICY)
    h.sec = { ...SECURITY, otpDigits: 4, otpResendWaitSeconds: 0 }
    expect(await (await policyGET()).json()).toEqual({ codeLength: 4, resendAfterSeconds: 0, codeTtlSeconds: 900 })
  })

  it('a config failure is a 503, never invented values', async () => {
    h.fail = true
    const res = await policyGET()
    expect(res.status).toBe(503)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(await res.json()).toEqual({ error: 'policy_unavailable' })
  })
})

// ─── Code length drives the input and the validation ─────────────────────────

describe('the configured code length', () => {
  it('the client accepts exactly what the route serves, and defaults anything malformed', () => {
    expect(parseLoginPolicy({ codeLength: 8, resendAfterSeconds: 45, codeTtlSeconds: 900 })).toEqual({ codeLength: 8, resendAfterSeconds: 45, codeTtlSeconds: 900 })
    expect(parseLoginPolicy({ codeLength: 3, resendAfterSeconds: 1.5, codeTtlSeconds: -1 })).toEqual(DEFAULT_LOGIN_POLICY)
    expect(parseLoginPolicy(null)).toEqual(DEFAULT_LOGIN_POLICY)
    expect(parseLoginPolicy({ error: 'policy_unavailable' })).toEqual(DEFAULT_LOGIN_POLICY)
  })

  it.each([4, 6, 8, 10])('length %i: input sanitising, completeness and pattern all agree', len => {
    const digits = '9876543210123'
    expect(sanitizeCodeInput(` ${digits} `, len)).toBe(digits.slice(0, len))
    expect(sanitizeCodeInput('12-34 56ab78', len)).toBe('12345678'.slice(0, len))
    expect(isCompleteCode(digits.slice(0, len), len)).toBe(true)
    expect(isCompleteCode(digits.slice(0, len - 1), len)).toBe(false)
    expect(isCompleteCode(digits.slice(0, len + 1), len)).toBe(false)
    expect(new RegExp(`^${codePatternAttr(len)}$`).test(digits.slice(0, len))).toBe(true)
    expect(new RegExp(`^${codePatternAttr(len)}$`).test(digits.slice(0, len - 1))).toBe(false)
  })

  it('the rendered field uses the same length for maxLength, pattern, label and placeholder', () => {
    const html = render({ step: 'otp', codeLength: 8 })
    expect(html).toContain('maxLength="8"')
    expect(html).toContain('pattern="\\d{8}"')
    expect(html).toContain('8-digit code')
    expect(html).toContain('placeholder="12345678"')
    expect(html).toContain('Enter the 8-digit code sent to a@example.test.')
    expect(html).not.toContain('6-digit')
    expect(html).toContain('autoComplete="one-time-code"')
    expect(html).toContain('inputMode="numeric"')
  })
})

// ─── Resend countdown ────────────────────────────────────────────────────────

describe('resend countdown', () => {
  const T0 = 1_800_000_000_000
  it('starts at the configured interval and counts down to 0, never below', () => {
    expect(resendSecondsLeft(T0, T0, 45)).toBe(45)
    expect(resendSecondsLeft(T0, T0 + 1, 45)).toBe(45)          // partial second rounds up
    expect(resendSecondsLeft(T0, T0 + 44_001, 45)).toBe(1)
    expect(resendSecondsLeft(T0, T0 + 45_000, 45)).toBe(0)
    expect(resendSecondsLeft(T0, T0 + 999_999, 45)).toBe(0)
    expect(resendSecondsLeft(null, T0, 45)).toBe(0)             // nothing requested yet
    expect(resendSecondsLeft(T0, T0, 0)).toBe(0)                // a zero wait offers resend at once
  })

  it('the resend button is disabled with the countdown while waiting, enabled at 0', () => {
    const waiting = render({ step: 'otp', resendIn: 42 })
    expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*data-testid="login-resend"/)
    expect(waiting).toContain('Resend code in 42s')
    const ready = render({ step: 'otp', resendIn: 0 })
    expect(ready).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="login-resend"/)
    expect(ready).toContain('Resend code</button>')
  })

  it('resend is also disabled while a request is in flight', () => {
    expect(render({ step: 'otp', resendIn: 0, busy: true })).toMatch(/<button[^>]*disabled=""[^>]*data-testid="login-resend"/)
  })
})

// ─── What the form says: never depends on account existence ─────────────────

describe('request / verify messages stay enumeration-safe', () => {
  it('every successful request gets the same generic notice — and it never claims a code was sent', () => {
    for (const body of [{ success: true }, null, { success: true, extra: 'anything' }]) {
      expect(requestOtpOutcome(200, body, false)).toEqual({ ok: true, notice: MESSAGES.requested })
      expect(requestOtpOutcome(200, body, true)).toEqual({ ok: true, notice: MESSAGES.reRequested })
    }
    for (const msg of [MESSAGES.requested, MESSAGES.reRequested]) {
      expect(msg).toMatch(/^(If this email can sign in|Request received\. If this email can sign in)/)
      expect(msg).not.toMatch(/\b(sent|resent)\b/i)
      expect(msg).not.toMatch(/registered|account (exists|found)|not found/i)
    }
  })

  it('429 gets a network-level message that says nothing about the email', () => {
    const out = requestOtpOutcome(429, { error: 'Too many requests. Please try again later.' }, false)
    expect(out).toEqual({ ok: false, error: MESSAGES.rateLimited })
    expect(MESSAGES.rateLimited).not.toMatch(/email|account|registered/i)
    expect(verifyOtpOutcome(429, null)).toEqual({ ok: false, error: MESSAGES.rateLimited })
  })

  it('server text is never echoed, except the email-format message', () => {
    expect(requestOtpOutcome(400, { error: 'Enter a valid email address.' }, false)).toEqual({ ok: false, error: MESSAGES.invalidEmail })
    expect(requestOtpOutcome(400, { error: 'No account for bob@x.test' }, false)).toEqual({ ok: false, error: MESSAGES.requestFailed })
    expect(requestOtpOutcome(500, { error: 'stack trace' }, false)).toEqual({ ok: false, error: MESSAGES.requestFailed })
  })

  it('verify: only authenticated:true succeeds; every failure is the one uniform message', () => {
    expect(verifyOtpOutcome(200, { authenticated: true })).toEqual({ ok: true })
    expect(verifyOtpOutcome(200, { authenticated: false })).toEqual({ ok: false, error: MESSAGES.verifyFailed })
    expect(verifyOtpOutcome(200, null)).toEqual({ ok: false, error: MESSAGES.verifyFailed })
    expect(verifyOtpOutcome(400, { error: 'expired' })).toEqual({ ok: false, error: MESSAGES.verifyFailed })
    expect(verifyOtpOutcome(500, { error: 'boom' })).toEqual({ ok: false, error: MESSAGES.verifyFailed })
  })
})

// ─── Destination after sign-in ───────────────────────────────────────────────

describe('safe destination', () => {
  it('a valid ?next= is honoured; anything else falls back to /attendee', () => {
    expect(attendeeNextFromSearch('?next=%2Fattendee%2Ftickets')).toBe('/attendee/tickets')
    for (const s of ['', '?next=https%3A%2F%2Fevil.example', '?next=%2F%2Fevil.example', '?next=%2Fdashboard', '?next=%2Fattendee%2Flogin']) {
      expect(attendeeNextFromSearch(s)).toBe(ATTENDEE_HOME)
    }
  })

  it('only an explicit authenticated:true session counts as already signed in', () => {
    expect(isAuthenticatedSession({ authenticated: true, email: 'a@x.test' })).toBe(true)
    for (const b of [{ authenticated: false }, { authenticated: 'true' }, {}, null, 'yes']) expect(isAuthenticatedSession(b)).toBe(false)
  })
})

describe('the login page wiring (source)', () => {
  const src = readFileSync(resolve(__dirname, '../../app/attendee/login/page.tsx'), 'utf8').replace(/\r\n/g, '\n')

  it('reads next from window.location inside an effect — no useSearchParams', () => {
    expect(src).toContain('attendeeNextFromSearch(window.location.search)')
    expect(src).not.toMatch(/import[^;]*\buseSearchParams\b/)   // not imported…
    expect(src).not.toMatch(/\buseSearchParams\s*\(/)            // …and never called
  })

  it('after verification and for an existing session, navigates ONLY to the validated destination', () => {
    expect(src).toContain('router.replace(next)')
    // M1-3: …except right after an expiry redirect (loop breaker — see attendeeSessionExpiry tests)
    expect(src).toContain('if (!cancelled && !cameFromExpiry && isAuthenticatedSession(body)) router.replace(destination)')
    expect(src).toContain('const cameFromExpiry = consumeRecentExpiryRedirect()')
    expect(src.match(/router\.(replace|push)\(/g)).toHaveLength(2)
    expect(src).not.toMatch(/router\.(replace|push)\('\/attendee'\)/)
  })

  it('the code length comes from the policy everywhere — nothing hard-codes six digits', () => {
    expect(src).toContain("fetch('/api/attendee/auth/policy'")
    expect(src).toContain('codeLength={policy.codeLength}')
    expect(src).toContain('isCompleteCode(code, policy.codeLength)')
    expect(src).toContain('sanitizeCodeInput(v, policy.codeLength)')
    expect(src).not.toMatch(/\\d\{6\}|maxLength=\{6\}|6-digit/)
  })

  it('request and verify payloads: { email } (+ eventSlug from an allow-listed registration next) and { email, otp }', () => {
    // Attendee Auth Batch E (G2) — the request carries `eventSlug` ONLY when `next` is an allow-listed event registration
    // page (lib/attendee/nextPath · registerEventSlug); otherwise it is exactly { email } as before.
    expect(src).toContain('body: JSON.stringify(eventSlug ? { email: trimmed, eventSlug } : { email: trimmed })')
    expect(src).toContain('const eventSlug = registerEventSlug(next)')
    expect(src).toContain('body: JSON.stringify({ email: email.trim(), otp: code })')
  })

  it('resend goes through the same request call, and only when the countdown is over', () => {
    expect(src).toContain('onResend={() => { if (resendIn === 0) void requestCode(true) }}')
  })
})

// ─── Policy loading safety ───────────────────────────────────────────────────

describe('no verification until the login policy has loaded', () => {
  const verifyBtn = (html: string) => html.match(/<button type="submit"[^>]*data-testid="login-verify"[^>]*>/)?.[0] ?? ''
  const codeInput = (html: string) => html.match(/<input[^>]*autoComplete="one-time-code"[^>]*>/)?.[0] ?? ''

  it('while loading: code field and verify button are disabled, and the button says why', () => {
    const html = render({ step: 'otp', policyState: 'loading' })
    expect(codeInput(html)).toContain('disabled=""')
    expect(verifyBtn(html)).toContain('disabled=""')
    expect(verifyBtn(html)).toContain('aria-busy="true"')
    expect(html).toContain('Loading sign-in settings…')
    expect(html).not.toContain('data-testid="login-policy-error"')
  })

  it('on failure: disabled, plus an alert with a Retry button', () => {
    const html = render({ step: 'otp', policyState: 'error' })
    expect(codeInput(html)).toContain('disabled=""')
    expect(verifyBtn(html)).toContain('disabled=""')
    expect(html).toMatch(/<div role="alert" data-testid="login-policy-error"/)
    expect(html).toContain(POLICY_ERROR.replace(/’/g, '’'))
    expect(html).toContain('data-testid="login-policy-retry"')
    expect(POLICY_ERROR).not.toMatch(/email|account|registered/i)
  })

  it('the failure alert is shown on the email step too (sending is still allowed)', () => {
    const html = render({ step: 'email', policyState: 'error' })
    expect(html).toContain('data-testid="login-policy-error"')
    expect(html).not.toMatch(/<button type="submit" disabled=""/)
  })

  it('when ready: enabled, no alert, normal label', () => {
    const html = render({ step: 'otp', policyState: 'ready' })
    expect(codeInput(html)).not.toContain('disabled=""')
    expect(verifyBtn(html)).not.toContain('disabled=""')
    expect(html).toContain('Verify &amp; continue')
    expect(html).not.toContain('login-policy-error')
  })

  it('the page gates verification on the policy state and wires Retry to a fresh load', () => {
    const src = readFileSync(resolve(__dirname, '../../app/attendee/login/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
    expect(src).toContain("if (policyState !== 'ready') return")
    expect(src).toContain("useState<'loading' | 'ready' | 'error'>('loading')")
    expect(src).toContain("if (!res.ok) throw new Error('policy')")
    expect(src).toContain('onRetryPolicy={loadPolicy}')
    // 'ready' is set only after a successful parse, never in the failure path
    const ready = src.indexOf("setPolicyState('ready')"), fail = src.indexOf("setPolicyState('error')")
    expect(ready).toBeGreaterThan(src.indexOf('setPolicy(parseLoginPolicy(body))'))
    expect(fail).toBeGreaterThan(ready)
  })
})

// ─── Accessibility ───────────────────────────────────────────────────────────

describe('status and error announcements', () => {
  it('a polite live region is ALWAYS present (so it is listening before a notice appears)', () => {
    for (const step of ['email', 'otp'] as const) {
      const html = render({ step, notice: null })
      expect(html).toMatch(/<p role="status" aria-live="polite" aria-atomic="true" data-testid="login-status"/)
    }
    expect(render({ step: 'otp', notice: MESSAGES.requested })).toContain(MESSAGES.requested)
  })

  it('errors are role="alert" and tied to the field with aria-describedby + aria-invalid', () => {
    for (const step of ['email', 'otp'] as const) {
      const html = render({ step, error: 'Enter a valid email address.' })
      expect(html).toContain('<p id="attendee-login-error" role="alert"')
      expect(html).toContain('aria-describedby="attendee-login-error"')
      expect(html).toContain('aria-invalid="true"')
    }
    const clean = render({ step: 'email', error: null })
    expect(clean).not.toContain('role="alert"')
    expect(clean).not.toContain('aria-invalid')
  })

  it('mobile: 16px inputs (no iOS zoom), full-height layout, 40px tap targets', () => {
    const html = render({ step: 'otp' })
    expect(html).toContain('min-h-[100dvh]')
    expect(html).toContain('text-[16px]')
    expect(html).toContain('min-h-[40px]')
  })
})

function render(over: Partial<AttendeeLoginFormProps>): string {
  const noop = () => {}
  const props: AttendeeLoginFormProps = {
    step: 'email', email: 'a@example.test', code: '', codeLength: 6, busy: false, error: null, notice: null, resendIn: 0,
    policyState: 'ready', onRetryPolicy: noop,
    onEmailChange: noop, onCodeChange: noop, onRequest: noop, onVerify: noop, onResend: noop, onChangeEmail: noop,
    ...over,
  }
  return renderToStaticMarkup(createElement(AttendeeLoginForm, props))
}
