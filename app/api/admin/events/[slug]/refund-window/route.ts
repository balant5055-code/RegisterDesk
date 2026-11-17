// POST /api/admin/events/[slug]/refund-window
//
// RD-RRW — a Super Admin EXTENDS (window still open) or REOPENS (window already closed) the Event Wallet
// service-refund request window of ONE event, by setting a new deadline for submitting refund requests of its
// unused prepaid services.
//
// Authorization: requireSuperAdmin (ADMIN_UIDS only). An organizer, a team member or an ordinary admin (legacy
// `admin: true` claim) gets 403. Only POST is exported.
//
// Body: { deadlineAt: ISO-8601 string, reason: string (10–500 characters) }
//
// What it changes — and nothing else:
//   • events/{slug}.refundWindowOverride = { deadlineAt, reason, by, at, action, previousDeadlineAt }
//   • one append-only adminAuditLogs row (wallet_refund_window.extended | .reopened), in the SAME transaction.
// The override decides only the deadline for SUBMITTING new refund requests (lib/wallet/serviceRequestRules
// effectiveRefundWindow). Unused units, refund caps, the 2% deduction, approval limits, gateway refunds, wallet
// balances and payouts are computed exactly as before; the event's lifecycle and registrations are untouched;
// pending requests stay reviewable; accepted requests keep their recorded submission evidence.
//
// Validation (on the transactional snapshot):
//   • the event exists and has been manually closed (its closure instant is known) — an open event's window has not
//     started; a closure that is not recorded stays CLOSURE_DATE_UNKNOWN (an override cannot invent one);
//   • the new deadline is LATER than both now and the current effective deadline (an override never shortens a
//     window), and at most 720 hours from now.

import { NextRequest, NextResponse } from 'next/server'
import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { parseFinancialReason } from '@/lib/admin/financialReason'
import { stageAdminAudit } from '@/lib/admin/audit'
import { effectiveLifecycleStatus } from '@/lib/events/listingTabs'
import { isClosedLifecycle, REFUND_WINDOW_OVERRIDE_MAX_AHEAD_MS } from '@/lib/wallet/serviceRequestRules'
import {
  REFUND_WINDOW_OVERRIDE_FIELD, refundWindowFactsOf, everManuallyClosed, refundWindowSummary,
} from '@/lib/events/refundRequestWindow'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'Cache-Control': 'no-store' } as const
const SLUG = /^[A-Za-z0-9_-]{1,128}$/
/** A reason someone can act on later — longer than the generic financial minimum. */
const OVERRIDE_REASON_MIN = 10

type Rec = Record<string, unknown>
const fail = (status: number, code: string, error: string) => NextResponse.json({ error, code }, { status, headers: NO_STORE })

