// RD-EVENT-04 · Event Setup Center — the authoritative readiness model.
//
// ═══ THE DEFECT THIS EXISTS TO CLOSE ═════════════════════════════════════════
// The Setup registry derived every card's status from the draft with its own rules,
// entirely independently of `evaluatePublishRequirements` — the evaluator the publish
// flow actually gates on. The two disagreed, so a card could read "Ready" for an event
// the platform would refuse to publish, and one publish blocker (`event_organizer`)
// had no card at all: an organizer could see a wall of green and still be unable to go
// live, with nothing on screen explaining why.
//
// Readiness is now sourced from ONE place: `publishChecks` on the event payload, which
// is that same evaluator's roll-call. This module maps checks onto the registry's cards
// and decides precedence; it re-derives no requirement and invents none.
//
// Pure — no React, no Firebase, no DOM.

import type { EventDetailResponse, EventPublishCheck } from '@/app/api/organizer/events/[eventId]/route'
import type { FeatureFlagsConfig } from '@/lib/config/businessConfig'
import type { TeamPermission } from '@/lib/team/types'

// ─── States ───────────────────────────────────────────────────────────────────

/**
 * Ordered by urgency. `blocked` outranks everything because it is the only state that
 * stops the event going live.
 */
export type ItemState =
  | 'blocked'        // an unmet CRITICAL publish requirement — publishing is refused
  | 'attention'      // an unmet warning, or a real configuration gap
  | 'ready'          // authoritatively satisfied
  | 'optional'       // suggestion-tier, or a genuinely optional capability, not set
  | 'unavailable'    // a signal this card needs could not be read
  | 'not_applicable' // switched off for this workspace, or meaningless for this event

export const STATE_RANK: Record<ItemState, number> = {
  blocked: 0, attention: 1, unavailable: 2, ready: 3, optional: 4, not_applicable: 5,
}

/** Human label. Status must be readable without colour, so every state has words. */
export const STATE_LABEL: Record<ItemState, string> = {
  blocked:        'Required',
  attention:      'Needs attention',
  ready:          'Ready',
  optional:       'Optional',
  unavailable:    'Unavailable',
  not_applicable: 'Not applicable',
}

/** Tone from the shared accent scale — never a raw hue. */
export const STATE_TONE: Record<ItemState, 'critical' | 'pending' | 'verify' | 'neutral'> = {
  blocked:        'critical',
  attention:      'pending',
  ready:          'verify',
  optional:       'neutral',
  unavailable:    'neutral',
  not_applicable: 'neutral',
}

// ─── Readiness summary ────────────────────────────────────────────────────────

export interface Readiness {
  /** True only when every CRITICAL check passes. */
  canPublish: boolean
  /** Null when `publishChecks` is absent — status could not be determined. */
  known:      boolean
  criticalTotal:  number
  criticalPassed: number
  warningOpen:    number
  /** Unmet critical checks, in evaluator order. */
  blockers: EventPublishCheck[]
  /** Unmet warnings — worth fixing, never publish-blocking. */
  warnings: EventPublishCheck[]
  /** Headline sentence. Never claims readiness from an unknown state. */
  headline: string
}

export function readiness(event: EventDetailResponse): Readiness {
  const checks = event.publishChecks

  if (!checks || checks.length === 0) {
    // Unknown is NOT ready. Saying "ready to publish" because a check could not run is
    // exactly the failure mode this page exists to prevent.
    return {
      canPublish: false, known: false,
      criticalTotal: 0, criticalPassed: 0, warningOpen: 0,
      blockers: [], warnings: [],
      headline: "Setup status couldn't be checked.",
    }
  }

  const critical  = checks.filter(c => c.severity === 'critical')
  const blockers  = critical.filter(c => !c.passed)
  const warnings  = checks.filter(c => c.severity === 'warning' && !c.passed)
  const canPublish = blockers.length === 0

  return {
    canPublish, known: true,
    criticalTotal:  critical.length,
    criticalPassed: critical.length - blockers.length,
    warningOpen:    warnings.length,
    blockers, warnings,
    headline: canPublish
      ? (warnings.length > 0
          ? 'Everything required for publishing is ready.'
          : 'Everything required for publishing is ready.')
      : `${blockers.length} ${blockers.length === 1 ? 'item blocks' : 'items block'} publishing.`,
  }
}

