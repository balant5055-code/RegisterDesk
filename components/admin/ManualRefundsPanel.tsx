'use client'

// PL-A7 · P2-16 — Super Admin UI for MANUAL attendee refunds (money returned OUTSIDE the gateway). It only calls the
// EXISTING APIs — nothing here computes or moves money:
//   GET  /api/admin/registrations/[id]/manual-refunds        → the registration's manual refunds (any status)
//   POST /api/admin/registrations/[id]/manual-refunds        → REQUEST one (claim + settlement hold; nothing is sent)
//   POST /api/admin/manual-refunds/[mrr_id] complete|cancel  → record the completed transfer (applies the accounting) / withdraw
// Every rule — Super Admin only, the refundable cap, gateway/manual exclusivity, dispute and settlement holds, the
// single-Super-Admin model (PL-A5B) — is enforced by the server; this screen shows its answers. A request carries a
// stable requestKey for the form's lifetime, so a double submission returns the SAME request (no duplicate).

import { useCallback, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { useConfirm } from '@/components/ui'

type Rec = {
  id: string; status: string; amountPaise: number; chargedPaise: number; method: string; recipient?: { name?: string; detail?: string }
  reason: string; requestedBy: string; completedBy?: string; reference?: string; transferredOn?: string; heldSettlement?: boolean
}
const METHODS = ['bank_transfer', 'upi', 'cash', 'cheque', 'other'] as const
const rupees = (p: number | null | undefined) => (typeof p === 'number' ? `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—')
const newKey = () => `mr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.slice(0, 40)
const STATUS_LABEL: Record<string, string> = { requested: 'Requested — not yet paid', completed: 'Completed — transfer recorded', cancelled: 'Cancelled' }

async function authed(url: string, init?: RequestInit) {
  const token = await getAuth().currentUser?.getIdToken()
  return fetch(url, { ...init, cache: 'no-store', headers: { ...(init?.headers ?? {}), 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } })
}

/** PURE — rupees text → integer paise, or null when not a positive amount with at most 2 decimals. */
export function parseRupeesToPaise(v: string): number | null {
  const t = v.trim()
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null
  const [r, d = ''] = t.split('.')
  const p = Number(r) * 100 + Number((d + '00').slice(0, 2))
  return Number.isSafeInteger(p) && p > 0 ? p : null
}

export function ManualRefundsPanel() {
  const { confirm, prompt } = useConfirm()
  const [regId, setRegId] = useState('')
  const [loaded, setLoaded] = useState<string | null>(null)
  const [items, setItems] = useState<Rec[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [form, setForm] = useState({ amount: '', method: 'bank_transfer', name: '', detail: '', reason: '', confirmNoGateway: false })
  const [requestKey, setRequestKey] = useState(newKey)

  const load = useCallback(async (id: string) => {
    setLoadError(null); setItems(null); setMsg(null)
    const r = await authed(`/api/admin/registrations/${encodeURIComponent(id)}/manual-refunds`)
    const d = await r.json().catch(() => ({})) as { items?: Rec[]; error?: string }
    if (!r.ok) { setLoaded(null); setLoadError(d.error ?? `Could not load manual refunds (${r.status}).`); return }
    setLoaded(id); setItems(d.items ?? [])
  }, [])

  const request = async () => {
    if (!loaded) return
    const amountPaise = parseRupeesToPaise(form.amount)
    if (amountPaise === null) { setMsg({ kind: 'error', text: 'Enter a positive amount in rupees (up to 2 decimals).' }); return }
    const ok = await confirm({
      tone: 'danger',
      message: `Request a manual refund of ${rupees(amountPaise)} for registration ${loaded}? Nothing is sent: the registration moves to refund pending and the organizer's settlement is held until you record the completed transfer (or cancel). The server refuses an amount above what is still refundable, and any payment with a gateway refund or open dispute.`,
    })
    if (!ok) return
    setBusy(true); setMsg(null)
    try {
      const r = await authed(`/api/admin/registrations/${encodeURIComponent(loaded)}/manual-refunds`, { method: 'POST', body: JSON.stringify({
        requestKey, amountPaise, method: form.method, recipientName: form.name, recipientDetail: form.detail || undefined, reason: form.reason,
        ...(form.confirmNoGateway ? { confirmNoGatewayRefund: true } : {}),
      }) })
      const d = await r.json().catch(() => ({})) as { error?: string; duplicate?: boolean }
      if (!r.ok) { setMsg({ kind: 'error', text: d.error ?? `The request failed (${r.status}).` }); return }
      setMsg({ kind: 'ok', text: d.duplicate ? 'This request was already recorded — nothing new was created.' : 'Manual refund requested. Record the transfer once the money has been returned.' })
      setRequestKey(newKey()); setForm(f => ({ ...f, amount: '', reason: '' }))
      await load(loaded)
    } finally { setBusy(false) }
  }

  const act = async (rec: Rec, action: 'complete' | 'cancel') => {
    let body: Record<string, unknown>
    if (action === 'complete') {
      const reference = (await prompt({ title: 'Transfer reference', message: `UTR / receipt number of the ${rupees(rec.amountPaise)} transfer to ${rec.recipient?.name ?? 'the attendee'}:`, required: true }))?.trim()
      if (!reference) return
      const transferredOn = (await prompt({ title: 'Transfer date', message: 'Date the money was returned (YYYY-MM-DD, not in the future):', required: true }))?.trim()
      if (!transferredOn) return
      const reason = (await prompt({ title: 'Note', message: 'How was the transfer confirmed? (3–500 characters)', required: true, multiline: true }))?.trim()
      if (!reason) return
      const ok = await confirm({ tone: 'danger', message: `Record ${rupees(rec.amountPaise)} as RETURNED to the attendee (reference ${reference})? The refund's accounting is applied now: the organizer's proportional share of the net is reversed (a clawback records any shortfall) and the registration is updated. This cannot be undone.` })
      if (!ok) return
      body = { action, reference, transferredOn, reason }
    } else {
      const reason = (await prompt({ title: 'Cancel request', message: 'Why is this manual refund withdrawn? (3–500 characters)', required: true, multiline: true }))?.trim()
      if (!reason) return
      const ok = await confirm({ message: `Withdraw the ${rupees(rec.amountPaise)} manual refund request? Its claim and settlement hold are lifted. Only possible while no transfer has been recorded.` })
      if (!ok) return
      body = { action, reason }
    }
    setBusy(true); setMsg(null)
    try {
      const r = await authed(`/api/admin/manual-refunds/${encodeURIComponent(rec.id)}`, { method: 'POST', body: JSON.stringify(body) })
      const d = await r.json().catch(() => ({})) as { error?: string; duplicate?: boolean }
      setMsg(r.ok ? { kind: 'ok', text: action === 'complete' ? (d.duplicate ? 'Already recorded with this reference — nothing changed.' : 'Transfer recorded; the refund is complete.') : 'Request withdrawn.' }
        : { kind: 'error', text: d.error ?? `The action failed (${r.status}).` })
      if (loaded) await load(loaded)
    } finally { setBusy(false) }
  }

  return (
    <section className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="manual-refunds-panel" aria-labelledby="mr-h">
      <h2 id="mr-h" className="text-[15px] font-semibold text-foreground">Manual refunds</h2>
      <p className="text-[12.5px] text-muted-foreground">Money returned to an attendee outside the payment gateway (bank transfer, UPI, cash…). Requesting holds the organizer&apos;s settlement; recording the transfer applies the refund.</p>
      <form className="flex flex-wrap gap-2" onSubmit={e => { e.preventDefault(); if (regId.trim()) void load(regId.trim()) }}>
        <input value={regId} onChange={e => setRegId(e.target.value)} placeholder="Registration ID" aria-label="Registration ID"
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 py-1.5 text-[13px]" />
        <button type="submit" className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted">Load</button>
      </form>
      {loadError && <p role="alert" className="text-[13px] text-destructive">{loadError} <button type="button" className="underline" onClick={() => void load(regId.trim())}>Retry</button></p>}
      {msg && <p className={msg.kind === 'ok' ? 'text-[13px] text-emerald-700' : 'text-[13px] text-destructive'}>{msg.text}</p>}
      {loaded && items && (
        <>
          {items.length === 0 ? <p className="text-[13px] text-muted-foreground">No manual refunds for this registration.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-[12.5px]">
                <thead className="text-muted-foreground"><tr><th className="py-1 pr-2">Amount</th><th className="pr-2">Charged</th><th className="pr-2">Status</th><th className="pr-2">Recipient</th><th className="pr-2">By</th><th /></tr></thead>
                <tbody>
                  {items.map(r => (
                    <tr key={r.id} className="border-t border-border align-top">
                      <td className="py-1.5 pr-2 tabular-nums">{rupees(r.amountPaise)}</td>
                      <td className="pr-2 tabular-nums">{rupees(r.chargedPaise)}</td>
                      <td className="pr-2">{STATUS_LABEL[r.status] ?? r.status}{r.reference ? <span className="block text-muted-foreground">Ref {r.reference}{r.transferredOn ? ` · ${r.transferredOn}` : ''}</span> : null}</td>
                      <td className="pr-2">{r.method.replace('_', ' ')} · {r.recipient?.name ?? '—'}{r.recipient?.detail ? <span className="block text-muted-foreground">{r.recipient.detail}</span> : null}</td>
                      <td className="pr-2 text-muted-foreground">{r.requestedBy}{r.completedBy ? ` → ${r.completedBy}` : ''}</td>
                      <td className="whitespace-nowrap">
                        {r.status === 'requested' && (
                          <span className="flex gap-1.5">
                            <button type="button" disabled={busy} onClick={() => void act(r, 'complete')} className="rounded-md border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50">Record transfer</button>
                            <button type="button" disabled={busy} onClick={() => void act(r, 'cancel')} className="rounded-md border border-border px-2 py-1 font-medium hover:bg-muted disabled:opacity-50">Cancel</button>
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="grid gap-2 border-t border-border pt-3 sm:grid-cols-2">
            <label className="text-[12.5px]">Amount (₹)<input inputMode="decimal" value={form.amount} onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5" /></label>
            <label className="text-[12.5px]">Method<select value={form.method} onChange={e => setForm(f => ({ ...f, method: e.target.value }))} className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5">{METHODS.map(m => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}</select></label>
            <label className="text-[12.5px]">Recipient name<input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5" /></label>
            <label className="text-[12.5px]">Account / UPI (stored masked)<input value={form.detail} onChange={e => setForm(f => ({ ...f, detail: e.target.value }))} className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5" /></label>
            <label className="text-[12.5px] sm:col-span-2">Reason (3–500 characters)<textarea value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} rows={2} className="mt-1 w-full rounded-md border border-border bg-background px-2.5 py-1.5" /></label>
            <label className="flex items-center gap-2 text-[12px] text-muted-foreground sm:col-span-2"><input type="checkbox" checked={form.confirmNoGateway} onChange={e => setForm(f => ({ ...f, confirmNoGateway: e.target.checked }))} />Non-Razorpay payment only: I confirmed in that provider that no refund exists</label>
            <div className="sm:col-span-2"><button type="button" disabled={busy} onClick={() => void request()} className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-semibold hover:bg-muted disabled:opacity-50">Request manual refund</button></div>
          </div>
        </>
      )}
    </section>
  )
}
