// RD-DASHBOARD-04 · archived events must not reach any dashboard figure.
//
// A Preview defect showed an archived event still contributing 2 confirmed registrations to
// Pass Distribution ("free = 2") and Event Performance, AFTER the canonical
// `dashboardDrafts` filter had shipped. These tests exercise the REAL predicate against the
// document shapes archiving actually produces, so the bypass is provable rather than guessed.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { deriveLifecycleStatus, isArchivedEvent } from '@/lib/events/lifecycleStateMachine'
import {
  actionAvailability, isReadOnlyLifecycle,
} from '@/app/(dashboard)/dashboard/events/presentation'
import type { EventListItem } from '@/app/api/organizer/events/route'
import type { EventLifecycleStatus } from '@/types/events'

/** Minimal list item — only the fields the availability rules actually read. */
const EV = (over: { lifecycleStatus: EventLifecycleStatus }): EventListItem => ({
  draftId: 'd', status: 'draft', name: 'E', slug: null, tagline: null,
  startDate: null, endDate: null, bannerUrl: null, eventType: null, eventSubtype: null,
  campaignType: null, isFreeEvent: false, totalCapacity: null, totalRegistrations: 0,
  confirmedRevenuePaise: 0, passes: [], updatedAt: '', publishedAt: null,
  reviewStatus: null, rejectionReason: null, changesComment: null, hasPaidLicense: false,
  ...over,
})
const OPTS = { canDeleteDraft: true }

/** The route's canonical predicate, applied to one draft document. */
const inDashboardScope = (d: Record<string, unknown>) =>
  !!d.publishedAt && !isArchivedTabEvent(d)

describe('the canonical predicate over real archived-draft shapes', () => {
  it('excludes an event archived by the current lifecycle writer', () => {
    // lib/events/lifecycle.ts writes lifecycleStatus:'archived' AND status:'draft'.
    expect(inDashboardScope({
      publishedAt: 1, lifecycleStatus: 'archived', status: 'draft', archivedAt: 1,
    })).toBe(false)
  })

  it('EXCLUDES a legacy archived event that predates lifecycleStatus', () => {
    // THE BYPASS. Archiving stamps `status:'draft'` for backward compatibility. On a document
    // written before `lifecycleStatus` existed, deriveLifecycleStatus falls through to that
    // legacy field and reports 'draft' — never 'archived' — so the event passes the filter
    // while still carrying publishedAt. This is what reached Preview.
    const legacyArchived = { publishedAt: 1, status: 'draft', archivedAt: 1 }
    // deriveLifecycleStatus still cannot see it — that is the whole point.
    expect(deriveLifecycleStatus(legacyArchived)).toBe('draft')
    // isArchivedEvent honours archivedAt, so the scope predicate now excludes it.
    expect(isArchivedEvent(legacyArchived)).toBe(true)
    expect(inDashboardScope(legacyArchived)).toBe(false)
  })

  it('keeps only NON-Archived-tab states in scope', () => {
    // Superseded by RD-DASHBOARD-05: completed / cancelled / unpublished all sit under
    // the Archived tab, so they no longer contribute. Only genuinely active states remain.
    for (const ls of ['published', 'registration_closed', 'pending_review']) {
      expect(inDashboardScope({ publishedAt: 1, lifecycleStatus: ls }), ls).toBe(true)

    }
  })
  it('excludes an event that was never published', () => {
    expect(inDashboardScope({ lifecycleStatus: 'published' })).toBe(false)
  })
})

describe('the route enforces the scope at the data boundary', () => {
  const src = readFileSync(resolve(process.cwd(), 'app/api/organizer/dashboard/route.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('defines exactly one canonical event set', () => {
    expect((src.match(/const dashboardDrafts =/g) ?? []).length).toBe(1)
    expect((src.match(/const slugList =/g) ?? []).length).toBe(1)
  })

  it('slugList derives from the canonical set', () => {
    expect(src).toMatch(/dashboardDrafts\.map\(slugOfDraft\)/)
  })

  it('the recent-registration scan is scoped by the canonical slugs', () => {
    // RD-DASH-03: the canonical set is now pushed INTO the feed query rather than filtering
    // a limited read afterwards — the same rule, enforced a step earlier.
    const feed = readFileSync(resolve(process.cwd(), 'lib/dashboard/activityFeed.ts'), 'utf8')
    expect(feed).toMatch(/where\('eventSlug', 'in', scope\.dashboardSlugs\)/)
    expect(feed).toMatch(/if \(!allowed\.has\(slug\)\) continue/)
  })
})

