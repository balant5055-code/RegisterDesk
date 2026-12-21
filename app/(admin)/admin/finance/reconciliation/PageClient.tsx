'use client'

// P2.1G · Financial Reconciliation — compares the authoritative financial records with each other (payments,
// settlements and releases, payouts, refunds, organizer wallets, holds and liabilities) and lists every exception.
// READ-ONLY: nothing is repaired from here. Each category states its own result (match, mismatch, pending, incomplete,
// unavailable, failed, potential duplicate) with its rule, its source and when it was calculated; categories are
// never added together. Exports are the shared Financial exports panel.

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { GitCompareArrows, RefreshCw } from 'lucide-react'
import { AdminToolbar, ErrorBanner, FilterTabs, LoadMoreButton, StatusPill, type PillTone } from '@/components/admin'
import { fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import FinancialExports from '@/components/admin/finance-operations/FinancialExports'
import { DomainQueuesView, CasesView, CaseDrawer, TrackButton, CASE_TONE } from '@/components/admin/finance-operations/ExceptionInbox'
import { CASE_STATUS_LABEL, type CaseStatus } from '@/lib/finance/exceptions/caseRules'
import { GROUPS, GROUP_LABEL, SEVERITIES, type CategoryResult, type Group, type ReconException, type ReconState, type Severity } from '@/lib/finance/reconciliation/reconRules'
import type { ReconciliationResponse } from '@/app/api/admin/finance/reconciliation/route'
import { ROUTES } from '@/config/navigation'

type Fetched = { ok: true; body: ReconciliationResponse } | { ok: false; error: string }
async function getView(qs: string): Promise<Fetched> {
  try {
    const user = getAuth().currentUser
    const res = await fetch(`/api/admin/finance/reconciliation?${qs}`, { headers: { authorization: `Bearer ${user ? await user.getIdToken() : ''}` }, cache: 'no-store' })
    const body = await res.json().catch(() => ({})) as ReconciliationResponse & { error?: string }
    return res.ok ? { ok: true, body } : { ok: false, error: body.error ?? `HTTP ${res.status}` }
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error' } }
}

const STATE: Record<ReconState, { label: string; tone: PillTone }> = {
  exact: { label: 'Exact', tone: 'success' }, match: { label: 'Match', tone: 'success' }, mismatch: { label: 'Mismatch', tone: 'danger' },
  pending: { label: 'Pending', tone: 'info' }, incomplete: { label: 'Incomplete', tone: 'warning' }, unavailable: { label: 'Unavailable', tone: 'neutral' },
  failed: { label: 'Failed', tone: 'danger' }, potential_duplicate: { label: 'Potential duplicate', tone: 'warning' },
}
const SEV_TONE: Record<Severity, PillTone> = { high: 'danger', medium: 'warning', low: 'neutral', info: 'info' }
const RANGES = [{ value: '7d', label: 'Last 7 days' }, { value: '30d', label: 'Last 30 days' }, { value: 'month', label: 'This month' }, { value: 'all', label: 'All time' }]
const money = (v: number | null) => (v === null ? <span className="text-muted-foreground" title="Not reliable for this category — not zero">—</span> : fullINR(v))
const MONO = 'break-all font-mono text-[11.5px]'

async function getCaseRefs(refs: string[]): Promise<Record<string, { caseId: string; status: CaseStatus }> | null> {
  try {
    const user = getAuth().currentUser
    const res = await fetch(`/api/admin/finance/exception-cases?view=refs&source=reconciliation&refs=${encodeURIComponent(refs.slice(0, 100).join(','))}`, { headers: { authorization: `Bearer ${user ? await user.getIdToken() : ''}` }, cache: 'no-store' })
    return res.ok ? ((await res.json()) as { cases: Record<string, { caseId: string; status: CaseStatus }> }).cases : null
  } catch { return null }
}

type Tab = 'summary' | 'exceptions' | 'queues' | 'cases' | 'exports'

export default function ReconciliationPage({ initialEvent = null }: { initialEvent?: string | null } = {}) {
  const [tab, setTab] = useState<Tab>(initialEvent ? 'exceptions' : 'summary')
  const [range, setRange] = useState('30d')
  const [nonce, setNonce] = useState(0)
  const [jump, setJump] = useState<{ group?: string; category?: string; event?: string } | null>(initialEvent ? { event: initialEvent } : null)
  // P2.3 · WS2 — the case shown in the drawer, and a tick that refreshes case badges / lists after a change
  const [openCase, setOpenCase] = useState<string | null>(null)
  const [caseTick, setCaseTick] = useState(0)
  return (
    <div className="space-y-5">
      <AdminToolbar
        title="Reconciliation" icon={GitCompareArrows}
        description="Compares payments, settlements, payouts, refunds, wallets and liabilities with each other, and lists every exception. Read-only — nothing is repaired from here."
        actions={<button type="button" onClick={() => setNonce(n => n + 1)} className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted"><RefreshCw className="size-3.5" aria-hidden /> Recalculate</button>}
      />
      <FilterTabs options={[{ value: 'summary', label: 'Summary' }, { value: 'exceptions', label: 'Exception queue' }, { value: 'queues', label: 'Domain queues' }, { value: 'cases', label: 'Cases' }, { value: 'exports', label: 'Exports' }]} value={tab} scrollable aria-label="Reconciliation sections" onChange={v => setTab(v as Tab)} />
      {(tab === 'summary' || tab === 'exceptions') && (
        <div className="flex min-w-0 max-w-full flex-col gap-1">
          <span className="text-[12px] font-medium text-muted-foreground">Period (India time) — for payments, releases and refunds; payouts, wallets and liabilities are current state</span>
          <FilterTabs options={RANGES} value={range} scrollable aria-label="Reconciliation period" onChange={v => setRange(v)} />
        </div>
      )}
      {tab === 'summary' && <SummaryView key={`s${range}${nonce}`} range={range} onOpen={(g, c) => { setJump({ group: g, category: c }); setTab('exceptions') }} />}
      {tab === 'exceptions' && <ExceptionsView key={`e${range}${nonce}${jump?.category ?? ''}`} range={range} preset={jump} onOpenCase={setOpenCase} caseTick={caseTick} />}
      {tab === 'queues' && <DomainQueuesView key={`q${nonce}`} onOpenCase={setOpenCase} />}
      {tab === 'cases' && <CasesView onOpenCase={setOpenCase} nonce={nonce + caseTick} />}
      {tab === 'exports' && <FinancialExports />}
      {openCase && <CaseDrawer caseId={openCase} onClose={() => setOpenCase(null)} onChanged={() => setCaseTick(t => t + 1)} />}
      <p className="text-[12px] text-muted-foreground">
        Detail and actions stay where they live: <Link href={ROUTES.ADMIN_PAYOUT_MANAGEMENT} className="text-primary hover:underline">Payout Management</Link>, <Link href={ROUTES.ADMIN_RELEASE_MANAGEMENT} className="text-primary hover:underline">Release Management</Link>, <Link href={ROUTES.ADMIN_HOLDS_LIABILITIES} className="text-primary hover:underline">Holds &amp; Liabilities</Link> and the <Link href={ROUTES.ADMIN_FINANCE} className="text-primary hover:underline">Finance Console</Link>.
      </p>
    </div>
  )
}

const Skeleton = () => <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Loading">{[0, 1, 2].map(i => <div key={i} className="h-32 animate-pulse rounded-xl bg-muted" />)}</div>

function SummaryView({ range, onOpen }: { range: string; onOpen: (group: string, category: string) => void }) {
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; r: Extract<ReconciliationResponse, { view: 'summary' }>['result'] }>({ status: 'loading' })
  useEffect(() => {
    let alive = true
    void getView(`view=summary&range=${range}`).then(r => { if (alive) setS(r.ok && r.body.view === 'summary' ? { status: 'ok', r: r.body.result } : { status: 'error', error: r.ok ? 'unexpected response' : r.error }) })
    return () => { alive = false }
  }, [range])
  if (s.status === 'loading') return <><p className="text-[12.5px] text-muted-foreground">Calculating — every category reads its records now.</p><Skeleton /></>
  if (s.status === 'error') return <ErrorBanner>The reconciliation could not be calculated ({s.error}). Nothing is shown rather than a clean result — recalculate to try again.</ErrorBanner>
  const r = s.r
  const counts = (st: ReconState) => r.categories.filter(c => c.state === st).length
  const run = r.dailyRun
  return (
    <div className="space-y-5">
      <p className="text-[12.5px] text-muted-foreground">
        Calculated {istTime(r.calculatedAt)} · {r.scope.fromDay ? `${r.scope.fromDay} – ${r.scope.toDay}` : 'all time'} · {r.categories.length} categories:{' '}
        {(['mismatch', 'potential_duplicate', 'failed', 'incomplete', 'pending', 'match', 'exact', 'unavailable'] as ReconState[]).filter(st => counts(st)).map(st => `${counts(st)} ${STATE[st].label.toLowerCase()}`).join(' · ')} · {r.exceptionCount} exception(s).
        Times are calculation times — there is no per-exception history.
      </p>
      {GROUPS.map(g => {
        const cs = r.categories.filter(c => c.group === g)
        if (!cs.length) return null
        return (
          <section key={g} aria-label={GROUP_LABEL[g]} className="space-y-2">
            <h3 className="text-[13px] font-semibold text-foreground">{GROUP_LABEL[g]} <span className="font-normal text-muted-foreground">· {r.scope.periodScoped.includes(g) ? 'the selected period' : 'current state'}</span></h3>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">{cs.map(c => <CategoryCard key={c.key} c={c} onOpen={() => onOpen(g, c.key)} />)}</div>
          </section>
        )
      })}
      <section aria-label="Daily reconciliation run" className="rounded-xl border border-border bg-card p-4 text-[12.5px]">
        <h3 className="text-[13px] font-semibold text-foreground">Daily reconciliation run (existing engine)</h3>
        {run.state === 'failed' ? <p className="text-rose-700 dark:text-rose-300">Could not be read ({run.error}).</p>
          : run.state === 'none' ? <p className="text-muted-foreground">No run recorded.</p>
            : <>
              <p className="text-muted-foreground">Last finished {run.finishedAt ? istTime(run.finishedAt) : '—'}{run.stale ? ' — older than 36 hours' : ''} · {run.totalMismatches ?? '—'} mismatch(es) · {run.totalUnverifiable ?? '—'} unverifiable. Its own counter and wallet checks, shown as reported — not added to the figures above (some of its refund checks are known to flag in-flight refunds).</p>
              {Object.keys(run.mismatchesByType).length > 0 && <p className="text-muted-foreground">By type: {Object.entries(run.mismatchesByType).map(([k, v]) => `${k} ${v}`).join(' · ')}</p>}
              {run.incompleteScans.length > 0 && <p className="text-amber-800 dark:text-amber-300">Incomplete scans: {run.incompleteScans.join(' · ')}</p>}
            </>}
      </section>
    </div>
  )
}

function CategoryCard({ c, onOpen }: { c: CategoryResult; onOpen: () => void }) {
  const st = STATE[c.state]
  return (
    <article aria-label={c.label} className="flex flex-col rounded-xl border border-border bg-card p-3.5 text-[12.5px]">
      <div className="flex items-start justify-between gap-2"><h4 className="font-medium text-foreground">{c.label}</h4><StatusPill tone={st.tone}>{st.label}</StatusPill></div>
      <p className="mt-1 text-muted-foreground">{c.reason}</p>
      <dl className="mt-2 grid grid-cols-2 gap-x-3 gap-y-0.5 tabular-nums">
        <dt className="text-muted-foreground">Records</dt><dd className="text-right">{c.count ?? '—'}{c.coverage.capped ? '+' : ''}</dd>
        {c.amountLabel && <><dt className="text-muted-foreground">{c.amountLabel}</dt><dd className="text-right">{money(c.amountPaise)}</dd></>}
        {c.exceptions > 0 && <><dt className="text-muted-foreground">Exceptions</dt><dd className="text-right">{c.exceptions}{c.severity ? ` · ${c.severity}` : ''}</dd></>}
      </dl>
      <details className="mt-2 text-[11.5px] text-muted-foreground">
        <summary className="cursor-pointer">Rule and source</summary>
        <p className="mt-1"><span className="font-medium text-foreground">Rule:</span> {c.rule}</p>
        <p className="mt-1"><span className="font-medium text-foreground">Source:</span> {c.source}</p>
        <p className="mt-1">Scope: {c.coverage.scope || '—'} · calculated {istTime(c.calculatedAt)}</p>
      </details>
      {c.exceptions > 0 && <button type="button" onClick={onOpen} className="mt-1 inline-flex min-h-[32px] items-center self-start text-[12.5px] font-medium text-primary hover:underline">View {c.exceptions} exception(s)</button>}
    </article>
  )
}

function ExceptionsView({ range, preset, onOpenCase, caseTick }: { range: string; preset: { group?: string; category?: string; event?: string } | null; onOpenCase: (caseId: string) => void; caseTick: number }) {
  // P2.3 · WS2 — the tracking case of each listed exception (by its deterministic reference)
  const [cases, setCases] = useState<Record<string, { caseId: string; status: CaseStatus }>>({})
  const loadCases = useCallback(async (refs: string[]) => {
    if (!refs.length) return
    const r = await getCaseRefs(refs)
    if (r) setCases(p => ({ ...p, ...r }))
  }, [])
  const [f, setF] = useState({ group: preset?.group ?? '', category: preset?.category ?? '', severity: '', state: '', organizer: '', event: preset?.event ?? '', min: '', max: '' })
  const [applied, setApplied] = useState(f)
  const [rows, setRows] = useState<ReconException[]>([])
  // refresh the case badges of the rows on screen after a case changes in the drawer
  const rowsRef = useRef<ReconException[]>([])
  useEffect(() => { rowsRef.current = rows }, [rows])
  useEffect(() => { if (caseTick > 0) void loadCases(rowsRef.current.map(x => x.ref)) }, [caseTick, loadCases])
  const [meta, setMeta] = useState<{ total: number; next: string | null; at: string | null; incomplete: string[] }>({ total: 0, next: null, at: null, incomplete: [] })
  const [st, setSt] = useState<{ loading: boolean; error: string | null; loaded: boolean }>({ loading: true, error: null, loaded: false })
  const qs = useCallback((a: typeof f, cursor: string | null) => {
    const p = new URLSearchParams({ view: 'exceptions', range })
    for (const [k, v] of Object.entries(a)) if (v.trim()) p.set(k, v.trim())
    if (cursor) p.set('cursor', cursor)
    return p.toString()
  }, [range])
  useEffect(() => {
    let alive = true
    void getView(qs(applied, null)).then(r => {
      if (!alive) return
      if (r.ok && r.body.view === 'exceptions') { void loadCases(r.body.rows.map(x => x.ref)); setRows(r.body.rows); setMeta({ total: r.body.total, next: r.body.nextCursor, at: r.body.calculatedAt, incomplete: r.body.incompleteCategories }); setSt({ loading: false, error: null, loaded: true }) }
      else { setRows([]); setSt({ loading: false, error: r.ok ? 'unexpected response' : r.error, loaded: false }) }
    })
    return () => { alive = false }
  }, [applied, qs, loadCases])
  async function more() {
    if (!meta.next) return
    setSt(s => ({ ...s, loading: true }))
    const r = await getView(qs(applied, meta.next))
    if (r.ok && r.body.view === 'exceptions') { const b = r.body; void loadCases(b.rows.map(x => x.ref)); setRows(p => [...p, ...b.rows]); setMeta(m => ({ ...m, next: b.nextCursor, total: b.total })); setSt({ loading: false, error: null, loaded: true }) }
    else setSt(s => ({ ...s, loading: false, error: `The next page could not be loaded (${r.ok ? 'unexpected response' : r.error}). The rows above are unchanged.` }))
  }
  const sel = 'h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground'
  return (
    <div className="space-y-3">
      <form aria-label="Exception filters" className="flex flex-wrap items-end gap-x-4 gap-y-3 rounded-xl border border-border bg-card p-4" onSubmit={e => { e.preventDefault(); setSt({ loading: true, error: null, loaded: false }); setApplied({ ...f }) }}>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Area
          <select value={f.group} onChange={e => setF(x => ({ ...x, group: e.target.value, category: '' }))} className={sel}><option value="">All areas</option>{GROUPS.map(g => <option key={g} value={g}>{GROUP_LABEL[g as Group]}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Severity
          <select value={f.severity} onChange={e => setF(x => ({ ...x, severity: e.target.value }))} className={sel}><option value="">Any</option>{SEVERITIES.map(s => <option key={s} value={s}>{s}</option>)}</select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Result
          <select value={f.state} onChange={e => setF(x => ({ ...x, state: e.target.value }))} className={sel}>
            <option value="">Any</option><option value="mismatch">Mismatch</option><option value="potential_duplicate">Potential duplicate</option><option value="incomplete">Incomplete</option><option value="pending">Pending</option><option value="failed">Failed</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Organizer id<input value={f.organizer} onChange={e => setF(x => ({ ...x, organizer: e.target.value }))} placeholder="exact id" className={`${sel} w-36`} /></label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Event<input value={f.event} onChange={e => setF(x => ({ ...x, event: e.target.value }))} placeholder="event slug" className={`${sel} w-36`} /></label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Amount from (₹)<input inputMode="decimal" value={f.min} onChange={e => setF(x => ({ ...x, min: e.target.value }))} className={`${sel} w-24`} /></label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Amount to (₹)<input inputMode="decimal" value={f.max} onChange={e => setF(x => ({ ...x, max: e.target.value }))} className={`${sel} w-24`} /></label>
        {f.category && <span className="flex h-9 items-center gap-1 rounded-lg bg-muted px-2 text-[12px]">Category: {f.category}<button type="button" aria-label="Clear the category filter" onClick={() => setF(x => ({ ...x, category: '' }))} className="ml-1 text-muted-foreground hover:text-foreground">×</button></span>}
        <button type="submit" className="h-9 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground">Apply</button>
        <p className="w-full text-[11.5px] text-muted-foreground">The amount filter uses the difference where both sides are known, else the amount concerned. Resolution state is not tracked (no resolution record exists), so it cannot be filtered.</p>
      </form>
      {st.loading && !st.loaded ? <Skeleton /> : !st.loaded && st.error ? <ErrorBanner>The exceptions could not be calculated ({st.error}). Nothing is shown rather than an empty list.</ErrorBanner> : (
        <>
          <p className="text-[12px] text-muted-foreground">{meta.total} exception(s) · calculated {meta.at ? istTime(meta.at) : '—'}{meta.incomplete.length ? ` · not complete: ${meta.incomplete.join(', ')}` : ''}</p>
          {rows.length === 0 ? <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">No exception matches these filters{meta.incomplete.length ? ' — but some categories are not complete (above)' : ''}.</p> : (
            <ul className="space-y-1.5">
              {rows.map(x => (
                <li key={x.ref} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="min-w-0 font-medium text-foreground">{x.reason}</span>
                    <span className="flex shrink-0 gap-1.5"><StatusPill tone={SEV_TONE[x.severity]}>{x.severity}</StatusPill><StatusPill tone={STATE[x.state === 'failed' ? 'failed' : x.state].tone}>{STATE[x.state === 'failed' ? 'failed' : x.state].label}</StatusPill></span>
                  </div>
                  <p className="text-muted-foreground">{GROUP_LABEL[x.group]} · {x.category} · {x.kind}</p>
                  <p className="text-muted-foreground">Record <span className={MONO}>{x.record.collection}/{x.record.id}</span>{x.organizerUid ? <> · organizer <span className={MONO}>{x.organizerUid}</span></> : null}{x.eventSlug ? <> · event <span className={MONO}>{x.eventSlug}</span></> : null}</p>
                  {(x.expectedPaise !== null || x.observedPaise !== null) && <p className="tabular-nums text-muted-foreground">Expected {money(x.expectedPaise)} · observed {money(x.observedPaise)}{x.differencePaise !== null ? <> · difference {fullINR(x.differencePaise)} ({x.differencePaise} paise)</> : null}</p>}
                  {x.sources.length > 0 && <p className="text-[11.5px] text-muted-foreground">Sources: <span className={MONO}>{x.sources.join(' · ')}</span></p>}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[11.5px] text-muted-foreground">Ref <span className={MONO}>{x.ref}</span> · calculated {istTime(x.detectedAt)}</p>
                    {cases[x.ref] ? <button type="button" onClick={() => onOpenCase(cases[x.ref].caseId)} className="min-h-[32px]"><StatusPill tone={CASE_TONE[cases[x.ref].status]}>Case: {CASE_STATUS_LABEL[cases[x.ref].status]}</StatusPill></button>
                      : <TrackButton source="reconciliation" exceptionRef={x.ref} title={x.reason.slice(0, 160)} onOpened={id => { setCases(p => ({ ...p, [x.ref]: { caseId: id, status: 'open' } })); onOpenCase(id) }} />}
                  </div>
                </li>
              ))}
            </ul>
          )}
          {st.error && st.loaded && <p className="text-[12.5px] text-rose-700 dark:text-rose-300">{st.error}</p>}
          {meta.next && <LoadMoreButton onClick={() => void more()} loading={st.loading} />}
          {!meta.next && rows.length > 0 && <p className="text-center text-[12px] text-muted-foreground">End of the list — {rows.length} shown.</p>}
        </>
      )}
    </div>
  )
}
