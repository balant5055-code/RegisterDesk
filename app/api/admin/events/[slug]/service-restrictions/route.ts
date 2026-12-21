// /api/admin/events/[slug]/service-restrictions — SUPER ADMIN ONLY. RD-E360-P5.
//
//   GET  → { slug, restrictions: ServiceRestriction[] }   (all five services)
//   POST → { service, restricted: boolean, reason }       (reason 3–500 characters)
//
// Restricts ONE service of ONE event, or allows it again. Stored on `eventAdminControls/{slug}` next to the event's
// coupon and document-upload switches; the change and its audit record commit together or not at all. Enforced by the
// service paths themselves (lib/events/serviceRestrictionGate) — this route only changes the switch. It never touches the
// organizer's own settings, purchased allowances or any platform-wide switch.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { parseFinancialReason, reasonErrorResponse, requireSuperAdmin } from '@/lib/admin/financialGuard'
import { eventControlsRef } from '@/lib/events/serviceRestrictionGate'
import { setServiceRestriction } from '@/lib/events/serviceRestrictionsServer'
import { isRestrictableService, serviceRestrictionsFrom, type ServiceRestriction } from '@/lib/events/serviceRestrictions'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }
const NO_STORE = { 'Cache-Control': 'no-store' }
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

export interface AdminEventServiceRestrictionsResponse {
  slug:         string
  restrictions: ServiceRestriction[]
  /** POST only: false when the service was already in that state (nothing written). */
  changed?:     boolean
}

const fail = (error: string, status: number, code?: string) =>
  NextResponse.json({ error, ...(code ? { code } : {}) }, { status, headers: NO_STORE })

const read = async (slug: string) => {
  const snap = await eventControlsRef(slug).get()
  return serviceRestrictionsFrom(snap.exists ? snap.data() : undefined)
}

export async function GET(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return fail('Invalid event.', 400)
  const ev = await adminDb.collection('events').doc(slug).get()
  if (!ev.exists) return fail('Event not found', 404)
  return NextResponse.json({ slug, restrictions: await read(slug) } satisfies AdminEventServiceRestrictionsResponse, { headers: NO_STORE })
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return fail('Invalid event.', 400)

  let body: { service?: unknown; restricted?: unknown; reason?: unknown }
  try { body = (await req.json() ?? {}) as typeof body } catch { body = {} }
  if (!isRestrictableService(body.service)) return fail('Unknown service.', 400, 'INVALID_SERVICE')
  if (typeof body.restricted !== 'boolean') return fail('restricted must be true or false.', 400, 'INVALID_RESTRICTED')
  const reason = parseFinancialReason(body.reason)
  if (!reason.ok) return reasonErrorResponse(reason)

  let outcome: Awaited<ReturnType<typeof setServiceRestriction>>
  try {
    outcome = await setServiceRestriction({ slug, service: body.service, restricted: body.restricted, adminUid: guard.uid, reason: reason.reason })
  } catch (err) {
    console.error('[admin/events/service-restrictions] update failed', err instanceof Error ? err.name : typeof err)
    return fail('Could not save the change. Nothing was changed.', 500)
  }
  if (outcome === 'not_found') return fail('Event not found', 404)
  if (outcome === 'no_owner') return fail('This event has no recorded owner, so its services cannot be restricted.', 409, 'NO_OWNER')
  return NextResponse.json({ slug, restrictions: await read(slug), changed: outcome === 'changed' } satisfies AdminEventServiceRestrictionsResponse, { headers: NO_STORE })
}
