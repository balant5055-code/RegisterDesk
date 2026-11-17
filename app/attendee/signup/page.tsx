'use client'

// Attendee Auth Batch B — EXPLICIT attendee account creation (/attendee/signup).
//
// Two steps, both deliberate:
//   1. Email → POST /api/attendee/account/signup/start. The answer is identical for every address, so this page
//      never says whether a code was sent, an account exists, or the address belongs to someone else.
//   2. Code + an explicit consent checkbox → POST /api/attendee/account/signup/complete. Nothing is created
//      until both are given; the server checks consent before it touches the code.
// On success the server has issued the normal attendee session, and the attendee lands in the portal.
//
// Not here, on purpose: phone numbers or any other personal data. Signing in with an email code (/attendee/login)
// never needs an account.
//
// Attendee Auth Batch C — an OPTIONAL password on step 2. Left blank, the account signs in with email codes only
// (exactly as in Batch B); set, Firebase stores it (the server sets it with the Admin SDK) and the attendee may also
// sign in with email + password. It never replaces an existing password (that is "Forgot password").

import { useCallback, useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Mail, KeyRound, Loader2, UserPlus, ArrowLeft, Lock } from 'lucide-react'
import { DEFAULT_LOGIN_POLICY, parseLoginPolicy, sanitizeCodeInput, isCompleteCode } from '@/lib/attendee/loginPolicy'
import { attendeePasswordProblem, ATTENDEE_PASSWORD_MIN } from '@/lib/attendee/passwordPolicy'
import { ATTENDEE_HOME, ATTENDEE_LOGIN } from '@/lib/attendee/nextPath'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PRIMARY  = 'inline-flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[14px] font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60'
const FIELD    = 'w-full rounded-lg border border-border bg-background py-2.5 pl-9 pr-3 text-foreground outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60'

/** Shown after step 1 for EVERY address (anti-enumeration). */
const SIGNUP_SENT_NOTICE ='If this email can be used for a new account, we’ve sent it a code. Otherwise we’ve sent instructions for signing in.'

