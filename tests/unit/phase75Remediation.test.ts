// Phase 7.5 — remaining audit findings, unit level:
//   L-4  unknown / malformed notification categories never throw; controlled 400 for a malformed filter
//   L-5  mark-all-read: authorization first, paged, bounded, continuation; the client follows `next`
//   L-7  Notification Center accessibility (bell focus, 44 px targets, live announcements) — markup + source contracts
//   M-8  ticket lookup: shared, IP-independent layers; uniform refusals before any read; fail closed
// Real Firestore behaviour: tests/emulator/phase75Remediation.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  shared: [] as Array<{ scope: string; key: string; limit: number }>,
  deny:   null as null | { scope: string; failedClosed?: boolean },
  reads:  0,
  fetches: [] as string[],
  answers: [] as Array<{ ok: boolean; body: unknown }>,
}))

vi.mock('@/lib/rateLimit/shared', () => ({
  consumeSharedLimit: async (o: { scope: string; key: string; limit: number }) => {
    h.shared.push({ scope: o.scope, key: o.key, limit: o.limit })
    if (h.deny && h.deny.scope === o.scope) return { allowed: false, remaining: 0, resetAt: Date.now() + 30_000, ...(h.deny.failedClosed ? { failedClosed: true } : {}) }
    return { allowed: true, remaining: 1, resetAt: Date.now() + 60_000 }
  },
}))
vi.mock('@/lib/rateLimit/policies', () => ({
  RATE_POLICY: { ticketLookup: { route: 'ticket-lookup', limit: 10, windowMs: 60_000 } },
  checkPolicy: () => ({ limited: false, retryAfter: 1 }),
}))
vi.mock('@/lib/firebase/admin', () => {
  const q = { where: () => q, limit: () => q, get: async () => { h.reads++; return { empty: true, docs: [] } } }
  return { adminAuth: {}, adminDb: { collection: () => ({ ...q, doc: () => ({ get: async () => { h.reads++; return { exists: false } } }) }) } }
})
vi.mock('@/lib/tickets/generate', () => ({ signTicketToken: () => 'tok' }))
// Phase 7.6 — the adaptive event cap reads the security config; fixed here so `reads` counts registration reads only
vi.mock('@/lib/config/resolveSecurityConfig', () => ({ getSecurityConfig: async () => ({ ticketLookupEventPhoneBasePerHour: 300, ticketLookupEventPhonePerRegistration: 0.1 }) }))
// the notification hook imports the Firebase CLIENT SDK
vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: { getIdToken: async () => 'id-token' } } }))
vi.mock('@/lib/firebase/firestore', () => ({ db: {} }))

import { canSeeCategory, isNotificationCategory, isWellFormedCategoryParam, visibleCategories, NOTIFICATION_CATEGORIES } from '@/lib/notifications/inbox/catalog'
import { ROLE_PERMISSIONS } from '@/lib/team/types'
import { clientKeyOf, phoneLimitKey, consumeClientLookupLimits, consumeTargetLookupLimits, TICKET_LOOKUP_LIMITS } from '@/lib/tickets/lookupRateLimit'
import { markAllNotificationsRead, MARK_ALL_MAX_CALLS } from '@/lib/hooks/useNotifications'

const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const hdrs = (o: Record<string, string>) => ({ headers: { get: (k: string) => o[k.toLowerCase()] ?? null } })

beforeEach(() => { h.shared.length = 0; h.deny = null; h.reads = 0; h.fetches.length = 0; h.answers.length = 0 })

