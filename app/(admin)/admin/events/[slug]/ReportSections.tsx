'use client'

// RD-E360-P6 · Event 360 → Business → Reports. One event's report and its exports, READ-ONLY.
//
//   The report    analytics + services (already loaded by the page, not read again) + …/reports?part=facts, put together by
//                 buildReportSections — the function the export file is built with, so the screen and the file agree
//   Daily figures the 30 days the analytics already holds; another period is read once, when chosen (…/reports?part=daily)
//   Exports       POST …/reports/export (reason required, audited before the file is released); the attendee list uses the
//                 Attendees tab's own export dialog and route
//
// Nothing loads before this view opens and nothing polls. No attendee data is fetched here.

import { useMemo, useState } from 'react'
import { ChartColumn, Download, FileSpreadsheet, RefreshCw, ScrollText } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ErrorBanner, StatusPill, type PillTone } from '@/components/admin'
import { Dialog } from '@/components/ui/Dialog'
import { Bars } from '@/components/analytics/Charts'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { Event360Overview } from '@/lib/admin/event360Types'
import { PAYMENT_FILTERS, REFUND_FILTERS } from '@/lib/admin/event360FinanceModel'
import { formatBytes } from '@/lib/admin/event360ServicesModel'
import {
  BASIS_LABEL, DATASET_LABEL, PAYMENT_FILTER_LABEL, REFUND_FILTER_LABEL, buildReportSections, counterDifferences, describeFilters,
  parseExportRequest, parseReportRange,
  type DailyReport, type ExportDataset, type LineBasis, type ReportFacts, type ReportLine, type ReportPreset, type ReportSection,
} from '@/lib/admin/event360ReportModel'
import type { EventServicesState } from './ServiceSections'
import { AttendeeExportDialog, NO_ATTENDEE_FILTERS, ReasonDialog, saveResponse, selectCls, token } from './AttendeeSections'
import { useLazy } from './FinanceSections'
import { rupees, num, btnOutline, Card, CenterSpin, Empty, SectionTitle, periodText, dayLabel } from './ui'

export function ReportsWorkspace({ slug, eventName, a, o, services }: {
  slug: string; eventName: string; a: EventAnalytics; o: Event360Overview | null; services: EventServicesState
}) {
  if (!a.financial || services.superOnly) return <Card title="Event report" icon={ScrollText}><div className="p-4"><Empty>Event reports are available to a Super Admin only.</Empty></div></Card>
  return <Report slug={slug} eventName={eventName} a={a} o={o} services={services} />
}

function Report({ slug, eventName, a, o, services }: { slug: string; eventName: string; a: EventAnalytics; o: Event360Overview | null; services: EventServicesState }) {
  const facts = useLazy<ReportFacts>(`/api/admin/events/${encodeURIComponent(slug)}/reports?part=facts`, true)
  const [period, setPeriod] = useState<Period>({ preset: '30d', from: '', to: '' })
  const waiting = !facts.data || (!services.data && !services.error)
  const sections = useMemo(
    () => (facts.data && (services.data || services.error) ? buildReportSections({ a, services: services.data, facts: facts.data }) : null),
    [a, facts.data, services.data, services.error])
  const differences = counterDifferences(a.kpis, o?.counters ?? null)

  return (
    <div className="space-y-4">
      <Exports slug={slug} eventName={eventName} period={period} />

      <SectionTitle id="rep-report" title="Event report" hint={facts.data ? `Whole event, all time · read ${new Date(facts.data.calculatedAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}` : 'Whole event, all time'} />
      {differences.length > 0 && (
        <p role="note" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900">
          The Overview uses this event&apos;s running counters and this report counts the records. They differ now:{' '}
          {differences.map(d => `${d.label} ${num(d.overview)} on the Overview, ${num(d.counted)} counted`).join('; ')}. Refresh first; if it stays, the counters need reconciling.
        </p>
      )}
      {facts.error && <div className="space-y-2"><ErrorBanner>{facts.error}</ErrorBanner><button type="button" className={btnOutline} onClick={facts.reload}><RefreshCw className="size-3.5" aria-hidden />Retry</button></div>}
      {services.error && <div className="space-y-2"><ErrorBanner>Service and photo figures could not be loaded, so they show as Unavailable. {services.error}</ErrorBanner><button type="button" className={btnOutline} onClick={services.reload}><RefreshCw className="size-3.5" aria-hidden />Retry</button></div>}
      {sections
        ? <div className="columns-1 gap-4 lg:columns-2 [&>*]:mb-4 [&>*]:break-inside-avoid">{sections.map(s => <SectionCard key={s.key} s={s} />)}</div>
        : waiting && !facts.error && <CenterSpin />}

      <Daily slug={slug} a={a} period={period} onPeriod={setPeriod} />
    </div>
  )
}

