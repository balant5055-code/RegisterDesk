'use client'

// EMAIL-DELIV-1 — Super Admin email recovery, ONE EVENT AT A TIME.
//
//   1. Pick an event (search by name or slug; only events with failed emails are listed). Nothing else is shown — and no
//      retry is possible — until an event is selected.
//   2. Its failed emails: attendee, masked address, type, failure time, category and retry eligibility; the full
//      diagnosis (provider, error code, diagnostic, explanation, why a retry is refused) expands per row.
//   3. Retry one email, or select several eligible emails of THIS event (or "Select all eligible") and retry them together.
//      "Check" is a dry run of every server-side check — the event gate and the Amazon SES suppression list included — and
//      sends nothing; a retry needs a reason. Results show succeeded / failed / skipped separately.
// Every read and action goes through /api/admin/email-recovery/* (Super Admin only), which re-checks everything.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { ChevronDown, ChevronRight, Loader2, MailWarning, Search, X } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { AdminToolbar, StatusPill, ErrorBanner, TableFrame, THead, Th, TBody, Tr, Td, type PillTone } from '@/components/admin'
import { CATEGORY_LABEL, FAILURE_GROUP_LABEL, type FailureCategory, type FailureGroup } from '@/lib/email-recovery/classify'
import type { EventFailedEmails, EventWithFailures, FailedEmailRow, ResendResult, ResendSummary } from '@/lib/email-recovery/server'

const BULK_MAX = 25
const REASON_MIN = 10
const GROUP_TONE: Record<FailureGroup, PillTone> = { A: 'warning', B: 'danger', C: 'info', D: 'neutral', E: 'danger', U: 'neutral' }
const permanence = (p: boolean | null) => (p === null ? 'Permanence not established' : p ? 'Permanent' : 'Temporary')
const OUTCOME_TONE = (o: string): PillTone => (o === 'sent' || o === 'eligible' ? 'success' : o === 'failed' || o === 'unconfirmed' || o === 'error' ? 'danger' : 'warning')
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
const field = 'min-h-9 rounded-lg border border-border bg-background px-2.5 text-[13px] text-foreground'

async function api(path: string, init?: RequestInit): Promise<Response> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return fetch(path, { ...init, cache: 'no-store', headers: { ...(init?.headers ?? {}), authorization: `Bearer ${await u.getIdToken()}`, 'content-type': 'application/json' } })
}
const forbidden = (status: number, fallback: string) => (status === 403 ? 'Email recovery is available to Super Admins only.' : fallback)

export default function AdminEmailRecoveryPage() {
  const params = useSearchParams()
  const router = useRouter()
  const eventSlug = params.get('event') ?? ''
  const select = (slug: string) => router.replace(slug ? `/admin/email-recovery?event=${encodeURIComponent(slug)}` : '/admin/email-recovery')

  return (
    <div className="space-y-5">
      <AdminToolbar icon={MailWarning} title="Email Recovery" description="Why an event's emails failed, and a safe, audited retry for the ones that can be fixed." />
      {/* RD-NOTIFY-ADMIN-02 — admin notification email has no event: it has its own read-only view. */}
      <p className="text-[12.5px] text-muted-foreground">
        Admin notification email (operations alerts, review and payout notices) is not tied to an event — see{' '}
        <a href="/admin/platform-email" className="font-semibold text-primary hover:underline">Platform Email</a>.
      </p>
      {eventSlug ? <EventWorkspace key={eventSlug} eventSlug={eventSlug} onChange={() => select('')} /> : <EventPicker onSelect={select} />}
    </div>
  )
}

// ─── 1. Event picker ─────────────────────────────────────────────────────────────────────────────────────────────────

