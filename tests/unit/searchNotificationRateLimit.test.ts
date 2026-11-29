// RD-SRCH-NTF WP1 — search, notification-feed and mark-read throttles.
//
// Every route below is exercised through its REAL handler. Authorization is replaced by a stub that
// reads the identity from the bearer token (so each test uses fresh, unique identities — the
// in-process limiter is module-level), and Firestore by a proxy whose every await rejects with
// DB_REACHED. A request that passed the limiter therefore ends in 'DB' (or the route's own 500);
// a throttled one ends in 429 before touching any data.
//
//   • each policy throttles at exactly its approved limit, with Retry-After and { error, code }
//   • an UNAUTHENTICATED request never spends anyone's budget (the check runs after auth)
//   • list routes are throttled only when a search term is present
//   • the admin search routes share ONE bucket; the feed and mark-read have their own
//   • organizer budgets are per member (`${workspaceUid}:${callerUid}`), not per workspace

import { describe, it, expect, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'

// ─── Firestore: any awaited operation means "the limiter let it through" ──────────────────────────
vi.mock('@/lib/firebase/admin', () => {
  const reached = () => Promise.reject(new Error('DB_REACHED'))
  const p: unknown = new Proxy(function () {}, {
    // A real rejected promise's `then`, so both `await x` and `x.then(fn)` / `x.then(fn, onErr)` behave.
    get: (_t, k) => (k === 'then'
      ? (res?: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.reject(new Error('DB_REACHED')).then(res, rej)
      : p),
    apply: () => p,
  })
  return { adminDb: p, adminAuth: p, adminStorage: p, adminApp: p, getAdminApp: () => p, reached }
})

// ─── Authorization stubs: `Bearer <id>` (admin) / `Bearer <workspace>:<caller>` (organizer) ─────
const bearer = (req: Request) => { const h = req.headers.get('authorization') ?? ''; return h.startsWith('Bearer ') ? h.slice(7) : null }
vi.mock('@/lib/admin/auth', async orig => ({
  ...(await orig<typeof import('@/lib/admin/auth')>()),
  resolveAdminUid: async (h: string | null) => (h && h.startsWith('Bearer ') ? h.slice(7) : null),
}))
vi.mock('@/lib/admin/financialGuard', async orig => ({
  ...(await orig<typeof import('@/lib/admin/financialGuard')>()),
  requireSuperAdmin: async (req: Request) => {
    const id = bearer(req)
    return id ? { uid: id } : { response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  },
}))
const orgAuthz = (req: Request) => {
  const id = bearer(req)
  if (!id) return { ok: false, status: 401, error: 'Unauthorized', workspaceUid: '', callerUid: '' }
  const [workspaceUid, callerUid] = id.split(':')
  return {
    ok: true, status: 200, error: '', workspaceUid, callerUid, role: 'owner', isOwner: true,
    permissions: ['events', 'registrations', 'checkin', 'walkin', 'participants', 'transactions'], eventIds: [], isStaffCredential: false,
  }
}
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeAnyWorkspace: async (req: Request) => orgAuthz(req),
  authorizeWorkspace:    async (req: Request) => orgAuthz(req),
  authorizeEvent:        async (req: Request) => orgAuthz(req),
}))
vi.mock('@/lib/crm/access', () => ({
  authorizeCrm: async (req: Request) => {
    const a = orgAuthz(req)
    return { ...a, role: a.ok ? 'owner' : '', scope: 'full', canWrite: a.ok }
  },
}))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({ getFeatureFlags: async () => ({ crm: true }) }))
// Imported (transitively) by the registrations route; never called here. No real key is involved.
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: 'unit', razorpay: {} }))

const { RATE_POLICY, RATE_LIMITED_MESSAGE } = await import('@/lib/rateLimit/policies')
const adminOrganizers = (await import('@/app/api/admin/organizers/route')).GET
const adminLicenses   = (await import('@/app/api/admin/licenses/route')).GET
const adminEvents     = (await import('@/app/api/admin/search/events/route')).GET
const adminLookup     = (await import('@/app/api/admin/lookup/route')).GET
const adminFeed       = await import('@/app/api/admin/notifications/route')
const orgEvents       = (await import('@/app/api/organizer/events/route')).GET
const orgCounts       = (await import('@/app/api/organizer/events/counts/route')).GET
const orgRegs         = (await import('@/app/api/organizer/events/[eventId]/registrations/route')).GET
const orgCheckin      = (await import('@/app/api/organizer/events/[eventId]/checkin/search/route')).GET
const orgCrm          = (await import('@/app/api/organizer/crm/contacts/route')).GET
const orgFeed         = (await import('@/app/api/organizer/notifications/route')).GET
const orgReadAll      = (await import('@/app/api/organizer/notifications/read-all/route')).POST

