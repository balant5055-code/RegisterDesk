// RD-E360-P6 · Event 360 → Reports — the PURE half (client and server safe, no I/O).
//
// One event report, composed from figures the existing services already produced. Nothing is computed here beyond
// "confirmed − checked in" and a rounded percentage: every amount and count is another reader's, and the SAME function
// builds what the screen shows and what the export file holds, so the two cannot disagree.
//
//   analytics  getEventAnalytics       registrations, attendance, ledger money, messages, certificates, coupons
//   services   readEvent360Services    allowances and what was paid for them, galleries (photos and bytes)
//   facts      readReportFacts         payment / refund counts, refund requests, settlement state, restrictions
//
// ═══ BASIS ═══════════════════════════════════════════════════════════════════════════════════
// Each line says what kind of figure it is: a count, recorded money, money that is part estimate, money recorded but
// not yet settled, or a setting. A value that could not be read is null and shows as "Unavailable" — never 0.

import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { MaybeMoney } from '@/lib/finance/gatewayFee'
import type { Event360Services } from '@/lib/admin/event360Services'
import type { RefundSummary } from '@/lib/admin/event360ServicesModel'
import type { FinanceCounts } from '@/lib/admin/event360Finance'
import { SERVICE_RESTRICTION_LABEL, type ServiceRestriction } from '@/lib/events/serviceRestrictions'
import { isDayKey, rangeLengthDays, MAX_RANGE_DAYS } from '@/lib/analytics/dateRange'
import { parseListParams, PAYMENT_FILTERS, REFUND_FILTERS, type ListParams } from '@/lib/admin/event360FinanceModel'

// ─── Facts (server-read; see event360Reports.ts) ──────────────────────────────────────────────

export interface SettlementFigure {
  count: number | null
  netPaise: number | null
  /** false = some entries carry no usable amount, or a read failed. */
  exact: boolean
}

export interface ReportFacts {
  counts:         FinanceCounts
  refundRequests: RefundSummary | null
  settlement:     Record<'pending' | 'held' | 'released', SettlementFigure>
  /** null = the event's admin controls could not be read. */
  restrictions:   ServiceRestriction[] | null
  calculatedAt:   string
}

export interface DailyPoint { date: string; confirmed: number; cancelled: number; checkedIn: number; revenuePaise: number }
export interface DailyReport {
  from: string
  to:   string
  /** Oldest first. Days before recording began are left out, never shown as zero. null = could not be read. */
  days: DailyPoint[] | null
  coverageSince:   string | null
  coveragePartial: boolean
}

// ─── Lines ────────────────────────────────────────────────────────────────────────────────────

export type LineUnit = 'count' | 'money' | 'percent' | 'bytes' | 'text'
export type LineBasis = 'count' | 'recorded' | 'part_estimate' | 'estimate' | 'unsettled' | 'setting'

export const BASIS_LABEL: Record<LineBasis, string> = {
  count: 'Count', recorded: 'Recorded', part_estimate: 'Recorded, part estimate', estimate: 'Estimate',
  unsettled: 'Not yet settled', setting: 'Setting',
}

export interface ReportLine {
  metric: string
  /** null = could not be read. Money is paise, storage is bytes, text is words. */
  value:  number | string | null
  unit:   LineUnit
  basis:  LineBasis
  note?:  string
}
export type SectionKey =
  | 'registrations' | 'attendance' | 'payments' | 'money' | 'refunds'
  | 'communication' | 'certificates_media' | 'services' | 'coupons_passes' | 'restrictions'
export interface ReportSection { key: SectionKey; title: string; source: string; lines: ReportLine[] }

const count = (metric: string, value: number | null | undefined, note?: string): ReportLine =>
  ({ metric, value: value ?? null, unit: 'count', basis: 'count', ...(note ? { note } : {}) })
