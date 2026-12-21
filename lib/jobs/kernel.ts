// Generic Firestore job kernel (ROE-1a).
//
// Domain-neutral job-control primitives, extracted VERBATIM from the certificate
// job system (lib/certificates/firestore.ts) and parameterized ONLY by the target
// collection name. NO strategy, NO worker loop, NO payload knowledge — those stay
// feature-specific. Existing job systems delegate here; behaviour is byte-identical.
//
// A "job" document carries: a status lifecycle, a counts/progress block, a resume
// `cursor`, a lease (`lockedUntil`), an `error` slot, and lifecycle timestamps.
// Feature-specific payload lives on the SAME document alongside these generic
// fields — a feature job type simply `extends Job` (see CertificateJob).

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import type { Job, JobStatus, LeaseReason, ChunkCommit, ChunkResult } from './types'

// Re-export the generic job types so importers can pull types + kernel from one place.
export type { Job, JobStatus, JobCounts, LeaseReason, ChunkCommit, ChunkResult } from './types'

const jobsCol = (collection: string) => adminDb.collection(collection)

/**
 * Creates a job in `pending` state. `seed` carries feature payload fields; `total`
 * seeds the progress denominator. The generic scaffold (status/counts/cursor/
 * timestamps/lease) is written identically for every job type.
 */
export async function createJob<T extends Job = Job>(
  collection: string,
  jobId:      string,
  seed:       Record<string, unknown>,
  total:      number,
): Promise<T> {
  const ref = jobsCol(collection).doc(jobId)
  await ref.set(jobScaffold(jobId, seed, total))
  return (await ref.get()).data() as T
}

/** The generic job document every job type starts from (`pending`, empty progress, no lease). */
function jobScaffold(jobId: string, seed: Record<string, unknown>, total: number): Record<string, unknown> {
  return {
    ...seed,
    jobId,
    status:        'pending',
    counts:        { total, processed: 0, succeeded: 0, failed: 0 },
    cursor:        null,
    error:         null,
    createdAt:     FieldValue.serverTimestamp(),
    startedAt:     null,
    updatedAt:     FieldValue.serverTimestamp(),
    completedAt:   null,
    lockedUntil:   null,
  }
}

/**
 * RD-COMMS-P2-B — the same job document, CREATED inside the caller's transaction (fails if it
 * already exists). For callers that must make a job leasable only after its work items exist and
 * only while a precondition still holds, as one atomic step.
 */
export function txnCreateJob(
  tx: FirebaseFirestore.Transaction, collection: string, jobId: string, seed: Record<string, unknown>, total: number,
): void {
  tx.create(jobsCol(collection).doc(jobId), jobScaffold(jobId, seed, total))
}

export async function getJob<T extends Job = Job>(collection: string, jobId: string): Promise<T | null> {
  const snap = await jobsCol(collection).doc(jobId).get()
  return snap.exists ? (snap.data() as T) : null
}

/**
 * Non-terminal jobs across all organizers/events, for the scheduled driver.
 * `status in [pending, processing]` uses the automatic single-field index — no
 * composite index or orderBy needed.
 */
export async function listActiveJobs<T extends Job = Job>(collection: string, limitN = 25): Promise<T[]> {
  const snap = await jobsCol(collection)
    .where('status', 'in', ['pending', 'processing'])
    .limit(limitN)
    .get()
  return snap.docs.map(d => d.data() as T)
}

/**
 * Attempts to lease a job for processing. Sets it to `processing` with a lease
 * expiry; returns `proceed: false` when the job is finished/cancelled or another
 * worker holds an unexpired lease. Prevents concurrent processors.
 */
export async function leaseJob<T extends Job = Job>(
  collection: string, jobId: string, leaseMs: number,
): Promise<{ proceed: true; job: T; leaseTag: number } | { proceed: false; reason: LeaseReason }>
/**
 * RD-COMMS-P2-B — OPT-IN: with `failedIsTerminal`, a `failed` job is terminal and is never leased
 * again (a re-lease would flip it back to `processing`); it is refused with reason 'failed'.
 * Broadcast jobs set it: a failed broadcast has been settled and must not silently resume. Without
 * the option every other job type keeps its behaviour — and its narrower reason type.
 */
export async function leaseJob<T extends Job = Job>(
  collection: string, jobId: string, leaseMs: number, opts: { failedIsTerminal?: boolean },
): Promise<{ proceed: true; job: T; leaseTag: number } | { proceed: false; reason: LeaseReason | 'failed' }>
export async function leaseJob<T extends Job = Job>(
  collection: string,
  jobId:      string,
  leaseMs:    number,
  opts: { failedIsTerminal?: boolean } = {},
): Promise<{ proceed: true; job: T; leaseTag: number } | { proceed: false; reason: LeaseReason | 'failed' }> {
  const ref = jobsCol(collection).doc(jobId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { proceed: false as const, reason: 'not_found' as const }
    const job = snap.data() as T

    if (job.status === 'completed') return { proceed: false as const, reason: 'completed' as const }
    if (job.status === 'cancelled') return { proceed: false as const, reason: 'cancelled' as const }
    if (opts.failedIsTerminal && job.status === 'failed') return { proceed: false as const, reason: 'failed' as const }

    const now    = Date.now()
    const locked = job.lockedUntil instanceof Timestamp ? job.lockedUntil.toMillis() : 0
    if (job.status === 'processing' && locked > now) {
      return { proceed: false as const, reason: 'busy' as const }
    }

    // The lease tag IS the lockedUntil we set here — commitChunk fences on it so a
    // worker whose lease was later stolen (this value overwritten by a re-lease)
    // cannot commit.
    const leaseTag = now + leaseMs
    tx.update(ref, {
      status:      'processing',
      startedAt:   job.startedAt ?? FieldValue.serverTimestamp(),
      lockedUntil: Timestamp.fromMillis(leaseTag),
      updatedAt:   FieldValue.serverTimestamp(),
    })
    return { proceed: true as const, job: { ...job, status: 'processing' } as T, leaseTag }
  })
}

