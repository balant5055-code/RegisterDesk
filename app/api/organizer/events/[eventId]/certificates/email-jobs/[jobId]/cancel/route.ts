// POST /api/organizer/events/[eventId]/certificates/email-jobs/[jobId]/cancel
//
// Stops a running delivery. What was sent stays sent; what was not stays "Not sent" and can be delivered later.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { COLLECTIONS } from '@/lib/certificates/constants'
import { getEmailJob } from '@/lib/certificates/emailJobsStore'
import { cancelJob } from '@/lib/jobs/kernel'

type Params = { params: Promise<{ eventId: string; jobId: string }> }

export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'certificates')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const { eventId, jobId } = await params
  const job = await getEmailJob(jobId)
  if (!job || job.organizerUid !== authz.workspaceUid || job.eventId !== eventId) return NextResponse.json({ error: 'Job not found' }, { status: 404 })
  return NextResponse.json({ status: await cancelJob(COLLECTIONS.EMAIL_JOBS, jobId) }, { headers: { 'Cache-Control': 'no-store' } })
}
