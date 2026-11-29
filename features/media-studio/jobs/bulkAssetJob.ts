// RD-MEDIA-04 · Bulk operations — SERVER ONLY.
//
// "Delete every photo in this gallery", "move this album into that gallery", "publish these
// 40,000 photos" — as a resumable batch.
//
// ═══ REUSE, NOT A SECOND JOB SYSTEM ═══════════════════════════════════════════
// This is a `lib/jobs` Job. Leasing, fencing, chunking, cursor resume, cancellation and the
// counts block all come from `lib/jobs/kernel.ts` + `runner.ts` — the same kernel the
// certificate, registration-import and AI batches use. The only code below is the two
// strategy hooks that say WHAT to page over and WHAT to do per item.
// ══════════════════════════════════════════════════════════════════════════════
//
// ─── Why bulk cannot be a loop in a route ────────────────────────────────────
// A gallery holds tens of thousands of photos. Deleting them means one Firestore
// transaction and up to three object deletions EACH — minutes of work, far past any
// serverless request budget, and a half-finished sweep with no cursor would be
// unrecoverable. The kernel already solves exactly this, so nothing here re-solves it.

import { createJob, getJob } from '@/lib/jobs/kernel'
import { runJobChunk, type JobPage, type JobStrategy, type ProcessResult } from '@/lib/jobs/runner'
import type { Job } from '@/lib/jobs/types'
import {
  MEDIA_JOBS, type AssignableVisibility, type MediaAssetDoc, type MediaBulkAction,
} from '@/features/media-studio/types'
import {
  listAssets, markAssetDeleted, moveAsset, setAssetVisibility,
} from '@/features/media-studio/repositories/assetRepo'
import { getOwnedAlbum, getOwnedGallery } from '@/features/media-studio/repositories/galleryRepo'
import { removeObjects } from '@/features/media-studio/services/uploadService'
import { syncAssetPublicCopies } from '@/features/media-studio/services/publicCopyLifecycle'
import { deleteLinksForAsset } from '@/features/bib-detection/repositories/photoBibLinkRepo'
// PURE — kept out of this file so a route or a test can read the id rule without booting
// the Admin SDK.
import { bulkJobId } from '@/features/media-studio/utils/bulkOps'

export { bulkJobId }

/** mediaJobs/{jobId} — a generic `lib/jobs` Job plus this batch's own payload. */
export interface MediaBulkJob extends Job {
  action:      MediaBulkAction
  eventId:     string
  /** Scope: every ready photo in this gallery, optionally narrowed to one album. */
  galleryId:   string
  albumId:     string | null
  /** `move` only. */
  toGalleryId: string | null
  toAlbumId:   string | null
  /** `visibility` only. */
  visibility:  AssignableVisibility | null
}

interface Ctx {
  organizerUid: string
  action:       MediaBulkAction
  toGalleryId:  string | null
  toAlbumId:    string | null
  visibility:   AssignableVisibility | null
}

const PAGE_SIZE = 100
const LEASE_MS  = 60_000

