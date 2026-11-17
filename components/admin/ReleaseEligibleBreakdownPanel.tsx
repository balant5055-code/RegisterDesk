'use client'

// Finance Console › Release Engine — the eligible funds, EVENT-WISE (GET /api/admin/finance/release-breakdown).
// READ-ONLY: it shows where the eligible amount comes from; the release itself stays the single global
// "Release Eligible Funds" action above. Every amount and every eligibility verdict is the server's (the release job's
// own rules and amounts) — this component only filters, sorts and pages what it was given.
//
// Freshness: it reloads whenever the Release Engine's preview reloads (Refresh, or after a release run), compares its
// totals with the tiles above and says so when they differ (the two reads are moments apart), and shows its snapshot
// time — older than STALE_AFTER_MS it asks for a refresh. A release run re-checks every row in its own transaction, so
// a stale view can never cause a duplicate release.

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { AlertTriangle, CheckCircle2, ChevronRight, Layers, RefreshCw, Search } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { formatExactINR } from '@/lib/finance/format'
import type { ReleasePreviewResponse } from '@/app/api/admin/finance/release-preview/route'
import type { ReleaseBreakdownResponse, BreakdownGroup, BreakdownIssue } from '@/app/api/admin/finance/release-breakdown/route'

const GROUPS_PER_PAGE = 20
const ROWS_PER_PAGE = 25
const STALE_AFTER_MS = 10 * 60 * 1000

type SortKey = 'amount_desc' | 'amount_asc' | 'count_desc' | 'count_asc'
const SORTS: Array<{ key: SortKey; label: string }> = [
  { key: 'amount_desc', label: 'Amount — highest first' },
  { key: 'amount_asc', label: 'Amount — lowest first' },
  { key: 'count_desc', label: 'Transactions — most first' },
  { key: 'count_asc', label: 'Transactions — fewest first' },
]

const ISSUE_LABEL: Record<BreakdownIssue, string> = {
  missing_entity_reference: 'No event reference',
  missing_organizer_reference: 'No organizer reference',
  event_not_found: 'Event record not found',
  campaign_not_found: 'Campaign record not found',
  organizer_not_found: 'Organizer record not found',
  organizer_differs_from_owner: 'Organizer differs from the event owner',
  multiple_organizers_for_entity: 'Event credits more than one organizer',
}

const money = (p: number | null) => (p === null ? '—' : formatExactINR(p))
const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—')
const dateTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
const statusLabel = (s: string | null) => (s === 'pending' ? 'Pending release' : s ?? '—')
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

function groupTitle(g: BreakdownGroup): string {
  if (g.kind === 'unmapped') return 'Unmapped / Data issue'
  return g.entityName ?? (g.kind === 'campaign' ? '(unnamed campaign)' : '(unnamed event)')
}