// ─── The exact Preview case ───────────────────────────────────────────────────

describe('THE OBSERVED PREVIEW CASE', () => {
  // VANATHUKKUL NOYYAL MARATHON  → active,   confirmed 94
  // REGISTERDESK CERTIFICATE TEST – AUGUST 2026 → archived, confirmed 2, pass "free"
  const active = { publishedAt: 1, lifecycleStatus: 'published', status: 'published' }
  const archivedLegacy = { publishedAt: 1, status: 'draft', archivedAt: 1 }   // no lifecycleStatus
  const archivedModern = { publishedAt: 1, lifecycleStatus: 'archived', status: 'draft', archivedAt: 1 }

  it('only the active event is in scope, however the archive was written', () => {
    expect(inDashboardScope(active)).toBe(true)
    expect(inDashboardScope(archivedLegacy)).toBe(false)
    expect(inDashboardScope(archivedModern)).toBe(false)
  })

  it('confirmed totals come to 94, not 96', () => {
    const events = [
      { d: active,         confirmed: 94 },
      { d: archivedLegacy, confirmed: 2  },
    ]
    const confirmed = events.filter(e => inDashboardScope(e.d)).reduce((s, e) => s + e.confirmed, 0)
    expect(confirmed).toBe(94)
  })

  it('the "free" pass and the archived Event Performance row both disappear', () => {
    const events = [
      { d: active,         name: 'VANATHUKKUL NOYYAL MARATHON', passes: { m5: 94 }, names: { m5: '5 KM Marathon' } },
      { d: archivedLegacy, name: 'REGISTERDESK CERTIFICATE TEST – AUGUST 2026', passes: { free: 2 }, names: { free: 'free' } },
    ]
    const inScope = events.filter(e => inDashboardScope(e.d))

    const passLabels = inScope.flatMap(e => Object.keys(e.passes).map(id => e.names[id as keyof typeof e.names]))
    expect(passLabels).not.toContain('free')
    expect(passLabels).toContain('5 KM Marathon')

    const perfRows = inScope.map(e => e.name)
    expect(perfRows).not.toContain('REGISTERDESK CERTIFICATE TEST – AUGUST 2026')
    expect(perfRows).toEqual(['VANATHUKKUL NOYYAL MARATHON'])
  })

  it('a RESTORED event stays OUT of scope — restore lands on unpublished', () => {
    // restore sets archivedAt:null AND lifecycleStatus:'unpublished'. It is no longer
    // archived, but unpublished is still an Archived-tab state, so it stays excluded.
    const restored = { publishedAt: 1, lifecycleStatus: 'unpublished', status: 'draft', archivedAt: null }
    expect(inDashboardScope(restored)).toBe(false)
  })
})

