// M1-2 — the attendee login's client-side rules. PURE and browser-safe (no server imports).
//
// The server stays authoritative for everything that matters: code length (verify-otp checks
// `security.otpDigits`), the per-email resend cooldown and hourly cap, and the per-IP limits.
// This module only keeps the login form consistent with that policy and decides what the form
// SAYS — and it never says anything that depends on whether an email has an account.

/** The public login policy served by GET /api/attendee/auth/policy. */
export interface AttendeeLoginPolicy {
  codeLength:         number
  resendAfterSeconds: number
  codeTtlSeconds:     number
}

/** Mirrors the code defaults of security config (lib/config/businessConfig). */
export const DEFAULT_LOGIN_POLICY: AttendeeLoginPolicy = { codeLength: 6, resendAfterSeconds: 60, codeTtlSeconds: 600 }

// The configuration engine's own validation: otpDigits 4..10, otpTtlSeconds > 0,
// otpResendWaitSeconds >= 0 (lib/config/businessConfig validateSecurity).
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v)
export const validCodeLength   = (v: unknown): v is number => isInt(v) && v >= 4 && v <= 10
export const validResendAfter  = (v: unknown): v is number => isInt(v) && v >= 0
export const validCodeTtl      = (v: unknown): v is number => isInt(v) && v > 0

/** A policy from any JSON body: each field kept only when it satisfies the config guarantees. */
export function parseLoginPolicy(body: unknown): AttendeeLoginPolicy {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  return {
    codeLength:         validCodeLength(b.codeLength)          ? b.codeLength         : DEFAULT_LOGIN_POLICY.codeLength,
    resendAfterSeconds: validResendAfter(b.resendAfterSeconds) ? b.resendAfterSeconds : DEFAULT_LOGIN_POLICY.resendAfterSeconds,
    codeTtlSeconds:     validCodeTtl(b.codeTtlSeconds)         ? b.codeTtlSeconds     : DEFAULT_LOGIN_POLICY.codeTtlSeconds,
  }
}

// ─── The code input ──────────────────────────────────────────────────────────

/** Digits only, never longer than the configured length (pasted text with spaces still works). */
export function sanitizeCodeInput(value: string, codeLength: number): string {
  return value.replace(/\D/g, '').slice(0, codeLength)
}

/** The HTML `pattern` for the input — the same length the validation and the server use. */
export const codePatternAttr = (codeLength: number): string => `\\d{${codeLength}}`

/** True only for exactly `codeLength` digits. */
export function isCompleteCode(code: string, codeLength: number): boolean {
  return new RegExp(`^\\d{${codeLength}}$`).test(code)
}

// ─── Resend countdown ────────────────────────────────────────────────────────

/** Whole seconds until the form offers "Resend code" again; 0 when it may. Never negative. */
export function resendSecondsLeft(acceptedAtMs: number | null, nowMs: number, resendAfterSeconds: number): number {
  if (acceptedAtMs === null) return 0
  const left = Math.ceil((acceptedAtMs + resendAfterSeconds * 1000 - nowMs) / 1000)
  return left > 0 ? left : 0
}

// ─── What the form says ──────────────────────────────────────────────────────

export const MESSAGES = {
  // The request endpoint answers { success: true } for EVERY well-formed email, whether or not
  // it can sign in and whether or not a code was actually sent (cooldown / hourly cap). So the
  // form never claims a code was sent or resent — only that the request was received.
  requested:   'If this email can sign in, a code is on its way. It can take a minute to arrive.',
  reRequested: 'Request received. If this email can sign in, a new code will arrive shortly. Use the most recent code.',
  rateLimited: 'Too many attempts from this network. Please wait a few minutes and try again.',
  invalidEmail: 'Enter a valid email address.',
  requestFailed: 'Could not send the request. Please try again.',
  verifyFailed:  'Invalid or expired code.',
  network:       'Something went wrong. Please check your connection and try again.',
  // Attendee Auth Batch C — only ever shown AFTER the code was verified (the requester owns the inbox).
  accountDisabled: 'This attendee account has been disabled and can’t sign in. Please contact support.',
} as const

export type RequestOutcome =
  | { ok: true;  notice: string }
  | { ok: false; error: string }

/**
 * Maps the request-otp response to what the form shows. Account existence never changes the
 * outcome: 2xx is always the same generic notice, 429 is a NETWORK-level limit (per IP), and
 * any server text other than the email-format message is replaced by a generic one.
 */
export function requestOtpOutcome(status: number, body: unknown, isResend: boolean): RequestOutcome {
  if (status >= 200 && status < 300) return { ok: true, notice: isResend ? MESSAGES.reRequested : MESSAGES.requested }
  if (status === 429) return { ok: false, error: MESSAGES.rateLimited }
  const err = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
  if (status === 400 && err === MESSAGES.invalidEmail) return { ok: false, error: MESSAGES.invalidEmail }
  return { ok: false, error: MESSAGES.requestFailed }
}

export type VerifyOutcome = { ok: true } | { ok: false; error: string }

/** Maps the verify-otp response: success needs `authenticated: true`; failures stay uniform. */
export function verifyOtpOutcome(status: number, body: unknown): VerifyOutcome {
  const b = body && typeof body === 'object' ? body as { authenticated?: unknown; error?: unknown; reason?: unknown } : {}
  if (status >= 200 && status < 300 && b.authenticated === true) return { ok: true }
  if (status === 429) return { ok: false, error: MESSAGES.rateLimited }
  if (status === 403 && b.reason === 'ACCOUNT_DISABLED') return { ok: false, error: MESSAGES.accountDisabled }
  return { ok: false, error: MESSAGES.verifyFailed }
}

/** An already-valid session (GET /api/attendee/me) → true. Anything else → false. */
export function isAuthenticatedSession(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as { authenticated?: unknown }).authenticated === true
}