// ─── Item model ───────────────────────────────────────────────────────────────

// RD-SETUP-05 · the configuration sections. A–F follow what the event editor holds; operations and
// workspace tools follow. A section with no item for this event is not rendered (an event type
// never has to show a section that does not apply to it).
export type SetupSection =
  | 'information' | 'schedule' | 'registration' | 'passes' | 'media' | 'details'
  | 'operations' | 'advanced'

export const SECTION_ORDER: { key: SetupSection; label: string; blurb: string }[] = [
  { key: 'information',  label: 'Event information',        blurb: 'What the event is, who runs it and who can find it.' },
  { key: 'schedule',     label: 'Schedule & venue',         blurb: 'When and where it happens.' },
  { key: 'registration', label: 'Registration',             blurb: 'How attendees sign up, and how many can.' },
  { key: 'passes',       label: 'Passes & pricing',         blurb: 'Tickets, prices and discounts.' },
  { key: 'media',        label: 'Media & branding',         blurb: 'Images, gallery and your public page.' },
  { key: 'details',      label: 'Agenda & event details',   blurb: 'People, sponsors, sessions and details specific to this event type.' },
  { key: 'operations',   label: 'Operations',               blurb: 'Running the event and following up.' },
  { key: 'advanced',     label: 'Workspace & advanced',     blurb: 'Workspace-level and optional capabilities.' },
]

export interface ItemLink { label: string; href: string; external?: boolean }

export interface ResolvedItem {
  key:      string
  label:    string
  section:  SetupSection
  state:    ItemState
  /** One line: the current VALUE where there is one, else why the state is what it is. */
  summary:  string
  /** Set when this item maps to a publish requirement, so the UI can deep-link a fix. */
  checkId?: string
  /** The primary action — for event content, ALWAYS the event editor (lib/eventSetup/editorLinks). */
  action?:  ItemLink
  /** RD-SETUP-05 · a secondary destination (e.g. the Passes tab's sales view beside "Edit passes"). */
  secondary?: ItemLink
}

// ─── Setup header (lifecycle-aware) ───────────────────────────────────────────
//
// RD-SETUP-05 · `readiness()` above talks only about PUBLISHING. On a live event it still said
// "2 items block publishing" — the items no longer block anything (publishChecksApply), and the
// event's moderation state (in review, changes requested) was not shown at all, so configuration
// and approval read as one thing. `readiness()` is unchanged (the Command Center and the event home
// use it); the Setup page's headline comes from here, from the same counts.

export interface SetupStatus {
  tone:     'ready' | 'blocked' | 'review' | 'changes' | 'locked' | 'unknown'
  headline: string
  detail:   string
}

