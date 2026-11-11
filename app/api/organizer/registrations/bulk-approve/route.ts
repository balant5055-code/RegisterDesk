// POST /api/organizer/registrations/bulk-approve
//
// Bulk-approves up to 200 pending registrations in one request.
// Body: { registrationIds: string[] }
//
// Only registrations with status === 'pending' belonging to the authenticated
// organizer are processed. Non-pending or foreign registrations are skipped
// with a per-item reason, never causing the whole batch to fail.
//
// Side-effects (all fire-and-forget — never block the response):
//   - registrationCounters.totalCount incremented by succeeded count
//   - Confirmation email sent to each approved attendee
//   - Audit entry written for each approved registration

import { NextRequest, NextResponse }     from 'next/server'
import { FieldValue }                     from 'firebase-admin/firestore'
import { adminDb }             from '@/lib/firebase/admin'
import { authorizeWorkspace }             from '@/lib/team/workspace'
import { sendApprovalWhatsAppBatch, APPROVAL_WA_ROUTE_BUDGET_MS } from '@/lib/registrations/approvalWhatsApp'
import { runAfterResponse }               from '@/lib/server/afterResponse'
import {
  approveRegistration,
  RegistrationNotFoundError, UnauthorizedCancellationError,
  NotPendingError, CapacityBlocksApprovalError, PaymentNotApprovableError,
} from '@/lib/firebase/firestore/registrations'
import type { RegistrationDocument, AuditAction } from '@/lib/registrations/types'
import { confirmationOutboxId, scheduleAttendeeDelivery } from '@/lib/notifications/attendeeOutbox'

// Sequential per-id approval keeps counter contention off a single event's
// counter doc; ≤200 admin-triggered approvals fit comfortably in the budget.
export const maxDuration = 60

// ─── Response type ────────────────────────────────────────────────────────────

export interface BulkApproveResponse {
  success:   boolean
  processed: number
  succeeded: number
  failed:    number
  error?:    string
  results:   { id: string; success: boolean; reason?: string }[]
}

// ─── Handler ──────────────────────────────────────────────────────────────────

