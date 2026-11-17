// Phase 5A.1 / 5A.2 — the ONE log row of a FREE organizer WhatsApp message, and how its two writers
// (the sender and Meta's status webhook) settle it without overwriting each other.
//
// Lifecycle (lib/notifications/organizerWhatsApp.ts):
//   1. the sender picks the row id `waorg_…` and writes a PENDING row ('queued') under it;
//   2. it sends with `rd1:org:<id>` as biz_opaque_callback_data;
//   3. it records the provider response on the same row — recordOrganizerSendOutcome;
//   4. Meta's status webhook may arrive at ANY point after (2) — even before (3) — and settles the
//      row — reconcileOrganizerWhatsApp — after which the ordinary status update
//      (applyWhatsAppDeliveryStatus, keyed by the wamid) advances it to delivered / read / failed.
//
// Precedence: a status webhook is proof Meta ACCEPTED the message (Meta only reports on accepted
// messages), so a row that carries a wamid is authoritative. The sender's response is applied only to
// a row still PENDING with no wamid; it never overwrites an acceptance or a delivery status the webhook
// already recorded. Both writers run in transactions on the same document, so concurrent writes are
// serialised and replays are no-ops.
//
// Reconciliation (webhook), on the row the callback names:
//   · no wamid (pending, an UNKNOWN outcome — a 5xx, a timeout — or any failed row) → UPGRADED in place:
//     status 'sent', the wamid stored, `deliveryUnknown` + the stale reason cleared;
//   · already carries THIS wamid → nothing to do (a duplicate or later callback);
//   · carries a DIFFERENT wamid → left alone (one row = one message; never overwritten);
//   · missing, skipped, or not a WhatsApp row → nothing written.
//
// Phase 5A.3 — STALE pending rows. If the process ends between (1) and (3) and no webhook arrives,
// the row would stay 'queued' forever. The pending row carries `waPendingSince` (only while it is
// pending); sweepStaleOrganizerWhatsAppPending finds rows pending longer than ORGANIZER_PENDING_STALE_MS
// through that one field (a bounded single-field range query — no composite index), and marks each
// one UNKNOWN (status 'failed' + deliveryUnknown, the reason WHATSAPP_OUTCOME_UNCONFIRMED_MESSAGE),
// never 'failed' alone: a stale pending row does not prove Meta never received the message. It never
// resends. Evidence precedence after a sweep:
//   · a later webhook (proof of acceptance) upgrades the row exactly as above;
//   · a late sender response (a process that was merely slow) is still applied — it is better
//     evidence than "no answer recorded" — unless a webhook already settled the row.
// The marker is removed whenever the row leaves pending (outcome, webhook, sweep).
//
// Platform → organizer WhatsApp is free: nothing here reads or writes a wallet, a ledger, a funding
// hold or a usage record. Trust: the webhook route verifies Meta's HMAC; the callback only POINTS at
// a server-written row, and the only fact taken from the event is the wamid Meta assigned.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { WhatsAppStatusEvent } from '@/lib/whatsapp/webhookStatus'
import type { WriteEmailLogInput } from '@/lib/email-logs/types'
import { ORGANIZER_WA_LOG_PREFIX } from '@/lib/whatsapp/acceptance'
import { recipientPhoneKeyFields } from '@/lib/whatsapp/recipientKey'
import { WHATSAPP_OUTCOME_UNCONFIRMED_MESSAGE } from '@/lib/whatsapp/failureReason'

export type OrganizerReconcileOutcome = 'recovered' | 'already' | 'conflict' | 'missing'

