// RD-MEDIA-01 · Upload orchestration — SERVER ONLY.
//
// ─── How bytes actually move, and why ────────────────────────────────────────
// The server MINTS a presigned PUT URL per rendition; the browser PUTs the bytes straight
// to object storage. No image byte passes through this application.
//
// That is a deliberate reading of "uploads must occur through server-side infrastructure":
// the SERVER decides the key, authorizes the caller, validates the type and size, and
// issues the signature — a browser cannot upload anything the server did not authorize,
// because it has no credentials. What the server does not do is act as a byte relay, which
// at "thousands of photos" would be both a bottleneck and, on a serverless deployment, an
// outright 4.5 MB body-limit failure.
//
// Everything goes through `@/features/platform-storage`. This module never names Cloudflare
// R2 and never imports an S3 SDK.

import { sniffUploadedImage } from '@/lib/uploads/contentCheck'
import {
  StorageError, storage,
  assertMimeAllowed, assertSizeAllowed, buildObjectKey, generateObjectId,
  isDegradedPublicUrl, resolveUrlStrategy, maxBytesFor, isPublicObjectKey, publicStorageStatus,
  normalizeMimeType,
  type StorageAssetType,
} from '@/features/platform-storage'
import { UPLOAD_URL_TTL_SECONDS, type MediaAssetDoc, type MediaRendition } from '@/features/media-studio/types'
import { isPublicCopyConfirmed } from '@/features/media-studio/utils/publicCopyConfirmation'

/**
 * RD-MEDIA-SIZE-01 — the verdict on what ACTUALLY landed in the bucket for one rendition.
 *
 * The signed upload URL binds the key and content-type, not the length, so the size the
 * client declared at /prepare is only a claim. /complete reads the real size back from
 * storage and asks this, before recording anything:
 *   • never above the platform policy ceiling for the rendition's asset type;
 *   • exactly the size declared at /prepare, when the reservation recorded one (reservations
 *     created before the declared size was stored carry 0 and skip only this comparison).
 * Pure. Returns a user-safe message, or null when the stored object is acceptable.
 */
export function storedRenditionSizeError(
  rendition:    MediaRendition,
  actualSize:   number,
  declaredSize: number,
): string | null {
  const assetType = RENDITION_ASSET_TYPE[rendition]
  if (!assetType) return `Unknown rendition: ${rendition}`
  if (!Number.isFinite(actualSize) || actualSize <= 0) return `The ${rendition} image is empty.`
  if (actualSize > maxBytesFor(assetType)) return `The ${rendition} image is larger than allowed.`
  if (declaredSize > 0 && actualSize !== declaredSize) {
    return `The ${rendition} image does not match the size declared for this upload.`
  }
  return null
}

/**
 * PO-1 — NEW Media Studio renditions are optimized JPEG only. The browser always re-encodes
 * every rendition to JPEG (utils/browserImage.ts), but the browser is not a security boundary:
 * these checks stop a direct API caller from storing PNG / WebP / AVIF (or an untouched
 * original in any of those formats) as a Media Studio photo.
 *
 * Deliberately enforced HERE (Media Studio upload boundary) and NOT by narrowing the
 * platform-storage policy for `event-photo-*`: photos stored before PO-1 may be PNG/WebP/AVIF,
 * and the public-copy, reconciliation and backfill paths still validate them against that
 * policy. Existing photos are untouched.
 */
export const MEDIA_STUDIO_RENDITION_MIME = 'image/jpeg' as const

/** /prepare: the declared type of a new rendition must be exactly JPEG. */
export function isMediaStudioRenditionMime(declared: string): boolean {
  return typeof declared === 'string' && normalizeMimeType(declared) === MEDIA_STUDIO_RENDITION_MIME
}

/**
 * /complete: the object actually stored must be JPEG — by its stored Content-Type AND by its
 * leading bytes. A PNG/WebP/AVIF with a perfectly valid signature is still refused.
 * Pure. Returns a user-safe message, or null when acceptable. (Whether the bytes match the
 * stored type at all is the separate `contentMatchesDeclared` check.)
 */
export function mediaStudioStoredFormatError(storedMime: string, head: Uint8Array | null): string | null {
  if (!isMediaStudioRenditionMime(storedMime ?? '')) return 'Media Studio stores optimized JPEG photos only.'
  if (!head || sniffUploadedImage(head) !== MEDIA_STUDIO_RENDITION_MIME) return 'Media Studio stores optimized JPEG photos only.'
  return null
}

/** Which storage asset type backs each rendition. */
const RENDITION_ASSET_TYPE: Readonly<Record<MediaRendition, StorageAssetType>> = {
  original:  'event-photo-original',
  medium:    'event-photo-medium',
  thumbnail: 'event-photo-thumbnail',
}

// RD-MS-HOTFIX-01 · UPLOAD_URL_TTL_SECONDS moved to ../types (a module with no imports).
// Re-exported so every existing importer of this service keeps working unchanged.
export { UPLOAD_URL_TTL_SECONDS }

/** Renditions requested per photo in one prepare call. */
export interface RenditionRequest {
  rendition: MediaRendition
  mimeType:  string
  size:      number
}

