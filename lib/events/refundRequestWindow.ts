// lib/events/refundRequestWindow.ts
// RD-RRW — THE Event Wallet SERVICE-refund request window rule, and its reader over an event's LIVE document.
//
// Scope: ONLY organizer requests to refund unused prepaid Event Wallet services (registration capacity, WhatsApp,
// certificates, photos, ID badges — lib/wallet/serviceRequests). Attendee ticket refunds, team member refunds,
// gateway processing and settlement / payout deadlines are separate and untouched.
//
// It lives under lib/events because it is a fact about an event's lifecycle (when it closed, which window applies,
// until when requests may be submitted) — it moves no money and reads no money record, so the lifecycle and the review
// notices may use it without importing a money module (tests/unit/reviewLifecycleContracts "financial isolation").
// lib/wallet/serviceRequestRules re-exports the rule, so the wallet keeps one import path.
//
// Three server-written fields on events/{slug} (none is on the client draft allow-list — firestore.rules
// draftWizardKeys — so a browser cannot set any of them):
//   refundRequestWindow   { mode: 'hours', hours, setAt, setBy }   the event's policy (organizer-chosen while the
//                         event is open, or the platform default stamped at first publish). Absent on every event
//                         published before RD-RRW ⇒ the legacy 24 hours.
//   refundWindowClosure   { closedAt, hours, source, recordedBy }    written ONCE, at the event's FIRST manual closure
//                         (lib/events/lifecycle): the closure instant and the hours then in force. Never overwritten —
//                         a restore keeps it, so restore → republish → cancel cannot start a fresh window.
//   refundWindowOverride  { deadlineAt, reason, by, at, action }      a Super Admin's extension / reopening for this
//                         event (app/api/admin/events/[slug]/refund-window), audited in adminAuditLogs.
//
// Pure and client-safe: no Firebase import (Timestamps are read by duck-typing toMillis).

import type { EventLifecycleStatus } from '@/types/events'

type Rec = Record<string, unknown>
const rec = (v: unknown): Rec | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Rec : null)

// ── The event-service refund window: 24 HOURS from closure (2026-10-06; D6 had 30 days) ──────────
// RD-RRW (configurable refund request window) — 24 hours is now the LEGACY default: an event with no
// policy of its own (every event published before RD-RRW) keeps exactly 24 hours. New events get the
// platform default (Business Configuration › wallet.serviceRefundWindowHours) stamped at their first
// publish; the organizer may choose another allowed window while the event is open; the hours in force
// are LOCKED at the event's first manual closure; a Super Admin may extend or reopen the window for one
// event. Every surface (eligibility, submission, Wallet, Super Admin views, emails) derives the deadline
// from effectiveRefundWindow below — nothing else does deadline arithmetic.
export const REFUND_WINDOW_HOURS = 24
export const REFUND_WINDOW_MS = REFUND_WINDOW_HOURS * 3_600_000
/** RD-RRW — the allowed range for an event's window and for the platform default (whole hours). */
export const REFUND_WINDOW_MIN_HOURS = 1
export const REFUND_WINDOW_MAX_HOURS = 720
/** RD-RRW — the windows offered as presets (24 h, 48 h, 72 h, 7 days); any whole hour in range is allowed. */
export const REFUND_WINDOW_PRESET_HOURS: readonly number[] = [24, 48, 72, 168]
/** RD-RRW — a Super Admin override may set a deadline at most this far after the moment it is decided. */
export const REFUND_WINDOW_OVERRIDE_MAX_AHEAD_MS = REFUND_WINDOW_MAX_HOURS * 3_600_000

/** Pure. A valid window length: a whole number of hours from 1 to 720. */
export function isValidRefundWindowHours(h: unknown): h is number {
  return typeof h === 'number' && Number.isInteger(h) && h >= REFUND_WINDOW_MIN_HOURS && h <= REFUND_WINDOW_MAX_HOURS
}

/** Pure. "24 hours", "1 hour", "7 days", "30 days" — the window as people read it. */
export function refundWindowLabel(hours: number): string {
  if (hours >= 168 && hours % 24 === 0) return `${hours / 24} days`
  return `${hours} hour${hours === 1 ? '' : 's'}`
}

