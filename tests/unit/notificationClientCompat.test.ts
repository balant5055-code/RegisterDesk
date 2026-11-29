// RD-SRCH-NTF WP1 — client compatibility with the new 429s, and the Super Admin feed shape.
//
//   • Admin bell: a 429 KEEPS the list (it is "not now", never "not a Super Admin"); every other
//     outcome behaves exactly as before (refusal/failure hides the feed, success replaces it).
//   • Organizer bell: fetchNotifications reports a 429 as `throttled`, and the hook keeps its state.
//   • The admin feed view no longer carries `metadata` (stored documents still do).

import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/auth', () => ({ auth: { currentUser: { getIdToken: async () => 'tok' } } }))
vi.mock('@/lib/firebase/firestore', () => ({ db: {} }))

// The stored admin items, as Firestore would return them — WITH metadata.
const storedAdminDocs = [
  { id: 'purchase-o1', data: { kind: 'service_purchase', title: 'Gala: 500 registrations', body: '₹1,000.00 paid', href: '/admin/wallet-management',
    metadata: { orderId: 'o1', organizerUid: 'org-1', paymentId: 'pay_x', amountPaise: 100000 }, createdAt: null, readBy: { 'adm-1': true } } },
  { id: 'settlement-req_s1', data: { kind: 'settlement_request', title: 'Payout request', body: 'b', href: '/admin/finance',
    metadata: { settlementId: 's1', amountPaise: 5000 }, createdAt: null, readBy: {} } },
]
vi.mock('@/lib/firebase/admin', () => {
  const query = { limit: () => query, get: async () => ({ docs: storedAdminDocs.map(d => ({ id: d.id, data: () => d.data })) }) }
  return { adminDb: { collection: () => ({ orderBy: () => query }) } }
})

const { bellUpdate } = await import('@/components/admin/AdminNotificationsBell')
const {
  fetchNotifications, isThrottledFeed, markAllNotificationsRead, markAllNotificationsReadOutcome, throttledMarkAllMessage,
} = await import('@/lib/hooks/useNotifications')
const { listAdminNotifications } = await import('@/lib/notifications/adminInbox')

afterEach(() => { vi.unstubAllGlobals() })

describe('Admin bell · bellUpdate', () => {
  const items = [{ id: 'a', title: 't', body: 'b', href: null, createdAt: null, read: false }]
  it('429 keeps whatever is shown', () => expect(bellUpdate(429, null)).toBe('keep'))
  it('a refusal or failure hides the feed, exactly as before', () => {
    for (const s of [null, 401, 403, 500, 503]) expect(bellUpdate(s, null)).toEqual({ items: null, unread: 0 })
  })
  it('a success replaces the list and the count', () => {
    expect(bellUpdate(200, { items, unread: 1 })).toEqual({ items, unread: 1 })
    expect(bellUpdate(200, null)).toEqual({ items: [], unread: 0 })
  })
  it('the bell skips the reload after a throttled mark-all', () => {
    const src = readFileSync(join(process.cwd(), 'components/admin/AdminNotificationsBell.tsx'), 'utf8')
    expect(src).toMatch(/const res = await call\('POST', \{ ids \}\)\s*\n\s*if \(res\?\.status === 429\) return/)
  })
})

describe('Organizer bell · fetchNotifications / isThrottledFeed', () => {
  const answer = (status: number, body: unknown = {}) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })))
  it('reports a 429 as throttled (not as a broken feed)', async () => {
    answer(429, { error: 'Too many requests.' })
    const r = await fetchNotifications({ limit: 20 })
    expect(r).toEqual({ ok: false, throttled: true })
    expect(isThrottledFeed(r)).toBe(true)
  })
  it('any other failure is still a plain failure', async () => {
    for (const s of [401, 403, 500]) {
      answer(s)
      const r = await fetchNotifications({ limit: 20 })
      expect(r).toEqual({ ok: false })
      expect(isThrottledFeed(r)).toBe(false)
    }
  })
  it('a success is unchanged', async () => {
    const feed = { notifications: [], unreadCount: 0, nextCursor: null }
    answer(200, feed)
    expect(await fetchNotifications({ limit: 20 })).toEqual({ ok: true, feed })
  })
  it('the hook returns before touching state when the answer was throttled', () => {
    const src = readFileSync(join(process.cwd(), 'lib/hooks/useNotifications.ts'), 'utf8')
    expect(src).toMatch(/if \(!mounted\.current \|\| mine !== seq\.current\) return\r?\n\s*if \(isThrottledFeed\(r\)\) return/)
  })
})