const strategy: JobStrategy<MediaBulkJob, Ctx, MediaAssetDoc> = {
  /**
   * Re-validates the whole operation on EVERY chunk, not just at creation.
   *
   * A batch can run for many minutes across several ticks. A destination gallery deleted
   * halfway through would otherwise move the remaining photos into nothing.
   */
  async loadContext(job) {
    const gallery = await getOwnedGallery(job.galleryId, job.organizerUid)
    if (!gallery) return { ok: false, error: 'Gallery not found.' }

    if (job.action === 'move') {
      if (!job.toGalleryId) return { ok: false, error: 'A move needs a destination gallery.' }
      const dest = await getOwnedGallery(job.toGalleryId, job.organizerUid)
      if (!dest) return { ok: false, error: 'Destination gallery not found.' }
      if (dest.eventId !== gallery.eventId) {
        return { ok: false, error: 'Photos can only be moved within their own event.' }
      }
      if (job.toAlbumId) {
        const album = await getOwnedAlbum(job.toAlbumId, job.organizerUid)
        if (!album || album.galleryId !== job.toGalleryId) {
          return { ok: false, error: 'Destination album is not in that gallery.' }
        }
      }
    }

    if (job.action === 'visibility' && !job.visibility) {
      return { ok: false, error: 'A visibility change needs a target visibility.' }
    }

    return {
      ok: true,
      ctx: {
        organizerUid: job.organizerUid,
        action:       job.action,
        toGalleryId:  job.toGalleryId,
        toAlbumId:    job.toAlbumId,
        visibility:   job.visibility,
      },
    }
  },

  /**
   * Pages over the SOURCE gallery, always by cursor.
   *
   * PH-12 — this used to "drain" deletes and moves (re-read from the top until a page came back
   * empty). That never ended when processed photos stayed in scope: a whole-gallery move into an
   * album of the same gallery, or any page whose items kept failing. The cursor is a document
   * snapshot (`startAfter` on its `uploadedAt`), so it stays exact even after that document has left
   * the query (deleted, or moved out): nothing is skipped and no photo is processed twice.
   */
  async fetchPage(job, _ctx, cursor, limit): Promise<JobPage<MediaAssetDoc>> {
    const page = await listAssets({
      organizerUid: job.organizerUid,
      galleryId:    job.galleryId,
      albumId:      job.albumId,
      limit,
      cursor,
    })

    const items = page.assets.filter(a => a.status === 'ready')
    return { items, nextCursor: page.nextCursor, hasMore: page.nextCursor !== null }
  },

  /** One photo. A per-item failure is counted and never fails the batch. */
  async processItem(asset, job, ctx) {
    try {
      if (ctx.action === 'delete') {
        const outcome = await markAssetDeleted(asset.assetId)
        if (!outcome.ok) return { ok: false, error: 'Photo not found' }
        // Best-effort, exactly as the single-photo route does. A failure here leaves an
        // orphaned object, which the reclamation sweep picks up — the record is already
        // marked `deleted` and keeps its paths.
        await removeObjects(outcome.paths)
        // PH-22 — exactly what the single-photo DELETE route does: links to a deleted photo go with
        // it, fail-soft (a photo the organizer deleted is reported deleted even if this stumbles).
        try { await deleteLinksForAsset(asset.assetId) } catch (err) {
          console.error('[media-studio/bulk] bib link cleanup failed:', { assetId: asset.assetId, err })
        }
        return { ok: true }
      }

      if (ctx.action === 'move') {
        const outcome = await moveAsset({
          assetId:      asset.assetId,
          organizerUid: ctx.organizerUid,
          toGalleryId:  ctx.toGalleryId as string,
          toAlbumId:    ctx.toAlbumId,
        })
        return outcome.ok ? { ok: true } : { ok: false, error: outcome.error }
      }

      const outcome = await setAssetVisibility({
        assetId:      asset.assetId,
        organizerUid: ctx.organizerUid,
        visibility:   ctx.visibility as AssignableVisibility,
      })
      if (!outcome.ok) return { ok: false, error: outcome.error }
      // RD-STORAGE-04 Phase 2A — same as the single-photo route: public copies follow visibility.
      // Never throws; a no-op while public storage is off.
      await syncAssetPublicCopies(outcome.asset)
      return { ok: true }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : 'Failed' }
    }
  },
}

export interface CreateBulkJobInput {
  organizerUid: string
  createdBy:    string
  action:       MediaBulkAction
  galleryId:    string
  albumId:      string | null
  toGalleryId?: string | null
  toAlbumId?:   string | null
  visibility?:  AssignableVisibility | null
}

/** PH-02 — does a running batch carry exactly the target this request asks for? */
function sameBulkRequest(job: MediaBulkJob, input: CreateBulkJobInput): boolean {
  return (job.visibility ?? null) === (input.visibility ?? null)
    && (job.toGalleryId ?? null) === (input.toGalleryId ?? null)
    && (job.toAlbumId ?? null) === (input.toAlbumId ?? null)
}

