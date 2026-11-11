// RD-SETUP-05 · Setup → event editor links. PURE — no React, no Firebase.
//
// Setup is NOT an editor. Every "Edit" / "Complete" action opens the EXISTING event wizard in edit
// mode at the right section, through the Phase 4 deep link (lib/events/editorPath.ts). This module
// is the one place that decides whether such a link exists for an event:
//
//   • the section must exist in the wizard flow THIS event opens in (standard / fundraising /
//     donation campaign) — resolved by name with the same resolver the wizard uses, so Setup can
//     never offer a link the wizard would silently ignore;
//   • the event-specific tab is offered only when the event type has one (custom events do not);
//   • identity sections (event type, visibility) are offered only before the event's first
//     submission — after it they are frozen server-side (lib/events/draftWrite.ts
//     POST_PUBLISH_LOCKED_FIELDS), so a link would lead to a field that cannot change;
//   • no link is offered when the shared lifecycle rule locks the event's content
//     (lib/events/editing/editEligibility.ts: completed, cancelled, archived, closed in review) —
//     the same rule every content save route enforces.

import type { EventDetailResponse } from '@/app/api/organizer/events/[eventId]/route'
import { eventEditorPath, resolveEditorSection, type EditorSection } from '@/lib/events/editorPath'
import { flowForType, type WizardFlow } from '@/lib/events/builder/stepRegistry'
import { contentEditLock, type EditLock } from '@/lib/events/editing/editEligibility'
import { getTab6Config } from '@/components/wizard/eventDetailsConfig'

type EventLike = Pick<EventDetailResponse, 'draftId' | 'lifecycleStatus' | 'eventType' | 'eventSubtype' | 'campaignType' | 'publishedAt'>

/** Sections that are the event's IDENTITY — editable only until the first submission. */
const IDENTITY_SECTIONS: ReadonlySet<EditorSection> = new Set<EditorSection>(['event-type', 'visibility'])

export function editorFlow(event: EventLike): WizardFlow {
  return flowForType({ eventType: event.eventType, campaignType: event.campaignType })
}

/** The event-specific tab's title (e.g. "Awards Details"), or null when the type has none. */
export function eventSpecificTabTitle(event: Pick<EventLike, 'eventType' | 'eventSubtype'>): string | null {
  return getTab6Config(event.eventType, event.eventSubtype)?.tabTitle ?? null
}

/** The editor itself, opened where the draft resumes — null when the event's content is locked. */
export function editorHomeHref(event: EventLike): string | null {
  return setupEditLock(event) ? null : eventEditorPath(event.draftId)
}

/** Why Setup offers no editor links for this event (null = links are offered). */
export function setupEditLock(event: Pick<EventLike, 'lifecycleStatus'>): EditLock | null {
  return contentEditLock({ lifecycleStatus: event.lifecycleStatus })
}

/**
 * The wizard deep link for `section` of this event, or null when there is no such editor for it
 * (or its content is locked). Never a fallback link: Setup either links to the real section or
 * offers nothing.
 */
export function editorHref(event: EventLike, section: EditorSection): string | null {
  if (setupEditLock(event)) return null
  // The donation-only campaign wizard keeps its own step indexing and does not take deep links
  // (app/(dashboard)/dashboard/events/new/page.tsx); Setup offers only the plain editor link then.
  if (editorFlow(event) === 'campaign') return null
  if (IDENTITY_SECTIONS.has(section) && event.publishedAt) return null
  const hasTypeTab = eventSpecificTabTitle(event) !== null
  if (section === 'event-specific' && !hasTypeTab) return null
  const target = resolveEditorSection(section, editorFlow(event), { hasTypeTab })
  return target ? eventEditorPath(event.draftId, section) : null
}
