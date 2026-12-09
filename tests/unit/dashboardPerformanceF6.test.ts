// F6 · Dashboard performance — fewer round trips, never fewer checks.
//
// What changed, and what must NOT have:
//   • the dashboard request starts in parallel with the event list (only when the selection is
//     already certain) and is never repeated or displayed stale;
//   • one GET /api/organizer/workspace per load (the gate guard shares the sidebar's);
//   • authorization reuses the users/{uid} snapshot it already read — checkRevoked, email
//     verification, attendee refusal and moderation all still run;
//   • independent route reads overlap in bounded waves; money reads need `transactions`;
//   • the events list skips the attendanceShards query it never used;
//   • paymentIntents are read with one getAll; capped pages transfer only summed fields;
//   • Reports makes exactly one request per resolved scope.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')

// ─── Behaviour: the shared workspace lookup ───────────────────────────────────

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: { getIdToken: async () => 'tok' } } }))
vi.mock('@/components/auth/AuthProvider', () => ({ useAuth: () => ({ user: null }) }))

describe('one workspace request per load', () => {
  beforeEach(async () => {
    const m = await import('@/lib/hooks/useWorkspacePermissions')
    m.clearWorkspaceCache()
    vi.restoreAllMocks()
  })

  it('concurrent callers (sidebar + gate guard) share ONE request, then the cache', async () => {
    const { fetchWorkspaceOutcome } = await import('@/lib/hooks/useWorkspacePermissions')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ isOwner: true, role: 'owner', checkinOnly: false, eventIds: [] }), { status: 200 }))
    const [a, b] = await Promise.all([fetchWorkspaceOutcome('u1'), fetchWorkspaceOutcome('u1')])
    expect(a.kind).toBe('ok')
    expect(b.kind).toBe('ok')
    await fetchWorkspaceOutcome('u1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a transient failure is reported as retry and NOT cached; a refusal is final', async () => {
    const { fetchWorkspaceOutcome } = await import('@/lib/hooks/useWorkspacePermissions')
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }))
    expect((await fetchWorkspaceOutcome('u2')).kind).toBe('retry')
    expect((await fetchWorkspaceOutcome('u2')).kind).toBe('retry')
    expect((await fetchWorkspaceOutcome('u2')).kind).toBe('retry')
    expect((await fetchWorkspaceOutcome('u2')).kind).toBe('refused')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('another account never reads the previous account\'s cached workspace', async () => {
    const { fetchWorkspaceOutcome } = await import('@/lib/hooks/useWorkspacePermissions')
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({ isOwner: true, role: 'owner', checkinOnly: false, eventIds: [] }), { status: 200 }))
    await fetchWorkspaceOutcome('ua')
    await fetchWorkspaceOutcome('ub')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('the guard no longer issues its own request', () => {
    const GUARD = strip(read('components/dashboard/CheckinStaffGuard.tsx'))
    expect(GUARD).not.toMatch(/fetch\('\/api\/organizer\/workspace'/)
    expect(GUARD).toMatch(/fetchWorkspaceOutcome\(user\.uid\)/)
  })
})

// ─── Behaviour: the verified-profile hand-off ─────────────────────────────────

describe('the profile snapshot is reused, never leaked', () => {
  it('is attached to the caller object, invisible to spread and JSON', async () => {
    const { rememberVerifiedProfile, verifiedProfileSnapshot } = await import('@/lib/team/verifiedProfile')
    const caller = { uid: 'u', email: 'e@x.test' }
    const snap = { exists: true, data: () => ({ role: 'organizer' }) }
    rememberVerifiedProfile(caller, snap)
    expect(verifiedProfileSnapshot(caller)).toBe(snap)
    expect(Object.keys({ ...caller })).toEqual(['uid', 'email'])
    expect(JSON.stringify(caller)).not.toContain('organizer')
    expect(verifiedProfileSnapshot({ uid: 'other' })).toBeUndefined()
  })

  it('verifyCaller still verifies with checkRevoked and still checks moderation', () => {
    const ACCESS = read('lib/team/access.ts')
    expect(ACCESS).toContain('await adminAuth.verifyIdToken(token, true)')
    expect(ACCESS).toContain("if (decoded.email_verified !== true) return null")
    expect(ACCESS).toContain("if (principal.kind === 'attendee')")
    expect(ACCESS).toContain('if (!opts.skipModeration && await isModerated(decoded.uid, profileSnap)) return null')
    expect(ACCESS).toContain('rememberVerifiedProfile(caller, profileSnap)')
  })

  it('the authorizers reuse it for the CALLER only; the workspace owner is still read', () => {
    const WS = strip(read('lib/team/workspace.ts'))
    expect(WS).toMatch(/isModerated\(u, u === ctx\.callerUid \? callerProfile : undefined\)/)
    expect((WS.match(/moderationBlocked\(ctx, verifiedProfileSnapshot\(caller\)\)/g) ?? []).length).toBe(2)
  })

  it('the dashboard reuses it only when the caller IS the workspace owner', () => {
    const ROUTE = strip(read('app/api/organizer/dashboard/route.ts'))
    expect(ROUTE).toMatch(/const reusableProfile = authz\.callerUid === uid/)
    expect(ROUTE).toMatch(/reusableProfile \?\? adminDb\.collection\('users'\)\.doc\(uid\)\.get\(\)/)
  })
})

