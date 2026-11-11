'use client'

// P2.3 · WS1 + WS2 — the Financial Exception Inbox views used by the Reconciliation page:
//   DomainQueuesView — every persistent exception queue: live count, A–E class, severity, source and the link to its
//                      authoritative workflow (or "no workflow yet"); five queues open as paged listings here
//   CasesView        — administrative tracking cases (metadata only)
//   CaseDrawer       — one case: status, assignee, notes, evidence, history; DISMISS closes the tracking case ONLY
//   TrackButton      — opens (or shows) the case of one exception
//   DisputeDrawer    — P2.3 · WS4-A one payment dispute: evidence, protection, loss / reversal / clawback state, WS2 case
//                      controls, and the review ACKNOWLEDGEMENT (metadata only). WS4-B step 5: its "Financial actions"
//                      section mounts DisputeLossPanel (a separate file) — the only financial UI, POST …/loss only
//   RefundRecoveryPanel / RecheckButton — P2.3 · WS3 REPORT-ONLY gateway evidence checks (/api/admin/finance/refund-recovery):
//                      they READ the gateway and record evidence; they never retry, complete or conclude a refund
// Nothing here changes a financial record: every action goes to /api/admin/finance/exception-cases, which writes only the
// case document and its audit row.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { getAuth } from 'firebase/auth'
import { X } from 'lucide-react'
import { ErrorBanner, FilterTabs, LoadMoreButton, StatusPill, type PillTone } from '@/components/admin'
import { fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import { CLASSES, CLASS_LABEL, LISTINGS, type ExceptionClass, type ListingKey } from '@/lib/finance/exceptions/inboxRules'
import { CASE_STATUS_LABEL, type CaseStatus, type DerivedResolution } from '@/lib/finance/exceptions/caseRules'
import type { QueueCount } from '@/lib/finance/exceptions/inboxReads'
import type { CaseView } from '@/lib/finance/exceptions/caseService'
import { RECOVERY_CLASS_LABEL, type RecoveryClass } from '@/lib/refunds/refundRecoveryRules'
import type { RecoveryRunSummary } from '@/lib/refunds/refundRecoveryChecks'
import type { DisputeDetail } from '@/lib/disputes/disputeReview'
import DisputeLossPanel from '@/components/admin/finance-operations/DisputeLossPanel'

type Res<T> = { ok: true; body: T } | { ok: false; error: string; status: number }
async function call<T>(url: string, init?: { method: 'POST'; body: unknown }): Promise<Res<T>> {
  try {
    const user = getAuth().currentUser
    const res = await fetch(url, { method: init?.method ?? 'GET', cache: 'no-store', headers: { authorization: `Bearer ${user ? await user.getIdToken() : ''}`, ...(init ? { 'content-type': 'application/json' } : {}) }, ...(init ? { body: JSON.stringify(init.body) } : {}) })
    const body = await res.json().catch(() => ({})) as T & { error?: string }
    return res.ok ? { ok: true, body } : { ok: false, error: body.error ?? `HTTP ${res.status}`, status: res.status }
  } catch (e) { return { ok: false, error: e instanceof Error ? e.message : 'Network error', status: 0 } }
}
const rid = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().replace(/-/g, '') : `${Date.now()}${Math.random().toString(36).slice(2)}`).slice(0, 40)

const CLASS_TONE: Record<ExceptionClass, PillTone> = { A: 'neutral', B: 'info', C: 'danger', D: 'warning', E: 'success' }
const SEV_TONE: Record<string, PillTone> = { high: 'danger', medium: 'warning', low: 'neutral' }
export const CASE_TONE: Record<CaseStatus, PillTone> = { open: 'info', investigating: 'warning', awaiting_external: 'neutral', dismissed: 'neutral' }
const RESOLUTION: Record<DerivedResolution, { label: string; tone: PillTone }> = {
  reported: { label: 'Still reported by its source', tone: 'warning' }, no_longer_reported: { label: 'No longer reported (resolved at source)', tone: 'success' }, unknown: { label: 'Source status unknown', tone: 'neutral' },
}
const MONO = 'break-all font-mono text-[11.5px]'

// ─── domain queues ────────────────────────────────────────────────────────────────────────────────────────────────