const paise = (metric: string, value: number | null | undefined, basis: LineBasis = 'recorded', note?: string): ReportLine =>
  ({ metric, value: value ?? null, unit: 'money', basis, ...(note ? { note } : {}) })
const money = (metric: string, m: MaybeMoney | null | undefined, basis: LineBasis = 'recorded', note?: string): ReportLine =>
  paise(metric, m && m.ok ? m.paise : null, basis, note)
const words = (metric: string, value: string | null, basis: LineBasis = 'count', note?: string): ReportLine =>
  ({ metric, value, unit: 'text', basis, ...(note ? { note } : {}) })

const CHANNELS = [['email', 'Email'], ['whatsapp', 'WhatsApp']] as const
const SERVICES = [
  ['whatsapp', 'WhatsApp messages'], ['certificates', 'Certificates'], ['media', 'Photos'], ['print_badges', 'ID badges'],
] as const
export const COUPON_LINES = 50

function settled(label: string, x: SettlementFigure, basis: LineBasis, note: string): ReportLine[] {
  return [
    count(`${label}: ledger entries`, x.count),
    paise(`${label}: organizer net`, x.netPaise, basis, x.exact ? note : `${note} Some entries carry no usable amount or could not be read.`),
  ]
}

/** The event report. `services` null = those figures could not be read (each is then Unavailable). */
export function buildReportSections({ a, services, facts }: {
  a: EventAnalytics; services: Event360Services | null; facts: ReportFacts
}): ReportSection[] {
  const k = a.kpis, f = a.financial, p = facts.counts.payments, r = facts.counts.refunds, rq = facts.refundRequests
  const bothRead = k.confirmed !== null && k.checkedIn !== null
  const notCheckedIn = bothRead && k.checkedIn! <= k.confirmed! ? k.confirmed! - k.checkedIn! : null
  const rate = bothRead && k.confirmed! > 0 ? Math.round((k.checkedIn! / k.confirmed!) * 100) : null
  const media = services?.media.ok ? services.media.summary : null
  const cp = a.couponPerformance

  return [
    { key: 'registrations', title: 'Registrations', source: 'registrations', lines: [
      count('All registrations', k.registrations, 'Every status'),
      count('Confirmed (successful)', k.confirmed),
      count('Pending approval', k.pending),
      count('Cancelled', k.cancelled),
      count('Rejected', k.rejected),
      count('Waitlisted', k.waitlisted),
      k.capacity === null ? words('Event capacity', 'No limit', 'setting') : count('Event capacity', k.capacity),
    ] },

    { key: 'attendance', title: 'Attendance', source: 'registrations', lines: [
      count('Checked in', k.checkedIn),
      count('Not checked in', notCheckedIn, bothRead && notCheckedIn === null
        ? 'More check-ins than confirmed registrations are recorded, so this is not calculated'
        : 'Confirmed registrations without a check-in'),
      k.confirmed === 0
        ? words('Attendance', 'Nobody confirmed yet')
        : { metric: 'Attendance', value: rate, unit: 'percent', basis: 'count', note: 'Checked in as a share of confirmed' },
    ] },

    { key: 'payments', title: 'Payments', source: 'paymentIntents · registrations', lines: [
      count('Payment attempts: successful', p.paid),
      count('Payment attempts: not completed', p.created, 'Checkout opened and not finished'),
      count('Payment attempts: failed', p.failed),
      count('Payment attempts: ended without a registration', p.registration_failed, 'Declined payments, and captured payments held for review or returned'),
      count('Registrations: paid', k.paidCharged, 'Includes registrations refunded later'),
      count('Registrations: free', k.free),
      count('Registrations: payment pending', k.paymentPending),
    ] },

    { key: 'money', title: 'Money', source: 'platformTransactions · registrations · registrationRefunds · emailLogs', lines: [
      money('Confirmed ticket revenue', f?.confirmedRevenuePaise, 'recorded', 'Confirmed registrations; a refund does not reduce it'),
      money('Gross collected', f?.grossPaise, 'recorded', 'Payment ledger'),
      money('Platform fee', f?.platformFeePaise),
      money('GST on platform fee', f?.gstPaise),
      money('Gateway fee', f?.gatewayFeePaise, 'part_estimate', 'The gateway’s actual fee where it has reported one, otherwise the recorded estimate'),
      money('Organizer net (ledger)', f?.netPaise, 'recorded', 'Recorded net — not a payout or a settled amount'),
      money('Completed refunds', f?.refundsPaise, 'recorded', 'Refund ledger'),
      money('Communication cost', f?.communicationCostPaise, 'recorded', 'Messages charged for this event'),
      ...settled('Not yet released', facts.settlement.pending, 'unsettled', 'Waiting for release to the organizer’s balance; before refund reversals.'),
      ...settled('On hold', facts.settlement.held, 'unsettled', 'Held from release; before refund reversals.'),
      ...settled('Released to the organizer’s balance', facts.settlement.released, 'recorded', 'Not a bank payout; before refund reversals.'),
      money('Estimated profit', f?.profitEstimatePaise, 'estimate', 'Organizer net less completed refunds and communication cost'),
    ] },

    { key: 'refunds', title: 'Refunds', source: 'registrationRefunds · organizerRefundRequests · failedRefunds', lines: [
      count('Refund ledger: processed', r.processed),
      count('Refund ledger: linked', r.linked, 'Some may still await gateway confirmation'),
      count('Refund ledger: recorded, not yet linked', r.recorded),
      count('Refund ledger: matched to no registration', r.unlinked),
      count('Refund ledger: failed', r.failed),
      count('Refund ledger: under review', r.reviewOpen, 'Also counted in its own status above'),
      count('Registrations: refunded', k.refunded),
      count('Registrations: refund in progress', k.refundPending),
      count('Refund requests: pending', rq?.pending),
      count('Refund requests: completed', rq?.completed),
      count('Refund requests: failed', rq?.failed),
      count('Refund requests: rejected', rq?.rejected),
      count('Failed refunds and held payments still open', rq?.openFailures),
    ] },

    { key: 'communication', title: 'WhatsApp and email', source: 'emailLogs', lines: [
      ...CHANNELS.flatMap(([key, label]) => {
        const c = a.communicationCounts?.[key]
        return [
          count(`${label}: attempted`, c?.sent),
          count(`${label}: delivered`, c?.delivered, 'Confirmed by the provider'),
          count(`${label}: failed`, c?.failed),
          count(`${label}: delivery unknown`, c?.unknown, 'The send timed out, so delivery is not known'),
          count(`${label}: queued`, c?.queued),
          count(`${label}: skipped`, c?.skipped, 'Deliberately not sent: no allowance, an opt-out or a restriction, for example'),
        ]
      }),
      count('Reminders scheduled', a.reminders?.scheduled),
      count('Reminders sent', a.reminders?.sent),
      count('Reminders failed', a.reminders?.failed),
    ] },

    { key: 'certificates_media', title: 'Certificates and photos', source: 'certificates · mediaGalleries', lines: [
      count('Certificates generated', a.certificates?.issued),
      count('Certificates downloaded', a.certificates?.downloaded, 'Certificates opened at least once'),
      count('Galleries', media?.totals.galleries, media?.truncated ? 'Only the first 200 galleries are counted' : undefined),
      count('Albums', media?.totals.albums),
      count('Photos in galleries', media?.totals.photos),
      { metric: 'Photo storage used', value: media?.totals.bytesStored ?? null, unit: 'bytes', basis: 'count' },
    ] },

    { key: 'services', title: 'Service allowances', source: 'eventServiceAllowances', lines: SERVICES.flatMap(([key, label]): ReportLine[] => {
      const b = services?.allowances[key]
      if (b?.source === 'none') return [words(label, 'None bought')]
      return [
        count(`${label}: bought`, b?.purchased),
        count(`${label}: carried in`, b?.carriedIn),
        count(`${label}: moved out or refunded`, b ? b.carriedOut + b.refunded : null),
        // A photo's use is its upload count, not a ledger counter: photos are reported in the section above.
        ...(key === 'media'
          ? [words(`${label}: used`, 'See photos in galleries')]
          : [count(`${label}: used`, b?.consumed), count(`${label}: available`, b?.available)]),
        paise(`${label}: paid for this event`, b?.paidPaise),
      ]
    }) },

    { key: 'coupons_passes', title: 'Coupons and passes', source: 'coupons · registrationCounters', lines: [
      count('Coupons set up', cp?.totalCoupons),
      count('Coupons usable today', cp?.redeemableCoupons),
      count('Coupon redemptions', cp?.totalRedemptions),
      paise('Coupon discount given', cp && !cp.discountUnavailable ? cp.totalDiscountPaise : null),
      ...(cp?.rows ?? []).slice(0, COUPON_LINES).map(x => count(`Coupon ${x.code}: redemptions`, x.uses)),
      ...(cp && cp.rows.length > COUPON_LINES ? [words('More coupons', `${cp.rows.length - COUPON_LINES} not listed`)] : []),
      ...a.passSales.map(x => count(`Pass ${x.label}: confirmed`, x.value, 'Up to eight passes are listed, largest first')),
    ] },

    { key: 'restrictions', title: 'Service restrictions', source: 'eventAdminControls', lines: facts.restrictions === null
      ? [words('Service restrictions', null, 'setting')]
      : facts.restrictions.map(x => words(SERVICE_RESTRICTION_LABEL[x.service], x.restricted ? 'Restricted by admin' : 'No restriction', 'setting')) },
  ]
}

