// RD-FEATURE-REQ-01 — organizer Feature Requests.
//   GET  → this workspace's requests (newest first, bounded)
//   POST → submit a request
//
// Workspace-scoped through authorizeWorkspace ('events' — owner, admin, manager), so a team member
// sees and submits for the workspace they work in; nobody ever sees another workspace's requests.
// The body is validated by the SAME pure validator the form uses, and only its whitelisted fields
// are stored — status, priority, responses and rollout are Super Admin fields and are ignored here.
// RD-NOTIFY-ADMIN-01 — optional Idempotency-Key on POST: a repeated submission (double click, network retry) answers
// 200 + replayed with the request the first one created — no second request, quota use or Super Admin email.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace } from '@/lib/team/workspace'
import { checkRateLimit } from '@/lib/rateLimit'
import { validateSubmission } from '@/lib/featureRequests/types'
import { createFeatureRequest, listWorkspaceRequests, FeatureRequestError } from '@/lib/featureRequests/service'

const NO_STORE = { 'Cache-Control': 'no-store' }
/** The Idempotency-Key the client sends (a UUID); the same rule as the support routes (lib/support/http). */
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,80}$/

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const requests = await listWorkspaceRequests(authz.workspaceUid)
  return NextResponse.json({ requests }, { headers: NO_STORE })
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'events')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const key = req.headers.get('idempotency-key')
  if (key !== null && !IDEMPOTENCY_KEY_RE.test(key)) return NextResponse.json({ error: 'Invalid Idempotency-Key.', code: 'INVALID' }, { status: 400 })

  // Burst control per person (in-process); the durable daily cap is enforced in the transaction.
  const rl = checkRateLimit(authz.callerUid, 'feature-request-submit', 5, 10 * 60 * 1000)
  if (rl.limited) {
    return NextResponse.json({ error: 'Too many requests in a short time. Please wait a few minutes.', code: 'RATE_LIMITED' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil((rl.resetAt - Date.now()) / 1000)) } })
  }

  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 }) }
  const v = validateSubmission(body)
  if (!v.ok) return NextResponse.json({ error: 'Please fix the highlighted fields.', fields: v.errors, code: 'INVALID' }, { status: 400 })

  try {
    const { id, replayed } = await createFeatureRequest({ workspaceUid: authz.workspaceUid, callerUid: authz.callerUid, input: v.value, idempotencyKey: key })
    return NextResponse.json({ success: true, id, replayed }, { status: replayed ? 200 : 201, headers: NO_STORE })
  } catch (err) {
    if (err instanceof FeatureRequestError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    console.error('[feature-requests] create failed', err)
    return NextResponse.json({ error: 'Could not submit the request. Please try again.' }, { status: 500 })
  }
}
