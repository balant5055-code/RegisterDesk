'use client'

// RD-E360-P4 · Event 360 → Finance. One event's financial position and transaction health, READ-ONLY.
//
//   Summary        ledger money from the event analytics the page already holds (no second read) + record counts
//   Payments       payment attempts of this event, paged, filtered          (/finance?view=payments)
//   Refunds        the refund ledger of this event, paged, filtered         (/finance?view=refunds)
//   Issues         failed and unresolved records, each classified            (/finance?view=issues)
//
// Each section loads the first time it is opened and never again on its own: no polling, no refetch on focus.
// Nothing here can refund, release, pay out or adjust anything. Attendee personal data is never fetched.

import { useCallback, useEffect, useState } from 'react'
import {
  IndianRupee, Receipt, Undo2, AlertTriangle, ListChecks, Scale, Info,
} from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import { StatusPill, TableFrame, THead, Th, TBody, Tr, Td, TableStateRow, LoadMoreButton, type PillTone } from '@/components/admin'
import { GatewayVarianceCard } from '@/components/admin/GatewayVarianceCard'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { MaybeMoney } from '@/lib/finance/gatewayFee'
import type { FinanceSummary, FinanceIssues, PaymentRow, RefundRow, ScanPage } from '@/lib/admin/event360Finance'
import { CLASS_LABEL, HELD_PHASE_LABEL, PAYMENT_FILTERS, REFUND_FILTERS, type FinanceClass } from '@/lib/admin/event360FinanceModel'
import { financeLinks } from '@/lib/admin/financeDeepLink'
import { rupees, num, btnOutline, SectionTitle, Card, Row, Empty, DeepLink, LoadError } from './ui'

