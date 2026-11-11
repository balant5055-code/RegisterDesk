// RD-EVENT-04 · Event Setup Center — the item resolver.
//
// One pure function per capability, mapping real signals to a state. The rules:
//
//   1. Anything that maps to a publish requirement takes its state from
//      `publishChecks` — the evaluator the publish flow gates on. Never re-derived.
//   2. Anything gated by a feature flag or permission resolves to `not_applicable`
//      before any other consideration.
//   3. A signal that could not be read is `unavailable`. Never `ready`, never zero.
//   4. Optional capabilities that are simply unset are `optional`, never
//      "needs attention" — an event with no coupons is not a broken event.
//
// RD-SETUP-05 · Setup is a configuration and readiness CENTER, not an editor:
//
//   5. Every action that changes event CONTENT opens the existing event wizard at its section
//      (`ctx.editor(section)` → lib/eventSetup/editorLinks.ts → the Phase 4 deep link). No field,
//      save path or business rule lives here. When the wizard has no editor for something (the
//      gallery, a custom event's sponsors) the existing editor elsewhere is linked and the gap is
//      documented — a parallel editor is never created.
//   6. Items that report data with no publish requirement behind them (people, sponsors, gallery,
//      capacity) show what is STORED: `ready` when present, `optional` when absent. They invent no
//      requirement and change nothing about publishing.
//   7. An item that does not apply to the event type returns null and is not rendered.
//
// Pure — no React, no Firebase, no DOM.

import { eventHasWaitlist } from '@/lib/events/eventCapabilities'
import { featuredPeopleRole, PEOPLE_ROLE_FIELD, type PeopleRole } from '@/lib/events/eventPeople'
import type { EditorSection } from '@/lib/events/editorPath'
import type { EventDetailResponse, EventPublishCheck } from '@/app/api/organizer/events/[eventId]/route'
import {
  gateState, isLive, publishChecksApply,
  type GateContext, type ItemLink, type ItemState, type ResolvedItem, type SetupSection,
} from './readiness'

/** Signals fetched alongside the event. `'unavailable'` is a first-class value. */
export type Signal<T> = T | 'unavailable'

export interface SetupSignals {
  certificates: Signal<{ generated: number; pending: number }>
  identifiers:  Signal<{ configured: boolean }>
  sessions:     Signal<{ count: number }>
  coupons:      Signal<{ count: number }>
  waitlist:     Signal<{ count: number }>
}

export const UNRESOLVED_SIGNALS: SetupSignals = {
  certificates: 'unavailable', identifiers: 'unavailable', sessions: 'unavailable',
  coupons: 'unavailable', waitlist: 'unavailable',
}

export interface ItemContext {
  event:   EventDetailResponse
  signals: SetupSignals
  gate:    GateContext
  /** `/dashboard/events/{id}` — every destination is built from this. */
  eventHref: string
  /** `?tab=` links into the existing event workspace. */
  tab: (key: string) => string
  /** `?eventId=` links into standalone modules. */
  scoped: (path: string) => string
  /**
   * RD-SETUP-05 · the event editor at a section, or null when the wizard has no such editor for
   * this event or its content is locked (lib/eventSetup/editorLinks.ts `editorHref`).
   * Optional for backward compatibility: absent ⇒ no editor links are offered.
   */
  editor?: (section: EditorSection) => string | null
  /** RD-SETUP-05 · the event-specific tab's title for this type ("Awards Details"), or null. */
  typeTabTitle?: string | null
}

const n = (v: number) => v.toLocaleString('en-IN')

/** An editor action, or undefined when the editor offers no such section for this event. */
function edit(ctx: ItemContext, section: EditorSection, label: string): ItemLink | undefined {
  const href = ctx.editor?.(section) ?? null
  return href ? { label, href } : undefined
}

// ─── Publish-requirement-backed items ─────────────────────────────────────────

/**
 * Resolve a card whose readiness IS a publish requirement.
 *
 * The check's own `passed` and `severity` decide the state, so this card and the
 * publish button can never disagree. When the requirement no longer applies (the event
 * is already live), a passed check stays `ready` and a failed one drops to `optional` —
 * it is real feedback, but it no longer blocks anything.
 */
