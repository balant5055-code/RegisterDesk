// Batch 7.4 (M-1) — Notification Center: a stale "load more" can no longer overwrite a filter reset.
// The paging rules (components/dashboard/notifications/feedPaging.ts) are PURE; each race below replays the exact
// order of events the component goes through, and asserts what the list would then hold.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { feedFilterKey, moreRequest, applyPage, shownList, type FeedList, type FeedPage } from '@/components/dashboard/notifications/feedPaging'
import type { NotificationView } from '@/lib/notifications/inbox/types'

const n = (id: string, category = 'registration'): NotificationView => ({ id, category, title: id, body: '', read: false, severity: 'info', createdAt: '2026-11-15T00:00:00Z' } as unknown as NotificationView)
const page = (ids: string[], nextCursor: string | null, category?: string): FeedPage => ({ notifications: ids.map(i => n(i, category)), nextCursor })
const ALL = feedFilterKey({ category: null, eventId: null, search: '', unread: false })
const PAY = feedFilterKey({ category: 'payment', eventId: null, search: '', unread: false })
const ids = (l: FeedList | null) => (l?.items ?? []).map(x => x.id)

/** the "All" list, first page loaded: 20 items, more behind it */
const allLoaded = (): FeedList => applyPage(null, { key: ALL, reset: true, cursor: null }, page(Array.from({ length: 20 }, (_, i) => `a${i + 1}`), 'cur-a20'))!

describe('M-1 · the exact race from the audit', () => {
  it('filter change → reset in flight → the re-subscribed observer fires "load more": REFUSED; the reset lands alone', () => {
    let list: FeedList | null = allLoaded()
    // the organizer picks "Payment": load(true) marks the reset in flight synchronously
    const resetInFlight = true
    // the observer fires immediately (sentinel visible, old hasMore) → load(false) asks moreRequest under the NEW key
    expect(moreRequest(list, PAY, resetInFlight)).toBeNull()                     // refused: no ticket, no request
    // even without the in-flight flag, the shown list is the OLD key's → refused too (defence in depth)
    expect(moreRequest(list, PAY, false)).toBeNull()
    // the reset answers: the payment list, and nothing of "All"
    list = applyPage(list, { key: PAY, reset: true, cursor: null }, page(['p2', 'p12', 'p22'], null, 'payment'))
    expect(ids(list)).toEqual(['p2', 'p12', 'p22'])
    expect(shownList(list, PAY)?.items.every(x => x.category === 'payment')).toBe(true)
  })

  it('the old (pre-7.4) behaviour, for contrast: the stale append landed on the old filter\'s items', () => {
    // pre-7.4: a free cursor ('cur-a20') + the NEW filters; the reset's response discarded as superseded; the page appended
    const oldItems = ids(allLoaded())
    const stalePage = ['p22']                                                     // payment items after cursor 'cur-a20'
    const shownBefore = [...oldItems, ...stalePage]
    expect(shownBefore).toHaveLength(21)                                          // 20 "All" items + 1 payment item
    // 7.4: that same page can never be applied to the "All" list under the payment key
    expect(applyPage(allLoaded(), { key: PAY, reset: false, cursor: 'cur-a20' }, page(stalePage, null, 'payment'))).toBeNull()
  })
})

