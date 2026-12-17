// The fresh read behind lib/whatsapp/notificationPreferences. SERVER ONLY.
//
// Senders check the event document they already loaded before reserving a credit, then call this immediately before
// Meta, because the organizer may have changed a switch in between. A failed read THROWS: the caller treats it exactly
// like an unreadable STOP record (the hold goes back, nothing is sent).

import { adminDb } from '@/lib/firebase/admin'
import { isOrganizerAlertOff, type OrganizerAlert } from './notificationPreferences'

/** The live event as it is now, for the rules in notificationPreferences; null when it no longer exists. */
export async function freshEventForPreferences(eventSlug: string): Promise<Record<string, unknown> | null> {
  const snap = await adminDb.collection('events').doc(eventSlug).get()
  return snap.exists ? snap.data() as Record<string, unknown> : null
}

export async function isOrganizerAlertOffNow(organizerUid: string, alert: OrganizerAlert): Promise<boolean> {
  const snap = await adminDb.collection('users').doc(organizerUid).get()
  return isOrganizerAlertOff(snap.exists ? snap.data() : null, alert)
}