function EventPicker({ onSelect }: { onSelect: (slug: string) => void }) {
  const [q, setQ] = useState('')
  const [applied, setApplied] = useState('')
  const [events, setEvents] = useState<EventWithFailures[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setEvents(null)
    try {
      const res = await api(`/api/admin/email-recovery/events${applied ? `?q=${encodeURIComponent(applied)}` : ''}`)
      const json = await res.json() as { events?: EventWithFailures[]; error?: string }
      if (!res.ok) throw new Error(forbidden(res.status, json.error ?? 'Failed to load'))
      setEvents(json.events ?? []); setError(null)
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); setEvents([]) }
  }, [applied])
  useEffect(() => auth.onAuthStateChanged(u => { if (u) void load() }), [load])

  return (
    <section className="space-y-4 rounded-2xl border border-border bg-muted/40 p-5" data-testid="event-picker">
      <div>
        <h2 className="text-[18px] font-bold text-foreground">Select an event</h2>
        <p className="text-[13px] text-muted-foreground">Failed emails are reviewed and retried one event at a time. Only events with failed emails are listed.</p>
      </div>
      <form className="flex gap-2" onSubmit={e => { e.preventDefault(); setApplied(q.trim()) }}>
        <label className="relative flex-1">
          <span className="sr-only">Search events</span>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <input className={`${field} w-full bg-card pl-8`} placeholder="Search by event name or slug" value={q} onChange={e => setQ(e.target.value)} />
        </label>
        <button type="submit" className="min-h-9 rounded-lg bg-primary px-4 text-[13px] font-semibold text-white">Search</button>
      </form>
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {!events ? (
        <div className="flex justify-center py-10"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
      ) : events.length === 0 ? (
        <p className="rounded-xl border border-border bg-card px-4 py-8 text-center text-[13px] text-muted-foreground">{applied ? `No event with failed emails matches “${applied}”.` : 'No event has failed emails.'}</p>
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {events.map(e => (
            <li key={e.eventSlug}>
              <button type="button" onClick={() => onSelect(e.eventSlug)} className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-primary/5">
                <span className="min-w-0">
                  <span className="block truncate text-[14px] font-semibold text-foreground">{e.eventName}</span>
                  <span className="block truncate text-[12px] text-muted-foreground">{e.eventSlug}{e.lifecycleStatus ? ` · ${e.lifecycleStatus}` : ''} · last failure {fmt(e.lastFailureAt)}</span>
                </span>
                <span className="shrink-0 rounded-full bg-primary/10 px-2.5 py-0.5 text-[12px] font-semibold text-primary">{e.failedEmails} failed</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

// ─── 2. One event's failed emails ────────────────────────────────────────────────────────────────────────────────────

function EventWorkspace({ eventSlug, onChange }: { eventSlug: string; onChange: () => void }) {
  const [data, setData] = useState<EventFailedEmails | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [cat, setCat] = useState<'' | FailureCategory>('')
  const [type, setType] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [action, setAction] = useState<string[] | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await api(`/api/admin/email-recovery?event=${encodeURIComponent(eventSlug)}`)
      const json = await res.json() as EventFailedEmails & { error?: string }
      if (!res.ok) throw new Error(forbidden(res.status, json.error ?? 'Failed to load'))
      setData(json); setError(null); setSelected(new Set())
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load') }
  }, [eventSlug])
  useEffect(() => auth.onAuthStateChanged(u => { if (u) void load() }), [load])

  const rows = useMemo(() => (data?.rows ?? []).filter(r => {
    const day = (r.failedAt ?? '').slice(0, 10)
    return (!cat || r.diagnosis.category === cat) && (!type || r.templateKey === type) && (!from || day >= from) && (!to || day <= to)
  }), [data, cat, type, from, to])
  const eligibleShown = rows.filter(r => r.eligible)
  const toggle = (id: string, set: typeof setSelected) => set(s => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })

  if (error && !data) return <><ErrorBanner>{error}</ErrorBanner><button type="button" onClick={onChange} className="text-[13px] font-semibold text-primary">Choose another event</button></>
  if (!data) return <div className="flex justify-center py-16"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>

  return (
    <div className="space-y-4">
      {/* the event — always visible */}
      <section className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-border bg-muted/40 p-5" data-testid="selected-event">
        <div className="min-w-0">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-primary">Managing event</p>
          <h2 className="truncate text-[22px] font-bold text-foreground">{data.event.eventName}</h2>
          <p className="text-[12.5px] text-muted-foreground">{data.event.eventSlug}{data.event.lifecycleStatus ? ` · ${data.event.lifecycleStatus}` : ''}{!data.event.exists ? ' · event record not found' : ''}</p>
          {data.event.closedReason && <p className="mt-1 text-[12.5px] text-amber-700">{data.event.closedReason}</p>}
        </div>
        <div className="flex items-center gap-4">
          <Stat label="Failed emails" value={data.summary.total} />
          <Stat label="Eligible to retry" value={data.summary.eligible} />
          <Stat label="Recipients" value={data.summary.uniqueRecipients} />
          <button type="button" onClick={onChange} className="min-h-9 rounded-lg border border-border bg-card px-3 text-[13px] font-semibold">Change event</button>
        </div>
      </section>

      {!data.webhook.configured && (
        <ErrorBanner>
          Bounce and complaint notifications from Amazon SES are NOT being received (SES_SNS_TOPIC_ARNS is not set). Emails SES
          bounced after accepting them still show as Sent and are not listed here.
        </ErrorBanner>
      )}
      {error && <ErrorBanner>{error}</ErrorBanner>}

      {/* filters */}
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-[12px] text-muted-foreground">Failure category
          <select className={`${field} block`} value={cat} onChange={e => setCat(e.target.value as '' | FailureCategory)}>
            <option value="">All categories ({data.summary.total})</option>
            {Object.entries(data.summary.byCategory).map(([k, n]) => <option key={k} value={k}>{CATEGORY_LABEL[k as FailureCategory] ?? k} ({n})</option>)}
          </select>
        </label>
        <label className="text-[12px] text-muted-foreground">Email type
          <select className={`${field} block`} value={type} onChange={e => setType(e.target.value)}>
            <option value="">All types</option>
            {Object.entries(data.summary.byType).map(([k, n]) => <option key={k} value={k}>{(data.rows.find(r => r.templateKey === k)?.emailType ?? k)} ({n})</option>)}
          </select>
        </label>
        <label className="text-[12px] text-muted-foreground">From
          <input type="date" className={`${field} block`} value={from} onChange={e => setFrom(e.target.value)} />
        </label>
        <label className="text-[12px] text-muted-foreground">To
          <input type="date" className={`${field} block`} value={to} onChange={e => setTo(e.target.value)} />
        </label>
        {(cat || type || from || to) && <button type="button" onClick={() => { setCat(''); setType(''); setFrom(''); setTo('') }} className="min-h-9 px-2 text-[13px] font-semibold text-primary">Clear filters</button>}
      </div>

      {/* bulk bar — this event only */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-2.5" data-testid="bulk-bar">
        <p className="text-[13px]"><span className="font-semibold">{selected.size}</span> selected <span className="text-muted-foreground">· {eligibleShown.length} eligible shown · at most {BULK_MAX} per retry</span></p>
        <div className="flex gap-2">
          <button type="button" disabled={eligibleShown.length === 0} onClick={() => setSelected(new Set(eligibleShown.slice(0, BULK_MAX).map(r => r.logId)))}
            className="min-h-9 rounded-lg border border-border px-3 text-[13px] font-semibold disabled:opacity-50">Select all eligible</button>
          {selected.size > 0 && <button type="button" onClick={() => setSelected(new Set())} className="min-h-9 px-2 text-[13px] text-muted-foreground">Clear</button>}
          <button type="button" disabled={selected.size === 0} onClick={() => setAction([...selected])}
            className="min-h-9 rounded-lg bg-primary px-4 text-[13px] font-semibold text-white disabled:opacity-50">Retry selected</button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-xl border border-border px-4 py-10 text-center text-[13px] text-muted-foreground">{data.rows.length ? 'No failed emails match these filters.' : 'This event has no failed emails.'}</div>
      ) : (
        <TableFrame minWidth="min-w-[920px]">
          <THead><Th><span className="sr-only">Select</span></Th><Th>Attendee</Th><Th>Email type</Th><Th>Failed</Th><Th>Category</Th><Th>Retry</Th><Th><span className="sr-only">Actions</span></Th></THead>
          <TBody>
            {rows.map(r => (
              <RowGroup key={r.logId} r={r} eventSlug={eventSlug} expanded={open.has(r.logId)} checked={selected.has(r.logId)}
                onExpand={() => toggle(r.logId, setOpen)} onCheck={() => { if (selected.has(r.logId) || selected.size < BULK_MAX) toggle(r.logId, setSelected) }}
                onRetry={() => setAction([r.logId])} />
            ))}
          </TBody>
        </TableFrame>
      )}
      {data.summary.truncated && <p className="text-[12px] text-muted-foreground">Showing the first {data.rows.length} failed emails of this event.</p>}

      {action && <RetryDialog eventSlug={eventSlug} eventName={data.event.eventName} logIds={action} rows={data.rows}
        onClose={() => setAction(null)} onDone={() => void load()} />}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: number }) {
  return <div className="text-right"><div className="text-[22px] font-bold leading-tight text-foreground">{value}</div><div className="text-[11.5px] text-muted-foreground">{label}</div></div>
}

function RowGroup({ r, eventSlug, expanded, checked, onExpand, onCheck, onRetry }: {
  r: FailedEmailRow; eventSlug: string; expanded: boolean; checked: boolean; onExpand: () => void; onCheck: () => void; onRetry: () => void
}) {
  const d = r.diagnosis
  return (
    <>
      <Tr>
        <Td><input type="checkbox" aria-label={`Select email to ${r.attendeeName}`} disabled={!r.eligible} checked={checked} onChange={onCheck} /></Td>
        <Td>
          <div className="font-medium text-foreground">{r.attendeeName}</div>
          <div className="text-[12px] text-muted-foreground">{r.recipient}</div>
        </Td>
        <Td className="text-[12.5px]">{r.emailType}</Td>
        <Td className="whitespace-nowrap text-[12px] text-muted-foreground">{fmt(r.failedAt)}</Td>
        <Td>
          <StatusPill tone={GROUP_TONE[d.group]}>{d.categoryLabel}</StatusPill>
          <div className="mt-0.5 text-[11.5px] text-muted-foreground">{permanence(d.permanent)}{d.diagnosticAvailable ? '' : ' · no provider diagnostic'}</div>
        </Td>
        <Td>
          {r.eligible ? <StatusPill tone="success">Eligible</StatusPill> : <StatusPill tone="neutral">Blocked</StatusPill>}
        </Td>
        <Td className="whitespace-nowrap text-right">
          {r.eligible && <button type="button" onClick={onRetry} className="mr-2 rounded-md bg-primary/10 px-2.5 py-1 text-[12.5px] font-semibold text-primary">Retry</button>}
          <button type="button" onClick={onExpand} aria-expanded={expanded} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] font-semibold text-muted-foreground hover:bg-muted">
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />} Details
          </button>
        </Td>
      </Tr>
      {expanded && (
        <tr className="bg-muted/30">
          <td colSpan={7} className="px-4 py-4">
            <FailureDetails r={r} eventSlug={eventSlug} />
          </td>
        </tr>
      )}
    </>
  )
}