describe('every event list in the route is archive-guarded', () => {
  const src = readFileSync(resolve(process.cwd(), 'app/api/organizer/dashboard/route.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('uses the shared predicate, not a bare lifecycle comparison', () => {
    expect(src).toMatch(/isArchivedTabEvent/)
    // The comparison that could not see a legacy archived event.
    expect(src).not.toMatch(/deriveLifecycleStatus\(d\) !== 'archived'/)
  })

  it('guards ALL THREE event lists — canonical scope, publishedDrafts, and the event cards', () => {
    // F2 · two branches: the LIVE dashboard rule (unchanged, verbatim) and, only for
    // ?scope=reporting (the Reports page), the shared reporting predicate.
    expect(src).toMatch(/const dashboardDrafts = reportingScope\s*\?\s*drafts\.filter\(d => d\.publishedAt && inReportingScope\(d, includeArchived\)\)[^\n]*\n\s*:\s*drafts\.filter\(d => d\.publishedAt && !isArchivedTabEvent\(d\)\)/)
    expect(src).toMatch(/const publishedDrafts = drafts\.filter\(d => d\.status === 'published' && !isArchivedTabEvent\(d\)\)/)
    expect(src).toMatch(/visibleStatuses\.has\(deriveLifecycleStatus\(d\)\) && !isArchivedTabEvent\(d\)/)
  })

  it('no aggregation reads the raw draft list', () => {
    const offenders = [...src.matchAll(/drafts\.(filter|reduce|forEach)\(/g)]
      .map(m => src.slice(Math.max(0, m.index - 90), m.index + 40))
      .filter(s => !/dashboardDrafts|publishedDrafts|pendingApproval|changesRequested|published:|rejected:|inReportingScope/.test(s))
    expect(offenders, offenders.join('\n---\n')).toHaveLength(0)
  })
})

// ─── The same legacy-archive blind spot on three other surfaces ───────────────
//
// The Registrations picker, the Reports picker and the Restore guard all tested archived
// state through `deriveLifecycleStatus`, which cannot report 'archived' for an event
// archived before `lifecycleStatus` existed. The two pickers filter a SERIALISED payload
// that has no `archivedAt`, so the fix belongs in the API that builds it — not in the
// clients, which have nothing to test against.

const MODERN_ARCHIVED = { publishedAt: 1, lifecycleStatus: 'archived', status: 'draft', archivedAt: 1 }
const LEGACY_ARCHIVED = { publishedAt: 1, status: 'published', archivedAt: 1 }   // no lifecycleStatus
const ACTIVE          = { publishedAt: 1, lifecycleStatus: 'published', status: 'published' }

/** What the events API now emits for `lifecycleStatus`. */
const emitted = (d: Record<string, unknown>) =>
  isArchivedEvent(d) ? 'archived' : deriveLifecycleStatus(d)

/** The picker predicate both client pages already apply, unchanged. */
const inPicker = (d: Record<string, unknown>) => {
  const ls = emitted(d)
  return d.status === 'published' && ls !== 'cancelled' && ls !== 'archived' && ls !== 'unpublished'
}

describe('registrations / reports event pickers', () => {
  it('excludes a MODERN archived event', () => {
    expect(inPicker(MODERN_ARCHIVED)).toBe(false)
  })

  it('excludes a LEGACY archived event whose status is still published', () => {
    // The dangerous shape: passes `status === 'published'`, and the old derivation reported
    // 'published' too — so nothing excluded it.
    expect(deriveLifecycleStatus(LEGACY_ARCHIVED)).toBe('published')
    expect(emitted(LEGACY_ARCHIVED)).toBe('archived')
    expect(inPicker(LEGACY_ARCHIVED)).toBe(false)
  })

  it('keeps active events available', () => {
    expect(inPicker(ACTIVE)).toBe(true)
  })

  it('keeps other non-archived lifecycle states available', () => {
    expect(inPicker({ publishedAt: 1, status: 'published', lifecycleStatus: 'registration_closed' })).toBe(true)
    expect(inPicker({ publishedAt: 1, status: 'published', lifecycleStatus: 'completed' })).toBe(true)
  })
})

describe('restore authorization', () => {
  /** The guard the restore route now applies. */
  const canRestore = (d: Record<string, unknown>) => isArchivedEvent(d)

  it('a MODERN archived event can be restored', () => {
    expect(canRestore(MODERN_ARCHIVED)).toBe(true)
  })

  it('a LEGACY archived event can be restored — it could not before', () => {
    expect(deriveLifecycleStatus(LEGACY_ARCHIVED)).not.toBe('archived')   // why it was stuck
    expect(canRestore(LEGACY_ARCHIVED)).toBe(true)
  })

  it('a non-archived event is still REFUSED — authorization is not weakened', () => {
    for (const d of [
      ACTIVE,
      { publishedAt: 1, lifecycleStatus: 'completed' },
      { publishedAt: 1, lifecycleStatus: 'cancelled' },
      { publishedAt: 1, lifecycleStatus: 'unpublished' },
      { lifecycleStatus: 'draft' },
    ]) expect(canRestore(d)).toBe(false)
  })

  it('a restored event is no longer restorable — archivedAt was cleared', () => {
    expect(canRestore({ publishedAt: 1, lifecycleStatus: 'unpublished', archivedAt: null })).toBe(false)
  })
})

describe('the three surfaces use the shared predicate, not their own', () => {
  const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

  it('the events LIST api emits an archive-accurate lifecycleStatus', () => {
    const src = read('app/api/organizer/events/route.ts')
    expect(src).toMatch(/lifecycleStatus:\s+effectiveLifecycleStatus\(d\)/)
  })

  it('the event DETAIL api does the same, so the actions panel agrees', () => {
    const src = read('app/api/organizer/events/[eventId]/route.ts')
    expect(src).toMatch(/lifecycleStatus:\s+isArchivedEvent\(d\) \? 'archived' : deriveLifecycleStatus\(d\)/)
  })

  it('restore gates on isArchivedEvent', () => {
    const src = read('app/api/organizer/events/[eventId]/restore/route.ts')
    expect(src).toMatch(/if \(!isArchivedEvent\(draftSnap\.data\(\) as Record<string, unknown>\)\)/)
    expect(src).not.toMatch(/deriveLifecycleStatus\([^)]*\) !== 'archived'/)
  })

  it('permanent delete gates on the same predicate — no UI/server disagreement', () => {
    // The list now reports legacy archived events correctly, so the Delete Permanently
    // affordance appears for them; the server must accept what the UI offers.
    const src = read('app/api/organizer/events/[eventId]/route.ts')
    expect(src).toMatch(/if \(!isArchivedEvent\(draft\)\)/)
  })

  it('nobody defines a second archived predicate', () => {
    for (const p of [
      'app/api/organizer/events/route.ts',
      'app/api/organizer/events/[eventId]/route.ts',
      'app/api/organizer/events/[eventId]/restore/route.ts',
    ]) {
      const code = read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(code, p).not.toMatch(/archivedAt\s*!=\s*null|archivedAt\s*!==\s*null/)
    }
  })
})