export async function POST(req: NextRequest): Promise<NextResponse<BulkApproveResponse>> {
  const empty = (error: string, status: number): NextResponse<BulkApproveResponse> =>
    NextResponse.json({ success: false, processed: 0, succeeded: 0, failed: 0, error, results: [] }, { status })

  // ── 1. Auth ────────────────────────────────────────────────────────────────
  const startedAt = Date.now()   // RD-B11 D2 — the WhatsApp sends below share this request's budget
  const authz = await authorizeWorkspace(req, 'registrations')
  if (!authz.ok) return empty(authz.error ?? 'Unauthorized', authz.status)
  const uid = authz.workspaceUid
  const callerUid = authz.callerUid

  // ── 2. Parse body ──────────────────────────────────────────────────────────
  let registrationIds: string[]
  try {
    const body = await req.json() as { registrationIds?: unknown }
    if (!Array.isArray(body.registrationIds) || body.registrationIds.length === 0) {
      return empty('registrationIds must be a non-empty array', 400)
    }
    // De-dup BEFORE the cap so a duplicated id can't be processed twice.
    registrationIds = [...new Set(
      (body.registrationIds as unknown[]).filter((id): id is string => typeof id === 'string'),
    )].slice(0, 200)
  } catch {
    return empty('Invalid request body', 400)
  }

  // ── 3. Load registrations (for the confirmation-email payload) ─────────────
  const regSnaps = await Promise.all(
    registrationIds.map(id => adminDb.collection('registrations').doc(id).get()),
  )
  const regById = new Map<string, RegistrationDocument>()
  regSnaps.forEach((snap, i) => {
    if (snap.exists) regById.set(registrationIds[i], snap.data() as RegistrationDocument)
  })

  // ── 4. Approve each via the canonical transactional service ────────────────
  // approveRegistration enforces ownership + status==='pending' + EVENT/PASS
  // CAPACITY (manual-approval doesn't reserve at creation) and maintains the
  // counter (totalCount/passCounts up, pendingCount down) atomically + exactly
  // once. Reusing it keeps bulk-approve identical to single-approve — the prior
  // hand-rolled batch skipped the capacity guard and pendingCount, and could
  // double-count. Sequential to avoid contending one event's counter doc.
  const eligible: Array<{ id: string; data: RegistrationDocument }> = []
  const results:  { id: string; success: boolean; reason?: string }[] = []

  for (const id of registrationIds) {
    try {
      await approveRegistration(id, uid)
      const data = regById.get(id)
      if (data) eligible.push({ id, data })
      results.push({ id, success: true })
    } catch (err) {
      let reason = 'Approval failed'
      if      (err instanceof RegistrationNotFoundError)     reason = 'Not found'
      else if (err instanceof UnauthorizedCancellationError) reason = 'Forbidden'
      else if (err instanceof NotPendingError)               reason = 'Not pending'
      else if (err instanceof PaymentNotApprovableError)     reason = err.reason === 'REFUND_IN_PROGRESS' ? 'Refund in progress' : 'Refunded'   // RD-B11 D1
      else if (err instanceof CapacityBlocksApprovalError)   reason = err.reason === 'LICENCE_INACTIVE' ? 'Licence not active' : err.reason === 'PASS_CAPACITY_FULL' ? 'Pass full' : 'Event full'
      else console.error('[bulk-approve] approve error:', { id, err })
      results.push({ id, success: false, reason })
    }
  }

  if (eligible.length === 0) {
    const failed = results.filter(r => !r.success).length
    return NextResponse.json({ success: true, processed: registrationIds.length, succeeded: 0, failed, results })
  }

  // ── 5. Confirmation emails ────────────────────────────────────────────────
  // PL-A8C — each approval above staged its email durably IN its approval transaction (reg_confirm_{id}); they are
  // delivered right after the response (sequentially), and by the ops-alerts cron for anything not reached. The same
  // REGISTRATION_APPROVED template as the single approval (lib/registrations/sendApprovalEmail) — no second copy here.
  scheduleAttendeeDelivery(...eligible.map(e => confirmationOutboxId(e.id)))

  // ── 5b. RD-B6 Task 8 — the attendee WhatsApp confirmations, independent of the emails, only for
  // registrations whose approval committed above. Sequential (one prepaid hold at a time per event),
  // kept alive past the response by after(). Billing and duplicate protection live in the sender.
  // RD-B11 D2 — every approval above queued its WhatsApp durably (approveRegistration). Send what
  // fits in this request's budget; anything not reached stays queued and the registration-bulk cron
  // sends it (drainApprovalWhatsApp) — never lost, never sent twice.
  await runAfterResponse(`whatsapp-bulk-approval ${eligible.length}`, () =>
    sendApprovalWhatsAppBatch(eligible.map(e => e.id), startedAt + APPROVAL_WA_ROUTE_BUDGET_MS))

  // ── 6. Audit (fire-and-forget) ─────────────────────────────────────────────
  void writeBulkAudit(eligible.map(e => e.id), 'approved', callerUid, uid)

  // (per-item results were already recorded in the approval loop above)
  const failed = results.filter(r => !r.success).length
  return NextResponse.json({
    success:   true,
    processed: registrationIds.length,
    succeeded: eligible.length,
    failed,
    results,
  })
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function writeBulkAudit(ids: string[], action: AuditAction, callerUid: string, uid: string): Promise<void> {
  try {
    const auditBatch = adminDb.batch()
    const ts = FieldValue.serverTimestamp()
    for (const id of ids) {
      const ref = adminDb.collection('registrations').doc(id).collection('auditLog').doc()
      auditBatch.set(ref, { id: ref.id, action, actor: callerUid, actorType: 'organizer', workspaceUid: uid, timestamp: ts })
    }
    await auditBatch.commit()
  } catch (err) {
    console.error('[bulk-approve] audit batch error:', err)
  }
}
