// RD-B1 · Tasks 1–3 — Event Selector eligibility and status labels, the wizard's non-persistent
// page hint, an invalid ?eventId= on /dashboard, the Action Required cue, and the one-row tabs.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  isSelectorEligible, selectorEvents, resolveSelectedEvent, presentEventStatus,
  actionRequiredCount, actionRequiredLabel, type EventSummary,
} from '@/lib/events/eventContext'
import { EventsTabs } from '@/app/(dashboard)/dashboard/events/EventsTabs'

// Normalised: this checkout may hold CRLF working copies.
const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

const NOW = Date.parse('2026-10-29T10:00:00Z')
const DAY = 86_400_000
const ev = (draftId: string, lifecycleStatus: string, over: Partial<EventSummary> = {}): EventSummary => ({
  draftId, name: `Event ${draftId}`, slug: draftId, status: lifecycleStatus === 'draft' ? 'draft' : 'published',
  lifecycleStatus, startDate: null, endDate: null, totalRegistrations: 0, totalCapacity: null,
  updatedAt: new Date(NOW - DAY).toISOString(), ...over,
})

const live      = ev('live', 'published', { startDate: new Date(NOW - DAY).toISOString(), endDate: new Date(NOW + DAY).toISOString() })
const closed    = ev('closed', 'registration_closed')
const done      = ev('done', 'completed')
const cancelled = ev('cancelled', 'cancelled')
const archived  = ev('archived', 'archived')
const offline   = ev('offline', 'unpublished')
const draft     = ev('draft', 'draft')
const pending   = ev('pending', 'pending_review')
const returned  = ev('returned', 'changes_requested')

describe('Task 1 · which events the selector offers', () => {
  it('hides Draft, Pending Approval and Changes Requested', () => {
    for (const e of [draft, pending, returned]) expect(isSelectorEligible(e), e.lifecycleStatus).toBe(false)
  })
  it('keeps Published, Registration Closed, Completed, Cancelled, Archived (and Unpublished)', () => {
    for (const e of [live, closed, done, cancelled, archived, offline]) expect(isSelectorEligible(e), e.lifecycleStatus).toBe(true)
  })
  it('a state added later stays selectable (deny-list, not allow-list)', () => {
    expect(isSelectorEligible(ev('x', 'some_future_state'))).toBe(true)
  })
  it('orders cancelled / archived / unpublished at the bottom, stable otherwise', () => {
    const order = selectorEvents([archived, live, draft, cancelled, done, pending, closed, offline, returned]).map(e => e.draftId)
    expect(order).toEqual(['live', 'done', 'closed', 'archived', 'cancelled', 'offline'])
  })
})

describe('Task 1 · resolution keeps every owned event reachable', () => {
  const ALL = [draft, pending, returned, live, done, archived]
  const resolve = (o: { urlEventId?: string | null; storedEventId?: string | null; pageEventId?: string | null; events?: EventSummary[] } = {}) =>
    resolveSelectedEvent({ urlEventId: o.urlEventId ?? null, storedEventId: o.storedEventId ?? null, pageEventId: o.pageEventId ?? null, events: o.events ?? ALL, now: NOW })

  it('a remembered draft / pending / changes-requested event is NOT restored', () => {
    for (const id of ['draft', 'pending', 'returned']) expect(resolve({ storedEventId: id })).toMatchObject({ eventId: 'live', source: 'default' })
  })
  it('a remembered eligible event is restored (completed, archived)', () => {
    expect(resolve({ storedEventId: 'done' })).toMatchObject({ eventId: 'done', source: 'stored' })
    expect(resolve({ storedEventId: 'archived' })).toMatchObject({ eventId: 'archived', source: 'stored' })
  })
  it('the default never picks a draft — a workspace of only drafts selects nothing', () => {
    expect(resolve({ events: [draft, pending] })).toMatchObject({ eventId: null, source: 'none', urlEventMissing: false })
  })
  it('an event NAMED by the URL still resolves, even a draft (its own workspace page)', () => {
    expect(resolve({ urlEventId: 'pending' })).toMatchObject({ eventId: 'pending', source: 'url' })
    expect(resolve({ urlEventId: 'draft' })).toMatchObject({ eventId: 'draft', source: 'url' })
  })
  it('the wizard page hint shows its draft, outranks the remembered event, and loses to the URL', () => {
    expect(resolve({ pageEventId: 'draft', storedEventId: 'done' })).toMatchObject({ eventId: 'draft', source: 'page' })
    expect(resolve({ pageEventId: 'draft', urlEventId: 'done' })).toMatchObject({ eventId: 'done', source: 'url' })
    expect(resolve({ pageEventId: 'not-mine', storedEventId: 'done' })).toMatchObject({ eventId: 'done', source: 'stored' })
  })
  it('an unknown URL id is reported, never swapped for another event', () => {
    expect(resolve({ urlEventId: 'nope' })).toMatchObject({ eventId: null, urlEventMissing: true })
  })
})

