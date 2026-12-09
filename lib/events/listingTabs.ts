// Shared, PURE My-Events listing-tab mapping — NO Firebase import, safe on client AND server.
//
// RD-EVENTS-01 Phase 2 (H2): the organizer Events LISTING groups events into tabs by
// lifecycle. This mapping is the SINGLE source of truth for that grouping — the listing
// API (app/api/organizer/events) filters by it server-side (authoritative, over the whole
// organizer dataset), the counts API (app/api/organizer/events/counts) totals by it, and the
// client (EventsClient) labels the same tabs. Keeping it here prevents a second, divergent
// client-only filter. (Distinct from lib/events/eventTabs.ts, which lists the per-event
// MANAGE tabs — a different concept.)
//
// RD-EVENTS-TABS-02 (2026-11-11) — seven MUTUALLY EXCLUSIVE tabs replace the overlapping
// Active/Published pair and the catch-all Archived bucket. Every event is in exactly ONE
// primary tab, decided by its authoritative lifecycle status (effectiveLifecycleStatus):
//
//   Published       : published | registration_closed      (live — upcoming or ongoing)
//   Drafts          : draft | unpublished                   (not live, editable)
//   Action Required : pending_review | changes_requested    (in the review workflow)
//   Completed       : completed                             (marked complete by the organizer)
//   Cancelled       : cancelled                             (incl. RD-REVIEW-02 review closures)
//   Archived        : archived                              (manually archived — ONLY this)
//   All             : the union — no filter
//
// Owner decisions (2026-11-11): pending_review → Action Required, unpublished → Drafts,
// registration_closed → Published. No tab is decided by the calendar: a published event whose
// date has passed stays Published until the organizer marks it Completed, because the
// lifecycle (not the date) is the authority — nothing in the state machine auto-completes.

import type { EventLifecycleStatus } from '@/types/events'
import { deriveLifecycleStatus, isArchivedEvent } from './lifecycleStateMachine'

/** The organizer-facing tabs, in display order. 'all' is the union and the default. */
export type EventListingTabKey =
  | 'all' | 'published' | 'drafts' | 'action_required' | 'completed' | 'cancelled' | 'archived'

/** A tab an event can actually belong to (every key except the 'all' union). */
export type EventPrimaryTabKey = Exclude<EventListingTabKey, 'all'>

export const EVENT_LISTING_TAB_KEYS: readonly EventListingTabKey[] =
  ['all', 'published', 'drafts', 'action_required', 'completed', 'cancelled', 'archived']

export const EVENT_PRIMARY_TAB_KEYS: readonly EventPrimaryTabKey[] =
  ['published', 'drafts', 'action_required', 'completed', 'cancelled', 'archived']

/**
 * API-only filter keys: the tabs plus `active`, which is NOT a tab any more. It survives for the
 * Team settings staff-event picker (`?tab=active`, RD-STAFF-EVENTS-01), which lists the events
 * still in flight — published | registration_closed | pending_review — exactly as before.
 */
export type EventListingFilterKey = EventListingTabKey | 'active'

const ACTIVE_FILTER: ReadonlySet<EventLifecycleStatus> = new Set(['published', 'registration_closed', 'pending_review'])

/** Narrow an untrusted query-param string to a UI tab key (else null). `active` is NOT a tab. */
export function parseListingTab(value: string | null | undefined): EventListingTabKey | null {
  return value && (EVENT_LISTING_TAB_KEYS as readonly string[]).includes(value)
    ? (value as EventListingTabKey)
    : null
}

/** Narrow an untrusted API query param to a filter key (tabs + legacy `active`); null = no filter. */
export function parseListingFilter(value: string | null | undefined): EventListingFilterKey | null {
  if (value === 'active') return 'active'
  return parseListingTab(value)
}

/** The ONE primary tab of a lifecycle status. Exhaustive — an unknown value falls to Drafts. */
export function listingTabForEvent(ls: EventLifecycleStatus): EventPrimaryTabKey {
  switch (ls) {
    case 'published':
    case 'registration_closed':  return 'published'
    case 'pending_review':
    case 'changes_requested':    return 'action_required'   // RD-REVIEW-03 — never a plain draft
    case 'completed':            return 'completed'
    case 'cancelled':            return 'cancelled'
    case 'archived':             return 'archived'
    // A taken-offline event is private and editable, and returns through republish → review.
    case 'unpublished':
    case 'draft':                return 'drafts'
    default:                     return 'drafts'
  }
}

/** True when an event (by lifecycle) matches the given filter. null / 'all' ⇒ no filter. */
export function eventInListingTab(ls: EventLifecycleStatus, tab: EventListingFilterKey | null): boolean {
  if (tab === null || tab === 'all') return true
  if (tab === 'active') return ACTIVE_FILTER.has(ls)
  return listingTabForEvent(ls) === tab
}

/**
 * The lifecycle status a raw event-draft document should be treated as.
 *
 * `deriveLifecycleStatus` alone cannot report 'archived' for an event archived before
 * `lifecycleStatus` existed — archiving also writes the legacy `status: 'draft'`, so the
 * derivation returns that instead. Consulting `isArchivedEvent` first closes that gap, and
 * doing it in ONE place keeps the tab filter, the counts, the serialized payload and the
 * dashboard scope reading the same value.
 */
export function effectiveLifecycleStatus(d: Record<string, unknown>): EventLifecycleStatus {
  return isArchivedEvent(d) ? 'archived' : deriveLifecycleStatus(d)
}