// ─── RD-DASHBOARD-05 · the Archived TAB is the dashboard boundary ─────────────
//
// THE PREVIEW DEFECT THIS PINS. Two events sat under the Events "Archived" tab yet still fed
// Pass Distribution ("free = 2") and Event Performance. Neither was `archived`: the Archived
// tab groups FOUR terminal states, and both events were `unpublished`. Every archived-only
// rule therefore correctly evaluated false for them.
//
// The invariant was: eventInListingTab(e,'archived') ⇒ contributes nothing to the dashboard.
// RD-EVENTS-TABS-02 split that tab (Completed / Cancelled / Archived; unpublished → Drafts) but
// did NOT change the dashboard scope: the same four states stay excluded, now named explicitly
// in DASHBOARD_EXCLUDED_LIFECYCLES (lib/events/listingTabs.ts) instead of borrowed from a tab.

import {
  eventInListingTab, isArchivedTabEvent, effectiveLifecycleStatus, DASHBOARD_EXCLUDED_LIFECYCLES,
} from '@/lib/events/listingTabs'
import type { EventLifecycleStatus } from '@/types/events'

const draft = (ls: EventLifecycleStatus, extra: Record<string, unknown> = {}) =>
  ({ publishedAt: 1, lifecycleStatus: ls, ...extra })

/** The route's canonical scope predicate. */
const inDashboard = (d: Record<string, unknown>) => !!d.publishedAt && !isArchivedTabEvent(d)

describe('the state matrix — the dashboard scope (unchanged by the tab split)', () => {
  const EXCLUDED: EventLifecycleStatus[] = ['archived', 'unpublished', 'completed', 'cancelled']
  const INCLUDED: EventLifecycleStatus[] = ['published', 'registration_closed', 'pending_review']

  it.each(EXCLUDED)('%s is EXCLUDED from the dashboard', (ls) => {
    expect(DASHBOARD_EXCLUDED_LIFECYCLES.has(ls)).toBe(true)
    expect(inDashboard(draft(ls))).toBe(false)
    // …but only a genuinely archived event is under the Archived TAB now.
    expect(eventInListingTab(ls, 'archived')).toBe(ls === 'archived')
  })

  it.each(INCLUDED)('%s is NOT in the Archived tab and stays INCLUDED', (ls) => {
    expect(eventInListingTab(ls, 'archived')).toBe(false)
    expect(inDashboard(draft(ls))).toBe(true)
  })

  it('the invariant holds for EVERY lifecycle state, not only the listed ones', () => {
    const all: EventLifecycleStatus[] = [
      'draft', 'pending_review', 'changes_requested', 'published',
      'registration_closed', 'completed', 'cancelled', 'archived', 'unpublished',
    ]
    for (const ls of all) {
      expect(inDashboard(draft(ls)), ls).toBe(!DASHBOARD_EXCLUDED_LIFECYCLES.has(ls))
    }
    // Exactly the four pre-split states — the tab redesign must not widen or narrow the scope.
    expect([...DASHBOARD_EXCLUDED_LIFECYCLES].sort()).toEqual(['archived', 'cancelled', 'completed', 'unpublished'])
  })

  it('a legacy archived doc with no lifecycleStatus is still excluded', () => {
    const legacy = { publishedAt: 1, status: 'draft', archivedAt: 1 }
    expect(effectiveLifecycleStatus(legacy)).toBe('archived')
    expect(inDashboard(legacy)).toBe(false)
  })
})

