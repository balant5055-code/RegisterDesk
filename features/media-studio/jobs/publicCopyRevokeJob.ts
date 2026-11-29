// RD-STORAGE-04 Phase 2A — event-wide public-copy REVOCATION, as a resumable lib/jobs Job.
//
// When an event stops being eligible for public photo delivery (lifecycle leaves the public set,
// takedown, per-event gallery switched off, deletion), EVERY photo's public confirmation must be
// invalidated and its public objects removed. An event holds up to 3,000 photos, so this cannot run
// inline in the request that caused it — it is a Job in the EXISTING `mediaJobs` queue, driven by the
// EXISTING media maintenance run (cron + manual page) exactly like bulk jobs.
//
//   • Enqueueing is a no-op (no Firestore access at all) while public storage is not writable.
//   • Idempotent: a duplicate trigger while a revocation is active reuses it; every item step is
//     itself idempotent (invalidate → remove → record), so a re-run or a resume is safe.
//   • Public gallery delivery stops IMMEDIATELY regardless of this job — `resolvePublicEvent` gates
//     every public path. This job removes what a gate cannot: the confirmations and the objects.

import { createJob, getJob } from '@/lib/jobs/kernel'
import { runJobChunk, type JobPage, type JobStrategy, type ProcessResult } from '@/lib/jobs/runner'
import type { Job } from '@/lib/jobs/types'
import { listEventReadyAssetsPage } from '@/features/media-studio/repositories/assetRepo'
import { defaultLifecycleDeps, revokeAssetPublicCopies, type LifecycleDeps } from '@/features/media-studio/services/publicCopyLifecycle'
import { MEDIA_JOBS, PUBLIC_COPY_REVOKE_KIND, type MediaAssetDoc } from '@/features/media-studio/types'

export type RevocationReason = 'lifecycle' | 'takedown' | 'gallery_disabled' | 'event_deleted'

export interface PublicCopyRevokeJob extends Job {
  kind:      typeof PUBLIC_COPY_REVOKE_KIND
  eventId:   string
  eventSlug: string | null
  reason:    RevocationReason
}

export const isPublicCopyRevokeJob = (j: unknown): j is PublicCopyRevokeJob =>
  !!j && (j as { kind?: unknown }).kind === PUBLIC_COPY_REVOKE_KIND

/** lib/jobs/types JobStatus values that mean "still going". */
const ACTIVE = new Set(['pending', 'processing'])
const baseJobId = (eventId: string) => `pubrevoke_${eventId}`
const PAGE_SIZE = 100
const LEASE_MS  = 90_000

export type EnqueueOutcome =
  | { enqueued: false; reason: 'public_storage_off' | 'invalid_input' }
  | { enqueued: true; jobId: string; reused: boolean }

/** Seam for tests — the kernel calls this module makes. */
export interface RevokeJobKernel {
  getJob:    (jobId: string) => Promise<PublicCopyRevokeJob | null>
  createJob: (jobId: string, seed: Record<string, unknown>) => Promise<unknown>
  now:       () => number
}
const defaultKernel: RevokeJobKernel = {
  getJob:    jobId => getJob<PublicCopyRevokeJob>(MEDIA_JOBS, jobId),
  createJob: (jobId, seed) => createJob(MEDIA_JOBS, jobId, seed, 0),
  now:       () => Date.now(),
}

/**
 * Enqueues (or reuses) the revocation for one event. Safe to call from any lifecycle path, any
 * number of times. Never throws for a disabled deployment; throws only if Firestore fails while
 * public storage IS enabled (callers catch and log — the gate has already stopped delivery).
 */
export async function enqueueEventPublicCopyRevocation(
  input: { organizerUid: string; eventId: string; eventSlug?: string | null; reason: RevocationReason; createdBy?: string },
  deps: { writable: () => boolean } = defaultLifecycleDeps,
  kernel: RevokeJobKernel = defaultKernel,
): Promise<EnqueueOutcome> {
  if (!deps.writable()) return { enqueued: false, reason: 'public_storage_off' }
  if (!input.organizerUid || !input.eventId || input.eventId.includes('/')) return { enqueued: false, reason: 'invalid_input' }

  const base = baseJobId(input.eventId)
  const existing = await kernel.getJob(base)
  if (existing && ACTIVE.has(existing.status)) return { enqueued: true, jobId: base, reused: true }
  // A finished earlier revocation keeps its record; a new one gets a fresh id.
  const jobId = existing ? `${base}_${kernel.now()}` : base
  await kernel.createJob(jobId, {
    kind:         PUBLIC_COPY_REVOKE_KIND,
    organizerUid: input.organizerUid,
    createdBy:    input.createdBy ?? input.organizerUid,
    eventId:      input.eventId,
    eventSlug:    input.eventSlug ?? null,
    reason:       input.reason,
  })
  return { enqueued: true, jobId, reused: false }
}

interface Ctx { deps: LifecycleDeps }

export function revokeStrategy(deps: LifecycleDeps = defaultLifecycleDeps, page = listEventReadyAssetsPage): JobStrategy<PublicCopyRevokeJob, Ctx, MediaAssetDoc> {
  return {
    async loadContext() {
      // Public storage turned off after enqueue: the objects cannot be reached to remove them, so
      // the job fails loudly rather than reporting a cleanup that did not happen.
      return deps.writable() ? { ok: true, ctx: { deps } } : { ok: false, error: 'Public storage is not writable; revocation cannot run.' }
    },
    async fetchPage(job, _ctx, cursor, limit): Promise<JobPage<MediaAssetDoc>> {
      const res = await page({ organizerUid: job.organizerUid, eventId: job.eventId, cursor, limit })
      return { items: res.assets, nextCursor: res.nextCursor, hasMore: res.nextCursor !== null }
    },
    async processItem(asset, _job, ctx) {
      try {
        const r = await revokeAssetPublicCopies(asset, ctx.deps)
        // Removal failures are already RECORDED for retry; the safety-critical step (invalidation)
        // succeeded, so the item is done. Only an invalidation failure fails it.
        return { ok: true, skipped: !r.invalidated }
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message.slice(0, 200) : 'invalidation failed' }
      }
    },
  }
}

export async function runPublicCopyRevokeChunk(jobId: string, budgetMs = 40_000): Promise<ProcessResult> {
  return runJobChunk<PublicCopyRevokeJob, Ctx, MediaAssetDoc>(jobId, revokeStrategy(), {
    collection: MEDIA_JOBS, pageSize: PAGE_SIZE, budgetMs, leaseMs: LEASE_MS,
  })
}