let seq = 0
const fresh = (p: string) => `${p}${++seq}x${Date.now().toString(36)}`
const req = (path: string, id: string | null, method = 'GET', body?: unknown) => new NextRequest(`http://localhost${path}`, {
  method, headers: { ...(id ? { authorization: `Bearer ${id}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
})
const ev = { params: Promise.resolve({ eventId: 'evt-1' }) }

/** 'DB' when the request passed the limiter and reached Firestore; otherwise the status. */
async function outcome(p: Promise<Response>): Promise<number | 'DB'> {
  try {
    const r = await p
    if (r.status === 500) return 'DB'          // routes that catch their own data failure
    return r.status
  } catch (e) {
    if (e instanceof Error && e.message === 'DB_REACHED') return 'DB'
    throw e
  }
}

type Case = { name: string; policy: { limit: number }; call: (id: string | null) => Promise<Response>; id: () => string }
const admin = () => fresh('adm')
const member = () => `ws${++seq}:caller${seq}`
const CASES: Case[] = [
  { name: 'admin organizers ?search',   policy: RATE_POLICY.adminSearch, id: admin, call: id => adminOrganizers(req('/api/admin/organizers?search=acme', id)) },
  { name: 'admin licenses ?search',     policy: RATE_POLICY.adminSearch, id: admin, call: id => adminLicenses(req('/api/admin/licenses?search=acme', id)) },
  { name: 'admin search/events',        policy: RATE_POLICY.adminSearch, id: admin, call: id => adminEvents(req('/api/admin/search/events?q=acme', id)) },
  { name: 'admin lookup',               policy: RATE_POLICY.adminSearch, id: admin, call: id => adminLookup(req('/api/admin/lookup?q=acme', id)) },
  { name: 'admin feed GET',             policy: RATE_POLICY.notificationFeed, id: admin, call: id => adminFeed.GET(req('/api/admin/notifications', id)) },
  { name: 'admin mark-read POST',       policy: RATE_POLICY.adminNotificationMarkRead, id: admin, call: id => adminFeed.POST(req('/api/admin/notifications', id, 'POST', { ids: ['a'] })) },
  { name: 'organizer events ?search',   policy: RATE_POLICY.organizerSearch, id: member, call: id => orgEvents(req('/api/organizer/events?search=gala', id)) },
  { name: 'organizer counts ?search',   policy: RATE_POLICY.organizerSearch, id: member, call: id => orgCounts(req('/api/organizer/events/counts?search=gala', id)) },
  { name: 'organizer registrations ?q', policy: RATE_POLICY.organizerSearch, id: member, call: id => orgRegs(req('/api/organizer/events/evt-1/registrations?q=asha', id), ev) },
  { name: 'organizer check-in search',  policy: RATE_POLICY.organizerSearch, id: member, call: id => orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=asha', id), ev) },
  { name: 'organizer CRM ?search',      policy: RATE_POLICY.organizerSearch, id: member, call: id => orgCrm(req('/api/organizer/crm/contacts?search=asha', id)) },
  { name: 'organizer feed GET',         policy: RATE_POLICY.notificationFeed, id: member, call: id => orgFeed(req('/api/organizer/notifications', id)) },
  { name: 'organizer read-all POST',    policy: RATE_POLICY.organizerNotificationReadAll, id: member, call: id => orgReadAll(req('/api/organizer/notifications/read-all', id, 'POST')) },
]

describe('RD-SRCH-NTF WP1 · the five approved policies', () => {
  it('have exactly the reviewed quotas (per minute, per verified identity)', () => {
    const MIN = 60_000
    expect(RATE_POLICY.adminSearch).toEqual({ route: 'admin-search', limit: 180, windowMs: MIN })
    expect(RATE_POLICY.organizerSearch).toEqual({ route: 'organizer-search', limit: 120, windowMs: MIN })
    expect(RATE_POLICY.notificationFeed).toEqual({ route: 'notification-feed', limit: 120, windowMs: MIN })
    expect(RATE_POLICY.adminNotificationMarkRead).toEqual({ route: 'admin-notification-read', limit: 60, windowMs: MIN })
    expect(RATE_POLICY.organizerNotificationReadAll).toEqual({ route: 'org-notification-readall', limit: 30, windowMs: MIN })
    expect(RATE_POLICY.checkinTicketLookup).toEqual({ route: 'checkin-ticket-lookup', limit: 600, windowMs: MIN })
  })
})

describe('RD-SRCH-NTF WP1 · every throttled route', () => {
  it.each(CASES.map(c => [c.name, c] as const))('%s — passes exactly `limit` requests, then 429 with Retry-After', async (_n, c) => {
    const id = c.id()
    for (let i = 0; i < c.policy.limit; i++) expect(await outcome(c.call(id)), `request ${i + 1}`).not.toBe(429)
    const res = await c.call(id)
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
    expect(await res.json()).toEqual({ error: RATE_LIMITED_MESSAGE, code: 'RATE_LIMITED' })
  })

  it.each(CASES.map(c => [c.name, c] as const))('%s — unauthenticated requests never spend a budget', async (_n, c) => {
    for (let i = 0; i < c.policy.limit + 5; i++) expect([401, 403]).toContain(await outcome(c.call(null)))
    // a real caller is still fully within budget afterwards
    expect(await outcome(c.call(c.id()))).not.toBe(429)
  })
})

describe('RD-SRCH-NTF WP1 · scope of each throttle', () => {
  it('list routes WITHOUT a search term are never throttled', async () => {
    const a = admin(), m = member()
    const plain: Array<() => Promise<Response>> = [
      () => adminOrganizers(req('/api/admin/organizers', a)),
      () => adminLicenses(req('/api/admin/licenses', a)),
      () => orgEvents(req('/api/organizer/events', m)),
      () => orgCounts(req('/api/organizer/events/counts', m)),
      () => orgRegs(req('/api/organizer/events/evt-1/registrations', m), ev),
      () => orgCrm(req('/api/organizer/crm/contacts', m)),
    ]
    for (const call of plain) {
      for (let i = 0; i < RATE_POLICY.adminSearch.limit + 5; i++) expect(await outcome(call())).not.toBe(429)
    }
  })

  it('the admin search routes share ONE bucket — the feed and mark-read do not', async () => {
    const a = admin()
    for (let i = 0; i < RATE_POLICY.adminSearch.limit; i++) await outcome(adminOrganizers(req('/api/admin/organizers?search=x', a)))
    expect((await adminEvents(req('/api/admin/search/events?q=xy', a))).status).toBe(429)
    expect((await adminLookup(req('/api/admin/lookup?q=xy', a))).status).toBe(429)
    expect((await adminLicenses(req('/api/admin/licenses?search=x', a))).status).toBe(429)
    expect(await outcome(adminFeed.GET(req('/api/admin/notifications', a)))).not.toBe(429)
    expect(await outcome(adminFeed.POST(req('/api/admin/notifications', a, 'POST', { ids: ['a'] })))).not.toBe(429)
  })

  it('organizer budgets are per MEMBER: one operator cannot exhaust a teammate', async () => {
    const ws = fresh('ws')
    const one = `${ws}:op1`, two = `${ws}:op2`
    for (let i = 0; i < RATE_POLICY.organizerSearch.limit; i++) await outcome(orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=as', one), ev))
    expect((await orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=as', one), ev)).status).toBe(429)
    expect(await outcome(orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=as', two), ev))).not.toBe(429)
    // …and a member's search budget is separate from their feed budget
    expect(await outcome(orgFeed(req('/api/organizer/notifications', one)))).not.toBe(429)
  })

  // F1 — every QR scan at the gate resolves through check-in search with the ticket code as `q`.
  it('gate QR scans use their OWN bucket: a burst of scans is never refused, and never spends the search budget', async () => {
    const op = `${fresh('ws')}:gate`
    const scan = (n: number) => orgCheckin(req(`/api/organizer/events/evt-1/checkin/search?q=RD-K7QMAT${String(n).padStart(2, '0')}`, op), ev)
    // A race-start burst well beyond the old 120/min, e.g. several gate phones on one staff login.
    for (let i = 0; i < 300; i++) expect(await outcome(scan(i % 100)), `scan ${i + 1}`).not.toBe(429)
    // …and the operator's free-text search budget is untouched by those scans.
    for (let i = 0; i < RATE_POLICY.organizerSearch.limit; i++) expect(await outcome(orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=asha', op), ev))).not.toBe(429)
    expect((await orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=asha', op), ev)).status).toBe(429)
    // Exhausting free-text search does not block scanning.
    expect(await outcome(scan(1))).not.toBe(429)
  })

  it('ticket-code lookups are still bounded: exactly checkinTicketLookup.limit, then 429', async () => {
    const op = `${fresh('ws')}:gate`
    const scan = () => orgCheckin(req('/api/organizer/events/evt-1/checkin/search?q=rd-k7qmat3p', op), ev)
    for (let i = 0; i < RATE_POLICY.checkinTicketLookup.limit; i++) await outcome(scan())
    const res = await scan()
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: RATE_LIMITED_MESSAGE, code: 'RATE_LIMITED' })
  })

  it('a 429 keeps the route\'s own headers (no-store on the admin feed)', async () => {
    const a = admin()
    for (let i = 0; i < RATE_POLICY.notificationFeed.limit; i++) await outcome(adminFeed.GET(req('/api/admin/notifications', a)))
    const res = await adminFeed.GET(req('/api/admin/notifications', a))
    expect(res.status).toBe(429)
    expect(res.headers.get('Cache-Control')).toBe('no-store')
  })
})