function FailureDetails({ r, eventSlug }: { r: FailedEmailRow; eventSlug: string }) {
  const d = r.diagnosis
  const [revealed, setRevealed] = useState<string | null>(null)
  const [revealReason, setRevealReason] = useState('')
  const [asking, setAsking] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  async function reveal() {
    setErr(null)
    try {
      const res = await api('/api/admin/email-recovery/reveal', { method: 'POST', body: JSON.stringify({ eventSlug, logId: r.logId, reason: revealReason.trim() }) })
      const json = await res.json() as { email?: string; error?: string }
      if (!res.ok || !json.email) throw new Error(json.error ?? 'Could not reveal the address')
      setRevealed(json.email); setAsking(false)
    } catch (e) { setErr(e instanceof Error ? e.message : 'Could not reveal the address') }
  }
  const items: [string, React.ReactNode][] = [
    ['Event', r.eventName],
    ['Email type', r.emailType],
    ['Provider', r.provider],
    ['Category', `${d.categoryLabel} · ${FAILURE_GROUP_LABEL[d.group]} · ${permanence(d.permanent).toLowerCase()}`],
    ['Provider error code', d.errorCode ?? 'Not recorded'],
    ['HTTP status', d.httpStatus ?? 'Not recorded'],
    ...(d.bounceType || d.bounceSubType ? [['Bounce', `${d.bounceType ?? '—'} · ${d.bounceSubType ?? '—'}`] as [string, React.ReactNode]] : []),
    ['Provider diagnostic', <span key="dg" className={d.diagnosticAvailable ? 'break-words font-mono text-[12px]' : 'text-muted-foreground'}>{d.diagnostic}</span>],
    ['Stored reason', d.storedReason ? <span key="sr" className="break-words font-mono text-[12px]">{d.storedReason}</span> : <span key="sr" className="text-muted-foreground">Nothing recorded</span>],
    ['Failed at', `${fmt(r.failedAt)}${d.providerEventAt ? ' (reported by the provider)' : ''}`],
    ['Attempt logged', fmt(r.sentAt)],
    ['Recovery attempts', r.recoveryAttempts],
  ]
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,22rem)]" data-testid="failure-details">
      <dl className="grid grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
        {items.map(([k, v]) => <div key={k} className="contents"><dt className="text-muted-foreground">{k}</dt><dd className="min-w-0">{v}</dd></div>)}
      </dl>
      <div className="space-y-3">
        <div className="rounded-lg border border-border bg-card p-3 text-[13px]">
          <p className="mb-1 font-semibold">What happened</p>
          <p>{d.explanation}</p>
        </div>
        <div className={`rounded-lg border p-3 text-[13px] ${r.eligible ? 'border-emerald-200 bg-emerald-50' : 'border-border bg-card'}`}>
          <p className="mb-1 font-semibold">{r.eligible ? 'Retry possible' : 'Retry blocked'}</p>
          <p>{r.eligible ? 'Checked again when you retry: the event, both suppression lists (Amazon SES included), the registration and delivery status.' : r.blockedReason}</p>
        </div>
        <div className="rounded-lg border border-border bg-card p-3 text-[13px]">
          <p className="mb-1 font-semibold">Address</p>
          {revealed ? <p className="break-all font-mono text-[12.5px]">{revealed}</p> : <p>{r.recipient}</p>}
          {!revealed && !asking && <button type="button" onClick={() => setAsking(true)} className="mt-1 text-[12.5px] font-semibold text-primary">Reveal full address</button>}
          {asking && !revealed && (
            <div className="mt-2 space-y-2">
              <input className={`${field} w-full`} placeholder="Why you need the full address (recorded)" value={revealReason} onChange={e => setRevealReason(e.target.value)} maxLength={500} />
              <div className="flex gap-2">
                <button type="button" disabled={revealReason.trim().length < REASON_MIN} onClick={() => void reveal()} className="min-h-8 rounded-lg bg-primary px-3 text-[12.5px] font-semibold text-white disabled:opacity-50">Reveal</button>
                <button type="button" onClick={() => setAsking(false)} className="min-h-8 px-2 text-[12.5px] text-muted-foreground">Cancel</button>
              </div>
            </div>
          )}
          {err && <p className="mt-1 text-[12px] text-red-700">{err}</p>}
        </div>
      </div>
    </div>
  )
}