// ─── Consistency with the Overview ────────────────────────────────────────────────────────────

/**
 * The Overview reads the event's maintained counters; the report counts the records themselves. They should agree. When
 * they do not, say which and by how much — neither figure is corrected here.
 */
export function counterDifferences(
  k: Pick<EventAnalytics['kpis'], 'confirmed' | 'checkedIn' | 'cancelled'>,
  c: { totalRegistrations: number; checkedIn: number; cancelled: number; statsComplete: boolean } | null,
): { label: string; overview: number; counted: number }[] {
  if (!c || !c.statsComplete) return []
  const pairs: [string, number, number | null][] = [
    ['Confirmed', c.totalRegistrations, k.confirmed], ['Checked in', c.checkedIn, k.checkedIn], ['Cancelled', c.cancelled, k.cancelled],
  ]
  return pairs.flatMap(([label, overview, counted]) => (counted !== null && counted !== overview ? [{ label, overview, counted }] : []))
}

// ─── Parameters ───────────────────────────────────────────────────────────────────────────────

export const REPORT_PRESETS = ['7d', '30d', '90d'] as const
export type ReportPreset = (typeof REPORT_PRESETS)[number] | 'custom'
export interface ReportRange { preset: ReportPreset; from: string | null; to: string | null }
type Refused = { ok: false; error: string; field: string }
export type RangeParse = { ok: true; range: ReportRange } | Refused

