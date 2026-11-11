'use client'

// P2.1D · Holds & Liabilities — two separate views, each loaded (and failing) on its own:
//   Holds        — settlement amounts that EXIST and are restricted (never a liability, never added to one); categories
//                  overlap (a row can carry several holds) and are never added together.
//   Liabilities  — obligations recorded in their own collections, each with its lifecycle stage; lines that can describe
//                  the same obligation say so; there is no grand total.
// READ-ONLY: no release, payout, refund, hold or liability action. A failed figure shows "—" and why, never ₹0.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { RefreshCw, Scale, X } from 'lucide-react'
import { AdminToolbar, ErrorBanner, LoadMoreButton, StatusPill } from '@/components/admin'
import { MetricTile, MetricLine, StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { SettlementDetailDrawer } from '@/components/admin/finance-operations/SettlementDetailDrawer'
import { HOLD_CATEGORIES, LIABILITIES, LIABILITY_GROUPS, type LiabilityDef, type LiabilityStage, type RecordsCategory } from '@/lib/finance/holdsLiabilitiesDefs'
import type { HoldsLiabilitiesResponse } from '@/app/api/admin/finance/holds-liabilities/route'
import type { HoldsLiabilitiesRecordsResponse } from '@/app/api/admin/finance/holds-liabilities/records/route'
import type { HoldsResult, LiabilitiesResult, RecordRow } from '@/lib/finance/holdsLiabilities'
import { ROUTES } from '@/config/navigation'

async function authed(url: string): Promise<Response> {
  const user = getAuth().currentUser
  const token = user ? await user.getIdToken() : ''
  return fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
}

const STAGE_LABEL: Record<LiabilityStage, string> = {
  requested: 'Requested', approved: 'Approved', processing: 'Processing', failed: 'Failed', unresolved: 'Unresolved',
  partially_refunded: 'Partially refunded', outstanding: 'Outstanding', potential: 'Potential — not owed',
}
const FAILED_KIND: Array<{ key: string; label: string; records: RecordsCategory | null }> = [
  { key: 'failed_refund', label: 'Failed gateway refunds', records: 'failed_failed_refund' },
  { key: 'settlement_hold', label: 'Captured payments held for settlement review', records: 'failed_settlement_hold' },
  { key: 'duplicate_hold', label: 'Duplicate captures held', records: 'failed_duplicate_hold' },
  { key: 'duplicate_payment_hold', label: 'Duplicate payments held', records: 'failed_duplicate_payment_hold' },
  { key: 'license_payment_review', label: 'Licence payments held for review (platform)', records: 'failed_license_payment_review' },
  { key: 'unclassified', label: 'Other failed refunds (no recognised kind)', records: null },
]
const OTHER_LABEL: Record<string, string> = {
  externalUnderReview: 'Refunds made outside RegisterDesk, awaiting review', ledgerReversalBacklog: 'Ledger reversals queued',
  ledgerReversalNeedsReview: 'Ledger reversals needing review', holdClosureUnresolved: 'Refund hold closures refused or needing review',
  donationOpenAttempts: 'Donation refund attempts in flight', donationAccountingReview: 'Donation refunds needing accounting review',
  licenceRefundFailures: 'Licence refunds failed (platform)', licenceOrdersRefunding: 'Licence orders refunding (platform)',
  partialOperationsDirect: 'Partial refunds started directly by a Super Admin',
}
const labelOf = (key: string) => {
  const [base, sub] = key.split('.')
  const l = LIABILITIES.find(x => x.key === base)?.label
  if (base === 'refundRequests') return 'refund requests'
  if (base === 'failedRefunds') return sub === '*' ? 'failed refunds' : FAILED_KIND.find(f => f.key === sub)?.label ?? key
  return l ?? key
}

type Loaded<T> = { status: 'loading' } | { status: 'ok'; data: T } | { status: 'error'; error: string }

export default function HoldsLiabilitiesPage() {
  const [holds, setHolds] = useState<Loaded<HoldsResult>>({ status: 'loading' })
  const [liabs, setLiabs] = useState<Loaded<LiabilitiesResult>>({ status: 'loading' })
  const [records, setRecords] = useState<{ category: RecordsCategory; title: string } | null>(null)
  const [ledger, setLedger] = useState<string | null>(null)

  const fetchView = useCallback(async <K extends 'holds' | 'liabilities'>(view: K): Promise<Loaded<K extends 'holds' ? HoldsResult : LiabilitiesResult>> => {
    try {
      const res = await authed(`/api/admin/finance/holds-liabilities?view=${view}`)
      const body = await res.json().catch(() => ({})) as HoldsLiabilitiesResponse & { error?: string }
      if (!res.ok) return { status: 'error', error: body.error ?? `HTTP ${res.status}` }
      return { status: 'ok', data: ('holds' in body ? body.holds : (body as { liabilities: LiabilitiesResult }).liabilities) as never }
    } catch (e) { return { status: 'error', error: e instanceof Error ? e.message : 'Network error' } }
  }, [])

  // the fetches set no state themselves, so the mount effect only applies their results (react-hooks/set-state-in-effect)
  useEffect(() => {
    let alive = true
    void fetchView('holds').then(r => { if (alive) setHolds(r) })
    void fetchView('liabilities').then(r => { if (alive) setLiabs(r) })
    return () => { alive = false }
  }, [fetchView])

  async function refresh() {
    setHolds({ status: 'loading' }); setLiabs({ status: 'loading' })
    const [h, l] = await Promise.all([fetchView('holds'), fetchView('liabilities')])
    setHolds(h); setLiabs(l)
  }
  const loading = holds.status === 'loading' || liabs.status === 'loading'
  const open = (category: RecordsCategory, title: string) => setRecords({ category, title })

  return (
    <div className="space-y-6">
      <AdminToolbar
        title="Holds & Liabilities" icon={Scale}
        description="Restricted settlement amounts and outstanding financial obligations. Read-only — actions stay in the Finance Console."
        actions={
          <button type="button" onClick={() => void refresh()} disabled={loading}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted disabled:opacity-50">
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden /> Refresh
          </button>
        }
      />

      {/* ── HOLDS ── */}
      <section aria-labelledby="hl-holds" className="space-y-3">
        <div>
          <h2 id="hl-holds" className="text-[15px] font-semibold text-foreground">Holds</h2>
          <p className="text-[12.5px] text-muted-foreground">
            Settlement amounts that exist and are restricted from release — <strong className="font-semibold text-foreground">not liabilities</strong>.
            Each amount is what the release job would release for the row. A settlement with several holds appears in each category, so categories are never added together.
            {holds.status === 'ok' && <> Calculated {istTime(holds.data.calculatedAt)}.</>}
          </p>
        </div>
        {holds.status === 'loading' && <Skeleton />}
        {holds.status === 'error' && <ErrorBanner>The holds could not be loaded ({holds.error}). No figure is shown rather than a wrong one — refresh to try again.</ErrorBanner>}
        {holds.status === 'ok' && <HoldsView h={holds.data} open={open} />}
      </section>

      {/* ── LIABILITIES ── */}
      <section aria-labelledby="hl-liabs" className="space-y-3">
        <div>
          <h2 id="hl-liabs" className="text-[15px] font-semibold text-foreground">Outstanding liabilities</h2>
          <p className="text-[12.5px] text-muted-foreground">
            Obligations recorded in their own records, by lifecycle stage. Requested or processing refunds are not refunded money; lines marked “can overlap” may describe the same obligation — there is no grand total.
            {liabs.status === 'ok' && <> Calculated {istTime(liabs.data.calculatedAt)}.</>}
          </p>
        </div>
        {liabs.status === 'loading' && <Skeleton />}
        {liabs.status === 'error' && <ErrorBanner>The liabilities could not be loaded ({liabs.error}). No figure is shown rather than a wrong one — refresh to try again.</ErrorBanner>}
        {liabs.status === 'ok' && <LiabilitiesView l={liabs.data} open={open} />}
      </section>

      <p className="text-[12px] text-muted-foreground">
        Actions stay in the <Link href={ROUTES.ADMIN_FINANCE} className="text-primary hover:underline">Finance Console</Link> and <Link href="/admin/clawbacks" className="text-primary hover:underline">Clawbacks</Link> ·
        every settlement is in the <Link href={ROUTES.ADMIN_SETTLEMENT_QUEUE} className="text-primary hover:underline">Settlement Queue</Link> · overview in <Link href={ROUTES.ADMIN_FINANCE_OPERATIONS} className="text-primary hover:underline">Financial Operations</Link>.
      </p>

      {records && <RecordsDrawer category={records.category} title={records.title} onClose={() => setRecords(null)} onLedger={id => setLedger(id)} />}
      {ledger && <SettlementDetailDrawer ptxId={ledger} onClose={() => setLedger(null)} />}
    </div>
  )
}

const Skeleton = () => <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4" aria-label="Loading">{[0, 1, 2, 3].map(i => <div key={i} className="h-32 animate-pulse rounded-xl bg-muted" />)}</div>

const ViewButton = ({ onClick, label }: { onClick: () => void; label: string }) => (
  <button type="button" onClick={onClick} aria-label={label} className="mt-2 inline-flex min-h-[32px] items-center self-start rounded-lg border border-border px-2.5 text-[12px] font-medium text-primary hover:bg-muted">View records</button>
)

function HoldsView({ h, open }: { h: HoldsResult; open: (c: RecordsCategory, t: string) => void }) {
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <MetricTile letter="Σ" label="All held settlements (each once)" m={h.allHolds}>
          <p>Every held settlement counted once, at the amount the release job would release (never negative per settlement). Dispute-only holds on still-pending settlements are under Dispute holds.</p>
        </MetricTile>
        <section aria-label="How the hold categories overlap" className="rounded-xl border border-border bg-card p-4 text-[12.5px] text-muted-foreground shadow-sm">
          <div className="mb-1 flex items-center justify-between gap-2">
            <p className="text-[12px] font-medium">How the categories overlap</p><StatePill state={h.overlap.state} />
          </div>
          <p>{h.overlap.rowsRead === null ? 'The held settlements could not be read.' : <>{h.overlap.rowsRead} held settlement(s) read{h.overlap.capped ? ` — capped at ${h.overlap.cap.toLocaleString('en-IN')}` : ''}; <strong className="text-foreground">{h.overlap.multiHoldRows}</strong> carry more than one hold and appear in each of their categories.</>}</p>
          {h.overlap.issues.length > 0 && <ul className="mt-1 list-disc pl-4 text-amber-800 dark:text-amber-300">{h.overlap.issues.map(i => <li key={i}>{i}</li>)}</ul>}
          <div className="mt-2"><MetricLine label="Refund reviews on settlements already released (no hold amount)" m={h.releasedUnderReview} note="They restrict no unreleased money — the settlement stays released." /></div>
        </section>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {HOLD_CATEGORIES.map(c => (
          <MetricTile key={c.key} letter="H" label={c.label} m={h.categories[c.key]}>
            <p>{c.definition}</p>
            <ViewButton onClick={() => open(`hold_${c.key}`, c.label)} label={`View records: ${c.label}`} />
          </MetricTile>
        ))}
      </div>
    </div>
  )
}