export function DomainQueuesView({ onOpenCase }: { onOpenCase: (caseId: string) => void }) {
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; at: string; queues: QueueCount[] }>({ status: 'loading' })
  const [listing, setListing] = useState<{ key: ListingKey; filter: string } | null>(null)
  useEffect(() => {
    let alive = true
    void call<{ calculatedAt: string; queues: QueueCount[] }>('/api/admin/finance/reconciliation?view=queues').then(r => { if (alive) setS(r.ok ? { status: 'ok', at: r.body.calculatedAt, queues: r.body.queues } : { status: 'error', error: r.error }) })
    return () => { alive = false }
  }, [])
  if (s.status === 'loading') return <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Loading">{[0, 1, 2].map(i => <div key={i} className="h-28 animate-pulse rounded-xl bg-muted" />)}</div>
  if (s.status === 'error') return <ErrorBanner>The domain queues could not be read ({s.error}). No count is shown rather than a zero.</ErrorBanner>
  return (
    <div className="space-y-5">
      <p className="max-w-3xl text-[12.5px] text-muted-foreground">Every persistent financial exception queue, counted now ({istTime(s.at)}). Each keeps its own record and its own audited workflow — follow the link to act. Resolved exceptions are not listed: resolution is derived from each source.</p>
      <RefundRecoveryPanel onViewRecords={() => setListing({ key: 'refund_recovery', filter: 'inconclusive' })} />
      {listing && <ListingView key={`${listing.key}${listing.filter}`} listing={listing.key} initialFilter={listing.filter} onClose={() => setListing(null)} onOpenCase={onOpenCase} />}
      {CLASSES.filter(c => c !== 'E').map(c => {
        const qs = s.queues.filter(q => q.cls === c)
        if (!qs.length) return null
        return (
          <section key={c} aria-label={CLASS_LABEL[c]} className="space-y-2">
            <h3 className="flex items-center gap-2 text-[13px] font-semibold text-foreground"><StatusPill tone={CLASS_TONE[c]}>{c}</StatusPill>{CLASS_LABEL[c]}</h3>
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {qs.map(q => {
                const n = q.count.state === 'failed' ? null : q.count.count
                return (
                  <article key={q.key} aria-label={q.label} className="flex flex-col rounded-xl border border-border bg-card p-3.5 text-[12.5px]">
                    <div className="flex items-start justify-between gap-2"><h4 className="font-medium text-foreground">{q.label}</h4><StatusPill tone={SEV_TONE[q.severity]}>{q.severity}</StatusPill></div>
                    <p className="mt-1 text-[22px] font-semibold tabular-nums text-foreground">{n === null ? <span className="text-[13px] text-rose-700 dark:text-rose-300">count failed</span> : n}</p>
                    <p className="text-muted-foreground">{q.note}</p>
                    <p className="mt-1 text-[11.5px] text-muted-foreground">Source: {q.source}</p>
                    <div className="mt-2 flex flex-wrap gap-3">
                      {q.workflow?.inPage && q.listing ? <button type="button" onClick={() => setListing(q.listing!)} className="inline-flex min-h-[32px] items-center font-medium text-primary hover:underline">{q.workflow.label} →</button>
                        : q.workflow ? <Link href={q.workflow.href} className="inline-flex min-h-[32px] items-center font-medium text-primary hover:underline">{q.workflow.label} →</Link> : <span className="inline-flex min-h-[32px] items-center text-[11.5px] text-amber-800 dark:text-amber-300">No resolution workflow yet</span>}
                      {q.listing && (n ?? 0) > 0 && <button type="button" onClick={() => setListing(q.listing!)} className="inline-flex min-h-[32px] items-center font-medium text-primary hover:underline">View records</button>}
                    </div>
                  </article>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}

function ListingView({ listing, initialFilter, onClose, onOpenCase }: { listing: ListingKey; initialFilter: string; onClose: () => void; onOpenCase: (caseId: string) => void }) {
  const def = LISTINGS[listing]
  const [filter, setFilter] = useState(initialFilter)
  const [rows, setRows] = useState<Array<Record<string, unknown>>>([])
  const [next, setNext] = useState<string | null>(null)
  const [cases, setCases] = useState<Record<string, { caseId: string; status: CaseStatus }>>({})
  const [dispute, setDispute] = useState<string | null>(null)
  const [st, setSt] = useState<{ loading: boolean; error: string | null }>({ loading: true, error: null })
  const fetchPage = useCallback((cursor: string | null) => call<{ rows: Array<Record<string, unknown>>; nextCursor: string | null }>(`/api/admin/finance/reconciliation?view=listing&listing=${listing}&filter=${filter}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), [listing, filter])
  const apply = useCallback(async (r: Res<{ rows: Array<Record<string, unknown>>; nextCursor: string | null }>, cursor: string | null) => {
    if (!r.ok) { setSt({ loading: false, error: r.error }); return }
    setRows(p => (cursor ? [...p, ...r.body.rows] : r.body.rows)); setNext(r.body.nextCursor); setSt({ loading: false, error: null })
    const refs = r.body.rows.map(x => `${listing}:${String(x.id)}`)
    if (refs.length) {
      const c = await call<{ cases: Record<string, { caseId: string; status: CaseStatus }> }>(`/api/admin/finance/exception-cases?view=refs&source=domain&refs=${encodeURIComponent(refs.join(','))}`)
      if (c.ok) setCases(p => ({ ...p, ...c.body.cases }))
    }
  }, [listing])
  useEffect(() => { let alive = true; void fetchPage(null).then(r => { if (alive) void apply(r, null) }); return () => { alive = false } }, [fetchPage, apply])
  const loadMore = (cursor: string) => { setSt({ loading: true, error: null }); void fetchPage(cursor).then(r => apply(r, cursor)) }
  const fmt = (k: string, v: unknown) => (typeof v === 'number' && /Paise$/.test(k) ? fullINR(v) : typeof v === 'string' && /At$/.test(k) ? istTime(v) : Array.isArray(v) ? v.join(', ') : String(v))
  return (
    <section aria-label={def.label} className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[14px] font-semibold text-foreground">{def.label}</h3>
        <button type="button" onClick={onClose} aria-label="Close the listing" className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"><X className="size-4" aria-hidden /></button>
      </div>
      <FilterTabs options={def.filters.map(f => ({ value: f.key, label: f.label }))} value={filter} scrollable aria-label={`${def.label} filter`} onChange={v => { setRows([]); setSt({ loading: true, error: null }); setFilter(v) }} />
      {st.error && <ErrorBanner>These records could not be read ({st.error}). Nothing is shown rather than an empty list.</ErrorBanner>}
      {!st.error && !st.loading && rows.length === 0 && <p className="rounded-lg border border-border px-4 py-6 text-center text-[13px] text-muted-foreground">No record matches this filter.</p>}
      <ul className="space-y-1.5">
        {rows.map(x => {
          const ref = `${listing}:${String(x.id)}`, c = cases[ref]
          return (
            <li key={String(x.id)} className="rounded-lg border border-border px-3 py-2 text-[12.5px]">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <span className={MONO}>{def.collection}/{String(x.id)}</span>
                <span className="flex flex-wrap items-center gap-1.5">
                  {x.openException === true ? <StatusPill tone="warning">Open exception</StatusPill> : <StatusPill tone="success">Not an open exception</StatusPill>}
                  {listing === 'refund_recovery' && <StatusPill tone="neutral">Gateway evidence — not webhook-confirmed</StatusPill>}
                  {listing === 'disputes' && <button type="button" onClick={() => setDispute(String(x.id))} className="inline-flex min-h-[32px] items-center rounded-lg border border-border px-2.5 text-[12px] font-medium text-foreground hover:bg-muted">Open dispute</button>}
                  {listing === 'refund_recovery' && x.openException === true && typeof x.orderId === 'string' && typeof x.operationId === 'string' && <RecheckButton orderId={x.orderId} operationId={x.operationId} />}
                  {c ? <button type="button" onClick={() => onOpenCase(c.caseId)} className="min-h-[32px]"><StatusPill tone={CASE_TONE[c.status]}>Case: {CASE_STATUS_LABEL[c.status]}</StatusPill></button>
                    : x.openException === true && <TrackButton source="domain" exceptionRef={ref} title={`${def.label}: ${String(x.id)}`} onOpened={id => { setCases(p => ({ ...p, [ref]: { caseId: id, status: 'open' } })); onOpenCase(id) }} />}
                </span>
              </div>
              {listing === 'refund_recovery' && typeof x.classification === 'string' && <p className="mt-1 font-medium text-foreground">{RECOVERY_CLASS_LABEL[x.classification as RecoveryClass] ?? x.classification}</p>}
              <p className="mt-1 text-muted-foreground">{Object.entries(x).filter(([k]) => k !== 'id' && k !== 'openException').map(([k, v]) => `${k} ${fmt(k, v)}`).join(' · ')}</p>
            </li>
          )
        })}
      </ul>
      {next && <LoadMoreButton onClick={() => loadMore(next)} loading={st.loading} />}
      {dispute && <DisputeDrawer key={dispute} disputeId={dispute} onClose={() => setDispute(null)} onOpenCase={onOpenCase} />}
    </section>
  )
}

// ─── P2.3 · WS3 — report-only refund recovery ─────────────────────────────────────────────────────────────────────

const RECOVERY_NOTICE = 'This is an evidence check, not a refund retry. It reads Razorpay’s refund list and the payment for refund operations whose final result may have been missed, and records what it saw. A matching gateway refund does not complete the refund here — only the normal webhook confirmation does. Inconclusive results need further investigation (an empty or unreadable list never proves that no refund exists). No money is moved and no refund state is changed.'

function RefundRecoveryPanel({ onViewRecords }: { onViewRecords: () => void }) {
  const [busy, setBusy] = useState(false)
  const [out, setOut] = useState<{ ok: true; s: RecoveryRunSummary; audit: boolean } | { ok: false; error: string } | null>(null)
  const run = async () => {
    setBusy(true); setOut(null)
    const r = await call<{ summary: RecoveryRunSummary; auditRecorded: boolean }>('/api/admin/finance/refund-recovery', { method: 'POST', body: { action: 'run', mode: 'report' } })
    setBusy(false)
    setOut(r.ok ? { ok: true, s: r.body.summary, audit: r.body.auditRecorded } : { ok: false, error: r.error })
  }
  const s = out?.ok ? out.s : null
  return (
    <section aria-label="Refund recovery evidence" className="space-y-2 rounded-xl border border-border bg-card p-4 text-[12.5px]">
      <h3 className="text-[14px] font-semibold text-foreground">Refund recovery evidence (read-only)</h3>
      <p role="note" className="rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-200">{RECOVERY_NOTICE}</p>
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy} onClick={() => void run()} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">{busy ? 'Checking the gateway…' : 'Run evidence check (up to 25 operations)'}</button>
        <button type="button" onClick={onViewRecords} className="inline-flex min-h-[36px] items-center font-medium text-primary hover:underline">View evidence records</button>
      </div>
      {out && !out.ok && <ErrorBanner>The evidence check failed ({out.error}). Nothing was changed.</ErrorBanner>}
      {s && (
        <p aria-live="polite" className="text-muted-foreground">
          Checked {s.checked} of {s.discovered} operation(s) awaiting a gateway result · matching refund found {s.byClassification.match_found} · inconclusive {s.recorded - s.byClassification.match_found}
          {' '}· not yet eligible {s.notYetEligible} · waiting for back-off {s.deferredBackoff}{s.lookupTimeouts ? ` · gateway timeouts ${s.lookupTimeouts}` : ''}
          {s.gatewayHalted ? ' · stopped after repeated gateway timeouts' : ''}{s.stoppedByBudget ? ' · stopped at the time budget' : ''}{s.stoppedByLimit ? ' · stopped at 25 operations' : ''}
          {s.discoveryCapped || s.pointerErrors.length ? ' · discovery was incomplete this run' : ''}{out?.ok && !out.audit ? ' · the audit row could not be written (recorded for review)' : ''}
        </p>
      )}
    </section>
  )
}

function RecheckButton({ orderId, operationId }: { orderId: string; operationId: string }) {
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  return (
    <span className="inline-flex flex-col items-end">
      <button type="button" disabled={busy} onClick={async () => {
        setBusy(true); setMsg(null)
        const r = await call<{ outcome: string; check?: { classification: string | null }; reason?: string; eligibleAt?: string }>('/api/admin/finance/refund-recovery', { method: 'POST', body: { action: 'check', mode: 'report', orderId, operationId, requestId: rid() } })
        setBusy(false)
        if (!r.ok) setMsg({ tone: 'err', text: r.error })
        else if (r.body.outcome === 'deferred') setMsg({ tone: 'ok', text: `Not yet eligible — deferred until ${istTime(r.body.eligibleAt ?? '')}` })
        else setMsg({ tone: 'ok', text: RECOVERY_CLASS_LABEL[(r.body.check?.classification ?? '') as RecoveryClass] ?? 'Recorded' })
      }} className="inline-flex min-h-[32px] items-center rounded-lg border border-border px-2.5 text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-60">{busy ? 'Reading the gateway…' : 'Re-check gateway evidence'}</button>
      {msg && <span role={msg.tone === 'err' ? 'alert' : 'status'} className={msg.tone === 'err' ? 'text-[11.5px] text-rose-700 dark:text-rose-300' : 'text-[11.5px] text-muted-foreground'}>{msg.text}</span>}
    </span>
  )
}

// ─── P2.3 · WS4-A — the dispute detail drawer ─────────────────────────────────────────────────────────────────────

const yesNo = (v: boolean | null | undefined) => (v === true ? 'yes' : v === false ? 'no' : '—')
const money = (v: number | null | undefined) => (typeof v === 'number' ? fullINR(v) : '—')

function Facts({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-[minmax(0,11rem)_minmax(0,1fr)] gap-x-3 gap-y-1">
      {rows.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0 break-words text-foreground">{v}</dd></div>)}
    </dl>
  )
}

function DisputeDrawer({ disputeId, onClose, onOpenCase }: { disputeId: string; onClose: () => void; onOpenCase: (caseId: string) => void }) {
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; d: DisputeDetail }>({ status: 'loading' })
  const [caseRef, setCaseRef] = useState<{ caseId: string; status: CaseStatus } | null>(null)
  const [tick, setTick] = useState(0)
  const [reason, setReason] = useState('')
  const [ack, setAck] = useState<{ busy: boolean; msg: { tone: 'ok' | 'err'; text: string } | null }>({ busy: false, msg: null })
  const ref = `disputes:${disputeId}`
  useEffect(() => {
    let alive = true
    void call<{ dispute: DisputeDetail }>(`/api/admin/disputes/${encodeURIComponent(disputeId)}`).then(r => { if (alive) setS(r.ok ? { status: 'ok', d: r.body.dispute } : { status: 'error', error: r.error }) })
    void call<{ cases: Record<string, { caseId: string; status: CaseStatus }> }>(`/api/admin/finance/exception-cases?view=refs&source=domain&refs=${encodeURIComponent(ref)}`).then(r => { if (alive && r.ok) setCaseRef(r.body.cases[ref] ?? null) })
    return () => { alive = false }
  }, [disputeId, ref, tick])
  const acknowledge = async () => {
    setAck({ busy: true, msg: null })
    const r = await call<{ replayed: boolean }>(`/api/admin/disputes/${encodeURIComponent(disputeId)}`, { method: 'POST', body: { action: 'acknowledge', reason, requestId: rid() } })
    setAck({ busy: false, msg: r.ok ? { tone: 'ok', text: 'Review acknowledged. Nothing financial changed.' } : { tone: 'err', text: r.error } })
    if (r.ok) { setReason(''); setTick(t => t + 1) }
  }
  const len = reason.trim().length
  return (
    <div role="dialog" aria-modal="true" aria-label={`Dispute ${disputeId}`} className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={onClose}>
      <div className="h-full w-full max-w-2xl overflow-y-auto bg-background p-5 text-[12.5px] shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between gap-2">
          <div><h2 className="text-[15px] font-semibold text-foreground">Payment dispute</h2><p className={MONO}>paymentDisputes/{disputeId}</p></div>
          <button type="button" onClick={onClose} aria-label="Close" className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"><X className="size-4" aria-hidden /></button>
        </div>
        {s.status === 'loading' && <div className="mt-4 h-40 animate-pulse rounded-xl bg-muted" aria-label="Loading" />}
        {s.status === 'error' && <div className="mt-4"><ErrorBanner>The dispute could not be read ({s.error}).</ErrorBanner></div>}
        {s.status === 'ok' && (() => {
          const d = s.d
          return (
            <div className="mt-4 space-y-5">
              <div className="flex flex-wrap gap-1.5">
                <StatusPill tone={d.status === 'won' ? 'success' : d.status === 'lost' ? 'danger' : d.status === 'review' ? 'warning' : 'info'}>{d.status ?? 'unknown'}</StatusPill>
                {d.holdActive && <StatusPill tone="warning">{d.protection === 'reservation' ? 'Reserving funds' : 'Holding funds'}</StatusPill>}
                {d.reviewOpen && <StatusPill tone="warning">In review</StatusPill>}
                {d.status === 'lost' && <StatusPill tone={d.lossApplied ? 'neutral' : 'danger'}>{d.lossApplied ? 'Loss applied' : 'Loss NOT applied'}</StatusPill>}
              </div>

              <section aria-label="Gateway evidence" className="space-y-1.5">
                <h3 className="font-semibold text-foreground">Gateway (as reported by Razorpay — unverified)</h3>
                <Facts rows={[
                  ['Gateway status', d.lastEntityStatus ?? '—'], ['Phase', d.phase ?? '—'], ['Reason code', d.reasonCode ?? '—'], ['Last event', d.lastEventType ?? '—'],
                  ['Disputed amount', <>{money(d.disputedAmountPaise)} <span className="text-muted-foreground">(gateway-reported; sizes the protection only)</span></>],
                  ['Lost amount', d.gatewayLostAmountPaise === null ? '—' : <>{money(d.gatewayLostAmountPaise)} <span className="text-amber-800 dark:text-amber-300">(gateway-reported, UNVERIFIED)</span></>],
                  ['Amount deducted', d.gatewayAmountDeductedPaise === null ? '—' : <>{money(d.gatewayAmountDeductedPaise)} <span className="text-amber-800 dark:text-amber-300">(gateway-reported, UNVERIFIED)</span></>],
                ]} />
              </section>

              <section aria-label="RegisterDesk records" className="space-y-1.5">
                <h3 className="font-semibold text-foreground">RegisterDesk records (authoritative)</h3>
                <Facts rows={[
                  ['Protection', `${d.protection ?? 'none'} · ${d.holdActive ? 'active' : 'not active'}`],
                  ['Organizer share protected', money(d.exposurePaise)],
                  ['Settlement', d.settlement ? (d.settlement.exists ? `${d.settlement.status ?? '—'} · release ${d.settlement.releaseStatus ?? '—'} · net ${money(d.settlement.netSettlementPaise)}` : 'row missing') : '—'],
                  ['Hold on the row', d.settlement ? `${yesNo(d.settlement.holdOnRowForThisDispute)}${d.settlement.otherDisputeHolds ? ` · ${d.settlement.otherDisputeHolds} other dispute hold(s)` : ''}${d.settlement.otherHolds.length ? ` · also held: ${d.settlement.otherHolds.join(', ')}` : ''}` : '—'],
                  ['Reserved against payouts', d.settlement ? money(d.settlement.reservedNetPaise) : '—'],
                  ['Loss applied', yesNo(d.lossApplied)],
                  ['Reversal', d.loss ? `reversed here ${yesNo(d.loss.reversed)} · row ${d.loss.rowStatus ?? '—'} · insolvent ${yesNo(d.loss.insolvent)}` : '—'],
                  ['Organizer debited', <>{money(d.organizerDebitedPaise)} <span className="text-muted-foreground">(ledger)</span></>],
                  ...(d.lossError ? [['Reversal refused', <span key="e" className="text-rose-700 dark:text-rose-300">{d.lossError}</span>] as [string, React.ReactNode]] : []),
                  ['Clawback', d.clawback ? (d.clawback.exists ? `${d.clawback.status ?? '—'} · ${d.clawback.reason ?? '—'} · outstanding ${money(d.clawback.outstandingPaise)}` : 'none') : '—'],
                ]} />
                <p className="text-[11.5px] text-muted-foreground">Ids: <span className={MONO}>{[d.ids.paymentId, d.ids.orderId, d.ids.registrationId, d.ids.ptxId].filter(Boolean).join(' · ') || '—'}</span>{d.ids.eventSlug ? ` · event ${d.ids.eventSlug}` : ''}</p>
              </section>

              <section aria-label="Review" className="space-y-1.5">
                <h3 className="font-semibold text-foreground">Review reasons and evidence warnings</h3>
                {d.reviewReasons.length ? <ul className="flex flex-wrap gap-1.5">{d.reviewReasons.map(r => <li key={r}><StatusPill tone="warning">{r}</StatusPill></li>)}</ul> : <p className="text-muted-foreground">None recorded.</p>}
                {d.events.length > 0 && (
                  <ol className="space-y-1 border-l border-border pl-3">
                    {d.events.map(e => <li key={e.type}><span className="font-medium text-foreground">{e.type}</span> <span className="text-muted-foreground">{e.at ? istTime(e.at) : '—'} · status {e.entityStatus ?? '—'} · {money(e.amountPaise)}{e.phase ? ` · ${e.phase}` : ''}{e.amountDeductedPaise !== null ? ` · deducted ${money(e.amountDeductedPaise)}` : ''}</span></li>)}
                  </ol>
                )}
                <p className="text-[11.5px] text-muted-foreground">Only the first event of each type is kept by the webhook today.</p>
              </section>

              <section aria-label="Investigation" className="space-y-2 rounded-xl border border-border p-3">
                <h3 className="font-semibold text-foreground">Investigation — no money moves</h3>
                <p className="text-muted-foreground">Track the investigation as a case (assignment, notes, evidence). A case never changes the dispute.</p>
                {caseRef ? <button type="button" onClick={() => onOpenCase(caseRef.caseId)} className="min-h-[32px]"><StatusPill tone={CASE_TONE[caseRef.status]}>Case: {CASE_STATUS_LABEL[caseRef.status]}</StatusPill></button>
                  : <TrackButton source="domain" exceptionRef={ref} title={`Payment dispute: ${disputeId}`} onOpened={id => { setCaseRef({ caseId: id, status: 'open' }); onOpenCase(id) }} />}
              </section>

              <section aria-label="Acknowledge review" className="space-y-2 rounded-xl border border-border p-3">
                <h3 className="font-semibold text-foreground">Administrative acknowledgement — review metadata only</h3>
                <p className="text-muted-foreground">Closes the review flag of a dispute whose outcome is final and where nothing is protected or pending. It does not release a hold or reservation, apply or undo a loss, or touch a wallet or clawback. A new problem reported by the gateway re-opens the review.</p>
                {d.acknowledgement.eligible ? (
                  <div className="space-y-2">
                    <label className="block">
                      <span className="text-foreground">Reason (3–500 characters)</span>
                      <textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={500} rows={3} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
                    </label>
                    <button type="button" disabled={ack.busy || len < 3 || len > 500} onClick={() => void acknowledge()} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">{ack.busy ? 'Acknowledging…' : 'Acknowledge review'}</button>
                  </div>
                ) : (
                  <div>
                    <p className="text-foreground">{d.reviewOpen ? 'Not available — something is still open or unresolved:' : 'Not in review.'}</p>
                    {d.reviewOpen && <ul className="ml-4 list-disc text-muted-foreground">{d.acknowledgement.blockers.filter(b => b.code !== 'not_in_review').map(b => <li key={b.code}>{b.label}</li>)}</ul>}
                  </div>
                )}
                {ack.msg && <p role={ack.msg.tone === 'err' ? 'alert' : 'status'} className={ack.msg.tone === 'err' ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-700 dark:text-emerald-300'}>{ack.msg.text}</p>}
                {d.acknowledgements.length > 0 && <ul className="space-y-0.5 text-[11.5px] text-muted-foreground">{d.acknowledgements.map(a => <li key={a.requestId}>{a.at ? istTime(a.at) : '—'} · {a.by} · {a.reason}</li>)}</ul>}
              </section>

              {/* WS4-B step 5 — the ONLY financial UI of a dispute: DisputeLossPanel (its own file), POST …/loss only. The
                  acknowledgement above stays metadata only. Releasing protection / partial losses remain out of scope (WS4-C+). */}
              <section aria-label="Financial actions" className="rounded-xl border border-border p-3">
                <DisputeLossPanel disputeId={disputeId} onRefreshDrawer={() => setTick(t => t + 1)} />
              </section>
            </div>
          )
        })()}
      </div>
    </div>
  )
}

export function TrackButton({ source, exceptionRef, title, onOpened }: { source: 'reconciliation' | 'domain'; exceptionRef: string; title: string; onOpened: (caseId: string) => void }) {
  const [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null)
  return (
    <span className="inline-flex flex-col items-end">
      <button type="button" disabled={busy} onClick={async () => {
        setBusy(true); setErr(null)
        const r = await call<{ case: CaseView }>('/api/admin/finance/exception-cases', { method: 'POST', body: { action: 'open', source, ref: exceptionRef, title, requestId: rid() } })
        setBusy(false)
        if (r.ok) onOpened(r.body.case.caseId); else setErr(r.error)
      }} className="inline-flex min-h-[32px] items-center rounded-lg border border-border px-2.5 text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-60">{busy ? 'Opening…' : 'Track case'}</button>
      {err && <span role="alert" className="text-[11.5px] text-rose-700 dark:text-rose-300">{err}</span>}
    </span>
  )
}

// ─── cases ────────────────────────────────────────────────────────────────────────────────────────────────────────

type CaseRow = CaseView & { resolution: DerivedResolution }

export function CasesView({ onOpenCase, nonce }: { onOpenCase: (caseId: string) => void; nonce: number }) {
  const [status, setStatus] = useState('')
  const [rows, setRows] = useState<CaseRow[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [st, setSt] = useState<{ loading: boolean; error: string | null }>({ loading: true, error: null })
  const fetchPage = useCallback((cursor: string | null) => call<{ rows: CaseRow[]; nextCursor: string | null }>(`/api/admin/finance/exception-cases?view=list${status ? `&status=${status}` : ''}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`), [status])
  const apply = (r: Res<{ rows: CaseRow[]; nextCursor: string | null }>, cursor: string | null) => {
    if (!r.ok) { setSt({ loading: false, error: r.error }); return }
    setRows(p => (cursor ? [...p, ...r.body.rows] : r.body.rows)); setNext(r.body.nextCursor); setSt({ loading: false, error: null })
  }
  useEffect(() => {
    let alive = true
    void fetchPage(null).then(r => { if (!alive) return; if (!r.ok) { setSt({ loading: false, error: r.error }); return } setRows(r.body.rows); setNext(r.body.nextCursor); setSt({ loading: false, error: null }) })
    return () => { alive = false }
  }, [fetchPage, nonce])
  return (
    <div className="space-y-3">
      <p className="max-w-3xl text-[12.5px] text-muted-foreground">Tracking cases record who is looking at an exception and what they found. A case never changes the financial record: whether the exception is resolved is read from its source each time.</p>
      <FilterTabs options={[{ value: '', label: 'All' }, { value: 'open', label: 'Open' }, { value: 'investigating', label: 'Investigating' }, { value: 'awaiting_external', label: 'Awaiting external' }, { value: 'dismissed', label: 'Dismissed' }]} value={status} scrollable aria-label="Case status" onChange={v => { setRows([]); setSt({ loading: true, error: null }); setStatus(v) }} />
      {st.error && <ErrorBanner>The cases could not be read ({st.error}).</ErrorBanner>}
      {!st.error && !st.loading && rows.length === 0 && <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">No case matches.</p>}
      <ul className="space-y-1.5">
        {rows.map(c => (
          <li key={c.caseId}>
            <button type="button" onClick={() => onOpenCase(c.caseId)} className="w-full rounded-xl border border-border bg-card px-3.5 py-2.5 text-left text-[12.5px] hover:bg-muted/40">
              <span className="flex flex-wrap items-start justify-between gap-2">
                <span className="font-medium text-foreground">{c.title ?? c.ref}</span>
                <span className="flex gap-1.5"><StatusPill tone={CASE_TONE[c.status]}>{CASE_STATUS_LABEL[c.status]}</StatusPill><StatusPill tone={RESOLUTION[c.resolution].tone}>{RESOLUTION[c.resolution].label}</StatusPill></span>
              </span>
              <span className="block text-muted-foreground">{c.record ? `${c.record.collection}/${c.record.id}` : c.ref} · {c.assignee ? `assigned to ${c.assignee}` : 'unassigned'} · updated {c.updatedAt ? istTime(c.updatedAt) : '—'}</span>
            </button>
          </li>
        ))}
      </ul>
      {next && <LoadMoreButton onClick={() => { setSt({ loading: true, error: null }); void fetchPage(next).then(r => apply(r, next)) }} loading={st.loading} />}
    </div>
  )
}

export function CaseDrawer({ caseId, onClose, onChanged }: { caseId: string; onClose: () => void; onChanged: () => void }) {
  const [s, setS] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; c: CaseRow; audit: Array<{ at: string | null; action: string; adminUid: string; reason: string | null }> }>({ status: 'loading' })
  const [busy, setBusy] = useState(false), [err, setErr] = useState<string | null>(null)
  const [note, setNote] = useState(''), [reason, setReason] = useState(''), [evRef, setEvRef] = useState(''), [evLabel, setEvLabel] = useState('')
  const me = getAuth().currentUser?.uid ?? null
  type Detail = { case: CaseRow; audit: Array<{ at: string | null; action: string; adminUid: string; reason: string | null }> }
  const fetchDetail = useCallback(() => call<Detail>(`/api/admin/finance/exception-cases?view=detail&id=${encodeURIComponent(caseId)}`), [caseId])
  const show = (r: Res<Detail>) => setS(r.ok ? { status: 'ok', c: r.body.case, audit: r.body.audit } : { status: 'error', error: r.error })
  useEffect(() => {
    let alive = true
    void fetchDetail().then(r => { if (alive) setS(r.ok ? { status: 'ok', c: r.body.case, audit: r.body.audit } : { status: 'error', error: r.error }) })
    return () => { alive = false }
  }, [fetchDetail])
  const act = async (body: Record<string, unknown>) => {
    if (s.status !== 'ok') return
    setBusy(true); setErr(null)
    const r = await call<{ case: CaseView }>('/api/admin/finance/exception-cases', { method: 'POST', body: { ...body, source: s.c.source, ref: s.c.ref, requestId: rid() } })
    setBusy(false)
    if (!r.ok) { setErr(r.error); return }
    setNote(''); setReason(''); setEvRef(''); setEvLabel('')
    show(await fetchDetail()); onChanged()
  }
  const btn = 'inline-flex min-h-[34px] items-center rounded-lg border border-border px-3 text-[12.5px] font-medium text-foreground hover:bg-muted disabled:opacity-50'
  const input = 'w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground'
  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />
      <div role="dialog" aria-modal aria-label="Exception case" onKeyDown={e => { if (e.key === 'Escape') onClose() }} className="fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-border bg-background shadow-2xl">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0"><p className="text-[15px] font-bold text-foreground">Exception case</p><p className={`${MONO} text-muted-foreground`}>{caseId}</p></div>
          <button type="button" onClick={onClose} aria-label="Close the case" autoFocus className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[12.5px]">
          <p className="rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-amber-900 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-200">This is a tracking case. Nothing here changes, clears or resolves the financial record — act on the record in its own workflow. Dismissing closes the case only; the source keeps reporting the exception while it exists.</p>
          {s.status === 'loading' && <div className="h-24 animate-pulse rounded-lg bg-muted" />}
          {s.status === 'error' && <ErrorBanner>The case could not be read ({s.error}).</ErrorBanner>}
          {s.status === 'ok' && (() => {
            const c = s.c, dismissed = c.status === 'dismissed'
            return (
              <>
                <div className="space-y-1">
                  <p className="font-medium text-foreground">{c.title ?? c.ref}</p>
                  <p className="flex flex-wrap gap-1.5"><StatusPill tone={CASE_TONE[c.status]}>{CASE_STATUS_LABEL[c.status]}</StatusPill><StatusPill tone={RESOLUTION[c.resolution].tone}>{RESOLUTION[c.resolution].label}</StatusPill></p>
                  <p className="text-muted-foreground">Record <span className={MONO}>{c.record ? `${c.record.collection}/${c.record.id}` : c.ref}</span> · reference <span className={MONO}>{c.ref}</span></p>
                  <p className="text-muted-foreground">First seen {c.firstSeenAt ? istTime(c.firstSeenAt) : '—'} · last seen open {c.lastSeenAt ? istTime(c.lastSeenAt) : '—'} · {c.assignee ? `assigned to ${c.assignee}` : 'unassigned'}</p>
                  {c.dismissal && <p className="text-muted-foreground">Dismissed by {c.dismissal.by} {c.dismissal.at ? istTime(c.dismissal.at) : ''}: “{c.dismissal.reason}”</p>}
                </div>
                {err && <p role="alert" className="text-rose-700 dark:text-rose-300">{err}</p>}
                {!dismissed && (
                  <div className="flex flex-wrap gap-2">
                    {(['open', 'investigating', 'awaiting_external'] as const).filter(x => x !== c.status).map(x => <button key={x} type="button" disabled={busy} className={btn} onClick={() => void act({ action: 'set_status', to: x })}>Mark {CASE_STATUS_LABEL[x].toLowerCase()}</button>)}
                    {c.assignee === me ? <button type="button" disabled={busy} className={btn} onClick={() => void act({ action: 'assign', assignee: null })}>Unassign</button>
                      : me && <button type="button" disabled={busy} className={btn} onClick={() => void act({ action: 'assign', assignee: me })}>Assign to me</button>}
                  </div>
                )}
                <div className="space-y-1.5">
                  <label className="block font-medium text-foreground" htmlFor="case-note">Add a note</label>
                  <textarea id="case-note" value={note} onChange={e => setNote(e.target.value)} maxLength={2000} rows={3} className={input} />
                  <button type="button" disabled={busy || !note.trim()} className={btn} onClick={() => void act({ action: 'note', text: note })}>Add note</button>
                </div>
                {!dismissed && (
                  <div className="space-y-1.5">
                    <span className="block font-medium text-foreground">Add evidence</span>
                    <input value={evRef} onChange={e => setEvRef(e.target.value)} placeholder="collection/documentId or https://…" aria-label="Evidence reference" className={input} />
                    <input value={evLabel} onChange={e => setEvLabel(e.target.value)} placeholder="Label (optional)" aria-label="Evidence label" className={input} />
                    <button type="button" disabled={busy || !evRef.trim()} className={btn} onClick={() => void act({ action: 'evidence', evidence: { kind: evRef.trim().startsWith('https://') ? 'external' : 'record', reference: evRef.trim(), label: evLabel.trim() || undefined } })}>Add evidence</button>
                  </div>
                )}
                <div className="space-y-1.5">
                  <label className="block font-medium text-foreground" htmlFor="case-reason">{dismissed ? 'Reopen the case' : 'Dismiss the case (tracking only)'}</label>
                  <input id="case-reason" value={reason} onChange={e => setReason(e.target.value)} maxLength={500} placeholder="Reason (3–500 characters)" className={input} />
                  <button type="button" disabled={busy || reason.trim().length < 3} className={btn} onClick={() => void act({ action: dismissed ? 'reopen' : 'dismiss', reason })}>{dismissed ? 'Reopen' : 'Dismiss case'}</button>
                </div>
                {c.notes.length > 0 && <section aria-label="Notes"><h4 className="font-semibold text-foreground">Notes</h4><ul className="mt-1 space-y-1">{[...c.notes].reverse().map(n => <li key={n.id} className="rounded border border-border/60 px-2 py-1"><p className="whitespace-pre-wrap text-foreground">{n.text}</p><p className="text-[11px] text-muted-foreground">{n.by} · {n.at ? istTime(n.at) : ''}</p></li>)}</ul></section>}
                {c.evidence.length > 0 && <section aria-label="Evidence"><h4 className="font-semibold text-foreground">Evidence</h4><ul className="mt-1 space-y-1">{c.evidence.map(e => <li key={e.id} className="text-muted-foreground">{e.label ? `${e.label}: ` : ''}<span className={MONO}>{e.reference}</span> · {e.by}</li>)}</ul></section>}
                <section aria-label="History"><h4 className="font-semibold text-foreground">History (audit)</h4><ul className="mt-1 space-y-0.5 text-muted-foreground">{s.audit.map((h, i) => <li key={i}>{h.at ? istTime(h.at) : '—'} · {h.action.replace('finance.exception_', '')} · {h.adminUid}{h.reason ? ` — “${h.reason}”` : ''}</li>)}</ul></section>
              </>
            )
          })()}
        </div>
      </div>
    </>
  )
}