const realDay = (d: string | null): d is string => {
  if (!isDayKey(d)) return false
  const t = Date.parse(`${d}T00:00:00Z`)
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === d   // refuses 2026-02-31
}

/** The daily report's period. Unlike the dashboards' lenient parser, a bad value is refused: an export must be what was asked for. */
export function parseReportRange(get: (k: string) => string | null): RangeParse {
  const preset = get('range') || '30d'
  if ((REPORT_PRESETS as readonly string[]).includes(preset)) return { ok: true, range: { preset: preset as ReportPreset, from: null, to: null } }
  if (preset !== 'custom') return { ok: false, field: 'range', error: `Unknown period — use ${REPORT_PRESETS.join(', ')} or custom.` }
  const from = get('from'), to = get('to')
  if (!realDay(from)) return { ok: false, field: 'from', error: 'From must be a date (YYYY-MM-DD).' }
  if (!realDay(to)) return { ok: false, field: 'to', error: 'To must be a date (YYYY-MM-DD).' }
  const days = rangeLengthDays(from, to)
  if (days === null) return { ok: false, field: 'to', error: 'The date range is reversed.' }
  if (days > MAX_RANGE_DAYS) return { ok: false, field: 'to', error: `Choose at most ${MAX_RANGE_DAYS} days.` }
  return { ok: true, range: { preset: 'custom', from, to } }
}

