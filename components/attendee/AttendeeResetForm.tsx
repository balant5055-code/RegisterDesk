'use client'

// Attendee Auth Batch C — the "Choose a new password" markup, presentational only (state lives in
// app/attendee/reset/page.tsx, transitions in lib/attendee/resetFlow). Kept separate so every state renders to static
// markup in the node test environment.

import { Lock, Loader2, KeyRound, RotateCw } from 'lucide-react'
import type { ResetView } from '@/lib/attendee/resetFlow'

export interface AttendeeResetFormProps {
  view:      ResetView
  password:  string
  confirm:   string
  busy:      boolean
  minLength: number
  onPasswordChange: (v: string) => void
  onConfirmChange:  (v: string) => void
  onSubmit: () => void
  onRetry:  () => void
}

const PRIMARY = 'inline-flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2.5 text-[14px] font-semibold text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60'
const FIELD   = 'w-full rounded-lg border border-border bg-background py-2.5 pl-9 pr-3 text-foreground outline-none focus:ring-2 focus:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-60'

export function AttendeeResetForm(p: AttendeeResetFormProps) {
  const v = p.view
  const errorId = 'attendee-reset-error'
  const formError = v.kind === 'form' ? v.error : null
  const email = v.kind === 'form' || v.kind === 'securing' || v.kind === 'secure_failed' ? v.email : null

  return (
    <main className="flex min-h-[100dvh] items-center justify-center bg-background px-4 py-8">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-7">
        <div className="mb-5 text-center">
          <div className="mx-auto mb-3 flex size-12 items-center justify-center rounded-xl text-primary-foreground shadow-sm" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden>
            <KeyRound className="size-6" aria-hidden />
          </div>
          <h1 className="text-[19px] font-bold tracking-tight text-foreground">Choose a new password</h1>
          <p className="mt-1 break-words text-[13px] text-muted-foreground" data-testid="reset-subtitle">
            {email ? `For ${email}` : 'For your RegisterDesk attendee account.'}
          </p>
        </div>

        {v.kind === 'checking' && (
          <p role="status" data-testid="reset-checking" className="flex items-center justify-center gap-2 text-[13px] text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Checking your link…
          </p>
        )}

        {v.kind === 'invalid' && (
          <div className="space-y-3">
            <p role="alert" data-testid="reset-invalid" className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-[13px] text-destructive">{v.error}</p>
            <a href="/attendee/forgot" className="block text-center text-[13px] font-medium text-primary hover:underline">Request a new link</a>
          </div>
        )}

        {(v.kind === 'securing' || v.kind === 'secured') && (
          <p role="status" data-testid="reset-securing" className="flex items-center justify-center gap-2 rounded-lg bg-muted/50 px-3 py-2.5 text-center text-[13px] text-foreground">
            <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden />
            {v.kind === 'securing' ? 'Password changed. Signing you in and signing out your other devices…' : 'All set. Opening your account…'}
          </p>
        )}

        {v.kind === 'secure_failed' && (
          <div className="space-y-3">
            <p role="alert" data-testid="reset-secure-failed" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-[13px] text-foreground">{v.error}</p>
            <button type="button" onClick={p.onRetry} disabled={p.busy} aria-busy={p.busy} data-testid="reset-retry" className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {p.busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RotateCw className="size-4" aria-hidden />} Retry
            </button>
          </div>
        )}

        {v.kind === 'form' && (
          <form onSubmit={e => { e.preventDefault(); p.onSubmit() }} className="space-y-3" noValidate>
            {/* Hidden username field so password managers file the new password under the right account. */}
            <input type="email" autoComplete="username" value={v.email} readOnly hidden />
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">New password</span>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="password" autoComplete="new-password" autoFocus required data-testid="reset-password"
                  value={p.password} onChange={e => p.onPasswordChange(e.target.value)} disabled={p.busy}
                  aria-invalid={formError ? true : undefined} aria-describedby={formError ? errorId : 'reset-hint'}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
              <span id="reset-hint" className="mt-1 block text-[12px] text-muted-foreground">At least {p.minLength} characters.</span>
            </label>
            <label className="block">
              <span className="mb-1 block text-[12.5px] font-medium text-muted-foreground">Confirm new password</span>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <input type="password" autoComplete="new-password" required data-testid="reset-confirm"
                  value={p.confirm} onChange={e => p.onConfirmChange(e.target.value)} disabled={p.busy}
                  aria-invalid={formError ? true : undefined} aria-describedby={formError ? errorId : undefined}
                  className={`${FIELD} text-[16px] sm:text-[14px]`} />
              </div>
            </label>
            {formError && <p id={errorId} role="alert" className="text-[13px] text-destructive">{formError}</p>}
            <button type="submit" disabled={p.busy} aria-busy={p.busy} data-testid="reset-submit" className={PRIMARY} style={{ backgroundImage: 'var(--primary-gradient)' }}>
              {p.busy && <Loader2 className="size-4 animate-spin" aria-hidden />} Save new password
            </button>
          </form>
        )}
      </div>
    </main>
  )
}
