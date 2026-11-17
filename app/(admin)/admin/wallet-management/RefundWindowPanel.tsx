'use client'

// RD-RRW — Super Admin › Wallet Management › one event: its Event Wallet service-refund request window, and the
// override (extend an open window / reopen a closed one) through POST /api/admin/events/[slug]/refund-window.
//
// Display only + one action. Everything shown comes from the server's refundWindowSummary (the same reader the
// organizer's submission is judged by), so this view cannot show an open window the server would refuse. The
// override changes ONLY the submission deadline: caps, unused units, the 2% deduction and payouts are untouched.

import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { Button, Dialog, StatusChip } from '@/components/ui'
import { refundWindowLabel } from '@/lib/wallet/serviceRequestRules'
import type { RefundWindowSummary } from '@/lib/events/refundRequestWindow'

const SOURCE: Record<RefundWindowSummary['source'], string> = {
  override: 'Super Admin override', locked: 'locked at first closure', event: 'event policy', legacy: 'legacy default (24 hours)',
}
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—')
/** A datetime-local value (the viewer's local time) for an ISO instant — the picker's lower bound. */
const toLocalInput = (ms: number) => {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`
}

export default function RefundWindowPanel({ slug, summary, onChanged }: { slug: string | null; summary: RefundWindowSummary | null; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [when, setWhen] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [minWhen, setMinWhen] = useState('')

  if (!summary) return null
  const canOverride = !!slug && (summary.closed || summary.policyLocked) && summary.deadlineAt !== null

  // The new deadline is the Super Admin's explicit choice (no suggested value); the picker starts no earlier than the
  // later of now and the current deadline (taken when the dialog opens), and the server re-checks every bound.
  const start = () => {
    const now = Date.now()
    setMinWhen(toLocalInput(Math.max(now, summary.deadlineAt ? Date.parse(summary.deadlineAt) : now)))
    setWhen(''); setReason(''); setError(null); setOpen(true)
  }
  const submit = async () => {
    const ms = Date.parse(when)   // datetime-local is parsed as the viewer's local time
    if (!Number.isFinite(ms)) { setError('Choose the new deadline.'); return }
    if (reason.trim().length < 10) { setError('Explain why (at least 10 characters).'); return }
    setBusy(true); setError(null)
    try {
      const u = auth.currentUser
      if (!u) throw new Error('Not signed in.')
      const res = await fetch(`/api/admin/events/${encodeURIComponent(slug!)}/refund-window`, {
        method: 'POST', headers: { authorization: `Bearer ${await u.getIdToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ deadlineAt: new Date(ms).toISOString(), reason: reason.trim() }),
      })
      const body = await res.json().catch(() => null) as { error?: string } | null
      if (!res.ok) { setError(body?.error ?? `Request failed (${res.status})`); return }
      setOpen(false); onChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.')
    } finally { setBusy(false) }
  }

  return (
    <section className="space-y-2 rounded-xl border border-border p-4" data-testid="admin-refund-window">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-foreground">Service-refund request window</h3>
        {canOverride && <Button size="sm" variant="outline" onClick={start} data-testid="admin-refund-window-override">{summary.open === false ? 'Reopen window' : 'Extend window'}</Button>}
      </div>
      <dl className="grid gap-x-6 gap-y-1.5 text-[12.5px] sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-muted-foreground">Closed</dt><dd className="text-foreground">{summary.closedAt ? fmt(summary.closedAt) : summary.closed ? 'Not recorded' : 'Not closed'}{summary.closedAutomatically ? ' · automatic (no window until archived)' : ''}</dd></div>
        <div><dt className="text-muted-foreground">Window</dt><dd className="text-foreground">{refundWindowLabel(summary.hours)} · {SOURCE[summary.source]}</dd></div>
        <div><dt className="text-muted-foreground">Deadline</dt><dd className="text-foreground">{summary.deadlineAt ? fmt(summary.deadlineAt) : '—'}</dd></div>
        <div><dt className="text-muted-foreground">Now</dt><dd><StatusChip tone={summary.open ? 'success' : 'neutral'}>{summary.open === true ? 'Open' : summary.open === false ? 'Closed' : summary.closed ? 'Needs review' : 'Not open'}</StatusChip></dd></div>
      </dl>
      {summary.override && (
        <p className="text-[12px] text-muted-foreground">
          {summary.override.action === 'reopen' ? 'Reopened' : 'Extended'} by {summary.override.by || 'a Super Admin'} on {fmt(summary.override.at)} — “{summary.override.reason}”
        </p>
      )}
      <p className="text-[12px] text-muted-foreground">Applies only to NEW refund requests for unused prepaid services. Pending requests stay reviewable; refund caps, the 2% deduction and payouts are unchanged.</p>

      <Dialog open={open} onClose={() => !busy && setOpen(false)} title={summary.open === false ? 'Reopen the refund request window' : 'Extend the refund request window'} size="md"
        footer={<>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button size="sm" disabled={busy} onClick={() => void submit()} data-testid="admin-refund-window-submit">{busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />}Save new deadline</Button>
        </>}>
        <div className="space-y-3 text-[13px]">
          <p className="text-muted-foreground">Current deadline: <span className="font-medium text-foreground">{fmt(summary.deadlineAt)}</span>. The new deadline must be later than it and than now, and at most 30 days from now. It is recorded in the audit log with your reason.</p>
          <label className="block space-y-1">
            <span className="font-medium text-foreground">New deadline (your local time)</span>
            <input type="datetime-local" value={when} min={minWhen} onChange={e => setWhen(e.target.value)} data-testid="admin-refund-window-when"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/20" />
          </label>
          <label className="block space-y-1">
            <span className="font-medium text-foreground">Reason (required)</span>
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} maxLength={500} data-testid="admin-refund-window-reason"
              placeholder="Why does this event get more time?" className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 focus:outline-none focus:ring-2 focus:ring-primary/20" />
          </label>
          {error && <p role="alert" className="rounded-lg bg-destructive/5 px-3 py-2 text-destructive">{error}</p>}
        </div>
      </Dialog>
    </section>
  )
}