describe('Organizer "Mark all read" · 429 outcome (WP1 closure)', () => {
  /** Answers each read-all pass in turn: a status, plus the body for a 200. */
  const passes = (...answers: Array<[number, unknown?]>) => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      calls.push(url)
      const [status, body] = answers[calls.length - 1] ?? [500]
      return new Response(JSON.stringify(body ?? {}), { status })
    }))
    return calls
  }
  const more = (next: string) => [200, { complete: false, next }] as [number, unknown]

  it('a 429 on the FIRST pass is throttled with nothing committed', async () => {
    const calls = passes([429])
    expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'throttled', partial: false })
    expect(calls).toHaveLength(1)
  })
  it('a 429 AFTER a committed pass is throttled and partial', async () => {
    const calls = passes(more('n1'), [429])
    expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'throttled', partial: true })
    expect(calls[1]).toContain('after=n1')
  })
  it('a non-429 failure is "failed", whether or not a pass committed (unchanged behaviour)', async () => {
    passes([500]);              expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'failed' })
    passes(more('n1'), [503]);  expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'failed' })
  })
  it('a complete run is "done" (single pass and continued passes)', async () => {
    passes([200, { complete: true }]);                expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'done' })
    passes(more('a'), more('b'), [200, {}]);          expect(await markAllNotificationsReadOutcome()).toEqual({ status: 'done' })
  })
  it('the boolean API keeps its exact contract: true only when done', async () => {
    passes([200, { complete: true }]); expect(await markAllNotificationsRead()).toBe(true)
    passes([429]);                     expect(await markAllNotificationsRead()).toBe(false)
    passes(more('n1'), [429]);         expect(await markAllNotificationsRead()).toBe(false)
    passes([500]);                     expect(await markAllNotificationsRead()).toBe(false)
  })
  it('the throttled message never claims "nothing was changed" after a committed pass', () => {
    expect(throttledMarkAllMessage(false)).toBe('Too many requests. Nothing was changed — try again in a minute.')
    expect(throttledMarkAllMessage(true)).toBe('Too many requests. Some notifications may already be marked read — try again in a minute.')
    expect(throttledMarkAllMessage(true)).not.toMatch(/nothing was changed/i)
  })
  it('the bell and the centre use the outcome; non-429 failures keep their exact existing text', () => {
    const bell = readFileSync(join(process.cwd(), 'components/dashboard/NotificationBell.tsx'), 'utf8')
    expect(bell).toMatch(/const o = await markAllReadOutcome\(\)/)
    expect(bell).toMatch(/o\.status === 'throttled' \? throttledMarkAllMessage\(o\.partial\)/)
    expect(bell).toContain("'Couldn’t mark notifications as read. Nothing was changed.'")
    const centre = readFileSync(join(process.cwd(), 'components/dashboard/NotificationCenter.tsx'), 'utf8')
    expect(centre).toMatch(/const o = await markAllNotificationsReadOutcome\(\)/)
    expect(centre).toMatch(/setActionError\(throttledMarkAllMessage\(o\.partial\)\)\r?\n\s*if \(o\.partial\) void load\(true\)/)
    expect(centre).toContain("setActionError('Couldn’t mark notifications as read. Nothing was changed — try again.')")
  })
  it('the centre keeps an already-loaded list (for the SAME filters) when a later load is throttled', () => {
    const centre = readFileSync(join(process.cwd(), 'components/dashboard/NotificationCenter.tsx'), 'utf8')
    const keep = centre.indexOf('if (isThrottledFeed(r) && listRef.current?.key === key) {')
    const fail = centre.indexOf('if (!r.ok) {', keep)
    expect(keep).toBeGreaterThan(-1)
    expect(fail).toBeGreaterThan(keep)                                   // checked BEFORE the error state
    const branch = centre.slice(keep, fail)
    expect(branch).not.toMatch(/setFailed\(true\)|setList\(|listRef\.current = /)   // the list is left as it is
    expect(branch).toMatch(/setLoading\(false\)/)
  })
})

describe('SEC-5 · the Super Admin feed view carries no metadata', () => {
  it('returns id/kind/title/body/href/createdAt/read only — never the stored metadata', async () => {
    const { items, unread } = await listAdminNotifications('adm-1')
    expect(items).toHaveLength(2)
    for (const i of items) expect(Object.keys(i).sort()).toEqual(['body', 'createdAt', 'href', 'id', 'kind', 'read', 'title'])
    expect(JSON.stringify(items)).not.toMatch(/pay_x|amountPaise|organizerUid|metadata/)
    // read state and the unread count are unchanged by the trim
    expect(items.find(i => i.id === 'purchase-o1')?.read).toBe(true)
    expect(unread).toBe(1)
  })
})
