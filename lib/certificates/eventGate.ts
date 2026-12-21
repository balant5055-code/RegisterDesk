// A cancelled event issues no new certificates. Server-only: a fresh read, asked on every path that creates one.

import { adminDb } from '@/lib/firebase/admin'
import { EVENT_CANCELLED_MESSAGE } from './eligibility'

export class EventCancelledError extends Error {
  constructor() { super(EVENT_CANCELLED_MESSAGE); this.name = 'EventCancelledError' }
}

/** PURE — cancelled, or archived after it was cancelled. A completed or archived event that took place is neither. */
export const eventIsCancelled = (ev: Record<string, unknown> | undefined): boolean =>
  ev?.lifecycleStatus === 'cancelled' || (ev?.lifecycleStatus === 'archived' && !!ev.cancelledAt)

export async function isEventCancelled(slug: string | null | undefined): Promise<boolean> {
  if (!slug) return false
  const snap = await adminDb.collection('events').doc(slug).get()
  return snap.exists && eventIsCancelled(snap.data())
}
