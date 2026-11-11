// RD-EDIT-04 · THE server-side rule for whether an organizer may change an event's CONTENT. PURE —
// no Firebase, safe on client and server. Every organizer content writer applies it:
//
//   PATCH /api/organizer/drafts/[draftId]                 (wizard autosave / Continue / Save Draft)
//   POST  /api/organizer/events/[eventId]/save-changes    (wizard "Save Changes" on a live event)
//   PATCH /api/organizer/events/[eventId]/edit            (Settings)
//   POST  /api/organizer/events/[eventId]/edit-history    (rollback)
//
// and the browser reads the SAME function to explain why an event is read-only — so a forbidden edit
// is refused by the server whatever the page offered, and the page never offers what the server refuses.
//
// ═══ THE RULE ════════════════════════════════════════════════════════════════
//   draft · unpublished · changes_requested     editable (draft only — reaches the public page
//                                                through publish / resubmit / republish → review)
//   pending_review                              editable, DRAFT ONLY — the existing moderation design:
//                                                the reviewer sees the submitted snapshot on the live
//                                                document, approval copies nothing, so edits made
//                                                during review stay in the draft (Save Changes needs a
//                                                live `status: 'published'` draft and refuses).
//   published · registration_closed             editable (draft + live page)
//   completed · cancelled                       LOCKED — the event is over; its record is kept as it was.
//   archived                                    LOCKED — restore it first (restore → republish → review).
//   closed during review                        LOCKED permanently (RD-REVIEW-02, unchanged).
//   deleted                                     the draft no longer exists → 404 (unchanged).
//
// Administrative actions are unaffected: lifecycle transitions, Super Admin routes, licensing and
// purchases, registrations and check-in never pass through here.
//
// Only CONTENT is locked. A locked event's wizard can still be opened and stepped through: navigation
// fields (currentStep, completedValues) and the licence / service SELECTION (governed by their own
// purchase routes) are written as before, and content the wizard re-sends UNCHANGED is not a change.

import { deriveLifecycleStatus, isArchivedEvent, isReviewClosed } from '@/lib/events/lifecycleStateMachine'

export type EditLock = 'review_closed' | 'archived' | 'completed' | 'cancelled'

export const EDIT_LOCKED_CODE = 'EDIT_LOCKED'

/** Draft fields that ARE the event's content (what attendees, reviewers and the live page see). */
export const DRAFT_CONTENT_FIELDS = [
  'eventType', 'eventSubtype', 'customEventSubtype', 'campaignType', 'visibility',
  'accessControl', 'pricing', 'registrationForm', 'eventDetails', 'linkedCampaign',
] as const

/** Why this event's content cannot be changed by its organizer — or null when it can. */
export function contentEditLock(d: Record<string, unknown> | null | undefined): EditLock | null {
  if (!d) return null
  if (isReviewClosed(d)) return 'review_closed'
  if (isArchivedEvent(d)) return 'archived'
  const status = deriveLifecycleStatus(d)
  if (status === 'completed')      return 'completed'
  if (status === 'cancelled')      return 'cancelled'
  return null
}

const MESSAGES: Record<EditLock, string> = {
  review_closed: 'This event was closed during review and can no longer be edited.',
  archived:      'This event is archived. Restore it before making changes.',
  completed:     'This event is completed, so its details can no longer be changed.',
  cancelled:     'This event is cancelled, so its details can no longer be changed.',
}

const LOCKS = new Set<string>(Object.keys(MESSAGES))
/** A lock name received from the server (null when it is not one). */
export function asEditLock(v: unknown): EditLock | null {
  return typeof v === 'string' && LOCKS.has(v) ? v as EditLock : null
}

export function editLockMessage(lock: EditLock): string {
  return MESSAGES[lock]
}

/** The refusal every route returns for a locked event (409 — the request conflicts with the event's state). */
export function editLockedBody(lock: EditLock): { success: false; error: string; code: typeof EDIT_LOCKED_CODE; lock: EditLock } {
  return { success: false, error: MESSAGES[lock], code: EDIT_LOCKED_CODE, lock }
}

/** Key-order-independent JSON (Firestore does not keep a map's key order). */
export function canonicalJson(v: unknown): string {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk)
    if (x && typeof x === 'object') {
      const t = x as { toMillis?: () => number }
      if (typeof t.toMillis === 'function') return t.toMillis()
      return Object.fromEntries(Object.keys(x as Record<string, unknown>).sort()
        .filter(k => (x as Record<string, unknown>)[k] !== undefined)
        .map(k => [k, walk((x as Record<string, unknown>)[k])]))
    }
    return x
  }
  return JSON.stringify(walk(v ?? null))
}

const stable = canonicalJson

/**
 * The content fields of a draft write that would actually CHANGE what is stored. A locked event
 * refuses the write when this is non-empty; an unchanged re-send (the wizard saving what it loaded
 * while the organizer steps through) is not a change.
 */
export function changedContentFields(fields: Record<string, unknown>, current: Record<string, unknown>): string[] {
  return DRAFT_CONTENT_FIELDS.filter(k => k in fields && stable(fields[k]) !== stable(current[k]))
}
