// RD-B6 Task 8 · the attendee WhatsApp confirmation when an organizer APPROVES a registration.
// SERVER ONLY. Never throws.
//
// A registration under manual approval sends nothing at registration (free: /submit; paid:
// settleCapturedRegistration) — its confirmation is sent on approval. The approval email path is
// email-only, so approved attendees never got the WhatsApp confirmation at all.
//
// This calls the SAME sender the registration confirmation uses (sendWhatsAppConfirmation), with the
// verified-active `registration_confirmation` template (it carries the ticket code — on approval the
// registration IS confirmed). So the event switch, the prepaid allowance (20 paise + 18% GST per
// accepted message, held before the send, charged only on Meta's acceptance), the one-attempt
// guard and the acceptance / webhook recovery all apply unchanged. No new template, no rejection
// message (its template is not verified in WhatsApp Manager).
//
// Called only AFTER approveRegistration committed, and it re-reads the registration: anything not
// `confirmed` sends nothing. Duplicates are impossible three ways — a second approval of the same
// registration is refused (NotPendingError) before reaching here; the sender's `whatsappStatus` guard
// allows one attempt per registration; and its funding hold is keyed per registration, so a
// concurrent duplicate finds it already held and does not send.

// ═══ RD-B11 D2 · DURABLE DISPATCH ═══════════════════════════════════════════════════════════════
// A bulk approval used to send every message in one after() loop that shares the request's 60 s
// budget, so a large batch silently lost the tail (no status, no log, no retry). Now:
//   • approveRegistration stamps `approvalWhatsAppState: 'queued'` IN the approval transaction;
//   • the approve routes send right after the response (bulk: within a time budget);
//   • the registration-bulk cron sends anything still queued after a grace period, and re-drives
//     an attempt left 'sending' by an interrupted instance (drainApprovalWhatsApp).
// Each attempt is claimed transactionally (queued → sending → done), so two drivers never send
// the same registration together. If an interrupted attempt already took the prepaid hold, it
// cannot be known whether Meta was called: the registration is marked 'unknown' — the existing
// "confirm delivery, then retry" path — never re-sent blindly and never charged twice.

import { FieldPath, FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { sendWhatsAppConfirmation, recordUnknownOutcome } from './sendWhatsAppConfirmation'
import type { RegistrationDocument } from './types'

/** The route's own after() gets the first attempt; the cron sends what is still queued after this. */
export const APPROVAL_WA_QUEUE_GRACE_MS   = 2 * 60_000
/** An attempt 'sending' for this long was interrupted (every runtime is capped at 60 s). */
export const APPROVAL_WA_STALE_SENDING_MS = 10 * 60_000
/** The bulk route stops sending in its own request after this; the rest stay queued for the cron. */
export const APPROVAL_WA_ROUTE_BUDGET_MS  = 40_000

const INTERRUPTED_REASON = 'Approval WhatsApp was interrupted after the credit was reserved — confirm delivery before retrying'

type Claim = 'claimed' | 'skip'

const atMillis = (v: unknown): number => v instanceof Timestamp ? v.toMillis() : 0

/**
 * queued (or legacy: no state) → sending; a 'sending' attempt only when recovering AND still stale
 * inside this transaction (verification pass): two recoverers can never both claim the same attempt,
 * because the first one's claim refreshes approvalWhatsAppAt.
 */
async function claim(regRef: FirebaseFirestore.DocumentReference, recoverInterrupted: boolean): Promise<{ claim: Claim; reg?: RegistrationDocument }> {
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(regRef)
    if (!snap.exists) return { claim: 'skip' as const }
    const reg = snap.data() as RegistrationDocument
    const state = reg.approvalWhatsAppState
    if (state === 'done') return { claim: 'skip' as const }
    if (state === 'sending' && !recoverInterrupted) return { claim: 'skip' as const }
    if (state === 'sending' && Date.now() - atMillis(reg.approvalWhatsAppAt) < APPROVAL_WA_STALE_SENDING_MS) return { claim: 'skip' as const }
    if (reg.status !== 'confirmed') {
      // Nothing to send for a registration that is no longer confirmed — close the marker.
      if (state) txn.update(regRef, { approvalWhatsAppState: 'done', approvalWhatsAppAt: FieldValue.serverTimestamp() })
      return { claim: 'skip' as const }
    }
    txn.update(regRef, { approvalWhatsAppState: 'sending', approvalWhatsAppAt: FieldValue.serverTimestamp() })
    return { claim: 'claimed' as const, reg }
  })
}

