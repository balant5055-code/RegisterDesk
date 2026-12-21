'use client'

// P2.1C · Settlement Queue — the Super Admin's platform-wide settlement register. One row = one ledger settlement
// (platformTransactions). READ-ONLY: no release, payout, refund or hold action lives here. Filters are applied on the
// server; pages come by cursor (never the whole ledger); the totals are server-side aggregates over the SAME filters,
// each with its own state — never summed from the loaded rows. A failed read shows why and no figure, never ₹0 / "none".

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { ListOrdered, RefreshCw } from 'lucide-react'
import { AdminToolbar, ErrorBanner, FilterTabs, LoadMoreButton, StatusPill, TableFrame, THead, Th, TBody, Tr, Td, type PillTone } from '@/components/admin'
import { MetricTile, StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { SettlementDetailDrawer } from '@/components/admin/finance-operations/SettlementDetailDrawer'
import {
  HOLD_LABEL, STATUS_LABEL, RELEASE_STATE_FILTER_LABEL, RELEASE_STATE_FILTER_HINT, RELEASE_STATE_OPTIONS, RELEASE_STATE_PARAM, releaseStateParamValue,
  type QueueStatus, type ReleaseStateValue,
} from '@/lib/settlements/settlementQueueLabels'
import type { SettlementQueueResponse } from '@/app/api/admin/finance/settlement-queue/route'
import type { SettlementQueueEventsResponse, SettlementQueueEventOption } from '@/app/api/admin/finance/settlement-queue/events/route'
import type { QueueRow } from '@/lib/settlements/settlementQueue'
import type { RangePreset } from '@/lib/finance/dateRange'
import { ROUTES } from '@/config/navigation'

async function authed(url: string): Promise<Response> {
  const user = getAuth().currentUser
  const token = user ? await user.getIdToken() : ''
  return fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
}

const PRESETS: { value: RangePreset; label: string }[] = [
  { value: 'all', label: 'All time' }, { value: 'today', label: 'Today' }, { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' }, { value: 'month', label: 'This month' }, { value: 'custom', label: 'Custom' },
]

interface Filters {
  organizer: { uid: string; label: string } | null
  event: { id: string; label: string } | null
  /** the Release state filter — stored platformTransactions.releaseStatus values */
  releaseStates: ReleaseStateValue[]
  held: 'any' | 'held' | 'not_held'
  released: 'any' | 'released' | 'not_released'
  disputeOnly: boolean
  range: RangePreset; from: string; to: string
  min: string; max: string
  sort: 'date' | 'amount'
  limit: number
}
const DEFAULTS: Filters = { organizer: null, event: null, releaseStates: RELEASE_STATE_OPTIONS.map(o => o.value), held: 'any', released: 'any', disputeOnly: false, range: 'all', from: '', to: '', min: '', max: '', sort: 'date', limit: 25 }

function toQuery(f: Filters, cursor: string | null): string {
  const p = new URLSearchParams()
  if (f.organizer) p.set('organizer', f.organizer.uid)
  if (f.event) p.set('event', f.event.id)
  const rs = releaseStateParamValue(f.releaseStates)
  if (rs) p.set(RELEASE_STATE_PARAM, rs)
  if (f.held !== 'any') p.set('held', f.held)
  if (f.released !== 'any') p.set('released', f.released)
  if (f.disputeOnly) p.set('dispute', 'only')
  if (f.range !== 'all') p.set('range', f.range)
  if (f.range === 'custom') { p.set('from', f.from); p.set('to', f.to) }
  if (f.min.trim()) p.set('min', f.min.trim())
  if (f.max.trim()) p.set('max', f.max.trim())
  // an amount range always orders by amount (the server requires it); only an explicit amount sort is sent otherwise
  if (f.sort === 'amount' && !f.min.trim() && !f.max.trim()) p.set('sort', 'amount')
  if (f.limit !== 25) p.set('limit', String(f.limit))
  if (cursor) p.set('cursor', cursor)
  return p.toString()
}

const STATUS_TONE: Record<QueueStatus, PillTone> = {
  pending: 'neutral', past_hold_period: 'info', held: 'warning', dispute_hold: 'warning', released: 'success', refunded: 'neutral', dispute_lost: 'danger', unknown: 'danger',
}
const istDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '—')
const Money = ({ v, est }: { v: number | null; est?: boolean }) =>
  v === null ? <span className="text-muted-foreground" title="Missing — not zero">—</span> : <span>{fullINR(v)}{est && <span className="ml-1 text-[10.5px] font-medium text-amber-700 dark:text-amber-300" title="The gateway's actual charge is not recorded — this is the recorded estimate">est.</span>}</span>

type Loaded = { ok: true; data: SettlementQueueResponse } | { ok: false; error: string; status: number }

export default function SettlementQueuePage({ initialEvent = null }: { initialEvent?: string | null } = {}) {
  const start: Filters = initialEvent ? { ...DEFAULTS, event: { id: initialEvent, label: initialEvent } } : DEFAULTS
  const [draft, setDraft] = useState<Filters>(start)
  const [applied, setApplied] = useState<Filters>(start)
  const [data, setData] = useState<SettlementQueueResponse | null>(null)
  const [rows, setRows] = useState<QueueRow[]>([])
  const [error, setError] = useState<{ text: string; validation: boolean } | null>(null)
  const [loading, setLoading] = useState(true)
  const [moreLoading, setMoreLoading] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  const fetchPage = useCallback(async (f: Filters, cursor: string | null): Promise<Loaded> => {
    try {
      const res = await authed(`/api/admin/finance/settlement-queue?${toQuery(f, cursor)}`)
      const body = await res.json().catch(() => ({})) as SettlementQueueResponse & { error?: string }
      return res.ok ? { ok: true, data: body } : { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status }
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error', status: 0 } }
  }, [])

  // a failed load DROPS the previous rows and totals — they belong to other filters and must not sit under the error
  const applyFirst = useCallback((r: Loaded) => {
    if (r.ok) { setData(r.data); setRows(r.data.list.rows); setError(null) }
    else { setData(null); setRows([]); setError({ text: r.error, validation: r.status === 400 }) }
    setLoading(false)
  }, [])

  useEffect(() => {
    let alive = true
    void fetchPage(DEFAULTS, null).then(r => { if (alive) applyFirst(r) })
    return () => { alive = false }
  }, [fetchPage, applyFirst])

  async function apply(f: Filters) {
    setApplied(f); setLoading(true)
    applyFirst(await fetchPage(f, null))
  }
  async function loadMore() {
    if (!data?.list.nextCursor) return
    setMoreLoading(true)
    const r = await fetchPage(applied, data.list.nextCursor)
    if (r.ok) { setData(r.data); setRows(prev => [...prev, ...r.data.list.rows]); setError(null) }
    else setError({ text: `The next page could not be loaded (${r.error}). The rows above are unchanged.`, validation: false })
    setMoreLoading(false)
  }

  const hasDate = draft.range !== 'all'
  const hasAmount = !!(draft.min.trim() || draft.max.trim())
  const conflict = hasDate && hasAmount
  // no release state selected matches nothing — never sent (an absent parameter would mean "every state")
  const noReleaseState = draft.releaseStates.length === 0
  const customReady = draft.range !== 'custom' || (/^\d{4}-\d{2}-\d{2}$/.test(draft.from) && /^\d{4}-\d{2}-\d{2}$/.test(draft.to))
  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(applied), [draft, applied])

  return (
    <div className="space-y-5">
      <AdminToolbar
        title="Settlement Queue" icon={ListOrdered}
        description="Every payment settlement on the platform — one row per ledger settlement. Read-only — actions stay in the Finance Console."
        actions={
          <button type="button" onClick={() => void apply(applied)} disabled={loading}
            className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm hover:bg-muted disabled:opacity-50">
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden /> Refresh
          </button>
        }
      />

      {/* ── filters ── */}
      <form
        aria-label="Settlement filters"
        className="space-y-3 rounded-xl border border-border bg-card p-4"
        onSubmit={e => { e.preventDefault(); if (!conflict && !noReleaseState && customReady) void apply(draft) }}
      >
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <OrganizerPicker value={draft.organizer} onChange={o => setDraft(d => ({ ...d, organizer: o, event: null }))} />
          <EventPicker organizerUid={draft.organizer?.uid ?? null} value={draft.event} onChange={ev => setDraft(d => ({ ...d, event: ev }))} />
        </div>

        <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
          <fieldset className="flex max-w-md flex-col gap-1" aria-describedby="sq-release-state-hint">
            <legend className="mb-1 text-[12px] font-medium text-muted-foreground">{RELEASE_STATE_FILTER_LABEL}</legend>
            <div className="flex flex-wrap gap-1.5">
              {RELEASE_STATE_OPTIONS.map(s => {
                const on = draft.releaseStates.includes(s.value)
                return (
                  <button key={s.value} type="button" aria-pressed={on}
                    onClick={() => setDraft(d => ({ ...d, releaseStates: on ? d.releaseStates.filter(x => x !== s.value) : [...d.releaseStates, s.value] }))}
                    className={`rounded-full border px-3 py-1.5 text-[12.5px] font-medium ${on ? 'border-primary/40 bg-primary/[0.08] text-primary' : 'border-border text-muted-foreground hover:text-foreground'}`}>
                    {s.label}
                  </button>
                )
              })}
            </div>
            <p id="sq-release-state-hint" className="text-[11.5px] text-muted-foreground">{RELEASE_STATE_FILTER_HINT}</p>
          </fieldset>
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Held
            <select value={draft.held} onChange={e => setDraft(d => ({ ...d, held: e.target.value as Filters['held'] }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground">
              <option value="any">Held or not</option><option value="held">Held</option><option value="not_held">Not held</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Released
            <select value={draft.released} onChange={e => setDraft(d => ({ ...d, released: e.target.value as Filters['released'] }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground">
              <option value="any">Released or not</option><option value="released">Released</option><option value="not_released">Not released</option>
            </select>
          </label>
          <label className="flex h-9 items-center gap-2 text-[13px] text-foreground">
            <input type="checkbox" checked={draft.disputeOnly} onChange={e => setDraft(d => ({ ...d, disputeOnly: e.target.checked }))} className="size-4" />
            Dispute hold only
          </label>
        </div>

        <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
          <div className="flex min-w-0 max-w-full flex-col gap-1">
            <span className="text-[12px] font-medium text-muted-foreground">Payment date (India time)</span>
            <FilterTabs options={PRESETS} value={draft.range} scrollable aria-label="Payment date range (India time)" onChange={v => setDraft(d => ({ ...d, range: v as RangePreset }))} />
          </div>
          {draft.range === 'custom' && (
            <>
              <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">From (IST)
                <input type="date" value={draft.from} onChange={e => setDraft(d => ({ ...d, from: e.target.value }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground" />
              </label>
              <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">To (IST, inclusive)
                <input type="date" value={draft.to} onChange={e => setDraft(d => ({ ...d, to: e.target.value }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground" />
              </label>
            </>
          )}
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Net from (₹)
            <input inputMode="decimal" value={draft.min} onChange={e => setDraft(d => ({ ...d, min: e.target.value }))} placeholder="0" className="h-9 w-28 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground" />
          </label>
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Net to (₹)
            <input inputMode="decimal" value={draft.max} onChange={e => setDraft(d => ({ ...d, max: e.target.value }))} placeholder="Any" className="h-9 w-28 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground" />
          </label>
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Order
            <select value={hasAmount ? 'amount' : draft.sort} disabled={hasAmount || hasDate} onChange={e => setDraft(d => ({ ...d, sort: e.target.value as Filters['sort'] }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground disabled:opacity-60">
              <option value="date">Newest payment first</option><option value="amount">Largest net first</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Rows per page
            <select value={draft.limit} onChange={e => setDraft(d => ({ ...d, limit: Number(e.target.value) }))} className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground">
              {[25, 50, 100].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>

        {noReleaseState && <p role="alert" className="text-[12.5px] text-rose-700 dark:text-rose-300">Choose at least one {RELEASE_STATE_FILTER_LABEL.toLowerCase()}.</p>}
        {conflict && <p role="alert" className="text-[12.5px] text-rose-700 dark:text-rose-300">Choose either a payment-date range or a net amount range — both together are not supported. Clear one of them.</p>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" disabled={conflict || noReleaseState || !customReady || loading} className="h-9 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground disabled:opacity-50">Apply filters</button>
          <button type="button" onClick={() => { setDraft(DEFAULTS); void apply(DEFAULTS) }} className="h-9 rounded-lg border border-border px-3 text-[13px] font-medium text-foreground hover:bg-muted">Reset</button>
          {dirty && <span className="text-[12px] text-muted-foreground">Filters changed — apply to update the list and totals.</span>}
        </div>
      </form>

      {error && <ErrorBanner>{error.validation ? error.text : `The settlement queue could not be loaded (${error.text}). Nothing is shown rather than a wrong or empty list — refresh to try again.`}</ErrorBanner>}

      {/* ── totals (server-side, same filters) ── */}
      {data && (
        <section aria-labelledby="sq-totals" className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 id="sq-totals" className="text-[14px] font-semibold text-foreground">Matching settlements</h2>
            <p className="text-[12px] text-muted-foreground">Read {istTime(data.readAt)}{data.holdHours !== null ? ` · current hold ${data.holdHours} h` : ''} · totals cover every matching settlement, not just the rows loaded</p>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <MetricTile letter="#" label="Settlements" m={data.totals.count} />
            <MetricTile letter="Σ" label="Organizer net (before refund reversals)" m={data.totals.net} />
          </div>
          {data.dispute && (
            <p className="text-[12px] text-muted-foreground">Dispute filter: {data.dispute.read} active dispute hold(s) read{data.dispute.capped ? ` — more than ${data.dispute.cap} exist, so every figure is a lower bound` : ''}.</p>
          )}
          {data.listIssues.length > 0 && (
            <div role="note" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
              <ul className="list-disc pl-4">{data.listIssues.map(i => <li key={i}>{i}</li>)}</ul>
            </div>
          )}
        </section>
      )}

      {/* ── the register ── */}
      <section aria-label="Settlements" className="space-y-3">
        {/* no rows → the state is shown at reading width (inside the 1,880px table it would sit off-screen) */}
        {(loading && !rows.length) || (error && !data) || data?.list.state === 'failed' || !rows.length ? (
          <div role="status" className="rounded-xl border border-border bg-card px-4 py-10 text-center text-[13.5px] text-muted-foreground">
            {loading && !rows.length ? 'Loading settlements…'
              : error && !data ? 'Not loaded — see the message above.'
              : data?.list.state === 'failed' ? <span className="text-rose-700 dark:text-rose-300">The settlements could not be read ({data.list.error}). Nothing is shown rather than an empty list.</span>
              : 'No settlements match these filters.'}
          </div>
        ) : (
        <TableFrame minWidth="min-w-[1880px]" aria-label="Settlement register">
          <THead>
            <Th>Organizer</Th><Th>Event</Th><Th>Settlement reference</Th><Th>Status</Th><Th>Gateway payment</Th><Th>Settlement period</Th>
            <Th align="right">Gross collection</Th><Th align="right">Platform fees</Th><Th align="right">Gateway fees</Th>
            <Th align="right">Refund deductions</Th><Th align="right">Organizer net</Th><Th align="right">Clawback deductions</Th>
            <Th align="right">Held</Th><Th align="right">Released</Th><Th align="right">Remaining payable</Th>
            <Th>Created</Th><Th>Updated</Th>
          </THead>
          <TBody>
            {rows.map(r => (
                <Tr key={r.id}>
                  <Td className="max-w-[180px]"><span className="block truncate" title={r.organizer.uid ?? ''}>{r.organizer.name ?? r.organizer.uid ?? '—'}</span></Td>
                  <Td className="max-w-[200px]"><span className="block truncate" title={r.event.id ?? ''}>{r.event.name ?? r.event.id ?? '—'}{r.event.type === 'campaign' ? ' (campaign)' : ''}</span></Td>
                  <Td>
                    <button type="button" onClick={() => setOpen(r.id)} className="whitespace-nowrap font-mono text-[12px] text-primary underline-offset-2 hover:underline" aria-label={`Open settlement ${r.id}`}>{r.id}</button>
                  </Td>
                  <Td>
                    <div className="flex flex-col items-start gap-1">
                      <StatusPill tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</StatusPill>
                      {r.holdKinds.length > 0 && <span className="whitespace-nowrap text-[11.5px] text-muted-foreground">{r.holdKinds.map(h => HOLD_LABEL[h]).join(' · ')}</span>}
                      {r.state !== 'exact' && <span title={r.issues.join('\n')}><StatePill state={r.state} /></span>}
                    </div>
                  </Td>
                  <Td className="font-mono text-[12px]">{r.gatewayPaymentId ?? '—'}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]" title="Payment date → earliest release under the current hold setting">{istDate(r.paidAt)} → {istDate(r.earliestReleaseAt)}</Td>
                  <Td align="right" className="tabular-nums"><Money v={r.amounts.grossPaise} /></Td>
                  <Td align="right" className="tabular-nums"><Money v={r.amounts.platformFeePaise} /></Td>
                  <Td align="right" className="tabular-nums"><Money v={r.amounts.gatewayFeePaise} est={r.amounts.gatewayFeeBasis === 'estimated'} /></Td>
                  <Td align="right" className="tabular-nums"><Money v={r.amounts.refundDeductionsPaise} /></Td>
                  <Td align="right" className="tabular-nums font-semibold"><Money v={r.amounts.netPaise} /></Td>
                  <Td align="right" className="tabular-nums">{r.release === 'joined' ? <Money v={r.clawbackPaise} /> : <span className="text-muted-foreground">—</span>}</Td>
                  <Td align="right" className="tabular-nums"><Money v={r.amounts.heldPaise} /></Td>
                  <Td align="right" className="tabular-nums">{r.release === 'missing' ? <span className="text-amber-700 dark:text-amber-300">Release record missing</span> : r.release === 'failed' ? <span className="text-rose-700 dark:text-rose-300" title="Not zero">Not read</span> : <Money v={r.releasedPaise} />}</Td>
                  <Td align="right" className="tabular-nums">{r.amounts.remaining.kind === 'organizer_level' ? <span className="text-muted-foreground" title="Released money is paid out from the organizer's wallet balance, not per payment">Organizer-level</span> : r.amounts.remaining.kind === 'not_payable' ? <span className="text-muted-foreground">Not payable</span> : <Money v={r.amounts.remaining.paise} />}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{istDate(r.createdAt)}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{istDate(r.updatedAt)}</Td>
                </Tr>
              ))}
          </TBody>
        </TableFrame>
        )}
        {data?.list.nextCursor && <LoadMoreButton onClick={() => void loadMore()} loading={moreLoading} label={`Load ${applied.limit} more`} />}
        {data && !data.list.nextCursor && rows.length > 0 && <p className="text-center text-[12px] text-muted-foreground">End of the list — {rows.length} settlement(s) shown.</p>}
      </section>

      <p className="text-[12px] text-muted-foreground">
        Figures are read from the ledger on request. Payouts are made from each organizer’s wallet balance and are not linked to individual payments.
        Actions stay in the <Link href={ROUTES.ADMIN_FINANCE} className="text-primary hover:underline">Finance Console</Link> · overview in <Link href={ROUTES.ADMIN_FINANCE_OPERATIONS} className="text-primary hover:underline">Financial Operations</Link>.
      </p>

      {open && <SettlementDetailDrawer ptxId={open} onClose={() => setOpen(null)} />}
    </div>
  )
}

// ── pickers (exact selection — the ledger is filtered by id, never by free text) ───────────────────────────────────

interface OrgHit { uid: string; name: string; email: string; organizationName: string }

function OrganizerPicker({ value, onChange }: { value: Filters['organizer']; onChange: (v: Filters['organizer']) => void }) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<OrgHit[] | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    const term = q.trim()
    if (term.length < 2) return
    let alive = true
    const t = setTimeout(async () => {
      try {
        const res = await authed(`/api/admin/organizers?search=${encodeURIComponent(term)}&pageSize=8`)
        const body = await res.json().catch(() => ({})) as { items?: OrgHit[]; error?: string }
        if (!alive) return
        if (res.ok) { setHits(body.items ?? []); setErr(null) } else { setHits(null); setErr(body.error ?? `HTTP ${res.status}`) }
      } catch (e) { if (alive) { setHits(null); setErr(e instanceof Error ? e.message : 'Network error') } }
    }, 300)
    return () => { alive = false; clearTimeout(t) }
  }, [q])
  if (value) return (
    <div className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Organizer
      <div className="flex h-9 items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/[0.05] px-2.5 text-[13px] text-foreground">
        <span className="truncate">{value.label}</span>
        <button type="button" onClick={() => onChange(null)} className="shrink-0 text-[12px] text-primary hover:underline" aria-label="Clear organizer filter">Clear</button>
      </div>
    </div>
  )
  return (
    <div className="relative flex flex-col gap-1">
      <label htmlFor="sq-org" className="text-[12px] font-medium text-muted-foreground">Organizer</label>
      <input id="sq-org" value={q} onChange={e => setQ(e.target.value)} placeholder="Search name, email or organization" autoComplete="off"
        className="h-9 rounded-lg border border-border bg-background px-2.5 text-[13px] text-foreground" />
      {q.trim().length >= 2 && (err || hits) && (
        <ul role="listbox" aria-label="Matching organizers" className="absolute top-full z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-lg">
          {err ? <li className="px-2 py-1.5 text-[12.5px] text-rose-700 dark:text-rose-300">Search failed ({err}).</li>
            : hits!.length === 0 ? <li className="px-2 py-1.5 text-[12.5px] text-muted-foreground">No organizer matches.</li>
            : hits!.map(h => (
              <li key={h.uid} role="option" aria-selected={false}>
                <button type="button" onClick={() => { onChange({ uid: h.uid, label: h.organizationName || h.name || h.email || h.uid }); setQ(''); setHits(null) }}
                  className="w-full rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-muted">
                  <span className="font-medium text-foreground">{h.organizationName || h.name || h.uid}</span> <span className="text-muted-foreground">{h.email}</span>
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  )
}

interface EventHit { slug: string; name: string; organizerUid: string | null }

function EventPicker({ organizerUid, value, onChange }: { organizerUid: string | null; value: Filters['event']; onChange: (v: Filters['event']) => void }) {
  const [opts, setOpts] = useState<{ list: SettlementQueueEventOption[]; truncated: boolean } | { error: string } | null>(null)
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<EventHit[] | { error: string } | null>(null)

  useEffect(() => {
    if (!organizerUid) return
    let alive = true
    void (async () => {
      try {
        const res = await authed(`/api/admin/finance/settlement-queue/events?organizer=${encodeURIComponent(organizerUid)}`)
        const body = await res.json().catch(() => ({})) as SettlementQueueEventsResponse & { error?: string }
        if (alive) setOpts(res.ok ? { list: body.events, truncated: body.truncated } : { error: body.error ?? `HTTP ${res.status}` })
      } catch (e) { if (alive) setOpts({ error: e instanceof Error ? e.message : 'Network error' }) }
    })()
    return () => { alive = false }
  }, [organizerUid])

  useEffect(() => {
    const term = q.trim()
    if (organizerUid || term.length < 2) return
    let alive = true
    const t = setTimeout(async () => {
      try {
        const res = await authed(`/api/admin/search/events?q=${encodeURIComponent(term)}`)
        const body = await res.json().catch(() => ({})) as { events?: EventHit[]; error?: string }
        if (alive) setHits(res.ok ? body.events ?? [] : { error: body.error ?? `HTTP ${res.status}` })
      } catch (e) { if (alive) setHits({ error: e instanceof Error ? e.message : 'Network error' }) }
    }, 300)
    return () => { alive = false; clearTimeout(t) }
  }, [q, organizerUid])

  if (value) return (
    <div className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Event
      <div className="flex h-9 items-center justify-between gap-2 rounded-lg border border-primary/40 bg-primary/[0.05] px-2.5 text-[13px] text-foreground">
        <span className="truncate">{value.label}</span>
        <button type="button" onClick={() => onChange(null)} className="shrink-0 text-[12px] text-primary hover:underline" aria-label="Clear event filter">Clear</button>
      </div>
    </div>
  )
  if (organizerUid) {
    const list = opts && 'list' in opts ? opts.list : null
    return (
      <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Event or campaign (this organizer)
        <select value="" disabled={!list} onChange={e => { const o = list?.find(x => x.id === e.target.value); if (o) onChange({ id: o.id, label: `${o.name}${o.type === 'campaign' ? ' (campaign)' : ''}` }) }}
          className="h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground disabled:opacity-60">
          <option value="">{!opts ? 'Loading…' : 'error' in opts ? `Could not load (${opts.error})` : list!.length ? 'All of this organizer’s events' : 'No events or campaigns'}</option>
          {list?.map(o => <option key={`${o.type}:${o.id}`} value={o.id}>{o.name}{o.type === 'campaign' ? ' (campaign)' : ''}</option>)}
        </select>
        {opts && 'list' in opts && opts.truncated && <span className="text-[11.5px]">Only the first 200 are listed.</span>}
      </label>
    )
  }
  return (
    <div className="relative flex flex-col gap-1">
      <label htmlFor="sq-ev" className="text-[12px] font-medium text-muted-foreground">Event</label>
      <input id="sq-ev" value={q} onChange={e => setQ(e.target.value)} placeholder="Search recent events, or type an exact event id" autoComplete="off"
        className="h-9 rounded-lg border border-border bg-background px-2.5 text-[13px] text-foreground" />
      {q.trim().length >= 2 && hits && (
        <ul role="listbox" aria-label="Matching events" className="absolute top-full z-20 mt-1 max-h-64 w-full overflow-y-auto rounded-lg border border-border bg-card p-1 shadow-lg">
          {'error' in hits ? <li className="px-2 py-1.5 text-[12.5px] text-rose-700 dark:text-rose-300">Search failed ({hits.error}).</li>
            : hits.length === 0 ? <li className="px-2 py-1.5 text-[12.5px] text-muted-foreground">No recent event matches — choose the organizer first to list all of theirs.</li>
            : hits.map(h => (
              <li key={h.slug} role="option" aria-selected={false}>
                <button type="button" onClick={() => { onChange({ id: h.slug, label: h.name }); setQ(''); setHits(null) }} className="w-full rounded-md px-2 py-1.5 text-left text-[12.5px] hover:bg-muted">
                  <span className="font-medium text-foreground">{h.name}</span> <span className="font-mono text-muted-foreground">{h.slug}</span>
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  )
}
