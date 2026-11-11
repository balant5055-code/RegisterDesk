// /api/admin/finance/refund-recovery — P2.3 · WS3 REPORT-ONLY refund recovery (lib/refunds/refundRecoveryChecks.ts).
// An EVIDENCE check, never a refund retry: the server READS the gateway (refund list + payment) for refund operations
// whose final result may have been missed and records what it saw. It sends, retries, completes, fails or releases
// nothing, and a matching gateway refund does not complete the refund locally (only the webhook confirmation does).
//
//   GET  ?view=check&id=<orderId>:<operationId>                → the evidence recorded for one operation
//   POST { action: 'run', mode?: 'report' }                     → one bounded run (≤ 25 operations, oldest first, 40 s)
//   POST { action: 'check', orderId, operationId, requestId, mode?: 'report' } → check ONE operation now (audited,
//        idempotent per requestId; at most once per 2 minutes per operation)
//
// `mode` is 'report' or absent — anything else is refused HERE (report-only is a server rule, not a UI choice).
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). no-store.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { runRefundRecoveryCheckAsAdmin, checkRefundOperationNow, getRecoveryCheck } from '@/lib/refunds/refundRecoveryChecks'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string, code = 'INVALID_INPUT') => NextResponse.json({ error, field, code }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  if (sp.get('view') !== 'check') return bad('view', 'view must be check.')
  try {
    const c = await getRecoveryCheck(sp.get('id') ?? '')
    if (!c) return NextResponse.json({ error: 'No evidence is recorded for this operation.' }, { status: 404, headers: NO_STORE })
    return NextResponse.json({ check: c }, { headers: NO_STORE })
  } catch (err) {
    console.error('[refund-recovery] read failed:', err)
    return NextResponse.json({ error: 'The evidence could not be read.' }, { status: 500, headers: NO_STORE })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  let body: Record<string, unknown>
  try { const b = await req.json(); if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(); body = b as Record<string, unknown> } catch { return bad('body', 'The body must be a JSON object.') }
  if (body.mode !== undefined && body.mode !== 'report') return bad('mode', 'This check is report-only: it reads the gateway and records evidence. No other mode exists.', 'REPORT_ONLY')
  try {
    if (body.action === 'run') {
      const r = await runRefundRecoveryCheckAsAdmin(gate.uid)
      return NextResponse.json({ mode: 'report', summary: r.summary, auditRecorded: r.auditRecorded }, { headers: NO_STORE })
    }
    if (body.action === 'check') {
      const { orderId, operationId, requestId } = body
      if (typeof orderId !== 'string' || !orderId) return bad('orderId', 'orderId is required.')
      if (typeof operationId !== 'string' || !operationId) return bad('operationId', 'operationId is required.')
      if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) return bad('requestId', 'requestId must be 8–80 letters, digits, _ or -.')
      const r = await checkRefundOperationNow({ orderId, operationId, requestId, adminUid: gate.uid })
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status, headers: NO_STORE })
      return NextResponse.json({ mode: 'report', ...r }, { headers: NO_STORE })
    }
    return bad('action', 'action must be run or check.')
  } catch (err) {
    console.error('[refund-recovery] check failed:', err)
    return NextResponse.json({ error: 'The evidence check failed — nothing was changed.' }, { status: 500, headers: NO_STORE })
  }
}
