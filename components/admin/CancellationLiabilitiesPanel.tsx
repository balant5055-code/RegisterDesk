'use client'

// PL-A7 · P2-16 — Super Admin UI for F-07 paid-cancellation liabilities, on the EXISTING API only
// (/api/admin/finance/cancellation-liabilities):
//   GET ?status=…&cursor=…        → a page of liabilities          GET ?registrationId=… → one, with its evidence
//   POST decision 'reconcile_refunds' → apply the AUTHORITATIVE refund evidence (gateway / manual refunds) now
//   POST decision 'no_refund'         → the explicit, reasoned decision that the outstanding amount is not refunded
// A refund itself is made through the existing refund workflows — never from here. The server refuses a no-refund
// decision while any refund is in flight or unresolved; the screen shows its reason. A stable requestId per decision
// makes a double submission idempotent.

import { useCallback, useEffect, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { useConfirm } from '@/components/ui'

type Liability = {
  id: string; status: string; eventSlug?: string | null; settlementAtCancellation?: string
  amounts?: { chargedPaise?: number | null; refundedAtCancellationPaise?: number | null; outstandingRefundPaise?: number | null; organizerNetPaise?: number | null; platformExposurePaise?: number | null }
  refundedPaise?: number | null; outstandingRefundPaise?: number | null
}
const STATUSES = ['open', 'partially_refunded', 'resolved_refunded', 'resolved_no_refund'] as const
const STATUS_LABEL: Record<string, string> = { open: 'Open', partially_refunded: 'Partially refunded', resolved_refunded: 'Resolved — refunded', resolved_no_refund: 'Resolved — no refund' }
const rupees = (p: number | null | undefined) => (typeof p === 'number' ? `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—')
const newId = () => `cl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.slice(0, 40)

async function authed(url: string, init?: RequestInit) {
  const token = await getAuth().currentUser?.getIdToken()
  return fetch(url, { ...init, cache: 'no-store', headers: { ...(init?.headers ?? {}), 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } })
}

export function CancellationLiabilitiesPanel() {
  const { confirm, prompt } = useConfirm()
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('open')
  const [items, setItems] = useState<Liability[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [reload, setReload] = useState(0)

  const page = useCallback(async (s: string, after: string | null) => {
    const r = await authed(`/api/admin/finance/cancellation-liabilities?status=${s}&limit=50${after ? `&cursor=${encodeURIComponent(after)}` : ''}`)
    const d = await r.json().catch(() => ({})) as { items?: Liability[]; nextCursor?: string | null; error?: string }
    if (!r.ok) throw new Error(d.error ?? `Could not load liabilities (${r.status}).`)
    return d
  }, [])

  useEffect(() => {
    let alive = true
    page(status, null).then(d => { if (alive) { setItems(d.items ?? []); setCursor(d.nextCursor ?? null) } })
      .catch(e => { if (alive) setError(e instanceof Error ? e.message : 'Could not load liabilities.') })
    return () => { alive = false }
  }, [status, reload, page])

  // the list is reset where the reload is ASKED for (not inside the effect)
  const refresh = (next?: (typeof STATUSES)[number]) => { setItems(null); setError(null); if (next) setStatus(next); setReload(k => k + 1) }

  const decide = async (l: Liability, decision: 'reconcile_refunds' | 'no_refund') => {
    const outstanding = l.amounts?.outstandingRefundPaise ?? l.outstandingRefundPaise ?? null
    let reason = ''
    if (decision === 'no_refund') {
      reason = (await prompt({ title: 'Reason required', message: `Why will the outstanding ${rupees(outstanding)} NOT be refunded? (3–500 characters)`, required: true, multiline: true }))?.trim() ?? ''
      if (!reason) return
    }
    const ok = await confirm({
      tone: decision === 'no_refund' ? 'danger' : undefined,
      message: decision === 'reconcile_refunds'
        ? `Apply the recorded refund evidence for ${l.id}? Gateway refunds counted as processed and completed manual refunds are applied; if they cover the ${rupees(l.amounts?.chargedPaise)} charge the liability is resolved and its cancellation hold removed. Nothing is refunded here.`
        : `Record that the outstanding ${rupees(outstanding)} will NOT be refunded for ${l.id}? The cancellation hold is removed (the settlement returns to the normal release if nothing else holds it). Refused while any refund is in flight or unresolved. A later refund is recorded as post-resolution evidence.`,
    })
    if (!ok) return
    setBusy(true); setMsg(null)
    try {
      const r = await authed('/api/admin/finance/cancellation-liabilities', { method: 'POST', body: JSON.stringify({
        registrationId: l.id, decision, ...(decision === 'no_refund' ? { reason, confirm: true, requestId: newId() } : {}),
      }) })
      const d = await r.json().catch(() => ({})) as { error?: string }
      setMsg(r.ok ? { kind: 'ok', text: decision === 'reconcile_refunds' ? 'Refund evidence applied.' : 'Recorded: no refund.' } : { kind: 'error', text: d.error ?? `The decision failed (${r.status}).` })
      refresh()
    } finally { setBusy(false) }
  }

  const more = async () => {
    if (!cursor) return
    try { const d = await page(status, cursor); setItems(p => [...(p ?? []), ...(d.items ?? [])]); setCursor(d.nextCursor ?? null) }
    catch (e) { setError(e instanceof Error ? e.message : 'Could not load more.') }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="cancellation-liabilities-panel" aria-labelledby="cl-h">
      <h2 id="cl-h" className="text-[15px] font-semibold text-foreground">Cancellation liabilities</h2>
      <p className="text-[12.5px] text-muted-foreground">Paid registrations cancelled before the attendee was refunded in full. Refunds are made through the refund workflows; here you apply their evidence or record a reasoned no-refund decision.</p>
      <div role="group" aria-label="Status" className="flex flex-wrap gap-1">
        {STATUSES.map(s => (
          <button key={s} type="button" aria-pressed={status === s} onClick={() => refresh(s)}
            className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${status === s ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}>{STATUS_LABEL[s]}</button>
        ))}
      </div>
      {msg && <p className={msg.kind === 'ok' ? 'text-[13px] text-emerald-700' : 'text-[13px] text-destructive'}>{msg.text}</p>}
      {error ? <p role="alert" className="text-[13px] text-destructive">{error} <button type="button" className="underline" onClick={() => refresh()}>Retry</button></p>
        : items === null ? <p className="text-[13px] text-muted-foreground">Loading…</p>
        : items.length === 0 ? <p className="text-[13px] text-muted-foreground">No liabilities in this status.</p>
        : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-[12.5px]">
              <thead className="text-muted-foreground"><tr><th className="py-1 pr-2">Registration</th><th className="pr-2">Charged</th><th className="pr-2">Refunded</th><th className="pr-2">Outstanding</th><th className="pr-2">Settlement at cancel</th><th className="pr-2">Status</th><th /></tr></thead>
              <tbody>
                {items.map(l => (
                  <tr key={l.id} className="border-t border-border align-top">
                    <td className="break-all py-1.5 pr-2">{l.id}<span className="block text-muted-foreground">{l.eventSlug ?? ''}</span></td>
                    <td className="pr-2 tabular-nums">{rupees(l.amounts?.chargedPaise)}</td>
                    <td className="pr-2 tabular-nums">{rupees(l.refundedPaise ?? l.amounts?.refundedAtCancellationPaise)}</td>
                    <td className="pr-2 tabular-nums">{rupees(l.outstandingRefundPaise ?? l.amounts?.outstandingRefundPaise)}</td>
                    <td className="pr-2">{l.settlementAtCancellation ?? '—'}{(l.amounts?.platformExposurePaise ?? 0) > 0 && <span className="block text-amber-700">Already released: {rupees(l.amounts?.platformExposurePaise)} at risk</span>}</td>
                    <td className="pr-2">{STATUS_LABEL[l.status] ?? l.status}</td>
                    <td className="whitespace-nowrap">
                      {(l.status === 'open' || l.status === 'partially_refunded') && (
                        <span className="flex gap-1.5">
                          <button type="button" disabled={busy} onClick={() => void decide(l, 'reconcile_refunds')} className="rounded-md border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50">Apply refunds</button>
                          <button type="button" disabled={busy} onClick={() => void decide(l, 'no_refund')} className="rounded-md border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50">No refund…</button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {cursor && <button type="button" onClick={() => void more()} className="mt-2 rounded-md border border-border px-2.5 py-1 text-[12px] font-medium hover:bg-muted">Load more</button>}
          </div>
        )}
    </section>
  )
}
