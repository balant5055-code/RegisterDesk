// RD-B2 Task 10 · the submission-success screen — PURE (plus a guarded sessionStorage marker).
//
// ═══ WHAT WAS WRONG ══════════════════════════════════════════════════════════
// The screen lived as local state inside the Review/License view:
//   • the status came only from the publish response, and EVENT_ALREADY_PUBLISHED (a repeat click
//     or a second tab) was assumed to mean "live" — a pending event could read "… is live!";
//   • a pending event still offered "Open Live Event" (the public page is not live yet);
//   • Attendees and Analytics were global links, not this event's;
//   • a reload lost the screen entirely.
//
// ═══ THE RULES HERE ══════════════════════════════════════════════════════════
//   1. The outcome is derived from the PERSISTED lifecycle (`lifecycleStatus`, else the legacy
//      `status`) — the same fields the publish / resubmit routes write. Nothing is inferred.
//   2. Links are this event's own workspace tabs. The event shell decides whether a tab is
//      reachable for the viewer (flags, team permission) and otherwise opens the Command Center,
//      so a link here can never grant access the shell would refuse.
//   3. Nothing in this module (or the screen) submits, publishes or registers anything. A reload
//      only re-reads the draft; the marker below decides WHETHER to show the screen, never WHAT
//      status it shows.

export type SubmissionKind = 'submitted' | 'resubmitted'

/**
 * What Review / License & Services report after the server accepted a submission. A null
 * `lifecycleStatus` means the server answered "already submitted" without a status — the wizard
 * then re-reads the persisted draft rather than guessing.
 */
export interface SubmittedResult {
  kind:            SubmissionKind
  lifecycleStatus: string | null
  slug:            string | null
}

/**
 * What the organizer sees after submitting.
 *   live              auto-approved — public and taking registrations
 *   pending_review    first submission, awaiting approval
 *   resubmitted       sent back for review after changes were requested
 *   changes_requested a revisit after a reviewer asked for changes
 *   submitted         the status could not be read — neutral copy, never "live"
 */
export type SubmissionOutcome = 'live' | 'pending_review' | 'resubmitted' | 'changes_requested' | 'submitted'

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/**
 * The outcome for a persisted draft (or a publish response's `lifecycleStatus`). `lifecycleStatus`
 * wins: a changes-requested event still carries the legacy `status: 'pending_review'`.
 * Null when the event is in no state this screen describes (a draft, cancelled, archived, …).
 */
export function submissionOutcomeFrom(
  persisted: { lifecycleStatus?: unknown; status?: unknown } | null | undefined,
  kind: SubmissionKind = 'submitted',
): SubmissionOutcome | null {
  const s = str(persisted?.lifecycleStatus) ?? str(persisted?.status)
  switch (s) {
    case 'published':         return 'live'
    case 'pending_review':    return kind === 'resubmitted' ? 'resubmitted' : 'pending_review'
    case 'changes_requested': return 'changes_requested'
    default:                  return null
  }
}

/** The event's public URL is offered only while it is live. */
export function outcomeIsLive(outcome: SubmissionOutcome): boolean {
  return outcome === 'live'
}

// ─── Copy ─────────────────────────────────────────────────────────────────────

export type SubmissionTone = 'success' | 'review' | 'attention' | 'neutral'

export interface SubmissionCopy {
  /** Short status pill, e.g. "Live" / "Pending approval". */
  status:    string
  tone:      SubmissionTone
  title:     string
  body:      string
  nextSteps: string[]
}

