// Generic job worker loop (ROE-1b).
//
// The reusable execution flow extracted VERBATIM from the certificate job
// processor (lib/certificates/jobs.ts `processJobChunk`): lease → load context →
// cursor-paged loop (fetch page → process items → commit) → terminal hook. It
// knows NOTHING about certificates, registrations, email, QR, or badges — every
// domain concern is supplied by the injected `JobStrategy`.
//
// One call processes one CHUNK (multiple committed pages, bounded by a wall-clock
// budget) and returns. Safe to call repeatedly — each call resumes from the
// persisted cursor, so an interrupted job continues rather than restarting.

import { leaseJob, commitChunk, failJob, getJob } from './kernel'
import type { Job, JobStatus, LeaseReason } from './types'

/** One page of work items plus the resume cursor for the next page. */
export interface JobPage<Item> {
  items:      Item[]
  nextCursor: string | null
  hasMore:    boolean
}

/**
 * The feature-specific half of a job. The runner supplies leasing, chunking,
 * committing, cancellation, and budgeting; the strategy supplies WHAT to fetch
 * and WHAT to do per item.
 *   Job   — the concrete job document type (extends the generic Job)
 *   Ctx   — per-chunk context produced by loadContext (opaque to the runner)
 *   Item  — a single unit of work
 */
export interface JobStrategy<J extends Job, Ctx, Item> {
  /** Per-chunk setup: resolve everything the page loop needs, or fail systemically. */
  loadContext(job: J): Promise<{ ok: true; ctx: Ctx } | { ok: false; error: string }>
  /**
   * OPT-IN — asked before every further page of a chunk (loadContext covers the first). A reason stops the job there: what
   * is committed stays, the rest is not processed, and the job is marked failed with that reason.
   */
  stopReason?(job: J, ctx: Ctx): Promise<string | null>
  /** Fetch the next page of items after `cursor`. */
  fetchPage(job: J, ctx: Ctx, cursor: string | null, limit: number): Promise<JobPage<Item>>
  /** Process one item. A per-item failure is counted, never fails the whole job. */
  /**
   * One item.
   *
   * `skipped: true` means "there was nothing to do here" — not done, not broken. It is
   * OPT-IN: a strategy that never sets it behaves exactly as before, and the field cannot be
   * reached accidentally because `ok` alone still selects succeeded/failed. Use it when
   * counting the item as a success would misreport work that never happened.
   *
   * `tally` — OPT-IN feature counters, summed per page and committed with the cursor (ChunkCommit.tally).
   */
  processItem(item: Item, job: J, ctx: Ctx): Promise<{ ok: boolean; error?: string; skipped?: boolean; tally?: Record<string, number> }>
  /** Terminal hook, invoked once when the job reaches `completed`. Best-effort. */
  onComplete?(job: J, ctx: Ctx): Promise<void> | void
}

export interface RunnerConfig {
  collection:   string
  pageSize:     number
  budgetMs:     number
  leaseMs:      number
  /** GA-7C S2: max items processed concurrently WITHIN a page (bounded worker pool).
   *  Default 1 = the original strictly-sequential behavior. Safe to raise only when
   *  processItem is independent + idempotent per item (e.g. certificate generation:
   *  distinct registrations → distinct deterministic claims/ledgers → no duplicates).
   *  The commit is still per-page (order-independent deltas), the cursor still advances
   *  per-page, and per-item failures are still counted — so ordering, idempotency, and
   *  retry semantics are unchanged; only in-flight item count (and thus memory) rises. */
  concurrency?: number
  /**
   * OPT-IN CONTINUATION HAND-OFF. When true, the commit that ENDS this invocation because
   * the budget ran out (job not finished, not cancelled) clears the lease instead of
   * renewing it — so the continuation this caller is about to dispatch can acquire the job
   * at once rather than waiting out a lease the yielding worker no longer needs.
   *
   * Only the broadcast runners set it. Everything else keeps the renew-on-commit behaviour
   * unchanged, because their work is driven by the scheduled tick, not by a chained call.
   */
  releaseLeaseOnHandoff?: boolean
  /** RD-COMMS-P2-B — a `failed` job is terminal: never leased again (see leaseJob). Broadcasts and certificate generation. */
  failedIsTerminal?: boolean
}

export interface ProcessResult {
  done:      boolean                 // job reached a terminal state
  status:    JobStatus
  processed: number                  // items handled THIS call
  reason?:   LeaseReason
}