function LiabilityLine({ d, m, open }: { d: LiabilityDef; m: LiabilitiesResult['lines'][string]; open: (c: RecordsCategory, t: string) => void }) {
  return (
    <div className="border-b border-border/60 py-1 last:border-0">
      <div className="flex items-center gap-2 pt-1">
        {d.deduction ? <StatusPill tone="success">Not owed</StatusPill>
          : <StatusPill tone={d.stage === 'failed' ? 'danger' : d.stage === 'unresolved' ? 'warning' : 'neutral'}>{STAGE_LABEL[d.stage]}</StatusPill>}
        {d.records && <button type="button" onClick={() => open(d.records!, d.label)} aria-label={`View records: ${d.label}`} className="inline-flex min-h-[32px] items-center rounded-md px-1.5 text-[12px] font-medium text-primary hover:bg-muted hover:underline">View records</button>}
      </div>
      <MetricLine label={d.label} m={m} note={`${d.definition}${d.overlaps.length ? ` Can overlap: ${d.overlaps.map(labelOf).join('; ')}.` : ''}`} />
    </div>
  )
}

function LiabilitiesView({ l, open }: { l: LiabilitiesResult; open: (c: RecordsCategory, t: string) => void }) {
  const groups = Object.entries(LIABILITY_GROUPS) as Array<[LiabilityDef['group'], string]>
  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
      {groups.map(([g, title]) => (
        <section key={g} aria-label={title} className="rounded-xl border border-border bg-card p-4 shadow-sm">
          <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
          {g === 'potential_exposure' && (
            <p role="note" className="mb-1 rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1.5 text-[12px] text-sky-900 dark:border-sky-800 dark:bg-sky-900/20 dark:text-sky-200">
              Possible future amounts — <strong className="font-semibold">not owed now</strong> and not part of the liabilities above. A dispute that is lost, or a recovery that becomes due, appears under Clawbacks.
            </p>
          )}
          {LIABILITIES.filter(d => d.group === g).map(d => <LiabilityLine key={d.key} d={d} m={l.lines[d.key]} open={open} />)}
          {g === 'failed_unresolved' && FAILED_KIND.map(f => (
            <div key={f.key} className="border-b border-border/60 py-1 last:border-0">
              <div className="flex items-center gap-2 pt-1">
                <StatusPill tone="danger">Failed / unresolved</StatusPill>
                {f.records && <button type="button" onClick={() => open(f.records!, f.label)} aria-label={`View records: ${f.label}`} className="inline-flex min-h-[32px] items-center rounded-md px-1.5 text-[12px] font-medium text-primary hover:bg-muted hover:underline">View records</button>}
              </div>
              {l.failedRefunds[f.key]
                ? <MetricLine label={f.label} m={l.failedRefunds[f.key]} note="failedRefunds open / review. Can overlap: refund requests that ended failed; cancellation liabilities." />
                : <p className="py-2 text-[12.5px] text-rose-700 dark:text-rose-300">{f.label}: could not be read — not zero.</p>}
            </div>
          ))}
        </section>
      ))}
      <section aria-label="Other refund exceptions" className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <h3 className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Other refund exceptions</h3>
        {Object.entries(l.otherRefundLines).map(([k, m]) => <MetricLine key={k} label={OTHER_LABEL[k] ?? k} m={m} />)}
        <div role="note" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <p className="font-semibold">Refund coverage is incomplete — these lines are not a platform-wide total.</p>
          <ul className="mt-1 list-disc pl-4">{l.coverage.gaps.map(g => <li key={g}>{g}</li>)}</ul>
        </div>
      </section>
    </div>
  )
}

