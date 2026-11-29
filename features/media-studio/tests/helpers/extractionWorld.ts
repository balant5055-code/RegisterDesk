// Test helper — a RAW source world for the Phase 2C.4 extractors: full, realistic document shapes
// INCLUDING sensitive fields. Every sensitive value contains the marker "canary" (any case), so a
// leak anywhere downstream is detectable with one search. Ids never contain the marker.

import type { RawCollections, FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'

export const CANARY = /canary/i
export const SIZE = { original: 2_000_000, medium: 400_000, thumbnail: 30_000 } as const
let n = 0
const uuid = () => `${String(++n).padStart(8, '0')}-c4c4-4c4c-8c4c-4c4c4c4c4c4c`

type R = 'medium' | 'thumbnail'
interface AssetSpec {
  status?: string; visibility?: string
  publish?: R[]; confirm?: R[]
  /** renditions whose recorded ETag is missing */ noEtag?: R[]
  /** renditions whose private object is missing in R2 */ noPrivate?: R[]
  /** a deliberately invalid recorded size */ badSize?: R
}
interface EventSpec { slug: string; eventId: string; uid: string; galleries: string[]; lifecycle?: string; moderation?: string; disabledByOverride?: boolean; assets: AssetSpec[] }

export function sensitiveEvent(slug: string, uid: string, draftId: string, lifecycleStatus: string, moderationStatus?: string) {
  return {
    slug, uid, draftId, lifecycleStatus, ...(moderationStatus ? { moderationStatus } : {}),
    eventType: 'race', visibility: 'public',
    pricing: { eventType: 'paid', tickets: [{ name: 'Canary 10K', price: 'CANARY-PRICE-499' }] },
    eventDetails: {
      info: { name: 'Canary Marathon' },
      organizer: { name: 'CANARY Organizer Name', email: 'canary.organizer@example.com', phone: 'CANARY-PHONE-9988776655', bio: 'canary bio' },
      support: { supportEmail: 'canary.support@example.com', supportPhone: 'CANARY-SUPPORT-PHONE' },
      online: { meetingUrl: 'https://meet.example.com/canary', meetingId: 'CANARY-MEETING', passcode: 'CANARY-PASSCODE-4321' },
      physical: { addressLine1: 'CANARY 12 Private Street', pincode: 'CANARY-PIN' },
      integrations: { webhookUrl: 'https://hooks.example.com/canary' },
    },
    accessControl: {
      approvedContacts: [{ name: 'CANARY Approved Contact', mobileNumber: 'CANARY-MOBILE-9000000001', email: 'canary.contact@example.com', memberId: 'CANARY-MEMBER' }],
      inviteCode: { code: 'CANARY-INVITE-CODE' },
    },
    publishAgreement: { acceptedBy: 'CANARY-ACCEPTED-BY' },
    cancelReason: 'canary cancel reason',
  }
}

export function buildExtractionWorld(events: EventSpec[], opts: { globalDisabled?: boolean } = {}) {
  const c: RawCollections = { events: {}, mediaGalleries: {}, mediaAssets: {}, mediaSettings: {}, system: {}, registrations: { r1: { name: 'CANARY Attendee', email: 'canary.attendee@example.com' } } }
  const priv: FakeR2Object[] = []
  const pub: FakeR2Object[] = []
  const obj = (key: string, size: number, etag: string): FakeR2Object => ({ key, size, contentType: 'image/jpeg', etag, lastModified: '2026-11-18T08:00:00.000Z', body: 'CANARY-IMAGE-BYTES', exif: { Artist: 'CANARY EXIF ARTIST', GPS: 'CANARY-GPS' } })
  c.system.businessConfiguration = {
    _meta: { version: 7, updatedBy: 'CANARY-ADMIN-UID' },
    mediaStudio: { publicGalleryEnabled: !opts.globalDisabled, extraPhotoPricePaise: 'CANARY-MEDIA-PRICE' },
    branding: { supportEmail: 'canary.platform@example.com', supportPhone: 'CANARY-PLATFORM-PHONE', legalName: 'CANARY Legal Name' },
    fees: { platformFeePercent: 'CANARY-FEE' },
  }
  for (const ev of events) {
    c.events[ev.slug] = sensitiveEvent(ev.slug, ev.uid, ev.eventId, ev.lifecycle ?? 'published', ev.moderation)
    for (const g of ev.galleries) {
      c.mediaGalleries[g] = { galleryId: g, schemaVersion: 1, organizerUid: ev.uid, eventId: ev.eventId, eventSlug: ev.slug, name: 'CANARY Gallery Name', description: 'canary description', createdBy: 'CANARY-CREATOR-UID', assetCount: ev.assets.length, createdAt: 1, updatedAt: 1 }
    }
    const settings = (c.mediaSettings[ev.uid] ??= { organizerUid: ev.uid, schemaVersion: 1, eventLimitOverrides: {}, branding: { [ev.eventId]: { path: `events/${ev.slug}/branding/logo.png`, uploadedBy: 'CANARY-BRANDING-UPLOADER' } } }) as Record<string, Record<string, unknown>>
    settings.eventLimitOverrides[ev.eventId] = { maxPhotosPerEvent: 'CANARY-LIMIT', ...(ev.disabledByOverride ? { publicGalleryEnabled: false } : {}) }
    ev.assets.forEach((a, i) => {
      const assetId = `${ev.eventId}-a${i + 1}`
      const renditions: Record<string, Record<string, unknown>> = {}
      for (const r of ['original', 'medium', 'thumbnail'] as const) {
        const key = `events/${ev.slug}/photos/${r}/${uuid()}.jpg`
        const etag = `e-${assetId}-${r}`
        renditions[r] = { path: key, size: a.badSize === r ? 'big' : SIZE[r], mimeType: 'image/jpeg', width: 4000, height: 3000, ...(a.noEtag?.includes(r as R) ? {} : { etag }) }
        if (!a.noPrivate?.includes(r as R)) priv.push(obj(key, SIZE[r], etag))
      }
      for (const r of a.publish ?? []) pub.push(obj(renditions[r].path as string, SIZE[r], `e-${assetId}-${r}`))
      c.mediaAssets[assetId] = {
        assetId, schemaVersion: 1, organizerUid: ev.uid, eventId: ev.eventId, eventSlug: ev.slug, galleryId: ev.galleries[0], albumId: null,
        checksum: 'CANARY-CHECKSUM-SHA', originalFilename: 'CANARY-Jane-Doe-bib-1234.jpg', renditions,
        bytesStored: 1, bytesOriginalSource: 1, mimeType: 'image/jpeg', width: 4000, height: 3000, profileId: 'p',
        status: a.status ?? 'ready', visibility: a.visibility ?? 'PUBLIC', uploadedBy: 'CANARY-UPLOADER-UID', uploadedAt: 1, updatedAt: 1, downloadCount: 0,
        ...(a.confirm?.length ? { publicCopies: Object.fromEntries(a.confirm.map(r => [r, { path: renditions[r].path, sourceEtag: `e-${assetId}-${r}`, confirmedAt: 1_700_000_000_000 }])) } : {}),
      }
    })
  }
  return { collections: c, r2: { privateBucket: 'emu-private-assets', publicBucket: 'emu-public-assets', private: priv, public: pub } }
}

/**
 * THE seeded world (expected outcome documented in RD-STORAGE-07 §7):
 *   race-a  eligible       g01   a1 confirmed (both) · a2 no copies · a3 PRIVATE (invalid medium size) · a4 medium ETag missing
 *   race-b  draft          g02   a1 ready PUBLIC
 *   race-c  taken down     g03   a1
 *   race-d  override off   g04+g07 a1
 *   race-e  eligible       g05   a1 deleted · a2 pending
 *   race-f  eligible       g06   a1 private medium missing in R2 · + one orphan public object
 */
export function mainWorld() {
  n = 0
  const w = buildExtractionWorld([
    { slug: 'race-a-Ab12', eventId: 'evA', uid: 'org1', galleries: ['g01'], assets: [{ publish: ['medium', 'thumbnail'], confirm: ['medium', 'thumbnail'] }, {}, { visibility: 'PRIVATE', badSize: 'medium' }, { noEtag: ['medium'] }] },
    { slug: 'race-b-Ab12', eventId: 'evB', uid: 'org1', galleries: ['g02'], lifecycle: 'draft', assets: [{}] },
    { slug: 'race-c-Ab12', eventId: 'evC', uid: 'org1', galleries: ['g03'], moderation: 'taken_down', assets: [{}] },
    { slug: 'race-d-Ab12', eventId: 'evD', uid: 'org2', galleries: ['g04', 'g07'], disabledByOverride: true, assets: [{}] },
    { slug: 'race-e-Ab12', eventId: 'evE', uid: 'org2', galleries: ['g05'], assets: [{ status: 'deleted' }, { status: 'pending' }] },
    { slug: 'race-f-Ab12', eventId: 'evF', uid: 'org2', galleries: ['g06'], assets: [{ noPrivate: ['medium'] }] },
  ])
  w.collections.mediaGalleries.g01.experimentalNotes = 'CANARY unknown field value'
  w.r2.public.push({ key: `events/race-f-Ab12/photos/medium/${uuid()}.jpg`, size: SIZE.medium, contentType: 'image/jpeg', etag: 'e-orphan', lastModified: '2026-11-18T08:00:00.000Z', body: 'CANARY-ORPHAN-BYTES' })
  return w
}