export async function runJobChunk<J extends Job, Ctx, Item>(
  jobId:    string,
  strategy: JobStrategy<J, Ctx, Item>,
  config:   RunnerConfig,
): Promise<ProcessResult> {
  const lease = await leaseJob<J>(config.collection, jobId, config.leaseMs, { failedIsTerminal: config.failedIsTerminal === true })
  if (!lease.proceed) {
    // RD-COMMS-P2-B — a terminal FAILED job (opt-in): done, never resumed. Reported as status
    // 'failed' with no lease reason, so ProcessResult keeps its existing shape for every caller.
    if (lease.reason === 'failed') return { done: true, status: 'failed', processed: 0 }
    return {
      done:   lease.reason === 'completed' || lease.reason === 'cancelled' || lease.reason === 'not_found',
      status: lease.reason === 'busy' ? 'processing' : (lease.reason === 'not_found' ? 'failed' : lease.reason),
      processed: 0,
      reason: lease.reason,
    }
  }

  const job = lease.job

  // Per-chunk setup (strategy). A systemic failure fails the whole job.
  const loaded = await strategy.loadContext(job)
  if (!loaded.ok) {
    await failJob(config.collection, jobId, loaded.error)
    return { done: true, status: 'failed', processed: 0 }
  }
  const ctx = loaded.ctx

  const startedAt   = Date.now()
  const concurrency = Math.max(1, config.concurrency ?? 1)
  let cursor    = job.cursor
  let processed = 0
  let status: JobStatus = 'processing'
  let leaseTag  = lease.leaseTag   // fencing token; renewed by each commitChunk

  // Process page-by-page, committing after each page, until the time budget is
  // spent, the job is exhausted, or cancellation is observed at commit.
  for (;;) {
    const { items, nextCursor, hasMore } = await strategy.fetchPage(job, ctx, cursor, config.pageSize)

    let succeeded = 0
    let failed    = 0
    let skipped   = 0
    let lastError: string | null = null
    const tally: Record<string, number> = {}
    // Bounded worker pool over the page's items. concurrency=1 → identical to the
    // original sequential loop. JS is single-threaded, so the shared counters are
    // race-free across the interleaved workers.
    let next = 0
    const worker = async () => {
      while (next < items.length) {
        const r = await strategy.processItem(items[next++], job, ctx)
        for (const [k, n] of Object.entries(r.tally ?? {})) tally[k] = (tally[k] ?? 0) + n
        // Skip is checked FIRST and is independent of `ok`: an item can be legitimately
        // skipped (nothing to do) or withheld (needs a human), and neither is work done.
        // Only a strategy that opts in can reach this branch.
        if (r.skipped) skipped++
        else if (r.ok) succeeded++
        else { failed++; lastError = r.error ?? lastError }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))

    const finished = !hasMore

    // Whether THIS commit ends the invocation. It MUST be decided once, here, because the
    // same value both (a) tells the kernel whether to release the lease and (b) decides
    // whether the loop below exits. The loop must not re-read the clock.
    //
    // WHY RE-READING WOULD BE WRONG, IN BOTH DIRECTIONS.
    //   · Re-reading AFTER the commit can observe the budget crossing DURING commitChunk
    //     (a Firestore transaction, 150-500ms). That renews a full lease and then breaks —
    //     the yielding worker holds the job for another leaseMs, the continuation gets
    //     `busy`, and the chain dies. That is precisely the deadlock this option exists to
    //     remove, so a late re-read silently reintroduces it for any page whose budget
    //     boundary lands inside the commit.
    //   · Releasing EARLY (a safety margin) is worse: the lease would be cleared while this
    //     loop keeps going, and because a released lease writes `lockedUntil: null` whose
    //     fencing tag is 0, an unleased worker's next commit would still pass fencing. Two
    //     workers would then drive the same job and send the same messages twice.
    //
    // One variable, used for both, makes `releaseLease === true ⇒ the loop exits` true by
    // construction rather than by a timing argument. The cost is bounded and acceptable: if
    // the budget is crossed during the commit, exactly one more page runs, under a lease
    // this worker legitimately renewed.
    const yieldingNow = !finished && Date.now() - startedAt >= config.budgetMs
    // Released ONLY when this caller opted in AND the invocation is genuinely handing off.
    // A terminal commit already clears the lease; a mid-budget commit still renews it.
    const releaseLease = config.releaseLeaseOnHandoff === true && yieldingNow
    const commit = await commitChunk(config.collection, jobId, {
      deltaProcessed: items.length,
      deltaSucceeded: succeeded,
      deltaFailed:    failed,
      deltaSkipped:   skipped,
      ...(Object.keys(tally).length ? { tally } : {}),
      cursor:         nextCursor,
      lastError,
      finished,
      leaseMs:        config.leaseMs,
      expectedLeaseTag: leaseTag,
      releaseLease,
    })

    // Lost the lease (a co-driver re-leased after ours expired): the commit was
    // rejected with no mutation. Stop and let the current owner continue from the
    // last committed cursor — never commit stale progress on top of it.
    if (commit.fenced) { status = commit.status; break }

    status    = commit.status
    leaseTag  = commit.leaseTag
    cursor    = nextCursor
    processed += items.length

    if (finished || status === 'cancelled') break
    // The SAME decision that drove `releaseLease` above — deliberately not a second clock
    // read. See the comment there: re-reading here is what allowed renew-then-break.
    if (yieldingNow) break                                 // yield; caller resumes

    const stop = await strategy.stopReason?.(job, ctx)
    if (stop) {
      await failJob(config.collection, jobId, stop)
      return { done: true, status: 'failed', processed }
    }
  }

  // Terminal hook — read the just-committed job so the strategy sees final counts.
  if (status === 'completed' && strategy.onComplete) {
    const finalJob = await getJob<J>(config.collection, jobId)
    await strategy.onComplete(finalJob ?? job, ctx)
  }

  return { done: status === 'completed' || status === 'cancelled', status, processed }
}
