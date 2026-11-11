// Financial remediation Phase 8 (P2-6) · The DELIVERED-photo history of an event — SERVER ONLY.
//
// A photo unit is DELIVERED when the server promotes its reservation from `pending` to `ready`
// (assetRepo.registerAsset), which /uploads/complete does only after it has verified every rendition
// in the bucket (HEAD + size + content sniff). Nothing earlier is delivery: a signed upload URL, a
// `pending` reservation, a failed or rejected completion. Nothing later undoes it: deleting the photo
// frees its slot for the upload gate (`held`), but the delivered unit stays USED for refunds.
//
//   photoDeliveries/{assetId}   one record per delivered asset, created in the delivery transaction
//                               (never twice: a replayed completion finds it), kept when the photo is
//                               deleted (`releasedAt`) and when the asset record is purged.
//   eventPhotoUsage/{draftId}.delivery
//     { origin, since, releasedDelivered, anomalies }
//       origin 'genesis' — the counter was created with the event's FIRST photo reservation (no asset
//                          record of any status existed), so every delivery and deletion since is known;
//       origin 'legacy'  — the event had photo activity before this history existed: deliveries deleted
//                          before then are unknown, so its consumption can never be proven;
//       releasedDelivered — delivered photos later deleted (+1 in markAssetDeleted, which already writes
//                          this document, so it serialises with uploads, refunds and carry-forwards).
//
// Refund consumption (the units a refund may never treat as unused):
//     consumed = held + releasedDelivered
//              = (pending + ready) + (delivered then deleted)
//              = in-flight reservations + every unit ever delivered.
// A delivery (pending → ready) changes neither term, so a refund approval and a delivery cannot race
// into a different answer. When the history cannot establish this (legacy, missing, inconsistent) the
// result is NOT "unused": it is `incomplete` / `contradictory`, and the refund needs Super Admin review.
// Nothing here restores units, refunds money or repairs history.

import type { DocumentSnapshot, Transaction } from 'firebase-admin/firestore'
import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { MEDIA_ASSETS } from '@/features/media-studio/types'
import { heldOf, photoUsageLockRef } from '@/features/media-studio/repositories/photoUsageLock'

export const PHOTO_DELIVERIES = 'photoDeliveries'
export const photoDeliveryRef = (assetId: string) => adminDb.collection(PHOTO_DELIVERIES).doc(assetId)

export type PhotoDeliveryOrigin = 'genesis' | 'legacy'

export interface PhotoDeliveryState {
  origin:            PhotoDeliveryOrigin | null
  releasedDelivered: number | null
  anomalies:         number
}

const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null)

/** The delivery history recorded on the event's counter document; null when it has none. */
export function deliveryStateOf(lockSnap: DocumentSnapshot | null | undefined): PhotoDeliveryState | null {
  const d = lockSnap?.exists ? lockSnap.get('delivery') as Record<string, unknown> | undefined : undefined
  if (!d || typeof d !== 'object') return null
  return {
    origin: d.origin === 'genesis' || d.origin === 'legacy' ? d.origin : null,
    releasedDelivered: d.releasedDelivered === undefined ? 0 : nonNegInt(d.releasedDelivered),
    anomalies: nonNegInt(d.anomalies) ?? 0,
  }
}

export type PhotoConsumption =
  | { status: 'verified'; consumed: number; held: number; releasedDelivered: number; reason: null }
  | { status: 'incomplete' | 'contradictory'; consumed: null; held: number | null; releasedDelivered: number | null; reason: string }

export interface PhotoConsumptionInput {
  lockExists: boolean
  held:       number | null
  delivery:   PhotoDeliveryState | null
  /** Asset records of ANY status (only needed when there is no counter document). */
  assetsEver?: number | null
  /** Optional cross-check: `ready` assets now, and delivery records of the event. */
  readyNow?:        number | null
  deliveryRecords?: number | null
}

/**
 * PURE. The photo units a refund must treat as consumed, or why that cannot be established.
 * Never returns a smaller number than the units currently held.
 */
