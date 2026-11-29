// RD-STORAGE-05 Phase 2C.2 — the dependency-injection boundary of the emulator-only inventory.
//
// The reconciliation engine receives ONLY this ReconcileReader. It is built from exactly two injected
// dependencies — the emulator Firestore client (two read request shapes, loopback only) and the
// in-memory object store (LIST + HEAD) — plus PURE eligibility helpers. It never imports the
// production reader, lib/env, lib/firebase, the storage provider, Sentry or any repository.
//
// Eligibility parity with the production reader (reconciliationReader.ts):
//   readEvent             events/{slug}; lifecycleStatus back-filled with deriveLifecycleStatus (as getEventBySlug)
//   galleryEnabled        system/businessConfiguration.mediaStudio resolved over code defaults
//                         (resolveBusinessConfig) + mediaSettings/{uid}.eventLimitOverrides[eventId],
//                         merged by mergeMediaLayers (as resolveMediaConfig; there is no plan layer)
//   authoritativeEligible isPubliclyViewable + uid/draftId present + publicGalleryEnabled (as resolvePublicEvent)
//
// One deliberate difference, always toward "indeterminate": the production resolvers swallow a
// failed config/settings read and fall back to defaults; here a failed read THROWS, so the engine
// reports the event's eligibility as unknown instead of guessing.

