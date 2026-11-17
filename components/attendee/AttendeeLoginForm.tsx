'use client'

// M1-2 — the attendee login form's markup, presentational only (state lives in
// app/attendee/login/page.tsx). Kept separate so it renders to static markup in the node test
// environment: the configured code length, the resend countdown and the accessibility
// attributes are all asserted on real rendered output.
//
// Accessibility:
//   • ONE persistent polite live region carries notices, so a screen reader announces "a code
//     is on its way" and the countdown's end without stealing focus;
//   • errors are a separate role="alert" region and are tied to the field with aria-describedby;
//   • the code field announces its length ("8-digit code") and uses the one-time-code autofill.
//
// Policy safety (M1-2 correction): until the login policy has loaded, the code field and the
// verify button are disabled — a code is only ever checked against the server-configured
// length. If the policy cannot load, a role="alert" box explains it and offers Retry.

import { Mail, KeyRound, Loader2, ShieldCheck, ArrowLeft, RotateCw, AlertCircle, Lock } from 'lucide-react'
import { codePatternAttr } from '@/lib/attendee/loginPolicy'

export interface AttendeeLoginFormProps {
  step:        'email' | 'otp'
  email:       string
  code:        string
  codeLength:  number
  busy:        boolean
  error:       string | null
  notice:      string | null
  /** 0 ⇒ "Resend code" is offered; >0 ⇒ the countdown is shown and the button is disabled. */
  resendIn:    number
  /** The login policy (code length etc.): verification is possible only when 'ready'. */
  policyState: 'loading' | 'ready' | 'error'
  onRetryPolicy:  () => void
  onEmailChange:  (v: string) => void
  onCodeChange:   (v: string) => void
  onRequest:      () => void
  onVerify:       () => void
  onResend:       () => void
  onChangeEmail:  () => void
  // ── Attendee Auth Batch C — OPTIONAL email + password sign-in (for attendees who created an account). The method
  //    switch renders only when `onModeChange` is given; omitted ⇒ the email-code form exactly as before.
  mode?:             'code' | 'password'
  password?:         string
  onModeChange?:     (m: 'code' | 'password') => void
  onPasswordChange?: (v: string) => void
  onPasswordSignIn?: () => void
}

const PRIMARY = 'inline-flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[14px] font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60'
const FIELD   = 'w-full rounded-lg border border-border bg-background py-2.5 pl-9 pr-3 text-foreground outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60'

export const POLICY_ERROR = 'We couldn’t load the sign-in settings, so codes can’t be checked yet. Check your connection and try again.'