// ─── 3. Retry (one or many — one event) ──────────────────────────────────────────────────────────────────────────────

function RetryDialog({ eventSlug, eventName, logIds, rows, onClose, onDone }: {
  eventSlug: string; eventName: string; logIds: string[]; rows: FailedEmailRow[]; onClose: () => void; onDone: () => void
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState<null | 'check' | 'retry'>(null)
  const [err, setErr] = useState<string | null>(null)
  const [result, setResult] = useState<{ dryRun: boolean; results: ResendResult[]; summary: ResendSummary } | null>(null)
  const byId = new Map(rows.map(r => [r.logId, r]))

  async function run(dryRun: boolean) {
    if (busy) return
    setBusy(dryRun ? 'check' : 'retry'); setErr(null)
    try {
      const res = await api('/api/admin/email-recovery/resend', { method: 'POST', body: JSON.stringify({ eventSlug, logIds, reason: reason.trim(), dryRun }) })
      const json = await res.json() as { dryRun: boolean; results?: ResendResult[]; summary?: ResendSummary; error?: string }
      if (!res.ok || !json.results || !json.summary) throw new Error(json.error ?? 'The request failed')
      setResult({ dryRun: json.dryRun, results: json.results, summary: json.summary })
      if (!dryRun) onDone()
    } catch (e) { setErr(e instanceof Error ? e.message : 'The request failed') } finally { setBusy(null) }
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-foreground/30" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Retry failed emails" className="h-full w-full max-w-xl overflow-y-auto bg-card p-5 shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-[16px] font-bold text-foreground">Retry {logIds.length} email{logIds.length === 1 ? '' : 's'}</h2>
            <p className="text-[12.5px] text-muted-foreground">Event: <span className="font-semibold text-foreground">{eventName}</span></p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
        </div>
        {err && <ErrorBanner>{err}</ErrorBanner>}
        <ul className="mb-3 max-h-40 space-y-1 overflow-y-auto rounded-lg border border-border p-2 text-[12.5px]">
          {logIds.map(id => { const r = byId.get(id); return <li key={id}>{r ? `${r.attendeeName} · ${r.recipient} · ${r.emailType}` : id}</li> })}
        </ul>
        <label className="block text-[13px]">
          <span className="mb-1 block font-semibold">Reason <span className="font-normal text-muted-foreground">(required to retry; recorded with your name)</span></span>
          <textarea className="min-h-20 w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px] text-foreground" maxLength={500} value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        <p className="mt-1 text-[12px] text-muted-foreground">Every email is checked again on the server: the event must be live and not ended, the address must be on neither suppression list (Amazon SES is asked; if it cannot answer, the email is not sent), and an email already delivered is never sent twice.</p>
        <div className="mt-3 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <button type="button" disabled={!!busy} onClick={() => void run(true)} className="min-h-10 rounded-lg border border-border px-4 text-[13px] font-semibold disabled:opacity-50">{busy === 'check' ? 'Checking…' : 'Check (sends nothing)'}</button>
          <button type="button" disabled={!!busy || reason.trim().length < REASON_MIN || (result !== null && !result.dryRun)} onClick={() => void run(false)}
            className="min-h-10 rounded-lg bg-primary px-4 text-[13px] font-semibold text-white disabled:opacity-50">{busy === 'retry' ? 'Retrying…' : `Retry ${logIds.length}`}</button>
        </div>
        {result && (
          <section className="mt-4 space-y-2" data-testid="retry-results">
            <div className="grid grid-cols-3 gap-2 text-center">
              {(result.dryRun
                ? [['Would send', result.summary.eligible, 'text-emerald-700'], ['Blocked', result.summary.skipped, 'text-amber-700'], ['Errors', result.summary.failed, 'text-red-700']]
                : [['Succeeded', result.summary.succeeded, 'text-emerald-700'], ['Failed', result.summary.failed, 'text-red-700'], ['Skipped', result.summary.skipped, 'text-amber-700']]
              ).map(([k, v, c]) => (
                <div key={String(k)} className="rounded-lg border border-border p-2"><div className={`text-[20px] font-bold ${c}`}>{v}</div><div className="text-[11.5px] text-muted-foreground">{k}</div></div>
              ))}
            </div>
            <ul className="space-y-1.5">
              {result.results.map(x => (
                <li key={x.logId} className="rounded-lg border border-border px-2.5 py-1.5 text-[12.5px]">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusPill tone={OUTCOME_TONE(x.outcome)}>{x.outcome.replace(/_/g, ' ')}</StatusPill>
                    <span className="font-medium">{byId.get(x.logId)?.attendeeName ?? x.logId}</span>
                  </div>
                  <p className="mt-0.5 text-muted-foreground">{x.message}</p>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  )
}