/** The primary tab of an event DOCUMENT (see effectiveLifecycleStatus). */
export function listingTabForDoc(d: Record<string, unknown>): EventPrimaryTabKey {
  return listingTabForEvent(effectiveLifecycleStatus(d))
}

/** True when an event document matches the given filter. null / 'all' ⇒ no filter. */
export function eventDocInListingTab(d: Record<string, unknown>, tab: EventListingFilterKey | null): boolean {
  return eventInListingTab(effectiveLifecycleStatus(d), tab)
}

// ─── Search (RD-EVENTS-01 Phase 2 / H2) ───────────────────────────────────────
//
// The server-authoritative search predicate, shared by the list and the counts so a search
// total can never disagree with the results it totals. Lowercase substring over the
// searchable fields that ALREADY exist on an event draft — title, slug, organizer name and
// venue. `LISTING_SEARCH_FIELDS` is the projection the counts scan reads; it must name every
// path the predicate touches.

export const LISTING_SEARCH_FIELDS = [
  'eventDetails.info.name', 'eventDetails.seo.urlSlug', 'eventDetails.organizer.name',
  'eventDetails.venue.physical.name', 'eventDetails.venue.physical.city', 'eventDetails.venue.physical.addressLine1',
] as const

/** Fields the tab classification reads (deriveLifecycleStatus + isArchivedEvent). */
export const LISTING_TAB_FIELDS = ['lifecycleStatus', 'status', 'archivedAt'] as const

/** Normalise a raw search box value the way the API does. */
export function normalizeListingSearch(raw: string | null | undefined): string {
  return (raw ?? '').trim().toLowerCase()
}

export function draftMatchesSearch(d: Record<string, unknown>, term: string): boolean {
  if (!term) return true
  const details = (d.eventDetails as Record<string, unknown>) ?? {}
  const info    = (details.info      as Record<string, unknown>) ?? {}
  const seo     = (details.seo       as Record<string, unknown>) ?? {}
  const org     = (details.organizer as Record<string, unknown>) ?? {}
  const venue   = (details.venue     as Record<string, unknown>) ?? {}
  const phys    = (venue.physical    as Record<string, unknown>) ?? {}
  const hay = [info.name, seo.urlSlug, org.name, phys.name, phys.city, phys.addressLine1]
    .filter((v): v is string => typeof v === 'string')
    .join(' ')
    .toLowerCase()
  return hay.includes(term)
}

// ─── Counts ───────────────────────────────────────────────────────────────────

export type EventListingCounts = Record<EventListingTabKey, number>

export function emptyListingCounts(): EventListingCounts {
  return { all: 0, published: 0, drafts: 0, action_required: 0, completed: 0, cancelled: 0, archived: 0 }
}

/**
 * Add one event document to a counts tally. Uses `listingTabForDoc` — the SAME classification
 * the list filter applies — so a tab's badge and its result set agree by construction.
 * `all` is the union: incremented once per document, and always equal to the sum of the six
 * primary tabs (mutual exclusivity).
 */
export function tallyListingDoc(counts: EventListingCounts, d: Record<string, unknown>): void {
  counts.all += 1
  counts[listingTabForDoc(d)] += 1
}

// ─── Dashboard exclusion (RD-DASHBOARD-05) ────────────────────────────────────
//
// THE INVARIANT THIS ESTABLISHES:
//
//     isArchivedTabEvent(event) === true
//         ⇒  the event contributes NOTHING to organizer dashboard analytics
//
// HISTORY: until RD-EVENTS-TABS-02 this was literally "shown under the Archived tab", because
// that tab bucketed all four inactive states. The tabs now separate them (Completed, Cancelled,
// Archived; unpublished → Drafts), but the DASHBOARD SCOPE did not change: the same four states
// stay excluded. The set is therefore stated explicitly here rather than derived from a tab, and
// the name is kept so every dashboard reader (and its pinned tests) is untouched.
//
// NOTE the deliberate distinction from `isArchivedEvent`: that predicate means the genuine,
// permanent `archived` state and gates permanent DELETION. This one gates dashboard VISIBILITY.
// An unpublished event is excluded from the dashboard but must stay editable, restorable and
// NOT permanently deletable.

export const DASHBOARD_EXCLUDED_LIFECYCLES: ReadonlySet<EventLifecycleStatus> =
  new Set(['completed', 'cancelled', 'archived', 'unpublished'])

/** True when this event is excluded from organizer dashboard analytics (see above). */
export function isArchivedTabEvent(d: Record<string, unknown>): boolean {
  return DASHBOARD_EXCLUDED_LIFECYCLES.has(effectiveLifecycleStatus(d))
}

// ─── F2 · the REPORTING scope (Reports page only) ─────────────────────────────
//
// Reports answers "what did my events do", so finished, cancelled and unpublished events
// still count. Only the genuine archived state is left out by default (the Reports toggle
// brings it back). Uses `effectiveLifecycleStatus`, so an event archived before
// `lifecycleStatus` existed is recognised exactly as the listing tabs recognise it.
// The live dashboard keeps `isArchivedTabEvent`; nothing above changes.

/** True when this event belongs in the Reports workspace set. */
export function inReportingScope(d: Record<string, unknown>, includeArchived: boolean): boolean {
  return includeArchived || effectiveLifecycleStatus(d) !== 'archived'
}
