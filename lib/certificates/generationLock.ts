// One certificate generation at a time per event, and safe recovery of a run whose worker stopped. Server only.
//
// certificateGenerationLocks/{eventId} names the event's latest generation job. A new job is created IN THE SAME
// TRANSACTION that checks the lock: if the job it names still holds the event, nothing is created and that job is
// returned instead, so two tabs, two devices or two clicks can never start two runs. The lock is never released by hand:
// once its job is completed or failed (or cancelled, and its worker has let go) it simply stops counting.
//
// Duplicate CERTIFICATES and double charging were already impossible (per-certificate claims and the transactional
// credit reservation in generate.ts); this stops duplicate JOBS. Not a client path: Firestore rules deny it by default.
//
// RECOVERY — who is processing a job is decided by the job kernel's LEASE (lib/jobs/kernel leaseJob): a worker processes
// only while `lockedUntil` is in the future, renews it with every committed page, and a worker whose lease was taken over
// can never commit again (fencing). So a run is never "unlocked" to be recovered: when its worker stopped without
// committing (crash, timeout), the next driver — the cron, the open Certificate Centre, the Process button — takes the
// lease and continues from the last committed page, and claimTakeover records that takeover on the job first. Proof that
// a run CANNOT be recovered is progress, not time: after MAX_TAKEOVERS_WITHOUT_PROGRESS takeovers at the same point it is
// put on hold — never processed again, the event kept locked — and the organizer is told to cancel it or contact support.

import { FieldValue } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import * as jobKernel from '@/lib/jobs/kernel'
import { COLLECTIONS } from './constants'
import { getJob, listJobs } from './firestore'
import { generateJobId } from './id'
import { GENERATION_IN_PROGRESS_CODE, generationBusyMessage } from './generationConfirm'
import { leaseOf } from './jobRecovery'
export { claimTakeover, MAX_TAKEOVERS_WITHOUT_PROGRESS } from './jobRecovery'
import {
  serializeCertificateJob, CERTIFICATE_SCHEMA_VERSION,
  type CertificateJob, type CertificateJobInput, type SerializedCertificateJob,
} from './types'

/**
 * Whether a job keeps the event's generation locked: it is queued or running — or it was cancelled while a worker
 * still held its lease, and that worker is finishing the page it was on.
 */
export function holdsEvent(j: Pick<CertificateJob, 'status' | 'lockedUntil'> | null | undefined, now = Date.now()): boolean {
  if (!j) return false
  return j.status === 'pending' || j.status === 'processing' || (j.status === 'cancelled' && leaseOf(j.lockedUntil) > now)
}

const lockRef = (eventId: string) => adminDb.collection(COLLECTIONS.GENERATION_LOCKS).doc(eventId)
const jobRef = (jobId: string) => adminDb.collection(COLLECTIONS.JOBS).doc(jobId)

/** The job holding the event's generation, or null. Also finds a job started before the lock existed. */
export async function activeGenerationJob(eventId: string, organizerUid: string): Promise<CertificateJob | null> {
  const lock = await lockRef(eventId).get()
  const lockedId = lock.get('jobId') as string | undefined
  if (lockedId) {
    const j = await getJob(lockedId)
    if (j && holdsEvent(j) && j.organizerUid === organizerUid && j.eventId === eventId) return j
  }
  return (await listJobs(eventId, organizerUid)).find(j => holdsEvent(j)) ?? null
}

/** Creates the job unless one already holds the event — atomically. */
export async function createGenerationJob(
  input: CertificateJobInput, total: number,
): Promise<{ created: true; job: CertificateJob } | { created: false; job: CertificateJob }> {
  const ref = lockRef(input.eventId)
  const jobId = generateJobId()
  const running = await adminDb.runTransaction(async tx => {
    const lockedId = (await tx.get(ref)).get('jobId') as string | undefined
    if (lockedId) {
      const j = (await tx.get(jobRef(lockedId))).data() as CertificateJob | undefined
      if (j && holdsEvent(j) && j.organizerUid === input.organizerUid) return j
    }
    jobKernel.txnCreateJob(tx, COLLECTIONS.JOBS, jobId, { ...input, schemaVersion: CERTIFICATE_SCHEMA_VERSION }, total)
    tx.set(ref, { eventId: input.eventId, organizerUid: input.organizerUid, jobId, updatedAt: FieldValue.serverTimestamp() })
    return null
  })
  if (running) return { created: false, job: running }
  return { created: true, job: (await getJob(jobId))! }
}

/**
 * Cancels a generation job. Already generated certificates are kept. A worker that holds the lease right now KEEPS it:
 * it commits the page it is on and stops there (the kernel ends a cancelled job at that commit), and until then the event
 * stays locked (holdsEvent). Without a live worker the lease is cleared at once.
 */
export async function cancelGenerationJob(jobId: string, now = Date.now()): Promise<CertificateJob['status'] | null> {
  const ref = jobRef(jobId)
  return adminDb.runTransaction(async tx => {
    const snap = await tx.get(ref)
    if (!snap.exists) return null
    const j = snap.data() as CertificateJob
    if (j.status === 'completed' || j.status === 'cancelled') return j.status
    const working = j.status === 'processing' && leaseOf(j.lockedUntil) > now
    tx.update(ref, { status: 'cancelled', ...(working ? {} : { lockedUntil: null }), updatedAt: FieldValue.serverTimestamp() })
    return 'cancelled' as const
  })
}

export interface GenerationInProgressBody { error: string; code: typeof GENERATION_IN_PROGRESS_CODE; job: SerializedCertificateJob }

export const generationInProgressBody = (job: CertificateJob): GenerationInProgressBody =>
  ({ error: generationBusyMessage(job), code: GENERATION_IN_PROGRESS_CODE, job: serializeCertificateJob(job) })
