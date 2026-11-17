// Shared (cross-instance) fixed-window rate limiter — Firestore-backed, server-only.
//
// lib/rateLimit.ts counts per serverless instance, so N instances allow N× the limit. This
// limiter keeps ONE counter per key in Firestore and updates it inside a transaction, so
// every instance sees the same count and concurrent requests serialize on it.
//
// Used by the attendee OTP routes (Phase 1A). It is deliberately a separate module: the
// in-process limiter and its ~75 call sites are unchanged.
//
// ─── Document ────────────────────────────────────────────────────────────────
//   rateLimits/{HMAC-SHA256(scope + NUL + key)}  { scope, count, windowStart, expiresAt }
// The id is keyed (lib/security/serverKeys), so it cannot be reversed by hashing candidate
// IPs or emails, and the raw key is never stored. `scope` is a fixed code-side label.
// `expiresAt` (window end + grace) is the field for a Firestore TTL policy.
//
// ─── Semantics ───────────────────────────────────────────────────────────────
//   • A request is ALLOWED while count < limit; the allowed request increments.
//   • A DENIED request writes nothing (a flood cannot amplify into writes).
//   • Only a window that has ended (now - windowStart >= window) restarts at 1. A future
//     windowStart (clock skew between instances) is treated as the CURRENT window.
//   • ANY failure — weak secret, Firestore error, exhausted transaction retries — DENIES.
//     The callers are authentication endpoints, which must not run unthrottled.

import { adminDb } from '@/lib/firebase/admin'
import { keyedId } from '@/lib/security/serverKeys'

export const SHARED_RATE_LIMIT_COLLECTION = 'rateLimits'

/** Kept after the window ends so a TTL sweep never races a live window. */
const EXPIRY_GRACE_MS = 60 * 60 * 1_000

export interface SharedLimitOptions {
  /** Fixed, code-side label, e.g. 'attendee-otp-request-ip-hour'. Stored in clear. */
  scope:         string
  /** The identity being limited (an IP, an email). NEVER stored — only its keyed hash. */
  key:           string
  limit:         number
  windowSeconds: number
}

export interface SharedLimitResult {
  allowed:   boolean
  remaining: number
  resetAt:   number            // epoch ms
  /** True when the decision is a fail-closed denial rather than a counted one. */
  failedClosed?: true
}

/** The document id for a scope/key pair. Exported for tests and cleanup only. */
export function sharedLimitDocId(scope: string, key: string): string {
  return keyedId('rate-limit-id', `${scope}\u0000${key}`)
}

function millis(v: unknown): number | null {
  const t = (v as { toMillis?: () => number } | null)?.toMillis?.()
  return typeof t === 'number' && Number.isFinite(t) ? t : null
}

export async function consumeSharedLimit(opts: SharedLimitOptions): Promise<SharedLimitResult> {
  const windowMs = opts.windowSeconds * 1_000
  try {
    const ref = adminDb.collection(SHARED_RATE_LIMIT_COLLECTION).doc(sharedLimitDocId(opts.scope, opts.key))

    return await adminDb.runTransaction<SharedLimitResult>(async tx => {
      const snap  = await tx.get(ref)
      const now   = Date.now()
      const data  = snap.exists ? snap.data() as { count?: unknown; windowStart?: unknown } : null
      const start = data ? millis(data.windowStart) : null
      const count = data && typeof data.count === 'number' ? data.count : 0

      // Reset ONLY when the window has genuinely elapsed. A windowStart in the future (this
      // instance's clock is behind the one that opened the window) is still the current
      // window — treating it as closed would let a lagging instance reset the counter.
      const windowOpen = start !== null && now - start < windowMs
      if (!windowOpen) {
        tx.set(ref, {
          scope:       opts.scope,
          count:       1,
          windowStart: new Date(now),
          expiresAt:   new Date(now + windowMs + EXPIRY_GRACE_MS),
        })
        return { allowed: opts.limit >= 1, remaining: Math.max(0, opts.limit - 1), resetAt: now + windowMs }
      }

      const resetAt = start + windowMs
      if (count >= opts.limit) {
        return { allowed: false, remaining: 0, resetAt }   // denied: no write
      }
      tx.update(ref, { count: count + 1 })
      return { allowed: true, remaining: opts.limit - (count + 1), resetAt }
    })
  } catch (err) {
    console.error('[rateLimit/shared] check failed — denying (fail closed)', {
      scope: opts.scope,
      error: err instanceof Error ? err.name : 'unknown',
    })
    return { allowed: false, remaining: 0, resetAt: Date.now() + windowMs, failedClosed: true }
  }
}
