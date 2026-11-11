// Pure event-lifecycle state machine — NO side effects, NO Firebase import.
// Extracted from lifecycle.ts so it can be unit-tested in isolation (the rest of
// lifecycle.ts pulls in the Admin SDK). lifecycle.ts re-exports these, so every
// existing importer of '@/lib/events/lifecycle' is unaffected.

import type { EventLifecycleStatus, LifecycleAction } from '@/types/events'

// ─── State machine ────────────────────────────────────────────────────────────

export const VALID_TRANSITIONS: Partial<Record<EventLifecycleStatus, EventLifecycleStatus[]>> = {
  // A previously-submitted event that was rejected sits in 'draft' but its event
  // doc + license already exist, so 'resubmit' (draft → pending_review) is valid.
  draft:                ['pending_review'],
  pending_review:       ['published', 'draft', 'changes_requested', 'cancelled'],
  changes_requested:    ['pending_review', 'draft', 'cancelled'],
  // Unpublish now takes a live event to 'unpublished' (NOT 'draft'). The event
  // doc + paid Event License are preserved for a payment-free republish.
  published:            ['registration_closed', 'completed', 'cancelled', 'archived', 'unpublished'],
  // UCR-1C (approved 2026-11-10) — an event whose registrations were closed can be marked COMPLETED (the normal end of a
  // finished event); before, its only closing action was 'cancelled', which wrongly treats a successful event as cancelled.
  registration_closed:  ['published', 'cancelled', 'completed'],
  completed:            ['archived'],
  cancelled:            ['archived'],
  // Republish: an unpublished event goes back through admin review (never straight
  // to published) — a pure lifecycle transition that reuses the existing license.
  unpublished:          ['pending_review'],
  // Restore: an archived event returns to the PRIVATE 'unpublished' state (never
  // straight back to public). Re-launch is then the normal republish → review flow.
  archived:             ['unpublished'],
  // First submit (draft → published/pending_review) is handled by /api/events/publish.
  // approve = pending_review → published, reject = pending_review → draft,
  // request_changes = pending_review → changes_requested, resubmit → pending_review,
  // republish = unpublished → pending_review.
}

export function targetStatus(action: LifecycleAction): EventLifecycleStatus {
  switch (action) {
    case 'close_registrations':  return 'registration_closed'
    case 'reopen_registrations': return 'published'
    case 'complete':             return 'completed'
    case 'cancel':               return 'cancelled'
    case 'archive':              return 'archived'
    case 'unpublish':            return 'unpublished'
    case 'approve':              return 'published'
    case 'reject':               return 'draft'
    case 'request_changes':      return 'changes_requested'
    case 'resubmit':             return 'pending_review'
    case 'republish':            return 'pending_review'
    case 'restore':              return 'unpublished'
    // RD-REVIEW-02 — a review closure is a cancellation: every existing guard already treats
    // 'cancelled' as terminal and not live. The `reviewClosure` marker says why.
    case 'close_review':         return 'cancelled'
    case 'expire_review':        return 'cancelled'
  }
}

/**
 * RD-REVIEW-02 — was this event closed by the review workflow (by its owner, or because both
 * deadlines passed)? Such an event is permanently closed for ordinary organizer operations.
 */
export function isReviewClosed(d: Record<string, unknown> | null | undefined): boolean {
  const c = d?.reviewClosure as { source?: unknown } | null | undefined
  return !!c && typeof c === 'object' && (c.source === 'organizer' || c.source === 'deadline_expired')
}

/**
 * RD-REVIEW-02 — actions refused on a review-closed event. Restore / republish are the ordinary way
 * back to review from a cancelled-then-archived event; reopening a review closure needs an
 * authorized Super Admin action, which this workflow does not provide.
 */
export function blockedByReviewClosure(action: LifecycleAction): boolean {
  return action === 'restore' || action === 'republish' || action === 'resubmit'
}

export function isValidTransition(from: EventLifecycleStatus, to: EventLifecycleStatus): boolean {
  return (VALID_TRANSITIONS[from] ?? []).includes(to)
}

// ─── Derive lifecycleStatus from a raw Firestore document ─────────────────────
// Used for backward-compat: documents written before lifecycleStatus existed.

export function deriveLifecycleStatus(d: Record<string, unknown>): EventLifecycleStatus {
  if (typeof d.lifecycleStatus === 'string') return d.lifecycleStatus as EventLifecycleStatus
  // The legacy `status` field carries draft | pending_review | published — map it
  // faithfully. A draft still under review must NOT be treated as 'published'
  // (that mis-read was the root cause of the "'published' → 'published'" error).
  const s = typeof d.status === 'string' ? d.status : ''
  if (s === 'draft' || s === 'pending_review' || s === 'published') {
    return s as EventLifecycleStatus
  }
  return 'published'   // very old docs with no recognizable status → assume live
}

/**
 * Is this event archived? The ONE predicate every archive-aware reader should use.
 *
 * ═══ WHY deriveLifecycleStatus IS NOT ENOUGH ═════════════════════════════════
 * Archiving writes TWO fields: `lifecycleStatus: 'archived'` and, for backward
 * compatibility with every legacy `status === 'published'` reader, `status: 'draft'`.
 *
 * On a document written before `lifecycleStatus` existed, only the legacy field is present —
 * so `deriveLifecycleStatus` falls through to `status` and reports 'draft'. It can never
 * return 'archived' for such a document. A caller testing `!== 'archived'` therefore treats a
 * legacy archived event as live, and because archiving KEEPS `publishedAt`, the event sails
 * through any "ever published and not archived" filter. That is exactly how an archived test
 * event kept contributing registrations to the organizer dashboard.
 *
 * `archivedAt` closes it: archiving stamps it, and restore explicitly sets it back to null
 * (see lib/events/lifecycle.ts), so it is a reliable marker in both directions and on
 * documents of any vintage. Either signal alone is sufficient; requiring both would
 * reintroduce the gap.
 */
export function isArchivedEvent(d: Record<string, unknown>): boolean {
  return deriveLifecycleStatus(d) === 'archived' || d.archivedAt != null
}