export function photoConsumption(i: PhotoConsumptionInput): PhotoConsumption {
  const no = (status: 'incomplete' | 'contradictory', reason: string): PhotoConsumption =>
    ({ status, consumed: null, held: i.held, releasedDelivered: i.delivery?.releasedDelivered ?? null, reason })
  if (!i.lockExists) {
    if (i.assetsEver === 0) return { status: 'verified', consumed: 0, held: 0, releasedDelivered: 0, reason: null }
    if (i.assetsEver == null) return no('incomplete', 'The event’s photo records could not be read, so its delivered photos cannot be established.')
    return no('incomplete', 'The event has photos from before delivery history was recorded, so photos delivered and later deleted cannot be ruled out.')
  }
  if (!i.delivery || i.delivery.origin === 'legacy') {
    return no('incomplete', 'The event had photo activity before delivery history was recorded, so photos delivered and later deleted cannot be ruled out.')
  }
  if (i.delivery.origin !== 'genesis' || i.held === null || i.delivery.releasedDelivered === null) {
    return no('contradictory', 'The event’s photo usage counter is unreadable or malformed.')
  }
  if (i.delivery.anomalies > 0) {
    return no('contradictory', `${i.delivery.anomalies} delivered photo(s) of this event had no delivery record when they were deleted.`)
  }
  if (typeof i.readyNow === 'number' && i.readyNow > i.held) {
    return no('contradictory', `The event stores ${i.readyNow} photo(s) but its usage counter holds only ${i.held}.`)
  }
  if (typeof i.readyNow === 'number' && typeof i.deliveryRecords === 'number' && i.deliveryRecords !== i.readyNow + i.delivery.releasedDelivered) {
    return no('contradictory', `The event has ${i.deliveryRecords} delivery record(s), but ${i.readyNow} stored and ${i.delivery.releasedDelivered} deleted delivered photo(s).`)
  }
  return { status: 'verified', consumed: i.held + i.delivery.releasedDelivered, held: i.held, releasedDelivered: i.delivery.releasedDelivered, reason: null }
}

/** The units a refund counts as used: the verified consumption, else (never less than) the units held. */
export const photoUnitsUsed = (c: PhotoConsumption): number => (c.status === 'verified' ? c.consumed : Math.max(0, c.held ?? 0))

const assetsOfEvent = (organizerUid: string, draftId: string) =>
  adminDb.collection(MEDIA_ASSETS).where('organizerUid', '==', organizerUid).where('eventId', '==', draftId)
const deliveriesOfEvent = (organizerUid: string, draftId: string) =>
  adminDb.collection(PHOTO_DELIVERIES).where('organizerUid', '==', organizerUid).where('draftId', '==', draftId)

type Get = {
  doc: (r: FirebaseFirestore.DocumentReference) => Promise<DocumentSnapshot>
  count: (q: FirebaseFirestore.Query) => Promise<number>
}
const txnGet = (txn: Transaction): Get => ({ doc: r => txn.get(r), count: async q => (await txn.get(q.count())).data().count })
const plainGet: Get = { doc: r => r.get(), count: async q => (await q.count().get()).data().count }

async function readConsumption(get: Get, organizerUid: string, draftId: string): Promise<PhotoConsumption> {
  const lockSnap = await get.doc(photoUsageLockRef(draftId))
  const delivery = deliveryStateOf(lockSnap)
  const base: PhotoConsumptionInput = { lockExists: lockSnap.exists, held: heldOf(lockSnap), delivery }
  if (!lockSnap.exists) {
    base.assetsEver = await get.count(assetsOfEvent(organizerUid, draftId)).catch(() => null)
  } else if (delivery?.origin === 'genesis') {
    const [ready, records] = await Promise.all([
      get.count(assetsOfEvent(organizerUid, draftId).where('status', '==', 'ready')).catch(() => null),
      get.count(deliveriesOfEvent(organizerUid, draftId)).catch(() => null),
    ])
    base.readyNow = ready; base.deliveryRecords = records
  }
  return photoConsumption(base)
}

/** Inside a transaction (reads only, before its writes): the event's refund consumption. */
export const txnReadPhotoConsumption = (txn: Transaction, organizerUid: string, draftId: string) =>
  readConsumption(txnGet(txn), organizerUid, draftId)
/** Plain reads (a preview): the event's refund consumption. */
export const readPhotoConsumption = (organizerUid: string, draftId: string) =>
  readConsumption(plainGet, organizerUid, draftId)

/** Inside a transaction (reads only): does the event have ANY asset record, of any status? */
export async function txnAnyAssetEver(txn: Transaction, organizerUid: string, draftId: string): Promise<boolean> {
  return (await txn.get(assetsOfEvent(organizerUid, draftId).limit(1).count())).data().count > 0
}

/**
 * Inside a capacity transaction that is about to write the counter document (after its reads): the
 * `delivery` fields to stamp when the document has none yet. A counter created with the event's very
 * first photo activity (no asset record of any status) starts a complete ('genesis') history; any
 * other start is 'legacy'. Null when the document already carries a history (never overwritten).
 * `anyAssetEver` — when the caller already read it (txnReadPhotoCapacity), so no second query runs.
 */
export async function txnDeliveryInit(
  txn: Transaction, organizerUid: string, draftId: string, lockSnap: DocumentSnapshot, anyAssetEver?: boolean | null,
): Promise<Record<string, unknown> | null> {
  if (deliveryStateOf(lockSnap)) return null
  let origin: PhotoDeliveryOrigin = 'legacy'
  if (!lockSnap.exists && !(anyAssetEver ?? await txnAnyAssetEver(txn, organizerUid, draftId))) origin = 'genesis'
  return { delivery: { origin, since: FieldValue.serverTimestamp(), releasedDelivered: 0, anomalies: 0 } }
}

