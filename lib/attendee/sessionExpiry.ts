// M1-3 — what the attendee portal does when its session has expired. Browser-safe; every
// function takes its fetch / navigation / "still current?" dependencies as arguments, so the
// whole policy runs in the node test environment without a DOM.
//
// THE RULE
//   • Only an explicit "no session" answer is an expired session: HTTP 401 from a portal API,
//     or `{ authenticated: false }` from /api/attendee/me. A network failure, a 5xx, a 400
//     (e.g. invalid_cursor) is an ordinary error — shown as before, never a redirect.
//   • An expired session goes to /attendee/login?next=<this page>, built ONLY by the M1-1
//     helper attendeeLoginHref (which re-validates the path — never an external destination).
//     router.replace, so Back does not return to the dead page.
//   • ONE redirect per expiry: the shell, every list and the dashboard can see 401s at the same
//     moment; the first wins and the rest are no-ops. The latch is released when the shell next
//     confirms a valid session (after the attendee signs in again).
//   • A result that arrives after its component unmounted, or after a newer request replaced
//     it (`isCurrent() === false`), triggers nothing.

import { attendeeLoginHref } from '@/lib/attendee/nextPath'

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type AttendeeFetchResult<T> =
  | { kind: 'ok';      data: T }
  | { kind: 'expired' }
  | { kind: 'error';   status: number | null }   // null = network failure / unreadable body

/** GET a portal API. 401 ⇒ 'expired'; any other failure ⇒ 'error'. Never throws. */
export async function attendeeFetchJson<T>(url: string, fetchImpl: FetchLike = fetch): Promise<AttendeeFetchResult<T>> {
  let res: Response
  try { res = await fetchImpl(url, { cache: 'no-store' }) } catch { return { kind: 'error', status: null } }
  if (res.status === 401) return { kind: 'expired' }
  if (!res.ok) return { kind: 'error', status: res.status }
  try { return { kind: 'ok', data: await res.json() as T } } catch { return { kind: 'error', status: null } }
}

// ─── One redirect per expiry ─────────────────────────────────────────────────

let redirecting = false

/**
 * Sends the attendee to the login page (returning to `currentPath` afterwards) — once.
 * Returns true only for the call that actually navigated. `isCurrent` lets a caller whose
 * component has unmounted, or whose request is stale, decline without navigating.
 */
export function redirectToAttendeeLogin(
  replace: (href: string) => void,
  currentPath: string | null | undefined,
  isCurrent: () => boolean = () => true,
): boolean {
  if (!isCurrent() || redirecting) return false
  redirecting = true
  markExpiryRedirect()
  replace(attendeeLoginHref(currentPath))
  return true
}

// ─── Loop breaker ────────────────────────────────────────────────────────────
//
// Found in browser QA: if a portal API answers 401 while /api/attendee/me still reports a
// valid session (two checks that disagree — e.g. a session being revoked between them), the
// login page's "already signed in → go to next" forward and this redirect bounce the attendee
// back and forth on their own. The login page therefore SKIPS that automatic forward once when
// it was reached by an expiry redirect moments ago, and shows the form instead: leaving it
// then needs the attendee's action, so the cycle cannot run by itself. A genuine expiry is
// unaffected (/me then reports no session anyway).

export const EXPIRY_REDIRECT_KEY = 'rd:attendee:expiryRedirectAt'
export const EXPIRY_REDIRECT_WINDOW_MS = 60_000
let lastExpiryRedirectAt: number | null = null   // in-memory fallback when sessionStorage is unavailable

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const sessionStore = (): StorageLike | null => {
  try { return typeof window === 'undefined' ? null : window.sessionStorage } catch { return null }
}

/** Records that an expiry redirect just happened (both in memory and, when possible, sessionStorage). */
export function markExpiryRedirect(now: number = Date.now(), store: StorageLike | null = sessionStore()): void {
  lastExpiryRedirectAt = now
  try { store?.setItem(EXPIRY_REDIRECT_KEY, String(now)) } catch { /* private mode etc.: memory still has it */ }
}

/**
 * True when an expiry redirect happened within the window — and clears the record, so it
 * suppresses ONE automatic forward only. Used by the login page.
 */
export function consumeRecentExpiryRedirect(now: number = Date.now(), store: StorageLike | null = sessionStore()): boolean {
  let at = lastExpiryRedirectAt
  try {
    const stored = Number(store?.getItem(EXPIRY_REDIRECT_KEY))
    if (Number.isFinite(stored) && stored > 0) at = Math.max(at ?? 0, stored)
    store?.removeItem(EXPIRY_REDIRECT_KEY)
  } catch { /* ignore */ }
  lastExpiryRedirectAt = null
  return at !== null && now - at >= 0 && now - at < EXPIRY_REDIRECT_WINDOW_MS
}

/** The shell confirmed a valid session: a later expiry may redirect again. */
export function resetAttendeeLoginRedirect(): void { redirecting = false }

/** True while a redirect has been issued and no valid session has been confirmed since. */
export function isAttendeeLoginRedirectPending(): boolean { return redirecting }

/** The page to return to: path + query of the current location ('' outside a browser). */
export function currentAttendeeLocation(loc: { pathname: string; search: string } | null | undefined =
  typeof window === 'undefined' ? null : window.location): string {
  return loc ? `${loc.pathname}${loc.search}` : ''
}

// ─── The shell's initial check ───────────────────────────────────────────────

export type SessionCheck =
  | { result: 'authenticated'; email: string }
  | { result: 'unauthenticated' }
  | { result: 'error' }

/**
 * GET /api/attendee/me. It answers 200 { authenticated: false } for no / expired session (and a
 * 401 is treated the same); 200 { authenticated: true } is the only success. Anything else —
 * network failure, 5xx — is 'error': the shell offers Retry instead of bouncing to login.
 */
export async function checkAttendeeSession(fetchImpl: FetchLike = fetch): Promise<SessionCheck> {
  const r = await attendeeFetchJson<{ authenticated?: unknown; email?: unknown }>('/api/attendee/me', fetchImpl)
  if (r.kind === 'expired') return { result: 'unauthenticated' }
  if (r.kind === 'error')   return { result: 'error' }
  if (r.data?.authenticated !== true) return { result: 'unauthenticated' }
  return { result: 'authenticated', email: typeof r.data.email === 'string' ? r.data.email : '' }
}

// ─── A list page request (useAttendeeList) ───────────────────────────────────

export type ListRequestOutcome<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'redirected' }      // 401 — this call navigated to login
  | { kind: 'suppressed' }      // 401 — another caller already redirected, or this one is stale
  | { kind: 'stale' }           // succeeded/failed, but no longer current — ignore it
  | { kind: 'error'; message: string }

/**
 * One list request with the expiry rule applied. The hook applies the outcome to its state:
 * 'ok' → data, 'error' → its existing message, everything else → no state change.
 */
export async function runAttendeeListRequest<T>(
  url: string,
  deps: { fetchImpl?: FetchLike; replace: (href: string) => void; currentPath: () => string; isCurrent: () => boolean; errorMessage: string },
): Promise<ListRequestOutcome<T>> {
  const r = await attendeeFetchJson<T>(url, deps.fetchImpl)
  if (r.kind === 'expired') {
    return redirectToAttendeeLogin(deps.replace, deps.currentPath(), deps.isCurrent) ? { kind: 'redirected' } : { kind: 'suppressed' }
  }
  if (!deps.isCurrent()) return { kind: 'stale' }
  if (r.kind === 'error') return { kind: 'error', message: deps.errorMessage }
  return { kind: 'ok', data: r.data }
}