export function AttendeeLoginForm(p: AttendeeLoginFormProps) {
  const errorId = 'attendee-login-error'
  const policyReady = p.policyState === 'ready'
  const placeholder = '1234567890'.slice(0, p.codeLength)

  return (
    // M2-9 · #3 — the sign-in page's ONE <main> landmark (the login route renders without the portal shell, which owns
    // the <main> on every other attendee page). Same element box and classes as the former <div>; nothing else changes.
    <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-7">
        <div className="mb-5 text-center">
          <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-xl text-primary-foreground shadow-sm" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>
            <ShieldCheck className="size-6" aria-hidden />
          </div>
          <h1 className="text-[19px] font-bold tracking-tight text-foreground">Attendee sign in</h1>
          <p className="mt-1 break-words text-[13px] text-muted-foreground">
            {p.step === 'email'
              ? (p.mode === 'password' ? 'Use your attendee account email and password.' : 'Use the email you registered or donated with.')
              : `Enter the ${p.codeLength}-digit code sent to ${p.email}.`}
          </p>
        </div>

        {/* Always rendered, so assistive tech is already listening when a notice appears. */}
        <p role="status" aria-live="polite" aria-atomic="true" data-testid="login-status"
          className={p.notice ? 'mb-3 rounded-lg bg-muted/50 px-3 py-2 text-[12.5px] text-muted-foreground' : 'sr-only'}>
          {p.notice ?? ''}
        </p>

        {p.policyState === 'error' && (
          <div role="alert" data-testid="login-policy-error" className="mb-3 flex flex-col gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-[12.5px] text-destructive">
            <p className="flex items-start gap-2"><AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />{POLICY_ERROR}</p>
            <button type="button" onClick={p.onRetryPolicy} data-testid="login-policy-retry"
              className="inline-flex min-h-[36px] items-center justify-center gap-1.5 self-start rounded-md border border-border bg-card px-3 text-[12.5px] font-medium text-foreground hover:bg-muted">
              <RotateCw className="size-3.5" aria-hidden /> Retry
            </button>
          </div>
        )}

        {/* Batch C — the sign-in METHOD switch (email code is the default and needs no account). */}
        {p.onModeChange && p.step === 'email' && (
          <div role="tablist" aria-label="Sign-in method" className="mb-4 grid grid-cols-2 gap-1 rounded-lg bg-muted/60 p-1">
            {([['code', 'Email code'], ['password', 'Password']] as const).map(([m, label]) => {
              const active = (p.mode ?? 'code') === m
              return (
                <button key={m} type="button" role="tab" aria-selected={active} data-testid={`login-mode-${m}`}
                  onClick={() => p.onModeChange?.(m)}
                  className={`min-h-[36px] rounded-md px-3 text-[13px] font-semibold transition-colors ${active ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
                  {label}
                </button>
              )
            })}
          </div>
        )}

        {p.step === 'email' && p.mode === 'password' ? (
          <form onSubmit={e => { e.preventDefault(); p.onPasswordSignIn?.() }} className="space-y-3" noValidate data-testid="login-password-form">
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Email</span>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="email" inputMode="email" autoComplete="username" autoFocus required
                  value={p.email} onChange={e => p.onEmailChange(e.target.value)} placeholder="you@example.com"
                  aria-invalid={p.error ? true : undefined} aria-describedby={p.error ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
            </label>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Password</span>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="password" autoComplete="current-password" required data-testid="login-password"
                  value={p.password ?? ''} onChange={e => p.onPasswordChange?.(e.target.value)}
                  aria-invalid={p.error ? true : undefined} aria-describedby={p.error ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
            </label>
            {p.error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{p.error}</p>}
            <button type="submit" disabled={p.busy} aria-busy={p.busy} data-testid="login-password-submit" className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {p.busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Sign in
            </button>
            <div className="flex flex-col items-center gap-1 pt-1 text-[12.5px] sm:flex-row sm:justify-between">
              <a href="/attendee/forgot" data-testid="login-forgot" className="inline-flex min-h-[36px] items-center font-medium text-primary hover:underline">Forgot password?</a>
              <a href="/attendee/signup" className="inline-flex min-h-[36px] items-center font-medium text-primary hover:underline">Create account</a>
            </div>
            <p className="text-center text-[12px] leading-relaxed text-muted-foreground">
              Passwords are only for attendee accounts. No account? Use an email code — it works for every registration.
            </p>
          </form>
        ) : p.step === 'email' ? (
          <form onSubmit={e => { e.preventDefault(); p.onRequest() }} className="space-y-3" noValidate>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Email</span>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input
                  type="email" inputMode="email" autoComplete="email" autoFocus required
                  value={p.email} onChange={e => p.onEmailChange(e.target.value)}
                  placeholder="you@example.com"
                  aria-invalid={p.error ? true : undefined}
                  aria-describedby={p.error ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`}
                />
              </div>
            </label>
            {p.error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{p.error}</p>}
            <button type="submit" disabled={p.busy} aria-busy={p.busy} className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {p.busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Send code
            </button>
            {/* Attendee Auth Batch B — the deliberate, clearly separate entry to account creation. Signing in never
                creates an account; an account is optional (email codes work without one). */}
            <p className="pt-1 text-center text-[12.5px] text-muted-foreground">
              Want an account?{' '}
              <a href="/attendee/signup" data-testid="login-create-account" className="font-medium text-primary hover:underline">Create account</a>
            </p>
          </form>
        ) : (
          <form onSubmit={e => { e.preventDefault(); p.onVerify() }} className="space-y-3" noValidate>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">{p.codeLength}-digit code</span>
              <div className="relative">
                <KeyRound className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input
                  type="text" inputMode="numeric" autoComplete="one-time-code" autoFocus required
                  disabled={!policyReady}
                  maxLength={p.codeLength} pattern={codePatternAttr(p.codeLength)}
                  value={p.code} onChange={e => p.onCodeChange(e.target.value)}
                  placeholder={placeholder}
                  aria-invalid={p.error ? true : undefined}
                  aria-describedby={p.error ? errorId : undefined}
                  className={`${FIELD} text-[16px] tracking-[0.3em] sm:text-[15px]`}
                />
              </div>
            </label>
            {p.error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{p.error}</p>}
            <button type="submit" disabled={p.busy || !policyReady} aria-busy={p.busy || p.policyState === 'loading'}
              data-testid="login-verify" className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {(p.busy || p.policyState === 'loading') && <Loader2 className="size-4 animate-spin" aria-hidden />}
              {p.policyState === 'loading' ? 'Loading sign-in settings…' : 'Verify & continue'}
            </button>
            <div className="flex flex-col items-center gap-1.5 pt-1 sm:flex-row sm:justify-between">
              <button type="button" onClick={p.onResend} disabled={p.busy || p.resendIn > 0}
                data-testid="login-resend"
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:text-muted-foreground disabled:no-underline">
                <RotateCw className="size-3.5" aria-hidden />
                {p.resendIn > 0 ? `Resend code in ${p.resendIn}s` : 'Resend code'}
              </button>
              <button type="button" onClick={p.onChangeEmail}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-2 text-[13px] font-medium text-muted-foreground hover:text-foreground">
                <ArrowLeft className="size-3.5" aria-hidden /> Use a different email
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  )
}
