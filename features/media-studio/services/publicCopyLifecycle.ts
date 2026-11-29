// RD-STORAGE-04 Phase 2A — the photo lifecycle's ONE connection to public copies.
//
// Every route and job that changes whether a photo may be public calls one of these:
//   publishEligibleAssetCopies   upload completion, a change TO PUBLIC
//   revokeAssetPublicCopies      a change AWAY from PUBLIC, an event-wide revocation (job)
//   syncAssetPublicCopies        "after a visibility change, make public copies match"
//   retryPendingPublicCleanup    the durable retry of a failed public removal (maintenance run)
//   sweepEventPublicPrefixes     event deletion: remove EVERY public copy under the event's
//                                approved prefixes, independent of any database record
//
// INVARIANTS
//   • No-op while public storage is not writable (`publicWritesEnabled`): behaviour is then exactly
//     as before Phase 2A. Nothing here ever makes a URL public — that is the confirmation's job
//     (utils/publicCopyConfirmation.ts) and the storage allow-list's.
//   • Eligibility reuses the AUTHORITATIVE public gate `resolvePublicEvent` (event exists, public
//     lifecycle, not taken down, `publicGalleryEnabled`). No new eligibility rule is invented.
//   • Ordering: publish = verified copy → confirm. Revoke = invalidate → remove → record failures.
//     A failed removal can never leave a valid confirmation: invalidation happened first.
//   • Never throws from the "sync" entry point; a public-copy failure never fails an upload,
//     a visibility change or a deletion. Logs carry asset ids and object keys only — never a
//     signed URL or a secret.

import { publicListPrefixesForEvent, storage } from '@/features/platform-storage'
import {
  clearPendingPublicCleanup, confirmPublicCopy, invalidatePublicCopy, recordPendingPublicCleanup,
} from '@/features/media-studio/repositories/assetRepo'
import { publishAssetRendition, type PublishOutcome, type PublicCopyDeps } from '@/features/media-studio/services/publicCopyService'
import { publicWritesEnabled } from '@/features/media-studio/services/uploadService'
import type { MediaAssetDoc, PublicCopyRendition } from '@/features/media-studio/types'
import { PUBLIC_COPY_RENDITIONS } from '@/features/media-studio/utils/publicCopyConfirmation'
import { isPublicObjectKey } from '@/features/platform-storage'
import { resolvePublicEvent } from '@/features/public-gallery/services/publicGalleryService'

export interface LifecycleDeps extends PublicCopyDeps {
  writable:      () => boolean
  eventEligible: (eventSlug: string) => Promise<boolean>
  recordPending: (assetId: string, paths: readonly string[]) => Promise<void>
  clearPending:  (assetId: string, paths: readonly string[]) => Promise<void>
  listPublished: (prefix: string) => Promise<string[]>
}

export const defaultLifecycleDeps: LifecycleDeps = {
  publishCopy:   (path, options) => storage.publishCopy(path, options),
  unpublish:     path => storage.unpublish(path),
  confirm:       confirmPublicCopy,
  invalidate:    invalidatePublicCopy,
  writable:      publicWritesEnabled,
  eventEligible: async slug => {
    try { return (await resolvePublicEvent(slug)) !== null } catch { return false }   // unknown ⇒ ineligible
  },
  recordPending: recordPendingPublicCleanup,
  clearPending:  clearPendingPublicCleanup,
  listPublished: async prefix => (await storage.listPublished(prefix, { limit: 1000 })).objects.map(o => o.path),
}

/** The allow-listed public paths of an asset's medium/thumbnail renditions (never the original). */
export function publicPathsOf(asset: Pick<MediaAssetDoc, 'renditions'>): string[] {
  const out: string[] = []
  for (const r of PUBLIC_COPY_RENDITIONS) {
    const p = asset.renditions?.[r]?.path
    if (p && isPublicObjectKey(p)) out.push(p)
  }
  return out
}

const log = (msg: string, ctx: Record<string, unknown>) => console.error(`[public-copies] ${msg}`, ctx)

export type PublishReport =
  | { skipped: 'public_storage_off' | 'not_public' | 'event_ineligible' }
  | { skipped?: undefined; results: Partial<Record<PublicCopyRendition, PublishOutcome>> }

/**
 * Copies and confirms each allow-listed rendition of a ready PUBLIC photo on an event eligible for
 * public delivery. Each rendition is independent: one failing never confirms it, and never blocks the
 * other. Never throws.
 */
export async function publishEligibleAssetCopies(asset: MediaAssetDoc, deps: LifecycleDeps = defaultLifecycleDeps): Promise<PublishReport> {
  try {
    if (!deps.writable()) return { skipped: 'public_storage_off' }
    if (asset.status !== 'ready' || asset.visibility !== 'PUBLIC') return { skipped: 'not_public' }
    if (!(await deps.eventEligible(asset.eventSlug))) return { skipped: 'event_ineligible' }

    const results: Partial<Record<PublicCopyRendition, PublishOutcome>> = {}
    for (const r of PUBLIC_COPY_RENDITIONS) {
      const path = asset.renditions?.[r]?.path
      if (!path || !isPublicObjectKey(path)) continue
      results[r] = await publishAssetRendition(asset, r, deps)
      if (!results[r]!.ok) log('publish failed (rendition stays private)', { assetId: asset.assetId, rendition: r, outcome: results[r] })
    }
    return { results }
  } catch (err) {
    log('publish aborted', { assetId: asset.assetId, err: err instanceof Error ? err.message : String(err) })
    return { results: {} }
  }
}