async function token(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

async function get<T>(url: string): Promise<{ data: T | null; error: string | null }> {
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${await token()}` }, cache: 'no-store' })
    const body = await res.json().catch(() => null) as (T & { error?: string }) | null
    if (!res.ok || !body) return { data: null, error: body?.error ?? `Request failed (${res.status})` }
    return { data: body, error: null }
  } catch {
    return { data: null, error: 'Network error — please try again.' }
  }
}

/** One lazy load: runs the first time `enabled` is true, then only on an explicit reload. */
export function useLazy<T>(url: string, enabled: boolean) {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: false })
  const [started, setStarted] = useState(false)
  const [attempt, setAttempt] = useState(0)
  if (enabled && !started) setStarted(true)
  useEffect(() => {
    if (!started) return
    let alive = true
    void Promise.resolve().then(async () => {
      if (!alive) return
      setState(s => ({ ...s, loading: true }))
      const r = await get<T>(url)
      if (alive) setState({ ...r, loading: false })
    })
    return () => { alive = false }
  }, [url, started, attempt])
  return { ...state, reload: useCallback(() => setAttempt(a => a + 1), []) }
}

const UNAVAILABLE = 'Unavailable'
const money = (m: MaybeMoney | undefined) => (m && m.ok ? rupees(m.paise) : UNAVAILABLE)
const count = (n: number | null | undefined) => (typeof n === 'number' ? num(n) : '—')
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—')
const TONE: Record<FinanceClass, PillTone> = {
  succeeded: 'success', completed: 'success', reconciled: 'success', refunded: 'info', pending: 'warning', pending_reconciliation: 'warning',
  payment_failed: 'danger', refund_failed: 'danger', confirmed_discrepancy: 'danger', closed: 'neutral', unknown: 'neutral',
}
const ClassPill = ({ c }: { c: FinanceClass }) => <StatusPill tone={TONE[c]} className="whitespace-nowrap">{CLASS_LABEL[c]}</StatusPill>
const selectCls = 'h-9 rounded-md border border-border bg-card px-2.5 text-[13px] text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30'
const PAYMENT_LABEL: Record<string, string> = { succeeded: 'Successful', pending: 'Pending', failed: 'Failed', held: 'Held for reconciliation' }
const REFUND_LABEL: Record<string, string> = { completed: 'Completed', pending: 'Pending reconciliation', failed: 'Failed', review: 'Under review', reconciled: 'Reconciled' }

type Section = 'summary' | 'payments' | 'refunds' | 'issues'
const SECTIONS: { key: Section; label: string }[] = [
  { key: 'summary', label: 'Summary' }, { key: 'payments', label: 'Payments' },
  { key: 'refunds', label: 'Refunds' }, { key: 'issues', label: 'Issues & reconciliation' },
]

/** Card-body note: the shared Empty carries no padding of its own. */
function CardNote({ children }: { children: React.ReactNode }) {
  return <div className="px-4 py-3"><Empty>{children}</Empty></div>
}

export function FinanceWorkspace({ slug, a }: { slug: string; a: EventAnalytics }) {
  const [section, setSection] = useState<Section>('summary')
  const [seen, setSeen] = useState<Set<Section>>(() => new Set(['summary']))
  const open = (s: Section) => { setSection(s); setSeen(x => (x.has(s) ? x : new Set(x).add(s))) }
  const links = financeLinks(slug)

  if (!a.financial) {
    return <Card title="Finance" icon={IndianRupee}><CardNote>Financial figures are shown to a Super Admin only.</CardNote></Card>
  }
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Finance sections" className="flex flex-wrap gap-1.5">
        {SECTIONS.map(s => (
          <button key={s.key} type="button" role="tab" aria-selected={section === s.key} onClick={() => open(s.key)}
            className={cn('rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition-colors',
              section === s.key ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground')}>
            {s.label}
          </button>
        ))}
      </div>
      {/* Mounted once opened (kept, hidden) so switching sections never re-reads. */}
      <div hidden={section !== 'summary'}><SummarySection slug={slug} a={a} onOpen={open} /></div>
      {seen.has('payments') && <div hidden={section !== 'payments'}><PaymentsSection slug={slug} /></div>}
      {seen.has('refunds') && <div hidden={section !== 'refunds'}><RefundsSection slug={slug} /></div>}
      {seen.has('issues') && <div hidden={section !== 'issues'}><IssuesSection slug={slug} /></div>}
      <Card title="Finance Console — this event" icon={Scale}>
        <div className="flex flex-col gap-2 p-4 sm:flex-row sm:flex-wrap sm:gap-5">
          <DeepLink href={links.failedRefunds} label="Held payments & failed refunds for this event" />
          <DeepLink href={links.refundRequests} label="Refund requests for this event" />
          <DeepLink href={links.settlementQueue} label="Settlement queue for this event" />
          <DeepLink href={links.reconciliation} label="Reconciliation exceptions for this event" />
        </div>
      </Card>
    </div>
  )
}

// ─── Summary ──────────────────────────────────────────────────────────────────────────────────

function Fig({ label, value, basis }: { label: string; value: string; basis: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-border bg-card p-3.5">
      <p className="truncate text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn('mt-1 truncate text-[19px] font-bold tabular-nums', value === UNAVAILABLE ? 'text-muted-foreground' : 'text-foreground')} title={value}>{value}</p>
      <p className="mt-0.5 text-[11px] leading-snug text-muted-foreground">{basis}</p>
    </div>
  )
}

function SummarySection({ slug, a, onOpen }: { slug: string; a: EventAnalytics; onOpen: (s: Section) => void }) {
  const f = a.financial!
  const s = useLazy<FinanceSummary>(`/api/admin/events/${encodeURIComponent(slug)}/finance?view=summary`, true)
  const p = s.data?.payments, r = s.data?.refunds
  return (
    <div className="space-y-4">
      <SectionTitle id="fin-money" title="Recorded money" hint="from the payment ledger and the refund ledger — Unavailable means it could not be read, never ₹0" />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-4 [&>*]:min-w-0">
        <Fig label="Gross collected" value={money(f.grossPaise)} basis="Ledger rows of successful payments" />
        <Fig label="Confirmed ticket revenue" value={money(f.confirmedRevenuePaise)} basis="Confirmed registrations" />
        <Fig label="Platform fee" value={money(f.platformFeePaise)} basis="Recorded on each ledger row" />
        <Fig label="GST on platform fee" value={money(f.gstPaise)} basis="Recorded on each ledger row" />
        <Fig label="Gateway fee" value={money(f.gatewayFeePaise)} basis="Ledger figure — compare with the gateway below" />
        <Fig label="Organizer net (ledger)" value={money(f.netPaise)} basis="Recorded net — not a payout or a settled amount" />
        <Fig label="Completed refunds" value={money(f.refundsPaise)} basis={`Refund ledger${typeof f.refundCount === 'number' ? ` · ${num(f.refundCount)} refund(s)` : ''}`} />
        <Fig label="Communication cost" value={money(f.communicationCostPaise)} basis="Messages charged for this event" />
      </div>

      <SectionTitle id="fin-counts" title="Transaction health" hint="record counts for this event" />
      {s.error && <LoadError onRetry={s.reload} busy={s.loading}>The record counts could not be loaded. {s.error}</LoadError>}
      <div className="grid gap-4 lg:grid-cols-3 [&>*]:min-w-0">
        <Card title="Payment attempts" icon={Receipt}>
          <dl className="space-y-1.5 px-4 py-3 text-[13px]">
            <Row label="Paid" value={count(p?.paid)} />
            <Row label="Checkout not completed" value={count(p?.created)} />
            <Row label="Failed" value={count(p?.failed)} />
            <Row label="Ended without a registration" value={count(p?.registration_failed)} />
            {s.data && (p?.registration_failed ?? 0) > 0 && (s.data.terminal ? <>
              {([['On hold — awaiting admin review', s.data.terminal.held], ['Refund in progress', s.data.terminal.refundInProgress], ['Returned in full', s.data.terminal.refunded],
                ['Declined or not captured', s.data.terminal.failed], ['Registered later', s.data.terminal.recovered]] as const)
                .filter(([, n]) => n > 0).map(([l, n]) => <div key={l} className="pl-3"><Row label={l} value={num(n)} /></div>)}
              {s.data.terminal.capped && <p className="text-[11.5px] text-muted-foreground">This breakdown covers the first 200 of them.</p>}
            </> : <p className="text-[11.5px] text-muted-foreground">How many of these are held or returned could not be read.</p>)}
          </dl>
          {(s.data?.terminal?.held ?? 0) > 0 && <div className="px-4 pb-2"><DeepLink href={financeLinks(slug).failedRefunds} label="Decide the held payments" /></div>}
          <div className="px-4 pb-3"><button type="button" className={btnOutline} onClick={() => onOpen('payments')}>View payments</button></div>
        </Card>
        <Card title="Refund ledger" icon={Undo2}>
          <dl className="space-y-1.5 px-4 py-3 text-[13px]">
            <Row label="Processed" value={count(r?.processed)} />
            <Row label="Linked (awaiting gateway confirmation where applicable)" value={count(r?.linked)} />
            <Row label="Recorded, not yet linked" value={count(r?.recorded)} />
            <Row label="Failed" value={count(r?.failed)} />
            <Row label="Under review" value={count(r?.reviewOpen)} />
          </dl>
          <div className="px-4 pb-3"><button type="button" className={btnOutline} onClick={() => onOpen('refunds')}>View refunds</button></div>
        </Card>
        <Card title="Outstanding obligations" icon={ListChecks}>
          {s.loading && !s.data ? <CardNote>Checking…</CardNote>
            : !s.data ? <CardNote>These checks could not be loaded.</CardNote>
            : s.data.obligationsError ? <CardNote>{s.data.obligationsError}</CardNote>
            : s.data.obligations && s.data.obligations.length === 0 ? <CardNote>None found — no unreleased settlement, uncredited payment or refund in flight.</CardNote>
            : <dl className="space-y-1.5 px-4 py-3 text-[13px]">{(s.data.obligations ?? []).map(o => <Row key={o.code} label={o.label} value={`${num(o.count)}${o.capped ? '+' : ''}`} />)}</dl>}
          <div className="px-4 pb-3"><button type="button" className={btnOutline} onClick={() => onOpen('issues')}>View issues</button></div>
        </Card>
      </div>
      <p className="flex items-start gap-1.5 text-[12px] text-muted-foreground"><Info className="mt-0.5 size-3.5 shrink-0" aria-hidden />
        Pending and failed payment AMOUNTS are not totalled: no existing index supports summing them for one event, so only their counts are shown. Settled, payable and reconciled figures are not derived here — see the Settlement Queue and Reconciliation links below.</p>
    </div>
  )
}

// ─── Paged lists ──────────────────────────────────────────────────────────────────────────────

interface Paged<T> { key: string; rows: T[]; meta: { next: string | null; scanCapped: boolean } | null; error: string | null; moreError: string | null }

/**
 * One filtered, paged list. Everything loaded belongs to the filters it was asked with (`key`): while other filters are
 * selected nothing of it is shown, extended or used as a cursor, and an answer that arrives late for them is discarded.
 */
function usePaged<T>(base: string, query: string) {
  const key = `${base}&${query}`
  const [state, setState] = useState<Paged<T> | null>(null)
  const [moreFor, setMoreFor] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let alive = true
    void get<ScanPage<T>>(key).then(r => {
      if (!alive) return
      setState(r.data
        ? { key, rows: r.data.rows, meta: { next: r.data.nextCursor, scanCapped: r.data.scanCapped }, error: null, moreError: null }
        : { key, rows: [], meta: null, error: r.error, moreError: null })
    })
    return () => { alive = false }
  }, [key, attempt])
  const mine = state?.key === key ? state : null
  const loadMore = async () => {
    const cursor = mine?.meta?.next
    if (!cursor || moreFor === key) return
    setMoreFor(key)
    const r = await get<ScanPage<T>>(`${key}&cursor=${encodeURIComponent(cursor)}`)
    setMoreFor(x => (x === key ? null : x))
    setState(x => (x?.key !== key || x.meta?.next !== cursor ? x      // the filters changed meanwhile: not this list's rows
      : r.data ? { key, rows: [...x.rows, ...r.data.rows], meta: { next: r.data.nextCursor, scanCapped: r.data.scanCapped }, error: null, moreError: null }
      : { ...x, moreError: r.error }))
  }
  const retry = () => { setState(null); setAttempt(a => a + 1) }
  return { rows: mine?.rows ?? [], meta: mine?.meta ?? null, loading: !mine, more: moreFor === key, error: mine?.error ?? null, moreError: mine?.moreError ?? null, loadMore, retry }
}

function DateFilters({ from, to, onFrom, onTo }: { from: string; to: string; onFrom: (v: string) => void; onTo: (v: string) => void }) {
  return <>
    <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">From<input type="date" value={from} onChange={e => onFrom(e.target.value)} className={selectCls} /></label>
    <label className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">To<input type="date" value={to} onChange={e => onTo(e.target.value)} className={selectCls} /></label>
  </>
}

function Footer({ shown, meta, more, onMore }: { shown: number; meta: { next: string | null; scanCapped: boolean } | null; more: boolean; onMore: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[12px] text-muted-foreground">
      <span>{shown > 0 && `${num(shown)} shown`}{meta?.scanCapped && ' · checked in batches — load more to continue'}</span>
      {meta?.next && <LoadMoreButton onClick={onMore} loading={more} />}
    </div>
  )
}

function PaymentsSection({ slug }: { slug: string }) {
  const [status, setStatus] = useState(''), [provider, setProvider] = useState(''), [from, setFrom] = useState(''), [to, setTo] = useState('')
  const q = new URLSearchParams(Object.entries({ status, provider, from, to }).filter(([, v]) => v)).toString()
  const l = usePaged<PaymentRow>(`/api/admin/events/${encodeURIComponent(slug)}/finance?view=payments`, q)
  return (
    <Card title="Payment transactions" icon={Receipt}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <select aria-label="Payment status" className={selectCls} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All payments</option>
          {PAYMENT_FILTERS.map(v => <option key={v} value={v}>{PAYMENT_LABEL[v]}</option>)}
        </select>
        <select aria-label="Gateway" className={selectCls} value={provider} onChange={e => setProvider(e.target.value)}>
          <option value="">Any gateway</option><option value="razorpay">Razorpay</option><option value="cashfree">Cashfree</option>
        </select>
        <DateFilters from={from} to={to} onFrom={setFrom} onTo={setTo} />
      </div>
      {l.error && <div className="px-4 pt-3"><LoadError onRetry={l.retry}>{l.error}</LoadError></div>}
      <TableFrame minWidth="min-w-[860px]">
        <THead><Th>Created</Th><Th>Order</Th><Th>Payment</Th><Th>Gateway</Th><Th align="right">Amount</Th><Th>Status</Th><Th>Registration</Th><Th>Note</Th></THead>
        <TBody>
          {l.loading ? <TableStateRow colSpan={8}>Loading payments…</TableStateRow>
            : l.error ? <TableStateRow colSpan={8}>The payments could not be loaded.</TableStateRow>
            : l.rows.length === 0 ? <TableStateRow colSpan={8}>No payment attempts match.</TableStateRow>
            : l.rows.map((r, i) => (
              <Tr key={`${r.orderRef}-${i}`}>
                <Td className="whitespace-nowrap text-[12.5px]">{when(r.createdAt)}</Td>
                <Td className="whitespace-nowrap font-mono text-[12px]">{r.orderRef ?? '—'}</Td>
                <Td className="whitespace-nowrap font-mono text-[12px]">{r.paymentRef ?? '—'}</Td>
                <Td className="text-[12.5px] capitalize">{r.provider ?? '—'}</Td>
                <Td align="right" className="tabular-nums">{rupees(r.amountPaise)}</Td>
                <Td><ClassPill c={r.cls} />{r.heldPhase && <p className="mt-0.5 text-[11px] text-muted-foreground">{HELD_PHASE_LABEL[r.heldPhase]}</p>}{r.refundStatus && <p className="mt-0.5 text-[11px] text-muted-foreground">Refund {r.refundStatus}</p>}</Td>
                <Td className="font-mono text-[11.5px] text-muted-foreground">{r.registrationId ?? '—'}</Td>
                <Td className="max-w-[220px] truncate text-[12px] text-muted-foreground" title={r.note ?? ''}>{r.note ?? '—'}</Td>
              </Tr>
            ))}
        </TBody>
      </TableFrame>
      {l.moreError && <div className="px-4 pt-3"><LoadError onRetry={() => void l.loadMore()} busy={l.more}>The next page could not be loaded. {l.moreError}</LoadError></div>}
      <Footer shown={l.rows.length} meta={l.meta} more={l.more} onMore={() => void l.loadMore()} />
    </Card>
  )
}

function RefundsSection({ slug }: { slug: string }) {
  const [status, setStatus] = useState(''), [from, setFrom] = useState(''), [to, setTo] = useState('')
  const q = new URLSearchParams(Object.entries({ status, from, to }).filter(([, v]) => v)).toString()
  const l = usePaged<RefundRow>(`/api/admin/events/${encodeURIComponent(slug)}/finance?view=refunds`, q)
  return (
    <Card title="Attendee refunds" icon={Undo2}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
        <select aria-label="Refund status" className={selectCls} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">All refunds</option>
          {REFUND_FILTERS.map(v => <option key={v} value={v}>{REFUND_LABEL[v]}</option>)}
        </select>
        <DateFilters from={from} to={to} onFrom={setFrom} onTo={setTo} />
        <span className="text-[12px] text-muted-foreground">Attendee ticket refunds only — unused service-allowance refunds are in the Business tab.</span>
      </div>
      {l.error && <div className="px-4 pt-3"><LoadError onRetry={l.retry}>{l.error}</LoadError></div>}
      <TableFrame minWidth="min-w-[900px]">
        <THead><Th>Created</Th><Th>Refund</Th><Th>Payment</Th><Th align="right">Amount</Th><Th>Status</Th><Th>Origin</Th><Th>Processed</Th><Th>Reason / review</Th></THead>
        <TBody>
          {l.loading ? <TableStateRow colSpan={8}>Loading refunds…</TableStateRow>
            : l.error ? <TableStateRow colSpan={8}>The refunds could not be loaded.</TableStateRow>
            : l.rows.length === 0 ? <TableStateRow colSpan={8}>No refunds match.</TableStateRow>
            : l.rows.map((r, i) => (
              <Tr key={`${r.refundRef}-${i}`}>
                <Td className="whitespace-nowrap text-[12.5px]">{when(r.createdAt)}</Td>
                <Td className="whitespace-nowrap font-mono text-[12px]">{r.refundRef ?? '—'}</Td>
                <Td className="whitespace-nowrap font-mono text-[12px]">{r.paymentRef ?? '—'}</Td>
                <Td align="right" className="tabular-nums">{rupees(r.amountPaise)}</Td>
                <Td><ClassPill c={r.cls} />{r.gatewayStatus && <p className="mt-0.5 text-[11px] text-muted-foreground">Gateway: {r.gatewayStatus}</p>}</Td>
                <Td className="text-[12.5px] capitalize">{r.origin ?? '—'}</Td>
                <Td className="whitespace-nowrap text-[12.5px]">{when(r.processedAt ?? r.failedAt)}</Td>
                <Td className="max-w-[240px] text-[12px] text-muted-foreground">
                  {r.failureReason ?? (r.reviewReasons.length ? r.reviewReasons.join(', ').replace(/_/g, ' ') : r.reviewClosedAt ? `Review closed ${when(r.reviewClosedAt)}` : '—')}
                </Td>
              </Tr>
            ))}
        </TBody>
      </TableFrame>
      {l.moreError && <div className="px-4 pt-3"><LoadError onRetry={() => void l.loadMore()} busy={l.more}>The next page could not be loaded. {l.moreError}</LoadError></div>}
      <Footer shown={l.rows.length} meta={l.meta} more={l.more} onMore={() => void l.loadMore()} />
    </Card>
  )
}

// ─── Issues & reconciliation ──────────────────────────────────────────────────────────────────

function IssuesSection({ slug }: { slug: string }) {
  const s = useLazy<FinanceIssues>(`/api/admin/events/${encodeURIComponent(slug)}/finance?view=issues`, true)
  const issues = s.data?.issues ?? []
  const groups = (['confirmed_discrepancy', 'refund_failed', 'payment_failed', 'pending_reconciliation', 'reconciled', 'closed', 'unknown'] as FinanceClass[])
    .map(c => ({ c, n: issues.filter(x => x.cls === c).length }))
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 [&>*]:min-w-0">
        {groups.slice(0, 4).map(g => <Fig key={g.c} label={CLASS_LABEL[g.c]} value={s.data ? num(g.n) : '—'} basis="Records in this list" />)}
      </div>
      {s.error && <LoadError onRetry={s.reload} busy={s.loading}>The issues could not be loaded. {s.error}</LoadError>}
      {s.data && s.data.failedSources.length > 0 && <LoadError onRetry={s.reload} busy={s.loading}>Could not read: {s.data.failedSources.join(', ')} — no verdict for those records.</LoadError>}
      <Card title="Failed and unresolved records" icon={AlertTriangle}>
        <TableFrame minWidth="min-w-[860px]">
          <THead><Th>Status</Th><Th>What</Th><Th>Reference</Th><Th align="right">Amount</Th><Th>When</Th><Th>Detail</Th></THead>
          <TBody>
            {!s.data ? <TableStateRow colSpan={6}>{s.error && !s.loading ? 'The issues could not be loaded.' : 'Loading…'}</TableStateRow>
              : issues.length === 0 ? <TableStateRow colSpan={6}>{s.data.failedSources.length ? 'Nothing found in the records that could be read.' : 'No failed or unresolved records found for this event.'}</TableStateRow>
              : issues.map((x, i) => (
                <Tr key={`${x.source}-${x.ref}-${i}`}>
                  <Td><ClassPill c={x.cls} /></Td>
                  <Td className="text-[13px]">{x.kind}</Td>
                  <Td className="whitespace-nowrap font-mono text-[12px]">{x.ref ?? '—'}</Td>
                  <Td align="right" className="tabular-nums">{rupees(x.amountPaise)}</Td>
                  <Td className="whitespace-nowrap text-[12.5px]">{when(x.at)}</Td>
                  <Td className="max-w-[260px] text-[12px] text-muted-foreground">{x.detail ?? '—'}</Td>
                </Tr>
              ))}
          </TBody>
        </TableFrame>
        {s.data && s.data.capped.length > 0 && <p className="px-4 py-3 text-[12px] text-muted-foreground">Showing the first 50 of: {s.data.capped.join(', ')}.</p>}
      </Card>
      <GatewayVarianceCard getToken={token} eventSlug={slug} scopeLabel="This event · lifetime" />
      <p className="text-[12px] text-muted-foreground">
        Statuses come from each record&apos;s own fields and, for a held payment, its hold record: &quot;Reconciled&quot; only where a review or hold record was closed; &quot;Confirmed discrepancy&quot; only where a refund review is open.
        The platform-wide reconciliation (payments ↔ registrations ↔ ledger) is not re-run per event — open the reconciliation link below for this event&apos;s exceptions.
      </p>
    </div>
  )
}