describe('THE OBSERVED PREVIEW CASE — two unpublished events', () => {
  const live   = draft('published')
  const unpub2 = draft('unpublished')   // carried 2 confirmed, pass "free"
  const unpub0 = draft('unpublished')   // carried 0

  it('the Archived-tab events contribute nothing; the live event does', () => {
    expect(inDashboard(live)).toBe(true)
    expect(inDashboard(unpub2)).toBe(false)
    expect(inDashboard(unpub0)).toBe(false)
  })

  it('registrations, revenue, pass distribution and event performance all exclude them', () => {
    const events = [
      { d: live,   name: 'VANATHUKKUL NOYYAL MARATHON', confirmed: 94, revenue: 470000, passes: ['5 KM Marathon'] },
      { d: unpub2, name: 'REGISTERDESK CERTIFICATE TEST', confirmed: 2, revenue: 0, passes: ['free'] },
      { d: unpub0, name: 'REGISTERDESK CERTIFICATE TEST', confirmed: 0, revenue: 0, passes: [] },
    ]
    const scoped = events.filter(e => inDashboard(e.d))

    expect(scoped.reduce((s, e) => s + e.confirmed, 0)).toBe(94)
    expect(scoped.reduce((s, e) => s + e.revenue, 0)).toBe(470000)
    expect(scoped.flatMap(e => e.passes)).toEqual(['5 KM Marathon'])
    expect(scoped.map(e => e.name)).toEqual(['VANATHUKKUL NOYYAL MARATHON'])
  })

  it('their registrations cannot enter trends or the activity feed', () => {
    // Both derive from recentRegs, filtered by dashboardSlugs — built from the same scope.
    const slugs = new Set(['live-slug'])
    const rows  = [{ eventSlug: 'live-slug' }, { eventSlug: 'unpub-a' }, { eventSlug: 'unpub-b' }]
    expect(rows.filter(r => slugs.has(r.eventSlug))).toHaveLength(1)
  })
})

describe('Events UI semantics are unchanged by the dashboard fix', () => {
  // RD-EVENT-02 · These rules did not change; they MOVED. The events landing page split
  // its presentation decisions out of EventsClient.tsx into a pure module, so the same
  // three guarantees are now asserted by CALLING them rather than by pattern-matching the
  // component source — a strictly stronger check of the identical behaviour.
  const card = readFileSync(resolve(process.cwd(), 'app/(dashboard)/dashboard/events/EventCard.tsx'), 'utf8')

  it('unpublished stays EDITABLE — isReadOnly does not include it', () => {
    expect(isReadOnlyLifecycle('unpublished')).toBe(false)
    expect(isReadOnlyLifecycle('archived')).toBe(true)
    expect(isReadOnlyLifecycle('completed')).toBe(true)
    expect(isReadOnlyLifecycle('cancelled')).toBe(true)
    expect(actionAvailability(EV({ lifecycleStatus: 'unpublished' }), OPTS).edit).toBe(true)
  })

  it('unpublished does NOT show Delete Permanently', () => {
    // Still gated on the GENUINE archived state, never on tab membership.
    expect(actionAvailability(EV({ lifecycleStatus: 'unpublished' }), OPTS).deleteForever).toBe(false)
    expect(actionAvailability(EV({ lifecycleStatus: 'completed' }), OPTS).deleteForever).toBe(false)
    expect(actionAvailability(EV({ lifecycleStatus: 'cancelled' }), OPTS).deleteForever).toBe(false)
  })

  it('genuine archived events still show it', () => {
    expect(actionAvailability(EV({ lifecycleStatus: 'archived' }), OPTS).deleteForever).toBe(true)
    expect(card).toMatch(/avail\.deleteForever/)
    expect(card).toMatch(/Delete permanently/)
  })
})

