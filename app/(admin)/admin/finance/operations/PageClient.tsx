'use client'

// P2.1B · Financial Operations — the Super Admin's platform-wide view of settlement, release, payout and exceptions.
// READ-ONLY: no release, approve, mark-paid, hold or refund action lives here (those stay in the Finance Console and later
// phases). Every figure comes from GET /api/admin/finance/operations-overview with its own state — a failed figure shows
// "—" and why, never ₹0. Current balances are "as of" the calculation; the date filter applies only to the movement
// figures (released by release date, paid by payout date), in India-time calendar days.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { Gauge, RefreshCw } from 'lucide-react'
import { AdminToolbar, ErrorBanner, FilterTabs } from '@/components/admin'
import { MetricTile, MetricLine, StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { formatCompactINR } from '@/lib/finance/format'
import FinancialExports from '@/components/admin/finance-operations/FinancialExports'
import type { OperationsOverviewResponse } from '@/app/api/admin/finance/operations-overview/route'
import type { RangePreset } from '@/lib/finance/dateRange'

async function getToken() {
  const user = getAuth().currentUser
  return user ? user.getIdToken() : ''
}

const PRESETS: { value: RangePreset; label: string }[] = [
  { value: 'all', label: 'All time' }, { value: 'today', label: 'Today' }, { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' }, { value: 'month', label: 'This month' }, { value: 'custom', label: 'Custom' },
]

interface Query { range: RangePreset; from: string; to: string; eligible: boolean }
type Loaded = { ok: true; data: OperationsOverviewResponse } | { ok: false; error: string }

const REFUND_KIND_LABEL: Record<string, string> = {
  failed_refund: 'Failed gateway refunds', settlement_hold: 'Captured payments held for settlement review',
  duplicate_hold: 'Duplicate captures held', duplicate_payment_hold: 'Duplicate payments held',
  license_payment_review: 'Licence payments held for review (platform)', unclassified: 'Other failed refunds (no recognised kind)',
}
const REFUND_OP_LABEL: Record<string, { label: string; note?: string }> = {
  fullRefundsInFlight:      { label: 'Full refunds in flight (registrations refund pending)', note: 'Overlaps processing refund requests and pending manual refunds.' },
  gatewayPendingRecorded:   { label: 'Refunds accepted by the gateway, not yet confirmed', note: 'Only refunds started since partial refunds were introduced can be identified.' },
  recordsUnderReview:       { label: 'Refund records under review' },
  manualPending:            { label: 'Manual refunds awaiting completion' },
  externalUnderReview:      { label: 'Refunds made outside RegisterDesk, awaiting review' },
  ledgerReversalBacklog:    { label: 'Ledger reversals queued' },
  ledgerReversalNeedsReview:{ label: 'Ledger reversals needing review' },
  holdClosureUnresolved:    { label: 'Refund hold closures refused or needing review' },
  donationOpenAttempts:     { label: 'Donation refund attempts in flight' },
  donationAccountingReview: { label: 'Donation refunds needing accounting review' },
  licenceRefundFailures:    { label: 'Licence refunds failed (platform)' },
  licenceOrdersRefunding:   { label: 'Licence orders refunding (platform)' },
  partialOperationsDirect:  { label: 'Partial refunds started directly by a Super Admin', note: 'Not countable platform-wide — see coverage note.' },
}
const REQUEST_STATUS_LABEL: Record<string, string> = { pending_review: 'Awaiting review', approved: 'Approved, refund starting', processing: 'Refund processing at the gateway' }

export default function FinancialOperationsPage() {
  const [query, setQuery] = useState<Query>({ range: 'all', from: '', to: '', eligible: false })
  const [data, setData] = useState<OperationsOverviewResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  // the fetch sets no state, so the mount effect only applies its result (react-hooks/set-state-in-effect)
  const fetchOverview = useCallback(async (q: Query): Promise<Loaded> => {
    try {
      const p = new URLSearchParams({ range: q.range })
      if (q.range === 'custom') { p.set('from', q.from); p.set('to', q.to) }
      if (q.eligible) p.set('include', 'eligible')
      const res = await fetch(`/api/admin/finance/operations-overview?${p}`, { headers: { authorization: `Bearer ${await getToken()}` }, cache: 'no-store' })
      const body = await res.json().catch(() => ({})) as OperationsOverviewResponse & { error?: string }
      if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` }
      return { ok: true, data: body }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : 'Network error' }
    }
  }, [])
  const apply = useCallback((r: Loaded) => {
    // a failed load DROPS the previous figures: they belong to another request (possibly another range) and leaving
    // them under the error banner would show stale numbers as if current
    if (r.ok) { setData(r.data); setError(null) } else { setData(null); setError(r.error) }
    setLoading(false)
  }, [])
  useEffect(() => {
    let alive = true
    void fetchOverview({ range: 'all', from: '', to: '', eligible: false }).then(r => { if (alive) apply(r) })
    return () => { alive = false }
  }, [fetchOverview, apply])

  async function load(q: Query) {
    setQuery(q); setLoading(true)
    apply(await fetchOverview(q))
  }
  const customReady = query.range !== 'custom' || (/^\d{4}-\d{2}-\d{2}$/.test(query.from) && /^\d{4}-\d{2}-\d{2}$/.test(query.to))

  const c = data?.current, p = data?.period, x = data?.exceptions
  return (
    <div className="space-y-6">
      <AdminToolbar
        title="Financial Operations" icon={Gauge}
        description="Platform-wide settlement, release, payout and exception overview. Read-only — actions stay in the Finance Console."
        actions={
          <button type="button" onClick={() => void load(query)} disabled={loading || !customReady}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted disabled:opacity-50">
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden /> Refresh
          </button>
        }
      />
      <p className="-mt-3 text-[12.5px] text-muted-foreground">
        {data ? <>Calculated {istTime(data.calculatedAt)}. Figures are read on request — not live — and each is calculated independently.</> : loading ? 'Calculating…' : null}
      </p>

      {error && <ErrorBanner>The overview could not be loaded ({error}). No figure is shown rather than a wrong one — refresh to try again.</ErrorBanner>}

      {loading && !data ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">{[0, 1, 2, 3].map(i => <div key={i} className="h-36 animate-pulse rounded-xl bg-muted" />)}</div>
      ) : c && p && x && (
        <>
          {/* ── Current position ─────────────────────────────────────────── */}
          <section aria-labelledby="fo-current" className="space-y-3">
            <div>
              <h2 id="fo-current" className="text-[14px] font-semibold text-foreground">Current position</h2>
              <p className="text-[12.5px] text-muted-foreground">Balances as of {istTime(data!.calculatedAt)} — the date filter does not apply here.</p>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
              <MetricTile letter="A" label="Pending settlement" m={c.pending}>
                <p>Not yet released, after refund reversals.</p>
                {/* the held total carries its own state (a capped dispute read makes it a lower bound — shown, never as exact) */}
                <p>of which held: {c.held.total.valuePaise === null ? '—' : <span title={fullINR(c.held.total.valuePaise)}>{c.held.total.state === 'lower_bound' ? 'at least ' : ''}{formatCompactINR(c.held.total.valuePaise)}</span>} <StatePill state={c.held.total.state} /></p>
              </MetricTile>
              <MetricTile letter="B" label="Eligible for release" m={c.eligible}>
                {c.eligible.state === 'unavailable' ? (
                  <button type="button" onClick={() => void load({ ...query, eligible: true })} disabled={loading}
                    className="mt-1 rounded-lg border border-border bg-background px-2.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-50">
                    Calculate (reads up to {c.eligible.scanCap ?? 2000} rows)
                  </button>
                ) : (
                  <p>{c.eligible.matchedCount ?? '—'} row{c.eligible.matchedCount === 1 ? '' : 's'} match the release rules{c.eligible.state === 'lower_bound' ? `; ${c.eligible.scanCap} evaluated` : ''}.</p>
                )}
              </MetricTile>
              <MetricTile letter="C" label="Held settlement" m={c.held.total}>
                <p>Non-dispute holds: {c.held.nonDispute.valuePaise === null ? '—' : formatCompactINR(c.held.nonDispute.valuePaise)} <StatePill state={c.held.nonDispute.state} /></p>
                <p>Dispute-held: {c.held.disputeOnly.valuePaise === null ? '—' : formatCompactINR(c.held.disputeOnly.valuePaise)} <StatePill state={c.held.disputeOnly.state} /></p>
                {c.held.breakdown.state === 'ok'
                  ? <p>Rows by hold: refund review {c.held.breakdown.refundReview} · approval {c.held.breakdown.awaitingApproval} · integrity {c.held.breakdown.integrity} · other {c.held.breakdown.other}{c.held.breakdown.capped ? ' (at least)' : ''} — a row can carry several holds</p>
                  : <p>Rows by hold: could not be read</p>}
              </MetricTile>
              <MetricTile letter="D" label="Released, awaiting payout (requested)" m={c.awaitingPayout.requested}>
                <p>Payout requests pending or approved, not yet paid.</p>
              </MetricTile>
            </div>
            <div className="rounded-xl border border-dashed border-border bg-card/60 px-4 py-3">
              <MetricLine label="Available wallet balance (balance-based)" m={c.awaitingPayout.walletAvailable}
                note="Maintained organizer wallet balances — context only, not derived from the ledger and never added to the requested amount above." />
            </div>
          </section>

          {/* ── Movement in period ──────────────────────────────────────── */}
          <section aria-labelledby="fo-movement" className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 id="fo-movement" className="text-[14px] font-semibold text-foreground">Movement</h2>
                <p className="text-[12.5px] text-muted-foreground">
                  {p.range.fromDay ? `${p.range.fromDay} to ${p.range.toDay} (India time)` : 'All time'} · released by release date, paid by payout date
                </p>
              </div>
              <FilterTabs options={PRESETS} value={query.range} scrollable aria-label="Movement period (India time)"
                onChange={v => { const next = { ...query, range: v as RangePreset }; if (v === 'custom') setQuery(next); else void load(next) }} />
            </div>
            {query.range === 'custom' && (
              <form className="flex flex-wrap items-end gap-2 text-[12.5px]" onSubmit={e => { e.preventDefault(); if (customReady) void load(query) }}>
                <label className="flex flex-col gap-1 text-muted-foreground">From (IST)
                  <input type="date" value={query.from} onChange={e => setQuery(q => ({ ...q, from: e.target.value }))} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground" />
                </label>
                <label className="flex flex-col gap-1 text-muted-foreground">To (IST, inclusive)
                  <input type="date" value={query.to} onChange={e => setQuery(q => ({ ...q, to: e.target.value }))} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground" />
                </label>
                <button type="submit" disabled={!customReady || loading} className="h-9 rounded-lg border border-primary bg-primary/10 px-3 font-semibold text-primary disabled:opacity-50">Apply</button>
              </form>
            )}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <MetricTile letter="E" label="Released" m={p.released}>
                <p>Recovered debt at release: {p.recoveredDebt.valuePaise === null ? '—' : formatCompactINR(p.recoveredDebt.valuePaise)} <StatePill state={p.recoveredDebt.state} /></p>
                <p>Deleting an event or organizer removes its release records, which can lower historical totals.</p>
              </MetricTile>
              <MetricTile letter="F" label="Paid out" m={p.paidOut}>
                <p>Payouts a Super Admin confirmed as paid. Pending and approved payouts are not included.</p>
              </MetricTile>
            </div>
          </section>

          {/* ── Exceptions ───────────────────────────────────────────────── */}
          <section aria-labelledby="fo-exceptions" className="space-y-3">
            <div>
              <h2 id="fo-exceptions" className="text-[14px] font-semibold text-foreground"><span className="mr-1.5 font-mono text-[11px] text-muted-foreground/70">G</span>Failed or unresolved operations</h2>
              <p className="text-[12.5px] text-muted-foreground">Separate categories — counts and amounts are never added together. “Subset” lines are already inside the line above them.</p>
            </div>
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <div className="rounded-xl border border-border bg-card px-4 py-2 shadow-sm">
                <p className="pt-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Release</p>
                <MetricLine label="Open release failures" m={x.releaseFailures} />
                <p className="py-2 text-[12.5px] text-muted-foreground">
                  Last scheduled run: {x.lastScheduledRun === null ? 'never recorded' : 'lastRunAt' in x.lastScheduledRun
                    ? `${x.lastScheduledRun.state ?? '—'}${x.lastScheduledRun.lastRunAt ? `, ${istTime(x.lastScheduledRun.lastRunAt)}` : ''}` : 'could not be read'}
                </p>
              </div>
              <div className="rounded-xl border border-border bg-card px-4 py-2 shadow-sm">
                <p className="pt-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Payouts</p>
                <MetricLine label="Pending approval" m={x.payoutPending} />
                <MetricLine label="Approved, awaiting transfer confirmation" m={x.payoutApproved} />
                <MetricLine label="Under payout review (subset)" m={x.payoutReview} />
                <MetricLine label="Transfer exceptions awaiting Super Admin approval (subset)" m={x.transferExceptions} />
              </div>
              <div className="rounded-xl border border-border bg-card px-4 py-2 shadow-sm">
                <p className="pt-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Refunds</p>
                {Object.entries(x.failedRefunds).map(([k, m]) => <MetricLine key={k} label={REFUND_KIND_LABEL[k] ?? k} m={m} />)}
                {Object.entries(x.refundRequests).map(([k, m]) => <MetricLine key={k} label={`Refund requests — ${REQUEST_STATUS_LABEL[k] ?? k}`} m={m} note="Requested amounts, not refunded money." />)}
                {Object.entries(x.refundOperations ?? {}).map(([k, m]) => <MetricLine key={k} label={REFUND_OP_LABEL[k]?.label ?? k} m={m} note={REFUND_OP_LABEL[k]?.note} />)}
                {x.refundCoverage && !x.refundCoverage.complete && (
                  <div role="note" className="my-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                    <p className="font-semibold">Refund coverage is incomplete — these lines are not a platform-wide total.</p>
                    <ul className="mt-1 list-disc pl-4">{x.refundCoverage.gaps.map(g => <li key={g}>{g}</li>)}</ul>
                  </div>
                )}
              </div>
              <div className="rounded-xl border border-border bg-card px-4 py-2 shadow-sm">
                <p className="pt-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Financial review</p>
                <MetricLine label="Cancellation liabilities (released net)" m={x.cancellationLiabilities} />
                <MetricLine label="Dispute exposure (potential)" m={x.disputesProtected} note="What could be lost if the disputes are lost — not an amount owed now." />
                <MetricLine label="Disputes awaiting review" m={x.disputesInReview} />
                <MetricLine label="Clawback debt outstanding" m={x.clawbacks} />
              </div>
            </div>
          </section>

          {/* ── Where the detail lives ───────────────────────────────────── */}
          <section aria-labelledby="fo-links" className="rounded-xl border border-border bg-card px-4 py-3 text-[13px] shadow-sm">
            <h2 id="fo-links" className="text-[13px] font-semibold text-foreground">Detail and actions</h2>
            <p className="mt-1 text-muted-foreground">
              Every settlement, one row per payment, is listed (read-only) in the{' '}
              <Link href="/admin/finance/settlement-queue" className="font-medium text-primary hover:underline">Settlement Queue</Link>;
              holds and outstanding liabilities by category in{' '}
              <Link href="/admin/finance/holds-liabilities" className="font-medium text-primary hover:underline">Holds &amp; Liabilities</Link>;
              the release preview, runs and release records in{' '}
              <Link href="/admin/finance/release-management" className="font-medium text-primary hover:underline">Release Management</Link>;
              payout requests and their reconciliation in{' '}
              <Link href="/admin/finance/payout-management" className="font-medium text-primary hover:underline">Payout Management</Link>;
              cross-record checks and the exception queue in{' '}
              <Link href="/admin/finance/reconciliation" className="font-medium text-primary hover:underline">Reconciliation</Link>.
              Actions on the records are in the{' '}
              <Link href="/admin/finance" className="font-medium text-primary hover:underline">Finance Console</Link>{' '}
              (payouts, release engine, refund holds, refund requests) and{' '}
              <Link href="/admin/clawbacks" className="font-medium text-primary hover:underline">Clawbacks</Link>.
            </p>
          </section>
        </>
      )}
      {/* P2.1G — financial CSV exports (independent of the overview: they still work when it fails) */}
      <FinancialExports />
    </div>
  )
}
