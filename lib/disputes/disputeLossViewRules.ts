// P2.3 · WS4-B step 5 — the PURE rules of the Super Admin dispute LOSS VIEW (no Admin SDK). The server module is
// lib/disputes/disputeLossView.ts (GET /api/admin/disputes/[disputeId]/loss).
//
// The view is INFORMATIONAL. Eligibility itself is never decided here: it comes from the existing authoritative helpers
// (resumeBlockers / finalizeBlockers / resumeLockState / resumeTakeoverRecoverable …) evaluated by the server module on one
// read-only snapshot. This file only derives the PROCESSING phase from the persisted lossResume record, picks a recommended
// action when EXACTLY ONE action is eligible, and fails closed when the view cannot be evaluated. Every POST re-proves
// everything regardless of what this view said.

import {
  resumeGenerationOf, timestampMillis, RESUME_LIVE_STATES, RESUME_TERMINAL_STATES, RESUME_LOCK_MS,
  RESUME_LOSS_ACTION, CONFIRM_LOSS_ACTION, CONFIRM_PARTIAL_LOSS_ACTION,
} from '@/lib/disputes/disputeLossResumeRules'
import { FINALIZE_LOSS_ACTION } from '@/lib/disputes/disputeLossFinalizeRules'

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? v as Doc : {})

// WS4-C — confirm_partial_loss joins the actions (its eligibility is resumeBlockers mode 'partial')
export const LOSS_ACTION_KEYS = [FINALIZE_LOSS_ACTION, RESUME_LOSS_ACTION, CONFIRM_LOSS_ACTION, CONFIRM_PARTIAL_LOSS_ACTION] as const
export type LossActionKey = typeof LOSS_ACTION_KEYS[number]

/** the stable blocker of a view that could not be evaluated safely */
export const EVALUATION_UNAVAILABLE = 'evaluation_unavailable'
export const EVALUATION_UNAVAILABLE_LABEL = 'The financial view could not be evaluated safely — no action is shown as available. Refresh, and investigate if it persists.'

export interface LossActionEligibility {
  eligible: boolean
  blockers: Array<{ code: string; label: string }>
  /** resume / confirm: a NEW request would take over an EXPIRED lease of another request */
  takeover: boolean
  /** resume / confirm: that takeover may only complete the bookkeeping (the reversal already committed) — never reverses */
  bookkeepingOnly: boolean
  /** the blockers a bookkeeping-only takeover sets aside (the reversal already committed), shown for transparency */
  setAsideBlockers: Array<{ code: string; label: string }>
}
export type LossActions = Record<LossActionKey, LossActionEligibility>

/** PURE — every action ineligible with the stable fail-closed blocker */
export function failClosedActions(): LossActions {
  const blocked = (): LossActionEligibility => ({ eligible: false, blockers: [{ code: EVALUATION_UNAVAILABLE, label: EVALUATION_UNAVAILABLE_LABEL }], takeover: false, bookkeepingOnly: false, setAsideBlockers: [] })
  return { [FINALIZE_LOSS_ACTION]: blocked(), [RESUME_LOSS_ACTION]: blocked(), [CONFIRM_LOSS_ACTION]: blocked(), [CONFIRM_PARTIAL_LOSS_ACTION]: blocked() } as LossActions
}

/** PURE — the recommended action ONLY when exactly one action is eligible (none or several ⇒ null: never guess) */
export function recommendLossAction(actions: Partial<Record<LossActionKey, { eligible: boolean }>>): LossActionKey | null {
  const eligible = LOSS_ACTION_KEYS.filter(k => actions[k]?.eligible === true)
  return eligible.length === 1 ? eligible[0] : null
}

export type LossProcessingPhase =
  | 'idle' | 'authorized' | 'executing' | 'lease_expired'
  | 'reversal_committed_completion_pending' | 'loss_applied_completion_pending'
  | 'completed' | 'not_completed' | 'refused' | 'record_invalid'

