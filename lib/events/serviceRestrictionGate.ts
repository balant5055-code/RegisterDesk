// RD-E360-P5 · the fresh read behind every service-restriction check. SERVER ONLY.
//
// A failed read THROWS. Every caller treats "could not check" as "do not do it now" (an upload URL is not issued, a
// message is not sent, a durable message is retried) — a restriction is never skipped because it was unreadable.

import { adminDb } from '@/lib/firebase/admin'
import { EVENT_ADMIN_CONTROLS_COLLECTION } from '@/lib/registrations/participantUploads'
import { isRestrictedIn, SERVICE_RESTRICTED_MESSAGE, type RestrictableService } from './serviceRestrictions'

export const eventControlsRef = (slug: string) => adminDb.collection(EVENT_ADMIN_CONTROLS_COLLECTION).doc(slug)

export class ServiceRestrictedError extends Error {
  constructor(public readonly service: RestrictableService) {
    super(SERVICE_RESTRICTED_MESSAGE[service])
    this.name = 'ServiceRestrictedError'
  }
}

/** Re-exported for callers that read the control document inside their own transaction. */
export { isRestrictedIn }

/** Is this service restricted for this event RIGHT NOW? One document read. */
export async function isServiceRestricted(slug: string | null | undefined, service: RestrictableService): Promise<boolean> {
  if (!slug) return false
  const snap = await eventControlsRef(slug).get()
  return isRestrictedIn(snap.exists ? snap.data() : undefined, service)
}

// Bulk email (broadcasts, reminders) asks once per recipient. One read per event every few seconds is enough there:
// the job itself is also stopped, from a fresh read, at its next chunk.
const BULK_TTL_MS = 10_000
const bulk = new Map<string, { at: number; restricted: boolean }>()
export async function isEmailRestrictedForBulk(slug: string, nowMs = Date.now()): Promise<boolean> {
  const hit = bulk.get(slug)
  if (hit && nowMs - hit.at < BULK_TTL_MS) return hit.restricted
  const restricted = await isServiceRestricted(slug, 'email')
  if (bulk.size > 500) bulk.clear()
  bulk.set(slug, { at: nowMs, restricted })
  return restricted
}
