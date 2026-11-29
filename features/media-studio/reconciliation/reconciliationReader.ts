// RD-STORAGE-04 Phase 2B.1 — binds the READ-ONLY reconciliation port to existing READ functions.
//
// Every binding below is a read: Firestore gets / paged queries, the authoritative public gate,
// the media config resolver, and storage HEAD / LIST calls. No write function is imported here.
// SERVER ONLY (reads credentials through the existing storage + Firebase Admin modules).

import { R2_BUCKET } from '@/lib/env'
import { getEventBySlug } from '@/lib/firebase/firestore/events'
import { resolveMediaConfig } from '@/lib/config/resolveMediaConfig'
import { deploymentEnv, publicStorageStatus, r2ConfigStatus, storage } from '@/features/platform-storage'
import { listEventAssetsByStatusPage } from '@/features/media-studio/repositories/assetRepo'
import { listGalleriesPage } from '@/features/media-studio/repositories/galleryRepo'
import { resolvePublicEvent } from '@/features/public-gallery/services/publicGalleryService'
import type { ReconcileReader } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { reconciliationEnvironmentError } from '@/features/media-studio/reconciliation/cliPreflight'

/**
 * RD-STORAGE Commit 1 — the ONLY reader that runs under the application's identity (Firebase Admin and the platform
 * storage layer). It refuses to be created unless the process is emulator-only (loopback Firestore emulator, a
 * dedicated demo-rdinv-* project, no Google credentials, no R2 configuration, not a Vercel deployment) — on EVERY
 * call, whoever the caller is; the reconcile CLI's preflight is a second, earlier gate, not the only one.
 */
export function createReconciliationReader(env: Record<string, string | undefined> = process.env): ReconcileReader {
  const refused = reconciliationEnvironmentError(env)
  if (refused) throw new Error(`createReconciliationReader refused: ${refused}. It reads only a dedicated local Firestore emulator.`)
  return {
    environment() {
      const pub = publicStorageStatus()
      const priv = r2ConfigStatus()
      return {
        // Phase 2B.2 — which Firestore is read (Firebase Admin uses GCLOUD_PROJECT in emulator mode).
        projectId:             process.env.GCLOUD_PROJECT || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '',
        firestoreEmulatorHost: process.env.FIRESTORE_EMULATOR_HOST || null,
        // Phase 2B.1.1 — missing credentials is an explicit, deliberate skip, not a failure.
        privateInspectable: priv.state === 'ok',
        privateSkipReason:  priv.state === 'missing_credentials' ? 'R2 not configured'
          : priv.state === 'env_mismatch' ? 'R2 environment mismatch' : undefined,
        deploymentEnv:     deploymentEnv(),
        privateBucket:     R2_BUCKET,
        publicBucket:      pub.bucket,
        publicState:       pub.state,
        // Inspection needs the public bucket to be addressable for THIS deployment (the same
        // "writable" topology check); public URL serving is irrelevant to a read-only scan.
        publicInspectable: pub.writable,
      }
    },
    async listGalleriesPage(cursor, limit) {
      const page = await listGalleriesPage(cursor, limit)
      return {
        items: page.galleries.map(g => ({ organizerUid: g.organizerUid, eventId: g.eventId, eventSlug: g.eventSlug, galleryId: g.galleryId })),
        nextCursor: page.nextCursor,
      }
    },
    async readEvent(eventSlug) {
      const e = await getEventBySlug(eventSlug)
      if (!e) return { exists: false }
      return { exists: true, uid: e.uid, draftId: e.draftId, lifecycleStatus: e.lifecycleStatus ?? null, moderationStatus: e.moderationStatus ?? null }
    },
    async galleryEnabled(ref) {
      const c = await resolveMediaConfig({ organizerUid: ref.organizerUid, eventId: ref.eventId, eventSlug: ref.eventSlug })
      return { enabled: c.publicGalleryEnabled, source: c.source.publicGalleryEnabled }
    },
    async authoritativeEligible(eventSlug) {
      return (await resolvePublicEvent(eventSlug)) !== null
    },
    async listAssetsPage(ref, status, cursor, limit) {
      const page = await listEventAssetsByStatusPage({ organizerUid: ref.organizerUid, eventId: ref.eventId, status, cursor, limit })
      return { items: page.assets, nextCursor: page.nextCursor }
    },
    async privateProbe(eventSlug) {
      await storage.listEvent(eventSlug, { limit: 1 })        // a LIST: proves the bucket + access
    },
    async privateHead(key) {
      return storage.getMetadata(key)
    },
    async publicList(prefix, cursor, limit) {
      const page = await storage.listPublished(prefix, { cursor, limit })
      return { items: page.objects, nextCursor: page.nextCursor }
    },
    async publicHead(key) {
      return storage.publishedMetadata(key)
    },
    async publicScan(cursor, limit) {
      const page = await storage.scanPublishedBucket({ cursor, limit })
      return { items: page.objects, nextCursor: page.nextCursor }
    },
  }
}
