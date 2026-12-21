// GET  /api/organizer/events/[eventId]/certificates/email-jobs   — delivery history, newest first
//
// CERT-P4 — a delivery is created only by confirming its review: POST …/certificates/delivery. The unconfirmed POST that
// used to be here is gone.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { listEmailJobs }             from '@/lib/certificates/emailJobsStore'
import { resolveOperatorNames }      from '@/lib/checkin/operators'
import { serializeCertificateEmailJob } from '@/lib/certificates/types'
import type { SerializedCertificateEmailJob } from '@/lib/certificates/types'

type Params = { params: Promise<{ eventId: string }> }

/** `startedBy` — null when the name is not on record. */
export interface EmailJobsListResponse { jobs: (SerializedCertificateEmailJob & { startedBy?: string | null })[] }

type Authorized = { error: NextResponse } | { error?: undefined; uid: string }

async function authorize(req: NextRequest, eventId: string): Promise<Authorized> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return { error: NextResponse.json({ error: authz.error }, { status: authz.status }) }
  const uid = authz.workspaceUid
  const draftSnap = await adminDb.doc(`users/${uid}/eventDrafts/${eventId}`).get()
  if (!draftSnap.exists) {
    return { error: NextResponse.json({ error: 'Event not found' }, { status: 404 }) }
  }
  return { uid }
}

export async function GET(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { eventId } = await params
  const auth = await authorize(req, eventId)
  if (auth.error) return auth.error

  const jobs = await listEmailJobs(eventId, auth.uid)
  const names = await resolveOperatorNames(jobs.map(j => j.createdBy ?? '')).catch(() => ({} as Record<string, string | null>))
  return NextResponse.json({
    jobs: jobs.map(j => ({ ...serializeCertificateEmailJob(j), startedBy: names[j.createdBy] ?? null })),
  } satisfies EmailJobsListResponse, { headers: { 'Cache-Control': 'no-store' } })
}
