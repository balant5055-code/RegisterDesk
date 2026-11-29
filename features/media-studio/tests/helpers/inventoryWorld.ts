// Test helper — builds a consistent emulator world (events, galleries, media records, settings) and
// the matching FAKE storage fixture for the inventory wrapper tests. Synthetic ids only; no personal data.

import type { Collections } from './fakeFirestoreRest'
import { STORAGE_FIXTURE_KIND, STORAGE_FIXTURE_SCHEMA_VERSION, type FixtureObject, type StorageFixture } from '@/features/media-studio/inventory/memoryObjectStore'

type R = 'medium' | 'thumbnail'
export interface AssetSpec { publish?: R[]; confirm?: R[]; visibility?: string; status?: string; noSource?: R[] }
export interface EventSpec {
  slug: string; eventId: string; uid: string
  /** Gallery document ids (scan order is document-id order). Default: one gallery `g-<eventId>`. */
  galleries?: string[]
  lifecycle?: string; moderation?: string; disabledByOverride?: boolean
  assets: AssetSpec[]
}

let uuidCounter = 0
const uuid = () => `${String(++uuidCounter).padStart(8, '0')}-d9cb-469f-a165-70867728950e`

export const SIZES = { original: 9_000, medium: 400_000, thumbnail: 30_000 } as const

export function buildWorld(events: EventSpec[], opts: { globalGalleryDisabled?: boolean; privateBucket?: string; publicBucket?: string } = {}): { collections: Collections; fixture: StorageFixture } {
  const collections: Collections = { events: {}, mediaGalleries: {}, mediaAssets: {}, mediaSettings: {}, system: {} }
  const priv: FixtureObject[] = []
  const pub: FixtureObject[] = []
  collections.system.businessConfiguration = { _meta: { version: 3 }, mediaStudio: { publicGalleryEnabled: !opts.globalGalleryDisabled } }
  for (const ev of events) {
    collections.events[ev.slug] = {
      uid: ev.uid, draftId: ev.eventId, lifecycleStatus: ev.lifecycle ?? 'published',
      ...(ev.moderation ? { moderationStatus: ev.moderation } : {}),
    }
    for (const gid of ev.galleries ?? [`g-${ev.eventId}`]) {
      collections.mediaGalleries[gid] = { galleryId: gid, organizerUid: ev.uid, eventId: ev.eventId, eventSlug: ev.slug }
    }
    if (ev.disabledByOverride) {
      collections.mediaSettings[ev.uid] = { eventLimitOverrides: { [ev.eventId]: { publicGalleryEnabled: false } } }
    }
    ev.assets.forEach((a, i) => {
      const assetId = `${ev.eventId}-a${i + 1}`
      const renditions: Record<string, { path: string; size: number; mimeType: string; width: number; height: number; etag: string }> = {}
      for (const r of ['original', 'medium', 'thumbnail'] as const) {
        const key = `events/${ev.slug}/photos/${r}/${uuid()}.jpg`
        const etag = `${r[0]}-${assetId}`
        renditions[r] = { path: key, size: SIZES[r], mimeType: 'image/jpeg', width: 10, height: 10, etag }
        if (!(a.noSource ?? []).includes(r as R)) priv.push({ key, size: SIZES[r], mimeType: 'image/jpeg', etag })
      }
      for (const r of a.publish ?? []) pub.push({ key: renditions[r].path, size: SIZES[r], mimeType: 'image/jpeg', etag: renditions[r].etag })
      const publicCopies = Object.fromEntries((a.confirm ?? []).map(r => [r, { path: renditions[r].path, sourceEtag: renditions[r].etag, confirmedAt: 1 }]))
      collections.mediaAssets[assetId] = {
        assetId, schemaVersion: 1, organizerUid: ev.uid, eventId: ev.eventId, eventSlug: ev.slug, galleryId: (ev.galleries ?? [`g-${ev.eventId}`])[0],
        albumId: null, checksum: 'c', originalFilename: null, renditions,
        bytesStored: 1, bytesOriginalSource: 1, mimeType: 'image/jpeg', width: 10, height: 10, profileId: 'p',
        status: a.status ?? 'ready', visibility: a.visibility ?? 'PUBLIC', uploadedBy: 'u', uploadedAt: 1, updatedAt: 1, downloadCount: 0,
        publicCopies,
      }
    })
  }
  return {
    collections,
    fixture: {
      kind: STORAGE_FIXTURE_KIND, schemaVersion: STORAGE_FIXTURE_SCHEMA_VERSION,
      privateBucket: opts.privateBucket ?? 'emu-private-assets', publicBucket: opts.publicBucket ?? 'emu-public-assets',
      private: priv, public: pub,
    },
  }
}

/** n simple, healthy, eligible events (one confirmed asset each) with gallery ids g01…gNN. */
export function simpleEvents(n: number, assetsPerEvent = 1): EventSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const k = String(i + 1).padStart(2, '0')
    return {
      slug: `race-${k}-Ab12Cd`, eventId: `ev${k}`, uid: `org${k}`, galleries: [`g${k}`],
      assets: Array.from({ length: assetsPerEvent }, () => ({ publish: ['medium', 'thumbnail'] as R[], confirm: ['medium', 'thumbnail'] as R[] })),
    }
  })
}
