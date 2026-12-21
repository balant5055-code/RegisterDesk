// RD-E360-P6 · Event 360 → Reports — server-side READS and file building. Server-only. Writes nothing.
//
// Composes the readers the other tabs already use; it adds no money rule, no counter and no index:
//   getEventAnalytics / readEvent360Services / readFinanceCounts / readEvent360Refunds   (Phases 2–4)
//   readSettlementQueue              the Settlement Queue's own totals for this event, one release state at a time
//   readDailyStats                   the per-day rollup (one document per day; no registration is read)
//   exportPayments / exportRefunds   the Finance tab's scan and row projection, with a larger bound
//
// ═══ SCOPE ═══════════════════════════════════════════════════════════════════════════════════
// The owner comes from events/{slug}.uid (financeScope) — never from the caller. Every read names this event, and the
// settlement totals name the owner as well.
//
// ═══ READ COST ═══════════════════════════════════════════════════════════════════════════════
// facts    31 aggregate queries and at most about 35 documents, whatever the event's size
// daily    one document per day (at most 90) + 2
// export   summary = the analytics and services reads + facts; records = at most RECORD_SCAN_CAP documents

import { adminDb } from '@/lib/firebase/admin'
import { getEventAnalytics } from '@/lib/analytics/eventAnalytics'
import { presetRange, rangeDayKeys, type AnalyticsDateRange } from '@/lib/analytics/dateRange'
import { readDailyStats, readCoverage } from '@/lib/dashboard/dailyStatsAdmin'
import { resolveCoverage } from '@/lib/dashboard/dailyStats'
import { EVENT_ADMIN_CONTROLS } from '@/lib/coupons/eventCouponSwitch'
import { serviceRestrictionsFrom } from '@/lib/events/serviceRestrictions'
import { parseQueueQuery } from '@/lib/settlements/settlementQueueRules'
import { readSettlementQueue } from '@/lib/settlements/settlementQueue'
import { readEvent360Refunds, readEvent360Services } from '@/lib/admin/event360Services'
import { exportPayments, exportRefunds, readFinanceCounts, type FinanceScope, type PaymentRow, type RefundRow } from '@/lib/admin/event360Finance'
import { CLASS_LABEL } from '@/lib/admin/event360FinanceModel'
import {
  BASIS_LABEL, DATASET_LABEL, buildReportSections, describeFilters,
  type DailyReport, type ExportRequest, type ReportFacts, type ReportLine, type ReportRange, type ReportSection, type SettlementFigure,
} from '@/lib/admin/event360ReportModel'
import { csvCell } from '@/lib/utils/csv'
import { exportCellValue } from '@/lib/registrations/exportColumns'
import { tablesToXlsx } from '@/lib/reports/xlsx'
import type { ReportColumn, ReportRow, ReportTable } from '@/lib/reports/types'

// ─── Facts ────────────────────────────────────────────────────────────────────────────────────

const UNREAD: SettlementFigure = { count: null, netPaise: null, exact: false }

/** The Settlement Queue's totals for one release state of this event — the figures its own page shows for that filter. */
async function settlementFigure(s: FinanceScope, releaseState: 'pending' | 'held' | 'released'): Promise<SettlementFigure> {
  const q: Record<string, string> = { event: s.slug, organizer: s.owner, releaseState, limit: '1' }
  const plan = parseQueueQuery(k => q[k] ?? null)
  if (!plan.ok) return UNREAD
  const { count, net } = (await readSettlementQueue(plan.plan)).totals
  return { count: count.count, netPaise: net.valuePaise, exact: net.state === 'exact' && count.state === 'exact' }
}

export async function readReportFacts(s: FinanceScope): Promise<ReportFacts> {
  const [counts, refundRequests, pending, held, released, controls] = await Promise.all([
    readFinanceCounts(s),
    readEvent360Refunds(s.slug, null).then(r => r.summary, () => null),
    settlementFigure(s, 'pending').catch(() => UNREAD),
    settlementFigure(s, 'held').catch(() => UNREAD),
    settlementFigure(s, 'released').catch(() => UNREAD),
    adminDb.collection(EVENT_ADMIN_CONTROLS).doc(s.slug).get().then(d => ({ ok: true as const, data: d.data() }), () => ({ ok: false as const })),
  ])
  return {
    counts, refundRequests, settlement: { pending, held, released },
    restrictions: controls.ok ? serviceRestrictionsFrom(controls.data) : null,
    calculatedAt: new Date().toISOString(),
  }
}