export function ReleaseEligibleBreakdownPanel({ preview, onRefresh }: { preview: ReleasePreviewResponse | null; onRefresh: () => void }) {
  // the last answer and the preview it was loaded for: loading = a newer preview than the answer's (no synchronous
  // setState in the effect); the previous figures stay on screen while the next snapshot loads
  const [result, setResult] = useState<{ for: ReleasePreviewResponse; data: ReleaseBreakdownResponse | null; error: string | null } | null>(null)
  const loading = preview !== null && result?.for !== preview
  const data = result?.data ?? null
  const error = result?.error ?? null
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>('amount_desc')
  const [page, setPage] = useState(1)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [rowPage, setRowPage] = useState<Record<string, number>>({})
  const [now, setNow] = useState(() => Date.now())

  // reload with every new preview (Refresh, or the refresh after a release run) — the two are always read together
  useEffect(() => {
    if (!preview) return
    let alive = true
    void (async () => {
      try {
        const token = await getAuth().currentUser?.getIdToken()
        const r = await fetch('/api/admin/finance/release-breakdown', { headers: token ? { authorization: `Bearer ${token}` } : {}, cache: 'no-store' })
        const body = await r.json().catch(() => ({})) as ReleaseBreakdownResponse & { error?: string }
        if (!alive) return
        if (!r.ok) { setResult({ for: preview, data: null, error: body.error ?? `HTTP ${r.status}` }); return }
        setResult({ for: preview, data: body, error: null }); setNow(Date.now())
      } catch (e) {
        if (alive) setResult({ for: preview, data: null, error: e instanceof Error ? e.message : 'network error' })
      }
    })()
    return () => { alive = false }
  }, [preview])

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(t)
  }, [])

  const groups = useMemo(() => {
    if (!data) return []
    const q = query.trim().toLowerCase()
    const hit = (g: BreakdownGroup) => !q || [g.entityName, g.entityId, g.organizerName, g.organizerUid, groupTitle(g)]
      .some(v => (v ?? '').toLowerCase().includes(q))
      || (g.kind === 'unmapped' && g.rows.some(r => [r.entityId, r.organizerUid].some(v => (v ?? '').toLowerCase().includes(q))))
    const [field, dir] = sort.split('_') as ['amount' | 'count', 'asc' | 'desc']
    const val = (g: BreakdownGroup) => (field === 'amount' ? g.amountPaise : g.transactions)
    // the data-issue group stays first: it must never sink out of sight
    return data.groups.filter(hit).sort((a, b) =>
      (a.kind === 'unmapped' ? -1 : 0) - (b.kind === 'unmapped' ? -1 : 0)
      || (dir === 'desc' ? val(b) - val(a) : val(a) - val(b)) || a.key.localeCompare(b.key))
  }, [data, query, sort])

  const pages = Math.max(1, Math.ceil(groups.length / GROUPS_PER_PAGE))
  const current = Math.min(page, pages)
  const visible = groups.slice((current - 1) * GROUPS_PER_PAGE, current * GROUPS_PER_PAGE)

  const drift = data && preview && data.state === 'exact' && preview.eligibleState === 'exact'
    && (data.totals.eligibleTransactions !== preview.eligibleTransactions || data.totals.eligibleAmountPaise !== preview.eligibleAmountPaise)
  const ageMs = data ? now - new Date(data.generatedAt).getTime() : 0
  const atLeast = data?.state === 'incomplete'

  return (
    <section aria-labelledby="release-breakdown-title" className="rounded-xl border border-border bg-card shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border px-5 py-4">
        <div className="flex items-center gap-3">
          <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <Layers className="size-4" aria-hidden />
          </div>
          <div>
            <h2 id="release-breakdown-title" className="text-[14px] font-semibold text-foreground">Eligible funds by event</h2>
            <p className="text-[12px] text-muted-foreground">Where the eligible amount comes from. View only — the release above stays one global action.</p>
          </div>
        </div>
        {data && (
          <p className="text-[11.5px] text-muted-foreground" title={`Rows paid on or before ${new Date(data.cutoff).toLocaleString('en-IN')} are eligible`}>
            Snapshot {dateTime(data.generatedAt)}
          </p>
        )}
      </div>

      <div className="space-y-4 px-5 py-5">
        {error && !loading && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
            <p><span className="font-semibold">The breakdown could not be loaded.</span> The event-wise figures are unknown — not zero. ({error})</p>
            <button type="button" onClick={onRefresh} className="rounded-md border border-current/30 px-3 py-1 text-[12.5px] font-medium hover:bg-red-100 dark:hover:bg-red-900/40">Try again</button>
          </div>
        )}

        {loading && !data ? (
          <div className="space-y-2" aria-busy="true">
            {[...Array(3)].map((_, i) => <div key={i} className="h-[58px] animate-pulse rounded-lg bg-muted" />)}
          </div>
        ) : data ? (
          <>
            {/* summary */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Tile label="Eligible events" value={String(data.totals.eligibleEvents)} atLeast={atLeast}
                note={[
                  data.totals.eligibleCampaigns > 0 ? `+ ${count(data.totals.eligibleCampaigns, 'donation campaign')}` : null,
                  data.totals.unmappedTransactions > 0 ? `+ ${count(data.totals.unmappedTransactions, 'transaction')} to review` : null,
                ].filter(Boolean).join(' · ') || undefined} />
              <Tile label="Eligible transactions" value={String(data.totals.eligibleTransactions)} atLeast={atLeast} />
              <Tile label="Eligible amount" value={money(data.totals.eligibleAmountPaise)} atLeast={atLeast} />
            </div>

            {/* reconciliation + freshness */}
            <div className="flex flex-col gap-2">
              {data.reconciliation.reconciled ? (
                <p className="flex items-center gap-1.5 text-[12.5px] text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-3.5 shrink-0" aria-hidden />
                  The groups add up to the eligible totals: {count(data.reconciliation.groupTransactions, 'transaction')}, {money(data.reconciliation.groupAmountPaise)}.
                </p>
              ) : (
                <p role="alert" className="flex items-center gap-1.5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12.5px] font-medium text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
                  <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                  The groups do not add up to the eligible totals ({count(data.reconciliation.groupTransactions, 'transaction')}, {money(data.reconciliation.groupAmountPaise)}). Do not rely on this breakdown.
                </p>
              )}
              {drift && (
                <Notice>
                  The eligible totals changed between the two reads (above: {count(preview!.eligibleTransactions, 'transaction')}, {money(preview!.eligibleAmountPaise)}).{' '}
                  <button type="button" onClick={onRefresh} className="font-semibold underline">Refresh both</button>
                </Notice>
              )}
              {!drift && ageMs > STALE_AFTER_MS && (
                <Notice>
                  This snapshot is {Math.floor(ageMs / 60_000)} minutes old — more transactions may have become eligible.{' '}
                  <button type="button" onClick={onRefresh} className="font-semibold underline">Refresh</button>
                </Notice>
              )}
              {atLeast && (
                <Notice>
                  More transactions match than one preview evaluates — these figures cover the oldest {data.scannedTransactions} (the limit is {data.scanCap}) and are lower bounds.
                </Notice>
              )}
              {data.issues.filter(i => data.reconciliation.reconciled || !i.startsWith('The breakdown does not add up')).map(i => <Notice key={i}>{i}</Notice>)}
            </div>

            {data.groups.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-border py-10 text-center">
                <CheckCircle2 className="mb-2 size-7 text-muted-foreground/40" aria-hidden />
                <p className="text-[13.5px] font-medium text-foreground">No funds are eligible for release right now.</p>
                <p className="mt-0.5 text-[12.5px] text-muted-foreground">Funds appear here once their hold period has passed.</p>
              </div>
            ) : (
              <>
                {/* toolbar */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <label className="relative flex-1">
                    <span className="sr-only">Search by event or organizer</span>
                    <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <input
                      type="search" value={query} placeholder="Search by event or organizer"
                      onChange={e => { setQuery(e.target.value); setPage(1) }}
                      className="h-9 w-full rounded-lg border border-border bg-background pl-8 pr-3 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                    />
                  </label>
                  <label className="flex items-center gap-2 text-[12.5px] text-muted-foreground">
                    Sort
                    <select value={sort} onChange={e => { setSort(e.target.value as SortKey); setPage(1) }}
                      className="h-9 rounded-lg border border-border bg-background px-2.5 text-[13px] text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                      {SORTS.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
                    </select>
                  </label>
                  {loading && <RefreshCw className="size-3.5 animate-spin text-muted-foreground" aria-label="Refreshing" />}
                </div>

                {groups.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border py-6 text-center text-[13px] text-muted-foreground">No event or organizer matches “{query}”.</p>
                ) : (
                  <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
                    {visible.map(g => (
                      <GroupItem key={g.key} g={g} open={!!open[g.key]} onToggle={() => setOpen(o => ({ ...o, [g.key]: !o[g.key] }))}
                        rowPage={rowPage[g.key] ?? 1} onRowPage={p => setRowPage(r => ({ ...r, [g.key]: p }))} />
                    ))}
                  </ul>
                )}

                {pages > 1 && (
                  <Pager page={current} pages={pages} total={groups.length} unit="groups" onPage={setPage} />
                )}
                <p className="text-[11.5px] text-muted-foreground">
                  A release run re-checks every transaction when it runs; a transaction the organizer’s pending balance cannot cover is refused and stays pending (see Release Management).
                </p>
              </>
            )}
          </>
        ) : null}
      </div>
    </section>
  )
}