function fromCheck(
  ctx: ItemContext, checkId: string, fallback: ItemState = 'unavailable',
): { state: ItemState; check?: EventPublishCheck } {
  const check = ctx.event.publishChecks?.find(c => c.id === checkId)
  if (!check) return { state: fallback }
  if (check.passed) return { state: 'ready', check }
  if (!publishChecksApply(ctx.event)) return { state: 'optional', check }
  if (check.severity === 'critical')  return { state: 'blocked', check }
  if (check.severity === 'warning')   return { state: 'attention', check }
  return { state: 'optional', check }
}

// ─── Item definitions ─────────────────────────────────────────────────────────

type Resolved = Omit<ResolvedItem, 'key' | 'label' | 'section'>

interface ItemDef {
  key:     string
  label:   string | ((ctx: ItemContext) => string)
  section: SetupSection
  /** null ⇒ the item does not apply to this event and is not shown. */
  resolve: (ctx: ItemContext) => Resolved | null
}

/** People roles, as the organizer reads them. */
const ROLE_LABEL: Record<PeopleRole, string> = {
  speaker: 'Speakers', trainer: 'Trainers', artist: 'Artists & performers', judge: 'Jury', guestSpeaker: 'Guest speakers',
}

const TYPE_LABEL: Record<string, string> = {
  conference: 'Conference', workshop: 'Workshop', cultural: 'Cultural', awards: 'Awards', meetup: 'Meetup',
  sports: 'Sports', exhibition: 'Exhibition', fundraising: 'Fundraising', community: 'Community', custom: 'Custom',
}
const titleCase = (s: string) => s.replace(/[_-]+/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

const DEFS: ItemDef[] = [
  // ── A · Event information ────────────────────────────────────────────────
  {
    key: 'basics', label: 'Event name & description', section: 'information',
    resolve: ctx => {
      const title = fromCheck(ctx, 'event_title')
      const desc  = fromCheck(ctx, 'event_description')
      // The NAME blocks publishing; the description is only a warning. Reporting the
      // worse of the two keeps the card honest without promoting a warning to a blocker.
      const state = title.state === 'ready' ? desc.state : title.state
      return {
        state,
        summary: title.state !== 'ready'
          ? 'No event name yet.'
          : desc.state === 'ready'
            ? ctx.event.name
            : `${ctx.event.name} · description is thin`,
        checkId: title.state !== 'ready' ? 'event_title' : 'event_description',
        action: edit(ctx, 'details', state === 'ready' ? 'Edit details' : 'Complete'),
      }
    },
  },
  {
    key: 'event_type', label: 'Event type', section: 'information',
    resolve: ctx => {
      // Shown, not judged: the editor's first step cannot be passed without a type, and the type
      // is identity — fixed from the first submission (editorLinks offers no link after it).
      const e = ctx.event
      if (!e.eventType) return { state: 'attention', summary: 'No event type chosen yet.', action: edit(ctx, 'event-type', 'Choose type') }
      const type = TYPE_LABEL[e.eventType] ?? titleCase(e.eventType)
      const summary = e.eventSubtype ? `${type} · ${titleCase(e.eventSubtype)}` : type
      return {
        state: 'ready',
        summary: e.publishedAt ? `${summary} — fixed once the event was submitted.` : summary,
        action: edit(ctx, 'event-type', 'Change type'),
      }
    },
  },
  {
    key: 'organizer', label: 'Organizer contact', section: 'information',
    resolve: ctx => {
      // RD-EVENT-04 · This card DID NOT EXIST. `event_organizer` is a CRITICAL publish
      // requirement, so an event could show every Setup card green and still be refused
      // at publish, with nothing on the page saying why.
      const org   = fromCheck(ctx, 'event_organizer')
      const phone = fromCheck(ctx, 'organizer_phone')
      const state = org.state === 'ready' ? phone.state : org.state
      return {
        state,
        summary: org.state !== 'ready'
          ? 'Organizer name and contact email are required.'
          : phone.state === 'ready'
            ? 'Name, email and phone are set.'
            : 'No contact phone — attendees have no way to reach you urgently.',
        checkId: org.state !== 'ready' ? 'event_organizer' : 'organizer_phone',
        action: edit(ctx, 'organizer', state === 'ready' ? 'Edit organizer' : 'Complete'),
      }
    },
  },
  {
    key: 'visibility', label: 'Visibility', section: 'information',
    resolve: ctx => {
      const v = ctx.event.visibility
      // Visibility is identity after the first submission — the editor link disappears then.
      if (v === 'public')  return { state: 'ready', summary: 'Public — listed on your events page.', action: edit(ctx, 'visibility', 'Change') }
      if (v === 'private') return { state: 'ready', summary: 'Private — reachable by direct link only.', action: edit(ctx, 'visibility', 'Change') }
      return { state: 'attention', summary: 'Not set — attendees may not be able to find this event.', action: edit(ctx, 'visibility', 'Set visibility') }
    },
  },

  // ── B · Schedule & venue ─────────────────────────────────────────────────
  {
    key: 'schedule', label: 'Dates & times', section: 'schedule',
    resolve: ctx => {
      const { state } = fromCheck(ctx, 'event_schedule')
      const e = ctx.event
      const start = [e.startDate, e.startTime].filter(Boolean).join(' ')
      const endParts = [e.endDate && e.endDate !== e.startDate ? e.endDate : null, e.endTime].filter(Boolean).join(' ')
      const when = e.startDate ? (endParts ? `${start} → ${endParts}` : start) : 'Not scheduled'
      return {
        state,
        summary: e.timezone ? `${when} · ${e.timezone}` : when,
        checkId: 'event_schedule',
        action: edit(ctx, 'schedule', state === 'ready' ? 'Edit schedule' : 'Complete'),
      }
    },
  },
  {
    key: 'venue', label: 'Venue', section: 'schedule',
    resolve: ctx => {
      const { state } = fromCheck(ctx, 'event_venue')
      const e = ctx.event
      const where = e.venueType === 'online'
        ? (e.onlinePlatform ? `Online · ${e.onlinePlatform}` : 'Online · platform not set')
        : [e.venueName, e.venueCity].filter(Boolean).join(', ') || 'Location not set'
      return {
        state, summary: where, checkId: 'event_venue',
        action: edit(ctx, 'venue', state === 'ready' ? 'Edit venue' : 'Complete'),
      }
    },
  },

  // ── C · Registration ─────────────────────────────────────────────────────
  {
    key: 'registration_form', label: 'Registration form', section: 'registration',
    resolve: ctx => {
      const { state } = fromCheck(ctx, 'registration_form')
      return {
        state,
        summary: state === 'ready'
          ? 'Attendee fields are configured.'
          : 'Choose a template or build a custom form.',
        checkId: 'registration_form',
        action: edit(ctx, 'registration-form', state === 'ready' ? 'Edit form' : 'Complete'),
      }
    },
  },
  {
    key: 'capacity', label: 'Registration capacity', section: 'registration',
    resolve: ctx => {
      // The capacity the registration gate ENFORCES (`enforcedCapacity`, read from the live event).
      // It is bought and changed through the existing License & Services flow — never here.
      const e = ctx.event
      const action = edit(ctx, 'license', 'Manage capacity')
      if (!isLive(e)) return { state: 'optional', summary: 'Chosen on License & Services before the event is submitted.', action }
      if (e.enforcedCapacity === undefined) return { state: 'unavailable', summary: "The enforced capacity couldn't be read.", action }
      return {
        state: 'ready',
        summary: e.enforcedCapacity === null
          ? 'Unlimited registrations.'
          : `Up to ${n(e.enforcedCapacity)} registrations${e.statsUnavailable ? '' : ` · ${n(e.totalRegistrations)} registered`}.`,
        action,
      }
    },
  },
  {
    key: 'registrations', label: 'Registrations', section: 'registration',
    resolve: ctx => {
      const gated = gateState('registrations', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to registrations.' }
      if (ctx.event.statsUnavailable) {
        return { state: 'unavailable', summary: "Registration count couldn't be loaded.", action: { label: 'Open registrations', href: ctx.scoped('/dashboard/registrations') } }
      }
      if (!isLive(ctx.event)) {
        return { state: 'optional', summary: 'Opens once the event is published.', action: { label: 'Open registrations', href: ctx.scoped('/dashboard/registrations') } }
      }
      return {
        state: 'ready',
        summary: `${n(ctx.event.totalRegistrations)} registered.`,
        action: { label: 'Open registrations', href: ctx.scoped('/dashboard/registrations') },
      }
    },
  },
  {
    key: 'waitlist', label: 'Waitlist', section: 'registration',
    resolve: ctx => {
      // RD-EVENT-04 · Also missed: a working tab and nav entry with no Setup card.
      const gated = gateState('waitlist', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to the waitlist.' }
      const s = ctx.signals.waitlist

      // RD-EVENT-16 · the Waitlist TAB is hidden when this event's waitlist is switched
      // off, so linking there would land on the command center. Off is also not the same
      // as "nobody waiting": entries collected before the switch was turned off are still
      // counted here, and turning it back on is what makes them manageable again.
      // RD-SETUP-05 · the switch lives in the registration form's rules — the editor's Form step.
      const setting = edit(ctx, 'registration-form', 'Waitlist setting')
      const on = eventHasWaitlist(ctx.event.registrationRules)
      if (!on) {
        if (s === 'unavailable') {
          return { state: 'unavailable', summary: "Waitlist couldn't be loaded.", action: setting }
        }
        return s.count > 0
          ? { state: 'attention', summary: `Switched off, but ${n(s.count)} still queued from before.`, action: setting }
          : { state: 'optional',  summary: 'Not collecting a waitlist.', action: setting }
      }

      const action = { label: 'Open waitlist', href: ctx.tab('waitlist') }
      if (s === 'unavailable') return { state: 'unavailable', summary: "Waitlist couldn't be loaded.", action, secondary: setting }
      return s.count > 0
        ? { state: 'attention', summary: `${n(s.count)} waiting for a place.`, action, secondary: setting }
        : { state: 'optional',  summary: 'Nobody waiting.', action, secondary: setting }
    },
  },

  // ── D · Passes & pricing ─────────────────────────────────────────────────
  {
    key: 'pricing', label: 'Pricing model', section: 'passes',
    resolve: ctx => {
      const { state } = fromCheck(ctx, 'pricing_model')
      return {
        state,
        summary: ctx.event.isFreeEvent ? 'Free event.' : 'Paid event.',
        checkId: 'pricing_model',
        action: edit(ctx, 'passes', state === 'ready' ? 'Edit pricing' : 'Complete'),
      }
    },
  },
  {
    key: 'passes', label: 'Passes & capacity', section: 'passes',
    resolve: ctx => {
      const gated = gateState('passes', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to passes.' }
      const { state } = fromCheck(ctx, 'passes')
      const p = ctx.event.passes
      const unlimited = p.some(x => x.unlimited)
      const seats = unlimited ? null : p.reduce((s, x) => s + (x.capacity ?? 0), 0)
      const summary = p.length === 0
        ? 'No passes created yet.'
        : `${p.length} pass${p.length === 1 ? '' : 'es'} · ${unlimited ? 'unlimited capacity' : `${n(seats ?? 0)} seats`}`
      const editPasses = edit(ctx, 'passes', state === 'ready' ? 'Edit passes' : 'Complete')
      const manage = { label: 'Manage passes', href: ctx.tab('passes') }
      // The editor sets the passes up; the Passes tab is where sales and capacity are managed.
      return editPasses
        ? { state, summary, checkId: 'passes', action: editPasses, secondary: manage }
        : { state, summary, checkId: 'passes', action: manage }
    },
  },
  {
    key: 'coupons', label: 'Coupons', section: 'passes',
    resolve: ctx => {
      // RD-EVENT-04 · A missed feature: coupons have a working tab and a nav entry but
      // no Setup card existed.
      const gated = gateState('coupons', ctx.gate)
      if (gated) return { state: gated, summary: 'Coupons are not enabled for this workspace.' }
      const s = ctx.signals.coupons
      const action = { label: 'Manage coupons', href: ctx.tab('coupons') }
      if (s === 'unavailable') return { state: 'unavailable', summary: "Coupon count couldn't be loaded.", action }
      return s.count > 0
        ? { state: 'ready',    summary: `${n(s.count)} coupon${s.count === 1 ? '' : 's'} created.`, action }
        : { state: 'optional', summary: 'None created — optional.', action }
    },
  },

  // ── E · Media & branding ─────────────────────────────────────────────────
  {
    key: 'branding', label: 'Cover image & logo', section: 'media',
    resolve: ctx => {
      // The COVER is a warning; the LOGO is only a suggestion. The old card treated a
      // missing logo as "Needs Attention", which promoted a suggestion to a problem.
      const cover = fromCheck(ctx, 'event_cover')
      const logo  = fromCheck(ctx, 'event_branding')
      const state = cover.state === 'ready' ? logo.state : cover.state
      return {
        state,
        summary: cover.state !== 'ready'
          ? 'No cover image — events with one convert significantly better.'
          : logo.state === 'ready' ? 'Cover image and logo are set.' : 'Cover image set · logo is optional.',
        checkId: cover.state !== 'ready' ? 'event_cover' : 'event_branding',
        action: edit(ctx, 'details', cover.state === 'ready' ? 'Edit images' : 'Add cover'),
      }
    },
  },
  {
    key: 'gallery', label: 'Photo gallery', section: 'media',
    resolve: ctx => {
      // No publish requirement — reported as stored. RD-SETTINGS-06 · corrected: the event editor
      // DOES manage the gallery (Details → Branding & media: uploads and links); Settings keeps its
      // link-only gallery list as a second entry point (both save through validated, limit-checked
      // paths). Without an editor link (locked / campaign flow) Settings remains reachable.
      const g = ctx.event.galleryImages ?? []
      const settings = { label: 'Gallery in Settings', href: ctx.tab('settings') }
      const editor = edit(ctx, 'details', 'Edit gallery')
      const links = editor ? { action: editor, secondary: settings } : { action: settings }
      return g.length > 0
        ? { state: 'ready',    summary: `${n(g.length)} image${g.length === 1 ? '' : 's'} in the gallery.`, ...links }
        : { state: 'optional', summary: 'No gallery images — optional.', ...links }
    },
  },
  {
    key: 'social', label: 'Social links', section: 'media',
    resolve: ctx => {
      const { state } = fromCheck(ctx, 'event_social')
      return {
        state,
        summary: state === 'ready' ? 'Social profiles linked.' : 'None linked — optional.',
        checkId: 'event_social',
        action: edit(ctx, 'organizer', state === 'ready' ? 'Edit links' : 'Add links'),
      }
    },
  },
  {
    key: 'public_page', label: 'Public event page', section: 'media',
    resolve: ctx => {
      const e = ctx.event
      if (isLive(e) && e.slug) {
        return {
          state: 'ready', summary: 'Live and accepting visitors.',
          action: { label: 'View page', href: e.campaignType === 'donation_only' ? `/campaign/${e.slug}` : `/events/${e.slug}`, external: true },
          secondary: edit(ctx, 'seo', 'Edit SEO'),
        }
      }
      return { state: 'optional', summary: 'Goes live when the event is published.', action: edit(ctx, 'seo', 'Edit SEO') }
    },
  },
  {
    key: 'media', label: 'Media studio', section: 'media',
    resolve: ctx => {
      const gated = gateState('media', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to media.' }
      return { state: 'optional', summary: 'Event photos and galleries.', action: { label: 'Open media studio', href: ctx.scoped('/dashboard/media-studio') } }
    },
  },

  // ── F · Agenda & event details ───────────────────────────────────────────
  {
    key: 'people', section: 'details',
    // The ONE role this event type features — never merged with another (a judge is not a speaker).
    label: ctx => {
      const role = featuredPeopleRole(ctx.event.eventType, ctx.event.eventSubtype)
      return role ? ROLE_LABEL[role] : 'People'
    },
    resolve: ctx => {
      const role = featuredPeopleRole(ctx.event.eventType, ctx.event.eventSubtype)
      if (!role) return null
      const list = (ctx.event.people as unknown as Record<string, unknown[]> | undefined)?.[PEOPLE_ROLE_FIELD[role]] ?? []
      const label = ROLE_LABEL[role]
      const action = edit(ctx, 'event-specific', `Edit ${label.toLowerCase()}`)
      return list.length > 0
        ? { state: 'ready',    summary: `${n(list.length)} listed.`, action }
        : { state: 'optional', summary: `No ${label.toLowerCase()} added — optional.`, action }
    },
  },
  {
    key: 'sponsors', label: 'Sponsors', section: 'details',
    resolve: ctx => {
      const s = ctx.event.sponsors ?? []
      // The editor's event-specific tab holds the sponsor list for every type that has the tab;
      // a type without one (custom) keeps the existing Settings sponsor editor — only while the
      // event's content can still change (the same lock that withholds editor links).
      const action = edit(ctx, 'event-specific', 'Edit sponsors')
        ?? (ctx.editor?.('details') ? { label: 'Edit sponsors', href: ctx.tab('settings') } : undefined)
      return s.length > 0
        ? { state: 'ready',    summary: `${n(s.length)} sponsor${s.length === 1 ? '' : 's'} listed.`, action }
        : { state: 'optional', summary: 'No sponsors added — optional.', action }
    },
  },
  {
    key: 'type_details', section: 'details',
    label: ctx => ctx.typeTabTitle ?? 'Event-specific details',
    resolve: ctx => {
      // The event-specific fields (categories, tracks, race details, waiver…) have no publish
      // requirement and are not in this payload, so Setup does not grade them. It says where they
      // are edited — nothing more.
      if (!ctx.typeTabTitle) return null
      return {
        state: 'optional',
        summary: `Details specific to this type of event — reviewed in the editor's ${ctx.typeTabTitle} tab.`,
        action: edit(ctx, 'event-specific', 'Review details'),
      }
    },
  },
  {
    key: 'sessions', label: 'Sessions & agenda', section: 'details',
    resolve: ctx => {
      const s = ctx.signals.sessions
      const action = { label: 'Manage sessions', href: ctx.tab('conference') }
      if (s === 'unavailable') return { state: 'unavailable', summary: "Session data couldn't be loaded.", action }
      return s.count > 0
        ? { state: 'ready',    summary: `${n(s.count)} session${s.count === 1 ? '' : 's'} scheduled.`, action }
        : { state: 'optional', summary: 'No agenda added — optional.', action }
    },
  },
  {
    key: 'fundraising', label: 'Fundraising campaign', section: 'details',
    resolve: ctx => {
      if (ctx.event.campaignType !== 'event_plus_donation') return null
      const e = ctx.event
      const action = edit(ctx, 'fundraising', 'Edit fundraising')
      return e.linkedCampaignSlug
        ? { state: 'ready', summary: `Linked campaign · ${n(e.donorCount)} donor${e.donorCount === 1 ? '' : 's'}.`, action }
        : { state: 'optional', summary: 'Set up in the editor’s Fundraising step; the campaign is created when the event is published.', action }
    },
  },

  // ── Operations ────────────────────────────────────────────────────────────
  {
    key: 'checkin', label: 'Check-in', section: 'operations',
    resolve: ctx => {
      const gated = gateState('checkin', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to check-in.' }
      const action = { label: 'Open check-in', href: ctx.scoped('/dashboard/check-in') }
      if (!isLive(ctx.event)) return { state: 'optional', summary: 'Available once the event is published.', action }
      if (ctx.event.statsUnavailable) return { state: 'unavailable', summary: "Check-in count couldn't be loaded.", action }
      return { state: 'ready', summary: `${n(ctx.event.checkedInCount)} checked in.`, action }
    },
  },
  {
    key: 'identifiers', label: 'BIB & identifiers', section: 'operations',
    resolve: ctx => {
      const gated = gateState('identifiers', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to identifiers.' }
      const s = ctx.signals.identifiers
      const action = { label: 'Configure identifiers', href: ctx.tab('sports') }
      if (s === 'unavailable') return { state: 'unavailable', summary: "Identifier configuration couldn't be loaded.", action }
      if (s.configured) return { state: 'ready', summary: 'Identifier engine configured.', action }
      return ctx.event.eventType === 'sports'
        ? { state: 'attention', summary: 'Not configured — sports events usually need bibs.', action }
        : { state: 'optional',  summary: 'Not configured — optional for this event type.', action }
    },
  },
  {
    key: 'communications', label: 'Communications', section: 'operations',
    resolve: ctx => {
      const gated = gateState('communications', ctx.gate)
      if (gated) return { state: gated, summary: 'Communications are not enabled for this workspace.' }
      return {
        state: 'ready',
        summary: 'Confirmation, ticket and receipt emails are always sent.',
        action: { label: 'Open communications', href: ctx.scoped('/dashboard/communications') },
      }
    },
  },
  {
    key: 'certificates', label: 'Certificates', section: 'operations',
    resolve: ctx => {
      const gated = gateState('certificates', ctx.gate)
      if (gated) return { state: gated, summary: 'Certificates are not enabled for this workspace.' }
      const s = ctx.signals.certificates
      const action = { label: 'Configure certificates', href: ctx.tab('certificates') }
      if (s === 'unavailable') return { state: 'unavailable', summary: "Certificate status couldn't be loaded.", action }
      if (s.generated > 0) return { state: 'ready', summary: `${n(s.generated)} issued.`, action }
      if (s.pending > 0)   return { state: 'attention', summary: `${n(s.pending)} attendees eligible, none issued yet.`, action }
      return { state: 'optional', summary: 'No template configured — optional.', action }
    },
  },
  {
    key: 'reports', label: 'Reports & exports', section: 'operations',
    resolve: () => ({
      state: 'ready',
      summary: 'Generate and download reports.',
      /**
       * RD-ANALYTICS-12-13 · "Open reports" now opens the report generator.
       *
       * The label said "Reports & exports" and the button said "Open reports", and both
       * opened the analytics dashboard. The summary said "Analytics and attendee exports",
       * which is how one row came to describe two products.
       *
       * NOT `ctx.scoped(...)`, unlike its neighbours: Reports is workspace-scoped. Its event
       * field is a slug FILTER typed by the user, not the `eventId` the scoped helper
       * appends, so scoping this link would add a parameter the page ignores and imply an
       * event context it does not have.
       */
      action: { label: 'Open reports', href: '/dashboard/finance/reports' },
    }),
  },
  {
    key: 'print_assets', label: 'Print & assets', section: 'operations',
    resolve: ctx => {
      const gated = gateState('print_assets', ctx.gate)
      if (gated) return { state: gated, summary: 'You do not have access to print assets.' }
      return { state: 'optional', summary: 'Badges, signage and printable material.', action: { label: 'Open print & assets', href: ctx.scoped('/dashboard/print-assets') } }
    },
  },

  // ── Workspace & advanced ──────────────────────────────────────────────────
  {
    key: 'donations', label: 'Donations', section: 'advanced',
    resolve: ctx => {
      const gated = gateState('donations', ctx.gate)
      if (gated) return { state: gated, summary: 'Donations are not enabled for this workspace.' }
      return ctx.event.campaignType === 'event_plus_donation' || ctx.event.campaignType === 'donation_only'
        ? { state: 'ready',          summary: 'A donation campaign is linked to this event.' }
        : { state: 'not_applicable', summary: 'This event does not collect donations.' }
    },
  },
  {
    key: 'custom_domain', label: 'Custom domain', section: 'advanced',
    resolve: ctx => {
      const gated = gateState('custom_domain', ctx.gate)
      if (gated) return { state: gated, summary: 'Custom domains are not enabled for this workspace.' }
      return { state: 'optional', summary: 'Managed for the whole workspace.', action: { label: 'Open integrations', href: '/dashboard/settings/integrations' } }
    },
  },
  {
    key: 'api_access', label: 'API & webhooks', section: 'advanced',
    resolve: ctx => {
      const gated = gateState('api_access', ctx.gate)
      if (gated) return { state: gated, summary: 'API access is not enabled for this workspace.' }
      return { state: 'optional', summary: 'Managed for the whole workspace.', action: { label: 'Open integrations', href: '/dashboard/settings/integrations' } }
    },
  },
]

// ─── Resolution ───────────────────────────────────────────────────────────────

export function resolveItems(ctx: ItemContext): ResolvedItem[] {
  const locked = ctx.event.lifecycleStatus === 'cancelled' || ctx.event.lifecycleStatus === 'archived'
  // A cancelled or archived event cannot be reconfigured — the backend refuses those
  // writes — so no card offers an edit action it would be refused for. (Editor links are
  // additionally withheld for every content-locked state by lib/eventSetup/editorLinks.)
  const keep = (l: ItemLink | undefined) => (locked && l && !l.external ? undefined : l)

  const out: ResolvedItem[] = []
  for (const def of DEFS) {
    const r = def.resolve(ctx)
    if (!r) continue
    const label = typeof def.label === 'function' ? def.label(ctx) : def.label
    const action = keep(r.action), secondary = keep(r.secondary)
    out.push({
      key: def.key, label, section: def.section, state: r.state, summary: r.summary,
      ...(r.checkId ? { checkId: r.checkId } : {}),
      ...(action ? { action } : {}),
      ...(secondary ? { secondary } : {}),
    })
  }
  return out
}

/** Item keys, exported so tests can pin the inventory without importing the defs. */
export const SETUP_ITEM_KEYS = DEFS.map(d => d.key)