// ─── Daily figures ────────────────────────────────────────────────────────────────────────────

const dayRange = (r: ReportRange): AnalyticsDateRange =>
  r.preset === 'custom' ? { from: r.from!, to: r.to!, preset: 'custom' } : presetRange(r.preset)

/** Day by day, from the rollup the dashboards use. Days before recording began are left out. */
export async function readDailyReport(s: FinanceScope, r: ReportRange): Promise<DailyReport> {
  const range = dayRange(r), keys = rangeDayKeys(range)
  const [rows, since] = await Promise.all([
    readDailyStats(s.owner, s.slug, keys).catch(() => null),
    readCoverage(s.owner).catch(() => null),
  ])
  return {
    from: range.from, to: range.to,
    days: rows === null ? null : rows.filter(p => !since || p.date >= since)
      .map(p => ({ date: p.date, confirmed: p.confirmed, cancelled: p.cancelled, checkedIn: p.checkedIn, revenuePaise: p.revenuePaise })),
    coverageSince: since,
    coveragePartial: resolveCoverage(keys, since).partial,
  }
}

// ─── Files ────────────────────────────────────────────────────────────────────────────────────

/** A source the file needs could not be read: no file is produced. */
export class ReportUnavailableError extends Error {}

export interface BuiltExport { bytes: Uint8Array; rows: number; scanned: number; truncated: boolean }

