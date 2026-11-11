// GET /api/admin/finance/exports?dataset=…&range=…(&from=&to=) &organizer= — P2.1G Financial exports (CSV).
// lib/finance/reconciliation/exports.ts. READ-ONLY over the financial records.
//
//   dataset  payments | settlement_ledger | releases | payouts | refunds | holds_liabilities | reconciliation_exceptions
//   range    all | today | 7d | 30d | month | custom (&from=&to= YYYY-MM-DD, India time, inclusive) — default 30d
//
// Super Admin only (requireSuperAdmin — ADMIN_UIDS). no-store. 400 for an invalid parameter (named, JSON). The file
// states its own status (COMPLETE / TRUNCATED / INCOMPLETE) in its disclosure block and in X-Export-Status; a failed
// read is a 500 JSON error — never a partial file. Bank and personal data are masked or excluded. GET only (405).
//
// AUDIT (the existing mechanism — logAdminAction → adminAuditLogs, action finance.export, entity type finance):
//   1. the file is built (nothing has left the platform yet);
//   2. the audit row is written and AWAITED — admin uid, dataset, filters, row count, completion status, file name,
//      export time (+ the row's server timestamp); never the CSV content, amounts, names, e-mails or bank data;
//   3. ONLY THEN is the file returned (X-Export-Audit: recorded).
// If the audit write FAILS the export is REFUSED: 503 EXPORT_AUDIT_FAILED, no file — an export is never delivered
// unaudited, and nothing claims it was audited. (logAdminAction is a single standalone write that THROWS on failure;
// it is not part of any transaction — there is nothing to roll back, because no data has been sent.)
// A build that FAILS is also audited (completion FAILED, best effort): the 500 is returned either way, with
// X-Export-Audit recorded / failed saying which.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { logAdminAction } from '@/lib/admin/audit'
import { captureError } from '@/lib/monitoring/sentry'
import { resolveRange } from '@/lib/finance/dateRange'
import { buildExport } from '@/lib/finance/reconciliation/exports'
import { parseExport, exportAuditMetadata, type ExportCompletion } from '@/lib/finance/reconciliation/exportRules'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (field: string, error: string) => NextResponse.json({ error, field, code: 'INVALID_FILTER' }, { status: 400, headers: NO_STORE })

export async function GET(req: NextRequest): Promise<NextResponse> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) return gate.response
  const sp = req.nextUrl.searchParams
  const p = parseExport(k => sp.get(k))
  if (!p.ok) return bad(p.field, p.error)
  const r = resolveRange({ preset: sp.get('range') ?? '30d', from: sp.get('from'), to: sp.get('to') })
  if (!r.ok) return bad('range', r.error)

  const exportedAtMs = Date.now()
  /** awaits the audit row; true = written. Never throws. */
  const audit = async (completion: ExportCompletion, rowCount: number | null, fileName: string | null): Promise<boolean> => {
    try {
      await logAdminAction({
        adminUid: gate.uid, actorRole: 'super_admin', action: 'finance.export', entityType: 'finance', entityId: `export:${p.dataset}`,
        metadata: exportAuditMetadata({ dataset: p.dataset, preset: r.range.preset, fromDay: r.range.fromDay, toDay: r.range.toDay, organizerUid: p.organizerUid, rowCount, completion, fileName, exportedAtMs }),
      })
      return true
    } catch (err) {
      console.error('[finance/exports] audit write failed:', p.dataset, err)
      captureError(err, { scope: 'finance_export_audit', dataset: p.dataset })
      return false
    }
  }

  let out: Awaited<ReturnType<typeof buildExport>>
  try {
    out = await buildExport(p.dataset, r.range, p.organizerUid, exportedAtMs)
  } catch (err) {
    console.error('[finance/exports] failed:', p.dataset, err)
    const audited = await audit('FAILED', null, null)
    return NextResponse.json({ error: 'The export could not be built — no file is produced rather than a partial one.' }, { status: 500, headers: { ...NO_STORE, 'X-Export-Audit': audited ? 'recorded' : 'failed' } })
  }
  if (!(await audit(out.status, out.rows, out.filename))) {
    return NextResponse.json({ error: 'The export was not delivered because it could not be recorded in the audit log. Try again; if it keeps failing, the audit log needs attention.', code: 'EXPORT_AUDIT_FAILED' },
      { status: 503, headers: { ...NO_STORE, 'X-Export-Audit': 'failed' } })
  }
  return new NextResponse(out.csv, { headers: {
    ...NO_STORE, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${out.filename}"`,
    'X-Export-Status': out.status, 'X-Export-Rows': String(out.rows), 'X-Export-Audit': 'recorded', 'X-Content-Type-Options': 'nosniff',
  } })
}
