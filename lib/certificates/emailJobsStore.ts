// RD-CERT-EMAIL-BULK · persistence for asynchronous certificate EMAIL DELIVERY jobs.
// Server-only.
//
// Deliberately SEPARATE from emailJobs.ts, which owns the processing strategy and therefore
// transitively imports the email engine and the storage client. The create/poll routes need
// only to write and read a job document and should not drag those into their module graph —
// the same split zipJobsStore.ts makes for the ZIP jobs.
//
// Storage is the SHARED job kernel: same leasing, fencing, cursor and counts as bulk
// generation and bulk ZIP. No second job system is introduced.

import * as jobKernel from '@/lib/jobs/kernel'
import { adminDb } from '@/lib/firebase/admin'
import { generateJobId } from './id'
import { COLLECTIONS } from './constants'
import { CERTIFICATE_SCHEMA_VERSION } from './types'
import type { CertificateEmailJob, CertificateEmailJobInput } from './types'

export async function createEmailJob(
  input: CertificateEmailJobInput,
  total: number,
): Promise<CertificateEmailJob> {
  return jobKernel.createJob<CertificateEmailJob>(
    COLLECTIONS.EMAIL_JOBS,
    generateJobId(),
    {
      ...input,
      needsReview:   0,
      schemaVersion: CERTIFICATE_SCHEMA_VERSION,
    },
    total,
  )
}

export async function getEmailJob(jobId: string): Promise<CertificateEmailJob | null> {
  return jobKernel.getJob<CertificateEmailJob>(COLLECTIONS.EMAIL_JOBS, jobId)
}

export async function listActiveEmailJobs(limitN = 25): Promise<CertificateEmailJob[]> {
  return jobKernel.listActiveJobs<CertificateEmailJob>(COLLECTIONS.EMAIL_JOBS, limitN)
}

/**
 * Delivery history for one event, newest first.
 *
 * Equality only, ordered here: this collection never had the (organizerUid, eventId, createdAt) index that ordering in
 * the query needs, so in Production that query failed and the panel showed no history. An event has a handful of these.
 */
export async function listEmailJobs(
  eventId: string,
  organizerUid: string,
  limitN = 20,
): Promise<CertificateEmailJob[]> {
  const snap = await adminDb.collection(COLLECTIONS.EMAIL_JOBS)
    .where('organizerUid', '==', organizerUid)
    .where('eventId',      '==', eventId)
    .limit(500)
    .get()
  const at = (j: CertificateEmailJob) => (j.createdAt as { toMillis?: () => number } | null)?.toMillis?.() ?? 0
  return snap.docs.map(d => d.data() as CertificateEmailJob).sort((a, b) => at(b) - at(a)).slice(0, limitN)
}
