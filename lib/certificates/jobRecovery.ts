// Recovery of a certificate generation run whose worker stopped (crash, timeout). Server only. See generationLock.ts for
// why this is safe: the job kernel's LEASE decides who processes, fencing stops a displaced worker from committing, and
// per-certificate claims stop two workers from making the same certificate. Kept apart from generationLock so the job
// processor (jobs.ts) depends on nothing but the job document.

import { FieldValue, Timestamp } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { COLLECTIONS } from './constants'
import { GENERATION_STALLED_MESSAGE } from './generationConfirm'
import type { CertificateJob, CertificateJobRecovery } from './types'

/** Takeovers at the same point (no certificate processed in between) before a run is held instead of resumed. */
export const MAX_TAKEOVERS_WITHOUT_PROGRESS = 3

export const leaseOf = (v: unknown): number =>
  v instanceof Timestamp ? v.toMillis()
    : v && typeof (v as { toMillis?: () => number }).toMillis === 'function' ? (v as { toMillis: () => number }).toMillis() : 0

/**
 * Called by processJobChunk before it leases a job (every driver goes through it). A running job whose worker's lease ran
 * out without a commit is being TAKEN OVER: the takeover is recorded on the job, keyed by the lapsed lease so concurrent
 * recoverers write one entry — the kernel lease then lets only one of them process. After MAX_TAKEOVERS_WITHOUT_PROGRESS
 * takeovers at the same point the job is held instead ('stalled') and stays held. Anything else proceeds unchanged:
 * a queued job (no worker ever had it), a handed-over lease (null: the worker let go on purpose), a live lease (the
 * kernel answers "busy"), or a finished job.
 */
export async function claimTakeover(jobId: string, now = Date.now()): Promise<'proceed' | 'stalled'> {
  const ref = adminDb.collection(COLLECTIONS.JOBS).doc(jobId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return 'proceed' as const
    const j = snap.data() as CertificateJob
    if (j.status !== 'processing') return 'proceed' as const
    if (j.stalled) return 'stalled' as const
    const lease = leaseOf(j.lockedUntil)
    if (!lease || lease > now) return 'proceed' as const
    const key = String(lease)
    const seen = j.recoveries ?? {}
    if (seen[key]) return 'proceed' as const
    const processed = j.counts?.processed ?? 0
    const held = Object.values(seen).filter(r => r.processed === processed).length >= MAX_TAKEOVERS_WITHOUT_PROGRESS
    const entry: CertificateJobRecovery = { at: now, leaseExpiredAt: lease, processed, cursor: j.cursor ?? null, action: held ? 'held' : 'resumed' }
    tx.update(ref, {
      [`recoveries.${key}`]: entry,
      ...(held ? { stalled: true, error: GENERATION_STALLED_MESSAGE } : {}),
      updatedAt: FieldValue.serverTimestamp(),
    })
    return held ? 'stalled' as const : 'proceed' as const
  })
}