export function setupStatus(event: EventDetailResponse, locked: string | null): SetupStatus {
  const r = readiness(event)
  const tally = r.known
    ? `${r.criticalPassed} of ${r.criticalTotal} required checks ready${r.warningOpen > 0 ? ` · ${r.warningOpen} recommended ${r.warningOpen === 1 ? 'item' : 'items'} open` : ''}`
    : 'Some setup checks could not be run, so readiness is unknown. Nothing here is claimed as ready.'
  if (locked) return { tone: 'locked', headline: locked, detail: 'Its configuration is shown for reference.' }
  switch (event.lifecycleStatus) {
    case 'pending_review':
      return { tone: 'review', headline: 'Submitted — awaiting review.',
        detail: `Approval is a separate step from setup. Changes you make in the editor now stay in your draft and are not part of this review. ${tally}` }
    case 'changes_requested':
      return { tone: 'changes', headline: 'The reviewer requested changes.',
        detail: event.changesComment ? `“${event.changesComment}” · ${tally}` : tally }
    case 'published':
    case 'registration_closed':
      return { tone: 'ready', headline: event.lifecycleStatus === 'published' ? 'Your event is live.' : 'Your event is live · registrations are closed.',
        detail: r.known
          ? (r.blockers.length + r.warningOpen > 0
              ? `${r.blockers.length + r.warningOpen} recommended ${r.blockers.length + r.warningOpen === 1 ? 'improvement' : 'improvements'} below — none blocks the live event.`
              : 'Everything the platform checks is configured.')
          : tally }
    default:
      if (!r.known) return { tone: 'unknown', headline: r.headline, detail: tally }
      return { tone: r.canPublish ? 'ready' : 'blocked', headline: r.headline, detail: tally }
  }
}

// ─── Gating ───────────────────────────────────────────────────────────────────

export interface GateContext {
  flags: FeatureFlagsConfig
  has:   (p: TeamPermission) => boolean
}

/**
 * Feature flag and permission for each card, mirroring what the routes already enforce.
 *
 * Setup applied NEITHER before: a workspace with certificates switched off still saw a
 * Certificates card with a live "Configure" button, and a member without `broadcasts`
 * saw Communications. UI gating is not security — every route re-checks server-side —
 * but offering a door that slams is its own defect.
 */
interface Gate { flag?: keyof FeatureFlagsConfig; permission?: TeamPermission }

export const ITEM_GATES: Record<string, Gate> = {
  registrations:  { permission: 'registrations' },
  passes:         { permission: 'events' },
  coupons:        { flag: 'coupons', permission: 'events' },
  waitlist:       { permission: 'registrations' },
  checkin:        { permission: 'checkin' },
  identifiers:    { permission: 'participants' },
  communications: { flag: 'broadcast', permission: 'broadcasts' },
  certificates:   { flag: 'certificates', permission: 'certificates' },
  media:          { permission: 'events' },
  print_assets:   { permission: 'certificates' },   // RD-PRINT-P0 — matches the print APIs
  donations:      { flag: 'donations' },
  custom_domain:  { flag: 'customDomains' },
  white_label:    { flag: 'whiteLabel' },
  api_access:     { flag: 'publicApi' },
  reports:        {},
}

/** `not_applicable` when the workspace has the feature off or the member lacks the permission. */
export function gateState(key: string, gate: GateContext): ItemState | null {
  const g = ITEM_GATES[key]
  if (!g) return null
  if (g.flag && !gate.flags[g.flag]) return 'not_applicable'
  if (g.permission && !gate.has(g.permission)) return 'not_applicable'
  return null
}

// ─── Lifecycle ────────────────────────────────────────────────────────────────

const LIVE_LIKE = new Set(['published', 'registration_closed', 'completed'])

/** Has this event ever gone live? Drives whether operational tooling is usable yet. */
export function isLive(event: EventDetailResponse): boolean {
  return LIVE_LIKE.has(event.lifecycleStatus)
}

/**
 * Configuration is locked once an event is cancelled or archived — the backend refuses
 * lifecycle-changing writes in those states, so offering edit actions would be a lie.
 * `completed` is deliberately NOT locked: reports, certificates and exports stay useful.
 */
export function isLocked(event: EventDetailResponse): boolean {
  return event.lifecycleStatus === 'cancelled' || event.lifecycleStatus === 'archived'
}

/**
 * Publish requirements only matter while the event can still be published. Telling the
 * organizer of a completed event that its description is thin is noise, not readiness.
 */
export function publishChecksApply(event: EventDetailResponse): boolean {
  return event.lifecycleStatus === 'draft'
    || event.lifecycleStatus === 'pending_review'
    || event.lifecycleStatus === 'changes_requested'
    || event.lifecycleStatus === 'unpublished'
}
