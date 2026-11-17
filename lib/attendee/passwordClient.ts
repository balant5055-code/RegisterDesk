// Attendee Auth · Batch C — browser helpers for attendee EMAIL + PASSWORD sign-in and password reset.
//
// Every Firebase call runs on the separate, in-memory 'rd-attendee' app (lib/firebase/attendeeApp) — never the
// default (organizer) app. A password sign-in is exchanged at once for the attendee cookie session and that Firebase
// app is signed out again (finally), whatever happened. Messages never reveal whether an email has an account.

import {
  signInWithEmailAndPassword, signOut, verifyPasswordResetCode, confirmPasswordReset,
} from 'firebase/auth'
import { attendeeAuth } from '@/lib/firebase/attendeeApp'
import { attendeePasswordProblem } from '@/lib/attendee/passwordPolicy'

export const PASSWORD_MESSAGES = {
  wrong:       'Incorrect email or password.',
  disabled:    'This attendee account has been disabled and can’t sign in. Please contact support.',
  tooMany:     'Too many attempts. Please wait a few minutes, or sign in with an email code.',
  network:     'Network error. Check your connection and try again.',
  unavailable: 'Sign-in is temporarily unavailable. Please try again later.',
  resetLink:   'This reset link is invalid, already used or expired. Request a new one.',
  weak:        'Choose a stronger password.',
} as const

/** PURE — the message for a Firebase Auth error code (password sign-in). Unknown codes never echo internals. */
export function passwordSignInError(code: string | undefined): string {
  switch (code) {
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-credential':
    case 'auth/invalid-login-credentials':
    case 'auth/invalid-email':
    case 'auth/missing-password':
      return PASSWORD_MESSAGES.wrong
    case 'auth/user-disabled':        return PASSWORD_MESSAGES.disabled
    case 'auth/too-many-requests':    return PASSWORD_MESSAGES.tooMany
    case 'auth/network-request-failed': return PASSWORD_MESSAGES.network
    default:                          return PASSWORD_MESSAGES.wrong
  }
}

/** PURE — the message for a password-session exchange answer (status + body). */
export function passwordSessionError(status: number, body: unknown): string {
  const b = (body ?? {}) as { error?: unknown; reason?: unknown }
  if (status === 403 && b.reason === 'ACCOUNT_DISABLED') return PASSWORD_MESSAGES.disabled
  if (status === 429) return PASSWORD_MESSAGES.tooMany
  if (status >= 500)  return PASSWORD_MESSAGES.unavailable
  return PASSWORD_MESSAGES.wrong
}

export type PasswordResult = { ok: true; email?: string } | { ok: false; error: string }

/**
 * Signs in on 'rd-attendee', exchanges the fresh token for the attendee session, then signs that app out.
 * `signOutOtherSessions` (password-reset page only): the server ends every earlier session of the account first.
 */
export async function signInAttendeeWithPassword(
  email: string, password: string, opts: { signOutOtherSessions?: boolean } = {},
): Promise<PasswordResult> {
  const auth = attendeeAuth()
  try {
    let idToken: string
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim(), password)
      idToken = await cred.user.getIdToken()
    } catch (err) {
      return { ok: false, error: passwordSignInError((err as { code?: string })?.code) }
    }
    let res: Response
    try {
      res = await fetch('/api/attendee/auth/password-session', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(opts.signOutOtherSessions ? { idToken, signOutOtherSessions: true } : { idToken }),
      })
    } catch { return { ok: false, error: PASSWORD_MESSAGES.network } }
    const body = await res.json().catch(() => null)
    return res.ok ? { ok: true } : { ok: false, error: passwordSessionError(res.status, body) }
  } finally {
    await signOut(auth).catch(() => undefined)
  }
}

/** Firebase checks the reset code (not consumed). Returns the account email on success. */
export async function checkAttendeeResetCode(oobCode: string): Promise<PasswordResult> {
  try {
    return { ok: true, email: await verifyPasswordResetCode(attendeeAuth(), oobCode) }
  } catch (err) {
    const code = (err as { code?: string })?.code
    return { ok: false, error: code === 'auth/network-request-failed' ? PASSWORD_MESSAGES.network : PASSWORD_MESSAGES.resetLink }
  }
}

// ─── Password reset: two steps, so a failed revocation is retried WITHOUT re-using Firebase's one-time code ─────

export type ResetApplyResult =
  | { ok: true }
  | { ok: false; kind: 'invalid_password' | 'weak' | 'link' | 'network'; error: string }

/** PURE — how a Firebase confirmPasswordReset error is handled. 'network' is the only retryable one. */
export function classifyResetApplyError(code: string | undefined): Exclude<ResetApplyResult, { ok: true }> {
  if (code === 'auth/weak-password' || code === 'auth/password-does-not-meet-requirements') return { ok: false, kind: 'weak', error: PASSWORD_MESSAGES.weak }
  if (code === 'auth/network-request-failed') return { ok: false, kind: 'network', error: PASSWORD_MESSAGES.network }
  return { ok: false, kind: 'link', error: PASSWORD_MESSAGES.resetLink }   // expired / used / invalid / anything else
}

/** Step 1 — Firebase applies the new password (its reset code is single-use and expiring). */
export async function applyAttendeePasswordReset(oobCode: string, newPassword: string): Promise<ResetApplyResult> {
  const problem = attendeePasswordProblem(newPassword)
  if (problem) return { ok: false, kind: 'invalid_password', error: problem }
  try {
    await confirmPasswordReset(attendeeAuth(), oobCode, newPassword)
    return { ok: true }
  } catch (err) {
    return classifyResetApplyError((err as { code?: string })?.code)
  }
}

/**
 * Step 2 — sign this device in with the NEW password and have the server end every OTHER attendee session of the
 * account (Batch F epoch) before this device's session is issued. Safe to retry: it never touches the reset code, and
 * a repeat only ends sessions of the same account again. The reset is reported complete ONLY when this succeeds.
 */
export async function secureAttendeeAfterReset(email: string, newPassword: string): Promise<{ ok: true } | { ok: false; error: string; wrongPassword: boolean }> {
  const out = await signInAttendeeWithPassword(email, newPassword, { signOutOtherSessions: true })
  return out.ok ? { ok: true } : { ok: false, error: out.error, wrongPassword: out.error === PASSWORD_MESSAGES.wrong }
}