export async function POST(req: NextRequest, context: { params: Promise<{ slug: string }> }): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const adminUid = gate.uid

  const { slug } = await context.params
  if (!SLUG.test(slug)) return fail(404, 'EVENT_NOT_FOUND', 'Event not found.')

  let body: Rec
  try { body = await req.json() as Rec } catch { return fail(400, 'INVALID_JSON', 'Invalid JSON.') }
  const reason = parseFinancialReason(body?.reason)
  if (!reason.ok) return fail(400, reason.code, reason.error)
  if (reason.reason.length < OVERRIDE_REASON_MIN) {
    return fail(400, 'REASON_TOO_SHORT', `Explain why the window is being changed (at least ${OVERRIDE_REASON_MIN} characters).`)
  }
  const newMs = typeof body?.deadlineAt === 'string' ? Date.parse(body.deadlineAt) : NaN
  if (!Number.isFinite(newMs)) return fail(400, 'INVALID_DEADLINE', 'Enter the new deadline as a date and time.')

  const ref = adminDb.collection('events').doc(slug)
  type Outcome =
    | { ok: false; status: number; code: string; error: string }
    | { ok: true; action: 'extend' | 'reopen'; previousDeadlineMs: number | null }
  const outcome: Outcome = await adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { ok: false, status: 404, code: 'EVENT_NOT_FOUND', error: 'Event not found.' }
    const ev = snap.data() as Rec
    const lifecycle = effectiveLifecycleStatus(ev)
    if (!isClosedLifecycle(lifecycle) && !everManuallyClosed(ev)) {
      return { ok: false, status: 409, code: 'EVENT_NOT_CLOSED', error: 'This event has not been completed, cancelled or archived, so its refund request window has not started.' }
    }
    const facts = refundWindowFactsOf(ev)
    if (facts.closedAtMs === null || facts.effective.deadlineMs === null) {
      return { ok: false, status: 409, code: 'CLOSURE_DATE_UNKNOWN', error: 'This event’s closure time is not recorded, so its refund window cannot be set. Review it manually.' }
    }
    // The server clock, read inside the transaction (never a client time).
    const nowMs = Date.now()
    const current = facts.effective.deadlineMs
    if (newMs <= nowMs) return { ok: false, status: 400, code: 'DEADLINE_IN_PAST', error: 'The new deadline must be in the future.' }
    if (newMs <= current) return { ok: false, status: 400, code: 'DEADLINE_NOT_LATER', error: 'The new deadline must be later than the current deadline — an override can only extend or reopen the window.' }
    if (newMs > nowMs + REFUND_WINDOW_OVERRIDE_MAX_AHEAD_MS) return { ok: false, status: 400, code: 'DEADLINE_TOO_FAR', error: 'The new deadline can be at most 720 hours (30 days) from now.' }
    const action: 'extend' | 'reopen' = current <= nowMs ? 'reopen' : 'extend'

    tx.update(ref, {
      [REFUND_WINDOW_OVERRIDE_FIELD]: {
        deadlineAt: Timestamp.fromMillis(newMs), reason: reason.reason, by: adminUid, at: FieldValue.serverTimestamp(), action,
        previousDeadlineAt: Timestamp.fromMillis(current),
      },
      updatedAt: FieldValue.serverTimestamp(),
    })
    stageAdminAudit(tx, {
      adminUid, actorRole: 'super_admin',
      action: action === 'reopen' ? 'wallet_refund_window.reopened' : 'wallet_refund_window.extended',
      entityType: 'event', entityId: slug, reason: reason.reason,
      changedFields: [REFUND_WINDOW_OVERRIDE_FIELD],
      before: { deadlineAt: new Date(current).toISOString(), source: facts.effective.source, override: facts.override ? { deadlineAt: new Date(facts.override.deadlineMs).toISOString(), by: facts.override.by, reason: facts.override.reason } : null },
      after:  { deadlineAt: new Date(newMs).toISOString(), source: 'override' },
      metadata: {
        draftId: typeof ev.draftId === 'string' ? ev.draftId : null,
        organizerUid: typeof ev.uid === 'string' ? ev.uid : null,
        lifecycle,
        closedAt: new Date(facts.closedAtMs).toISOString(),
        previousDeadlineAt: new Date(current).toISOString(),
        newDeadlineAt: new Date(newMs).toISOString(),
        // The policy in force before this override (hours and where they came from).
        previousPolicy: { hours: facts.effective.hours, policyHours: facts.inputs.policyHours ?? null, lockedHours: facts.inputs.lockedHours ?? null, source: facts.effective.source },
        overrideAction: action,
      },
      correlation: { eventId: slug },
    })
    return { ok: true, action, previousDeadlineMs: current }
  })

  if (!outcome.ok) return fail(outcome.status, outcome.code, outcome.error)
  const after = await ref.get()
  const ev = after.data() as Rec
  return NextResponse.json({
    action: outcome.action,
    previousDeadlineAt: outcome.previousDeadlineMs === null ? null : new Date(outcome.previousDeadlineMs).toISOString(),
    refundWindow: refundWindowSummary(ev, effectiveLifecycleStatus(ev), isClosedLifecycle(effectiveLifecycleStatus(ev)), Date.now()),
  }, { headers: NO_STORE })
}
