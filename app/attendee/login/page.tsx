'use client'

// Attendee sign-in — email → one-time code.
//
// M1-2:
//   • the code length, resend wait and code lifetime come from GET /api/attendee/auth/policy
//     (security config), not a hard-coded six — the server's verify-otp uses the same value;
//   • "Resend code" is offered after the configured wait. The server's per-email cooldown,
//     hourly cap and per-IP limits stay authoritative; the countdown is only presentation;
//   • the form never says a code was sent — request-otp answers the same for every email;
//   • `?next=` is read from window.location inside an effect (no useSearchParams, so no
//     Suspense boundary) and validated by lib/attendee/nextPath — only portal paths survive;
//   • an attendee who already has a valid session goes straight to that destination;
//   • no code can be verified until the policy has LOADED: while it loads, or if it fails, the
//     code field and verify button are disabled, and a failure shows an alert with Retry.
// Request and verify payloads are unchanged: { email } and { email, otp }.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { AttendeeLoginForm } from '@/components/attendee/AttendeeLoginForm'
import { attendeeNextFromSearch, registerEventSlug, ATTENDEE_HOME } from '@/lib/attendee/nextPath'
import { consumeRecentExpiryRedirect, resetAttendeeLoginRedirect } from '@/lib/attendee/sessionExpiry'
import {
  DEFAULT_LOGIN_POLICY, MESSAGES, parseLoginPolicy, sanitizeCodeInput, isCompleteCode,
  resendSecondsLeft, requestOtpOutcome, verifyOtpOutcome, isAuthenticatedSession,
  type AttendeeLoginPolicy,
} from '@/lib/attendee/loginPolicy'
// Attendee Auth Batch C — OPTIONAL email + password sign-in for attendees who created an account (separate, in-memory
// 'rd-attendee' Firebase app; exchanged at once for the same attendee cookie session). Email code stays the default.
import { signInAttendeeWithPassword } from '@/lib/attendee/passwordClient'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export default function AttendeeLoginPage() {
  const router = useRouter()
  const [step,       setStep]       = useState<'email' | 'otp'>('email')
  const [email,      setEmail]      = useState('')
  const [code,       setCode]       = useState('')
  const [busy,       setBusy]       = useState(false)
  const [error,      setError]      = useState<string | null>(null)
  const [notice,     setNotice]     = useState<string | null>(null)
  const [policy,     setPolicy]     = useState<AttendeeLoginPolicy>(DEFAULT_LOGIN_POLICY)
  const [policyState, setPolicyState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [acceptedAt, setAcceptedAt] = useState<number | null>(null)
  const [now,        setNow]        = useState(() => Date.now())
  const [next,       setNext]       = useState<string>(ATTENDEE_HOME)
  const [mode,       setMode]       = useState<'code' | 'password'>('code')
  const [password,   setPassword]   = useState('')

  // The ONE navigation after a successful sign-in (email code or password): only to the validated destination.
  const finishSignIn = useCallback(() => router.replace(next), [router, next])

  // The login policy. 'ready' ONLY on a 2xx with a body: until then — and after any failure —
  // verification stays disabled. A newer load supersedes an older one (Retry while in flight).
  const policyLoad = useRef(0)
  const loadPolicy = useCallback(() => {
    const id = ++policyLoad.current
    setPolicyState('loading')
    fetch('/api/attendee/auth/policy', { cache: 'no-store' })
      .then(res => { if (!res.ok) throw new Error('policy'); return res.json() })
      .then(body => {
        if (id !== policyLoad.current) return
        setPolicy(parseLoginPolicy(body))
        setPolicyState('ready')
      })
      .catch(() => { if (id === policyLoad.current) setPolicyState('error') })
  }, [])

  // Destination + policy + "already signed in?" — once, after mount. Deferred so no setState
  // runs synchronously in the effect body.
  useEffect(() => {
    let cancelled = false
    const t = setTimeout(() => {
      const destination = attendeeNextFromSearch(window.location.search)
      setNext(destination)

      loadPolicy()

      // M1-3 loop breaker: arriving here from an expiry redirect moments ago means a portal API
      // just refused the session — do NOT bounce straight back on /me's word; show the form.
      const cameFromExpiry = consumeRecentExpiryRedirect()
      // M-1: the once-only expiry redirect has done its job — login has rendered. Release its
      // latch so that, if the attendee goes Back into the portal without signing in, the shell
      // can send them here again instead of waiting forever on a redirect it is not allowed to
      // make. Done here (inside the deferred, cancellable mount work — never in cleanup) and
      // AFTER the marker above is consumed, so the one-time "don't auto-forward" skip stands.
      resetAttendeeLoginRedirect()
      fetch('/api/attendee/me', { cache: 'no-store' })
        .then(res => res.json())
        .then(body => { if (!cancelled && !cameFromExpiry && isAuthenticatedSession(body)) router.replace(destination) })
        .catch(() => { /* not signed in — stay on the form */ })
    }, 0)
    return () => { cancelled = true; clearTimeout(t) }
  }, [router, loadPolicy])

  // Countdown tick — only while a wait is running.
  const resendIn = resendSecondsLeft(acceptedAt, now, policy.resendAfterSeconds)
  useEffect(() => {
    if (resendIn <= 0) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [resendIn])

  const requestCode = useCallback(async (isResend: boolean) => {
    const trimmed = email.trim()
    if (!EMAIL_RE.test(trimmed)) { setError(MESSAGES.invalidEmail); return }
    setBusy(true); setError(null)
    try {
      // Attendee Auth Batch E (G2) — arriving from a require-sign-in event's registration page, the event is sent
      // along so an APPROVED CONTACT of that event (who may have no history yet) can receive a code. Only the slug
      // of an allow-listed registration destination is ever sent; the server decides everything else.
      const eventSlug = registerEventSlug(next)
      const res  = await fetch('/api/attendee/auth/request-otp', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(eventSlug ? { email: trimmed, eventSlug } : { email: trimmed }),
      })
      const body = await res.json().catch(() => null)
      const out  = requestOtpOutcome(res.status, body, isResend)
      if (!out.ok) { setError(out.error); return }
      const t = Date.now()
      setAcceptedAt(t); setNow(t)
      setNotice(out.notice)
      if (!isResend) { setStep('otp'); setCode('') }
    } catch {
      setError(MESSAGES.network)
    } finally { setBusy(false) }
  }, [email, next])

  async function verifyCode() {
    if (policyState !== 'ready') return          // never verify against an unloaded policy
    if (!isCompleteCode(code, policy.codeLength)) { setError(`Enter the ${policy.codeLength}-digit code.`); return }
    setBusy(true); setError(null)
    try {
      const res  = await fetch('/api/attendee/auth/verify-otp', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: email.trim(), otp: code }),
      })
      const body = await res.json().catch(() => null)
      const out  = verifyOtpOutcome(res.status, body)
      if (!out.ok) { setError(out.error); return }
      finishSignIn()
    } catch {
      setError(MESSAGES.network)
    } finally { setBusy(false) }
  }

  // Batch C — email + password (attendee accounts only). Messages never say whether the email has an account.
  async function passwordSignIn() {
    const trimmed = email.trim()
    if (!EMAIL_RE.test(trimmed)) { setError(MESSAGES.invalidEmail); return }
    if (!password) { setError('Enter your password.'); return }
    setBusy(true); setError(null)
    try {
      const out = await signInAttendeeWithPassword(trimmed, password)
      if (!out.ok) { setError(out.error); return }
      setPassword('')
      finishSignIn()
    } finally { setBusy(false) }
  }

  return (
    <AttendeeLoginForm
      step={step}
      email={email}
      code={code}
      codeLength={policy.codeLength}
      busy={busy}
      error={error}
      notice={notice}
      resendIn={resendIn}
      policyState={policyState}
      onRetryPolicy={loadPolicy}
      onEmailChange={setEmail}
      onCodeChange={v => setCode(sanitizeCodeInput(v, policy.codeLength))}
      onRequest={() => void requestCode(false)}
      onVerify={() => void verifyCode()}
      onResend={() => { if (resendIn === 0) void requestCode(true) }}
      onChangeEmail={() => { setStep('email'); setCode(''); setError(null); setNotice(null); setAcceptedAt(null) }}
      mode={mode}
      password={password}
      onModeChange={m => { setMode(m); setError(null); setNotice(null) }}
      onPasswordChange={setPassword}
      onPasswordSignIn={() => void passwordSignIn()}
    />
  )
}