// ─── L-4 ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('L-4 · unknown notification categories', () => {
  const owner = ROLE_PERMISSIONS.owner
  it('an unknown, malformed, missing or prototype-key category is visible to NOBODY — and never throws', () => {
    for (const c of ['legacy_category', '', undefined, null, 42, {}, '__proto__', 'constructor', 'toString', 'PAYMENT']) {
      expect(() => canSeeCategory(c, owner), String(c)).not.toThrow()
      expect(canSeeCategory(c, owner), String(c)).toBe(false)
      expect(isNotificationCategory(c), String(c)).toBe(false)
    }
  })
  it('known categories keep their exact permission gates (payment still needs `transactions`)', () => {
    expect(canSeeCategory('payment', ROLE_PERMISSIONS.owner)).toBe(true)
    expect(canSeeCategory('payment', ROLE_PERMISSIONS.finance)).toBe(true)
    expect(canSeeCategory('payment', ROLE_PERMISSIONS.manager)).toBe(false)
    expect(canSeeCategory('payment', ROLE_PERMISSIONS.admin)).toBe(false)
    expect(visibleCategories(owner)).toEqual(NOTIFICATION_CATEGORIES)
  })
  it('the filter parameter: a malformed value is a client error; a well-formed name is not (NC-4 answers it empty)', () => {
    for (const ok of ['payment', 'legacy_thing', 'a']) expect(isWellFormedCategoryParam(ok), ok).toBe(true)
    for (const bad of ['', 'Payment', 'pay-ment', 'a'.repeat(33), "x'; drop", '../x', 'pay ment']) expect(isWellFormedCategoryParam(bad), bad).toBe(false)
  })
  it('the feed answers a malformed category with a controlled 400 BEFORE any read; NC-4 is unchanged', () => {
    const feed = src('app/api/organizer/notifications/route.ts')
    const badAt = feed.indexOf("code: 'INVALID_CATEGORY' }, { status: 400 }")
    expect(badAt).toBeGreaterThan(0)
    expect(badAt).toBeLessThan(feed.indexOf('const cursorSnap = await'))
    expect(feed).toContain('if (categoryQ && !(isNotificationCategory(categoryQ) && allowed.has(categoryQ))) return empty()')
  })
})

// ─── L-5 ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('L-5 · mark-all-read', () => {
  it('route: authorizes FIRST, pages index-free by document id, bounded per call, never reads a body', () => {
    const c = src('app/api/organizer/notifications/read-all/route.ts')
    expect(c.indexOf('const authz = await authorizeAnyWorkspace(req)')).toBeLessThan(c.indexOf('.where('))
    expect(c).toContain(".where('read', '==', false).orderBy(FieldPath.documentId())")
    expect(c).toMatch(/const PAGE\s+= 400/)
    expect(c).toMatch(/const SCAN_CAP = 4_000/)
    expect(c).toContain('if (!canSeeCategory(d.category, authz.permissions)) continue')
    expect(c).toContain("searchParams.get('after')")
    expect(c).toContain('isSafeNotificationId(afterQ)')
    expect(c).not.toMatch(/req\.json\(\)|workspaceUid'?\s*\)|organizerUid/)
    expect(c).toContain('collection(`users/${uid}/notifications`)')                  // uid = authz.workspaceUid only
  })

  const answer = (status: number, body: unknown) => h.answers.push({ ok: status < 300, body })
  beforeEach(() => {
    vi.stubGlobal('fetch', async (url: string) => {
      h.fetches.push(url)
      const a = h.answers.shift() ?? { ok: true, body: { success: true, updated: 0, complete: true } }
      return { ok: a.ok, json: async () => a.body } as Response
    })
  })

  it('client: one pass when complete; follows `next` with ?after=; true only when the WHOLE set was processed', async () => {
    answer(200, { success: true, updated: 3, complete: true })
    expect(await markAllNotificationsRead()).toBe(true)
    expect(h.fetches).toEqual(['/api/organizer/notifications/read-all'])

    h.fetches.length = 0
    answer(200, { success: true, updated: 0, complete: false, next: 'n-4000' })
    answer(200, { success: true, updated: 5, complete: true })
    expect(await markAllNotificationsRead()).toBe(true)
    expect(h.fetches).toEqual(['/api/organizer/notifications/read-all', '/api/organizer/notifications/read-all?after=n-4000'])
  })
  it('client: a failure, a missing `next`, or more than MARK_ALL_MAX_CALLS passes is NOT reported as done', async () => {
    answer(500, { error: 'x' })
    expect(await markAllNotificationsRead()).toBe(false)
    answer(200, { complete: false })
    expect(await markAllNotificationsRead()).toBe(false)
    for (let i = 0; i < MARK_ALL_MAX_CALLS + 2; i++) answer(200, { complete: false, next: `n${i}` })
    h.fetches.length = 0
    expect(await markAllNotificationsRead()).toBe(false)
    expect(h.fetches).toHaveLength(MARK_ALL_MAX_CALLS)
  })
})

