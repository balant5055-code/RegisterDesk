// M1-3 — attendee session expiry: 401 → /attendee/login?next=<this page>, once.
//
// The policy lives in lib/attendee/sessionExpiry + lib/attendee/dashboardLoad and is exercised
// here for real, with injected fetch / navigation / "still current?" (no DOM library). The
// shell, the list hook and the dashboard are thin wrappers; their wiring is pinned by source.

import { describe, it, expect, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  attendeeFetchJson, redirectToAttendeeLogin, resetAttendeeLoginRedirect, isAttendeeLoginRedirectPending,
  currentAttendeeLocation, checkAttendeeSession, runAttendeeListRequest, type FetchLike,
  markExpiryRedirect, consumeRecentExpiryRedirect, EXPIRY_REDIRECT_KEY, EXPIRY_REDIRECT_WINDOW_MS,
} from '@/lib/attendee/sessionExpiry'
import { loadAttendeeDashboard, SUMMARY_UNAVAILABLE, LISTS_FAILED } from '@/lib/attendee/dashboardLoad'

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const page = (items: unknown[] = [], nextCursor: string | null = null) => json(200, { items, nextCursor })

/** A fetch double answering by URL prefix; records every URL. */
function fakeFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = []
  const impl: FetchLike = async url => {
    calls.push(url)
    const key = Object.keys(routes).find(k => url.startsWith(k))
    if (!key) throw new Error(`unexpected ${url}`)
    return routes[key]()
  }
  return { impl, calls }
}
const netFail: FetchLike = async () => { throw new TypeError('Failed to fetch') }

/** Navigation spy. */
function nav() {
  const hrefs: string[] = []
  return { replace: (h: string) => { hrefs.push(h) }, hrefs }
}

/** A promise you resolve later — to make requests genuinely concurrent. */
function deferred<T>() { let resolve!: (v: T) => void; const p = new Promise<T>(r => { resolve = r }); return { p, resolve } }

beforeEach(() => resetAttendeeLoginRedirect())

// ─── The fetch classifier ────────────────────────────────────────────────────

describe('attendeeFetchJson — only 401 is "expired"', () => {
  it('401 → expired', async () => {
    expect(await attendeeFetchJson('/api/x', async () => json(401, { error: 'Unauthorized' }))).toEqual({ kind: 'expired' })
  })
  it.each([400, 403, 404, 429, 500, 503])('%i → an ordinary error, never expired', async status => {
    expect(await attendeeFetchJson('/api/x', async () => json(status, {}))).toEqual({ kind: 'error', status })
  })
  it('network failure and unreadable body → error (status null), never expired', async () => {
    expect(await attendeeFetchJson('/api/x', netFail)).toEqual({ kind: 'error', status: null })
    expect(await attendeeFetchJson('/api/x', async () => new Response('not json', { status: 200 }))).toEqual({ kind: 'error', status: null })
  })
  it('2xx → ok with the body', async () => {
    expect(await attendeeFetchJson('/api/x', async () => json(200, { a: 1 }))).toEqual({ kind: 'ok', data: { a: 1 } })
  })
})

// ─── The redirect itself ─────────────────────────────────────────────────────

