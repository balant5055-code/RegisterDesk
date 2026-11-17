// Attendee Auth · Batch C — the password-reset PAGE state machine. Pure (no imports beyond types): unit-tested.
//
//   checking ─▶ form ──apply ok──▶ securing ──secure ok──▶ secured  (navigate to the portal)
//                │                    │
//                │                    └─secure fails──▶ secure_failed ──Retry──▶ securing   (never re-applies)
//                ├─apply: weak / invalid password ─▶ form (+ error)
//                ├─apply: network ─▶ form (+ error, `uncertain`: Firebase may have applied it)
//                └─apply: link (expired / used / invalid) ─▶ invalid
//                     … unless `uncertain`: a used code after a network failure may mean OUR earlier attempt
//                       succeeded — so we PROBE by securing with the new password; if that sign-in is refused, the
//                       password was not changed and the link really is invalid.
//
// Success ("secured") is reached ONLY after the server has ended every other session of the account and issued this
// device's session. "Password changed but other devices not signed out yet" is a distinct, visible, retryable state.

export type ResetView =
  | { kind: 'checking' }
  | { kind: 'invalid'; error: string }
  | { kind: 'form'; oobCode: string; email: string; error: string | null; uncertain: boolean }
  | { kind: 'securing'; oobCode: string; email: string; probe: boolean }
  | { kind: 'secure_failed'; oobCode: string; email: string; error: string }
  | { kind: 'secured' }

export type ApplyOutcome = { ok: true } | { ok: false; kind: 'invalid_password' | 'weak' | 'link' | 'network'; error: string }
export type SecureOutcome = { ok: true } | { ok: false; error: string; wrongPassword?: boolean }

export const RESET_FLOW_MESSAGES = {
  linkInvalid:  'This reset link is invalid, already used or expired. Request a new one.',
  secureFailed: 'Your password was changed, but we couldn’t finish signing out your other devices. Please retry — your account isn’t fully secured until this succeeds.',
  mismatch:     'The passwords don’t match.',
} as const

/** May the form submit right now? (Guards double clicks / Enter-mashing: only from 'form', never while busy.) */
export function canSubmitReset(view: ResetView, busy: boolean): boolean {
  return view.kind === 'form' && !busy
}

/** May "Retry" run? Only from 'secure_failed', never while busy — and it never re-applies the reset code. */
export function canRetrySecure(view: ResetView, busy: boolean): boolean {
  return view.kind === 'secure_failed' && !busy
}

/** The state after Firebase answered confirmPasswordReset. */
export function afterApply(view: Extract<ResetView, { kind: 'form' }>, out: ApplyOutcome): ResetView {
  if (out.ok) return { kind: 'securing', oobCode: view.oobCode, email: view.email, probe: false }
  switch (out.kind) {
    case 'network':          return { ...view, error: out.error, uncertain: true }
    case 'link':             return view.uncertain
      ? { kind: 'securing', oobCode: view.oobCode, email: view.email, probe: true }
      : { kind: 'invalid', error: RESET_FLOW_MESSAGES.linkInvalid }
    default:                 return { ...view, error: out.error }
  }
}

/** The state after the sign-in + revocation step answered. */
export function afterSecure(view: Extract<ResetView, { kind: 'securing' }>, out: SecureOutcome): ResetView {
  if (out.ok) return { kind: 'secured' }
  // A probe whose sign-in is refused proves the password was NOT changed: the link is simply spent.
  if (view.probe && out.wrongPassword) return { kind: 'invalid', error: RESET_FLOW_MESSAGES.linkInvalid }
  return { kind: 'secure_failed', oobCode: view.oobCode, email: view.email, error: `${RESET_FLOW_MESSAGES.secureFailed} (${out.error})` }
}
