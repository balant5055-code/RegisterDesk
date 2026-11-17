// M1-1 — the ONE attendee-portal return-destination rule. PURE (no DOM, no Firebase).
//
// The attendee login page will honour `?next=` so an attendee whose session expired, or who
// arrives from a public page, lands back where they were. That value is attacker-supplied —
// anyone can mail a crafted login link — and it drives a post-login navigation, the classic
// open-redirect / phishing primitive. So it is an ALLOW-list, never a sanitiser.
//
// Layered on the platform's existing guard rather than a second copy of it:
//   1. lib/auth/redirectTarget.safeInternalRedirect — single leading slash, no `//`, no `/\`,
//      no control characters (the organizer login's rule).
//   2. Parsed with the WHATWG URL parser against a fixed placeholder origin, so dot segments
//      (`..`, `%2e%2e`) are RESOLVED before the scope check — `/attendee/../admin` is judged as
//      `/admin`. The origin must survive parsing unchanged.
//   3. Scope: the resolved path must be `/attendee` or under `/attendee/` — never a lookalike
//      prefix (`/attendeeX`, `/attendee@host`, `/attendee%2F…`) and never the login page
//      itself (that would loop).
//   4. No backslash or encoded slash/backslash anywhere in the path, and a length cap.
// The RESOLVED path (+ query, + hash) is returned, never the raw input.

import { safeInternalRedirect } from '@/lib/auth/redirectTarget'

/** The query parameter the attendee login page reads. */
export const ATTENDEE_NEXT_PARAM = 'next'
/** Where an attendee goes when there is no (valid) destination. */
export const ATTENDEE_HOME = '/attendee'
export const ATTENDEE_LOGIN = '/attendee/login'
/** Attendee Auth Batch B — explicit, optional account creation (signed-out page, never a `next` destination). */
export const ATTENDEE_SIGNUP = '/attendee/signup'
/** Longer than any real portal URL; anything beyond is refused, not truncated. */
export const MAX_NEXT_LENGTH = 512

// A reserved, never-resolvable origin used ONLY as the parse base.
const BASE = 'https://attendee-portal.invalid'

// ─── Attendee Auth Batch E (G1) · the ONE destination outside the portal ────────
// A require-sign-in event sends the attendee to /attendee/login?next=<its registration page>, so that
// exact shape — and nothing else outside /attendee — is allowed back out:
//   /events/{slug}/register            or            /events/{slug}/register?passId={id}
// The slug and pass id are restricted to [A-Za-z0-9_-] (slugify / pass ids produce nothing else), no
// other query parameter and no fragment survive, and the value is REBUILT from the parsed parts —
// the raw input is never echoed. Dot segments were already resolved by the URL parser, so
// `/events/x/../../admin` is judged as `/admin` and refused.
const REGISTER_PATH_RE = /^\/events\/([A-Za-z0-9][A-Za-z0-9_-]{0,199})\/register$/
const PASS_ID_RE       = /^[A-Za-z0-9_-]{1,128}$/

function registerDestination(url: URL): string | null {
  const m = REGISTER_PATH_RE.exec(url.pathname)
  if (!m || url.hash) return null
  const keys = [...url.searchParams.keys()]
  if (keys.some(k => k !== 'passId') || keys.length > 1) return null
  const passId = url.searchParams.get('passId')
  if (passId !== null && !PASS_ID_RE.test(passId)) return null
  return passId ? `/events/${m[1]}/register?passId=${passId}` : `/events/${m[1]}/register`
}

/**
 * Batch E (G2) — the event slug of a registration destination accepted by safeAttendeePath, or null.
 * The attendee login page passes it to request-otp so an approved contact of THAT event can get a code.
 */
export function registerEventSlug(next: string | null | undefined): string | null {
  const safe = safeAttendeePath(next)
  if (!safe) return null
  const m = REGISTER_PATH_RE.exec(safe.split('?')[0])
  return m ? m[1] : null
}

/**
 * A same-origin attendee-portal destination — or (Batch E) an event registration page — or null.
 * Never throws.
 */
export function safeAttendeePath(raw: string | null | undefined): string | null {
  const value = safeInternalRedirect(raw)
  if (value === null || value.length > MAX_NEXT_LENGTH) return null
  if (value.includes('\\') || /%(2f|5c)/i.test(value)) return null

  let url: URL
  try { url = new URL(value, BASE) } catch { return null }
  if (url.origin !== BASE) return null
  if (url.username || url.password) return null

  // Batch E (G1) — the registration page of a require-sign-in event.
  if (url.pathname.startsWith('/events/')) return registerDestination(url)

  const path = url.pathname
  const inScope = path === ATTENDEE_HOME || path.startsWith(`${ATTENDEE_HOME}/`)
  if (!inScope) return null
  if (path === ATTENDEE_LOGIN || path.startsWith(`${ATTENDEE_LOGIN}/`)) return null
  // Attendee Auth Batch B — the signed-out account-creation page is never a post-sign-in destination either.
  if (path === ATTENDEE_SIGNUP || path.startsWith(`${ATTENDEE_SIGNUP}/`)) return null

  return `${path}${url.search}${url.hash}`
}

/** Like safeAttendeePath, but falls back to the portal home. */
export function safeAttendeeNext(raw: string | null | undefined): string {
  return safeAttendeePath(raw) ?? ATTENDEE_HOME
}

/** The destination carried by a query string (`window.location.search` or URLSearchParams). */
export function attendeeNextFromSearch(search: string | URLSearchParams): string {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search
  return safeAttendeeNext(params.get(ATTENDEE_NEXT_PARAM))
}

/**
 * The login URL that returns to `current` afterwards. A destination that fails the rule, or
 * the portal home itself, is dropped — the attendee simply lands on the home page.
 */
export function attendeeLoginHref(current: string | null | undefined): string {
  const safe = safeAttendeePath(current)
  if (!safe || safe === ATTENDEE_HOME) return ATTENDEE_LOGIN
  return `${ATTENDEE_LOGIN}?${ATTENDEE_NEXT_PARAM}=${encodeURIComponent(safe)}`
}
