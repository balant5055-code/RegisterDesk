'use client'

// Financial remediation Phase 4 · Super Admin review of Razorpay refunds made OUTSIDE RegisterDesk
// (Finance › External Refunds). Shows, per refund: the original payment and order, the gateway amount and
// status, what it is linked to (or that it is unlinked / mismatched), the payment's other refunds, whether
// the internal entitlement is still active, every event seen, and the audit trail. It offers ONLY:
//   • Acknowledge — a review outcome with a reason; NOTHING about the entitlement changes;
//   • Re-check gateway — re-reads the payment's refund list (read-only) and records anything missed.
// An entitlement change is made separately, through that entitlement's own workflow. The server enforces
// the Super Admin role, the reason and the confirmation independently of this screen.

import { useEffect, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { useConfirm } from '@/components/ui'
import type { GatewayRefundsListResponse, GatewayRefundDetailResponse, GatewayRefundView } from '@/app/api/admin/finance/gateway-refunds/route'

const rupees = (p: number | null | undefined) => (typeof p !== 'number' ? '—' : `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : '—')
const STATE_LABEL: Record<string, string> = { open: 'Needs review', reviewed: 'Reviewed', not_required: 'RegisterDesk refund (no review)' }
const LINK_LABEL: Record<string, string> = { licence_order: 'Licence / service order', wallet_topup: 'Wallet top-up', unlinked: 'Unlinked' }

async function authed(input: string, init?: RequestInit) {
  const token = await getAuth().currentUser?.getIdToken()
  return fetch(input, { ...init, headers: { ...(init?.headers ?? {}), ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' } })
}

export function ExternalRefundsPanel() {
  const { confirm, prompt } = useConfirm()
  const [state, setState] = useState<'open' | 'reviewed' | 'not_required' | 'all'>('open')
  const [items, setItems] = useState<GatewayRefundView[] | null>(null)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [detail, setDetail] = useState<GatewayRefundDetailResponse | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // PL-A8 · P3-6 — a failed load is an explicit state (it used to leave "Loading…" up forever)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const r = await authed(`/api/admin/finance/gateway-refunds?state=${state}`)
        if (!alive) return
        if (!r.ok) { setLoadError(`HTTP ${r.status}`); return }
        const d = await r.json() as GatewayRefundsListResponse
        if (alive) { setItems(d.items); setNextCursor(d.nextCursor); setLoadError(null) }
      } catch (e) { if (alive) setLoadError(e instanceof Error ? e.message : 'network error') }
    })()
    return () => { alive = false }
  }, [state, reloadKey])

  const loadMore = async () => {
    if (!nextCursor) return
    const r = await authed(`/api/admin/finance/gateway-refunds?state=${state}&cursor=${encodeURIComponent(nextCursor)}`).catch(() => null)
    if (!r || !r.ok) { setMsg({ kind: 'error', text: 'Could not load more. Retry with "Load more".' }); return }
    const d = await r.json() as GatewayRefundsListResponse
    setItems(prev => [...(prev ?? []), ...d.items.filter(x => !(prev ?? []).some(p => p.refundId === x.refundId))])
    setNextCursor(d.nextCursor)
  }

  const openDetail = async (id: string) => {
    if (open === id) { setOpen(null); setDetail(null); return }
    setOpen(id); setDetail(null)
    const r = await authed(`/api/admin/finance/gateway-refunds?id=${encodeURIComponent(id)}`)
    if (r.ok) setDetail(await r.json() as GatewayRefundDetailResponse)
    else setMsg({ kind: 'error', text: 'Could not load this refund.' })
  }

  const act = async (g: GatewayRefundView, action: 'acknowledge' | 'reconcile', outcome?: 'no_entitlement_change' | 'entitlement_review_required') => {
    const reason = (await prompt({ title: 'Reason required', message: action === 'reconcile' ? 'Why re-check the gateway? (3–500 characters)' : 'Review note (3–500 characters):', required: true, multiline: true }))?.trim()
    if (!reason) return
    const ok = await confirm({
      message: action === 'reconcile'
        ? 'Re-read this payment’s refunds from Razorpay (read-only) and record any that are missing? Nothing else changes.'
        : outcome === 'entitlement_review_required'
          ? 'Record that this entitlement needs a change? Nothing changes now — make the change through that entitlement’s own workflow.'
          : 'Record that no entitlement change is needed? The entitlement stays exactly as it is.',
    })
    if (!ok) return
    setBusy(g.refundId); setMsg(null)
    try {
      const r = await authed('/api/admin/finance/gateway-refunds', { method: 'POST', body: JSON.stringify({ refundId: g.refundId, action, outcome, reason, confirm: true }) })
      const d = await r.json().catch(() => ({})) as { error?: string; recorded?: number }
      if (!r.ok) { setMsg({ kind: 'error', text: d.error ?? 'The action failed.' }); return }
      setMsg({ kind: 'ok', text: action === 'reconcile' ? `Gateway re-checked — ${d.recorded ?? 0} new refund record(s).` : 'Review recorded. No entitlement was changed.' })
      setOpen(null); setDetail(null); setReloadKey(k => k + 1)
    } finally { setBusy(null) }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card p-4 text-[13px] text-muted-foreground">
        Refunds made at Razorpay outside RegisterDesk (dashboard, support, chargebacks) and refunds of payments RegisterDesk cannot identify.
        Recording a refund never changes an entitlement — the licence, capacity, service units or wallet stay as they are until changed through their own workflow.
      </div>
      <div className="flex flex-wrap gap-2">
        {(['open', 'reviewed', 'not_required', 'all'] as const).map(s => (
          <button key={s} type="button" onClick={() => { if (s !== state) { setItems(null); setLoadError(null); setState(s) } }}
            className={`rounded-lg border px-3 py-1.5 text-[12.5px] font-semibold ${state === s ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:text-foreground'}`}>
            {s === 'all' ? 'All' : STATE_LABEL[s]}
          </button>
        ))}
      </div>
      {msg && <p role="status" className={`text-[13px] ${msg.kind === 'error' ? 'text-destructive' : 'text-emerald-600'}`}>{msg.text}</p>}
      {loadError ? (
        <div role="alert" data-testid="panel-load-error" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-[13px] text-destructive">
          <span>External refunds could not be loaded ({loadError}). This is an error, not an empty list.</span>
          <button type="button" onClick={() => { setLoadError(null); setReloadKey(k => k + 1) }} className="rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground hover:bg-muted">Retry</button>
        </div>
      ) : items === null ? <p className="text-[13px] text-muted-foreground">Loading…</p>
        : items.length === 0 ? <p className="text-[13px] text-muted-foreground">Nothing here.</p>
        : (
          <ul className="space-y-2">
            {items.map(g => (
              <li key={g.refundId} className="rounded-xl border border-border bg-card">
                <button type="button" onClick={() => void openDetail(g.refundId)} className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left">
                  <span className="min-w-0">
                    <span className="block font-mono text-[12.5px] text-foreground">{g.refundId}</span>
                    <span className="block text-[12px] text-muted-foreground">Payment {g.paymentId} · {LINK_LABEL[g.link.kind] ?? g.link.kind}{g.link.licenseOrderId ? ` · ${g.link.licenseOrderId}` : ''}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-semibold tabular-nums text-foreground">{rupees(g.amountPaise)} {g.currency ?? '?'}</span>
                    <span className="rounded-md border border-border px-2 py-0.5">{g.status}</span>
                    <span className="rounded-md border border-border px-2 py-0.5">{STATE_LABEL[g.review.state] ?? g.review.state}</span>
                    {g.problems.length > 0 && <span className="rounded-md border border-amber-500/40 px-2 py-0.5 text-amber-700">{g.problems.length} problem(s)</span>}
                  </span>
                </button>
                {open === g.refundId && (
                  <div className="space-y-3 border-t border-border px-4 py-3 text-[12.5px]">
                    <p className="font-medium text-foreground">{g.entitlement.summary}</p>
                    <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-2">
                      <div><dt className="inline text-muted-foreground">Razorpay order: </dt><dd className="inline font-mono">{g.link.razorpayOrderId ?? '—'}</dd></div>
                      <div><dt className="inline text-muted-foreground">Verification: </dt><dd className="inline">{g.link.verification}</dd></div>
                      <div><dt className="inline text-muted-foreground">Event / organizer: </dt><dd className="inline">{g.link.eventId ?? '—'} / {g.link.organizerUid ?? '—'}</dd></div>
                      <div><dt className="inline text-muted-foreground">Order status: </dt><dd className="inline">{g.entitlement.orderStatus ?? '—'}{g.entitlement.licenceStatus ? ` · licence ${g.entitlement.licenceStatus}` : ''}</dd></div>
                      <div><dt className="inline text-muted-foreground">Gateway created: </dt><dd className="inline">{when(g.gatewayCreatedAt)}</dd></div>
                      <div><dt className="inline text-muted-foreground">Related holds: </dt><dd className="inline font-mono">{g.link.relatedHoldIds.join(', ') || '—'}</dd></div>
                    </dl>
                    {g.problems.length > 0 && <p className="text-amber-700">Problems: {g.problems.join(', ')}</p>}
                    {detail?.refund.refundId === g.refundId && (
                      <>
                        <div>
                          <p className="font-semibold text-foreground">All refunds of this payment</p>
                          <p className="text-muted-foreground">Returned (processed) {rupees(detail.payment.totals?.processedPaise as number)} of {rupees(detail.payment.totals?.chargedPaise as number | null)} · pending {rupees(detail.payment.totals?.pendingPaise as number)} · failed {rupees(detail.payment.totals?.failedPaise as number)}</p>
                          <ul className="mt-1 space-y-0.5">{detail.payment.refunds.map(r => <li key={r.refundId} className="font-mono">{r.refundId} — {rupees(r.amountPaise)} · {r.status}</li>)}</ul>
                        </div>
                        <div>
                          <p className="font-semibold text-foreground">Events seen</p>
                          <ul className="mt-1 space-y-0.5">{detail.refund.history.map((e, i) => <li key={i}>{when(e.receivedAt)} — {e.eventType} · {e.status} ({e.source}){e.applied ? '' : ' · kept for audit, did not change the status'}{e.failureReason ? ` · ${e.failureReason}` : ''}</li>)}</ul>
                        </div>
                        <div>
                          <p className="font-semibold text-foreground">Audit</p>
                          {detail.audit.length === 0 ? <p className="text-muted-foreground">No decisions yet.</p>
                            : <ul className="mt-1 space-y-0.5">{detail.audit.map(a => <li key={a.id}>{when(a.at)} — {a.action}{a.outcome ? ` (${a.outcome})` : ''} by {a.adminUid ?? '—'}: {a.reason ?? ''}</li>)}</ul>}
                        </div>
                      </>
                    )}
                    {g.review.state === 'reviewed' && <p className="text-muted-foreground">Reviewed {when(g.review.at)} by {g.review.by ?? '—'} — {g.review.outcome}: {g.review.reason}</p>}
                    {g.review.reopenedBecause && <p className="text-amber-700">Reopened: {g.review.reopenedBecause}</p>}
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button type="button" disabled={busy === g.refundId} onClick={() => void act(g, 'acknowledge', 'no_entitlement_change')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">No entitlement change needed</button>
                      <button type="button" disabled={busy === g.refundId} onClick={() => void act(g, 'acknowledge', 'entitlement_review_required')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Entitlement change needed</button>
                      <button type="button" disabled={busy === g.refundId} onClick={() => void act(g, 'reconcile')} className="rounded-lg border border-border px-3 py-1.5 font-semibold hover:bg-muted disabled:opacity-50">Re-check gateway</button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      {nextCursor && <button type="button" onClick={() => void loadMore()} className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold hover:bg-muted">Load more</button>}
    </div>
  )
}