export default function AttendeeSignupPage() {
  const router = useRouter()
  const [step,    setStep]    = useState<'email' | 'code'>('email')
  const [email,   setEmail]   = useState('')
  const [code,    setCode]    = useState('')
  const [consent, setConsent] = useState(false)
  const [password, setPassword] = useState('')       // Batch C — optional
  const [busy,    setBusy]    = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  const [codeLength, setCodeLength]   = useState(DEFAULT_LOGIN_POLICY.codeLength)

  useEffect(() => {
    let cancelled = false
    fetch('/api/attendee/auth/policy', { cache: 'no-store' })
      .then(res => (res.ok ? res.json() : null))
      .then(body => { if (!cancelled && body) setCodeLength(parseLoginPolicy(body).codeLength) })
      .catch(() => { /* the default length stays; the server still decides */ })
    return () => { cancelled = true }
  }, [])

  const start = useCallback(async () => {
    const trimmed = email.trim()
    if (!EMAIL_RE.test(trimmed)) { setError('Enter a valid email address.'); return }
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/attendee/account/signup/start', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: trimmed }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        setError(body?.error ?? 'Something went wrong. Please try again.')
        return
      }
      setStep('code'); setCode(''); setConsent(false)
    } catch {
      setError('Network error. Check your connection and try again.')
    } finally { setBusy(false) }
  }, [email])

  const complete = useCallback(async () => {
    if (!isCompleteCode(code, codeLength)) { setError(`Enter the ${codeLength}-digit code.`); return }
    if (!consent) { setError('Please confirm that you want to create an account.'); return }
    const pwProblem = password ? attendeePasswordProblem(password) : null
    if (pwProblem) { setError(pwProblem); return }
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/attendee/account/signup/complete', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(password ? { email: email.trim(), otp: code, consent: true, password } : { email: email.trim(), otp: code, consent: true }),
      })
      const body = await res.json().catch(() => null) as { error?: string; reason?: string } | null
      if (res.ok) { router.replace(ATTENDEE_HOME); return }
      if (body?.reason === 'ACCOUNT_UNAVAILABLE') setUnavailable(true)
      setError(body?.error ?? 'Something went wrong. Please try again.')
    } catch {
      setError('Network error. Check your connection and try again.')
    } finally { setBusy(false) }
  }, [code, codeLength, consent, email, password, router])

  const errorId = 'attendee-signup-error'
  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-7">
        <div className="mb-5 text-center">
          <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-xl text-primary-foreground shadow-sm" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>
            <UserPlus className="size-6" aria-hidden />
          </div>
          <h1 className="text-[19px] font-bold tracking-tight text-foreground">Create an attendee account</h1>
          <p className="mt-1 break-words text-[13px] text-muted-foreground">
            {step === 'email'
              ? 'Optional — you can always sign in with an email code without one.'
              : `Enter the code we sent to ${email.trim()}, then confirm.`}
          </p>
        </div>

        <p role="status" aria-live="polite" aria-atomic="true" data-testid="signup-status"
          className={step === 'code' ? 'mb-3 rounded-lg bg-muted/50 px-3 py-2 text-[12.5px] text-muted-foreground' : 'sr-only'}>
          {step === 'code' ? SIGNUP_SENT_NOTICE : ''}
        </p>

        {step === 'email' ? (
          <form onSubmit={e => { e.preventDefault(); void start() }} className="space-y-3" noValidate>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Email</span>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="email" inputMode="email" autoComplete="email" autoFocus required
                  value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com"
                  aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
            </label>
            {error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{error}</p>}
            <button type="submit" disabled={busy} aria-busy={busy} className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Send code
            </button>
          </form>
        ) : (
          <form onSubmit={e => { e.preventDefault(); void complete() }} className="space-y-3" noValidate>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">{codeLength}-digit code</span>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required maxLength={codeLength}
                  value={code} onChange={e => setCode(sanitizeCodeInput(e.target.value, codeLength))}
                  aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                  data-testid="signup-code" className={`${FIELD} text-[16px] tracking-[0.3em] sm:text-[15px]`} />
              </div>
            </label>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Password <span className="font-normal">(optional)</span></span>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)}
                  data-testid="signup-password" aria-describedby="signup-password-hint"
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
              <span id="signup-password-hint" className="mt-1 block text-[12px] leading-snug text-muted-foreground">
                Add one to also sign in with email + password (at least {ATTENDEE_PASSWORD_MIN} characters). Leave it blank to sign in with email codes only.
              </span>
            </label>
            <label className="flex items-start gap-2.5 text-[12.5px] leading-snug text-foreground">
              <input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} data-testid="signup-consent"
                className="mt-0.5 size-4 shrink-0 rounded border-border accent-[var(--primary)]" />
              <span>
                Create a RegisterDesk attendee account for <strong className="break-all">{email.trim()}</strong>. I agree to the{' '}
                <a href="/terms" target="_blank" rel="noopener" className="font-medium text-primary hover:underline">Terms</a> and the{' '}
                <a href="/privacy" target="_blank" rel="noopener" className="font-medium text-primary hover:underline">Privacy Policy</a>.
              </span>
            </label>
            {error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{error}</p>}
            {unavailable && (
              <a href={ATTENDEE_LOGIN} className="block text-center text-[13px] font-medium text-primary hover:underline">Sign in with an email code</a>
            )}
            <button type="submit" disabled={busy || !consent} aria-busy={busy} data-testid="signup-create"
              className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Create account
            </button>
            <button type="button" onClick={() => { setStep('email'); setError(null); setUnavailable(false) }}
              className="mx-auto flex min-h-[40px] items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-muted-foreground hover:text-foreground">
              <ArrowLeft className="size-3.5" aria-hidden /> Use a different email
            </button>
          </form>
        )}

        <p className="mt-4 text-center text-[12.5px] text-muted-foreground">
          Already have access? <a href={ATTENDEE_LOGIN} className="font-medium text-primary hover:underline">Sign in with an email code</a>
        </p>
      </div>
    </main>
  )
}
