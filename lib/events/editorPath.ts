// lib/events/editorPath.ts
// RD-REVIEW-03 — the ONE link to an event's editor. PURE (no Firebase), safe on client and server.
//
// A changes-requested event is corrected and resubmitted in the editor: it opens on the Review step,
// shows the Super Admin's exact request and its deadline, and "Submit for review" resubmits through the
// review workflow (POST /api/organizer/events/[eventId]/resubmit). Every surface that asks the
// organizer to act on requested changes — the events card, the Command Center, the dashboard, the
// bell notification and the email — links here, never to the Setup tab (which does not show the request).
//
// RD-EDIT-04 — DEEP LINKS. `eventEditorPath(draftId, section)` opens the editor at a named section —
// a wizard step, and for the Details step one of its tabs. Sections are NAMES, never indexes: the
// step order differs by flow (standard / fundraising / donation campaign), so a name is resolved
// against the flow of the draft that actually opens (resolveEditorSection). The draft id and the
// existing prefill are unchanged — the relay (/dashboard/events/new/visibility) still selects the
// draft; the section only chooses where the wizard opens. An unknown section, or one the event's flow
// does not have, falls back to the wizard's normal resume step; a Details tab the event type does not
// have falls back to the Details step's first tab.

import { indexOfStep, type WizardFlow } from '@/lib/events/builder/stepRegistry'

/** The Details step's tabs (components/wizard/EventDetailsBuilder). */
export type DetailsTab = 'details' | 'venue' | 'organizer' | 'comms' | 'seo' | 'type'

export const EDITOR_SECTIONS = {
  'event-type':        { step: 'eventType' },
  'visibility':        { step: 'visibility' },
  'access':            { step: 'access' },
  'passes':            { step: 'pricing' },
  'registration-form': { step: 'form' },
  'details':           { step: 'details', tab: 'details' },
  'schedule':          { step: 'details', tab: 'venue' },
  'venue':             { step: 'details', tab: 'venue' },
  'organizer':         { step: 'details', tab: 'organizer' },
  'communication':     { step: 'details', tab: 'comms' },
  'seo':               { step: 'details', tab: 'seo' },
  'event-specific':    { step: 'details', tab: 'type' },
  'fundraising':       { step: 'fundraising' },
  'review':            { step: 'review' },
  'license':           { step: 'license' },
} as const satisfies Record<string, { step: string; tab?: DetailsTab }>

export type EditorSection = keyof typeof EDITOR_SECTIONS

export function isEditorSection(v: unknown): v is EditorSection {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(EDITOR_SECTIONS, v)
}

/** The event editor for a draft id — optionally opened at a section. */
export function eventEditorPath(draftId: string, section?: EditorSection): string {
  const base = `/dashboard/events/new/visibility?draftId=${encodeURIComponent(draftId)}`
  return section && isEditorSection(section) ? `${base}&section=${section}` : base
}

/** The section a relay URL asks for (null when absent or unknown). */
export function editorSectionFromParams(p: { get(k: string): string | null }): EditorSection | null {
  const s = p.get('section')
  return isEditorSection(s) ? s : null
}

/**
 * Where a section opens in this flow: the step index, and the Details tab when the section names one.
 * Null when the flow has no such step — the caller then resumes as usual.
 */
export function resolveEditorSection(
  section: EditorSection | null,
  flow:    WizardFlow,
  opts:    { hasTypeTab: boolean },
): { stepIndex: number; tab: DetailsTab | null } | null {
  if (!section) return null
  const target: { step: string; tab?: DetailsTab } = EDITOR_SECTIONS[section]
  const stepIndex = indexOfStep(flow, target.step)
  if (stepIndex < 0) return null
  const tab = target.tab ?? null
  return { stepIndex, tab: tab === 'type' && !opts.hasTypeTab ? 'details' : tab }
}

// ─── The relay → wizard hand-off (client only; navigation intent, never authority) ──────────────

const SECTION_KEY = 'rd_editor_section'
const SECTION_TTL_MS = 10 * 60 * 1000

export function saveEditorSection(draftId: string, section: EditorSection | null, now = Date.now()): void {
  try {
    if (section) sessionStorage.setItem(SECTION_KEY, JSON.stringify({ draftId, section, at: now }))
    else sessionStorage.removeItem(SECTION_KEY)
  } catch { /* storage unavailable — the wizard simply resumes as usual */ }
}

/** The pending section for THIS draft, consumed (read once). Expired / other-draft entries are ignored. */
export function takeEditorSection(draftId: string | null | undefined, now = Date.now()): EditorSection | null {
  if (!draftId) return null
  try {
    const raw = sessionStorage.getItem(SECTION_KEY)
    if (!raw) return null
    const v = JSON.parse(raw) as { draftId?: unknown; section?: unknown; at?: unknown }
    if (v.draftId !== draftId) return null
    sessionStorage.removeItem(SECTION_KEY)
    if (typeof v.at !== 'number' || now - v.at > SECTION_TTL_MS) return null
    return isEditorSection(v.section) ? v.section : null
  } catch { return null }
}