/**
 * Pure. The instant the event CLOSED, in ms, from the stamps the only lifecycle writer
 * (lib/events/lifecycle applyLifecycleTransition) sets with the server clock: completedAt,
 * cancelledAt, archivedAt. Completed / cancelled can only move on to archived, so the FIRST closure
 * stamp is the closure; the only way back is restore (which stamps restoredAt), so stamps from before
 * the last restore belong to an earlier closure and are ignored. null when none is recorded.
 *
 * RD-RRW — `firstManualClosureMs` is the closure RECORDED at the event's first manual closure
 * (lib/events/refundRequestWindow REFUND_WINDOW_CLOSURE_FIELD). When present it wins: a restore no longer
 * erases the first closure, so restore → republish → cancel can never start a fresh window.
 */
export function eventClosedAtMs(stamps: { completedAt: number | null; cancelledAt: number | null; archivedAt: number | null; restoredAt: number | null; cancelledAutomatically?: boolean; firstManualClosureMs?: number | null }): number | null {
  if (typeof stamps.firstManualClosureMs === 'number' && Number.isFinite(stamps.firstManualClosureMs)) return stamps.firstManualClosureMs
  const after = stamps.restoredAt ?? -Infinity
  // UCR-1 — an AUTOMATIC cancellation (review deadline expired) is not a closure by the organizer: it never
  // starts the refund window; the organizer's own later archive does.
  const closes = [stamps.completedAt, stamps.cancelledAutomatically ? null : stamps.cancelledAt, stamps.archivedAt].filter((t): t is number => t !== null && t > after)
  return closes.length ? Math.min(...closes) : null
}

/**
 * RD-RRW — what decides one event's window, read from its LIVE (server-written) document by
 * lib/events/refundRequestWindow refundWindowFactsOf. All optional: absent means "not set".
 *   lockedHours         the hours recorded at the first manual closure (wins over the event policy)
 *   policyHours         the event's own policy (organizer-chosen, or the platform default stamped at publish)
 *   overrideDeadlineMs  a Super Admin's deadline for THIS event
 */
export interface RefundWindowInputs {
  lockedHours?:        number | null
  policyHours?:        number | null
  overrideDeadlineMs?: number | null
}

export type RefundWindowSource = 'override' | 'locked' | 'event' | 'legacy'

export interface EffectiveRefundWindow {
  closedAtMs: number | null
  /** The window length in force (locked → event policy → legacy 24). */
  hours:      number
  /** Exclusive deadline; null when the closure is unknown (CLOSURE_DATE_UNKNOWN — never "open"). */
  deadlineMs: number | null
  /** Where the deadline came from. */
  source:     RefundWindowSource
  /** A Super Admin override decides the deadline. */
  overridden: boolean
}

/**
 * Pure — THE deadline rule. Precedence:
 *   1. a Super Admin override for this event — only when LATER than the computed deadline (an override
 *      extends or reopens; it never shortens a window);
 *   2. closure + the hours LOCKED at the first manual closure;
 *   3. closure + the event's own policy;
 *   4. closure + 24 hours (legacy: no policy).
 * Invalid / out-of-range hours are ignored (they fall through), so a missing or corrupt value can never
 * mean "unlimited". An unknown closure gives no deadline — an override cannot invent one.
 */
export function effectiveRefundWindow(closedAtMs: number | null, w: RefundWindowInputs = {}): EffectiveRefundWindow {
  const locked = isValidRefundWindowHours(w.lockedHours) ? w.lockedHours : null
  const policy = isValidRefundWindowHours(w.policyHours) ? w.policyHours : null
  const hours  = locked ?? policy ?? REFUND_WINDOW_HOURS
  const base: RefundWindowSource = locked !== null ? 'locked' : policy !== null ? 'event' : 'legacy'
  if (closedAtMs === null) return { closedAtMs: null, hours, deadlineMs: null, source: base, overridden: false }
  const computed = closedAtMs + hours * 3_600_000
  const o = w.overrideDeadlineMs
  if (typeof o === 'number' && Number.isFinite(o) && o > computed) {
    return { closedAtMs, hours, deadlineMs: o, source: 'override', overridden: true }
  }
  return { closedAtMs, hours, deadlineMs: computed, source: base, overridden: false }
}

/**
 * Pure. The instant the refund window CLOSES, or null when the closure is unknown. Without `w` this is the
 * legacy closure + 24 h. Exclusive: a request submitted strictly BEFORE it is in time; at or after it is not.
 */
export const refundDeadlineMs = (closedAtMs: number | null, w?: RefundWindowInputs) => effectiveRefundWindow(closedAtMs, w).deadlineMs