describe('redirectToAttendeeLogin — safe destination, once', () => {
  it('returns to the current page, query string preserved and encoded as ONE value', () => {
    const n = nav()
    expect(redirectToAttendeeLogin(n.replace, '/attendee/tickets?view=all&x=1')).toBe(true)
    expect(n.hrefs).toEqual(['/attendee/login?next=%2Fattendee%2Ftickets%3Fview%3Dall%26x%3D1'])
  })

  it.each([
    ['portal home',          '/attendee',                    '/attendee/login'],
    ['outside the portal',   '/dashboard',                   '/attendee/login'],
    ['protocol-relative',    '//evil.example/attendee',      '/attendee/login'],
    ['absolute URL',         'https://evil.example/x',       '/attendee/login'],
    ['the login page itself', '/attendee/login?next=/attendee/x', '/attendee/login'],
    ['dot-segment escape',   '/attendee/../admin',           '/attendee/login'],
    ['empty (no browser)',   '',                             '/attendee/login'],
  ])('%s → bare login (lands on /attendee afterwards), never external', (_l, current, expected) => {
    const n = nav()
    redirectToAttendeeLogin(n.replace, current)
    expect(n.hrefs).toEqual([expected])
    for (const h of n.hrefs) expect(new URL(h, 'https://app.test').origin).toBe('https://app.test')
  })

  it('a second call before a valid session is confirmed is a no-op', () => {
    const n = nav()
    expect(redirectToAttendeeLogin(n.replace, '/attendee/tickets')).toBe(true)
    expect(redirectToAttendeeLogin(n.replace, '/attendee/donations')).toBe(false)
    expect(n.hrefs).toHaveLength(1)
    expect(isAttendeeLoginRedirectPending()).toBe(true)
  })

  it('after the shell confirms a session, a later expiry redirects again', () => {
    const n = nav()
    redirectToAttendeeLogin(n.replace, '/attendee/tickets')
    resetAttendeeLoginRedirect()
    expect(redirectToAttendeeLogin(n.replace, '/attendee/donations')).toBe(true)
    expect(n.hrefs).toHaveLength(2)
  })

  it('a caller that is no longer current (unmounted / stale) never navigates — and does not take the latch', () => {
    const n = nav()
    expect(redirectToAttendeeLogin(n.replace, '/attendee/tickets', () => false)).toBe(false)
    expect(n.hrefs).toEqual([])
    expect(isAttendeeLoginRedirectPending()).toBe(false)
    expect(redirectToAttendeeLogin(n.replace, '/attendee/tickets')).toBe(true)   // a live caller still can
  })

  it('currentAttendeeLocation = path + query (hash dropped); empty outside a browser', () => {
    expect(currentAttendeeLocation({ pathname: '/attendee/certificates', search: '?x=1' })).toBe('/attendee/certificates?x=1')
    expect(currentAttendeeLocation({ pathname: '/attendee', search: '' })).toBe('/attendee')
    expect(currentAttendeeLocation(null)).toBe('')
  })
})

// ─── Loop breaker ────────────────────────────────────────────────────────────

describe('expiry-redirect marker — the login page skips ONE auto-forward right after an expiry redirect', () => {
  const memStore = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v) }, removeItem: (k: string) => { m.delete(k) }, m } }
  const T = 1_800_000_000_000

  it('a fresh marker is reported once, then cleared', () => {
    const s = memStore()
    markExpiryRedirect(T, s)
    expect(s.m.get(EXPIRY_REDIRECT_KEY)).toBe(String(T))
    expect(consumeRecentExpiryRedirect(T + 1_000, s)).toBe(true)
    expect(consumeRecentExpiryRedirect(T + 1_001, s)).toBe(false)     // one forward suppressed, not all
    expect(s.m.has(EXPIRY_REDIRECT_KEY)).toBe(false)
  })

  it('outside the window (or with no marker) it is not reported', () => {
    const s = memStore()
    expect(consumeRecentExpiryRedirect(T, s)).toBe(false)
    markExpiryRedirect(T, s)
    expect(consumeRecentExpiryRedirect(T + EXPIRY_REDIRECT_WINDOW_MS, s)).toBe(false)
  })

  it('works without sessionStorage (private mode): the in-memory record is used', () => {
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
    markExpiryRedirect(T, broken)
    expect(consumeRecentExpiryRedirect(T + 500, broken)).toBe(true)
    expect(consumeRecentExpiryRedirect(T + 600, broken)).toBe(false)
  })

  it('every real redirect sets the marker; a declined (stale) one does not', () => {
    consumeRecentExpiryRedirect()                       // clear any memory record
    redirectToAttendeeLogin(() => {}, '/attendee/x', () => false)
    expect(consumeRecentExpiryRedirect()).toBe(false)
    redirectToAttendeeLogin(() => {}, '/attendee/x')
    expect(consumeRecentExpiryRedirect()).toBe(true)
  })
})

// ─── M-1: expiry → login → Back must not leave the portal spinning ───────────