const IST = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
/** "YYYY-MM-DD HH:mm", India time — sorts correctly as text in a spreadsheet. */
export function istTime(iso: string | null): string | null {
  if (!iso) return null
  const p = Object.fromEntries(IST.formatToParts(new Date(iso)).map(x => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

const textCol = (key: string, label: string): ReportColumn => ({ key, label, type: 'text' })
const numCol = (key: string, label: string): ReportColumn => ({ key, label, type: 'number', align: 'right' })
const inrCol = (key: string, label: string): ReportColumn => ({ key, label, type: 'money', align: 'right' })

const UNIT_LABEL: Record<ReportLine['unit'], string> = { count: 'count', money: 'INR', percent: '%', bytes: 'bytes', text: '' }

function summaryTable(sections: ReportSection[]): ReportTable {
  return {
    id: 'report', title: 'Event report',
    columns: [
      textCol('section', 'Section'), textCol('metric', 'Figure'), numCol('value', 'Value'), textCol('unit', 'Unit'),
      textCol('basis', 'Basis'), textCol('note', 'Note'), textCol('source', 'Source'),
    ],
    rows: sections.flatMap(x => x.lines.map((l): ReportRow => ({
      section: x.title, metric: l.metric,
      // Rupees, not paise. A figure that could not be read says so; it is never an empty cell or a 0.
      value: l.value === null ? 'Unavailable' : l.unit === 'money' && typeof l.value === 'number' ? Math.round(l.value) / 100 : l.value,
      unit: UNIT_LABEL[l.unit], basis: BASIS_LABEL[l.basis], note: l.note ?? '', source: x.source,
    }))),
  }
}

function dailyTable(d: DailyReport): ReportTable {
  return {
    id: 'daily', title: 'Daily figures',
    columns: [
      textCol('date', 'Date (India time)'), numCol('confirmed', 'Confirmed registrations'), numCol('cancelled', 'Cancellations'),
      numCol('checkedIn', 'Check-ins'), inrCol('revenuePaise', 'Confirmed revenue (INR)'),
    ],
    rows: (d.days ?? []).map(p => ({ ...p })),
    ...(d.coveragePartial && d.coverageSince ? { note: `Daily recording began on ${d.coverageSince}; earlier days are not included.` } : {}),
  }
}

function paymentsTable(rows: PaymentRow[]): ReportTable {
  return {
    id: 'payments', title: 'Payment records',
    columns: [
      textCol('createdAt', 'Started (India time)'), textCol('paidAt', 'Paid (India time)'), textCol('status', 'Status'), inrCol('amountPaise', 'Amount (INR)'),
      textCol('provider', 'Gateway'), textCol('orderRef', 'Order (last 4)'), textCol('paymentRef', 'Payment (last 4)'),
      textCol('registrationId', 'Registration id'), textCol('refundStatus', 'Refund status'), textCol('note', 'Note'),
    ],
    rows: rows.map(r => ({
      createdAt: istTime(r.createdAt), paidAt: istTime(r.paidAt), status: CLASS_LABEL[r.cls], amountPaise: r.amountPaise,
      provider: r.provider, orderRef: r.orderRef, paymentRef: r.paymentRef, registrationId: r.registrationId, refundStatus: r.refundStatus, note: r.note,
    })),
  }
}

function refundsTable(rows: RefundRow[]): ReportTable {
  return {
    id: 'refunds', title: 'Refund records',
    columns: [
      textCol('createdAt', 'Recorded (India time)'), textCol('processedAt', 'Processed (India time)'), textCol('status', 'Status'), inrCol('amountPaise', 'Amount (INR)'),
      textCol('refundRef', 'Refund (last 4)'), textCol('paymentRef', 'Payment (last 4)'), textCol('registrationId', 'Registration id'),
      textCol('origin', 'Started by'), textCol('failureReason', 'Failure'), textCol('review', 'Review reasons'),
    ],
    rows: rows.map(r => ({
      createdAt: istTime(r.createdAt), processedAt: istTime(r.processedAt), status: CLASS_LABEL[r.cls], amountPaise: r.amountPaise,
      refundRef: r.refundRef, paymentRef: r.paymentRef, registrationId: r.registrationId, origin: r.origin,
      failureReason: r.failureReason, review: r.reviewReasons.join(', ').replace(/_/g, ' '),
    })),
  }
}

const BOM = String.fromCharCode(0xfeff)   // Excel then opens the file as UTF-8

/** Header, rows, a blank line, then what the file is. Numbers stay numbers; text is neutralised against formulas (csvCell). */
export function reportCsv(t: ReportTable): string {
  const cell = (v: string | number) => (typeof v === 'number' ? String(v) : csvCell(v))
  return BOM + [
    t.columns.map(c => csvCell(c.label)).join(','),
    ...t.rows.map(r => t.columns.map(c => cell(exportCellValue(r[c.key] ?? null, c.type))).join(',')),
    '',
    ...(t.summary ?? []).map(x => `${csvCell(x.label)},${cell(exportCellValue(x.value, x.type))}`),
  ].join('\r\n') + '\r\n'
}

/** Build one export in memory, so its exact row count is known BEFORE it is audited and released. Throws when a source cannot be read. */
export async function buildReportExport(s: FinanceScope, req: ExportRequest, format: 'csv' | 'xlsx'): Promise<BuiltExport> {
  let t: ReportTable, scanned = 0, truncated = false
  if (req.dataset === 'summary') {
    const [analytics, services, facts] = await Promise.all([
      getEventAnalytics(s.slug, { includeFinancial: true, comparison: false }),
      readEvent360Services(s.slug).catch(() => null),
      readReportFacts(s),
    ])
    if (!analytics || analytics.organizerUid !== s.owner) throw new ReportUnavailableError('analytics')
    t = summaryTable(buildReportSections({ a: analytics.analytics, services, facts }))
  } else if (req.dataset === 'daily') {
    const d = await readDailyReport(s, req.range)
    if (d.days === null) throw new ReportUnavailableError('daily')
    t = dailyTable(d)
  } else {
    const page = req.dataset === 'payments' ? await exportPayments(s, req.list) : await exportRefunds(s, req.list)
    scanned = page.scanned; truncated = page.nextCursor !== null
    t = req.dataset === 'payments' ? paymentsTable(page.rows as PaymentRow[]) : refundsTable(page.rows as RefundRow[])
  }
  t.summary = [
    { label: 'Report', value: DATASET_LABEL[req.dataset], type: 'text' },
    { label: 'Event', value: s.slug, type: 'text' },
    { label: 'Filters', value: describeFilters(req), type: 'text' },
    { label: 'Rows', value: t.rows.length, type: 'number' },
    { label: 'Complete', value: truncated ? 'No — the export limit was reached; narrow the dates for the rest' : 'Yes', type: 'text' },
    { label: 'Created (India time)', value: istTime(new Date().toISOString()), type: 'text' },
    ...(t.note ? [{ label: 'Note', value: t.note, type: 'text' as const }] : []),
  ]
  const bytes = format === 'xlsx' ? new Uint8Array(tablesToXlsx([t])) : new TextEncoder().encode(reportCsv(t))
  return { bytes, rows: t.rows.length, scanned, truncated }
}