// ─── The report ───────────────────────────────────────────────────────────────────────────────

const BASIS_TONE: Partial<Record<LineBasis, PillTone>> = { part_estimate: 'info', estimate: 'info', unsettled: 'warning' }

function valueOf(l: ReportLine): string {
  if (l.value === null) return 'Unavailable'
  if (typeof l.value === 'string') return l.value
  return l.unit === 'money' ? rupees(l.value) : l.unit === 'bytes' ? formatBytes(l.value) : l.unit === 'percent' ? `${l.value}%` : num(l.value)
}

function SectionCard({ s }: { s: ReportSection }) {
  return (
    <Card title={s.title} icon={ScrollText}>
      <dl className="divide-y divide-border">
        {s.lines.map(l => (
          <div key={l.metric} className="flex items-start justify-between gap-3 px-4 py-2">
            <dt className="min-w-0 text-[13px] text-foreground">
              <span className="break-words">{l.metric}</span>
              {BASIS_TONE[l.basis] && <StatusPill tone={BASIS_TONE[l.basis]!} className="ml-2 whitespace-nowrap">{BASIS_LABEL[l.basis]}</StatusPill>}
              {l.note && <span className="block text-[11.5px] leading-snug text-muted-foreground">{l.note}</span>}
            </dt>
            <dd className={cn('shrink-0 text-right text-[13px] font-semibold tabular-nums', l.value === null ? 'text-muted-foreground' : l.value === 'Restricted by admin' ? 'text-destructive' : 'text-foreground')}>{valueOf(l)}</dd>
          </div>
        ))}
      </dl>
    </Card>
  )
}

// ─── Daily figures ────────────────────────────────────────────────────────────────────────────

interface Period { preset: ReportPreset; from: string; to: string }
const PRESET_LABEL: Record<ReportPreset, string> = { '7d': '7 days', '30d': '30 days', '90d': '90 days', custom: 'Dates' }
const periodFilters = (p: Period): Record<string, string> =>
  p.preset === 'custom' ? { range: 'custom', from: p.from, to: p.to } : { range: p.preset }

/** The analytics' own 30 days, in the daily report's shape: no second read for the default period. */
function dailyFromAnalytics(a: EventAnalytics): DailyReport {
  const { registrationsByDay: reg, cancellationsByDay: can, checkInsByDay: chk, revenueByDay: rev } = a
  return {
    from: a.range.from, to: a.range.to, coverageSince: a.coverageSince, coveragePartial: a.coveragePartial,
    days: reg && can && chk && rev
      ? reg.map((p, i) => ({ date: p.date, confirmed: p.value, cancelled: can[i].value, checkedIn: chk[i].value, revenuePaise: rev[i].value }))
      : null,
  }
}