export async function sendApprovalWhatsApp(registrationId: string, opts: { recoverInterrupted?: boolean; deadlineMs?: number } = {}): Promise<void> {
  try {
    const regRef = adminDb.collection('registrations').doc(registrationId)
    const { claim: c, reg } = await claim(regRef, opts.recoverInterrupted === true)
    if (c !== 'claimed' || !reg) return
    const args = {
      registrationId,
      organizerUid: reg.organizerUid,
      eventSlug:    reg.eventSlug,
      attendeeName: reg.attendee?.name ?? '',
      eventName:    reg.eventName,
      ticketCode:   reg.ticketCode,
    }
    const outcome = await sendWhatsAppConfirmation(args, { teamDeadlineMs: opts.deadlineMs })
    // Recovering an interrupted attempt that had already reserved the credit: delivery is UNKNOWN. The
    // registration status AND the deterministic comm-log row are written together (the same rule the
    // Meta-timeout path uses — never over an accepted 'sent'), so the organizer can confirm delivery and
    // retry from WhatsApp logs; the hold is kept for Meta's webhook to settle.
    if (opts.recoverInterrupted && outcome === 'already_held' && !reg.whatsappStatus) {
      await recordUnknownOutcome(args, reg.attendee?.email ?? '', reg.attendee?.phone?.trim() ?? '', `wa_reg_${registrationId}`, INTERRUPTED_REASON, 'interrupted before the outcome was recorded')
    }
    await regRef.update({ approvalWhatsAppState: 'done', approvalWhatsAppAt: FieldValue.serverTimestamp() })
  } catch (err) {
    // Left 'sending' (or 'queued'): the cron re-drives it — the sender's guards prevent a duplicate.
    console.error(`[approve] WhatsApp confirmation error for ${registrationId}:`, err)
  }
}

/** Sends a batch of approvals within a time budget; what is not reached stays queued for the cron. */
export async function sendApprovalWhatsAppBatch(registrationIds: string[], deadlineMs: number): Promise<{ attempted: number; deferred: number }> {
  let attempted = 0
  for (const id of registrationIds) {
    if (Date.now() >= deadlineMs) break
    await sendApprovalWhatsApp(id, { deadlineMs })
    attempted++
  }
  return { attempted, deferred: registrationIds.length - attempted }
}

/**
 * Cron: sends approval WhatsApps still queued after the grace period, and re-drives attempts an
 * interrupted instance left 'sending'. Bounded by `deadlineMs` and `limit`.
 */
export async function drainApprovalWhatsApp(opts: { deadlineMs: number; limit?: number; nowMs?: number; maxPages?: number }): Promise<{ scanned: number; queued: number; recovered: number }> {
  const now = opts.nowMs ?? Date.now()
  const pageSize = opts.limit ?? 100
  let scanned = 0, queued = 0, recovered = 0
  let after: FirebaseFirestore.QueryDocumentSnapshot | null = null
  // Paged by document id (verification pass): rows still inside their grace period can no longer hide
  // due rows behind a fixed first page. Bounded by the deadline and a page cap.
  for (let page = 0; page < (opts.maxPages ?? 20); page++) {
    if (Date.now() >= opts.deadlineMs) break
    let q = adminDb.collection('registrations')
      .where('approvalWhatsAppState', 'in', ['queued', 'sending'])
      .orderBy(FieldPath.documentId())
      .limit(pageSize)
    if (after) q = q.startAfter(after)
    const snap = await q.get()
    scanned += snap.size
    for (const doc of snap.docs) {
      if (Date.now() >= opts.deadlineMs) return { scanned, queued, recovered }
      const d = doc.data() as RegistrationDocument
      const at = atMillis(d.approvalWhatsAppAt)
      if (d.approvalWhatsAppState === 'queued' && now - at >= APPROVAL_WA_QUEUE_GRACE_MS) {
        await sendApprovalWhatsApp(doc.id, { deadlineMs: opts.deadlineMs }); queued++
      } else if (d.approvalWhatsAppState === 'sending' && now - at >= APPROVAL_WA_STALE_SENDING_MS) {
        await sendApprovalWhatsApp(doc.id, { recoverInterrupted: true, deadlineMs: opts.deadlineMs }); recovered++
      }
    }
    if (snap.size < pageSize) break
    after = snap.docs[snap.docs.length - 1]
  }
  return { scanned, queued, recovered }
}
