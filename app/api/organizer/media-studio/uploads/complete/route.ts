// POST /api/organizer/media-studio/uploads/complete
//
// Registers ONE finished photo's metadata after the browser has PUT every rendition.
//
// The server VERIFIES the bytes landed rather than trusting the client's word: each
// rendition's key is checked with a HEAD through StorageService, and the reported size must
// match what is actually in the bucket. A client claiming an upload it never made cannot
// inflate a gallery's counters.
//
// Idempotent: the assetId comes from /prepare, so a retried call after a dropped response
// overwrites the same record and nets the counters out.

import { NextRequest, NextResponse } from 'next/server'
import { storage } from '@/features/platform-storage'
import { authorizeMedia } from '@/features/media-studio/services/authorize'
import { uploadsRefusal } from '@/lib/uploads/uploadControlServer'
import { isServiceRestricted } from '@/lib/events/serviceRestrictionGate'
import { SERVICE_RESTRICTED_CODE, SERVICE_RESTRICTED_MESSAGE } from '@/lib/events/serviceRestrictions'
import { readObjectHead } from '@/lib/uploads/readObjectHead'
import { contentMatchesDeclared, IMAGE_SNIFF_BYTES } from '@/lib/uploads/contentCheck'
import { getOwnedAlbum, getOwnedGallery } from '@/features/media-studio/repositories/galleryRepo'
import { registerAsset, serializeAsset, UnreservedAssetError, getOwnedAsset } from '@/features/media-studio/repositories/assetRepo'
import { mediaStudioStoredFormatError, resolveRenditionUrl, storedRenditionSizeError } from '@/features/media-studio/services/uploadService'
import { checkSize } from '@/lib/config/mediaLimitLayers'
// RD-MS-CLOSURE-01 · ONE configuration source for the upload path.
//
// This route used to read `defaultVisibility` from the organizer's `mediaSettings` document
// through `getSettings`. That was a SECOND source of truth: the same key is a
// `MediaDefaultsConfig` field, resolvable global → plan → event through the resolver, offered
// in `EventOverridesPanel` and displayed as effective in `MediaLimitsPanel`.
//
// The two never met. An organizer who set an event to SIGNED_URL saw the override accepted,
// stored and rendered — and every photo still landed PUBLIC. A privacy control that reports
// success and does nothing is worse than one that is absent.
import { resolveMediaConfig } from '@/lib/config/resolveMediaConfig'
import { publishEligibleAssetCopies } from '@/features/media-studio/services/publicCopyLifecycle'
import {
  JPEG_POLICY_SCAN_BYTES, boundProfileId, evaluateJpegRendition, jpegPolicyRejectionLog,
} from '@/features/media-studio/services/jpegUploadPolicy'
import { enqueueableKinds, isAutoAnalyzeOnUpload, tryEnqueueAsset } from '@/features/ai'
import {
  MEDIA_RENDITIONS, type MediaAssetView, type MediaRendition, type RenditionRecord,
} from '@/features/media-studio/types'

export interface CompleteUploadResponse { asset: MediaAssetView }

const isSha256 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)

