// P2.1G · Financial exports — the PURE CSV rules (no Admin SDK).
//
// SAFETY:
//   • TEXT cells (anything a person or an external system could have written) go through the shared csvCell
//     (lib/utils/csv): RFC-4180 quoting of commas, quotes and newlines, and a leading = + - @ tab / CR neutralised so a
//     spreadsheet never evaluates it as a formula.
//   • NUMBER cells are NOT passed through csvCell — its formula guard would turn a legitimate negative amount
//     (“-5000”) into the text “'-5000”. Instead a number cell is emitted only when it is a validated integer (paise) or
//     a decimal derived from one (INR); anything else becomes an empty cell and is named in the row’s data_issues column.
//   • Times are India time, “YYYY-MM-DD HH:mm:ss IST” (digits, never a formula).
//   • Privacy: no bank account / IFSC / PAN / UPI, no attendee name / e-mail / phone, no secrets or tokens; bank
//     references are masked (first 2 + last 4).
// The file opens with a disclosure block (dataset, export time, filters, status COMPLETE / TRUNCATED / INCOMPLETE and
// why), then a blank line, then the header and the rows — partial data is never presented as complete.

import { csvCell } from '@/lib/utils/csv'

export type ColumnKind = 'text' | 'paise' | 'inr' | 'int' | 'time' | 'bool'
export interface Column { key: string; label: string; kind: ColumnKind }
export type Row = Record<string, unknown>
export type ExportStatus = 'COMPLETE' | 'TRUNCATED' | 'INCOMPLETE'

const IST = 330 * 60_000
/** epoch ms → "YYYY-MM-DD HH:mm:ss IST" */
export function istStamp(ms: number): string {
  const d = new Date(ms + IST).toISOString()
  return `${d.slice(0, 10)} ${d.slice(11, 19)} IST`
}
export const timeMs = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const t = v as { toMillis?: () => number } | null
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null
}
/** integer paise → "1234.50" / "-0.05" (exact; no float arithmetic) */
export function paiseToInr(p: number): string {
  const neg = p < 0, a = Math.abs(p)
  return `${neg ? '-' : ''}${Math.trunc(a / 100)}.${String(a % 100).padStart(2, '0')}`
}

/** One cell. A number column with an invalid value yields '' (the builder records the issue). */
export function cell(kind: ColumnKind, v: unknown): string {
  if (v === null || v === undefined || v === '') return ''
  switch (kind) {
    case 'paise': case 'int': return typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : ''
    case 'inr': return typeof v === 'number' && Number.isSafeInteger(v) ? paiseToInr(v) : ''
    case 'time': { const m = timeMs(v); return m === null ? '' : istStamp(m) }
    case 'bool': return v === true ? 'yes' : v === false ? 'no' : ''
    default: return csvCell(typeof v === 'object' ? JSON.stringify(v) : String(v))
  }
}

/** The number columns of a row whose value is present but not a whole number (named in data_issues). */
export function numberIssues(columns: Column[], row: Row): string[] {
  return columns.filter(c => (c.kind === 'paise' || c.kind === 'int') && row[c.key] !== null && row[c.key] !== undefined && !(typeof row[c.key] === 'number' && Number.isSafeInteger(row[c.key]))).map(c => `${c.key} not a whole number`)
}

export interface CsvInput {
  dataset: string
  exportedAtMs: number
  filters: Array<[string, string]>
  status: ExportStatus
  notes: string[]
  columns: Column[]
  rows: Row[]
}

/** PURE — the whole file (UTF-8 BOM, CRLF). */
export function buildCsv(i: CsvInput): string {
  const meta: Array<[string, string]> = [
    ['Dataset', i.dataset], ['Exported at', istStamp(i.exportedAtMs)], ['Status', i.status], ['Rows', String(i.rows.length)],
    ...i.filters.map(([k, v]) => [`Filter: ${k}`, v] as [string, string]),
    ...i.notes.map((n, k) => [`Note ${k + 1}`, n] as [string, string]),
    ['Amounts', 'Columns ending _paise are integer paise (authoritative); _inr columns are the same amounts in rupees for reading.'],
  ]
  const lines = meta.map(([k, v]) => `${csvCell(k)},${csvCell(v)}`)
  lines.push('')
  const cols = [...i.columns, { key: 'data_issues', label: 'data_issues', kind: 'text' as const }]
  lines.push(cols.map(c => csvCell(c.label)).join(','))
  for (const r of i.rows) {
    const issues = [...numberIssues(i.columns, r), ...(Array.isArray(r.data_issues) ? (r.data_issues as string[]) : [])]
    lines.push(cols.map(c => (c.key === 'data_issues' ? csvCell(issues.join('; ')) : cell(c.kind, r[c.key]))).join(','))
  }
  return '﻿' + lines.join('\r\n') + '\r\n'
}