export const EXPORT_DATASETS = ['summary', 'daily', 'payments', 'refunds'] as const
export type ExportDataset = (typeof EXPORT_DATASETS)[number]
export const DATASET_LABEL: Record<ExportDataset, string> = {
  summary: 'Event report', daily: 'Daily figures', payments: 'Payment records', refunds: 'Refund records',
}
export const isExportDataset = (v: unknown): v is ExportDataset => (EXPORT_DATASETS as readonly unknown[]).includes(v)

export type ExportRequest =
  | { dataset: 'summary' }
  | { dataset: 'daily'; range: ReportRange }
  | { dataset: 'payments' | 'refunds'; list: ListParams; from: string | null; to: string | null }
export type ExportParse = { ok: true; req: ExportRequest } | Refused

/** One export's filters. A filter the dataset does not have is refused, never ignored. */
export function parseExportRequest(dataset: ExportDataset, get: (k: string) => string | null): ExportParse {
  const given = (...keys: string[]) => keys.find(k => get(k))
  if (dataset === 'summary') {
    const bad = given('range', 'from', 'to', 'status', 'provider')
    return bad ? { ok: false, field: bad, error: 'The event report covers the whole event and has no filters.' } : { ok: true, req: { dataset } }
  }
  if (dataset === 'daily') {
    const bad = given('status', 'provider')
    if (bad) return { ok: false, field: bad, error: 'Daily figures have only a period filter.' }
    const r = parseReportRange(get)
    return r.ok ? { ok: true, req: { dataset, range: r.range } } : r
  }
  if (get('range')) return { ok: false, field: 'range', error: 'Use From and To for records.' }
  if (dataset === 'refunds' && get('provider')) return { ok: false, field: 'provider', error: 'Refund records have no gateway filter.' }
  const list = parseListParams(get, dataset === 'payments' ? PAYMENT_FILTERS : REFUND_FILTERS)
  return list.ok ? { ok: true, req: { dataset, list: list.p, from: get('from') || null, to: get('to') || null } } : list
}

export const PAYMENT_FILTER_LABEL: Record<string, string> = { succeeded: 'Successful', pending: 'Pending', failed: 'Failed', held: 'Held for reconciliation' }
export const REFUND_FILTER_LABEL: Record<string, string> = { completed: 'Completed', pending: 'Pending reconciliation', failed: 'Failed', review: 'Under review', reconciled: 'Reconciled' }

/** The filters in words — shown before the export, written into the file, and kept in the audit row. */
export function describeFilters(r: ExportRequest): string {
  if (r.dataset === 'summary') return 'Whole event, all time'
  if (r.dataset === 'daily') {
    return r.range.preset === 'custom' ? `${r.range.from} to ${r.range.to}, India time` : `Last ${parseInt(r.range.preset, 10)} days, India time`
  }
  const labels = r.dataset === 'payments' ? PAYMENT_FILTER_LABEL : REFUND_FILTER_LABEL
  return [
    r.list.status ? `Status: ${labels[r.list.status] ?? r.list.status}` : 'All statuses',
    ...(r.dataset === 'payments' ? [r.list.provider ? `Gateway: ${r.list.provider}` : 'All gateways'] : []),
    r.from || r.to ? `${r.from ?? 'the start'} to ${r.to ?? 'now'}, India time` : 'All dates',
  ].join(' · ')
}