/** The delivery record a pending → ready promotion creates (assetRepo.registerAsset). */
export function deliveryRecord(a: { assetId: string; organizerUid: string; eventId: string; eventSlug: string; galleryId: string; checksum: string }, recordedOn: 'delivery' | 'deletion'): Record<string, unknown> {
  return {
    assetId: a.assetId, organizerUid: a.organizerUid, draftId: a.eventId, eventSlug: a.eventSlug,
    galleryId: a.galleryId, checksum: a.checksum, recordedOn,
    deliveredAt: recordedOn === 'delivery' ? FieldValue.serverTimestamp() : null,
    releasedAt: recordedOn === 'deletion' ? FieldValue.serverTimestamp() : null,
    createdAt: FieldValue.serverTimestamp(),
  }
}

/**
 * Inside markAssetDeleted (after its reads): a READY photo is being deleted — its delivery stays
 * recorded (`releasedAt`), and the event's counter counts it as delivered-then-released. A ready photo
 * with no delivery record (delivered before this history existed) gets one now; on a 'genesis' event
 * that cannot happen legitimately, so it is counted as an anomaly (the history then fails closed).
 */
export function txnReleaseDeliveredPhoto(
  txn: Transaction, a: Parameters<typeof deliveryRecord>[0], deliverySnap: DocumentSnapshot, lockSnap: DocumentSnapshot,
): void {
  if (deliverySnap.exists && deliverySnap.get('releasedAt')) return
  if (deliverySnap.exists) txn.update(deliverySnap.ref, { releasedAt: FieldValue.serverTimestamp() })
  else txn.set(deliverySnap.ref, deliveryRecord(a, 'deletion'))
  const st = deliveryStateOf(lockSnap)
  const origin: PhotoDeliveryOrigin = st?.origin ?? 'legacy'
  txn.set(photoUsageLockRef(a.eventId), {
    delivery: {
      origin,
      ...(st ? {} : { since: FieldValue.serverTimestamp() }),
      releasedDelivered: (st?.releasedDelivered ?? 0) + 1,
      anomalies: (st?.anomalies ?? 0) + (!deliverySnap.exists && origin === 'genesis' ? 1 : 0),
    },
    updatedAt: FieldValue.serverTimestamp(),
  }, { merge: true })
}

// ═══ Read-only historical assessment (Super Admin) ═══════════════════════════════════════════════

export interface PhotoDeliveryAssessment {
  draftId: string
  consumption: PhotoConsumption
  origin: PhotoDeliveryOrigin | null
  held: number | null
  assets: { pending: number | null; ready: number | null; deleted: number | null }
  deliveryRecords: { total: number | null; released: number | null }
  /**
   * Deleted asset records beyond the released delivery records: deleted reservations (never delivered)
   * or — on a legacy event — deletions whose delivery status is UNKNOWN (never read as "unused").
   */
  deletedWithoutRecord: number | null
  requiresSuperAdminReview: boolean
}

/**
 * READ-ONLY. What the records say about an event's delivered photos, for a Super Admin deciding a
 * refund. Writes nothing and repairs nothing; any repair is a separate, approved operation.
 */
export async function assessPhotoDeliveryHistory(organizerUid: string, draftId: string): Promise<PhotoDeliveryAssessment> {
  const c = (q: FirebaseFirestore.Query) => q.count().get().then(s => s.data().count).catch(() => null)
  const [lockSnap, pending, ready, deleted, total, released] = await Promise.all([
    photoUsageLockRef(draftId).get(),
    c(assetsOfEvent(organizerUid, draftId).where('status', '==', 'pending')),
    c(assetsOfEvent(organizerUid, draftId).where('status', '==', 'ready')),
    c(assetsOfEvent(organizerUid, draftId).where('status', '==', 'deleted')),
    c(deliveriesOfEvent(organizerUid, draftId)),
    c(deliveriesOfEvent(organizerUid, draftId).where('releasedAt', '!=', null)),
  ])
  const delivery = deliveryStateOf(lockSnap)
  const assetsEver = pending === null || ready === null || deleted === null ? null : pending + ready + deleted
  const consumption = photoConsumption({
    lockExists: lockSnap.exists, held: heldOf(lockSnap), delivery,
    assetsEver, readyNow: delivery?.origin === 'genesis' ? ready : null, deliveryRecords: delivery?.origin === 'genesis' ? total : null,
  })
  return {
    draftId, consumption, origin: delivery?.origin ?? null, held: heldOf(lockSnap),
    assets: { pending, ready, deleted },
    deliveryRecords: { total, released },
    deletedWithoutRecord: deleted === null || released === null ? null : Math.max(0, deleted - released),
    requiresSuperAdminReview: consumption.status !== 'verified',
  }
}