/** PH-17 — the largest source file a browser could plausibly hand to the encoder (2 GiB). */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeMedia(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  // RD-B5 Task 7 — the platform File Uploads switch, read fresh (fails closed). An upload URL issued BEFORE uploads were turned
  // off can still put bytes in the bucket within its lifetime; refusing here means they are never
  // registered (nor shown anywhere in the app). The reservation stays pending, so the existing
  // reclamation sweep removes its objects and frees its capacity unit — no new cleanup path.
  const uploadsOff = await uploadsRefusal()
  if (uploadsOff) return uploadsOff

  let raw: Record<string, unknown>
  try { raw = await req.json() as Record<string, unknown> }
  catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }

  const assetId   = typeof raw.assetId   === 'string' ? raw.assetId.trim()   : ''
  const galleryId = typeof raw.galleryId === 'string' ? raw.galleryId.trim() : ''
  const albumId   = typeof raw.albumId   === 'string' && raw.albumId.trim() !== ''
    ? raw.albumId.trim() : null
  // Task 1.1 P2 — `raw.profileId` is deliberately NOT read: the profile is the one bound to the
  // reservation at /prepare (see `profileId` below), so a completion cannot loosen it.
  const checksum  = isSha256(raw.checksum) ? raw.checksum : ''
  // PH-17 — a non-finite or absurd source size would corrupt the gallery's "space saved" counters.
  if (raw.bytesOriginalSource !== undefined && raw.bytesOriginalSource !== null
      && (typeof raw.bytesOriginalSource !== 'number' || !Number.isFinite(raw.bytesOriginalSource)
        || raw.bytesOriginalSource < 0 || raw.bytesOriginalSource > MAX_SOURCE_BYTES)) {
    return NextResponse.json({ error: 'bytesOriginalSource must be a file size in bytes.' }, { status: 400 })
  }
  const bytesOriginalSource = typeof raw.bytesOriginalSource === 'number'
    ? Math.max(0, Math.floor(raw.bytesOriginalSource)) : 0

  if (!assetId || !galleryId) {
    return NextResponse.json({ error: 'assetId and galleryId are required' }, { status: 400 })
  }
  if (!checksum) {
    return NextResponse.json({ error: 'A sha256 checksum of the original is required' }, { status: 400 })
  }
  if (!Array.isArray(raw.renditions) || raw.renditions.length === 0) {
    return NextResponse.json({ error: 'renditions[] is required' }, { status: 400 })
  }

  const gallery = await getOwnedGallery(galleryId, authz.workspaceUid)
  if (!gallery) return NextResponse.json({ error: 'Gallery not found' }, { status: 404 })
  // RD-E360-P5 — restricted after the upload URL was issued: the photo is never registered. Its reservation stays
  // pending, so the existing reclamation sweep removes the objects and frees the capacity unit.
  if (await isServiceRestricted(gallery.eventSlug, 'media')) {
    return NextResponse.json({ error: SERVICE_RESTRICTED_MESSAGE.media, code: SERVICE_RESTRICTED_CODE }, { status: 403 })
  }

  if (albumId) {
    const album = await getOwnedAlbum(albumId, authz.workspaceUid)
    if (!album || album.galleryId !== galleryId) {
      return NextResponse.json({ error: 'Album not found in this gallery' }, { status: 404 })
    }
  }

  // RD-MS-CLOSURE-01 · the SAME resolver every other upload route uses (`prepare`,
  // `duplicates`, `galleries`, `albums`). The gallery is already loaded above and carries the
  // event, so resolving costs no read this route was not already making.
  const mediaConfig = await resolveMediaConfig({
    organizerUid: authz.workspaceUid,
    eventId:      gallery.eventId,
    eventSlug:    gallery.eventSlug,
  })

  // ── Verify every rendition actually exists, and take its size from the BUCKET ──
  const renditions: Partial<Record<MediaRendition, RenditionRecord>> = {}
  let bytesStored = 0
  let width:  number | null = null
  let height: number | null = null
  let mimeType = 'image/jpeg'

  // ── Validate every claim BEFORE touching the network ──
  // Cheap, synchronous and fail-fast: a malformed or out-of-tenant path must be rejected
  // without having issued a single storage request.
  const claims: { rendition: MediaRendition; path: string }[] = []
  const claimed = new Set<string>()
  for (const entry of raw.renditions) {
    if (typeof entry !== 'object' || entry === null) {
      return NextResponse.json({ error: 'Malformed rendition.' }, { status: 400 })
    }
    const r = entry as Record<string, unknown>
    const rendition = typeof r.rendition === 'string' ? r.rendition : ''
    const path      = typeof r.path === 'string' ? r.path : ''

    if (!(MEDIA_RENDITIONS as readonly string[]).includes(rendition) || !path) {
      return NextResponse.json({ error: 'Malformed rendition.' }, { status: 400 })
    }
    // PH-03 — each rendition at most once (registerAsset then requires the exact reserved set).
    if (claimed.has(rendition)) {
      return NextResponse.json({ error: `Duplicate rendition: ${rendition}` }, { status: 400 })
    }
    claimed.add(rendition)

    // The key must sit under THIS event's prefix. A signed URL is scoped to one key, but
    // this stops a caller registering someone else's object into their own gallery.
    if (!path.startsWith(`events/${gallery.eventSlug}/`)) {
      return NextResponse.json({ error: 'Rendition path does not belong to this event.' }, { status: 400 })
    }

    // Task 1.1 P2 — the width/height the browser reports are no longer used. The stored size
    // (RD-SEO-8F.2 · SEO-32) is the REAL frame size, read from each JPEG's own header below.
    claims.push({ rendition: rendition as MediaRendition, path })
  }

  // ── RD-MEDIA-PERF-03: HEAD every rendition CONCURRENTLY ──
  // These were three sequential HeadObject round trips to object storage on the critical
  // path of every photo. They are independent keys; nothing ordered them.
  const metas = await Promise.all(claims.map(async c => {
    try {
      return { c, meta: await storage.getMetadata(c.path) }
    } catch {
      return { c, meta: null }
    }
  }))

  const missing = metas.find(m => m.meta === null)
  if (missing) {
    return NextResponse.json(
      { error: `The ${missing.c.rendition} image was not found in storage. The upload did not complete.` },
      { status: 409 },
    )
  }

  // ── RD-MEDIA-SIZE-01: the REAL size must be within limits and match the declaration ──
  // The signed PUT does not bind a length, so the bytes in the bucket can exceed what /prepare
  // authorised. Checked against the platform ceiling, this event's configured maximum (the
  // same limit /prepare applies) and the size declared on the reservation — BEFORE recording.
  const reservation = await getOwnedAsset(assetId, authz.workspaceUid)
  const violation = metas.map(({ c, meta }) => {
    const size = meta?.size ?? 0
    const declared = reservation?.renditions?.[c.rendition]?.size ?? 0
    return storedRenditionSizeError(c.rendition, size, typeof declared === 'number' ? declared : 0)
      ?? (checkSize(size, mediaConfig.maxUploadFileSizeBytes).ok ? null : `The ${c.rendition} image is larger than allowed for this event.`)
  }).find((e): e is string => !!e)
  if (violation) {
    // Delete ONLY what is provably this upload's own, still-unfinished objects: the reservation
    // is this organizer's, still `pending`, for this event, and every path is exactly a key it
    // authorised. A `ready` asset (an idempotent replay) is never touched; anything else is left
    // for the reclamation sweep, which deletes a pending reservation's keys and frees its unit.
    const ownPending = !!reservation && reservation.status === 'pending'
      && reservation.eventSlug === gallery.eventSlug
      && claims.every(c => reservation.renditions?.[c.rendition]?.path === c.path)
    if (ownPending) await Promise.all(claims.map(c => storage.delete(c.path).catch(() => undefined)))
    return NextResponse.json({ error: violation, code: 'UPLOAD_SIZE_REJECTED' }, { status: 413 })
  }

  // ── RD-B5 Task 7: the stored bytes must BE an image of the type they were stored as ──
  // The signed PUT binds the declared Content-Type, not the content. Only the leading bytes are
  // read. A definite mismatch is handled exactly like a size violation above (this upload's own
  // pending objects only); bytes that could not be read are "not verified" — refused, left pending.
  //
  // Task 1.1 P2 — ONE bounded range read per rendition (≤ 64 KB, never the whole object) serves
  // both checks: the magic check below sees exactly the first IMAGE_SNIFF_BYTES it always saw, and
  // the JPEG policy further down parses the header from the same bytes.
  const heads = await Promise.all(metas.map(async ({ c, meta }) => ({
    c, meta, head: await readObjectHead(c.path, JPEG_POLICY_SCAN_BYTES),
  })))
  if (heads.some(h => h.head === null)) {
    return NextResponse.json(
      { error: 'We couldn’t verify the uploaded image. Please try the upload again.', code: 'UPLOAD_CONTENT_UNVERIFIED' },
      { status: 503 },
    )
  }
  // PO-1 — and it must be JPEG: by stored Content-Type AND by its leading bytes. A PNG/WebP/AVIF
  // with a perfectly valid signature is refused exactly like a mismatch (same cleanup rule).
  const sniff = (head: Uint8Array | null) => head ? head.subarray(0, IMAGE_SNIFF_BYTES) : head
  const notImage = heads.find(h => !contentMatchesDeclared(sniff(h.head), h.meta?.mimeType ?? '')
    || mediaStudioStoredFormatError(h.meta?.mimeType ?? '', sniff(h.head)) !== null)
  if (notImage) {
    const ownPending = !!reservation && reservation.status === 'pending'
      && reservation.eventSlug === gallery.eventSlug
      && claims.every(c => reservation.renditions?.[c.rendition]?.path === c.path)
    if (ownPending) await Promise.all(claims.map(c => storage.delete(c.path).catch(() => undefined)))
    return NextResponse.json(
      {
        error: mediaStudioStoredFormatError(notImage.meta?.mimeType ?? '', sniff(notImage.head)) && contentMatchesDeclared(sniff(notImage.head), notImage.meta?.mimeType ?? '')
          ? `The ${notImage.c.rendition} file is not a JPEG. Media Studio stores optimized JPEG photos only.`
          : `The ${notImage.c.rendition} file is not a valid image of the type it was uploaded as.`,
        code: 'UPLOAD_CONTENT_REJECTED',
      },
      { status: 415 },
    )
  }

  // ── Task 1.1 P2: the JPEG must satisfy the policy of the profile bound at /prepare ──
  // Real structure from each rendition's own header: well-formed and supported, no EXIF / XMP /
  // IPTC / COM (ICC colour profiles are allowed), and the longest edge within the bound profile's
  // master edge, 1600 px (medium) or 400 px (thumbnail). The profile comes ONLY from the
  // reservation — or, for an idempotent replay, the ready record it became — never from the body.
  // Anything the parser cannot establish as safe is refused. Same cleanup rule as above: only this
  // upload's own still-pending objects are deleted; a ready asset is never touched.
  const profileId = boundProfileId(reservation?.profileId)
  const verified = new Map<MediaRendition, { width: number; height: number }>()
  for (const { c, head } of heads) {
    const verdict = evaluateJpegRendition(c.rendition, profileId, head)
    if (!verdict.ok) {
      console.warn(jpegPolicyRejectionLog(c.rendition, profileId, verdict))
      const ownPending = !!reservation && reservation.status === 'pending'
        && reservation.eventSlug === gallery.eventSlug
        && claims.every(x => reservation.renditions?.[x.rendition]?.path === x.path)
      if (ownPending) await Promise.all(claims.map(x => storage.delete(x.path).catch(() => undefined)))
      return NextResponse.json({ error: verdict.message, code: verdict.code }, { status: 422 })
    }
    verified.set(c.rendition, { width: verdict.width, height: verdict.height })
  }

  for (const { c, meta } of metas) {
    if (!meta) continue   // unreachable: the guard above returned
    const dims = verified.get(c.rendition) ?? null   // always present: every claim passed the policy above
    renditions[c.rendition] = {
      path: c.path, size: meta.size, mimeType: meta.mimeType, width: dims?.width ?? null, height: dims?.height ?? null,
      // RD-STORAGE-04 F2 — the verified source version, from the HEAD above (no extra call). A
      // public-copy confirmation is only ever valid for exactly this version.
      ...(meta.checksum ? { etag: meta.checksum } : {}),
    }
    bytesStored += meta.size
    if (c.rendition === 'original') { width = dims?.width ?? null; height = dims?.height ?? null; mimeType = meta.mimeType }
  }

  // RD-PHOTO-01 — the photo's unit of paid event capacity was taken at /uploads/prepare, together
  // with its `pending` reservation. `registerAsset` only promotes THAT reservation (same organizer,
  // event and object keys) to `ready`; a completion without one is refused (UnreservedAssetError).
  // The organizer-level Media Credits consumption that used to ride this write is retired.
  // PH-03 — set by registerAsset from INSIDE its transaction (see `onOutcome` below).
  let promoted = false
  const runRegister = () => registerAsset({
    assetId,
    organizerUid: authz.workspaceUid,
    eventId:      gallery.eventId,
    eventSlug:    gallery.eventSlug,
    galleryId,
    albumId,
    checksum,
    originalFilename: typeof raw.originalFilename === 'string'
      ? raw.originalFilename.slice(0, 200) : null,
    renditions,
    bytesStored,
    // Never below what was actually stored — a client under-reporting the source size would
    // otherwise manufacture a negative "space saved".
    bytesOriginalSource: Math.max(bytesOriginalSource, bytesStored),
    mimeType,
    width,
    height,
    profileId,
    // RD-MS-CLOSURE-01 · resolved global → plan → event, so a per-event override actually
    // reaches the photo it was set for.
    visibility: mediaConfig.defaultVisibility,
    uploadedBy: authz.callerUid,
  }, { onOutcome: o => { promoted = o.promoted } })

  let asset: Awaited<ReturnType<typeof registerAsset>>
  try {
    asset = await runRegister()
  } catch (err) {
    if (err instanceof UnreservedAssetError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 409 })
    }
    throw err
  }

  // PH-03 — a repeated (or concurrent) completion of a photo that was already READY is a no-op:
  // registerAsset left the record untouched, and nothing below may re-queue it or re-publish it
  // (its visibility may have been changed by the organizer since). Only the call that promoted it
  // continues.
  if (!promoted) {
    const replayThumb = asset.renditions.thumbnail ?? asset.renditions.medium ?? asset.renditions.original
    const replayUrl = replayThumb ? await resolveRenditionUrl(replayThumb.path, asset.visibility) : null
    return NextResponse.json({ asset: serializeAsset(asset, replayUrl) } satisfies CompleteUploadResponse,
      { status: 201, headers: { 'Cache-Control': 'no-store' } })
  }

  // ── RD-AI-01: hand the finished photo to the AI pipeline ────────────────────
  // This is the "Media Upload → AI Queue" edge, and it is INERT: `isAutoAnalyzeOnUpload()`
  // requires BOTH a configured provider (there is none) AND an explicit opt-in env flag, so
  // no job is created and no backlog of unrunnable work accumulates.
  //
  // FAIL-SOFT by construction: `tryEnqueueAsset` swallows its own failures and the whole
  // block is wrapped, because a photo upload must never fail because AI is unavailable.

  if (isAutoAnalyzeOnUpload()) {
    try {
      for (const kind of enqueueableKinds()) {
        await tryEnqueueAsset({
          organizerUid: authz.workspaceUid,
          eventId:      gallery.eventId,
          eventSlug:    gallery.eventSlug,
          assetId:      asset.assetId,
          galleryId:    asset.galleryId,
          albumId:      asset.albumId,
          kind,
          createdBy:    authz.callerUid,
        })
      }
    } catch (err) {
      console.error('[media-studio/uploads/complete] AI enqueue failed:', err)
    }
  }

  // RD-STORAGE-04 Phase 2A — copy + confirm the allow-listed renditions of a PUBLIC photo on an
  // eligible event. Never throws and never fails the upload; a no-op while public storage is off.
  await publishEligibleAssetCopies(asset)

  const thumb = asset.renditions.thumbnail ?? asset.renditions.medium ?? asset.renditions.original
  const thumbnailUrl = thumb ? await resolveRenditionUrl(thumb.path, asset.visibility) : null

  const body: CompleteUploadResponse = { asset: serializeAsset(asset, thumbnailUrl) }
  return NextResponse.json(body, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}