function RecordsDrawer({ category, title, onClose, onLedger }: { category: RecordsCategory; title: string; onClose: () => void; onLedger: (id: string) => void }) {
  const [state, setState] = useState<{ rows: RecordRow[]; next: string | null; meta: HoldsLiabilitiesRecordsResponse | null; error: string | null; loading: boolean }>({ rows: [], next: null, meta: null, error: null, loading: true })
  const load = useCallback(async (cursor: string | null): Promise<{ ok: true; body: HoldsLiabilitiesRecordsResponse } | { ok: false; error: string }> => {
    try {
      const res = await authed(`/api/admin/finance/holds-liabilities/records?category=${category}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
      const body = await res.json().catch(() => ({})) as HoldsLiabilitiesRecordsResponse & { error?: string }
      return res.ok ? { ok: true, body } : { ok: false, error: body.error ?? `HTTP ${res.status}` }
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error' } }
  }, [category])
  useEffect(() => {
    let alive = true
    void load(null).then(r => {
      if (!alive) return
      setState(r.ok ? { rows: r.body.rows, next: r.body.nextCursor, meta: r.body, error: r.body.state === 'failed' ? r.body.error ?? 'read failed' : null, loading: false } : { rows: [], next: null, meta: null, error: r.error, loading: false })
    })
    return () => { alive = false }
  }, [load])
  async function more() {
    if (!state.next) return
    setState(s => ({ ...s, loading: true }))
    const r = await load(state.next)
    setState(s => r.ok && r.body.state !== 'failed'
      ? { rows: [...s.rows, ...r.body.rows], next: r.body.nextCursor, meta: r.body, error: null, loading: false }
      : { ...s, loading: false, error: `The next page could not be loaded (${r.ok ? r.body.error : r.error}). The rows above are unchanged.` })
  }
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal aria-label={`Records: ${title}`} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-background shadow-2xl">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <p className="text-[15px] font-bold text-foreground">{title}</p>
            <p className="text-[12px] text-muted-foreground">Read-only records{state.meta ? ` · read ${istTime(state.meta.calculatedAt)}` : ''}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close records" autoFocus className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 space-y-2 overflow-y-auto px-5 py-4">
          {state.meta && state.meta.state === 'lower_bound' && <p className="text-[12px] text-amber-800 dark:text-amber-300">{state.meta.issues.join(' ')}</p>}
          {state.meta?.issues.length && state.meta.state !== 'lower_bound' ? <p className="text-[12px] text-amber-800 dark:text-amber-300">{state.meta.issues.join(' ')}</p> : null}
          {state.error && !state.rows.length ? <p className="text-[12.5px] text-rose-700 dark:text-rose-300">The records could not be read ({state.error}). Nothing is shown rather than an empty list.</p>
            : state.loading && !state.rows.length ? <div className="h-16 animate-pulse rounded-lg bg-muted" aria-label="Loading" />
            : !state.rows.length ? <p className="text-[12.5px] text-muted-foreground">No records in this category.</p>
            : (
              <ul className="space-y-1.5">
                {state.rows.map(r => (
                  <li key={r.id} className="rounded-lg border border-border/70 px-3 py-2 text-[12.5px]">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 break-all font-mono text-[12px] text-foreground">{r.id}</span>
                      <span className="shrink-0 font-semibold tabular-nums">{r.amountPaise === null ? <span className="text-muted-foreground" title="Missing — not zero">—</span> : fullINR(r.amountPaise)}</span>
                    </div>
                    <p className="text-muted-foreground">{r.status ?? '—'} · organizer {r.organizerUid ?? '—'}{r.at ? ` · ${istTime(r.at)}` : ''}{r.registrationId ? ` · registration ${r.registrationId}` : ''}</p>
                    {Object.keys(r.amounts).length > 0 && <p className="text-muted-foreground">{Object.entries(r.amounts).map(([k, v]) => `${k} ${v === null ? '—' : fullINR(v)}`).join(' · ')}</p>}
                    {r.holdCategories && r.holdCategories.length > 1 && <p className="text-amber-800 dark:text-amber-300">Also in: {r.holdCategories.map(k => HOLD_CATEGORIES.find(c => c.key === k)?.label ?? k).join(', ')}</p>}
                    {r.flags.map(f => <p key={f} className="text-amber-800 dark:text-amber-300">{f}</p>)}
                    <div className="mt-1">
                      {r.ledger?.link === 'verified' ? <button type="button" onClick={() => onLedger(r.ledger!.id)} className="text-[12px] font-medium text-primary hover:underline" aria-label={`Open settlement ${r.ledger.id}`}>Open settlement {r.ledger.id}</button>
                        : r.ledger?.link === 'not_found' ? <span className="text-[12px] text-amber-800 dark:text-amber-300">Named settlement {r.ledger.id} does not exist</span>
                        : r.ledger?.link === 'unverified' ? <span className="text-[12px] text-amber-800 dark:text-amber-300">Settlement {r.ledger.id} could not be verified</span>
                        : <span className="text-[12px] text-muted-foreground">{r.linkNote ?? 'No settlement link'}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          {state.error && state.rows.length > 0 && <p className="text-[12.5px] text-rose-700 dark:text-rose-300">{state.error}</p>}
          {state.next && <LoadMoreButton onClick={() => void more()} loading={state.loading} />}
        </div>
      </div>
    </>
  )
}