// ─── Behaviour: the events list skips attendance shards ───────────────────────

const calls: string[] = []
vi.mock('@/lib/firebase/admin', () => {
  const doc = (path: string) => ({
    get: async () => { calls.push(`get:${path}`); return { exists: true, data: () => ({ totalCount: 3, passCounts: {}, statsVersion: 999, checkedInCount: 1 }) } },
    collection: (sub: string) => ({ get: async () => { calls.push(`query:${path}/${sub}`); return { docs: [] } } }),
  })
  return { adminDb: { collection: (c: string) => ({ doc: (id: string) => doc(`${c}/${id}`) }) }, adminAuth: {} }
})

describe('event-list counter reads', () => {
  beforeEach(() => { calls.length = 0 })

  it('{ attendance: false } reads the counter document only — no attendanceShards query', async () => {
    const { getEventStats } = await import('@/lib/firebase/firestore/registrationCounters')
    const r = await getEventStats('ev', { attendance: false })
    expect(r.counter?.totalCount).toBe(3)
    expect(calls).toEqual(['get:registrationCounters/ev'])
  })

  it('every other caller still folds the shards (default unchanged)', async () => {
    const { getEventStats } = await import('@/lib/firebase/firestore/registrationCounters')
    await getEventStats('ev')
    expect(calls.some(c => c.startsWith('query:') && c.includes('attendanceShards'))).toBe(true)
  })

  it('the events list asks for it, and the team flag no longer precedes the counter wave', () => {
    const ROUTE = strip(read('app/api/organizer/events/route.ts'))
    expect(ROUTE).toMatch(/getEventStats\(s, \{ attendance: false \}\)/)
    expect(ROUTE).toMatch(/await Promise\.all\(\[teamsOnP, loadCounters\(\), loadLicenses\(\)\]\)/)
    expect(ROUTE).not.toMatch(/const teamsOn = await isTeamMembersV2Enabled\(\)/)
  })
})

// ─── Contracts: overlap, permission, projections, request counts ──────────────