export interface PreparedRendition {
  rendition: MediaRendition
  /** Object KEY the browser must PUT to. Recorded verbatim on completion. */
  path:      string
  uploadUrl: string
  mimeType:  string
  /**
   * P2.2A — true when `uploadUrl` is signed write-once: the PUT must carry `If-None-Match: *`, and
   * its body must be exactly the declared size (the browser derives `Content-Length` from the body;
   * scripts cannot set it). Absent/false ⇒ the URL is signed exactly as before.
   */
  writeOnce?: boolean
}

/**
 * P2.2A — whether Media Studio rendition upload URLs are signed write-once + exact-length.
 *
 * OFF unless `MEDIA_UPLOAD_WRITE_ONCE` is exactly `on`. Deliberately not on by default: two things
 * this code cannot verify decide whether it works against the real bucket —
 *   1. that Cloudflare R2 ENFORCES a signed `If-None-Match` / `Content-Length` on a PRESIGNED PUT, and
 *   2. that the bucket's CORS policy allows the `If-None-Match` request header (it is not
 *      CORS-safelisted; if it is not allowed, every browser upload fails its preflight).
 * Enable it per deployment only after both are verified on a non-production bucket.
 */
export function mediaUploadWriteOnceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.MEDIA_UPLOAD_WRITE_ONCE ?? '').trim().toLowerCase() === 'on'
}

export type PrepareOutcome =
  | { ok: true;  renditions: PreparedRendition[] }
  | { ok: false; status: number; error: string }

/**
 * Validates and issues one signed PUT URL per rendition.
 *
 * Validation runs BEFORE any URL is minted, so a disallowed type or an oversized file never
 * receives an upload capability at all. `assertMimeAllowed` is the platform-storage
 * allow-list: SVG, HTML and JavaScript are refused there, for every asset type.
 */
export async function prepareUploads(params: {
  eventSlug:  string
  renditions: readonly RenditionRequest[]
}): Promise<PrepareOutcome> {
  const { eventSlug, renditions } = params

  if (renditions.length === 0) {
    return { ok: false, status: 400, error: 'No renditions requested.' }
  }

  const prepared: PreparedRendition[] = []
  const writeOnce = mediaUploadWriteOnceEnabled()

  try {
    for (const req of renditions) {
      const assetType = RENDITION_ASSET_TYPE[req.rendition]
      if (!assetType) {
        return { ok: false, status: 400, error: `Unknown rendition: ${req.rendition}` }
      }

      // PO-1 — new Media Studio renditions are JPEG only (the route checks this first; repeated
      // here so no other caller of this service can mint a non-JPEG upload capability).
      if (!isMediaStudioRenditionMime(req.mimeType)) {
        return { ok: false, status: 415, error: 'Media Studio stores optimized JPEG photos only.' }
      }
      // Type + size are enforced by the platform layer's per-asset-type policy.
      const mimeType = assertMimeAllowed(assetType, req.mimeType)
      assertSizeAllowed(assetType, req.size)

      // The key is generated here, server-side. The browser never chooses a path, so it
      // cannot write outside its event's prefix even with a valid signature.
      const objectId = generateObjectId(mimeType)
      const path = buildObjectKey({ type: assetType, eventSlug, objectId })

      // P2.2A — when enabled, the URL can create this key ONCE, at exactly the declared size: a
      // later PUT (an overwrite after /complete) or a different-sized body fails at the store.
      const uploadUrl = await storage.generateSignedUrl({
        path, operation: 'write', mimeType, expiresIn: UPLOAD_URL_TTL_SECONDS,
        ...(writeOnce ? { writeOnce: { contentLength: req.size } } : {}),
      })

      prepared.push({ rendition: req.rendition, path, uploadUrl, mimeType, ...(writeOnce ? { writeOnce: true } : {}) })
    }
  } catch (err) {
    if (err instanceof StorageError) {
      const status = err.code === 'FILE_TOO_LARGE' ? 413
        : err.code === 'UNSUPPORTED_TYPE' ? 415
        : err.code === 'NOT_CONFIGURED' ? 503
        : 400
      return { ok: false, status, error: err.message }
    }
    throw err
  }

  return { ok: true, renditions: prepared }
}

/**
 * Best-effort removal of objects for an asset that was deleted or abandoned.
 *
 * Never throws: a failed cleanup must not fail the user's delete. It leaves an orphaned
 * object, which costs storage but breaks nothing — the opposite trade (failing the delete)
 * would leave the organizer unable to remove a photo at all.
 */
export async function removeObjects(paths: readonly string[]): Promise<{ removed: number; failed: number }> {
  let removed = 0
  let failed  = 0
  const publicWrites = publicWritesEnabled()

  for (const path of paths) {
    try {
      await storage.delete(path)
      removed++
    } catch {
      failed++
    }
    // RD-STORAGE-04 Phase 2A — the public COPY of an allow-listed rendition goes too. Its
    // confirmation was already cleared with the record (markAssetDeleted). A failure is counted,
    // so the record is NOT purged and the existing reclamation sweep retries it (it only purges a
    // record once every object is gone). Skipped entirely while public storage is off.
    if (publicWrites && isPublicObjectKey(path)) {
      try {
        await storage.unpublish(path)
      } catch (err) {
        failed++
        console.error('[media-studio] public copy removal failed (will be retried):', { path, code: (err as { code?: unknown })?.code })
      }
    }
  }

  return { removed, failed }
}