describe('M-1 · the login page releases the redirect latch once it has rendered', () => {
  const unauthenticated: FetchLike = async () => json(200, { authenticated: false })

  /** What AttendeeShell does on mount (components/attendee/AttendeeShell.tsx checkSession). */
  async function shellMount(n: ReturnType<typeof nav>, path: string) {
    const check = await checkAttendeeSession(unauthenticated)
    if (check.result !== 'unauthenticated') return 'authed'
    return redirectToAttendeeLogin(n.replace, path) ? 'redirected' : 'STUCK on the spinner'
  }

  it('the defect: without a release, Back into the portal finds the latch held and cannot redirect', async () => {
    const n = nav()
    expect(await shellMount(n, '/attendee/tickets')).toBe('redirected')     // expiry → login
    // (login renders, the attendee presses Back WITHOUT signing in — no reset happens)
    expect(await shellMount(n, '/attendee/tickets')).toBe('STUCK on the spinner')
  })

  it('with the login-page release: expiry → login → Back → the shell redirects to login again', async () => {
    const n = nav()
    expect(await shellMount(n, '/attendee/tickets')).toBe('redirected')
    resetAttendeeLoginRedirect()                                          // login page mounted (M-1)
    expect(await shellMount(n, '/attendee/tickets')).toBe('redirected')   // Back → not stuck
    expect(n.hrefs).toEqual(['/attendee/login?next=%2Fattendee%2Ftickets', '/attendee/login?next=%2Fattendee%2Ftickets'])
  })

  it('the one-time "don\'t auto-forward" skip survives the release (marker consumed first, latch reset second)', () => {
    consumeRecentExpiryRedirect()                                         // start clean
    redirectToAttendeeLogin(() => {}, '/attendee/tickets')                // sets latch + marker
    const cameFromExpiry = consumeRecentExpiryRedirect()                  // login: consume …
    resetAttendeeLoginRedirect()                                          // … then release
    expect(cameFromExpiry).toBe(true)
    expect(isAttendeeLoginRedirectPending()).toBe(false)
    expect(consumeRecentExpiryRedirect()).toBe(false)                     // still a ONE-time skip
  })

  it('the loop breaker still prevents an automatic loop: every cycle needs the attendee to act', () => {
    // APIs 401 while /me says "signed in": dashboard → login (marker) → login does NOT forward.
    const n = nav()
    expect(redirectToAttendeeLogin(n.replace, '/attendee')).toBe(true)
    const skipForward = consumeRecentExpiryRedirect(); resetAttendeeLoginRedirect()
    expect(skipForward).toBe(true)                                        // no auto-forward → no auto loop
    // Only if the attendee chooses to go back does the dashboard redirect again — once.
    expect(redirectToAttendeeLogin(n.replace, '/attendee')).toBe(true)
    expect(redirectToAttendeeLogin(n.replace, '/attendee')).toBe(false)   // concurrent 401s still collapse to one
    expect(n.hrefs).toHaveLength(2)
  })

  it('a network failure is still not an expired session (no redirect, latch untouched)', async () => {
    resetAttendeeLoginRedirect()
    expect(await checkAttendeeSession(netFail)).toEqual({ result: 'error' })
    expect(isAttendeeLoginRedirectPending()).toBe(false)
  })

  it('wiring: released inside the deferred mount work, after consuming the marker, before /me — never in cleanup', () => {
    const src = readFileSync(resolve(__dirname, '../../app/attendee/login/page.tsx'), 'utf8').replace(/\r\n/g, '\n')
    expect(src).toContain("import { consumeRecentExpiryRedirect, resetAttendeeLoginRedirect } from '@/lib/attendee/sessionExpiry'")
    const timeout = src.slice(src.indexOf('const t = setTimeout(() => {'), src.indexOf('return () => { cancelled = true; clearTimeout(t) }'))
    const consume = timeout.indexOf('const cameFromExpiry = consumeRecentExpiryRedirect()')
    const reset = timeout.indexOf('resetAttendeeLoginRedirect()')
    const me = timeout.indexOf("fetch('/api/attendee/me'")
    expect(consume).toBeGreaterThan(-1)
    expect(reset).toBeGreaterThan(consume)
    expect(me).toBeGreaterThan(reset)
    expect(src.match(/resetAttendeeLoginRedirect\(\)/g)).toHaveLength(1)                 // only there
    expect(src).toContain('return () => { cancelled = true; clearTimeout(t) }')           // cleanup unchanged
    expect(src).toContain('if (!cancelled && !cameFromExpiry && isAuthenticatedSession(body)) router.replace(destination)')
    expect(src).toContain('router.replace(next)')                                         // sign-in → intended destination
  })
})