/** Pure. Was a refund request submitted at `atMs` inside the window? (null deadline ⇒ unknown) */
export const withinRefundWindow = (atMs: number, closedAtMs: number | null, w?: RefundWindowInputs): boolean | null => {
  const deadline = refundDeadlineMs(closedAtMs, w)
  return deadline === null ? null : atMs < deadline
}

export const REFUND_REQUEST_WINDOW_FIELD  = 'refundRequestWindow'
export const REFUND_WINDOW_CLOSURE_FIELD  = 'refundWindowClosure'
export const REFUND_WINDOW_OVERRIDE_FIELD = 'refundWindowOverride'


/** Pure. A Firestore Timestamp (or a millisecond number) → ms; anything else → null. */
export function timeMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (v && typeof (v as { toMillis?: unknown }).toMillis === 'function') {
    const ms = (v as { toMillis: () => number }).toMillis()
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/** UCR-1 — cancelled AUTOMATICALLY because both review deadlines passed (lib/events/lifecycle expire_review). */
export const isAutoCancelled = (d: Rec): boolean => rec(d.reviewClosure)?.source === 'deadline_expired'

/** Pure. The event's policy hours, or null when absent / invalid (⇒ never "unlimited"). */
export function policyHoursOf(d: Rec | null | undefined): number | null {
  const p = rec(d?.[REFUND_REQUEST_WINDOW_FIELD])
  return p && p.mode === 'hours' && isValidRefundWindowHours(p.hours) ? p.hours : null
}

/** Pure. The first-manual-closure record, or null when none was written (or it is unreadable). */
export function closureRecordOf(d: Rec | null | undefined): { closedAtMs: number; hours: number | null } | null {
  const c = rec(d?.[REFUND_WINDOW_CLOSURE_FIELD])
  const closedAtMs = c ? timeMs(c.closedAt) : null
  if (!c || closedAtMs === null) return null
  return { closedAtMs, hours: isValidRefundWindowHours(c.hours) ? c.hours : null }
}

export interface RefundWindowOverride { deadlineMs: number; reason: string; by: string; atMs: number | null; action: 'extend' | 'reopen' | null }

/** Pure. The Super Admin override, or null when absent / unreadable. */
export function overrideOf(d: Rec | null | undefined): RefundWindowOverride | null {
  const o = rec(d?.[REFUND_WINDOW_OVERRIDE_FIELD])
  const deadlineMs = o ? timeMs(o.deadlineAt) : null
  if (!o || deadlineMs === null) return null
  return {
    deadlineMs,
    reason: typeof o.reason === 'string' ? o.reason : '',
    by:     typeof o.by === 'string' ? o.by : '',
    atMs:   timeMs(o.at),
    action: o.action === 'extend' || o.action === 'reopen' ? o.action : null,
  }
}

/**
 * Pure. The closure instant the window runs from: the recorded first manual closure, else the EARLIEST manual closure
 * stamp — a restore no longer starts a new closure (RD-RRW: the first valid manual closure is authoritative; before,
 * stamps from before the last restore were ignored, so archive → restore → re-close re-opened the window). An event
 * closed and restored before RD-RRW is held to the earliest closure its stamps still show (a restore clears archivedAt,
 * so an archive-only first closure that was restored before RD-RRW can no longer be seen — see the release notes).
 */
export function closedAtOf(d: Rec): number | null {
  return eventClosedAtMs({
    completedAt: timeMs(d.completedAt), cancelledAt: timeMs(d.cancelledAt), archivedAt: timeMs(d.archivedAt),
    restoredAt: null, cancelledAutomatically: isAutoCancelled(d),
    firstManualClosureMs: closureRecordOf(d)?.closedAtMs ?? null,
  })
}

/** Pure. The rule's inputs for one live event document. */
export function refundWindowInputsOf(d: Rec | null | undefined): RefundWindowInputs {
  return {
    lockedHours:        closureRecordOf(d)?.hours ?? null,
    policyHours:        policyHoursOf(d),
    overrideDeadlineMs: overrideOf(d)?.deadlineMs ?? null,
  }
}

export interface RefundWindowFacts {
  closedAtMs: number | null
  inputs:     RefundWindowInputs
  effective:  EffectiveRefundWindow
  override:   RefundWindowOverride | null
}

/** Pure — everything one live event says about its window. THE reader every server surface uses. */
export function refundWindowFactsOf(d: Rec | null | undefined): RefundWindowFacts {
  const closedAtMs = d ? closedAtOf(d) : null
  const inputs = refundWindowInputsOf(d)
  return { closedAtMs, inputs, effective: effectiveRefundWindow(closedAtMs, inputs), override: overrideOf(d) }
}

/** RD-RRW — what every screen shows about one event's window (organizer settings, Super Admin wallet). */
export interface RefundWindowSummary {
  /** The event is closed for requests now (completed / cancelled / archived). */
  closed:              boolean
  /** Closed AUTOMATICALLY (review deadline): no refund until the organizer archives it (UCR-1). */
  closedAutomatically: boolean
  closedAt:            string | null
  hours:               number
  source:              RefundWindowSource
  deadlineAt:          string | null
  /** The SAME verdict the submission check gives at `nowMs`: true open, false closed, null not applicable / unknown. */
  open:                boolean | null
  overridden:          boolean
  /** The event's own policy hours (null ⇒ none: the legacy 24 hours apply). */
  policyHours:         number | null
  /** The hours recorded at the first manual closure (null ⇒ not closed yet, or closed before RD-RRW). */
  lockedHours:         number | null
  /** The organizer can no longer change the policy (the event was manually closed at least once). */
  policyLocked:        boolean
  override:            { deadlineAt: string; reason: string; by: string; at: string | null; action: 'extend' | 'reopen' | null } | null
}

/** Pure. The summary for one live event document at `nowMs`, given its effective lifecycle status. */
export function refundWindowSummary(d: Rec | null | undefined, lifecycle: EventLifecycleStatus | string, closed: boolean, nowMs: number): RefundWindowSummary {
  const f = refundWindowFactsOf(d)
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
  return {
    closed,
    closedAutomatically: closed && lifecycle === 'cancelled' && !!d && isAutoCancelled(d),
    closedAt: iso(f.closedAtMs),
    hours: f.effective.hours,
    source: f.effective.source,
    deadlineAt: iso(f.effective.deadlineMs),
    open: closed ? (f.effective.deadlineMs === null ? null : nowMs < f.effective.deadlineMs) : null,
    overridden: f.effective.overridden,
    policyHours: f.inputs.policyHours ?? null,
    lockedHours: f.inputs.lockedHours ?? null,
    policyLocked: everManuallyClosed(d),
    override: f.override ? { deadlineAt: new Date(f.override.deadlineMs).toISOString(), reason: f.override.reason, by: f.override.by, at: iso(f.override.atMs), action: f.override.action } : null,
  }
}

/**
 * Pure. Has this event EVER been manually closed? (the organizer's policy is then locked). True when the
 * first-closure record exists, or — for an event closed before RD-RRW — when any manual closure stamp exists,
 * including one from before a restore (a restored event was closed once; its window is spent).
 */
export function everManuallyClosed(d: Rec | null | undefined): boolean {
  if (!d) return false
  if (closureRecordOf(d)) return true
  return eventClosedAtMs({
    completedAt: timeMs(d.completedAt), cancelledAt: timeMs(d.cancelledAt), archivedAt: timeMs(d.archivedAt),
    restoredAt: null, cancelledAutomatically: isAutoCancelled(d),
  }) !== null
}

/**
 * Pure. The closure record to write when a MANUAL closure (or a restore) happens on `d`, or null when one already
 * exists (written once, never overwritten). `closingNowAt` is what the caller stamps as this transition's closure
 * time (the same serverTimestamp sentinel the lifecycle stamps use); it is used only when no earlier manual
 * closure is recorded in the stamps. `toTimestamp` turns an earlier closure's ms into the caller's Timestamp type.
 */
export function closureRecordToWrite<T>(
  d: Rec,
  closingNowAt: T | null,
  toTimestamp: (ms: number) => T,
): { closedAt: T; hours: number; source: 'event' | 'legacy' } | null {
  if (closureRecordOf(d)) return null
  // The earliest manual closure already in the stamps (a legacy event closed before RD-RRW, or the completion
  // of an event now being archived) — including one from before a restore.
  const earlier = eventClosedAtMs({
    completedAt: timeMs(d.completedAt), cancelledAt: timeMs(d.cancelledAt), archivedAt: timeMs(d.archivedAt),
    restoredAt: null, cancelledAutomatically: isAutoCancelled(d),
  })
  const closedAt = earlier !== null ? toTimestamp(earlier) : closingNowAt
  if (closedAt === null) return null
  const policy = policyHoursOf(d)
  return { closedAt, hours: policy ?? effectiveRefundWindow(null).hours, source: policy !== null ? 'event' : 'legacy' }
}
