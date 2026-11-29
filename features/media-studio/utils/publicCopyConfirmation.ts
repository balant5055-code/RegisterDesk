// RD-STORAGE-04 F2 — is ONE rendition's public copy confirmed for its CURRENT source version?
//
// PURE, client-safe, and fail-closed: any missing, malformed or unexpected value — or any exception
// while reading the record — means "not confirmed", and the caller serves the private signed URL.
// A public URL is NEVER returned merely because a key is allow-listed; this evidence is required too
// (plus the storage layer's own allow-list + topology checks, applied by `storage.publicUrl`).
//
// Valid only when ALL hold:
//   • the asset is `ready` and `PUBLIC`
//   • the rendition is a public-copy rendition (medium | thumbnail)
//   • the rendition record exists with a recorded source version (`etag`)
//   • a confirmation exists whose `path` equals the rendition's CURRENT path
//     and whose `sourceEtag` equals the rendition's CURRENT `etag`
//   • the confirmation carries a confirmation time
// So an old confirmation can never authorise a different object (path) or a newer version of the
// same object (etag): either change makes it invalid.

import type {
  MediaAssetDoc, MediaRendition, PublicCopyConfirmation, PublicCopyRendition,
} from '@/features/media-studio/types'

export const PUBLIC_COPY_RENDITIONS: readonly PublicCopyRendition[] = ['medium', 'thumbnail']

export function isPublicCopyRendition(r: unknown): r is PublicCopyRendition {
  return (PUBLIC_COPY_RENDITIONS as readonly unknown[]).includes(r)
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0
/** ETags are compared unquoted; the record stores them unquoted (storage.getMetadata strips quotes). */
const cleanEtag = (v: string) => v.trim().replace(/^"|"$/g, '')

/** A Firestore Timestamp, Date or finite millisecond number. */
function hasTime(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0
  if (v instanceof Date) return !Number.isNaN(v.getTime())
  return !!v && typeof (v as { toMillis?: unknown }).toMillis === 'function'
}

/** Pure, never throws. True only for a valid confirmation of the rendition's current version. */
export function isPublicCopyConfirmed(asset: MediaAssetDoc | null | undefined, rendition: MediaRendition): boolean {
  try {
    if (!asset || asset.status !== 'ready' || asset.visibility !== 'PUBLIC') return false
    if (!isPublicCopyRendition(rendition)) return false
    const record = asset.renditions?.[rendition]
    if (!record || !nonEmpty(record.path) || !nonEmpty(record.etag)) return false
    const copies = asset.publicCopies
    if (!copies || typeof copies !== 'object' || Array.isArray(copies)) return false
    const c = (copies as Record<string, unknown>)[rendition] as PublicCopyConfirmation | undefined
    if (!c || typeof c !== 'object' || Array.isArray(c)) return false
    if (!nonEmpty(c.path) || c.path !== record.path) return false
    if (!nonEmpty(c.sourceEtag) || cleanEtag(c.sourceEtag) !== cleanEtag(record.etag)) return false
    return hasTime(c.confirmedAt)
  } catch {
    return false
  }
}