export interface RevokeReport { invalidated: boolean; removed: string[]; pending: string[] }

/**
 * Makes an asset's public copies ineligible: invalidates EVERY confirmation first, then removes the
 * public objects, recording any failure for retry. Throws ONLY if the invalidation itself fails —
 * the caller must not believe the photo is private when its confirmation may still stand.
 */
export async function revokeAssetPublicCopies(
  asset: Pick<MediaAssetDoc, 'assetId' | 'renditions' | 'publicCopies'>, deps: LifecycleDeps = defaultLifecycleDeps,
): Promise<RevokeReport> {
  const writable = deps.writable()
  const hasConfirmations = !!asset.publicCopies && Object.keys(asset.publicCopies).length > 0
  if (!writable && !hasConfirmations) return { invalidated: false, removed: [], pending: [] }

  // 1. Invalidate first (all renditions). Throws on failure — see above.
  await deps.invalidate({ assetId: asset.assetId })
  if (!writable) return { invalidated: true, removed: [], pending: [] }

  // 2. Remove the public objects (allow-listed paths only), 3. record what could not be removed.
  const removed: string[] = []
  const pending: string[] = []
  for (const path of publicPathsOf(asset)) {
    try { await deps.unpublish(path); removed.push(path) } catch { pending.push(path) }
  }
  if (pending.length > 0) {
    log('public removal failed; recorded for retry', { assetId: asset.assetId, pending })
    try { await deps.recordPending(asset.assetId, pending) } catch (err) {
      log('could not record pending cleanup', { assetId: asset.assetId, err: err instanceof Error ? err.message : String(err) })
    }
  }
  return { invalidated: true, removed, pending }
}

/**
 * After a visibility change: a ready PUBLIC photo is published (if its event is eligible); anything
 * else is revoked. Never throws — a public-copy failure must not fail the change that triggered it.
 */
export async function syncAssetPublicCopies(asset: MediaAssetDoc, deps: LifecycleDeps = defaultLifecycleDeps): Promise<void> {
  try {
    if (asset.status === 'ready' && asset.visibility === 'PUBLIC') await publishEligibleAssetCopies(asset, deps)
    else await revokeAssetPublicCopies(asset, deps)
  } catch (err) {
    log('sync failed', { assetId: asset.assetId, err: err instanceof Error ? err.message : String(err) })
  }
}

/**
 * Retries the public removals recorded on an asset. Idempotent: deleting an absent public object
 * succeeds; each removed path is cleared from the record, the fields go once nothing is left.
 */
export async function retryPendingPublicCleanup(
  asset: Pick<MediaAssetDoc, 'assetId' | 'publicCleanupPaths'>, deps: LifecycleDeps = defaultLifecycleDeps,
): Promise<{ removed: string[]; stillPending: string[] }> {
  const paths = (asset.publicCleanupPaths ?? []).filter(p => isPublicObjectKey(p))
  if (!deps.writable() || paths.length === 0) return { removed: [], stillPending: paths }
  const removed: string[] = []
  const stillPending: string[] = []
  for (const p of paths) {
    try { await deps.unpublish(p); removed.push(p) } catch { stillPending.push(p) }
  }
  // Non-allow-listed junk in the field is dropped too — it could never be removed through here.
  const drop = [...removed, ...(asset.publicCleanupPaths ?? []).filter(p => !isPublicObjectKey(p))]
  if (drop.length > 0) await deps.clearPending(asset.assetId, drop)
  return { removed, stillPending }
}

/**
 * Event deletion: removes every public copy under the event's APPROVED prefixes
 * (`events/{slug}/photos/{medium|thumbnail}/`) straight from the public bucket listing — it must not
 * depend on any media record surviving. Returns what is left so the resumable deletion manifest can
 * repeat the step until nothing remains. No-op while public storage is off.
 */
export async function sweepEventPublicPrefixes(eventSlug: string, deps: LifecycleDeps = defaultLifecycleDeps): Promise<{ removed: number; failed: string[]; done: boolean }> {
  if (!deps.writable()) return { removed: 0, failed: [], done: true }
  let removed = 0
  const failed: string[] = []
  let sawAny = false
  for (const prefix of publicListPrefixesForEvent(eventSlug)) {
    for (const key of await deps.listPublished(prefix)) {
      sawAny = true
      try { await deps.unpublish(key); removed++ } catch { failed.push(key) }
    }
  }
  if (failed.length > 0) log('event public sweep: removals failed (step will repeat)', { eventSlug, failed })
  return { removed, failed, done: !sawAny }
}