/**
 * Atomically commits one page of progress: increments counts, advances the
 * cursor, and renews or clears the lease. Counts + cursor move together so an
 * interrupted page is re-processed (idempotently) without double-counting.
 * Respects cancellation requested mid-page. Returns the post-commit status.
 */
export async function commitChunk(collection: string, jobId: string, c: ChunkCommit): Promise<ChunkResult> {
  const ref = jobsCol(collection).doc(jobId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return { status: 'failed' as const, leaseTag: 0, fenced: true }
    const job = snap.data() as Job

    // ── Fencing ──────────────────────────────────────────────────────────────
    // Only the worker holding the CURRENT lease may commit. If lockedUntil no longer
    // matches the tag this worker leased with, a co-driver re-leased after this
    // worker's lease expired (slow page > lease) — reject the commit with NO
    // mutation so counts/cursor/status/onComplete never double-apply. The re-driver
    // continues from the last committed cursor (re-processing the page is safe: the
    // same idempotent-per-item contract that already covers crash recovery).
    const currentTag = job.lockedUntil instanceof Timestamp ? job.lockedUntil.toMillis() : 0

    // NO LEASE, NO COMMIT. `lockedUntil: null` yields currentTag 0, so a worker holding tag 0
    // — one whose lease was released or cleared — would otherwise satisfy `0 === 0` below and
    // commit while owning nothing. The runner never does this today (a released lease always
    // ends its loop), but that is a timing argument, and a timing argument is the wrong thing
    // to rest duplicate paid WhatsApp messages on: an unleased worker committing alongside the
    // successor that legitimately re-leased the job means both drive the same cursor.
    //
    // Rejected here, BEFORE any mutation, and as `fenced` — the caller already treats fenced
    // as "stop, someone else owns this", which is exactly right. No legitimate caller passes
    // 0: leaseJob always returns `now + leaseMs`, and the only commits that produce tag 0 are
    // terminal or hand-off commits, after which the loop has already exited.
    if (c.expectedLeaseTag === 0) {
      return { status: job.status, leaseTag: currentTag, fenced: true }
    }

    if (currentTag !== c.expectedLeaseTag) {
      return { status: job.status, leaseTag: currentTag, fenced: true }
    }

    const cancelled = job.status === 'cancelled'
    const status: JobStatus = cancelled ? 'cancelled' : c.finished ? 'completed' : 'processing'
    const terminal = cancelled || c.finished
    // OPT-IN HAND-OFF. `releaseLease` clears this worker's lease instead of renewing it, so a
    // continuation invoked moments from now can acquire the job immediately rather than waiting
    // out a lease the yielding worker no longer needs. Reached ONLY after the fencing check
    // above, so a stale worker can never clear the live owner's lease; and applied in THIS
    // transaction, so the cursor a successor resumes from is the one committed here.
    //
    // Terminal commits already clear the lease, so the flag is a no-op there. Absent/false is
    // the untouched default every other job type keeps.
    const handOff = !terminal && c.releaseLease === true
    const newTag  = terminal || handOff ? 0 : Date.now() + c.leaseMs

    tx.update(ref, {
      'counts.processed': FieldValue.increment(c.deltaProcessed),
      'counts.succeeded': FieldValue.increment(c.deltaSucceeded),
      'counts.failed':    FieldValue.increment(c.deltaFailed),
      // Written ONLY when a strategy actually reported a skip. Spread-in rather than a
      // plain increment-by-zero so that job types which do not use the third bucket
      // (broadcasts, generation, ZIP, imports, prints) never gain the field at all and
      // their documents stay exactly as they are today.
      ...(c.deltaSkipped ? { 'counts.skipped': FieldValue.increment(c.deltaSkipped) } : {}),
      // Feature counters, only when a strategy reported some (see ChunkCommit.tally).
      ...Object.fromEntries(Object.entries(c.tally ?? {}).filter(([, n]) => n > 0).map(([k, n]) => [`results.${k}`, FieldValue.increment(n)])),
      cursor:      c.cursor,
      error:       c.lastError ?? job.error ?? null,
      status,
      // null — not Timestamp(0) — so a released lease reads as genuinely unheld to the
      // reaper, to listActiveJobs and to anyone inspecting the doc, exactly like a
      // terminal job. leaseTag 0 mirrors it for the fencing token.
      lockedUntil: terminal || handOff ? null : Timestamp.fromMillis(newTag),
      updatedAt:   FieldValue.serverTimestamp(),
      completedAt: c.finished && !cancelled ? FieldValue.serverTimestamp() : (job.completedAt ?? null),
    })
    return { status, leaseTag: newTag, fenced: false }
  })
}

/** Marks a job failed (systemic error — not a per-item failure). */
export async function failJob(collection: string, jobId: string, message: string): Promise<void> {
  await jobsCol(collection).doc(jobId).update({
    status:      'failed',
    error:       message.slice(0, 500),
    lockedUntil: null,
    updatedAt:   FieldValue.serverTimestamp(),
  })
}

/** Requests cancellation. No-op if already completed. Returns the resulting status. */
export async function cancelJob(collection: string, jobId: string): Promise<JobStatus | null> {
  const ref = jobsCol(collection).doc(jobId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return null
    const job = snap.data() as Job
    if (job.status === 'completed' || job.status === 'cancelled') return job.status
    tx.update(ref, {
      status:      'cancelled',
      lockedUntil: null,
      updatedAt:   FieldValue.serverTimestamp(),
    })
    return 'cancelled' as const
  })
}
