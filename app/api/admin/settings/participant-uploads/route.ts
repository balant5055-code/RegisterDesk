// GET/PUT /api/admin/settings/participant-uploads — RD-REG-DOCS-01 · the platform-wide
// Participant Registration File Uploads switch (control 1 of 3, see lib/registrations/participantUploads).
//
//   GET → { enabled, status }                        status: 'enabled' | 'disabled' | 'unreadable'
//   PUT { enabled: boolean, reason } → on / off for every event, effective at once.
//
// Super Admin only (ADMIN_UIDS). A reason (5–500 characters) is required and the admin audit row
// (who, previous value, new value, reason, when) is staged in the same transaction. Independent of
// the general File Uploads switch (/api/admin/settings/uploads). Turning it off deletes nothing.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { readGlobalParticipantUploads, setGlobalParticipantUploads } from '@/lib/registrations/participantUploadsServer'

const NO_STORE = { 'Cache-Control': 'no-store' } as const

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  return NextResponse.json(await readGlobalParticipantUploads(), { headers: NO_STORE })
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  let body: { enabled?: unknown; reason?: unknown }
  try { body = await req.json() } catch { return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400, headers: NO_STORE }) }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
  if (reason.length < 5 || reason.length > 500) {
    return NextResponse.json({ error: 'Give a reason for the change (5–500 characters).', code: 'REASON_REQUIRED' }, { status: 400, headers: NO_STORE })
  }
  if (typeof body.enabled !== 'boolean') {
    return NextResponse.json({ error: 'enabled must be true or false.', code: 'INVALID' }, { status: 400, headers: NO_STORE })
  }
  try {
    const state = await setGlobalParticipantUploads(body.enabled, gate.uid, reason)
    return NextResponse.json({ ok: true, ...state }, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/settings/participant-uploads] update failed', err instanceof Error ? err.name : typeof err)
    return NextResponse.json({ error: 'Could not save the change. Nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