function Daily({ slug, a, period, onPeriod }: { slug: string; a: EventAnalytics; period: Period; onPeriod: (p: Period) => void }) {
  const [custom, setCustom] = useState(false)
  const [from, setFrom] = useState(a.range.from)
  const [to, setTo] = useState(a.range.to)
  const check = parseReportRange(k => ({ range: 'custom', from, to })[k] ?? null)
  const qs = new URLSearchParams({ part: 'daily', ...periodFilters(period) }).toString()
  return (
    <section className="space-y-3" aria-labelledby="rep-daily">
      <SectionTitle id="rep-daily" title="Daily figures" hint="by day, India time" />
      <div className="flex flex-wrap items-center gap-1.5">
        {(Object.keys(PRESET_LABEL) as ReportPreset[]).map(k => {
          const on = k === 'custom' ? custom : !custom && period.preset === k
          return (
            <button key={k} type="button" aria-pressed={on}
              onClick={() => { if (k === 'custom') { setCustom(true) } else { setCustom(false); onPeriod({ preset: k, from: '', to: '' }) } }}
              className={cn('rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition-colors', on ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground')}>
              {PRESET_LABEL[k]}
            </button>
          )
        })}
        {custom && (
          <span className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">From<input type="date" value={from} onChange={e => setFrom(e.target.value)} className={selectCls} /></label>
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">To<input type="date" value={to} onChange={e => setTo(e.target.value)} className={selectCls} /></label>
            <button type="button" className={btnOutline} disabled={!check.ok} onClick={() => onPeriod({ preset: 'custom', from, to })}>Show</button>
            {!check.ok && <span role="alert" className="text-[12px] text-destructive">{check.error}</span>}
          </span>
        )}
      </div>
      {period.preset === '30d' ? <DailyCharts d={dailyFromAnalytics(a)} /> : <LoadedDaily key={qs} url={`/api/admin/events/${encodeURIComponent(slug)}/reports?${qs}`} />}
    </section>
  )
}

function LoadedDaily({ url }: { url: string }) {
  const r = useLazy<DailyReport>(url, true)
  if (r.error) return <div className="space-y-2"><ErrorBanner>{r.error}</ErrorBanner><button type="button" className={btnOutline} onClick={r.reload}>Retry</button></div>
  return r.data ? <DailyCharts d={r.data} /> : <CenterSpin />
}

function DailyCharts({ d }: { d: DailyReport }) {
  if (d.days === null) return <Empty>The daily figures could not be read. Refresh to try again.</Empty>
  const days = d.days
  const chart = (title: string, pick: (p: (typeof days)[number]) => number, format: (n: number) => string = num) => {
    const total = days.reduce((n, p) => n + pick(p), 0)
    return (
      <Card title={title} icon={ChartColumn}>
        <div className="space-y-2 p-4">
          <p className="text-[13px] text-muted-foreground"><strong className="text-[18px] text-foreground tabular-nums">{format(total)}</strong> in this period</p>
          <Bars data={days.map(p => ({ label: dayLabel(p.date), value: pick(p) }))} format={format} label={`${title} by day: ${format(total)} in total`} />
        </div>
      </Card>
    )
  }
  return (
    <div className="space-y-3">
      <p className="text-[12.5px] text-muted-foreground">{periodText(d)}</p>
      {days.length === 0 ? <Empty>Daily figures were not being recorded in this period.</Empty> : (
        <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
          {chart('Confirmed registrations', p => p.confirmed)}
          {chart('Check-ins', p => p.checkedIn)}
          {chart('Confirmed ticket revenue', p => p.revenuePaise, rupees)}
          {chart('Cancellations', p => p.cancelled)}
        </div>
      )}
    </div>
  )
}

// ─── Exports ──────────────────────────────────────────────────────────────────────────────────

const EXPORTS: { dataset: ExportDataset; what: string }[] = [
  { dataset: 'summary', what: 'Every figure in the event report, with its basis and source' },
  { dataset: 'daily', what: 'Confirmed registrations, cancellations, check-ins and revenue by day' },
  { dataset: 'payments', what: 'This event’s payment attempts, without attendee details' },
  { dataset: 'refunds', what: 'This event’s refund ledger, without attendee details' },
]

function Exports({ slug, eventName, period }: { slug: string; eventName: string; period: Period }) {
  const [open, setOpen] = useState<ExportDataset | 'attendees' | null>(null)
  const close = () => setOpen(null)
  const row = (key: ExportDataset | 'attendees', title: string, what: string) => (
    <li key={key} className="flex items-center justify-between gap-3 px-4 py-2.5">
      <div className="min-w-0"><p className="text-[13px] font-medium text-foreground">{title}</p><p className="text-[12px] text-muted-foreground">{what}</p></div>
      <button type="button" className={cn(btnOutline, 'shrink-0')} aria-label={`Export ${title.toLowerCase()}`} onClick={() => setOpen(key)}><Download className="size-3.5" aria-hidden />Export</button>
    </li>
  )
  return (
    <Card title="Export this event" icon={FileSpreadsheet}>
      <ul className="divide-y divide-border">
        {EXPORTS.map(e => row(e.dataset, DATASET_LABEL[e.dataset], e.what))}
        {row('attendees', 'Attendee list', 'Contact details are masked unless you choose otherwise')}
      </ul>
      <p className="border-t border-border px-4 py-2.5 text-[12px] text-muted-foreground">CSV or Excel. Each export needs a reason and is recorded before the file is released.</p>
      {open === 'attendees' && <AttendeeExportDialog slug={slug} eventName={eventName} filters={NO_ATTENDEE_FILTERS} onClose={close} />}
      {open && open !== 'attendees' && <ReportExportDialog slug={slug} eventName={eventName} dataset={open} period={period} onClose={close} />}
    </Card>
  )
}

function ReportExportDialog({ slug, eventName, dataset, period, onClose }: { slug: string; eventName: string; dataset: ExportDataset; period: Period; onClose: () => void }) {
  const [format, setFormat] = useState<'csv' | 'xlsx'>('xlsx')
  const [f, setF] = useState<Record<string, string>>(dataset === 'daily' ? periodFilters(period) : {})
  const [done, setDone] = useState<string | null>(null)
  const set = (k: string, v: string) => setF(x => ({ ...x, [k]: v }))
  const parsed = parseExportRequest(dataset, k => f[k] || null)
  const words = parsed.ok ? describeFilters(parsed.req) : null
  if (done) {
    return (
      <Dialog open onClose={onClose} title="Export ready" size="sm" footer={<div className="flex justify-end"><button type="button" className={btnOutline} onClick={onClose}>Close</button></div>}>
        <p className="text-[13px] text-muted-foreground">{done}</p>
      </Dialog>
    )
  }
  const submit = async (reason: string): Promise<string | null> => {
    if (!parsed.ok) return parsed.error
    try {
      const res = await fetch(`/api/admin/events/${encodeURIComponent(slug)}/reports/export`, {
        method: 'POST', cache: 'no-store',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
        body: JSON.stringify({ dataset, format, reason, filters: f }),
      })
      if (!res.ok) { const b = await res.json().catch(() => null) as { error?: string } | null; return b?.error ?? `Export failed (${res.status})` }
      const { name, rows, truncated } = await saveResponse(res, `${slug}-${dataset}.${format}`)
      setDone(`${rows === null ? 'The file' : `${num(rows)} row(s)`} downloaded as ${name} (${words}).${truncated ? ' The export limit was reached, so the file is not complete; choose a shorter period for the rest.' : ''} The export was recorded.`)
      return null
    } catch { return 'Network error — please try again.' }
  }
  return (
    <ReasonDialog title={`Export ${DATASET_LABEL[dataset].toLowerCase()}`} action="Export" busyLabel="Preparing…" placeholder="e.g. Monthly review with the organizer"
      note={`Exports ${eventName}. The export, its filters and its row count are recorded with your account and this reason.`}
      onClose={onClose} onSubmit={submit}>
      <div className="space-y-3">
        <fieldset className="flex flex-wrap gap-4">
          <legend className="mb-1 text-[12.5px] font-medium text-foreground">Format</legend>
          {(['xlsx', 'csv'] as const).map(v => (
            <label key={v} className="flex items-center gap-2 text-[13px]"><input type="radio" name="report-fmt" checked={format === v} onChange={() => setFormat(v)} />{v === 'csv' ? 'CSV' : 'Excel (XLSX)'}</label>
          ))}
        </fieldset>
        {(dataset === 'payments' || dataset === 'refunds') && (
          <div className="flex flex-wrap gap-2">
            <select aria-label="Status" className={selectCls} value={f.status ?? ''} onChange={e => set('status', e.target.value)}>
              <option value="">All statuses</option>
              {(dataset === 'payments' ? PAYMENT_FILTERS : REFUND_FILTERS).map(s => <option key={s} value={s}>{(dataset === 'payments' ? PAYMENT_FILTER_LABEL : REFUND_FILTER_LABEL)[s]}</option>)}
            </select>
            {dataset === 'payments' && (
              <select aria-label="Gateway" className={selectCls} value={f.provider ?? ''} onChange={e => set('provider', e.target.value)}>
                <option value="">All gateways</option><option value="razorpay">Razorpay</option><option value="cashfree">Cashfree</option>
              </select>
            )}
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">From<input type="date" value={f.from ?? ''} onChange={e => set('from', e.target.value)} className={selectCls} /></label>
            <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">To<input type="date" value={f.to ?? ''} onChange={e => set('to', e.target.value)} className={selectCls} /></label>
          </div>
        )}
        {parsed.ok
          ? <p className="text-[12.5px] text-muted-foreground"><span className="font-medium text-foreground">Included:</span> {words}{dataset === 'daily' && '. Change the period under Daily figures'}</p>
          : <p role="alert" className="text-[12.5px] text-destructive">{parsed.error}</p>}
      </div>
    </ReasonDialog>
  )
}