import type { ReconcileReader, EventRef } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import type { MediaAssetDoc } from '@/features/media-studio/types'
import type { ModerationStatus } from '@/lib/admin/moderation'
import type { MediaOverridableConfig } from '@/lib/config/businessConfig'
import { mergeMediaLayers } from '@/lib/config/mediaLimitLayers'
import { resolveBusinessConfig } from '@/lib/config/businessConfig'
import { deriveLifecycleStatus } from '@/lib/events/lifecycleStateMachine'
import { isPubliclyViewable } from '@/lib/events/publicEventGate'
import { buildEventPrefix } from '@/features/platform-storage/utils/paths'
import { assertPublicListPrefix, assertPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'
import type { EmulatorFirestore } from './emulatorFirestore'
import type { MemoryObjectStore } from './memoryObjectStore'
import type { DatasetProvenance } from './datasetProvenance'
import { readOnlySurface } from './inventoryGuards'

export interface IsolatedReaderDeps {
  firestore: EmulatorFirestore
  store:     MemoryObjectStore
  identity:  { projectId: string; firestoreEmulatorHost: string; provenance?: DatasetProvenance }
  /** Events already inspected by an earlier segment of the same scan — their galleries are skipped. */
  skipEventIds?: ReadonlySet<string>
}

export const READER_SURFACE = [
  'environment', 'listGalleriesPage', 'readEvent', 'galleryEnabled', 'authoritativeEligible',
  'listAssetsPage', 'privateProbe', 'privateHead', 'publicList', 'publicHead', 'publicScan',
] as const

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

export function createIsolatedInventoryReader(deps: IsolatedReaderDeps): ReconcileReader {
  const { firestore, store, identity } = deps
  const skip = deps.skipEventIds ?? new Set<string>()
  let globalMediaStudio: ReturnType<typeof resolveBusinessConfig>['mediaStudio'] | null = null

  async function mediaStudioGlobal() {
    if (!globalMediaStudio) {
      const doc = await firestore.getDocument('system', 'businessConfiguration')   // throws on failure (never defaults silently)
      const { _meta: _ignored, ...sections } = (doc ?? {}) as Record<string, unknown>
      void _ignored
      globalMediaStudio = resolveBusinessConfig(sections as Parameters<typeof resolveBusinessConfig>[0]).mediaStudio
    }
    return globalMediaStudio
  }

  async function resolveGallery(organizerUid: string, eventId: string) {
    const global = await mediaStudioGlobal()
    let event: Partial<MediaOverridableConfig> = {}
    if (eventId) {
      const settings = await firestore.getDocument('mediaSettings', organizerUid)
      const overrides = settings?.eventLimitOverrides as Record<string, Partial<MediaOverridableConfig>> | undefined
      event = overrides?.[eventId] ?? {}
    }
    return mergeMediaLayers(global, {}, event, null)
  }

  async function eventView(slug: string) {
    const raw = await firestore.getDocument('events', slug)
    if (!raw) return null
    return {
      uid:              str(raw.uid),
      draftId:          str(raw.draftId),
      lifecycleStatus:  deriveLifecycleStatus(raw),
      moderationStatus: (raw.moderationStatus ?? null) as ModerationStatus | null,
    }
  }

  const reader: ReconcileReader = {
    environment() {
      return {
        deploymentEnv:         'emulator',
        projectId:             identity.projectId,
        firestoreEmulatorHost: identity.firestoreEmulatorHost,
        privateBucket:         store.privateBucket,
        publicBucket:          store.publicBucket,
        publicState:           'fake',
        storageIdentity:       `fake-fixture:${store.fixtureSha256}`,
        // RD-STORAGE Commit 1 — which dataset this report describes (merge and plan check it).
        ...(identity.provenance ? { datasetProvenance: identity.provenance } : {}),
        publicInspectable:     true,
        privateInspectable:    true,
      }
    },

    async listGalleriesPage(cursor, limit) {
      const n = Math.max(1, Math.min(limit, 500))
      const docs = await firestore.queryPage({ collection: 'mediaGalleries', equals: [], startAfterId: cursor, limit: n })
      const items: EventRef[] = docs
        .map(d => ({ organizerUid: str(d.data.organizerUid) ?? '', eventId: str(d.data.eventId) ?? '', eventSlug: str(d.data.eventSlug) ?? '', galleryId: str(d.data.galleryId) }))
        .filter(g => !skip.has(g.eventId))
      // The cursor follows the UNFILTERED page, exactly as the production repository does.
      return { items, nextCursor: docs.length === n ? docs[docs.length - 1].id : null }
    },

    async readEvent(eventSlug) {
      const v = await eventView(eventSlug)
      if (!v) return { exists: false }
      return { exists: true, uid: v.uid, draftId: v.draftId, lifecycleStatus: v.lifecycleStatus ?? null, moderationStatus: v.moderationStatus }
    },

    async galleryEnabled(ref) {
      const c = await resolveGallery(ref.organizerUid, ref.eventId)
      return { enabled: c.publicGalleryEnabled, source: c.source.publicGalleryEnabled }
    },

    async authoritativeEligible(eventSlug) {
      const v = await eventView(eventSlug)
      if (!v || !isPubliclyViewable(v)) return false
      if (!v.uid || !v.draftId) return false
      return (await resolveGallery(v.uid, v.draftId)).publicGalleryEnabled
    },

    async listAssetsPage(ref, status, cursor, limit) {
      const n = Math.max(1, Math.min(limit, 500))
      const docs = await firestore.queryPage({
        collection: 'mediaAssets',
        equals: [['organizerUid', ref.organizerUid], ['eventId', ref.eventId], ['status', status]],
        startAfterId: cursor, limit: n,
      })
      return { items: docs.map(d => d.data as unknown as MediaAssetDoc), nextCursor: docs.length === n ? docs[docs.length - 1].id : null }
    },

    async privateProbe(eventSlug) {
      await store.list('private', buildEventPrefix(eventSlug), null, 1)
    },
    async privateHead(key) {
      return store.head('private', key)
    },
    async publicList(prefix, cursor, limit) {
      assertPublicListPrefix(prefix)
      return store.list('public', prefix, cursor, limit)
    },
    async publicHead(key) {
      assertPublicObjectKey(key)
      return store.head('public', key)
    },
    async publicScan(cursor, limit) {
      return store.list('public', '', cursor, limit)
    },
  }
  return readOnlySurface(reader, 'inventoryReader')
}
