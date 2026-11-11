'use client'

// P2.1F · Payout Management — the Super Admin's view of organizer payouts: every request by lifecycle stage (requested,
// approved and awaiting a recorded transfer, paid, rejected), the amounts at each stage, the recorded transfer evidence
// and the reconciliation exceptions. READ-ONLY: approving, recording a transfer and rejecting stay the existing audited
// workflow in the Finance Console. A failed read shows why and no figure — never ₹0, never an empty list.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { Banknote, Lock, RefreshCw, X } from 'lucide-react'
import { AdminToolbar, ErrorBanner, FilterTabs, LoadMoreButton, StatusPill, type PillTone } from '@/components/admin'
import { MetricTile, StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { EXCEPTION_DEFS, STATUS_LABEL, UNRESOLVED_LABEL, type PayoutException, type Severity } from '@/lib/settlements/payoutManagementRules'
import type { PayoutManagementResponse } from '@/app/api/admin/finance/payout-management/route'
import type { Overview, QueueRow, DetailSection } from '@/lib/settlements/payoutManagement'
import type { RangePreset } from '@/lib/finance/dateRange'
import { ROUTES } from '@/config/navigation'

async function getView(qs: string): Promise<{ ok: true; body: PayoutManagementResponse } | { ok: false; error: string; status: number }> {
  try {
    const user = getAuth().currentUser
    const token = user ? await user.getIdToken() : ''
    const res = await fetch(`/api/admin/finance/payout-management?${qs}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
    const body = await res.json().catch(() => ({})) as PayoutManagementResponse & { error?: string }
    return res.ok ? { ok: true, body } : { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status }
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error', status: 0 } }
}

type Tab = 'overview' | 'queue' | 'exceptions'
const STATUS_TONE: Record<string, PillTone> = { pending: 'neutral', approved: 'info', paid: 'success', rejected: 'neutral', unknown: 'danger' }
const SEV_TONE: Record<Severity, PillTone> = { high: 'danger', medium: 'warning', low: 'neutral' }
const money = (v: number | null | undefined) => (typeof v === 'number' ? fullINR(v) : <span className="text-muted-foreground" title="Not recorded or not readable — not zero">—</span>)
const when = (v: string | null | undefined) => (v ? istTime(v) : '—')
/** a record field shown as words: walletSettledPaise → "wallet settled" */
const fieldLabel = (k: string) => k.replace(/Paise$/, '').replace(/([A-Z])/g, ' $1').replace(/_/g, ' ').toLowerCase()
const LINK = 'inline-flex min-h-[28px] items-center break-all text-left font-mono text-[12px] text-primary hover:underline'

export default function PayoutManagementPage() {
  const [tab, setTab] = useState<Tab>('overview')
  const [open, setOpen] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  return (
    <div className="space-y-5">
      <AdminToolbar
        title="Payout Management" icon={Banknote}
        description="Organizer payout requests by lifecycle stage, the transfers recorded for them, and reconciliation exceptions. Read-only."
        actions={<button type="button" onClick={() => setNonce(n => n + 1)} className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted"><RefreshCw className="size-3.5" aria-hidden /> Refresh</button>}
      />
      <section aria-label="Payout actions" className="rounded-xl border border-border bg-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 max-w-3xl">
            <p className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground"><Lock className="size-3.5" aria-hidden /> Payout actions are not available on this page</p>
            <p className="mt-1 text-[12.5px] text-muted-foreground">
              Approving, recording a transfer and rejecting stay the existing audited workflow in the <Link href={ROUTES.ADMIN_FINANCE} className="font-medium text-primary hover:underline">Finance Console</Link> (Payouts):
              Super Admin only, a recorded reason, the status re-read in a transaction, one bank reference per payout, an explicit “transfer completed” confirmation, and the wallet change and its audit row committed together.
              RegisterDesk never makes, retries or verifies a bank transfer.
            </p>
          </div>
          <button type="button" disabled aria-disabled="true" title="Use the Finance Console › Payouts (the existing audited workflow)" className="h-9 shrink-0 cursor-not-allowed rounded-lg border border-border bg-muted px-3 text-[13px] font-medium text-muted-foreground">Record payout — disabled here</button>
        </div>
      </section>
      <FilterTabs options={[{ value: 'overview', label: 'Overview' }, { value: 'queue', label: 'Payout queue' }, { value: 'exceptions', label: 'Reconciliation exceptions' }]} value={tab} scrollable aria-label="Payout management sections" onChange={v => setTab(v as Tab)} />
      {tab === 'overview' && <OverviewView key={`o${nonce}`} />}
      {tab === 'queue' && <QueueView key={`q${nonce}`} onOpen={setOpen} />}
      {tab === 'exceptions' && <ExceptionsView key={`e${nonce}`} onOpen={setOpen} />}
      <p className="text-[12px] text-muted-foreground">A payout is paid from the organizer’s wallet balance — it is not linked to individual settlements or payments. Releases are in <Link href={ROUTES.ADMIN_RELEASE_MANAGEMENT} className="text-primary hover:underline">Release Management</Link>; the platform overview in <Link href={ROUTES.ADMIN_FINANCE_OPERATIONS} className="text-primary hover:underline">Financial Operations</Link>.</p>
      {open && <PayoutDrawer id={open} onClose={() => setOpen(null)} />}
    </div>
  )
}

const Skeleton = () => <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Loading">{[0, 1, 2].map(i => <div key={i} className="h-28 animate-pulse rounded-xl bg-muted" />)}</div>
const Failed = ({ what, error }: { what: string; error: string }) => <ErrorBanner>{what} could not be loaded ({error}). Nothing is shown rather than a wrong or empty result — refresh to try again.</ErrorBanner>

function OverviewView() {
  const [s, setS] = useState<{ status: 'loading' } | { status: 'ok'; o: Overview } | { status: 'error'; error: string }>({ status: 'loading' })
  useEffect(() => {
    let alive = true
    void getView('view=overview').then(r => { if (alive) setS(r.ok && r.body.view === 'overview' ? { status: 'ok', o: r.body.overview } : { status: 'error', error: r.ok ? 'unexpected response' : r.error }) })
    return () => { alive = false }
  }, [])
  if (s.status === 'loading') return <Skeleton />
  if (s.status === 'error') return <Failed what="The payout overview" error={s.error} />
  const o = s.o, rc = o.reconciliation
  return (
    <div className="space-y-4">
      <p className="text-[12.5px] text-muted-foreground">Calculated {istTime(o.calculatedAt)} · each figure is its own lifecycle stage — never added together.</p>
      <h3 className="text-[13px] font-semibold text-foreground">Organizer wallets</h3>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <MetricTile letter="W" label="Available organizer balance" m={o.walletAvailable}><p>Balance-based. It includes the amounts reserved for open payouts (next tile).</p></MetricTile>
        <MetricTile letter="R" label="Reserved for open payout requests" m={o.walletReserved}><p>Part of the available balance, held for requests not yet paid or rejected.</p></MetricTile>
      </div>
      <h3 className="text-[13px] font-semibold text-foreground">Payout requests by stage</h3>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        <MetricTile letter="1" label="Requested — awaiting approval" m={o.pending} />
        <MetricTile letter="2" label="Approved — awaiting a recorded transfer" m={o.approved}><p>The transfer is made outside RegisterDesk; approved is not paid.</p></MetricTile>
        <MetricTile letter="3" label="Paid — transfer recorded" m={o.paid}><p>Recorded by a Super Admin with a unique bank reference — an attestation, not a bank confirmation.</p></MetricTile>
        <MetricTile letter="4" label="Rejected / cancelled" m={o.rejected}><p>Reservation released. A failed transfer is recorded this way.</p></MetricTile>
        <MetricTile letter="5" label="Failed" m={o.failed} />
      </div>
      <h3 className="text-[13px] font-semibold text-foreground">Unresolved</h3>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        <MetricTile letter="U" label="On hold for review" m={o.reviewOpen}><p>A refund left the payout unbacked; its reservation was released.</p></MetricTile>
        <MetricTile letter="U" label="Transfer exceptions pending" m={o.exceptionPending} />
        <MetricTile letter="U" label="Stale approvals" m={o.staleApproved} />
      </div>
      <section aria-label="Reconciliation summary" className="rounded-xl border border-border bg-card p-4 text-[12.5px]">
        <div className="mb-1 flex items-center justify-between gap-2"><h3 className="text-[13px] font-semibold text-foreground">Reconciliation exceptions</h3>{!('error' in rc) && <StatePill state={rc.state} />}</div>
        {'error' in rc ? <p className="text-rose-700 dark:text-rose-300">The checks could not be run ({rc.error}) — not “no exceptions”.</p> : (
          <>
            <p className="text-muted-foreground">{rc.total} found · <span className="text-rose-700 dark:text-rose-300">{rc.bySeverity.high} high</span> · {rc.bySeverity.medium} medium · {rc.bySeverity.low} low · checked {istTime(rc.calculatedAt)}. Nothing is repaired automatically.</p>
            {rc.issues.length > 0 && <ul className="mt-1 list-disc pl-4 text-amber-800 dark:text-amber-300">{rc.issues.map(i => <li key={i}>{i}</li>)}</ul>}
          </>
        )}
      </section>
    </div>
  )
}

const PRESETS: { value: RangePreset; label: string }[] = [{ value: 'all', label: 'All time' }, { value: '7d', label: 'Last 7 days' }, { value: '30d', label: 'Last 30 days' }, { value: 'month', label: 'This month' }]

function QueueView({ onOpen }: { onOpen: (id: string) => void }) {
  const [f, setF] = useState({ status: '', unresolved: '', range: 'all' as RangePreset, min: '', max: '', organizer: '' })
  const [applied, setApplied] = useState(f)
  const [rows, setRows] = useState<QueueRow[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [st, setSt] = useState<{ loading: boolean; error: string | null; loaded: boolean }>({ loading: true, error: null, loaded: false })
  const qs = useCallback((a: typeof f, cursor: string | null) => {
    const p = new URLSearchParams({ view: 'queue' })
    if (a.status) p.set('status', a.status); if (a.unresolved) p.set('unresolved', a.unresolved); if (a.range !== 'all') p.set('range', a.range)
    if (a.min.trim()) p.set('min', a.min.trim()); if (a.max.trim()) p.set('max', a.max.trim()); if (a.organizer.trim()) p.set('organizer', a.organizer.trim())
    if (cursor) p.set('cursor', cursor)
    return p.toString()
  }, [])
  useEffect(() => {
    let alive = true
    void getView(qs(applied, null)).then(r => {
      if (!alive) return
      if (r.ok && r.body.view === 'queue') { setRows(r.body.rows); setNext(r.body.nextCursor); setSt({ loading: false, error: null, loaded: true }) }
      else { setRows([]); setNext(null); setSt({ loading: false, error: r.ok ? 'unexpected response' : r.error, loaded: false }) }
    })
    return () => { alive = false }
  }, [applied, qs])
  async function more() {
    if (!next) return
    setSt(s => ({ ...s, loading: true }))
    const r = await getView(qs(applied, next))
    if (r.ok && r.body.view === 'queue') { const b = r.body; setRows(p => [...p, ...b.rows]); setNext(b.nextCursor); setSt({ loading: false, error: null, loaded: true }) }
    else setSt(s => ({ ...s, loading: false, error: `The next page could not be loaded (${r.ok ? 'unexpected response' : r.error}). The rows above are unchanged.` }))
  }
  const conflict = f.range !== 'all' && !!(f.min.trim() || f.max.trim())
  const sel = 'h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground'
  return (
    <div className="space-y-3">
      <form aria-label="Payout filters" className="flex flex-wrap items-end gap-x-4 gap-y-3 rounded-xl border border-border bg-card p-4" onSubmit={e => { e.preventDefault(); if (!conflict) { setSt({ loading: true, error: null, loaded: false }); setApplied({ ...f }) } }}>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Status
          <select value={f.status} onChange={e => setF(x => ({ ...x, status: e.target.value, unresolved: e.target.value ? '' : x.unresolved }))} className={sel}>
            <option value="">Any status</option><option value="pending">Requested</option><option value="approved">Approved — awaiting transfer</option><option value="paid">Paid</option><option value="rejected">Rejected / cancelled</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Unresolved
          <select value={f.unresolved} onChange={e => setF(x => ({ ...x, unresolved: e.target.value, status: e.target.value ? '' : x.status }))} className={sel}>
            <option value="">Any</option><option value="review">On hold for review</option><option value="exception">Transfer exception pending</option>
          </select>
        </label>
        <div className="flex min-w-0 max-w-full flex-col gap-1"><span className="text-[12px] font-medium text-muted-foreground">Requested (India time)</span>
          <FilterTabs options={PRESETS} value={f.range} scrollable aria-label="Request date range" onChange={v => setF(x => ({ ...x, range: v as RangePreset }))} />
        </div>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Amount from (₹)<input inputMode="decimal" value={f.min} onChange={e => setF(x => ({ ...x, min: e.target.value }))} className={`${sel} w-28`} /></label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Amount to (₹)<input inputMode="decimal" value={f.max} onChange={e => setF(x => ({ ...x, max: e.target.value }))} className={`${sel} w-28`} /></label>
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Organizer id<input value={f.organizer} onChange={e => setF(x => ({ ...x, organizer: e.target.value }))} placeholder="exact id" className={`${sel} w-40`} /></label>
        <button type="submit" disabled={conflict} className="h-9 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground disabled:opacity-50">Apply</button>
        {conflict && <p role="alert" className="w-full text-[12.5px] text-rose-700 dark:text-rose-300">Choose either a request-date range or an amount range — both together are not supported.</p>}
      </form>
      {st.loading && !st.loaded ? <Skeleton /> : !st.loaded && st.error ? <Failed what="The payout queue" error={st.error} /> : rows.length === 0
        ? <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">No payout matches these filters.</p>
        : (
          <ul className="space-y-1.5">
            {rows.map(r => (
              <li key={r.id} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <button type="button" onClick={() => onOpen(r.id)} aria-label={`Open payout ${r.id}`} className={LINK}>{r.id}</button>
                  <span className="flex items-center gap-2"><StatusPill tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</StatusPill><strong className="tabular-nums">{money(r.amounts.requestedPaise)}</strong></span>
                </div>
                <p className="text-muted-foreground">{r.organizer.name ?? r.organizer.uid ?? '—'} · requested {when(r.requestedAt)} · updated {when(r.updatedAt)}{r.reference ? ` · ref ${r.reference}` : ''}</p>
                <p className="tabular-nums text-muted-foreground">Reserved {money(r.amounts.reservedPaise)} · debited {r.amounts.debitedSource === 'audit_only' ? 'in the audit row' : money(r.amounts.debitedPaise)} · confirmed paid {money(r.amounts.confirmedPaidPaise)}</p>
                {r.unresolved.map(u => <p key={u} className="text-amber-800 dark:text-amber-300">{UNRESOLVED_LABEL[u]}</p>)}
                {r.issues.map(i => <p key={i} className="text-amber-800 dark:text-amber-300">{i}</p>)}
              </li>
            ))}
          </ul>
        )}
      {st.error && st.loaded && <p className="text-[12.5px] text-rose-700 dark:text-rose-300">{st.error}</p>}
      {next && <LoadMoreButton onClick={() => void more()} loading={st.loading} />}
      {!next && rows.length > 0 && <p className="text-center text-[12px] text-muted-foreground">End of the list — {rows.length} shown.</p>}
    </div>
  )
}

function ExceptionsView({ onOpen }: { onOpen: (id: string) => void }) {
  const [severity, setSeverity] = useState<'all' | Severity>('all')
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; rows: PayoutException[]; total: number; next: string | null; state: string; issues: string[]; at: string }>({ status: 'loading' })
  const [moreLoading, setMoreLoading] = useState(false)
  useEffect(() => {
    let alive = true
    void getView(`view=exceptions&severity=${severity}`).then(r => {
      if (!alive) return
      setS(r.ok && r.body.view === 'exceptions' ? { status: 'ok', rows: r.body.rows, total: r.body.total, next: r.body.nextCursor, state: r.body.state, issues: r.body.issues, at: r.body.calculatedAt } : { status: 'error', error: r.ok ? 'unexpected response' : r.error })
    })
    return () => { alive = false }
  }, [severity])
  async function more() {
    if (s.status !== 'ok' || !s.next) return
    setMoreLoading(true)
    const r = await getView(`view=exceptions&severity=${severity}&cursor=${s.next}`)
    if (r.ok && r.body.view === 'exceptions') { const b = r.body; setS(p => p.status === 'ok' ? { ...p, rows: [...p.rows, ...b.rows], next: b.nextCursor } : p) }
    setMoreLoading(false)
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-3xl text-[12.5px] text-muted-foreground">Inconsistencies found in the payout records, their bank references and the organizer wallets. Each names its source. Nothing is repaired from here.</p>
        <FilterTabs options={[{ value: 'all', label: 'All' }, { value: 'high', label: 'High' }, { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' }]} value={severity} aria-label="Severity" onChange={v => setSeverity(v as typeof severity)} />
      </div>
      {s.status === 'loading' && <Skeleton />}
      {s.status === 'error' && <Failed what="The reconciliation checks" error={s.error} />}
      {s.status === 'ok' && (
        <>
          <p className="flex flex-wrap items-center gap-2 text-[12px] text-muted-foreground">{s.total} exception(s) · checked {istTime(s.at)} <StatePill state={s.state as 'exact'} /></p>
          {s.issues.length > 0 && <ul className="list-disc pl-4 text-[12px] text-amber-800 dark:text-amber-300">{s.issues.map(i => <li key={i}>{i}</li>)}</ul>}
          {s.rows.length === 0 ? <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">No exception found{severity !== 'all' ? ' at this severity' : ''}.</p> : (
            <ul className="space-y-1.5">
              {s.rows.map((x, i) => (
                <li key={`${x.kind}-${x.subject.id}-${i}`} className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-[12.5px]">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <span className="font-medium text-foreground">{EXCEPTION_DEFS[x.kind].label}</span>
                    <StatusPill tone={SEV_TONE[x.severity]}>{x.severity}</StatusPill>
                  </div>
                  <p className="text-muted-foreground">{x.subject.type === 'payout' ? <>Payout <button type="button" onClick={() => onOpen(x.subject.id)} aria-label={`Open payout ${x.subject.id}`} className={LINK}>{x.subject.id}</button></> : <>Organizer {x.subject.id}</>}{x.organizerUid && x.subject.type === 'payout' ? ` · organizer ${x.organizerUid}` : ''}</p>
                  {Object.keys(x.detail).length > 0 && <p className="tabular-nums text-muted-foreground">{Object.entries(x.detail).map(([k, v]) => `${fieldLabel(k)} ${typeof v === 'number' && /Paise$/.test(k) ? fullINR(v) : v ?? '—'}`).join(' · ')}</p>}
                  <p className="text-[11.5px] text-muted-foreground">Source: {EXCEPTION_DEFS[x.kind].source}</p>
                </li>
              ))}
            </ul>
          )}
          {s.next && <LoadMoreButton onClick={() => void more()} loading={moreLoading} />}
        </>
      )}
    </div>
  )
}

const SECTIONS: Array<{ key: string; title: string }> = [
  { key: 'request', title: 'Request' }, { key: 'organizer', title: 'Organizer' }, { key: 'wallet_points', title: 'Wallet at lifecycle points (as recorded)' },
  { key: 'amounts', title: 'Requested · reserved · debited · confirmed paid' }, { key: 'transfer', title: 'Bank transfer evidence' },
  { key: 'closure', title: 'Rejection / cancellation' }, { key: 'recovery', title: 'Review and transfer-exception history' },
  { key: 'ledger', title: 'Wallet ledger and reconciliation' }, { key: 'audit', title: 'Audit history' },
]

function PayoutDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const [secs, setSecs] = useState<Record<string, { status: 'loading' } | { status: 'ok'; s: DetailSection } | { status: 'error'; error: string }>>({})
  useEffect(() => {
    let alive = true
    for (const s of SECTIONS) {
      void getView(`view=detail&id=${encodeURIComponent(id)}&section=${s.key}`).then(r => {
        if (alive) setSecs(p => ({ ...p, [s.key]: r.ok && r.body.view === 'detail' ? { status: 'ok', s: r.body.section } : { status: 'error', error: r.ok ? 'unexpected response' : r.error } }))
      })
    }
    return () => { alive = false }
  }, [id])
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal aria-label={`Payout ${id}`} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }} className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-background shadow-2xl">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0"><p className="text-[15px] font-bold text-foreground">Payout detail</p><p className="truncate font-mono text-[12px] text-muted-foreground">{id}</p><p className="text-[12px] text-muted-foreground">Read-only — actions stay in the Finance Console.</p></div>
          <button type="button" onClick={onClose} aria-label="Close payout detail" autoFocus className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {SECTIONS.map(s => {
            const l = secs[s.key] ?? { status: 'loading' as const }
            return (
              <section key={s.key} aria-label={s.title} className="rounded-xl border border-border bg-card p-3.5 text-[12.5px]">
                <div className="mb-1.5 flex items-center justify-between gap-2"><h3 className="text-[13px] font-semibold text-foreground">{s.title}</h3>{l.status === 'ok' ? <StatePill state={l.s.state} /> : l.status === 'error' ? <StatusPill tone="danger">Failed</StatusPill> : <StatusPill tone="neutral">Loading</StatusPill>}</div>
                {l.status === 'loading' && <div className="h-8 animate-pulse rounded-lg bg-muted" />}
                {l.status === 'error' && <p className="text-rose-700 dark:text-rose-300">Could not be loaded ({l.error}).</p>}
                {l.status === 'ok' && (
                  <>
                    {l.s.state === 'failed' ? <p className="text-rose-700 dark:text-rose-300">Could not be read — not “none”.</p> : <DetailBody data={l.s.data} />}
                    {l.s.issues.length > 0 && <ul className="mt-1.5 list-disc pl-4 text-amber-800 dark:text-amber-300">{l.s.issues.map(i => <li key={i}>{i}</li>)}</ul>}
                    <p className="mt-1.5 text-[11.5px] text-muted-foreground">Source: {l.s.basis} · read {istTime(l.s.calculatedAt)}</p>
                  </>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </>
  )
}

/** A generic, safe rendering of a section's fields (amounts in rupees, times in IST, nested objects indented). */
function DetailBody({ data }: { data: Record<string, unknown> | null }) {
  if (!data) return <p className="text-muted-foreground">Nothing recorded.</p>
  const fmt = (k: string, v: unknown): React.ReactNode => {
    if (v === null || v === undefined || v === '') return <span className="text-muted-foreground">—</span>
    if (typeof v === 'number' && /Paise$/.test(k)) return fullINR(v)
    if (typeof v === 'string' && /At$/.test(k) && !Number.isNaN(Date.parse(v))) return istTime(v)
    if (typeof v === 'boolean') return v ? 'yes' : 'no'
    if (Array.isArray(v)) return v.length === 0 ? <span className="text-muted-foreground">none</span> : <ul className="space-y-1">{v.map((x, i) => <li key={i} className="rounded border border-border/60 px-2 py-1">{x && typeof x === 'object' ? <DetailBody data={x as Record<string, unknown>} /> : String(x)}</li>)}</ul>
    if (typeof v === 'object') return <div className="border-l border-border/70 pl-2"><DetailBody data={v as Record<string, unknown>} /></div>
    return String(v)
  }
  const label = fieldLabel
  return (
    <dl className="space-y-0.5">
      {Object.entries(data).map(([k, v]) => (
        <div key={k} className="flex flex-wrap justify-between gap-x-3 border-b border-border/40 py-0.5 last:border-0"><dt className="text-muted-foreground">{label(k)}</dt><dd className="max-w-full break-words text-right font-medium text-foreground tabular-nums">{fmt(k, v)}</dd></div>
      ))}
    </dl>
  )
}
