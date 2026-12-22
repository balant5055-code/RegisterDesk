// RD-SUPPORT-01 — the organizer replies on a ticket, or reopens a resolved one (`reopen: true`,
// with a message). JSON, or multipart with up to 3 screenshots. The lifecycle rules (who may reply
// in which status, the reopen window) are lib/support/types; the transaction re-checks them.
// RD-NOTIFY-ADMIN-01 — optional Idempotency-Key: a repeated submission (double tap, network retry) answers
// 200 + replayed with the ticket's status, and posts no second reply and no second Super Admin email.

import { NextRequest, NextResponse } from 'next/server'
import { authorizeAnyWorkspace } from '@/lib/team/workspace'
import { checkRateLimit } from '@/lib/rateLimit'
import { validateReply } from '@/lib/support/types'
import { organizerReply } from '@/lib/support/service'
import { parseMessageRequest, organizerCaller, supportErrorResponse, rateLimited, ID_RE, NO_STORE, IDEMPOTENCY_KEY_RE } from '@/lib/support/http'
import { uploadsRefusal } from '@/lib/uploads/uploadControlServer'

type Ctx = { params: Promise<{ id: string }> }

export async function POST(req: NextRequest, { params }: Ctx): Promise<NextResponse> {
  const authz = await authorizeAnyWorkspace(req)
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const { id } = await params
  if (!ID_RE.test(id)) return NextResponse.json({ error: 'Ticket not found.' }, { status: 404 })
  const key = req.headers.get('idempotency-key')
  if (key !== null && !IDEMPOTENCY_KEY_RE.test(key)) return NextResponse.json({ error: 'Invalid Idempotency-Key.', code: 'INVALID' }, { status: 400 })
  const rl = checkRateLimit(authz.callerUid, 'support-ticket-reply', 30, 10 * 60 * 1000)
  if (rl.limited) return rateLimited(rl.resetAt)

  const parsed = await parseMessageRequest(req)
  if (!parsed.ok) return parsed.response
  // RD-B11 D9 — attached screenshots are uploads: the platform File Uploads switch applies (it is
  // read fresh and fails closed). A text-only message is not an upload and is never refused here.
  if (parsed.files.length > 0) {
    const refused = await uploadsRefusal()
    if (refused) return refused
  }
  const v = validateReply(parsed.payload)
  if (!v.ok) return NextResponse.json({ error: Object.values(v.errors)[0], fields: v.errors, code: 'INVALID' }, { status: 400 })
  try {
    const result = await organizerReply({ caller: organizerCaller(authz), id, body: v.value.body, reopen: v.value.reopen, files: parsed.files, idempotencyKey: key })
    return NextResponse.json({ success: true, ...result }, { headers: NO_STORE })
  } catch (err) { return supportErrorResponse(err, 'reply') }
}
