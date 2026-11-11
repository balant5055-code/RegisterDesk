'use client'

// P2.1E · Release Management — the Super Admin's view of settlement release: what the release job would release now
// (the job's own preview), its runs (their own audit records), the per-row release records (written with the wallet
// move) and the attempts it could not complete. READ-ONLY: running a release stays the existing, audited workflow in
// the Finance Console (Release Engine). A failed read shows why and no figure — never ₹0, never an empty list.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { RefreshCw, Rocket, Lock } from 'lucide-react'
import { AdminToolbar, ErrorBanner, FilterTabs, LoadMoreButton, StatusPill, type PillTone } from '@/components/admin'
import { MetricTile, StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { SettlementDetailDrawer } from '@/components/admin/finance-operations/SettlementDetailDrawer'
import { ATTEMPT_LABEL, CODE_LABEL, RUN_STATUS_LABEL, SIMULATED_LABEL, type AttemptClass, type RunStatus, type SimulatedOutcome } from '@/lib/settlements/releaseManagementRules'
import type { ReleaseManagementResponse } from '@/app/api/admin/finance/release-management/route'
import type { Overview, PreviewPage, RunRow, ReleaseRecordRow, AttemptRow } from '@/lib/settlements/releaseManagement'
import { ROUTES } from '@/config/navigation'

async function authed(url: string): Promise<Response> {
  const user = getAuth().currentUser
  const token = user ? await user.getIdToken() : ''
  return fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
}
async function getView(qs: string): Promise<{ ok: true; body: ReleaseManagementResponse } | { ok: false; error: string }> {
  try {
    const res = await authed(`/api/admin/finance/release-management?${qs}`)
    const body = await res.json().catch(() => ({})) as ReleaseManagementResponse & { error?: string }
    return res.ok ? { ok: true, body } : { ok: false, error: body.error ?? `HTTP ${res.status}` }
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error' } }
}

type Tab = 'overview' | 'preview' | 'runs' | 'releases' | 'attempts'
const TABS: { value: Tab; label: string }[] = [
  { value: 'overview', label: 'Overview' }, { value: 'preview', label: 'Release preview' }, { value: 'runs', label: 'Runs' },
  { value: 'releases', label: 'Release records' }, { value: 'attempts', label: 'Failed attempts' },
]
const CLASS_LABEL: Record<string, { label: string; tone: PillTone }> = {
  eligible: { label: 'Eligible', tone: 'success' }, awaiting_approval: { label: 'Withheld — awaiting approval', tone: 'warning' },
  integrity: { label: 'Withheld — integrity review', tone: 'warning' }, dispute_held: { label: 'Withheld — payment dispute', tone: 'warning' },
}
const RUN_TONE: Record<RunStatus, PillTone> = { released: 'success', partial: 'warning', refused: 'danger', stopped_early: 'warning', nothing_released: 'neutral', unknown: 'danger' }
const ATTEMPT_TONE: Record<AttemptClass, PillTone> = { open_refused: 'danger', open_error: 'danger', open_but_released: 'info', resolved_released: 'success', resolved_other: 'neutral' }
const SIM_TONE: Record<SimulatedOutcome, PillTone> = { covered: 'success', insufficient: 'danger', no_wallet: 'danger', invalid_amount: 'danger', clawback_limit: 'danger', balance_unknown: 'warning', withheld: 'neutral' }
const money = (v: number | null | undefined) => (typeof v === 'number' ? fullINR(v) : <span className="text-muted-foreground" title="Not recorded or not readable — not zero">—</span>)
const when = (v: string | null | undefined) => (v ? istTime(v) : '—')

export default function ReleaseManagementPage() {
  const [tab, setTab] = useState<Tab>('overview')
  const [open, setOpen] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  return (
    <div className="space-y-5">
      <AdminToolbar
        title="Release Management" icon={Rocket}
        description="What the settlement release job would release, its runs, the release records and the attempts it could not complete. Read-only."
        actions={
          <button type="button" onClick={() => setNonce(n => n + 1)} className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted">
            <RefreshCw className="size-3.5" aria-hidden /> Refresh
          </button>
        }
      />
      <ActionPanel />
      <FilterTabs options={TABS} value={tab} scrollable aria-label="Release management sections" onChange={v => setTab(v as Tab)} />
      {tab === 'overview' && <OverviewView key={`o${nonce}`} onOpen={setOpen} />}
      {tab === 'preview' && <PreviewView key={`p${nonce}`} onOpen={setOpen} />}
      {tab === 'runs' && <RunsView key={`r${nonce}`} />}
      {tab === 'releases' && <ReleasesView key={`l${nonce}`} onOpen={setOpen} />}
      {tab === 'attempts' && <AttemptsView key={`a${nonce}`} onOpen={setOpen} />}
      <p className="text-[12px] text-muted-foreground">
        Every settlement is in the <Link href={ROUTES.ADMIN_SETTLEMENT_QUEUE} className="text-primary hover:underline">Settlement Queue</Link>; holds in <Link href={ROUTES.ADMIN_HOLDS_LIABILITIES} className="text-primary hover:underline">Holds &amp; Liabilities</Link>; the platform overview in <Link href={ROUTES.ADMIN_FINANCE_OPERATIONS} className="text-primary hover:underline">Financial Operations</Link>.
      </p>
      {open && <SettlementDetailDrawer ptxId={open} onClose={() => setOpen(null)} />}
    </div>
  )
}

/** The release ACTION stays the existing, audited workflow — documented here, never re-implemented. */
function ActionPanel() {
  return (
    <section aria-label="Release action" className="rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-3xl">
          <p className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground"><Lock className="size-3.5" aria-hidden /> Running a release is not available on this page</p>
          <p className="mt-1 text-[12.5px] text-muted-foreground">
            Releases run through the existing workflow only — the hourly scheduled job, or a Super Admin manual run with a recorded reason in the
            {' '}<Link href={ROUTES.ADMIN_FINANCE} className="font-medium text-primary hover:underline">Finance Console</Link> (Release Engine tab).
            Both use the same release job: each settlement is re-read and every hold re-checked in its own transaction, released at most once, and the
            wallet move and its release record commit together. A run is never retried automatically from here.
          </p>
        </div>
        <button type="button" disabled aria-disabled="true" title="Use the Finance Console › Release Engine (the existing audited workflow)"
          className="h-9 shrink-0 cursor-not-allowed rounded-lg border border-border bg-muted px-3 text-[13px] font-medium text-muted-foreground">
          Run release — disabled here
        </button>
      </div>
    </section>
  )
}

type Load<T> = { status: 'loading' } | { status: 'ok'; data: T } | { status: 'error'; error: string }
const Failed = ({ what, error }: { what: string; error: string }) => <ErrorBanner>{what} could not be loaded ({error}). Nothing is shown rather than a wrong or empty result — refresh to try again.</ErrorBanner>
const Skeleton = () => <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Loading">{[0, 1, 2].map(i => <div key={i} className="h-28 animate-pulse rounded-xl bg-muted" />)}</div>

function OverviewView({ onOpen }: { onOpen: (id: string) => void }) {
  const [s, setS] = useState<Load<Overview>>({ status: 'loading' })
  useEffect(() => {
    let alive = true
    void getView('view=overview').then(r => { if (alive) setS(r.ok && r.body.view === 'overview' ? { status: 'ok', data: r.body.overview } : { status: 'error', error: r.ok ? 'unexpected response' : r.error }) })
    return () => { alive = false }
  }, [])
  if (s.status === 'loading') return <Skeleton />
  if (s.status === 'error') return <Failed what="The release overview" error={s.error} />
  const o = s.data
  const sr = o.scheduledRun, ls = o.latestSuccessfulRun, cfg = o.settlements
  return (
    <div className="space-y-4">
      <p className="text-[12.5px] text-muted-foreground">Calculated {istTime(o.calculatedAt)} · each figure carries its own state and source.
        {cfg.state === 'ok' && <> Hold {cfg.holdHours} h · up to {cfg.maximumSettlementsPerRun} per run · automatic release {cfg.autoRelease ? 'on' : <strong className="text-amber-700 dark:text-amber-300">off</strong>}{!cfg.enabled ? ' · settlements DISABLED' : ''}{cfg.frozen ? ' · settlements FROZEN' : ''}.</>}
        {cfg.state === 'failed' && <> The settlement settings could not be read.</>}
      </p>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        <MetricTile letter="1" label="Eligible for release now" m={o.eligible}>
          {o.eligible.withheld && <p>Withheld by the job: {o.eligible.withheld.awaitingApproval} awaiting approval · {o.eligible.withheld.integrity} integrity · {o.eligible.withheld.disputeHeld} dispute.</p>}
        </MetricTile>
        <MetricTile letter="2" label="Pending release (not yet released)" m={o.pendingRelease}><p>Includes rows still inside the hold period.</p></MetricTile>
        <MetricTile letter="3" label="Held — not released while held" m={o.held} />
        <MetricTile letter="4" label="Released (all time)" m={o.released}><p>From the release records — each written with its wallet move.</p></MetricTile>
        <MetricTile letter="5" label="Debt recovered at release (all time)" m={o.recoveredDebt}><p>The part of the releases that paid clawback debt — not credited to the organizer.</p></MetricTile>
        <MetricTile letter="6" label="Failed or unresolved releases" m={o.failures}><p>Open release-attempt records — rows the job tried and could not release.</p></MetricTile>
      </div>
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <section aria-label="Latest scheduled run" className="rounded-xl border border-border bg-card p-4 text-[12.5px]">
          <h3 className="mb-1 text-[13px] font-semibold text-foreground">Latest scheduled (hourly) run</h3>
          {sr.state === 'failed' ? <p className="text-rose-700 dark:text-rose-300">Could not be read ({sr.error}).</p>
            : sr.state === 'none' ? <p className="text-muted-foreground">No scheduled run has been recorded.</p>
            : <dl className="space-y-0.5 text-muted-foreground">
                <div>Last run {when(sr.lastRunAt)} — <strong className="text-foreground">{sr.lastState ?? 'unknown'}</strong></div>
                <div>Released in that run: {sr.lastProcessed ?? '—'} · {money(sr.lastReleasedAmountPaise)}</div>
                <div>Last run that released: {when(sr.lastReleasedAt)}</div>
                {sr.oldestOverdueMs !== null && <div>Oldest releasable settlement overdue by {Math.round(sr.oldestOverdueMs / 3_600_000)} h</div>}
              </dl>}
        </section>
        <section aria-label="Latest successful run" className="rounded-xl border border-border bg-card p-4 text-[12.5px]">
          <h3 className="mb-1 text-[13px] font-semibold text-foreground">Latest run that released something</h3>
          {ls.state === 'failed' ? <p className="text-rose-700 dark:text-rose-300">Could not be read ({ls.error}).</p>
            : ls.state === 'none_in_window' ? <p className="text-muted-foreground">None among the latest {ls.window} recorded runs.</p>
            : <dl className="space-y-0.5 text-muted-foreground">
                <div>{ls.run.kind === 'manual' ? 'Manual' : 'Scheduled'} · recorded {when(ls.run.completedAt)} · {ls.run.operator.system ? 'system' : ls.run.operator.uid ?? '—'}</div>
                <div>Released {ls.run.report.released ?? '—'} · {money(ls.run.report.amountPaise)} (the run’s own report)</div>
              </dl>}
        </section>
      </div>
      <section aria-label="Latest release records" className="rounded-xl border border-border bg-card p-4">
        <h3 className="mb-2 text-[13px] font-semibold text-foreground">Latest release activity</h3>
        {o.latestReleases.state === 'failed' ? <p className="text-[12.5px] text-rose-700 dark:text-rose-300">Could not be read ({o.latestReleases.error}).</p>
          : o.latestReleases.rows.length === 0 ? <p className="text-[12.5px] text-muted-foreground">No release has been recorded.</p>
          : <ReleaseList rows={o.latestReleases.rows} onOpen={onOpen} />}
      </section>
    </div>
  )
}

function usePaged<T>(qs: string) {
  const [rows, setRows] = useState<T[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [state, setState] = useState<{ loading: boolean; error: string | null; loaded: boolean }>({ loading: true, error: null, loaded: false })
  const fetchPage = useCallback((cursor: string | null) => getView(`${qs}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), [qs])
  useEffect(() => {
    let alive = true
    void fetchPage(null).then(r => {
      if (!alive) return
      if (r.ok && 'rows' in r.body) { setRows(r.body.rows as T[]); setNext(r.body.nextCursor); setState({ loading: false, error: null, loaded: true }) }
      else { setRows([]); setNext(null); setState({ loading: false, error: r.ok ? 'unexpected response' : r.error, loaded: false }) }
    })
    return () => { alive = false }
  }, [fetchPage])
  async function more() {
    if (!next) return
    setState(s => ({ ...s, loading: true }))
    const r = await fetchPage(next)
    if (r.ok && 'rows' in r.body) { setRows(p => [...p, ...(r.body as unknown as { rows: T[] }).rows]); setNext((r.body as unknown as { nextCursor: string | null }).nextCursor); setState({ loading: false, error: null, loaded: true }) }
    else setState(s => ({ ...s, loading: false, error: `The next page could not be loaded (${r.ok ? 'unexpected response' : r.error}). The rows above are unchanged.` }))
  }
  return { rows, next, more, ...state }
}

function PagedFrame<T>({ p, what, empty, children }: { p: ReturnType<typeof usePaged<T>>; what: string; empty: string; children: React.ReactNode }) {
  if (p.loading && !p.loaded) return <Skeleton />
  if (!p.loaded && p.error) return <Failed what={what} error={p.error} />
  return (
    <div className="space-y-3">
      {p.rows.length === 0 ? <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">{empty}</p> : children}
      {p.error && p.loaded && <p className="text-[12.5px] text-rose-700 dark:text-rose-300">{p.error}</p>}
      {p.next && <LoadMoreButton onClick={() => void p.more()} loading={p.loading} />}
      {!p.next && p.rows.length > 0 && <p className="text-center text-[12px] text-muted-foreground">End of the list — {p.rows.length} shown.</p>}
    </div>
  )
}

function PreviewView({ onOpen }: { onOpen: (id: string) => void }) {
  const [filter, setFilter] = useState<'all' | 'eligible' | 'withheld'>('all')
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; page: PreviewPage; rows: PreviewPage['rows'] }>({ status: 'loading' })
  const [moreLoading, setMoreLoading] = useState(false)
  useEffect(() => {
    let alive = true
    void getView(`view=preview&filter=${filter}`).then(r => {
      if (!alive) return
      setS(r.ok && r.body.view === 'preview' ? { status: 'ok', page: r.body.preview, rows: r.body.preview.rows } : { status: 'error', error: r.ok ? 'unexpected response' : r.error })
    })
    return () => { alive = false }
  }, [filter])
  async function more() {
    if (s.status !== 'ok' || !s.page.nextCursor) return
    setMoreLoading(true)
    const r = await getView(`view=preview&filter=${filter}&cursor=${encodeURIComponent(s.page.nextCursor)}`)
    if (r.ok && r.body.view === 'preview') { const page = r.body.preview; setS(prev => prev.status === 'ok' ? { status: 'ok', page, rows: [...prev.rows, ...page.rows] } : prev) }
    setMoreLoading(false)
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-[12.5px] text-muted-foreground">The release job’s own preview: its query, its order (oldest payment first) and its rules, evaluated now. The amount is what the job would move out of the organizer’s pending balance for each row; any open clawback debt is recovered from it first.</p>
        <FilterTabs options={[{ value: 'all', label: 'All' }, { value: 'eligible', label: 'Eligible' }, { value: 'withheld', label: 'Withheld' }]} value={filter} aria-label="Preview rows" onChange={v => setFilter(v as typeof filter)} />
      </div>
      {s.status === 'loading' && <Skeleton />}
      {s.status === 'error' && <Failed what="The release preview" error={s.error} />}
      {s.status === 'ok' && (
        <>
          <div className="flex flex-wrap gap-2 text-[12px]">
            {Object.entries(s.page.counts).map(([k, c]) => <span key={k} className="rounded-lg border border-border bg-card px-2.5 py-1.5"><StatusPill tone={CLASS_LABEL[k].tone}>{CLASS_LABEL[k].label}</StatusPill> <span className="ml-1 tabular-nums">{c.rows} · {fullINR(c.amountPaise)}</span></span>)}
          </div>
          <p className="text-[12px] text-muted-foreground">Paid at or before {istTime(s.page.cutoff)}{s.page.holdHours !== null ? ` (hold ${s.page.holdHours} h)` : ''} · calculated {istTime(s.page.calculatedAt)} · {s.page.complete ? 'every matching settlement evaluated' : <strong className="text-amber-700 dark:text-amber-300">only the oldest {s.page.scanCap.toLocaleString('en-IN')} evaluated — the counts are lower bounds</strong>}. Held settlements are not in the job’s query — see Holds &amp; Liabilities.</p>
          {s.page.contextIssue && <p className="text-[12px] text-amber-800 dark:text-amber-300">{s.page.contextIssue}.</p>}
          <section aria-label="Indicative balance check" className="rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-[12.5px] text-sky-950 dark:border-sky-800 dark:bg-sky-900/20 dark:text-sky-100">
            <p className="flex flex-wrap items-center gap-2 font-semibold">Indicative balance check — not a guarantee <StatePill state={s.page.simulation.state} /></p>
            <p className="mt-0.5">The release job takes these rows oldest first and each release uses up part of the organizer’s pending balance, so a later row can be refused even when it alone would fit. This walks the rows in that order against each organizer’s pending balance as read now. Nothing is reserved or changed; any credit, refund, payout or run before the real release changes the outcome, and the job re-checks everything itself.
              {s.page.simulation.perRunLimit !== null ? ` It releases at most ${s.page.simulation.perRunLimit} rows per run within a time limit — later rows are taken by later runs.` : ''}</p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {(Object.entries(s.page.simulation.counts) as Array<[SimulatedOutcome, { rows: number; amountPaise: number }]>).filter(([k, c]) => c.rows > 0 || k === 'covered' || k === 'insufficient').map(([k, c]) => (
                <span key={k} className="rounded-lg border border-sky-200 bg-white/70 px-2 py-1 dark:border-sky-800 dark:bg-transparent"><StatusPill tone={SIM_TONE[k]}>{SIMULATED_LABEL[k]}</StatusPill> <span className="ml-1 tabular-nums">{c.rows} · {fullINR(c.amountPaise)}</span></span>
              ))}
            </div>
            {s.page.simulation.issues.length > 0 && <ul className="mt-1.5 list-disc pl-4 text-[12px]">{s.page.simulation.issues.map(i => <li key={i}>{i}</li>)}</ul>}
          </section>
          {s.rows.length === 0 ? <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">No settlement is due for release{filter !== 'all' ? ' in this view' : ''}.</p> : (
            <ul className="space-y-1.5">
              {s.rows.map(r => (
                <li key={r.id} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <button type="button" onClick={() => onOpen(r.id)} aria-label={`Open settlement ${r.id}`} className="inline-flex min-h-[28px] items-center break-all text-left font-mono text-[12px] text-primary hover:underline">{r.id}</button>
                    <span className="flex items-center gap-2"><StatusPill tone={CLASS_LABEL[r.classification].tone}>{CLASS_LABEL[r.classification].label}</StatusPill><strong className="tabular-nums">{fullINR(r.amountPaise)}</strong></span>
                  </div>
                  <p className="text-muted-foreground">organizer {r.organizerUid ?? '—'} · paid {when(r.paidAt)} · net {money(r.netPaise)}{r.decisionReason ? ` · ${r.decisionReason.replace(/_/g, ' ')}` : ''}</p>
                  {r.simulation.outcome !== 'withheld' && (
                    <p className="flex flex-wrap items-center gap-1.5">
                      <StatusPill tone={SIM_TONE[r.simulation.outcome]}>{SIMULATED_LABEL[r.simulation.outcome]}</StatusPill>
                      {r.simulation.remainingBeforePaise !== null && <span className="tabular-nums text-muted-foreground">balance before {fullINR(r.simulation.remainingBeforePaise)}{r.simulation.outcome === 'covered' && r.simulation.remainingAfterPaise !== null ? ` → after ${fullINR(r.simulation.remainingAfterPaise)}` : ''} (indicative)</span>}
                    </p>
                  )}
                  {r.organizer && <p className="text-muted-foreground">Organizer now: pending {money(r.organizer.pendingPaise)} · open clawback debt {r.organizer.capped ? 'over 200 records — the job refuses (CLAWBACK_SET_TOO_LARGE)' : money(r.organizer.openClawbackPaise)}</p>}
                  {r.flags.map(f => <p key={f} className="text-amber-800 dark:text-amber-300">{f}</p>)}
                </li>
              ))}
            </ul>
          )}
          {s.page.nextCursor && <LoadMoreButton onClick={() => void more()} loading={moreLoading} />}
        </>
      )}
    </div>
  )
}

function RunsView() {
  const [kind, setKind] = useState<'all' | 'manual' | 'automatic'>('all')
  const p = usePaged<RunRow>(`view=runs&kind=${kind}`)
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-[12.5px] text-muted-foreground">Each run’s own audit record. Manual runs are always recorded; scheduled runs only when they released or refused something (an idle hour is in the overview’s latest scheduled run). A run’s report is its own claim — the release records are the per-settlement evidence.</p>
        <FilterTabs options={[{ value: 'all', label: 'All runs' }, { value: 'manual', label: 'Manual' }, { value: 'automatic', label: 'Scheduled' }]} value={kind} aria-label="Run kind" onChange={v => setKind(v as typeof kind)} />
      </div>
      <PagedFrame p={p} what="The release runs" empty="No release run has been recorded.">
        <ul className="space-y-1.5">
          {p.rows.map(r => (
            <li key={r.id} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span className="min-w-0"><span className="font-semibold text-foreground">{r.kind === 'manual' ? 'Manual run' : 'Scheduled run'}</span> <span className="font-mono text-[11.5px] text-muted-foreground">{r.id}</span></span>
                <StatusPill tone={RUN_TONE[r.status]}>{RUN_STATUS_LABEL[r.status]}</StatusPill>
              </div>
              <p className="text-muted-foreground">Recorded {when(r.completedAt)} · {r.operator.system ? 'system (scheduled job)' : `operator ${r.operator.uid ?? '—'}`}{r.reason ? ` · “${r.reason}”` : ''}</p>
              <p className="tabular-nums text-foreground">Released {r.report.released ?? '—'} · {money(r.report.amountPaise)} · tried and not released {r.report.skipped ?? '—'}</p>
              {r.issues.map(i => <p key={i} className="text-amber-800 dark:text-amber-300">{i}</p>)}
              <p className="text-[11.5px] text-muted-foreground">Not recorded for a run: {r.notRecorded.join(', ')}.</p>
            </li>
          ))}
        </ul>
      </PagedFrame>
    </div>
  )
}

function ReleaseList({ rows, onOpen }: { rows: ReleaseRecordRow[]; onOpen: (id: string) => void }) {
  return (
    <ul className="space-y-1.5">
      {rows.map(r => (
        <li key={r.id} className="rounded-lg border border-border/70 px-3 py-2 text-[12.5px]">
          <div className="flex flex-wrap items-start justify-between gap-2">
            {r.transactionId ? <button type="button" onClick={() => onOpen(r.transactionId!)} aria-label={`Open settlement ${r.transactionId}`} className="inline-flex min-h-[28px] items-center break-all text-left font-mono text-[12px] text-primary hover:underline">{r.transactionId}</button> : <span className="text-muted-foreground">No ledger row named</span>}
            <strong className="tabular-nums">{money(r.amountPaise)}</strong>
          </div>
          <p className="text-muted-foreground">Released {when(r.releasedAt)} · held {r.daysHeld ?? '—'} days · credited {money(r.creditedAvailablePaise)} · debt recovered {money(r.recoveredClawbackPaise)} · record <span className="font-mono">{r.id}</span></p>
          <p className={r.ledgerCheck === 'consistent' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300'}>
            {r.ledgerCheck === 'consistent' ? 'Wallet credit evidence: this record was written in the same transaction as the wallet move; the ledger row is released.' : r.ledgerCheck === 'unverified' ? 'The ledger row could not be checked.' : r.issues.find(i => /ledger/i.test(i)) ?? 'The ledger row does not confirm this release.'}
          </p>
          {r.issues.filter(i => !/ledger row/i.test(i)).map(i => <p key={i} className="text-amber-800 dark:text-amber-300">{i}</p>)}
        </li>
      ))}
    </ul>
  )
}

function ReleasesView({ onOpen }: { onOpen: (id: string) => void }) {
  const p = usePaged<ReleaseRecordRow>('view=releases')
  return (
    <div className="space-y-3">
      <p className="max-w-3xl text-[12.5px] text-muted-foreground">One record per released settlement, newest first. A record exists only when the release committed: it is written in the same transaction as the move from pending to available (and any clawback recovery). Deleting an event or organizer removes its records.</p>
      <PagedFrame p={p} what="The release records" empty="No release has been recorded."><ReleaseList rows={p.rows} onOpen={onOpen} /></PagedFrame>
    </div>
  )
}

function AttemptsView({ onOpen }: { onOpen: (id: string) => void }) {
  const [status, setStatus] = useState<'open' | 'resolved' | 'all'>('open')
  const p = usePaged<AttemptRow>(`view=attempts&status=${status}`)
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-[12.5px] text-muted-foreground">Settlements the release job tried and could not release — recorded after the attempt’s final outcome. An attempt is not a release; a later release resolves the record. Nothing is retried from here.</p>
        <FilterTabs options={[{ value: 'open', label: 'Open' }, { value: 'resolved', label: 'Resolved' }, { value: 'all', label: 'All' }]} value={status} aria-label="Attempt status" onChange={v => setStatus(v as typeof status)} />
      </div>
      <PagedFrame p={p} what="The release attempts" empty={status === 'open' ? 'No open release failure.' : 'No release attempt has been recorded.'}>
        <ul className="space-y-1.5">
          {p.rows.map(r => (
            <li key={r.id} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <button type="button" onClick={() => onOpen(r.id)} aria-label={`Open settlement ${r.id}`} className="inline-flex min-h-[28px] items-center break-all text-left font-mono text-[12px] text-primary hover:underline">{r.id}</button>
                <StatusPill tone={ATTEMPT_TONE[r.classification]}>{ATTEMPT_LABEL[r.classification]}</StatusPill>
              </div>
              <p className="text-muted-foreground">{r.lastCode ? CODE_LABEL[r.lastCode] ?? r.lastCode : '—'} · {r.attempts ?? '—'} attempt(s) · first {when(r.firstAttemptAt)} · last {when(r.lastAttemptAt)}</p>
              {r.lastDetail && <p className="text-muted-foreground">Pending balance {money(r.lastDetail.pendingPaise)} against an amount of {money(r.lastDetail.amountPaise)} at the last attempt</p>}
              {Object.keys(r.codeCounts).length > 1 && <p className="text-muted-foreground">History: {Object.entries(r.codeCounts).map(([c, n]) => `${CODE_LABEL[c] ?? c} ×${n}`).join(' · ')}</p>}
              <p className="text-muted-foreground">Settlement now: {r.ledger === 'missing' ? 'the ledger row no longer exists' : r.ledger === 'unverified' ? 'could not be read' : `${r.ledger.releaseStatus ?? '—'} · amount ${money(r.ledger.amountPaise)}`}{r.resolvedByReleaseId ? ` · released by record ${r.resolvedByReleaseId} (${when(r.resolvedAt)})` : ''}</p>
            </li>
          ))}
        </ul>
      </PagedFrame>
    </div>
  )
}
