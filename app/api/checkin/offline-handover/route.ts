// RD-CHECKIN-AUDIT Gap B — handover of a REMOVED operator's queued offline scans (lib/checkin/handover.ts).
//
//   GET  /api/checkin/offline-handover?slug=<eventSlug>&operatorUid=<uid>
//        → where that operator stands in this workspace, and whether the CALLER may approve a handover.
//          Used by the gate to show either the approval form or the "recovery required" state.
//   GET  /api/checkin/offline-handover?slug=<eventSlug>&legacy=1
//        → RD-CHECKIN-RELEASE A: for scans an older build queued WITHOUT an operator — only whether the caller
//          may approve their (unattributed) handover. There is no operator to look up.
//   POST /api/checkin/offline-handover  { eventSlug, originalOperatorUid, reason, ticketCodes[] }
//        { eventSlug, legacy: true, originalOperatorUid: null, reason, ticketCodes[] }   (legacy, unattributed)
//        → records the approval; the gate then replays exactly those tickets with the returned handoverId.
//
// Both require `checkin` on the workspace and the event in the caller's scope (the same gate every check-in
// route applies); approving additionally requires `registrations` (owner / admin / manager), re-checked on
// every replay by the scan route. The event must belong to the caller's workspace — another workspace's
// event answers exactly like a missing one.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }  from '@/lib/team/workspace'
import { isEventSlugInScope }  from '@/lib/team/eventScope'
import { getEventBySlug }      from '@/lib/firebase/firestore/events'
import { checkRateLimit }      from '@/lib/rateLimit'
import {
  canApproveHandover, createHandover, resolveOperatorStanding,
} from '@/lib/checkin/handover'

const UID_RE = /^[A-Za-z0-9_-]{1,128}$/

async function eventInWorkspace(slug: string, workspaceUid: string): Promise<boolean> {
  const event = await getEventBySlug(slug)
  return !!event && (event as { uid?: string }).uid === workspaceUid
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'checkin')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })

  const slug        = req.nextUrl.searchParams.get('slug')?.trim() ?? ''
  const operatorUid = req.nextUrl.searchParams.get('operatorUid')?.trim() ?? ''
  const legacy      = req.nextUrl.searchParams.get('legacy') === '1'
  if (!slug || (!legacy && !UID_RE.test(operatorUid))) return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 })

  if (!await isEventSlugInScope(authz, slug)) return NextResponse.json({ error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  if (!await eventInWorkspace(slug, authz.workspaceUid)) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  if (legacy) {
    return NextResponse.json({ standing: 'legacy', name: null, canApprove: canApproveHandover(authz) },
      { headers: { 'Cache-Control': 'no-store' } })
  }

  const s = await resolveOperatorStanding(authz.workspaceUid, operatorUid)
  return NextResponse.json({
    standing:   s.standing,
    // A name only for an operator of THIS workspace.
    name:       s.standing === 'not_in_workspace' ? null : s.name,
    canApprove: canApproveHandover(authz),
  }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'checkin')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  // Refused before any read: a gate role can never approve, whatever it sends.
  if (!canApproveHandover(authz)) return NextResponse.json({ error: 'HANDOVER_NOT_PERMITTED' }, { status: 403 })

  const rl = checkRateLimit(`${authz.workspaceUid}:${authz.callerUid}`, 'checkin-handover', 30, 60 * 60_000)
  if (rl.limited) return NextResponse.json({ error: 'Too many handover requests.' }, { status: 429 })

  let body: { eventSlug?: unknown; originalOperatorUid?: unknown; reason?: unknown; ticketCodes?: unknown; legacy?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'INVALID_BODY' }, { status: 400 }) }

  const slug = typeof body.eventSlug === 'string' ? body.eventSlug.trim() : ''
  const legacy = body.legacy === true
  const op   = typeof body.originalOperatorUid === 'string' ? body.originalOperatorUid.trim() : ''
  // A legacy approval names no operator; any other names exactly one. Never both, never neither.
  if (!slug || (legacy ? body.originalOperatorUid != null : !UID_RE.test(op))) {
    return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 })
  }

  if (!await isEventSlugInScope(authz, slug)) return NextResponse.json({ error: 'EVENT_NOT_ASSIGNED' }, { status: 403 })
  if (!await eventInWorkspace(slug, authz.workspaceUid)) return NextResponse.json({ error: 'Event not found' }, { status: 404 })

  const result = await createHandover({
    ctx: authz, eventSlug: slug, originalOperatorUid: legacy ? null : op, legacy,
    reason: body.reason, ticketCodes: body.ticketCodes, nowMs: Date.now(),
  })
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status })
  return NextResponse.json(result, { status: 201 })
}
