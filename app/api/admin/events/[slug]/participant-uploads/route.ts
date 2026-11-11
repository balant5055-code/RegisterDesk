// /api/admin/events/[slug]/participant-uploads — SUPER ADMIN ONLY. RD-REG-DOCS-01 · control 2 of 3:
// may participants of THIS event upload documents at all?
//
//   GET  → { slug, enabled, updatedBy, updatedAt, reason, platformEnabled, platformStatus, organizerAllows }
//   POST → { enabled: boolean, reason }   (reason 5–500 characters)
//
// Stored on `eventAdminControls/{slug}` (server-only, separate from events/{slug} so a publish /
// republish can never drop it), next to the event's coupon switch. A missing value means NOT
// enabled: no existing event gains the capability by default. Changing it never touches the
// organizer's own Allow File Uploads preference or any other event. Audited in the same transaction.

import { NextRequest, NextResponse } from 'next/server'
import { adminDb } from '@/lib/firebase/admin'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import {
  readEventParticipantUploads, readGlobalParticipantUploads, setEventParticipantUploads,
} from '@/lib/registrations/participantUploadsServer'
import { organizerAllowsUploads } from '@/lib/registrations/participantUploads'

export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ slug: string }> }
const NO_STORE = { 'Cache-Control': 'no-store' }
// Event slugs keep the draft id's case (e.g. `kochi-marathon-YYw3OU`).
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

export interface AdminEventParticipantUploadsResponse {
  slug:            string
  enabled:         boolean
  updatedBy:       string | null
  updatedAt:       string | null
  reason:          string | null
  platformEnabled: boolean
  platformStatus:  'enabled' | 'disabled' | 'unreadable'
  organizerAllows: boolean
}

async function view(slug: string, eventData: unknown): Promise<AdminEventParticipantUploadsResponse> {
  const [sw, platform] = await Promise.all([readEventParticipantUploads(slug), readGlobalParticipantUploads()])
  return {
    slug, enabled: sw.enabled, updatedBy: sw.updatedBy, updatedAt: sw.updatedAt, reason: sw.reason,
    platformEnabled: platform.enabled, platformStatus: platform.status, organizerAllows: organizerAllowsUploads(eventData),
  }
}

export async function GET(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })
  const ev = await adminDb.collection('events').doc(slug).get()
  if (!ev.exists) return NextResponse.json({ error: 'Event not found' }, { status: 404, headers: NO_STORE })
  return NextResponse.json(await view(slug, ev.data()), { headers: NO_STORE })
}

export async function POST(req: NextRequest, ctx: Ctx): Promise<NextResponse> {
  const guard = await requireSuperAdmin(req)
  if (guard.response) return guard.response
  const { slug } = await ctx.params
  if (!SLUG_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })

  let body: { enabled?: unknown; reason?: unknown }
  try { body = await req.json() as typeof body } catch { body = {} }
  if (typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled must be true or false.', code: 'INVALID_ENABLED' }, { status: 400, headers: NO_STORE })
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (reason.length < 5 || reason.length > 500) {
    return NextResponse.json({ error: 'Give a reason for the change (5–500 characters).', code: 'REASON_REQUIRED' }, { status: 400, headers: NO_STORE })
  }
  try {
    const outcome = await setEventParticipantUploads(slug, body.enabled, guard.uid, reason)
    if (outcome === 'not_found') return NextResponse.json({ error: 'Event not found' }, { status: 404, headers: NO_STORE })
    const ev = await adminDb.collection('events').doc(slug).get()
    return NextResponse.json({ ...(await view(slug, ev.data())), changed: outcome === 'changed' }, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/events/participant-uploads] update failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'Could not save the change. Nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