describe('independent reads overlap', () => {
  const ROUTE = strip(read('app/api/organizer/dashboard/route.ts'))
  const ENGINE = strip(read('lib/analytics/eventAnalytics.ts'))

  it('dashboard: ledger, finance readers and activity start together, awaited where used', () => {
    const start = ROUTE.indexOf('const ledgerP = getLedgerTotals(')
    const fin   = ROUTE.indexOf('const financeReadsP = Promise.all(')
    const act   = ROUTE.indexOf('const activityP: Promise<ActivityPage> = readActivityPage(')
    const first = ROUTE.indexOf('const ledger = await ledgerP')
    expect(start).toBeGreaterThan(-1)
    expect(fin).toBeGreaterThan(start)
    expect(act).toBeGreaterThan(fin)
    expect(first).toBeGreaterThan(act)              // nothing awaited before all three are in flight
    expect(ROUTE).toMatch(/const \[attendeePaidRead, refundRead\] = await financeReadsP/)
    expect(ROUTE).toMatch(/const activityPageResult: ActivityPage = await activityP/)
  })

  it('dashboard: coupons overlap the status aggregates', () => {
    const coupons = ROUTE.indexOf('const couponPerformanceP = getOrganizerCouponPerformance(')
    const statuses = ROUTE.indexOf('const [staleRows, waitRows, shardRows] = await Promise.all(')
    expect(coupons).toBeGreaterThan(-1)
    expect(coupons).toBeLessThan(statuses)
    expect(ROUTE).toMatch(/const couponPerformance = await couponPerformanceP/)
  })

  it('analytics: the four financial reads are one wave', () => {
    // All four promises exist before the first await.
    const lastStart  = ENGINE.indexOf('const passValueP')
    const firstAwait = ENGINE.indexOf('const couponPerformance = await couponPerformanceP')
    expect(lastStart).toBeGreaterThan(-1)
    expect(firstAwait).toBeGreaterThan(lastStart)
    for (const p of ['couponPerformanceP', 'confirmedRevenueP', 'refundSourceP', 'passValueP']) {
      expect(ENGINE.indexOf(`const ${p}`)).toBeLessThan(firstAwait)
    }
  })

  it('notifications: the unread scan runs alongside the page scan, once', () => {
    const N = strip(read('app/api/organizer/notifications/route.ts'))
    expect(N).toMatch(/const unread = \(\): Promise<number> => \(unreadP \?\?= unreadCount\(\)\)/)
    expect(N.indexOf('void unread().catch(() => {})')).toBeLessThan(N.indexOf('scan: for (;;)'))
    expect(N).not.toMatch(/await unreadCount\(\)/)
  })

  it('paymentIntents: one getAll, the per-intent path only as the fallback', () => {
    const R = strip(read('lib/refunds/registrationRefunds.ts'))
    expect(R).toMatch(/adminDb\.getAll\(\.\.\.orderIds\.map\(id => adminDb\.collection\('paymentIntents'\)\.doc\(id\)\)\)/)
  })
})

describe('no finance reads without permission', () => {
  const ROUTE = strip(read('app/api/organizer/dashboard/route.ts'))
  it('wallet balance and the ledger revenue fallback need `transactions`', () => {
    expect(ROUTE).toMatch(/financeAllowed \? getWalletBalance\(uid\) : Promise\.resolve\(0\)/)
    expect(ROUTE).toMatch(/if \(financeAllowed && revenueFallbackSlugs\.length\)/)
  })
  it('attendee-paid and refund totals keep their gates', () => {
    expect(ROUTE).toMatch(/financeAllowed && settlementSlugs\.length > 0\s*\?\s*getAttendeePaid/)
    expect(ROUTE).toMatch(/financeAllowed\s*\?\s*getRefundTotals\(/)
  })
})

describe('capped pages transfer only what they sum', () => {
  const ENGINE = strip(read('lib/analytics/eventAnalytics.ts'))
  it('emailLogs and reminders are projected', () => {
    expect(ENGINE).toContain(".limit(CAP + 1).select('costPaise').get()")
    expect(ENGINE).toContain(".limit(REM_PAGE + 1).select('counts.recipients').get()")
  })
})

describe('the client starts early, requests once, and never shows a stale selection', () => {
  const PAGE    = strip(read('app/(dashboard)/dashboard/page.tsx'))
  const REPORTS = strip(read('app/(dashboard)/dashboard/reports/page.tsx'))

  it('dashboard: the fetch key is the target alone', () => {
    expect(PAGE).toMatch(/\}, \[attempt, fetchKey, user, getToken\]\)/)
  })

  it('Reports: no workspace-wide request while the selection is unresolved', () => {
    expect(REPORTS).toMatch(/if \(user === undefined \|\| \(user && reportKey === null\)\) return/)
    expect(REPORTS).toMatch(/\}, \[user, getToken, refreshKey, reportKey, includeArchived\]\)/)
    expect(REPORTS).not.toMatch(/selectedEventId\s*\n?\s*\?\s*`\/api\/organizer\/dashboard\?eventId=\$\{encodeURIComponent\(selectedEventId\)\}`/)
  })

  it('Reports: a payload is shown only under the scope it was fetched for', () => {
    expect(REPORTS).toMatch(/const data\s+= stamped !== null && viewKey !== null && stamped\.key === viewKey \? stamped\.payload : null/)
    expect(REPORTS).toMatch(/const viewKey\s+= eventsLoading \? null : scopeKey\(reportKey\)/)
  })
})
