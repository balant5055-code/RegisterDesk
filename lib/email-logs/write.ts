// Server-only helpers for writing to the emailLogs collection.
// Never import from client components.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb }     from '@/lib/firebase/admin'
import type { WriteEmailLogInput, EmailLogStatus, ProviderEventRecord } from './types'
import { recipientPhoneKeyFields } from '@/lib/whatsapp/recipientKey'

const COLLECTION = 'emailLogs'

/**
 * Creates a new emailLogs document.
 * Returns the document ID so callers can update it later (e.g. on retry).
 * Never throws — failures are swallowed to avoid breaking the primary flow.
 *
 * Phase 5A.1 — `opts.id` writes the row under an id the caller chose BEFORE the send (organizer
 * WhatsApp names it in Meta's callback data so the status webhook can find this exact row).
 * Without it the id is generated, exactly as before.
 */
export async function writeEmailLog(input: WriteEmailLogInput, opts?: { id?: string }): Promise<string> {
  try {
    const now = FieldValue.serverTimestamp()
    const ref = opts?.id ? adminDb.collection(COLLECTION).doc(opts.id) : adminDb.collection(COLLECTION).doc()
    // LS2.1: NEVER write undefined — the Admin SDK rejects undefined values and
    // the throw was being swallowed, silently dropping failed/skipped log rows.
    // Omit any undefined key (providerMessageId, providerResponse, error, …).
    const clean: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(input)) {
      if (v !== undefined) clean[k] = v
    }
    // WhatsApp Inbox — the hashed recipient key inbound routing matches replies against.
    await ref.set({ ...clean, ...recipientPhoneKeyFields(input.channel, input.recipientPhone), createdAt: now, updatedAt: now })
    return ref.id
  } catch (err) {
    console.error('[emailLogs] write failed:', err)
    return ''
  }
}

/**
 * Updates status (and optionally providerMessageId / error) on an existing log doc.
 * Call after a retry succeeds or fails.
 * Never throws.
 */
export async function updateEmailLog(
  logId:    string,
  status:   EmailLogStatus,
  opts?: {
    providerMessageId?: string; error?: string; deliveryUnknown?: boolean
    /** EMAIL-REL-1 — one entry appended to the log's `retries` history (who retried, how, with what outcome). */
    retry?: { by: string; via: 'outbox'; outcome: string; outboxId?: string }
    /** EMAIL-DELIV-1 — the provider's delivery event (webhook): stored as `providerEvent` + `lastProviderEvent`. */
    providerEvent?: ProviderEventRecord
  },
): Promise<void> {
  if (!logId) return
  try {
    await adminDb.collection(COLLECTION).doc(logId).update({
      status,
      ...(opts?.providerMessageId ? { providerMessageId: opts.providerMessageId } : {}),
      ...(opts?.error             ? { error:             opts.error             } : {}),
      // RD-COMMS-P2-D — set only when the provider gave no definite answer (never cleared here).
      ...(opts?.deliveryUnknown   ? { deliveryUnknown:   true                   } : {}),
      ...(opts?.retry ? { retries: FieldValue.arrayUnion({ ...opts.retry, at: Timestamp.now() }) } : {}),
      ...(opts?.providerEvent ? providerEventFields(opts.providerEvent) : {}),
      updatedAt: FieldValue.serverTimestamp(),
    })
  } catch (err) {
    console.error('[emailLogs] update failed:', err)
  }
}

/** EMAIL-DELIV-1 — the fields a provider event writes on a log (never an undefined value: the Admin SDK rejects it). */
export function providerEventFields(e: ProviderEventRecord): { lastProviderEvent: ProviderEventRecord['kind']; providerEvent: Record<string, string> } {
  const providerEvent: Record<string, string> = {}
  for (const [k, v] of Object.entries(e)) if (typeof v === 'string' && v) providerEvent[k] = v
  return { lastProviderEvent: e.kind, providerEvent }
}