/**
 * RD-STORAGE-04 Phase 2A — may this deployment WRITE to the separate public bucket? False whenever
 * public storage is not configured, not declared for this deployment, or its topology is invalid —
 * in which case every public-copy integration is a no-op and behaviour is exactly as before.
 * Never throws.
 */
export function publicWritesEnabled(): boolean {
  try {
    return publicStorageStatus().writable
  } catch {
    return false
  }
}

/** How long a fallback signature lasts. Long enough to browse a gallery, short enough that
 *  a copied URL stops working. */
const FALLBACK_SIGNED_URL_TTL_SECONDS = 3600   // 1 hour

/** Logged once per process, not per image — see `isDegradedPublicUrl`. */
let warnedAboutMissingPublicUrl = false

/**
 * THE viewable URL for one rendition. Every media surface uses this one function.
 *
 * ─── RD-MEDIA-07: why this is not just `resolveUrl` ──────────────────────────
 * It used to be. `resolveUrl` maps PUBLIC → the durable public URL, which needs
 * `R2_PUBLIC_URL` — OPTIONAL by design (RD-STORAGE-01). On a bucket with no public domain it
 * therefore THREW for every public object, this function swallowed the error, and every
 * caller got `null`:
 *
 *   • the upload response returned `thumbnailUrl: null`
 *   • the organizer gallery browser showed "No preview"
 *   • the public gallery showed a placeholder
 *
 * The photo existed and was correct in all three cases. A public object with no public
 * domain is still perfectly servable — it can be SIGNED with the same credentials — so it
 * now is. The strategy lives in `resolveUrlStrategy` so the two surfaces cannot disagree.
 */
export async function resolveRenditionUrl(
  path: string,
  visibility: 'PUBLIC' | 'PRIVATE' | 'SIGNED_URL',
  /**
   * RD-STORAGE-04 F2 — `publicCopyConfirmed` must be TRUE (a valid confirmation for this rendition's
   * current source version, utils/publicCopyConfirmation.ts) for a durable public URL. Absent ⇒
   * false ⇒ the private signed URL, whatever the key and the deployment allow. Prefer
   * `resolveAssetRenditionUrl`, which derives it from the canonical record.
   */
  options?: { publicCopyConfirmed?: boolean },
): Promise<string | null> {
  try {
    const hasPublicBaseUrl = storage.publicUrl(path) !== null
    const confirmed = options?.publicCopyConfirmed === true
    const strategy = resolveUrlStrategy(visibility, hasPublicBaseUrl && confirmed)

    if (strategy === 'none') return null

    if (isDegradedPublicUrl(visibility, hasPublicBaseUrl) && !warnedAboutMissingPublicUrl) {
      warnedAboutMissingPublicUrl = true
      console.warn(
        '[media-studio] R2_PUBLIC_URL is not set, so every public image is being signed. '
        + 'This works, but the URLs cannot be cached by a CDN. Set R2_PUBLIC_URL to serve '
        + 'public photos from a durable, cacheable address.',
      )
    }

    if (strategy === 'public') {
      // Re-read, never reuse: a null here (config changed mid-call) falls through to signing.
      const url = storage.publicUrl(path)
      if (url) return url
    }

    return await storage.generateSignedUrl({
      path, operation: 'read', expiresIn: FALLBACK_SIGNED_URL_TTL_SECONDS,
    })
  } catch (err) {
    // Storage is unreachable or unconfigured entirely. A gallery listing degrades to a
    // placeholder rather than failing — but it is LOGGED, because the silent version of
    // this is what hid the missing public URL for two sprints.
    console.error('[media-studio] could not resolve a rendition URL:', { path, visibility, err })
    return null
  }
}

/**
 * RD-STORAGE-04 F2 — THE resolver for an asset's rendition: picks the first rendition in `order`
 * that exists, and asks for a public URL only when that rendition's public copy is CONFIRMED for its
 * current source version. Otherwise — no confirmation, a stale or malformed one, an original, a
 * non-allow-listed key, or public storage off — the private signed URL (existing behaviour).
 */
export async function resolveAssetRenditionUrl(
  asset: MediaAssetDoc,
  order: readonly MediaRendition[],
  visibility: 'PUBLIC' | 'PRIVATE' | 'SIGNED_URL' = asset.visibility,
): Promise<string | null> {
  for (const rendition of order) {
    const record = asset.renditions?.[rendition]
    if (!record?.path) continue
    return resolveRenditionUrl(record.path, visibility, { publicCopyConfirmed: isPublicCopyConfirmed(asset, rendition) })
  }
  return null
}

/** Whether storage is usable at all — surfaced so the UI can explain a cold failure. */
export function isStorageReady(): boolean {
  return storage.isConfigured()
}