export async function reconcileOrganizerWhatsApp(logId: string, event: WhatsAppStatusEvent): Promise<OrganizerReconcileOutcome> {
  if (!logId.startsWith(ORGANIZER_WA_LOG_PREFIX) || !event.wamid) return 'missing'
  const ref = adminDb.collection('emailLogs').doc(logId)
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (!snap.exists) return 'missing'
    const d = snap.data() as Record<string, unknown>
    if (d.channel !== 'whatsapp' || d.status === 'skipped') return 'missing'

    const existing = typeof d.providerMessageId === 'string' ? d.providerMessageId : ''
    if (existing === event.wamid) return 'already'
    if (existing) return 'conflict'

    txn.update(ref, {
      status:            'sent',
      providerMessageId: event.wamid,
      deliveryUnknown:   FieldValue.delete(),
      error:             FieldValue.delete(),
      // The stale transport diagnostics (e.g. "HTTP 503") no longer describe this message.
      providerResponse:  FieldValue.delete(),
      // Phase 5A.3 — no longer pending (a swept row keeps `pendingSweptAt` as its audit trail).
      waPendingSince:    FieldValue.delete(),
      recoveredFrom:     'webhook',
      updatedAt:         FieldValue.serverTimestamp(),
    })
    return 'recovered'
  })
}

/** What the provider said about the send (the sender's half of the lifecycle). */
export interface OrganizerSendOutcome {
  status:             'sent' | 'failed'
  providerMessageId?: string
  error?:             string
  providerResponse?:  string
  deliveryUnknown?:   boolean
}

/**
 * Phase 5A.2 — record the provider response on the PENDING row (transaction).
 *
 *   'applied'    — the row was still pending: the response is now on it;
 *   'superseded' — the webhook already settled the row (it carries a wamid) or it is no longer pending:
 *                  nothing is written — the webhook's acceptance / delivery status stands;
 *   'created'    — the pending row was never written (its write failed): the full row is created now,
 *                  under the same id, so the message still has its one log row.
 */
export async function recordOrganizerSendOutcome(
  logId: string,
  row: WriteEmailLogInput,
  outcome: OrganizerSendOutcome,
): Promise<'applied' | 'superseded' | 'created'> {
  const ref = adminDb.collection('emailLogs').doc(logId)
  const patch = clean({
    status:            outcome.status,
    providerMessageId: outcome.providerMessageId,
    error:             outcome.error,
    providerResponse:  outcome.providerResponse,
    ...(outcome.deliveryUnknown ? { deliveryUnknown: true } : {}),
  })
  return adminDb.runTransaction(async txn => {
    const snap = await txn.get(ref)
    if (!snap.exists) {
      const now = FieldValue.serverTimestamp()
      txn.set(ref, { ...clean({ ...row }), ...patch, ...recipientPhoneKeyFields(row.channel, row.recipientPhone), createdAt: now, updatedAt: now })
      return 'created'
    }
    const d = snap.data() as Record<string, unknown>
    if (typeof d.providerMessageId === 'string' && d.providerMessageId) return 'superseded'
    // Phase 5A.3 — a row the stale sweep marked unknown still takes the (late) provider response: the
    // response is better evidence than "no answer recorded". Anything else that left pending stands.
    const swept = isSweptUnknown(d)
    if (d.status !== 'queued' && !swept) return 'superseded'
    txn.update(ref, {
      ...patch,
      // Fields the sweep may have set that this response does not restate are removed with it.
      ...(swept && !outcome.deliveryUnknown ? { deliveryUnknown: FieldValue.delete() } : {}),
      ...(swept && outcome.error === undefined ? { error: FieldValue.delete() } : {}),
      ...(swept ? { pendingSweptAt: FieldValue.delete(), recoveredFrom: 'late_send_response' } : {}),
      waPendingSince: FieldValue.delete(),
      updatedAt:      FieldValue.serverTimestamp(),
    })
    return 'applied'
  })
}

// ─── Phase 5A.3 · the pending row and the stale-pending sweep ──────────────────────────────────────

/**
 * How long an organizer WhatsApp row may stay PENDING before the sweep marks it unknown. Conservative:
 * the longest server function budget in this app is 300 s and a Meta request is bounded well inside
 * it, so after 30 minutes no sender can still be about to record a response — a row still pending is
 * one whose process ended. (A late webhook is still honoured after the sweep; see the header.)
 */
export const ORGANIZER_PENDING_STALE_MS = 30 * 60_000
/** At most this many rows per sweep run (one bounded query; the next tick continues). */
export const ORGANIZER_PENDING_SWEEP_LIMIT = 50

/** The field the sweep queries — present ONLY while an organizer WhatsApp row is pending. */
export const ORGANIZER_PENDING_FIELD = 'waPendingSince'

