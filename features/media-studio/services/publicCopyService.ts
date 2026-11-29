// RD-STORAGE-04 F2 — publish / unpublish ONE rendition's public copy, with its confirmation.
//
// NOT CALLED BY ANY ROUTE YET. Public writes (and the backfill / synchronisation that would call
// these) are a later, separately approved phase. This file fixes the ORDERING those callers must use,
// because the ordering is what makes the confirmation trustworthy:
//
//   publish:   copy (conditional on the RECORDED source version)  →  then confirm
//              A failed copy or a refused verification writes no confirmation, and clears any stale
//              one. A failed confirmation write leaves an unconfirmed copy — never served (the URL
//              stays signed) and left for the reconciler.
//   unpublish: invalidate the confirmation  →  then remove the public object
//              If the removal fails, the confirmation is already gone, so the URL is already private.
//
// Dependencies are injectable so the failure paths are unit-testable without Firestore or R2.

import { storage } from '@/features/platform-storage'
import { confirmPublicCopy, invalidatePublicCopy, type PublicCopyConfirmOutcome } from '@/features/media-studio/repositories/assetRepo'
import type { MediaAssetDoc, PublicCopyRendition } from '@/features/media-studio/types'
import { isPublicCopyRendition } from '@/features/media-studio/utils/publicCopyConfirmation'

export interface PublicCopyDeps {
  publishCopy: (path: string, options: { expectedEtag: string }) => Promise<{ sourceEtag: string }>
  unpublish:   (path: string) => Promise<void>
  confirm:     (p: { assetId: string; organizerUid: string; rendition: PublicCopyRendition; path: string; sourceEtag: string }) => Promise<PublicCopyConfirmOutcome>
  invalidate:  (p: { assetId: string; rendition?: PublicCopyRendition }) => Promise<void>
}

const defaultDeps: PublicCopyDeps = {
  publishCopy: (path, options) => storage.publishCopy(path, options),
  unpublish:   path => storage.unpublish(path),
  confirm:     confirmPublicCopy,
  invalidate:  invalidatePublicCopy,
}

export type PublishOutcome =
  | { ok: true }
  | { ok: false; stage: 'precondition' | 'copy' | 'confirm'; reason: string }

/**
 * Copies one PUBLIC, ready rendition to the public bucket and records its confirmation. Never
 * throws: every failure is an outcome, and every failure leaves the rendition UNCONFIRMED.
 */
export async function publishAssetRendition(
  asset: MediaAssetDoc, rendition: PublicCopyRendition, deps: PublicCopyDeps = defaultDeps,
): Promise<PublishOutcome> {
  const record = isPublicCopyRendition(rendition) ? asset.renditions?.[rendition] : undefined
  if (asset.status !== 'ready' || asset.visibility !== 'PUBLIC' || !record?.path || !record.etag) {
    return { ok: false, stage: 'precondition', reason: 'The photo is not a ready PUBLIC photo with a recorded source version.' }
  }

  let sourceEtag: string
  try {
    ;({ sourceEtag } = await deps.publishCopy(record.path, { expectedEtag: record.etag }))
  } catch (err) {
    // Verification or copy failed: whatever was confirmed before no longer describes a verified copy.
    await deps.invalidate({ assetId: asset.assetId, rendition }).catch(() => undefined)
    return { ok: false, stage: 'copy', reason: err instanceof Error ? err.message : 'copy failed' }
  }

  try {
    const outcome = await deps.confirm({
      assetId: asset.assetId, organizerUid: asset.organizerUid, rendition, path: record.path, sourceEtag,
    })
    return outcome.ok ? { ok: true } : { ok: false, stage: 'confirm', reason: outcome.reason }
  } catch (err) {
    return { ok: false, stage: 'confirm', reason: err instanceof Error ? err.message : 'confirmation failed' }
  }
}

/**
 * Invalidates one rendition's confirmation, THEN removes its public object. Throws if the
 * invalidation itself fails (the caller must not believe the photo is private when it may not be).
 */
export async function unpublishAssetRendition(
  asset: Pick<MediaAssetDoc, 'assetId' | 'renditions'>, rendition: PublicCopyRendition, deps: PublicCopyDeps = defaultDeps,
): Promise<void> {
  await deps.invalidate({ assetId: asset.assetId, rendition })
  const path = asset.renditions?.[rendition]?.path
  if (path) await deps.unpublish(path)
}