describe('deletion and restore still key on the GENUINE archived state', () => {
  const read2 = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

  it('permanent delete gates on isArchivedEvent, not tab membership', () => {
    const src = read2('app/api/organizer/events/[eventId]/route.ts')
    expect(src).toMatch(/if \(!isArchivedEvent\(draft\)\)/)
    expect(src).not.toMatch(/isArchivedTabEvent/)
  })

  it('restore gates on isArchivedEvent', () => {
    const src = read2('app/api/organizer/events/[eventId]/restore/route.ts')
    expect(src).toMatch(/if \(!isArchivedEvent\(/)
    expect(src).not.toMatch(/isArchivedTabEvent/)
  })

  it('the two predicates remain distinct concepts in distinct modules', () => {
    expect(read2('lib/events/listingTabs.ts')).toMatch(/export function isArchivedTabEvent/)
    expect(read2('lib/events/lifecycleStateMachine.ts')).toMatch(/export function isArchivedEvent/)
  })
})

describe('the dashboard applies the scope once, at the data boundary', () => {
  const src = readFileSync(resolve(process.cwd(), 'app/api/organizer/dashboard/route.ts'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('all three event lists use the canonical predicate', () => {
    // F2 · two branches: the LIVE dashboard rule (unchanged, verbatim) and, only for
    // ?scope=reporting (the Reports page), the shared reporting predicate.
    expect(src).toMatch(/const dashboardDrafts = reportingScope\s*\?\s*drafts\.filter\(d => d\.publishedAt && inReportingScope\(d, includeArchived\)\)[^\n]*\n\s*:\s*drafts\.filter\(d => d\.publishedAt && !isArchivedTabEvent\(d\)\)/)
    expect(src).toMatch(/const publishedDrafts = drafts\.filter\(d => d\.status === 'published' && !isArchivedTabEvent\(d\)\)/)
    expect(src).toMatch(/visibleStatuses\.has\(deriveLifecycleStatus\(d\)\) && !isArchivedTabEvent\(d\)/)
  })

  it('the dashboard no longer uses the DELETION predicate for scope', () => {
    expect(src).not.toMatch(/isArchivedEvent\(d\)/)
  })

  it('no aggregation reads the unscoped draft list', () => {
    const offenders = [...src.matchAll(/drafts\.(filter|reduce|forEach)\(/g)]
      .map(m => src.slice(Math.max(0, m.index - 90), m.index + 40))
      .filter(s => !/dashboardDrafts|publishedDrafts|pendingApproval|changesRequested|published:|rejected:|inReportingScope/.test(s))
    expect(offenders, offenders.join('\n---\n')).toHaveLength(0)
  })

  it('alerts and communication cost derive from the scoped list', () => {
    expect(src).toMatch(/const communicationCostPaise = dashboardDrafts\.reduce\(/)
    // RD-DASHBOARD-05: the alert loops walk `lookupDrafts` — `dashboardDrafts` plus the
    // DELIBERATELY SELECTED event, which may be filed under Archived. That addition is the
    // point: an operator reviewing a finished race gets that event's own alerts, and the
    // merge step filters the list to the selected event anyway. It still never walks the
    // raw `drafts` array, which is what this suite exists to prevent.
    expect(src).toMatch(/lookupDrafts\.forEach\(/)
  })

  it('the lookup set widens ONLY for the explicitly selected event', () => {
    // One event, named by the caller's own selection — not a relaxation of the archive
    // rule for everything. `slugList` (the workspace aggregate set) is untouched, so an
    // archived event still contributes nothing to a workspace total.
    // RD-DASHBOARD-06: also widens for an UNPUBLISHED selection (`selectedSlug === null`),
    // because the Event Selector lists drafts and a selected draft must describe itself.
    expect(src).toMatch(/const lookupDrafts\s+= selectedDraft && \(selectedSlug === null \|\| !dashboardSlugs\.has\(selectedSlug\)\)/)
    expect(src).toMatch(/const slugList = Array\.from\(new Set\(\s*\n?\s*dashboardDrafts\.map/)
  })
})
