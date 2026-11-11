// GET/PUT /api/admin/settings/uploads — RD-B5 Task 7 · the platform-wide File Uploads switch.
//
//   GET → { enabled, status }                        status: 'enabled' | 'disabled' | 'unreadable'
//   PUT { enabled: boolean, reason } → turns organizer / attendee uploads on or off, effective at once.
//
// Super Admin only (ADMIN_UIDS). A reason (5–500 characters) is required and the admin audit row is
// staged in the same transaction as the change (lib/uploads/uploadControlServer.ts). Turning uploads
// off never deletes, changes or hides an existing file, and never stops platform-generated files.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { readUploadControl, setUploadControl } from '@/lib/uploads/uploadControlServer'

const NO_STORE = { 'Cache-Control': 'no-store' } as const

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  return NextResponse.json(await readUploadControl(), { headers: NO_STORE })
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
    const state = await setUploadControl(body.enabled, gate.uid, reason)
    return NextResponse.json({ ok: true, ...state }, { headers: NO_STORE })
  } catch (err) {
    console.error('[admin/settings/uploads] update failed', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'Could not save the change. Nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
