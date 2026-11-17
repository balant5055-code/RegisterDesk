// Domain-separated server keys for keyed identifiers — server-only.
//
// Rate-limit document ids and attendee email-log tags are derived from values an attacker
// can predict (an IP address, an email). A plain SHA-256 of those would be reversible by
// simply hashing candidates, so every identifier is an HMAC under a server-only key instead.
//
// ─── Where the key comes from ────────────────────────────────────────────────
// The base secret is ATTENDEE_SESSION_SECRET (lib/env) — the attendee's OWN secret. Since
// Attendee Auth Batch F (F2) there is NO fallback to TICKET_SECRET or any other application
// secret, and no placeholder or default: when it is unset (or weak) this module throws at USE
// time, so every attendee consumer fails closed instead of signing with someone else's key.
//
// Each purpose gets its own subkey, HMAC(base, "registerdesk:<purpose>:v1"), so a rate-limit
// id can never be compared with, or substituted for, a log tag or a session signature that
// happens to share the same base secret.
//
// ─── Fails closed ─────────────────────────────────────────────────────────────
// A missing or short base secret THROWS. Callers treat that as a refusal (a rate limit
// denies, an issuance does not happen) — never as "skip the check".

import { createHmac } from 'crypto'
import { ATTENDEE_SESSION_SECRET } from '@/lib/env'

/** A 32-random-byte hex secret is 64 characters; anything under 32 is not strong enough. */
export const MIN_SERVER_SECRET_LENGTH = 32

export type ServerKeyPurpose = 'rate-limit-id' | 'attendee-auth-email-log' | 'attendee-list-cursor' | 'principal-log'

export class WeakServerSecretError extends Error {
  constructor() {
    super('[security] server key secret is missing or shorter than the minimum length')
    this.name = 'WeakServerSecretError'
  }
}

const derived = new Map<string, Buffer>()

/** True when `secret` is long enough and not a trivially repetitive value. */
export function isStrongServerSecret(secret: unknown): secret is string {
  return typeof secret === 'string'
    && secret.length >= MIN_SERVER_SECRET_LENGTH
    && new Set(secret).size >= 8
}

/**
 * Attendee Auth Batch F (F2) — the attendee secret itself, for the two HMAC signatures that use it
 * directly (the attendee_session cookie, lib/attendee/auth; the certificate-photo grant,
 * lib/certificates/photoGrant). Throws WeakServerSecretError when ATTENDEE_SESSION_SECRET is missing
 * or weak — there is no fallback, so callers fail closed (no cookie / grant is signed or accepted).
 */
export function attendeeSessionSecret(): string {
  if (!isStrongServerSecret(ATTENDEE_SESSION_SECRET)) throw new WeakServerSecretError()
  return ATTENDEE_SESSION_SECRET
}

function subkey(purpose: ServerKeyPurpose, base: string): Buffer {
  if (!isStrongServerSecret(base)) throw new WeakServerSecretError()
  const cacheKey = `${purpose}\u0000${base}`
  const hit = derived.get(cacheKey)
  if (hit) return hit
  const key = createHmac('sha256', base).update(`registerdesk:${purpose}:v1`).digest()
  derived.set(cacheKey, key)
  return key
}

/**
 * Hex HMAC-SHA256 of `value` under the subkey for `purpose`. Deterministic for a given
 * secret, unforgeable and irreversible without it. Throws WeakServerSecretError.
 */
export function keyedId(purpose: ServerKeyPurpose, value: string, base: string = ATTENDEE_SESSION_SECRET): string {
  return createHmac('sha256', subkey(purpose, base)).update(value).digest('hex')
}