describe('M-1 · filter transitions and other races', () => {
  it('a "load more" requested BEFORE the filter change and answered AFTER the reset is discarded', () => {
    let list: FeedList | null = allLoaded()
    const more = moreRequest(list, ALL, false)!                                  // in flight for "All"
    expect(more).toEqual({ key: ALL, reset: false, cursor: 'cur-a20' })
    list = applyPage(list, { key: PAY, reset: true, cursor: null }, page(['p2'], null, 'payment'))   // reset for Payment lands
    expect(applyPage(list, more, page(['a21', 'a22'], null))).toBeNull()        // the late "All" page is discarded
    expect(ids(list)).toEqual(['p2'])
  })

  it('a "load more" answered after a SAME-filter reset (refresh / mark-all) is discarded — the list was replaced', () => {
    let list: FeedList | null = allLoaded()
    const more = moreRequest(list, ALL, false)!
    list = applyPage(list, { key: ALL, reset: true, cursor: null }, page(['a1', 'a2'], 'cur-a2'))
    expect(applyPage(list, more, page(['a21'], null))).toBeNull()                // continued from 'cur-a20', list now ends at 'cur-a2'
    expect(ids(list)).toEqual(['a1', 'a2'])
  })

  it('two "load more" for the same cursor (double fire): the second is discarded — no duplicated page', () => {
    let list: FeedList | null = allLoaded()
    const first = moreRequest(list, ALL, false)!, second = moreRequest(list, ALL, false)!
    list = applyPage(list, first, page(['a21', 'a22'], 'cur-a22'))!
    expect(applyPage(list, second, page(['a21', 'a22'], 'cur-a22'))).toBeNull()
    expect(ids(list)).toHaveLength(22)
    expect(new Set(ids(list)).size).toBe(22)
  })

  it('normal infinite scroll is unchanged: pages append in order until there is no next cursor', () => {
    let list: FeedList | null = allLoaded()
    list = applyPage(list, moreRequest(list, ALL, false)!, page(['a21', 'a22'], 'cur-a22'))!
    list = applyPage(list, moreRequest(list, ALL, false)!, page(['a23'], null))!
    expect(ids(list)).toHaveLength(23)
    expect(moreRequest(list, ALL, false)).toBeNull()                             // no next page
  })

  it('A → B → A quickly: the screen shows a list only for the CURRENT filters', () => {
    const list = allLoaded()
    expect(shownList(list, PAY)).toBeNull()                                      // switched to Payment: nothing old shown
    expect(shownList(list, ALL)).toBe(list)                                      // back to All before Payment answered
  })

  it('a FAILED reset: "load more" stays refused (the list shown is not the current filter\'s)', () => {
    const list = allLoaded()
    expect(moreRequest(list, PAY, false)).toBeNull()
    expect(shownList(list, PAY)).toBeNull()
  })

  it('every filter takes part in the key (category, event, search, unread)', () => {
    const base = { category: null, eventId: null, search: '', unread: false } as const
    const keys = new Set([
      feedFilterKey(base), feedFilterKey({ ...base, category: 'payment' }), feedFilterKey({ ...base, eventId: 'e1' }),
      feedFilterKey({ ...base, search: 'x' }), feedFilterKey({ ...base, unread: true }),
    ])
    expect(keys.size).toBe(5)
    expect(feedFilterKey({ ...base })).toBe(feedFilterKey(base))
  })
})

describe('M-1 · the component uses the rules (source contracts) and keeps the accepted 6.1 behaviour', () => {
  const c = readFileSync(resolve(process.cwd(), 'components/dashboard/NotificationCenter.tsx'), 'utf8').replace(/\r\n/g, '\n')
  it('the reset is marked in flight before the ticket; a refused "load more" takes no ticket', () => {
    const load = c.slice(c.indexOf('const load = useCallback'), c.indexOf('// Reload from scratch whenever a filter changes.'))
    expect(load).toMatch(/if \(reset\) \{ req = \{ key, reset: true, cursor: null \}; resetKeyRef\.current = key \}/)
    expect(load).toContain('else req = moreRequest(listRef.current, key, resetKeyRef.current !== null)')
    expect(load.indexOf('if (!req) { setLoadingMore(false); return }')).toBeLessThan(load.indexOf('const ticket = ++seqRef.current'))
    expect(load).toContain('cursor: req.cursor,')
    expect(load).toContain('const next = applyPage(listRef.current, req, feed)')
    expect(load).not.toMatch(/cursorRef|setItems\(prev => \(reset/)
  })
  it('only the current filters\' list is shown; while it loads the list reads as loading', () => {
    expect(c).toContain('const shown = shownList(list, key)')
    expect(c).toContain('const hasMore = Boolean(shown?.cursor)')
    expect(c).toContain('{loading || switching ? (')
  })
  it('NC-10 newest-ticket rule, NC-1 rollbacks and the 6.1 copy are unchanged', () => {
    expect(c).toMatch(/const ticket = \+\+seqRef\.current[\s\S]{0,300}if \(ticket !== seqRef\.current\) return/)
    expect(c).toMatch(/void markNotificationRead\(n\.id\)\.then\(ok => \{\s*if \(ok\) return/)
    expect(c).toContain("setActionError('Couldn’t mark notifications as read. Nothing was changed — try again.')")
    expect(c).toContain('{visible.map(c => (')
  })
})