export type CreateBulkOutcome =
  | { ok: true;  job: MediaBulkJob }
  | { ok: false; status: number; error: string }

/**
 * Creates the batch.
 *
 * The id is deterministic per (gallery, album, action), so double-clicking "Delete all"
 * resumes the existing batch instead of starting a second one racing the first. A completed
 * or cancelled batch with the same id is replaced, because the operation can legitimately be
 * run again later.
 */
export async function createBulkJob(input: CreateBulkJobInput): Promise<CreateBulkOutcome> {
  const gallery = await getOwnedGallery(input.galleryId, input.organizerUid)
  if (!gallery) return { ok: false, status: 404, error: 'Gallery not found' }

  if (input.albumId) {
    const album = await getOwnedAlbum(input.albumId, input.organizerUid)
    if (!album || album.galleryId !== input.galleryId) {
      return { ok: false, status: 404, error: 'Album not found in this gallery' }
    }
  }

  if (input.action === 'move') {
    if (!input.toGalleryId) {
      return { ok: false, status: 400, error: 'A move needs a destination gallery.' }
    }
    const dest = await getOwnedGallery(input.toGalleryId, input.organizerUid)
    if (!dest) return { ok: false, status: 404, error: 'Destination gallery not found' }
    if (dest.eventId !== gallery.eventId) {
      return { ok: false, status: 409, error: 'Photos can only be moved within their own event.' }
    }
    if (input.toGalleryId === input.galleryId && (input.toAlbumId ?? null) === input.albumId) {
      return { ok: false, status: 400, error: 'Those photos are already there.' }
    }
  }

  if (input.action === 'visibility' && !input.visibility) {
    return { ok: false, status: 400, error: 'A visibility change needs a target visibility.' }
  }

  const jobId = bulkJobId(input.galleryId, input.albumId, input.action)
  const existing = await getJob<MediaBulkJob>(MEDIA_JOBS, jobId)
  // PH-24 — a FAILED batch is replaced like a completed one, so the organizer can re-run it.
  if (existing && (existing.status === 'pending' || existing.status === 'processing')) {
    // PH-02 — the id names the scope and action only. A running batch is resumed ONLY by the same
    // request; a different target (PUBLIC vs PRIVATE, another destination) must never be reported
    // as queued while the opposite batch keeps running.
    if (!sameBulkRequest(existing, input)) {
      return {
        ok: false, status: 409,
        error: 'Another batch is still running on these photos. Wait for it to finish, then try again.',
      }
    }
    return { ok: true, job: existing }
  }

  // `assetCount` is maintained transactionally by every asset write, so the denominator
  // needs no scan. An album-scoped job uses the album's own counter.
  const total = input.albumId
    ? (await getOwnedAlbum(input.albumId, input.organizerUid))?.assetCount ?? 0
    : gallery.assetCount

  const job = await createJob<MediaBulkJob>(MEDIA_JOBS, jobId, {
    organizerUid: input.organizerUid,
    createdBy:    input.createdBy,
    action:       input.action,
    eventId:      gallery.eventId,
    galleryId:    input.galleryId,
    albumId:      input.albumId,
    toGalleryId:  input.toGalleryId ?? null,
    toAlbumId:    input.toAlbumId ?? null,
    visibility:   input.visibility ?? null,
  }, total)

  return { ok: true, job }
}

/** Advances one batch by a chunk. Safe to call repeatedly — it resumes. */
/** The strategy, exported so its per-item behaviour can be integration-tested without the job kernel. */
export { strategy as bulkAssetStrategy }

export async function runBulkChunk(jobId: string, budgetMs = 40_000): Promise<ProcessResult> {
  return runJobChunk<MediaBulkJob, Ctx, MediaAssetDoc>(jobId, strategy, {
    collection: MEDIA_JOBS,
    pageSize:   PAGE_SIZE,
    budgetMs,
    leaseMs:    LEASE_MS,
  })
}