// ─── The shell's initial check ───────────────────────────────────────────────

describe('checkAttendeeSession (AttendeeShell)', () => {
  it('authenticated → authenticated, with the email', async () => {
    expect(await checkAttendeeSession(async () => json(200, { authenticated: true, email: 'a@x.test' }))).toEqual({ result: 'authenticated', email: 'a@x.test' })
  })
  it('{ authenticated: false } (no / expired session) and 401 → unauthenticated', async () => {
    expect(await checkAttendeeSession(async () => json(200, { authenticated: false }))).toEqual({ result: 'unauthenticated' })
    expect(await checkAttendeeSession(async () => json(200, {}))).toEqual({ result: 'unauthenticated' })
    expect(await checkAttendeeSession(async () => json(401, {}))).toEqual({ result: 'unauthenticated' })
  })
  it('network failure or a server error → error (Retry), NOT a redirect to login', async () => {
    expect(await checkAttendeeSession(netFail)).toEqual({ result: 'error' })
    expect(await checkAttendeeSession(async () => json(500, {}))).toEqual({ result: 'error' })
  })
})

// ─── List requests (useAttendeeList) ─────────────────────────────────────────

const listDeps = (n: ReturnType<typeof nav>, fetchImpl: FetchLike, over: Partial<Parameters<typeof runAttendeeListRequest>[1]> = {}) => ({
  fetchImpl, replace: n.replace, currentPath: () => '/attendee/tickets?sort=new', isCurrent: () => true, errorMessage: 'Failed to load. Please try again.', ...over,
})

describe('runAttendeeListRequest — 401 redirects, everything else keeps its error', () => {
  it('401 → redirect to login with the current page as a safe next', async () => {
    const n = nav()
    expect(await runAttendeeListRequest('/api/attendee/tickets', listDeps(n, async () => json(401, {})))).toEqual({ kind: 'redirected' })
    expect(n.hrefs).toEqual(['/attendee/login?next=%2Fattendee%2Ftickets%3Fsort%3Dnew'])
  })

  it.each([
    ['500', async () => json(500, { error: 'Failed to load' })],
    ['400 invalid_cursor', async () => json(400, { error: 'invalid_cursor' })],
    ['403', async () => json(403, {})],
    ['network failure', netFail],
  ] as Array<[string, FetchLike]>)('%s → the existing error message, no redirect', async (_l, f) => {
    const n = nav()
    expect(await runAttendeeListRequest('/api/attendee/tickets', listDeps(n, f))).toEqual({ kind: 'error', message: 'Failed to load. Please try again.' })
    expect(n.hrefs).toEqual([])
    expect(isAttendeeLoginRedirectPending()).toBe(false)
  })

  it('success → data, no redirect', async () => {
    const n = nav()
    expect(await runAttendeeListRequest('/api/attendee/tickets', listDeps(n, async () => page([{ id: 1 }], 'c')))).toEqual({ kind: 'ok', data: { items: [{ id: 1 }], nextCursor: 'c' } })
    expect(n.hrefs).toEqual([])
  })

  it('CONCURRENT 401s (reload + load more + another list) → exactly one redirect', async () => {
    const n = nav()
    const gates = [deferred<Response>(), deferred<Response>(), deferred<Response>()]
    let i = 0
    const f: FetchLike = () => gates[i++].p
    const all = Promise.all([0, 1, 2].map(() => runAttendeeListRequest('/api/attendee/x', listDeps(n, f))))
    for (const g of gates) g.resolve(json(401, {}))
    const outs = await all
    expect(n.hrefs).toHaveLength(1)
    expect(outs.map(o => o.kind).sort()).toEqual(['redirected', 'suppressed', 'suppressed'])
  })

  it('a 401 that resolves AFTER unmount (isCurrent false) does not navigate', async () => {
    const n = nav()
    let mounted = true
    const gate = deferred<Response>()
    const pending = runAttendeeListRequest('/api/attendee/x', listDeps(n, () => gate.p, { isCurrent: () => mounted }))
    mounted = false                       // the component unmounts while the request is in flight
    gate.resolve(json(401, {}))
    expect(await pending).toEqual({ kind: 'suppressed' })
    expect(n.hrefs).toEqual([])
  })

  it('a success or error that resolves after unmount / supersession is "stale" — not applied', async () => {
    const n = nav()
    expect(await runAttendeeListRequest('/api/x', listDeps(n, async () => page(), { isCurrent: () => false }))).toEqual({ kind: 'stale' })
    expect(await runAttendeeListRequest('/api/x', listDeps(n, async () => json(500, {}), { isCurrent: () => false }))).toEqual({ kind: 'stale' })
    expect(n.hrefs).toEqual([])
  })
})