describe('Task 1 · status labels match the event state', () => {
  it('pending and changes-requested events are never labelled Draft', () => {
    expect(presentEventStatus(pending, NOW)).toEqual({ label: 'Pending approval', tone: 'review' })
    expect(presentEventStatus(returned, NOW)).toEqual({ label: 'Changes requested', tone: 'attention' })
    expect(presentEventStatus(offline, NOW)).toEqual({ label: 'Unpublished', tone: 'stopped' })
    expect(presentEventStatus(draft, NOW).label).toBe('Draft')
  })
  it('every tone has a colour in the selector', () => {
    const sel = code('components/dashboard/EventSelector.tsx')
    for (const t of ['live', 'upcoming', 'draft', 'review', 'attention', 'closed', 'done', 'stopped']) expect(sel).toMatch(new RegExp(`\\b${t}:\\s*'bg-`))
  })
})

describe('Task 1 · provider, wizard and dashboard wiring', () => {
  const PROVIDER = code('components/dashboard/EventContextProvider.tsx')
  it('reads the list in pages (follows nextCursor, bounded) instead of stopping at 100', () => {
    expect(PROVIDER).toMatch(/for \(let page = 0; page < MAX_EVENT_PAGES; page\+\+\)/)
    expect(PROVIDER).toMatch(/cursor=\$\{encodeURIComponent\(cursor\)\}/)
    expect(PROVIDER).toMatch(/if \(!data\.nextCursor\) break/)
  })
  it('never remembers the page hint or an event the selector does not offer', () => {
    expect(PROVIDER).toContain("const rememberable = selection.source !== 'page' && selectedEvent !== null && isSelectorEligible(selectedEvent)")
  })
  it('a pick made in the wizard leaves the wizard for that event (no URL rewrite to bounce on)', () => {
    expect(PROVIDER).toMatch(/if \(pathname === WIZARD_PATH \|\| pathname\.startsWith\(`\$\{WIZARD_PATH\}\/`\)\) \{/)
    expect(PROVIDER).toContain('router.push(toAll ? ALL_EVENTS_HREF : `/dashboard/events/${encodeURIComponent(eventId)}`)')
  })
  it('the wizard shows its draft through setPageEvent and clears it on unmount — never selectEvent', () => {
    const W = code('app/(dashboard)/dashboard/events/new/page.tsx')
    expect(W).toMatch(/setPageEvent\(id\); return/)
    expect(W).toContain('useEffect(() => () => setPageEvent(null), [setPageEvent])')
    expect(W).not.toMatch(/eventCtx\.selectEvent\(/)
  })
  it('/dashboard with an unavailable ?eventId= shows an explicit state and requests nothing', () => {
    const D = code('app/(dashboard)/dashboard/page.tsx')
    // F6 · the request is keyed on its target; a missing URL event has NO target, so nothing is fetched.
    expect(D).toMatch(/\(urlEventMissing \? undefined : selectedEventId\)/)
    expect(D).toMatch(/if \(!user \|\| fetchKey === null\) return/)
    expect(D).toMatch(/if \(!eventsLoading && urlEventMissing\) \{\n\s+return \(\n\s+<StateBlock/)
    expect(D).toContain('title="Event not available"')
  })
  it('the Events page refreshes the shell list after archive / delete / duplicate / restore / resubmit', () => {
    const C = code('app/(dashboard)/dashboard/events/EventsClient.tsx')
    expect(C.match(/refreshShell\?\.\(\)/g)?.length).toBe(2)   // runMutation + draft delete
  })
})

describe('Task 2 · Action Required cue', () => {
  it('counts only events waiting on the organizer, from the loaded list', () => {
    expect(actionRequiredCount([live, draft, pending, returned, ev('r2', 'changes_requested')])).toBe(2)
    expect(actionRequiredCount([live, draft, pending])).toBe(0)
  })
  it('screen-reader wording', () => {
    expect(actionRequiredLabel(1)).toBe('1 event needs your action')
    expect(actionRequiredLabel(3)).toBe('3 events need your action')
  })
  it('the tab shows a static dot + screen-reader text only while count > 0', () => {
    const render = (n: number) => renderToStaticMarkup(createElement(EventsTabs, {
      tabs: [{ key: 'all', label: 'All' }, { key: 'action_required', label: 'Action Required', attention: n }],
      active: 'all', onChange: () => {},
    }))
    const on = render(2)
    expect(on).toContain('data-testid="events-tab-attention-action_required"')
    expect(on).toContain('(2 events need your action)')
    expect(on).not.toMatch(/animate-/)
    const off = render(0)
    expect(off).not.toContain('events-tab-attention')
    expect(off).not.toContain('need your action')
  })
  it('the sidebar Events row carries the same cue from the shell (no extra request), never animated', () => {
    const S = code('components/dashboard/Sidebar.tsx')
    expect(S).toContain('const attention    = useMemo(() => ({ events: actionRequiredCount }), [actionRequiredCount])')
    expect(S).toContain('data-testid="nav-attention-dot"')
    expect(S).toContain('{attention > 0 && <span className="sr-only"> ({attentionLabel(attention)})</span>}')
    const dot = S.slice(S.indexOf('data-testid="nav-attention-dot"'), S.indexOf('data-testid="nav-attention-dot"') + 400)
    expect(dot).not.toMatch(/animate-/)
    const C = code('app/(dashboard)/dashboard/events/EventsClient.tsx')
    expect(C).toMatch(/t\.key === 'action_required' \? \{ \.\.\.t, attention: actionRequired \} : t/)
    expect(C).not.toMatch(/fetch\([^)]*action_required/)
  })
})

describe('Task 3 · the filters on one row (seven since RD-EVENTS-TABS-02)', () => {
  const TABS = code('app/(dashboard)/dashboard/events/EventsTabs.tsx')
  const C    = code('app/(dashboard)/dashboard/events/EventsClient.tsx')
  it('the tab strip never wraps and keeps its width; the search field gives way', () => {
    expect(TABS).toContain('flex w-full flex-nowrap')
    // RD-EVENTS-TABS-02 — seven tabs: the strip shrinks and scrolls inside itself (never clipped)
    // beside a fixed-width search from lg; below lg the toolbar stacks.
    expect(TABS).toContain('relative w-full min-w-0 lg:flex-1')
    expect(C).toContain('relative w-full lg:w-56 lg:shrink-0 xl:w-64')
    expect(C).toContain('lg:flex-row lg:items-center lg:justify-between')
    expect(C).not.toMatch(/flex-wrap/)
  })
  it('all seven tabs, in order — Active is gone', () => {
    expect(C).not.toContain("key: 'active'")
    const order = ['all', 'published', 'drafts', 'action_required', 'completed', 'cancelled', 'archived']
    let at = -1
    for (const k of order) { const i = C.indexOf(`key: '${k}'`); expect(i, k).toBeGreaterThan(at); at = i }
  })
  it('the overflow cue appears only when content is actually hidden to the right', () => {
    expect(TABS).toContain('setMoreRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1)')
    expect(TABS).toMatch(/\{moreRight && \(\n\s+<span\n\s+data-testid="events-tabs-more"\n\s+aria-hidden/)
    const html = renderToStaticMarkup(createElement(EventsTabs, { tabs: [{ key: 'all', label: 'All' }], active: 'all', onChange: () => {} }))
    expect(html).not.toContain('events-tabs-more')   // not rendered before measuring
  })
  it('keyboard / tab semantics unchanged (tablist, roving tabindex, aria-controls)', () => {
    const html = renderToStaticMarkup(createElement(EventsTabs, {
      tabs: [{ key: 'all', label: 'All' }, { key: 'drafts', label: 'Drafts' }], active: 'drafts', onChange: () => {},
    }))
    expect(html).toContain('role="tablist"')
    expect(html).toMatch(/id="events-tab-drafts"[^>]*aria-selected="true"[^>]*aria-controls="events-tabpanel-drafts"[^>]*tabindex="0"/)
    expect(html).toMatch(/id="events-tab-all"[^>]*aria-selected="false"[^>]*tabindex="-1"/)
  })
})
