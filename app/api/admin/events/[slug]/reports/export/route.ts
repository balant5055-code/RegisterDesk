// POST /api/admin/events/[slug]/reports/export  { dataset, format, reason, filters }  (RD-E360-P6)
//
//   dataset  summary (the event report) | daily (by day) | payments | refunds (records; gateway references as their last
//            four characters, no attendee details)
//   format   csv | xlsx
//
// The established Super Admin export contract (the Phase 3 attendee export, app/api/admin/finance/exports):
//   1. the file is BUILT in memory, bounded, so its exact row count is known;
//   2. the audit row — admin uid, event, dataset, filters, format, row count, completeness, file name; never the
//      content — is WRITTEN AND AWAITED;
//   3. ONLY THEN is the file returned. An audit write that fails returns 503 and no file; a build that fails is audited
//      best-effort as incomplete and returns 500 and no file.
// Super Admin only. A reason is always required. Attendee lists are NOT exported here: …/attendees/export does that.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { logAdminAction, logAdminActionOrRecord } from '@/lib/admin/audit'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { E360_ID_RE } from '@/lib/admin/event360Services'
import { financeScope } from '@/lib/admin/event360Finance'
import { buildReportExport, type BuiltExport } from '@/lib/admin/event360Reports'
import { describeFilters, isExportDataset, parseExportRequest } from '@/lib/admin/event360ReportModel'
import { checkReason } from '@/lib/admin/attendeePrivacy'

export const dynamic = 'force-dynamic'
export const maxDuration = 120
const NO_STORE = { 'Cache-Control': 'no-store' }
const bad = (error: string, extra: Record<string, string> = {}) => NextResponse.json({ error, ...extra }, { status: 400, headers: NO_STORE })

export async function POST(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const limited = rateLimitedResponse(gate.uid, RATE_POLICY.adminSearch, NO_STORE)
  if (limited) return limited
  const { slug } = await ctx.params
  if (!E360_ID_RE.test(slug)) return bad('Invalid event.')

  const body = await req.json().catch(() => null) as { dataset?: unknown; format?: unknown; reason?: unknown; filters?: unknown } | null
  const dataset = body?.dataset
  if (!isExportDataset(dataset)) return bad('Unknown report.', { field: 'dataset' })
  const format = body?.format
  if (format !== 'csv' && format !== 'xlsx') return bad('Format must be csv or xlsx.', { field: 'format' })
  const reason = checkReason(body?.reason)
  if (!reason.ok) return bad(reason.error, { code: 'REASON_REQUIRED' })
  const raw = (body?.filters && typeof body.filters === 'object' ? body.filters : {}) as Record<string, unknown>
  const parsed = parseExportRequest(dataset, k => { const v = raw[k]; return typeof v === 'string' && v ? v : null })
  if (!parsed.ok) return bad(parsed.error, { field: parsed.field })

  const scope = await financeScope(slug).catch(() => null)
  if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })

  const filename = `${slug}-${dataset === 'summary' ? 'report' : dataset}-${new Date().toISOString().slice(0, 10)}.${format}`
  const audit = (b: BuiltExport | null) => ({
    adminUid: gate.uid, action: 'event.report_export', entityType: 'event', entityId: slug, reason: reason.reason,
    metadata: {
      eventSlug: scope.slug, organizerUid: scope.owner, dataset, format, filters: describeFilters(parsed.req),
      rowCount: b?.rows ?? 0, scanned: b?.scanned ?? 0, truncated: b?.truncated ?? false, completed: !!b, filename,
    },
  }) as const

  let built: BuiltExport
  try {
    built = await buildReportExport(scope, parsed.req, format)
  } catch (err) {
    captureError(err, { route: 'admin/events/reports/export', dataset })
    const audited = await logAdminActionOrRecord(audit(null))
    return NextResponse.json({ error: 'The export could not be built, so no file was produced. Try again.' },
      { status: 500, headers: { ...NO_STORE, 'X-Export-Audit': audited ? 'recorded' : 'failed' } })
  }
  try {
    await logAdminAction(audit(built))
  } catch (err) {
    console.error('[e360-reports] export audit write failed', slug, err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'The export could not be recorded, so no file was produced. Try again.', code: 'EXPORT_AUDIT_FAILED' },
      { status: 503, headers: { ...NO_STORE, 'X-Export-Audit': 'failed' } })
  }
  return new Response(new Uint8Array(built.bytes), {
    status: 200,
    headers: {
      ...NO_STORE,
      'Content-Type': format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Export-Audit': 'recorded', 'X-Export-Rows': String(built.rows),
      'X-Export-Status': built.truncated ? 'TRUNCATED' : 'COMPLETE', 'X-Content-Type-Options': 'nosniff',
    },
  })
}