// ─── Dashboard ───────────────────────────────────────────────────────────────

const OK_ROUTES = {
  '/api/attendee/summary':       () => json(200, { registrations: 3, tickets: 2, donations: 1, certificates: 0 }),
  '/api/attendee/registrations': () => page([{ registrationId: 'r1' }]),
  '/api/attendee/donations':     () => page([]),
  '/api/attendee/certificates':  () => page([]),
}
const dashDeps = (n: ReturnType<typeof nav>, fetchImpl: FetchLike, isCurrent = () => true) => ({ fetchImpl, replace: n.replace, currentPath: () => '/attendee', isCurrent })

describe('loadAttendeeDashboard', () => {
  it('all four requests 401 together → ONE redirect, no error state', async () => {
    const n = nav()
    const f = fakeFetch(Object.fromEntries(Object.keys(OK_ROUTES).map(k => [k, () => json(401, {})])))
    expect(await loadAttendeeDashboard(dashDeps(n, f.impl))).toEqual({ kind: 'redirected' })
    expect(f.calls).toHaveLength(4)
    expect(n.hrefs).toEqual(['/attendee/login'])            // the dashboard is home: bare login
  })

  it('a single 401 among successes is still an expired session → redirect', async () => {
    const n = nav()
    const f = fakeFetch({ ...OK_ROUTES, '/api/attendee/donations': () => json(401, {}) })
    expect((await loadAttendeeDashboard(dashDeps(n, f.impl))).kind).toBe('redirected')
    expect(n.hrefs).toHaveLength(1)
  })

  it('dashboard + a list + the shell all hitting 401 at once → still ONE redirect', async () => {
    const n = nav()
    const f = fakeFetch(Object.fromEntries(Object.keys(OK_ROUTES).map(k => [k, () => json(401, {})])))
    await Promise.all([
      loadAttendeeDashboard(dashDeps(n, f.impl)),
      loadAttendeeDashboard(dashDeps(n, f.impl)),
      runAttendeeListRequest('/api/attendee/registrations', listDeps(n, f.impl)),
      checkAttendeeSession(async () => json(200, { authenticated: false })).then(c => c.result === 'unauthenticated' && redirectToAttendeeLogin(n.replace, '/attendee')),
    ])
    expect(n.hrefs).toHaveLength(1)
  })

  it('summary failure alone → totals unavailable (never 0), lists shown, no redirect', async () => {
    const n = nav()
    const out = await loadAttendeeDashboard(dashDeps(n, fakeFetch({ ...OK_ROUTES, '/api/attendee/summary': () => json(503, { error: 'summary_unavailable' }) }).impl))
    expect(out).toMatchObject({ kind: 'loaded', summary: null, summaryError: SUMMARY_UNAVAILABLE, listsError: null })
    expect(n.hrefs).toEqual([])
  })

  it('a list failure → the existing page error, totals still shown, no redirect', async () => {
    const n = nav()
    const out = await loadAttendeeDashboard(dashDeps(n, fakeFetch({ ...OK_ROUTES, '/api/attendee/certificates': () => json(500, {}) }).impl))
    expect(out).toMatchObject({ kind: 'loaded', lists: null, listsError: LISTS_FAILED, summaryError: null })
    expect(out.kind === 'loaded' && out.summary?.tickets).toBe(2)
    expect(n.hrefs).toEqual([])
  })

  it('network failure everywhere → errors, never a redirect', async () => {
    const n = nav()
    expect(await loadAttendeeDashboard(dashDeps(n, netFail))).toMatchObject({ kind: 'loaded', summaryError: SUMMARY_UNAVAILABLE, listsError: LISTS_FAILED })
    expect(n.hrefs).toEqual([])
  })

  it('all good → data loaded with the recent limit', async () => {
    const n = nav()
    const f = fakeFetch(OK_ROUTES)
    const out = await loadAttendeeDashboard(dashDeps(n, f.impl))
    expect(out).toMatchObject({ kind: 'loaded', summaryError: null, listsError: null, lists: { registrations: [{ registrationId: 'r1' }] } })
    expect(f.calls.filter(u => u.includes('?limit=6'))).toHaveLength(3)
  })

  it('results after unmount → stale (success) or no navigation (401)', async () => {
    const n = nav()
    expect((await loadAttendeeDashboard(dashDeps(n, fakeFetch(OK_ROUTES).impl, () => false))).kind).toBe('stale')
    const expired = fakeFetch(Object.fromEntries(Object.keys(OK_ROUTES).map(k => [k, () => json(401, {})])))
    expect((await loadAttendeeDashboard(dashDeps(n, expired.impl, () => false))).kind).toBe('suppressed')
    expect(n.hrefs).toEqual([])
  })
})