const isSweptUnknown = (d: Record<string, unknown>) =>
  d.pendingSweptAt != null && d.status === 'failed' && d.deliveryUnknown === true
  && !(typeof d.providerMessageId === 'string' && d.providerMessageId)

/**
 * Phase 5A.3 — write the PENDING row before the send, carrying the stale-sweep marker. Never throws:
 * a failed write must not block the notification (recordOrganizerSendOutcome then creates the row).
 */
export async function createOrganizerPendingRow(logId: string, row: WriteEmailLogInput): Promise<boolean> {
  try {
    const now = FieldValue.serverTimestamp()
    await adminDb.collection('emailLogs').doc(logId).set({
      ...clean({ ...row }), ...recipientPhoneKeyFields(row.channel, row.recipientPhone),
      [ORGANIZER_PENDING_FIELD]: now, createdAt: now, updatedAt: now,
    })
    return true
  } catch (err) {
    console.error('[organizer-whatsapp] pending row write failed:', err)
    return false
  }
}

export interface OrganizerPendingSweepOutcome { scanned: number; markedUnknown: number; settled: number; errored: number }

/**
 * Phase 5A.3 — mark organizer WhatsApp rows pending longer than ORGANIZER_PENDING_STALE_MS as UNKNOWN.
 * One bounded query on the single field `waPendingSince`; each row is re-checked inside its own
 * transaction, so a webhook or a sender response that lands concurrently always wins:
 *   · still pending (status 'queued', no wamid)  → status 'failed' + deliveryUnknown, the unconfirmed
 *                                                  reason, `pendingSweptAt` (audit), marker removed;
 *   · already settled (anything else)            → only the stale marker is removed — status, wamid,
 *                                                  delivery state and reason are untouched.
 * Idempotent: a marked row no longer carries the marker, so a repeat run never sees it again. It never
 * resends and never reads or writes a wallet, ledger, funding hold or usage record.
 */
export async function sweepStaleOrganizerWhatsAppPending(
  now: number = Date.now(),
  limit: number = ORGANIZER_PENDING_SWEEP_LIMIT,
): Promise<OrganizerPendingSweepOutcome> {
  const out: OrganizerPendingSweepOutcome = { scanned: 0, markedUnknown: 0, settled: 0, errored: 0 }
  const cutoff = Timestamp.fromMillis(now - ORGANIZER_PENDING_STALE_MS)
  const due = await adminDb.collection('emailLogs').where(ORGANIZER_PENDING_FIELD, '<=', cutoff).limit(limit).get()
  out.scanned = due.size
  for (const doc of due.docs) {
    try {
      const r = await adminDb.runTransaction(async txn => {
        const snap = await txn.get(doc.ref)
        if (!snap.exists) return 'gone' as const
        const d = snap.data() as Record<string, unknown>
        if (d[ORGANIZER_PENDING_FIELD] == null) return 'gone' as const      // settled meanwhile
        const pending = doc.id.startsWith(ORGANIZER_WA_LOG_PREFIX) && d.channel === 'whatsapp' && d.status === 'queued'
          && !(typeof d.providerMessageId === 'string' && d.providerMessageId)
        if (!pending) {
          txn.update(doc.ref, { [ORGANIZER_PENDING_FIELD]: FieldValue.delete() })
          return 'settled' as const
        }
        txn.update(doc.ref, {
          status:          'failed',
          deliveryUnknown: true,
          error:           WHATSAPP_OUTCOME_UNCONFIRMED_MESSAGE,
          pendingSweptAt:  FieldValue.serverTimestamp(),
          [ORGANIZER_PENDING_FIELD]: FieldValue.delete(),
          updatedAt:       FieldValue.serverTimestamp(),
        })
        return 'marked' as const
      })
      if (r === 'marked') out.markedUnknown++
      else if (r === 'settled') out.settled++
    } catch (err) {
      out.errored++
      console.error('[organizer-whatsapp] stale pending sweep failed for a row:', { logId: doc.id, err: err instanceof Error ? err.message : err })
    }
  }
  return out
}

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined))