export function submissionCopy(outcome: SubmissionOutcome, opts: { eventName: string; isFree: boolean }): SubmissionCopy {
  const name = opts.eventName.trim() || 'Your event'
  switch (outcome) {
    case 'live':
      return {
        status: 'Live', tone: 'success',
        title:  `${name} is live`,
        body:   opts.isFree
          ? 'Registrations are open. Share your event link to start filling seats.'
          : 'Paid registrations are open. Share your event link to start selling passes.',
        nextSteps: [
          'Share your event link on social media, WhatsApp and email.',
          'Follow registrations as they arrive under Attendees.',
          'Update event details any time from the event workspace.',
          'On event day, check attendees in from the Check-in panel.',
        ],
      }
    case 'pending_review':
      return {
        status: 'Pending approval', tone: 'review',
        title:  'Submitted for review',
        body:   `${name} is waiting for approval. It isn’t public yet and can’t take registrations until it is approved.`,
        nextSteps: [
          'You’ll be notified as soon as the review is complete.',
          'If changes are needed, you’ll see exactly what to fix and can resubmit.',
          'Once approved, your public link goes live and registrations open.',
        ],
      }
    case 'resubmitted':
      return {
        status: 'Pending approval', tone: 'review',
        title:  'Resubmitted for review',
        body:   `Your changes were sent. ${name} stays private until it is approved.`,
        nextSteps: [
          'You’ll be notified as soon as the review is complete.',
          'Once approved, your public link goes live and registrations open.',
        ],
      }
    case 'changes_requested':
      return {
        status: 'Changes requested', tone: 'attention',
        title:  'Changes requested',
        body:   `A reviewer asked for changes to ${name}. Review the request, update your event and resubmit.`,
        nextSteps: [
          'Open the requested changes to see what to fix.',
          'Resubmit before the review deadline so the event isn’t closed.',
        ],
      }
    case 'submitted':
      return {
        status: 'Submitted', tone: 'neutral',
        title:  'Event submitted',
        body:   `${name} was submitted. Open the event workspace to see its current status.`,
        nextSteps: ['The event workspace always shows the current status and what to do next.'],
      }
  }
}

// ─── Links ────────────────────────────────────────────────────────────────────

/** This event's workspace (the Event Command Center), optionally on one tab. */
export function eventWorkspaceHref(draftId: string, tab?: 'registrations' | 'reports'): string {
  const base = `/dashboard/events/${encodeURIComponent(draftId)}`
  return tab ? `${base}?tab=${tab}` : base
}

export type SubmissionActionId = 'view_live' | 'attendees' | 'analytics' | 'workspace' | 'review_changes'

export interface SubmissionAction {
  id:          SubmissionActionId
  label:       string
  description: string
  /** Null ⇔ handled in place by the wizard (review_changes). */
  href:        string | null
  external:    boolean
}

/**
 * The actions for an outcome. Attendees and Analytics are offered only for a LIVE event — a
 * pending event has no registrations or performance to show — and always name THIS event.
 */
export function submissionActions(outcome: SubmissionOutcome, opts: { draftId: string; publicPath: string | null }): SubmissionAction[] {
  const workspace: SubmissionAction = {
    id: 'workspace', label: 'Open event workspace', description: 'Status, setup and everything for this event',
    href: eventWorkspaceHref(opts.draftId), external: false,
  }
  switch (outcome) {
    case 'live':
      return [
        ...(opts.publicPath ? [{ id: 'view_live', label: 'View live page', description: 'Opens in a new tab', href: opts.publicPath, external: true } as SubmissionAction] : []),
        { id: 'attendees', label: 'Attendees', description: 'Registrations for this event', href: eventWorkspaceHref(opts.draftId, 'registrations'), external: false },
        { id: 'analytics', label: 'Analytics', description: 'Reports for this event', href: eventWorkspaceHref(opts.draftId, 'reports'), external: false },
        workspace,
      ]
    case 'changes_requested':
      return [
        { id: 'review_changes', label: 'Review requested changes', description: 'See what to fix and resubmit', href: null, external: false },
        workspace,
      ]
    default:
      return [workspace]
  }
}

// ─── Revisit marker ───────────────────────────────────────────────────────────
// Per tab (sessionStorage): a reload of the success screen shows it again, with the status re-read
// from the draft. Cleared when the organizer leaves through one of its actions.

export const SUBMISSION_MARKER_KEY = 'rd_submission_success'

/** Pure. The kind recorded for THIS draft, or null (absent, malformed, or another draft's). */
export function parseSubmissionMarker(raw: string | null, draftId: string): SubmissionKind | null {
  if (!raw) return null
  try {
    const m = JSON.parse(raw) as { draftId?: unknown; kind?: unknown }
    if (m.draftId !== draftId) return null
    return m.kind === 'resubmitted' ? 'resubmitted' : m.kind === 'submitted' ? 'submitted' : null
  } catch {
    return null
  }
}

export function rememberSubmission(draftId: string, kind: SubmissionKind): void {
  try { sessionStorage.setItem(SUBMISSION_MARKER_KEY, JSON.stringify({ draftId, kind })) } catch { /* storage unavailable */ }
}

export function readRememberedSubmission(draftId: string): SubmissionKind | null {
  try { return parseSubmissionMarker(sessionStorage.getItem(SUBMISSION_MARKER_KEY), draftId) } catch { return null }
}

export function forgetSubmission(): void {
  try { sessionStorage.removeItem(SUBMISSION_MARKER_KEY) } catch { /* storage unavailable */ }
}