// ─── Wiring (source) ─────────────────────────────────────────────────────────

const src = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8').replace(/\r\n/g, '\n')

describe('the shell, list hook and dashboard use the shared rule', () => {
  it('useAttendeeList routes every request through runAttendeeListRequest with a mounted+generation guard', () => {
    const ui = src('components/attendee/ui.tsx')
    const hook = ui.slice(ui.indexOf('export function useAttendeeList'), ui.indexOf('// ─── Load more'))
    expect(hook.match(/runAttendeeListRequest</g)).toHaveLength(2)                     // reload + loadMore
    expect(hook.match(/isCurrent:\s+\(\) => mounted\.current && gen === generation\.current/g)).toHaveLength(2)
    expect(hook).not.toMatch(/\bfetch\(/)                                               // no unclassified fetch left
    expect(hook).toContain("errorMessage: 'Failed to load. Please try again.'")          // existing messages kept
    expect(hook).toContain("errorMessage: 'Could not load more. Please try again.'")
    expect(hook).toContain('mounted.current = false')
  })

  it('AttendeeShell: checkAttendeeSession → redirectToAttendeeLogin (with isCurrent), reset on success, Retry on error', () => {
    const shell = src('components/attendee/AttendeeShell.tsx')
    expect(shell).toContain('void checkAttendeeSession().then(check => {')
    expect(shell).toContain('redirectToAttendeeLogin(href => router.replace(href), currentAttendeeLocation(), isCurrent)')
    expect(shell).toContain('resetAttendeeLoginRedirect()')
    expect(shell).toContain("if (check.result === 'error') { setState('error'); return }")
    expect(shell).toMatch(/role="alert"[\s\S]*onClick=\{checkSession\}/)
    expect(shell).not.toContain("router.replace('/attendee/login')")                   // no unvalidated literal redirect
  })

  it('dashboard: loadAttendeeDashboard with a mounted+load-id guard', () => {
    const dash = src('app/attendee/page.tsx')
    expect(dash).toContain('void loadAttendeeDashboard({')
    expect(dash).toContain('isCurrent:   () => mounted.current && id === loadId.current')
    expect(dash).not.toMatch(/\bfetch\(/)
  })

  it('navigation is always router.replace — never push — in all three', () => {
    for (const f of ['components/attendee/ui.tsx', 'components/attendee/AttendeeShell.tsx', 'app/attendee/page.tsx']) {
      expect(src(f)).not.toMatch(/router\.push\(/)
    }
  })

  it('URL construction is attendeeLoginHref only — no second sanitizer or hand-built login URL', () => {
    const lib = src('lib/attendee/sessionExpiry.ts')
    expect(lib).toContain("import { attendeeLoginHref } from '@/lib/attendee/nextPath'")
    expect(lib).toContain('replace(attendeeLoginHref(currentPath))')
    for (const f of ['lib/attendee/sessionExpiry.ts', 'lib/attendee/dashboardLoad.ts', 'components/attendee/ui.tsx', 'components/attendee/AttendeeShell.tsx', 'app/attendee/page.tsx']) {
      expect(src(f)).not.toMatch(/['"`]\/attendee\/login\?next=/)
    }
  })
})
