// POST /api/admin/events/[slug]/attendees/export  { format, contact, reason, filters }  (RD-E360-P3)
//
// A controlled attendee export, on the established Super Admin export contract (app/api/admin/finance/exports):
//   1. the file is BUILT in memory (bounded by EXPORT_ROW_CAP) with the canonical registration export columns,
//      so its exact row count is known;
//   2. the audit row — admin uid, event, filters (never the search text), format, contact mode, row count,
//      truncation, filename; never the content — is WRITTEN AND AWAITED;
//   3. ONLY THEN is the file returned (X-Export-Audit: recorded). An audit write that fails returns 503 and no file;
//      a build that fails is audited best-effort as incomplete and returns 500 and no file.
// Super Admin only (financialGuard). A reason is required for every export. Email, phone, ticket code and sensitive
// form answers are MASKED unless `contact: "full"` is chosen — which the audit row records. POST, so the reason
// never appears in a URL or an access log.

import { NextRequest, NextResponse } from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { logAdminAction, logAdminActionOrRecord } from '@/lib/admin/audit'
import { captureError } from '@/lib/monitoring/sentry'
import { RATE_POLICY, rateLimitedResponse } from '@/lib/rateLimit/policies'
import { csvCell } from '@/lib/utils/csv'
import { tablesToXlsx } from '@/lib/reports/xlsx'
import type { ReportRow, ReportTable } from '@/lib/reports/types'
import { exportCellValue } from '@/lib/registrations/exportColumns'
import { attendeeScope, buildAttendeeExport, exportAuditMetadata, ATTENDEE_ID_RE, type ExportBuild } from '@/lib/admin/event360Attendees'
import { checkReason, parseDirectoryFilters, type ExportContact } from '@/lib/admin/attendeePrivacy'

export const dynamic = 'force-dynamic'
export const maxDuration = 300
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(req: NextRequest, ctx: { params: Promise<{ slug: string }> }): Promise<Response> {
  const gate = await requireSuperAdmin(req)
  if (gate.response) { gate.response.headers.set('Cache-Control', 'no-store'); return gate.response }
  const limited = rateLimitedResponse(gate.uid, RATE_POLICY.adminSearch, NO_STORE)
  if (limited) return limited
  const { slug } = await ctx.params
  if (!ATTENDEE_ID_RE.test(slug)) return NextResponse.json({ error: 'Invalid event.' }, { status: 400, headers: NO_STORE })

  const body = await req.json().catch(() => null) as { format?: unknown; contact?: unknown; reason?: unknown; filters?: unknown } | null
  const format = body?.format === 'xlsx' ? 'xlsx' : body?.format === 'csv' ? 'csv' : null
  if (!format) return NextResponse.json({ error: 'Format must be csv or xlsx.' }, { status: 400, headers: NO_STORE })
  const contact: ExportContact | null = body?.contact === 'full' ? 'full' : body?.contact === 'masked' || body?.contact === undefined ? 'masked' : null
  if (!contact) return NextResponse.json({ error: 'Contact must be masked or full.' }, { status: 400, headers: NO_STORE })
  const reason = checkReason(body?.reason)
  if (!reason.ok) return NextResponse.json({ error: reason.error, code: 'REASON_REQUIRED' }, { status: 400, headers: NO_STORE })
  const raw = (body?.filters && typeof body.filters === 'object' ? body.filters : {}) as Record<string, unknown>
  const parsed = parseDirectoryFilters(k => (typeof raw[k] === 'string' || typeof raw[k] === 'number' ? String(raw[k]) : null))
  if (!parsed.ok) return NextResponse.json({ error: parsed.error, field: parsed.field }, { status: 400, headers: NO_STORE })
  const filters = parsed.filters

  const scope = await attendeeScope(slug).catch(() => null)
  if (!scope) return NextResponse.json({ error: 'Event not found.' }, { status: 404, headers: NO_STORE })

  const filename = `${slug}-attendees-${new Date().toISOString().slice(0, 10)}${contact === 'full' ? '' : '-masked'}.${format}`
  const audit = (b: ExportBuild | null, completed: boolean) => ({
    adminUid: gate.uid, action: 'registration.attendee_export', entityType: 'event', entityId: slug, reason: reason.reason,
    metadata: exportAuditMetadata(scope, filters, {
      format, contact, financial: true, rows: b?.rows.length ?? 0, scanned: b?.scanned ?? 0,
      truncated: b?.truncated ?? false, completed, filename,
    }),
  }) as const

  let built: ExportBuild
  let bytes: Uint8Array
  try {
    built = await buildAttendeeExport(scope, filters, { contact, financial: true })
    bytes = format === 'xlsx' ? toXlsx(built, slug) : toCsv(built)
  } catch (err) {
    captureError(err, { route: 'admin/events/attendees/export' })
    const audited = await logAdminActionOrRecord(audit(null, false))
    return NextResponse.json({ error: 'The export could not be built — no file is produced rather than a partial one.' },
      { status: 500, headers: { ...NO_STORE, 'X-Export-Audit': audited ? 'recorded' : 'failed' } })
  }

  try {
    await logAdminAction(audit(built, true))
  } catch (err) {
    console.error('[e360-attendees] export audit write failed', slug, err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'The export could not be recorded, so no file was produced. Try again.', code: 'EXPORT_AUDIT_FAILED' },
      { status: 503, headers: { ...NO_STORE, 'X-Export-Audit': 'failed' } })
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      ...NO_STORE,
      'Content-Type': format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Export-Audit': 'recorded', 'X-Export-Rows': String(built.rows.length),
      'X-Export-Status': built.truncated ? 'TRUNCATED' : 'COMPLETE', 'X-Content-Type-Options': 'nosniff',
    },
  })
}

function toCsv(b: ExportBuild): Uint8Array {
  const line = (cells: (string | number)[]) => cells.map(csvCell).join(',')
  const out = ['\uFEFF' + line(b.columns.map(c => c.label))]
  for (const r of b.rows) out.push(line(b.columns.map(c => exportCellValue(r[c.key] ?? null, c.type))))
  return new TextEncoder().encode(out.join('\r\n'))
}

function toXlsx(b: ExportBuild, slug: string): Uint8Array {
  const table: ReportTable = {
    id: 'Attendees', title: `${slug} attendees`,
    columns: b.columns.map(c => (c.type === 'money' ? { ...c, type: 'number' as const } : c)),
    rows: b.rows.map(r => {
      const o: ReportRow = {}
      for (const c of b.columns) { const v = exportCellValue(r[c.key] ?? null, c.type); o[c.key] = v === '' ? null : v }
      return o
    }),
    truncated: b.truncated,
  }
  return new Uint8Array(tablesToXlsx([table]))
}
