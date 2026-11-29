// Organizer Notification Center — write path (Phase H.4.3). Server-only.
//
// The SINGLE place that persists an inbox notification. Mirrors writeEmailLog:
// strips undefined (the Admin SDK rejects undefined values), never throws (a
// notification failure must never break the primary event flow), and supports
// deterministic de-duplication so the same logical event is stored once.
//
// Never import from client components.

import { FieldValue, type DocumentReference } from 'firebase-admin/firestore'
import { adminDb }    from '@/lib/firebase/admin'
import { CATEGORY_META } from './catalog'
import { captureError } from '@/lib/monitoring/sentry'
import {
  deferInboxReplay, inboxImmutable, canonicalJson, isAlreadyExistsError, isTransientFirestoreError, firestoreErrorCode, uidTag,
} from '../replay'
import type { WriteNotificationInput } from './types'

function collectionFor(workspaceUid: string) {
  return adminDb.collection(`users/${workspaceUid}/notifications`)
}

/**
 * The document one notification would be stored as, WITHOUT writing it — so a caller that
 * must commit the notification atomically with its own state change (the WhatsApp Inbox
 * routing transaction) can `txn.set(ref, data)` instead of writing after the fact.
 * Same shape, defaults and undefined-stripping as writeNotification. Null when there is no
 * workspace to write under.
 */
export function prepareNotification(input: WriteNotificationInput): { ref: DocumentReference; data: Record<string, unknown> } | null {
  const { workspaceUid, dedupeId, ...rest } = input
  if (!workspaceUid) return null
  const col = collectionFor(workspaceUid)
  const ref = dedupeId ? col.doc(dedupeId) : col.doc()

  // Never write undefined — omit any undefined key and apply catalog defaults.
  const doc: Record<string, unknown> = {
    category:       rest.category,
    type:           rest.type,
    title:          rest.title,
    body:           rest.body,
    severity:       rest.severity ?? CATEGORY_META[rest.category].defaultSeverity,
    actionRequired: rest.actionRequired ?? false,
    link:           rest.link ?? null,
    eventId:        rest.eventId ?? null,
    eventName:      rest.eventName ?? null,
    read:           false,
  }
  const clean: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(doc)) {
    if (v !== undefined) clean[k] = v
  }
  const now = FieldValue.serverTimestamp()
  return { ref, data: { ...clean, createdAt: now, updatedAt: now } }
}

/**
 * Persist one inbox notification under the owner's workspace.
 * Returns the document id (or '' on failure / skipped duplicate). Never throws.
 *
 * RD-SRCH-NTF WP2 · CP1 — durable:
 *   • CREATE-ONLY, always. A deterministic id (dedupeId) was already created, never overwritten (NC-5). An auto-id item
 *     now uses create() on its pre-generated reference too, so a retry after an ambiguous commit finds it and stops —
 *     a second set() used to reset an already-read item to unread.
 *   • Bounded in-line retry: up to 3 attempts (0 / 150 / 450 ms), ONLY for transient status codes, always on the same
 *     reference.
 *   • An id that already exists is compared on its IMMUTABLE fields; a different item under the same id is reported
 *     (ids only) and left untouched. The return value is unchanged (the id), exactly as before.
 *   • When the write still fails, the item goes to the replay queue (lib/notifications/replay.ts): a transient failure
 *     is retried later by the cron drain; a permanent one is parked 'dead' (visible, never retried). Only when even that
 *     write fails is the loss logged and reported — ids and codes only, never the item's text.
 */
export async function writeNotification(input: WriteNotificationInput): Promise<string> {
  try {
    const prepared = prepareNotification(input)
    if (!prepared) return ''
    const { ref, data } = prepared   // (ref/data are prepared.ref / prepared.data)

    let lastErr: unknown = null
    for (const delay of WRITE_RETRY_DELAYS_MS) {
      if (delay > 0) await sleep(delay)
      try {
        await prepared.ref.create(prepared.data)
        return ref.id
      } catch (err) {
        if (isAlreadyExistsError(err)) {
          await reportIfDifferent(ref, data)
          return ref.id
        }
        lastErr = err
        if (!isTransientFirestoreError(err)) break
      }
    }

    const code = firestoreErrorCode(lastErr)
    const deferred = await deferInboxReplay({
      workspaceUid: input.workspaceUid, notificationId: ref.id, item: inboxImmutable(data),
      permanent: !isTransientFirestoreError(lastErr), errorCode: code,
    })
    if (!deferred) {
      console.error('[notify-durability] LOST', { kind: 'organizer_inbox', notificationId: ref.id, workspace: uidTag(input.workspaceUid), code })
      captureError(new Error('notification write and its replay record both failed'), {
        scope: 'notifications.durability.lost', kind: 'organizer_inbox', notificationId: ref.id,
        workspace: uidTag(input.workspaceUid), code,
      })
    }
    return ''
  } catch (err) {
    console.error('[notifications] write failed:', err)
    return ''
  }
}

const WRITE_RETRY_DELAYS_MS = [0, 150, 450]
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** An id that already exists: report a DIFFERENT item under it (ids only). Never modifies it. Never throws. */
async function reportIfDifferent(ref: DocumentReference, data: Record<string, unknown>): Promise<void> {
  try {
    const s = await ref.get()
    if (!s.exists) return
    if (canonicalJson(inboxImmutable(s.data())) === canonicalJson(inboxImmutable(data))) return
    captureError(new Error('notification id already used by different content'), {
      scope: 'notifications.durability.id_conflict', kind: 'organizer_inbox', notificationId: ref.id,
    })
  } catch { /* reporting must never fail the caller */ }
}
