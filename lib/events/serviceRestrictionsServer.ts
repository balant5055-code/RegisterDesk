// RD-E360-P5 · changing a service restriction. SERVER ONLY (the Super Admin route is the only caller).
//
// One transaction writes the switch and its append-only audit record: if the audit record cannot be written, nothing
// changes. The event and its owner are read in that transaction, never supplied by the caller.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { stageAdminAudit } from '@/lib/admin/audit'
import { SERVICE_RESTRICTIONS_FIELD, serviceRestrictionFrom, type RestrictableService } from './serviceRestrictions'
import { eventControlsRef } from './serviceRestrictionGate'

export type SetRestrictionOutcome = 'not_found' | 'no_owner' | 'unchanged' | 'changed'

/** Restrict one service of one event, or allow it again. Setting the state it already has writes nothing. */
export async function setServiceRestriction(a: {
  slug: string; service: RestrictableService; restricted: boolean; adminUid: string; reason: string
}): Promise<SetRestrictionOutcome> {
  const eventRef = adminDb.collection('events').doc(a.slug)
  const ctlRef = eventControlsRef(a.slug)
  return adminDb.runTransaction(async txn => {
    const [eventSnap, ctlSnap] = await Promise.all([txn.get(eventRef), txn.get(ctlRef)])
    if (!eventSnap.exists) return 'not_found' as const
    const ownerUid = eventSnap.get('uid')
    if (typeof ownerUid !== 'string' || !ownerUid) return 'no_owner' as const
    const was = serviceRestrictionFrom(ctlSnap.exists ? ctlSnap.data() : undefined, a.service)
    if (was.restricted === a.restricted) return 'unchanged' as const

    txn.set(ctlRef, {
      eventSlug: a.slug,
      [SERVICE_RESTRICTIONS_FIELD]: {
        [a.service]: { restricted: a.restricted, reason: a.reason, updatedBy: a.adminUid, updatedAt: FieldValue.serverTimestamp() },
      },
    }, { merge: true })   // deep merge: the other services, the coupon switch and the document-upload switch are untouched
    stageAdminAudit(txn, {
      adminUid: a.adminUid, actorRole: 'super_admin',
      action: a.restricted ? 'event.service_restricted' : 'event.service_restriction_removed',
      entityType: 'event', entityId: a.slug, reason: a.reason,
      changedFields: [`${SERVICE_RESTRICTIONS_FIELD}.${a.service}.restricted`],
      before: { restricted: was.restricted },
      after:  { restricted: a.restricted },
      metadata: { service: a.service, organizerUid: ownerUid },
    })
    return 'changed' as const
  })
}
