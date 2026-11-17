'use client'

// Attendee Auth Batch C — "Forgot password" (/attendee/forgot). Signed-out page (rendered without the portal shell).
//
// Email → POST /api/attendee/auth/password-reset. The answer is identical for every address, so this page never says
// whether the email has an attendee account; only an active attendee account is ever emailed a reset link. Attendees
// without an account (or who would rather not use a password) can always sign in with a one-time email code.

import { useState } from 'react'
import { Mail, Loader2, KeyRound } from 'lucide-react'
import { ATTENDEE_LOGIN } from '@/lib/attendee/nextPath'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PRIMARY  = 'inline-flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[14px] font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60'
const FIELD    = 'w-full rounded-lg border border-border bg-background py-2.5 pl-9 pr-3 text-foreground outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60'

/** Shown for EVERY address (anti-enumeration). */
const RESET_SENT_NOTICE = 'If this email has an attendee account, we’ve sent it a link to choose a new password. It can take a minute to arrive and expires in 1 hour.'

export default function AttendeeForgotPasswordPage() {
  const [email, setEmail] = useState('')
  const [busy,  setBusy]  = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sent,  setSent]  = useState(false)

  async function submit() {
    const trimmed = email.trim()
    if (!EMAIL_RE.test(trimmed)) { setError('Enter a valid email address.'); return }
    setBusy(true); setError(null)
    try {
      const res = await fetch('/api/attendee/auth/password-reset', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: trimmed }),
      })
      if (!res.ok) {
        const body = await res.json().catch(() => null) as { error?: string } | null
        setError(res.status === 429 ? 'Too many requests. Please wait a few minutes and try again.' : body?.error ?? 'Something went wrong. Please try again.')
        return
      }
      setSent(true)
    } catch {
      setError('Network error. Check your connection and try again.')
    } finally { setBusy(false) }
  }

  const errorId = 'attendee-forgot-error'
  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-7">
        <div className="mb-5 text-center">
          <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-xl text-primary-foreground shadow-sm" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>
            <KeyRound className="size-6" aria-hidden />
          </div>
          <h1 className="text-[19px] font-bold tracking-tight text-foreground">Reset your password</h1>
          <p className="mt-1 text-[13px] text-muted-foreground">For attendee accounts. We’ll email you a secure link.</p>
        </div>

        <p role="status" aria-live="polite" aria-atomic="true" data-testid="forgot-status"
          className={sent ? 'mb-3 rounded-lg bg-muted/50 px-3 py-2 text-[12.5px] text-muted-foreground' : 'sr-only'}>
          {sent ? RESET_SENT_NOTICE : ''}
        </p>

        {!sent && (
          <form onSubmit={e => { e.preventDefault(); void submit() }} className="space-y-3" noValidate>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Email</span>
              <div className="relative">
                <Mail className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="email" inputMode="email" autoComplete="email" autoFocus required data-testid="forgot-email"
                  value={email} onChange={e => setEmail(e.target.value)} placeholder="you@example.com"
                  aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
            </label>
            {error && <p id={errorId} role="alert" className="text-[13px] text-destructive">{error}</p>}
            <button type="submit" disabled={busy} aria-busy={busy} data-testid="forgot-submit" className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Send reset link
            </button>
          </form>
        )}

        <p className="mt-4 text-center text-[12.5px] text-muted-foreground">
          No account, or rather not use a password? <a href={ATTENDEE_LOGIN} className="font-medium text-primary hover:underline">Sign in with an email code</a>
        </p>
      </div>
    </main>
  )
}