// ─── privacy ──────────────────────────────────────────────────────────────────────────────────────────────────────

export function maskReference(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null
  const s = v.trim()
  return s.length <= 6 ? `${'•'.repeat(Math.max(0, s.length - 2))}${s.slice(-2)}` : `${s.slice(0, 2)}${'•'.repeat(Math.min(8, s.length - 6))}${s.slice(-4)}`
}

/** Keys never exported, whatever a dataset maps (defence in depth). */
export const FORBIDDEN_KEY = /^(accountNumber|account_number|ifsc|ifscCode|pan|panNumber|upi|upiId|recipient|payerEmail|payer_email|payerName|payer_name|attendeeEmail|email|phone|mobile|token|secret|signature|authorization)$/i

/** Deterministic order: time descending, then source, then id descending. */
export const compareRows = (a: { t: number | null; source: string; id: string }, b: { t: number | null; source: string; id: string }) =>
  (b.t ?? -Infinity) - (a.t ?? -Infinity) || a.source.localeCompare(b.source) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)

// ─── export audit (the existing adminAuditLogs mechanism — logAdminAction) ───────────────────────────────────────

/** Completion recorded in the audit row: the file's own status, or FAILED when no file was produced. */
export type ExportCompletion = ExportStatus | 'FAILED'

/**
 * PURE — the audit details of ONE export: WHAT was exported (dataset, filters, row count, completion, file name, time),
 * never the content. Only identifiers and counts: no amounts, no names, no e-mails, no bank data, no CSV text.
 */
export function exportAuditMetadata(i: {
  dataset: string; preset: string; fromDay: string | null; toDay: string | null; organizerUid: string | null
  rowCount: number | null; completion: ExportCompletion; fileName: string | null; exportedAtMs: number
}): Record<string, unknown> {
  return {
    dataset: i.dataset,
    filters: { period: i.preset, fromDay: i.fromDay, toDay: i.toDay, organizerUid: i.organizerUid },
    rowCount: i.rowCount, completionStatus: i.completion, fileName: i.fileName,
    exportedAt: new Date(i.exportedAtMs).toISOString(), format: 'csv',
  }
}

// ─── datasets and parameters ──────────────────────────────────────────────────────────────────────────────────────

export const DATASETS = ['payments', 'settlement_ledger', 'releases', 'payouts', 'refunds', 'holds_liabilities', 'reconciliation_exceptions'] as const
export type Dataset = (typeof DATASETS)[number]
export const DATASET_LABEL: Record<Dataset, string> = {
  payments: 'Payment transactions', settlement_ledger: 'Settlement ledger', releases: 'Release history', payouts: 'Payout history',
  refunds: 'Refund history', holds_liabilities: 'Holds and liabilities', reconciliation_exceptions: 'Reconciliation exceptions',
}
/** rows read per source per export — above it the export is TRUNCATED (and says so) */
export const EXPORT_ROW_CAP = 10_000
export const EXPORT_PAGE = 500

export function parseExport(get: (k: string) => string | null): { ok: true; dataset: Dataset; organizerUid: string | null } | { ok: false; field: string; error: string } {
  const ds = (get('dataset') ?? '').trim()
  if (!(DATASETS as readonly string[]).includes(ds)) return { ok: false, field: 'dataset', error: `dataset must be one of: ${DATASETS.join(', ')}.` }
  const org = (get('organizer') ?? '').trim() || null
  if (org && !/^[A-Za-z0-9_-]{1,128}$/.test(org)) return { ok: false, field: 'organizer', error: 'The organizer is not valid.' }
  return { ok: true, dataset: ds as Dataset, organizerUid: org }
}
