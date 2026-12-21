'use client'

// P1 · Super Admin review of organizer refund requests (Finance › Refund Requests). Organizers request refunds on
// behalf of attendees; only here can a request be approved — the refund is then sent through the EXISTING protected
// gateway refund service — or rejected. Completion is confirmed by the gateway webhook / reconciliation, never by
// this screen. Every action needs a reason; Approve and Withdraw also need an explicit confirmation. The server
// enforces the Super Admin role, the reason, the confirmation and a transactional recheck independently of this UI.

import { useEffect, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { useConfirm } from '@/components/ui'
import { cn } from '@/lib/utils/cn'
import type { RefundRequestView, RefundRequestStatus } from '@/lib/refunds/refundRequests'
import { formatRefundPaise, refundRequestStatusLabel, refundRequestToneCls, REFUND_REQUEST_STATUS_LABEL } from '@/lib/refunds/refundRequestDisplay'

type Field = 'registration' | 'event' | 'organizer' | 'attendeeEmail' | 'attendeeName'
const FIELD_LABEL: Record<Field, string> = {
  registration: 'Registration ID', event: 'Event slug', organizer: 'Organizer UID', attendeeEmail: 'Attendee email', attendeeName: 'Attendee name',
}
const STATUSES = Object.keys(REFUND_REQUEST_STATUS_LABEL) as RefundRequestStatus[]

interface ListResponse { items: RefundRequestView[]; nextCursor: string | null; pendingReview: number }
interface DetailResponse {
  request: RefundRequestView
  current: { chargedPaise: number; previouslyRefundedPaise: number; inFlightPaise?: number; remainingPaise: number; reasons: string[] }
  registration: { status: string | null; paymentStatus: string | null; amountPaise: number | null; refundId: string | null; ticketCode: string | null; passName: string | null; eventName: string | null } | null
  payment: { paymentId: string | null; orderId: string | null; provider: string; manualRefundedPaise: number }
  refunds: Array<{ id: string; status: string | null; amountPaise: number; origin: string | null; createdAt: string | null; reviewOpen: boolean; confirmed?: boolean }>
  liability: { status: string | null; settlementAtCancellation: string | null; outstandingRefundPaise: number } | null
  settlement: { status: string | null; releaseStatus: string | null; netSettlementPaise: number; holds: string[] } | null
  organizer: { uid: string; name: string | null; email: string | null }
  audit: Array<{ id: string; action: string | null; adminUid: string | null; actorRole: string | null; reason: string | null; createdAt: string | null }>
}
type Action = 'approve' | 'reject' | 'retry' | 'withdraw' | 'conclude' | 'refresh'

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—')

async function authed(input: string, init?: RequestInit) {
  const token = await getAuth().currentUser?.getIdToken()
  return fetch(input, { ...init, cache: 'no-store', headers: { ...(init?.headers ?? {}), ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' } })
}

function Pill({ status }: { status: string }) {
  return <span className={cn('rounded-md border px-2 py-0.5 text-[11.5px] font-semibold', refundRequestToneCls(status))}>{refundRequestStatusLabel(status)}</span>
}

export function RefundRequestsPanel({ initialEvent = null }: { initialEvent?: string | null } = {}) {
  const { confirm, prompt } = useConfirm()
  // RD-E360-P4 — opened from Event 360 with an event: every status of that event's requests, the event search applied.
  const [status, setStatus] = useState<RefundRequestStatus | 'all'>(initialEvent ? 'all' : 'pending_review')
  const [field, setField] = useState<Field>(initialEvent ? 'event' : 'registration')
  const [q, setQ] = useState(initialEvent ?? '')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [applied, setApplied] = useState({ field: (initialEvent ? 'event' : 'registration') as Field, q: initialEvent ?? '', from: '', to: '' })
  const [items, setItems] = useState<RefundRequestView[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [pendingReview, setPendingReview] = useState<number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<DetailResponse | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)

  const query = (cursor?: string | null) => {
    const p = new URLSearchParams()
    if (status !== 'all') p.set('status', status)
    if (applied.q.trim()) { p.set('field', applied.field); p.set('q', applied.q.trim()) }
    if (applied.from) p.set('from', applied.from)
    if (applied.to) p.set('to', applied.to)
    if (cursor) p.set('cursor', cursor)
    p.set('limit', '25')
    return `/api/admin/refund-requests?${p.toString()}`
  }

  // PL-A8 · P3-6 — a failed load is an explicit state, never an empty list that reads as "no requests"
  const [loadError, setLoadError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const r = await authed(query())
        if (!alive) return
        if (!r.ok) { setLoadError(`HTTP ${r.status}`); return }
        const d = await r.json() as ListResponse
        if (alive) { setItems(d.items); setNextCursor(d.nextCursor); setPendingReview(d.pendingReview >= 0 ? d.pendingReview : null); setLoadError(null) }
      } catch (e) { if (alive) setLoadError(e instanceof Error ? e.message : 'network error') }
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- query() reads exactly these
  }, [status, applied, reloadKey])

  const loadMore = async () => {
    if (!nextCursor) return
    setLoadingMore(true)
    try {
      const r = await authed(query(nextCursor)).catch(() => null)
      if (!r || !r.ok) { setMsg({ kind: 'error', text: 'Could not load more. Retry with "Load more".' }); return }
      const d = await r.json() as ListResponse
      setItems(prev => [...(prev ?? []), ...d.items.filter(x => !(prev ?? []).some(p => p.requestId === x.requestId))])
      setNextCursor(d.nextCursor)
    } finally { setLoadingMore(false) }
  }

  const loadDetail = async (id: string) => {
    const r = await authed(`/api/admin/refund-requests/${encodeURIComponent(id)}`)
    if (r.ok) setDetail(await r.json() as DetailResponse)
    else setMsg({ kind: 'error', text: 'Could not load this request.' })
  }
  const toggle = async (id: string) => {
    if (open === id) { setOpen(null); setDetail(null); return }
    setOpen(id); setDetail(null)
    await loadDetail(id)
  }

  const act = async (r: RefundRequestView, action: Action) => {
    let reason: string | undefined
    if (action !== 'refresh') {
      const label = action === 'approve' ? 'Why approve this refund?' : action === 'reject' ? 'Why reject this request? (the organizer sees this)'
        : action === 'retry' ? 'Why send this approved refund again?' : action === 'conclude' ? 'Why conclude that no refund was created?' : 'Why withdraw this approval?'
      reason = (await prompt({ title: 'Reason required', message: `${label} (3–500 characters)`, required: true, multiline: true }))?.trim()
      if (!reason) return
    }
    if (action === 'approve' || action === 'retry' || action === 'withdraw' || action === 'conclude') {
      const ok = await confirm({
        message: action === 'conclude'
          ? 'Conclude that the gateway created NO refund for this approval? First open this payment in the Razorpay Dashboard and confirm it shows NO refund for this request — including a pending one. RegisterDesk also re-reads Razorpay and refuses if its refund list names this request or disagrees with the payment\'s refunded total. Confirming records that you checked the Dashboard. Nothing is sent.'
          : action === 'withdraw'
          ? 'Withdraw this approval? The request ends as failed; no refund is sent. Only possible while the refund has not started.'
          : `Send a refund of ${formatRefundPaise(r.requestedPaise)} to ${r.attendeeName ?? 'the attendee'} through Razorpay? The registration is re-checked first; a refund already in progress is never sent twice. The request is marked refunded only when the gateway confirms it.`,
      })
      if (!ok) return
    }
    setBusy(r.requestId); setMsg(null)
    try {
      const res = await authed(`/api/admin/refund-requests/${encodeURIComponent(r.requestId)}`, {
        method: 'POST', body: JSON.stringify({ action, reason, confirm: action === 'approve' || action === 'withdraw' || action === 'conclude' ? true : undefined, ...(action === 'conclude' ? { dashboardVerified: true } : {}) }),
      })
      const d = await res.json().catch(() => ({})) as { error?: string; outcome?: { kind: string; reason?: string }; request?: RefundRequestView; status?: string }
      if (!res.ok) { setMsg({ kind: 'error', text: d.error ?? 'The action failed.' }); return }
      const after = d.request?.status ?? d.status ?? ''
      const text =
        action === 'reject' ? 'Request rejected. No money moved.'
        : action === 'withdraw' ? 'Approval withdrawn. No refund was sent.'
        : action === 'conclude' ? 'Concluded on gateway evidence: no refund was created. The amount is free again.'
        : action === 'refresh' ? `Reconciled — ${refundRequestStatusLabel(after)}.`
        : d.outcome?.kind === 'accepted' ? `Refund sent to the gateway — ${refundRequestStatusLabel(after)}.`
        : d.outcome?.kind === 'failed' ? `The gateway refund did not go through: ${d.outcome.reason ?? 'unknown reason'}. No money moved.`
        : `The gateway outcome is not known yet (${d.outcome?.reason ?? 'no answer'}). The request stays approved; use Refresh, then Retry if the refund never started.`
      setMsg({ kind: d.outcome && d.outcome.kind !== 'accepted' ? 'error' : 'ok', text })
      await loadDetail(r.requestId)
      setReloadKey(k => k + 1)
    } finally { setBusy(null) }
  }

  const applySearch = () => { setItems(null); setLoadError(null); setApplied({ field, q, from, to }) }
  const clearSearch = () => { setQ(''); setFrom(''); setTo(''); setItems(null); setLoadError(null); setApplied({ field, q: '', from: '', to: '' }) }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card p-4 text-[13px] text-muted-foreground">
        Refunds organizers have requested on behalf of attendees. Approving sends the refund to Razorpay through the protected refund service;
        it is marked refunded only when the gateway confirms it. Full and partial amounts are sent exactly as approved; an approval is refused if
        another refund changed what is left since the request.
        {pendingReview !== null && <span className="ml-1 font-semibold text-foreground">{pendingReview} awaiting review.</span>}
      </div>

      <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by status">
        {(['pending_review', ...STATUSES.filter(s => s !== 'pending_review'), 'all'] as const).map(s => (
          <button key={s} type="button" onClick={() => { if (s !== status) { setItems(null); setLoadError(null); setStatus(s) } }}
            aria-pressed={status === s}
            className={cn('rounded-lg border px-3 py-1.5 text-[12.5px] font-semibold', status === s ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:text-foreground')}>
            {s === 'all' ? 'All' : REFUND_REQUEST_STATUS_LABEL[s]}
          </button>
        ))}
      </div>

      <form className="flex flex-wrap items-end gap-2 text-[12.5px]" onSubmit={e => { e.preventDefault(); applySearch() }} aria-label="Search refund requests">
        <label className="flex flex-col gap-1 font-medium text-muted-foreground">Search by
          <select value={field} onChange={e => setField(e.target.value as Field)} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground">
            {(Object.keys(FIELD_LABEL) as Field[]).map(f => <option key={f} value={f}>{FIELD_LABEL[f]}</option>)}
          </select>
        </label>
        <label className="flex min-w-[12rem] flex-1 flex-col gap-1 font-medium text-muted-foreground">Exact value
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={FIELD_LABEL[field]} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground" />
        </label>
        <label className="flex flex-col gap-1 font-medium text-muted-foreground">From
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground" />
        </label>
        <label className="flex flex-col gap-1 font-medium text-muted-foreground">To
          <input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-9 rounded-lg border border-border bg-background px-2 text-foreground" />
        </label>
        <button type="submit" className="h-9 rounded-lg border border-primary bg-primary/10 px-3 font-semibold text-primary">Search</button>
        {(applied.q || applied.from || applied.to) && <button type="button" onClick={clearSearch} className="h-9 rounded-lg border border-border px-3 font-semibold text-muted-foreground hover:text-foreground">Clear</button>}
      </form>

      {msg && <p role="status" className={cn('text-[13px]', msg.kind === 'error' ? 'text-destructive' : 'text-emerald-600')}>{msg.text}</p>}

      {loadError ? (
        <div role="alert" data-testid="panel-load-error" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-[13px] text-destructive">
          <span>Refund requests could not be loaded ({loadError}). This is an error, not an empty list.</span>
          <button type="button" onClick={() => { setLoadError(null); setReloadKey(k => k + 1) }} className="rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground hover:bg-muted">Retry</button>
        </div>
      ) : items === null ? <p className="text-[13px] text-muted-foreground">Loading…</p>
        : items.length === 0 ? <p className="text-[13px] text-muted-foreground">No refund requests match.</p>
        : (
          <ul className="space-y-2">
            {items.map(r => (
              <li key={r.requestId} className="rounded-xl border border-border bg-card">
                <button type="button" onClick={() => void toggle(r.requestId)} aria-expanded={open === r.requestId}
                  className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left">
                  <span className="min-w-0">
                    <span className="block text-[13px] font-semibold text-foreground">{r.attendeeName ?? '—'} <span className="font-normal text-muted-foreground">· {r.eventName ?? r.eventSlug ?? '—'}</span></span>
                    <span className="block font-mono text-[11.5px] text-muted-foreground">{r.registrationId} · requested {when(r.createdAt)}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-semibold tabular-nums text-foreground">{formatRefundPaise(r.requestedPaise)}</span>
                    <span className="rounded-md border border-border px-2 py-0.5">{r.refundType === 'full' ? 'Full' : 'Partial'}</span>
                    {!r.gatewayApprovable && r.status === 'pending_review' && <span className="rounded-md border border-amber-500/40 px-2 py-0.5 text-amber-700">Not gateway-approvable</span>}
                    <Pill status={r.status} />
                  </span>
                </button>
                {open === r.requestId && (
                  <div className="space-y-3 border-t border-border px-4 py-3 text-[12.5px]">
                    <p className="break-words text-foreground"><span className="text-muted-foreground">Organizer’s reason: </span>{r.reason}</p>
                    {!detail || detail.request.requestId !== r.requestId ? <p className="text-muted-foreground">Loading details…</p> : (
                      <RequestDetail d={detail} />
                    )}
                    <div className="flex flex-wrap gap-2 pt-1">
                      {(detail?.request.requestId === r.requestId ? detail.request.status : r.status) === 'pending_review' && (
                        <>
                          <button type="button" disabled={busy === r.requestId || !(detail?.request.gatewayApprovable ?? r.gatewayApprovable)} onClick={() => void act(r, 'approve')}
                            title={(detail?.request.gatewayApprovable ?? r.gatewayApprovable) ? undefined : 'The requested amount is more than what is left on this payment'}
                            className="rounded-lg border border-emerald-600/40 bg-emerald-50 px-3 py-1.5 font-semibold text-emerald-800 hover:bg-emerald-100 disabled:opacity-50">Approve &amp; refund</button>
                          <button type="button" disabled={busy === r.requestId} onClick={() => void act(r, 'reject')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Reject</button>
                        </>
                      )}
                      {(detail?.request.requestId === r.requestId ? detail.request : r).status === 'approved' && !(detail?.request.requestId === r.requestId ? detail.request : r).gatewayRefundId && (
                        <>
                          <button type="button" disabled={busy === r.requestId} onClick={() => void act(r, 'retry')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Retry refund</button>
                          <button type="button" disabled={busy === r.requestId} onClick={() => void act(r, 'withdraw')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Withdraw approval</button>
                          <button type="button" disabled={busy === r.requestId} onClick={() => void act(r, 'conclude')} title="Only when the gateway proves no refund was created" className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Conclude: no refund at gateway</button>
                        </>
                      )}
                      <button type="button" disabled={busy === r.requestId} onClick={() => void act(r, 'refresh')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Refresh status</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      {nextCursor && (
        <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold hover:bg-muted disabled:opacity-50">
          {loadingMore ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  )
}

function RequestDetail({ d }: { d: DetailResponse }) {
  const r = d.request
  return (
    <>
      <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
        <div><dt className="inline text-muted-foreground">Status: </dt><dd className="inline"><Pill status={r.status} /></dd></div>
        <div><dt className="inline text-muted-foreground">Requested: </dt><dd className="inline tabular-nums">{formatRefundPaise(r.requestedPaise)} ({r.refundType})</dd></div>
        <div><dt className="inline text-muted-foreground">Charged / confirmed refunded / in flight / remaining now: </dt><dd className="inline tabular-nums">{formatRefundPaise(d.current.chargedPaise)} / {formatRefundPaise(d.current.previouslyRefundedPaise)} / {formatRefundPaise(d.current.inFlightPaise ?? 0)} / {formatRefundPaise(d.current.remainingPaise)}</dd></div>
        <div><dt className="inline text-muted-foreground">At request: </dt><dd className="inline tabular-nums">{formatRefundPaise(r.chargedPaise)} charged, {formatRefundPaise(r.previouslyRefundedPaise)} refunded</dd></div>
        <div><dt className="inline text-muted-foreground">Registration: </dt><dd className="inline">{d.registration ? `${d.registration.status ?? '—'} · payment ${d.registration.paymentStatus ?? '—'}${d.registration.ticketCode ? ` · ${d.registration.ticketCode}` : ''}` : 'not found'}</dd></div>
        <div><dt className="inline text-muted-foreground">Pass: </dt><dd className="inline">{d.registration?.passName ?? '—'}{r.passRefundable === null ? '' : ` · pass setting “Refundable”: ${r.passRefundable ? 'on' : 'off'} (context only)`}</dd></div>
        <div><dt className="inline text-muted-foreground">Payment / order: </dt><dd className="inline font-mono">{d.payment.paymentId ?? '—'} / {d.payment.orderId ?? '—'} ({d.payment.provider})</dd></div>
        <div><dt className="inline text-muted-foreground">Organizer: </dt><dd className="inline">{d.organizer.name ?? '—'} {d.organizer.email ? `<${d.organizer.email}>` : ''} <span className="font-mono text-muted-foreground">{d.organizer.uid}</span></dd></div>
        <div><dt className="inline text-muted-foreground">Attendee: </dt><dd className="inline">{r.attendeeName ?? '—'} {r.attendeeEmail ? `<${r.attendeeEmail}>` : ''}</dd></div>
        <div><dt className="inline text-muted-foreground">Settlement: </dt><dd className="inline">{d.settlement ? `${d.settlement.status ?? '—'}${d.settlement.releaseStatus ? ` · ${d.settlement.releaseStatus}` : ''} · net ${formatRefundPaise(d.settlement.netSettlementPaise)}${d.settlement.holds.length ? ` · holds: ${d.settlement.holds.join(', ')}` : ''}` : '—'}</dd></div>
        {d.liability && <div><dt className="inline text-muted-foreground">Cancellation liability: </dt><dd className="inline">{d.liability.status ?? '—'} · outstanding {formatRefundPaise(d.liability.outstandingRefundPaise)}</dd></div>}
        {r.gatewayRefundId && <div><dt className="inline text-muted-foreground">Gateway refund: </dt><dd className="inline font-mono">{r.gatewayRefundId}</dd></div>}
      </dl>
      {d.current.reasons.length > 0 && r.status === 'pending_review' && <p className="text-amber-700">Current blockers: {d.current.reasons.join(', ')}</p>}
      {r.failureReason && <p className="text-red-600">{r.failureReason}</p>}
      {r.reviewReason && <p className="text-muted-foreground">Review: {r.reviewReason} ({r.reviewedBy ?? '—'}, {when(r.reviewedAt)})</p>}
      <div>
        <p className="font-semibold text-foreground">Refunds of this registration</p>
        {d.refunds.length === 0 ? <p className="text-muted-foreground">None recorded.</p>
          : <ul className="mt-1 space-y-0.5">{d.refunds.map(x => <li key={x.id} className="font-mono">{x.id} — {formatRefundPaise(x.amountPaise)} · {x.status === 'failed' ? 'failed' : x.confirmed === false ? 'gateway-pending (not confirmed)' : 'confirmed'} ({x.status ?? '—'}){x.origin ? ` · ${x.origin}` : ''}{x.reviewOpen ? ' · review open' : ''}</li>)}</ul>}
      </div>
      <div>
        <p className="font-semibold text-foreground">Request history</p>
        <ul className="mt-1 space-y-0.5">{r.history.map((h, i) => <li key={i}>{when(h.atMs ? new Date(h.atMs).toISOString() : null)} — {refundRequestStatusLabel(h.status)}{h.by ? ` by ${h.by}` : ''}{h.note ? ` · ${h.note}` : ''}</li>)}</ul>
      </div>
      <div>
        <p className="font-semibold text-foreground">Audit</p>
        {d.audit.length === 0 ? <p className="text-muted-foreground">No audit rows yet.</p>
          : <ul className="mt-1 space-y-0.5">{d.audit.map(a => <li key={a.id}>{when(a.createdAt)} — {a.action} by {a.adminUid ?? '—'} ({a.actorRole ?? '—'}){a.reason ? `: ${a.reason}` : ''}</li>)}</ul>}
      </div>
    </>
  )
}