export interface LossProcessing {
  phase: LossProcessingPhase
  /** the persisted lossResume.state as recorded (null when there is no record) */
  state: string | null
  action: string | null
  generation: number | null
  /** the last 6 characters of the request id only */
  requestIdTail: string | null
  leaseStartedAtMs: number | null
  leaseExpiresAtMs: number | null
  leaseExpired: boolean | null
  outcome: string | null
}

export const requestIdTail = (v: unknown): string | null => (typeof v === 'string' && v ? v.slice(-6) : null)

/**
 * PURE — the processing phase, from the PERSISTED lossResume record and the records read with it (no invented transitions):
 *   no record → idle · malformed generation / lease / state → record_invalid · terminal → completed / not_completed / refused
 *   live (authorized | executing):
 *     loss already applied            → loss_applied_completion_pending   (only the owner's completion is missing)
 *     settlement row 'disputed'       → reversal_committed_completion_pending (the reversal committed; summary / completion missing)
 *     lease older than RESUME_LOCK_MS → lease_expired                      (nothing committed; a takeover may run the reversal)
 *     otherwise                       → authorized | executing
 * Lease ages use the SERVER read time (nowMs) and the server timestamps on the record, exactly like resumeLockState.
 */
export function deriveLossProcessing(input: { lossResume: unknown; nowMs: number; rowStatus: unknown; lossApplied: unknown }): LossProcessing {
  const none: LossProcessing = { phase: 'idle', state: null, action: null, generation: null, requestIdTail: null, leaseStartedAtMs: null, leaseExpiresAtMs: null, leaseExpired: null, outcome: null }
  const raw = input.lossResume
  if (raw === undefined || raw === null) return none
  const lr = rec(raw)
  const base: LossProcessing = {
    ...none, state: typeof lr.state === 'string' ? lr.state : null,
    action: typeof lr.action === 'string' ? lr.action : (typeof lr.state === 'string' ? RESUME_LOSS_ACTION : null),
    generation: typeof lr.generation === 'number' ? lr.generation : null, requestIdTail: requestIdTail(lr.requestId),
    outcome: typeof lr.outcome === 'string' ? lr.outcome : null,
  }
  if (typeof raw !== 'object' || Array.isArray(raw) || resumeGenerationOf(raw) === null) return { ...base, phase: 'record_invalid' }
  const state = String(lr.state)
  if (RESUME_TERMINAL_STATES.includes(state)) return { ...base, phase: state as 'completed' | 'not_completed' | 'refused' }
  if (!RESUME_LIVE_STATES.includes(state)) return { ...base, phase: 'record_invalid' }
  const leaseStartedAtMs = timestampMillis(state === 'executing' ? lr.executingAt : lr.authorizedAt)
  if (leaseStartedAtMs === null || !Number.isFinite(input.nowMs)) return { ...base, phase: 'record_invalid' }
  const leaseExpiresAtMs = leaseStartedAtMs + RESUME_LOCK_MS
  const leaseExpired = input.nowMs - leaseStartedAtMs >= RESUME_LOCK_MS                 // the same boundary as resumeLockState
  const live = { ...base, leaseStartedAtMs, leaseExpiresAtMs, leaseExpired }
  if (input.lossApplied === true) return { ...live, phase: 'loss_applied_completion_pending' }
  if (input.rowStatus === 'disputed') return { ...live, phase: 'reversal_committed_completion_pending' }
  if (leaseExpired) return { ...live, phase: 'lease_expired' }
  return { ...live, phase: state as 'authorized' | 'executing' }
}

/** the keys the view response may carry at its top level — pinned so no payer / payload field slips in */
export const LOSS_VIEW_KEYS = [
  'disputeId', 'evaluatedAt', 'evaluation', 'dispute', 'evidence', 'identity', 'amounts', 'settlement', 'loss', 'clawback',
  'actions', 'recommended', 'processing', 'recovery', 'confirmation', 'history', 'historyCapped',
] as const