// ─── L-7 ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('L-7 · Notification Center accessibility', () => {
  const bell = src('components/dashboard/NotificationBell.tsx')
  const center = src('components/dashboard/NotificationCenter.tsx')
  it('bell: focus moves into the panel on open, Escape returns it to the bell, item / "View all" return it too', () => {
    expect(bell).toMatch(/if \(!open\) return\n\s+headingRef\.current\?\.focus\(\)/)
    expect(bell).toContain("if (e.key === 'Escape') { e.preventDefault(); setOpen(false); buttonRef.current?.focus() }")
    expect(bell).toContain('const closeAndReturnFocus = () => { setOpen(false); buttonRef.current?.focus() }')
    expect(bell).toMatch(/function handleOpen\(n: NotificationView\) \{[\s\S]*closeAndReturnFocus\(\)/)
    expect(bell).toContain('onClick={closeAndReturnFocus}')
    expect(bell).toContain('aria-labelledby="notification-bell-heading"')
    expect(bell).toContain('tabIndex={-1}')
  })
  it('bell: 44 px hit area on a 32 px icon; touch targets for Mark all read / View all', () => {
    expect(bell).toContain("size-8 items-center justify-center rounded-md text-muted-foreground transition-colors before:absolute before:-inset-1.5 before:content-['']")
    expect(bell.match(/pointer-coarse:min-h-11/g)?.length).toBeGreaterThanOrEqual(2)
  })
  it('bell: unread-count CHANGES and the mark-all result are announced politely; focus never falls to <body>', () => {
    expect(bell).toContain('<span role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="notification-announcer">{announcement}</span>')
    expect(bell).toContain('if (unreadCount === null || prev === null || prev === unreadCount) return')
    expect(bell).toMatch(/async function handleMarkAll\(\) \{\n\s+headingRef\.current\?\.focus\(\)/)
  })
  it('center: ≥ 44 px touch targets on every control; mark-all announced; heading keeps focus', () => {
    for (const marker of ["'rounded-full border px-3 py-1 text-[12.5px] font-medium transition-colors pointer-coarse:min-h-11", 'pointer-coarse:size-5', 'pointer-coarse:h-11 pointer-coarse:text-[16px]', 'focus:ring-primary/20 pointer-coarse:h-11"']) {
      expect(center, marker).toContain(marker)
    }
    expect(center.match(/pointer-coarse:min-h-11/g)?.length).toBeGreaterThanOrEqual(6)
    expect(center).toContain("setAnnouncement('All notifications marked as read')")
    expect(center).toContain('<h1 ref={headingRef} tabIndex={-1}')
    expect(center).toMatch(/async function markAll\(\) \{[\s\S]{0,140}headingRef\.current\?\.focus\(\)/)
    expect(center).toContain('aria-pressed={active}')                                 // NC-11 unchanged
  })
})

// ─── M-8 ──────────────────────────────────────────────────────────────────────────────────────────────────────

describe('M-8 · ticket lookup limits', () => {
  // Phase 7.6 — superseded precedence: only PLATFORM-controlled headers are trusted (full matrix: phase76Remediation)
  it('client key: on Vercel the platform header; off Vercel nothing undeclared is trusted', () => {
    expect(clientKeyOf(hdrs({ 'x-vercel-forwarded-for': '9.9.9.9', 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }), { VERCEL: '1' })).toBe('9.9.9.9')
    expect(clientKeyOf(hdrs({ 'x-forwarded-for': ' 1.1.1.1 , 2.2.2.2' }), { VERCEL: '1' })).toBe('1.1.1.1')
    expect(clientKeyOf(hdrs({ 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1' }), {})).toBeNull()
  })
  it('every spelling of one number shares ONE per-phone counter (the canonical number)', () => {
    const k = phoneLimitKey('9916803664')
    expect(k).toBe('e164:919916803664')
    for (const s of ['+91 99168 03664', '+919916803664', '09916803664', '91-9916-803-664']) expect(phoneLimitKey(s), s).toBe(k)
  })
  it('layers: client (minute + hour); target per (event, phone) / (event, code); event-wide cap for PHONE-ONLY lookups only', async () => {
    await consumeClientLookupLimits('1.2.3.4')
    expect(h.shared.map(s => s.scope)).toEqual(['ticket-lookup-ip-minute', 'ticket-lookup-ip-hour'])
    h.shared.length = 0
    await consumeTargetLookupLimits({ slug: 'ev', ticketId: '', mobile: '+91 99168 03664' })
    expect(h.shared).toEqual([
      { scope: 'ticket-lookup-phone-hour', key: 'ev\u0000e164:919916803664', limit: 5 },
      { scope: 'ticket-lookup-event-phone-hour', key: 'ev', limit: 300 },
    ])
    h.shared.length = 0
    await consumeTargetLookupLimits({ slug: 'ev', ticketId: 'rd-abcd1234', mobile: '' })
    expect(h.shared).toEqual([{ scope: 'ticket-lookup-ticket-hour', key: 'ev\u0000RD-ABCD1234', limit: 10 }])  // never the event cap
    h.shared.length = 0
    await consumeTargetLookupLimits({ slug: 'ev', ticketId: 'RD-ABCD1234', mobile: '9916803664' })
    expect(h.shared.map(s => s.scope)).toEqual(['ticket-lookup-ticket-hour', 'ticket-lookup-phone-hour'])
    expect(TICKET_LOOKUP_LIMITS.ipMinute.limit).toBe(10)
  })

  const lookup = async (body: unknown, headers: Record<string, string> = { 'x-vercel-forwarded-for': '5.5.5.5' }) => {
    const { POST } = await import('@/app/api/events/[slug]/tickets/lookup/route')
    vi.stubEnv('VERCEL', '1')                                                   // Phase 7.6 — a Vercel deployment
    const res = await POST(new NextRequest('http://x/api/events/ev/tickets/lookup', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }), { params: Promise.resolve({ slug: 'ev' }) })
    return { status: res.status, body: await res.json() as Record<string, unknown>, retryAfter: res.headers.get('retry-after') }
  }

  it('route: a per-phone refusal is decided BEFORE any registration read, with the uniform 429', async () => {
    h.deny = { scope: 'ticket-lookup-phone-hour' }
    const r = await lookup({ mobile: '9916803664' })
    expect(r.status).toBe(429)
    expect(r.body).toEqual({ success: false, found: false, reason: 'Too many attempts. Please wait a minute and try again.' })
    expect(Number(r.retryAfter)).toBeGreaterThan(0)
    expect(h.reads).toBe(0)
  })
  it('route: the per-client layer runs before the body is even parsed; keyed by the platform header', async () => {
    h.deny = { scope: 'ticket-lookup-ip-minute' }
    const r = await lookup('not json at all', { 'x-vercel-forwarded-for': '7.7.7.7', 'x-forwarded-for': '1.1.1.1' })
    expect(r.status).toBe(429)
    expect(h.shared[0]).toMatchObject({ scope: 'ticket-lookup-ip-minute', key: '7.7.7.7' })
  })
  it('route: the shared limiter unreadable ⇒ 503 (fail closed), nothing read', async () => {
    h.deny = { scope: 'ticket-lookup-ip-minute', failedClosed: true }
    const r = await lookup({ mobile: '9916803664' })
    expect(r.status).toBe(503)
    expect(h.reads).toBe(0)
  })
  it('route: allowed lookups still answer exactly as before (a miss is the uniform 404)', async () => {
    const r = await lookup({ mobile: '9916803664' })
    expect(r.status).toBe(404)
    expect(h.reads).toBeGreaterThan(0)
  })
})