function Tile({ label, value, note, atLeast }: { label: string; value: string; note?: string; atLeast?: boolean }) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 px-4 py-3">
      <p className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-[20px] font-bold leading-none tabular-nums text-foreground">
        {atLeast && <span className="mr-1 text-[12px] font-medium text-amber-700 dark:text-amber-300">at least</span>}
        {value}
      </p>
      {note && <p className="mt-1 text-[11.5px] text-muted-foreground">{note}</p>}
    </div>
  )
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
      {children}
    </p>
  )
}

function Pager({ page, pages, total, unit, onPage }: { page: number; pages: number; total: number; unit: string; onPage: (p: number) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[12.5px] text-muted-foreground">
      <span>Page {page} of {pages} · {total} {unit}</span>
      <div className="flex gap-2">
        <button type="button" disabled={page <= 1} onClick={() => onPage(page - 1)} className="rounded-md border border-border bg-card px-3 py-1 font-medium text-foreground hover:bg-muted disabled:opacity-40">Previous</button>
        <button type="button" disabled={page >= pages} onClick={() => onPage(page + 1)} className="rounded-md border border-border bg-card px-3 py-1 font-medium text-foreground hover:bg-muted disabled:opacity-40">Next</button>
      </div>
    </div>
  )
}

function GroupItem({ g, open, onToggle, rowPage, onRowPage }: { g: BreakdownGroup; open: boolean; onToggle: () => void; rowPage: number; onRowPage: (p: number) => void }) {
  const unmapped = g.kind === 'unmapped'
  const pages = Math.max(1, Math.ceil(g.rows.length / ROWS_PER_PAGE))
  const current = Math.min(rowPage, pages)
  const rows = g.rows.slice((current - 1) * ROWS_PER_PAGE, current * ROWS_PER_PAGE)
  const panelId = `release-group-${g.key.replace(/[^A-Za-z0-9_-]/g, '_')}`
  return (
    <li className={cn(unmapped && 'bg-amber-50/60 dark:bg-amber-900/10')}>
      <div className="flex items-start gap-3 px-4 py-3">
        <button type="button" onClick={onToggle} aria-expanded={open} aria-controls={panelId}
          aria-label={`${open ? 'Hide' : 'Show'} transactions of ${groupTitle(g)}`}
          className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border border-border bg-card text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
          <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} aria-hidden />
        </button>
        <div className="grid min-w-0 flex-1 grid-cols-1 gap-x-6 gap-y-1.5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_14rem]">
          {/* entity */}
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 truncate text-[13.5px] font-semibold text-foreground">
              {unmapped && <AlertTriangle className="size-3.5 shrink-0 text-amber-600" aria-hidden />}
              {g.kind === 'event' && g.entityId
                ? <Link href={`/admin/events/${encodeURIComponent(g.entityId)}`} className="truncate hover:text-primary hover:underline">{groupTitle(g)}</Link>
                : <span className="truncate">{groupTitle(g)}</span>}
              {g.kind === 'campaign' && <span className="shrink-0 rounded-full border border-border px-1.5 py-px text-[10.5px] font-medium text-muted-foreground">Campaign</span>}
            </p>
            {unmapped
              ? <p className="text-[12px] text-muted-foreground">Eligible transactions whose event or organizer reference needs review.</p>
              : <p className="truncate font-mono text-[11.5px] text-muted-foreground">{g.entityId}</p>}
          </div>
          {/* organizer */}
          <div className="min-w-0">
            {!unmapped && g.organizerUid && (
              <>
                <Link href={`/admin/organizers/${encodeURIComponent(g.organizerUid)}`} className="block truncate text-[13px] font-medium text-foreground hover:text-primary hover:underline">
                  {g.organizerName ?? '(unnamed organizer)'}
                </Link>
                <p className="truncate font-mono text-[11.5px] text-muted-foreground">{g.organizerUid}</p>
              </>
            )}
          </div>
          {/* figures */}
          <div className="text-left md:text-right">
            <p className="text-[14px] font-semibold tabular-nums text-foreground">{money(g.amountPaise)}</p>
            <p className="whitespace-nowrap text-[11.5px] tabular-nums text-muted-foreground">{count(g.transactions, 'transaction')}</p>
            <p className="whitespace-nowrap text-[11.5px] tabular-nums text-muted-foreground">
              {g.oldestPaidAt === g.latestPaidAt ? day(g.oldestPaidAt) : `${day(g.oldestPaidAt)} – ${day(g.latestPaidAt)}`}
            </p>
          </div>
        </div>
      </div>

      {open && (
        <div id={panelId} className="border-t border-border bg-background/60 px-4 py-3">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-left text-[12.5px]">
              <thead className="whitespace-nowrap text-muted-foreground">
                <tr>
                  <th className="py-1.5 pr-3 font-semibold">Reference</th>
                  {unmapped && <th className="py-1.5 pr-3 font-semibold">Event · Organizer</th>}
                  <th className="py-1.5 pr-3 text-right font-semibold">Gross</th>
                  <th className="py-1.5 pr-3 text-right font-semibold">Platform fee</th>
                  <th className="py-1.5 pr-3 text-right font-semibold">Gateway fee</th>
                  <th className="py-1.5 pr-3 text-right font-semibold">Refunds</th>
                  <th className="py-1.5 pr-3 text-right font-semibold">Net release</th>
                  <th className="py-1.5 pr-3 font-semibold">Captured</th>
                  <th className="py-1.5 pr-3 font-semibold">Eligible since</th>
                  <th className="py-1.5 font-semibold">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.id} className="border-t border-border/60 align-top">
                    <td className="whitespace-nowrap py-1.5 pr-3">
                      <p className="font-mono text-[11.5px] text-foreground">{r.reference ?? '—'}</p>
                      <p className="font-mono text-[10.5px] text-muted-foreground">{r.id}</p>
                    </td>
                    {unmapped && (
                      <td className="whitespace-nowrap py-1.5 pr-3">
                        <p className="font-mono text-[11.5px]"><span className="sr-only">Event </span>{r.entityId ?? 'no event'}</p>
                        <p className="font-mono text-[11.5px] text-muted-foreground"><span className="sr-only">Organizer </span>{r.organizerUid ?? 'no organizer'}</p>
                        {r.issue && <p className="text-[11.5px] font-medium text-amber-700 dark:text-amber-300">{ISSUE_LABEL[r.issue]}</p>}
                      </td>
                    )}
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(r.grossPaise)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{money(r.platformFeePaise)}</td>
                    <td className="py-1.5 pr-3 text-right tabular-nums" title={r.gatewayFeeSource === 'estimate' ? 'Estimated — the gateway’s actual fee was not recorded' : undefined}>
                      {money(r.gatewayFeePaise)}{r.gatewayFeeSource === 'estimate' && <span className="text-muted-foreground"> est.</span>}
                    </td>
                    <td className="py-1.5 pr-3 text-right tabular-nums">{r.refundReversalsPaise > 0 ? money(-r.refundReversalsPaise) : '—'}</td>
                    <td className="py-1.5 pr-3 text-right font-semibold tabular-nums">{money(r.releasablePaise)}</td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{dateTime(r.paidAt)}</td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{dateTime(r.eligibleAt)}</td>
                    <td className="py-1.5 whitespace-nowrap">{statusLabel(r.releaseStatus)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 && <div className="mt-3"><Pager page={current} pages={pages} total={g.rows.length} unit="transactions" onPage={onRowPage} /></div>}
        </div>
      )}
    </li>
  )
}
