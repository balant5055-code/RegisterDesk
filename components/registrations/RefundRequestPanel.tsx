'use client'

// P1 · "Request Refund" in the organizer's registration drawer. The organizer REQUESTS a refund on behalf of the
// attendee; RegisterDesk (a Super Admin) reviews it and only an approved request is sent to the payment gateway,
// through the existing protected refund service. Nothing on this panel moves money.
//
// GET  /api/organizer/registrations/{id}/refund-requests → server-computed amounts, eligibility and history
// POST /api/organizer/registrations/{id}/refund-requests → { amountPaise, reason, requestKey } (idempotent)
//
// Every amount is PAISE. The server re-reads the payment, its refunds and the organizer; nothing shown here is
// trusted by it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, History, Loader2, RotateCw } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { RefundRequestView } from '@/lib/refunds/refundRequests'
import {
  formatRefundPaise, parseRupeesToPaise, paiseToRupeeInput, refundRequestStatusLabel, refundRequestToneCls,
  REFUND_REQUEST_STATUS_HINT,
} from '@/lib/refunds/refundRequestDisplay'

export interface RefundRequestEligibility {
  eligible: boolean
  reasons: string[]
  messages: string[]
  chargedPaise: number
  previouslyRefundedPaise: number
  remainingPaise: number
  /** sent to the gateway, not yet confirmed — reserved, never shown as refunded */
  inFlightPaise?: number
  attendeeName: string | null
  registrationRef: string
  eventName: string | null
  passRefundable: boolean | null
  fullRefundOnly: boolean
}

const OPEN = new Set(['pending_review', 'approved', 'processing'])

function when(iso: string | null): string {
  if (!iso) return '—'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
}

function newRequestKey(): string {
  const c = globalThis.crypto
  if (c?.randomUUID) return c.randomUUID().replace(/-/g, '')
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

export function RefundRequestPanel({ registrationId, token, eventName, onRequested }: {
  registrationId: string
  token:          string
  /** The event as the drawer knows it; the server's value wins when it has one. */
  eventName?:     string | null
  onRequested?:   () => void
}) {
  const [loading,     setLoading]     = useState(true)
  const [loadError,   setLoadError]   = useState<string | null>(null)
  const [eligibility, setEligibility] = useState<RefundRequestEligibility | null>(null)
  const [requests,    setRequests]    = useState<RefundRequestView[]>([])
  const [formOpen,    setFormOpen]    = useState(false)
  const [amount,      setAmount]      = useState('')
  const [reason,      setReason]      = useState('')
  const [submitting,  setSubmitting]  = useState(false)
  const [formError,   setFormError]   = useState<string | null>(null)
  const [success,     setSuccess]     = useState<string | null>(null)
  // one key per opened form: a double click or a retried submit returns the SAME request
  const requestKey = useRef<string>('')

  // the fetch itself sets no state, so the mount effect only applies its result (react-hooks/set-state-in-effect)
  const fetchContext = useCallback(async (): Promise<{ eligibility: RefundRequestEligibility; requests: RefundRequestView[] } | { error: string }> => {
    try {
      const res  = await fetch(`/api/organizer/registrations/${encodeURIComponent(registrationId)}/refund-requests`,
        { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      const body = await res.json().catch(() => ({})) as { eligibility?: RefundRequestEligibility; requests?: RefundRequestView[]; error?: string }
      if (!res.ok || !body.eligibility) return { error: body.error ?? 'Could not load refund details.' }
      return { eligibility: body.eligibility, requests: body.requests ?? [] }
    } catch {
      return { error: 'Could not load refund details.' }
    }
  }, [registrationId, token])

  const apply = useCallback((r: Awaited<ReturnType<typeof fetchContext>>) => {
    if ('error' in r) setLoadError(r.error)
    else { setLoadError(null); setEligibility(r.eligibility); setRequests(r.requests) }
    setLoading(false)
  }, [])

  useEffect(() => {
    let alive = true
    void fetchContext().then(r => { if (alive) apply(r) })
    return () => { alive = false }
  }, [fetchContext, apply])

  async function load() {
    setLoading(true)
    apply(await fetchContext())
  }

  function openForm() {
    if (!eligibility) return
    requestKey.current = newRequestKey()
    setAmount(paiseToRupeeInput(eligibility.remainingPaise))
    setReason(''); setFormError(null); setSuccess(null); setFormOpen(true)
  }

  const amountPaise = parseRupeesToPaise(amount)
  const isFull = !!eligibility && amountPaise === eligibility.chargedPaise && eligibility.previouslyRefundedPaise === 0
  const amountProblem =
    amount.trim() === '' ? 'Enter the amount to refund.'
    : amountPaise === null ? 'Enter an amount in rupees, with at most two decimals.'
    : amountPaise <= 0 ? 'The amount must be more than zero.'
    : eligibility && amountPaise > eligibility.remainingPaise ? `The most that can be refunded is ${formatRefundPaise(eligibility.remainingPaise)}.`
    : null
  const reasonProblem = reason.trim().length < 3 ? 'Give a reason (at least 3 characters).' : reason.trim().length > 500 ? 'Keep the reason under 500 characters.' : null

  async function submit() {
    if (amountProblem || reasonProblem || amountPaise === null) { setFormError(amountProblem ?? reasonProblem); return }
    setSubmitting(true); setFormError(null)
    try {
      const res  = await fetch(`/api/organizer/registrations/${encodeURIComponent(registrationId)}/refund-requests`, {
        method:  'POST',
        headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body:    JSON.stringify({ amountPaise, reason: reason.trim(), requestKey: requestKey.current }),
      })
      const body = await res.json().catch(() => ({})) as { request?: RefundRequestView; error?: string }
      if (!res.ok || !body.request) { setFormError(body.error ?? 'The request could not be submitted.'); return }
      setFormOpen(false)
      setSuccess(`Refund request for ${formatRefundPaise(body.request.requestedPaise)} sent for review.`)
      onRequested?.()
      await load()
    } catch {
      setFormError('Network error. Your request may not have been sent — try again; it will not be duplicated.')
    } finally {
      setSubmitting(false)
    }
  }

  if (loading && !eligibility) {
    return (
      <div className="border-t border-border/50 pt-3" aria-busy="true">
        <p className="flex items-center justify-center gap-2 text-[12.5px] text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden /> Loading refund details…
        </p>
      </div>
    )
  }
  if (loadError && !eligibility) {
    return (
      <div className="border-t border-border/50 pt-3">
        <p role="alert" className="text-center text-[12px] font-medium text-red-600">{loadError}</p>
        <button type="button" onClick={() => void load()} className="mx-auto mt-1.5 block text-[12px] font-semibold text-primary hover:underline">Try again</button>
      </div>
    )
  }
  if (!eligibility) return null
  // nothing to show for a registration that was never paid and never had a request
  if (eligibility.chargedPaise === 0 && requests.length === 0) return null

  const open = requests.find(r => OPEN.has(r.status)) ?? null
  const shownEvent = eligibility.eventName ?? eventName ?? null

  return (
    <div className="space-y-3 border-t border-border/50 pt-3" data-testid="refund-request-panel">
      <div>
        <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Refund</p>
        <dl className="grid grid-cols-3 gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-[12px]">
          <div><dt className="text-muted-foreground">Paid</dt><dd className="font-semibold tabular-nums text-foreground">{formatRefundPaise(eligibility.chargedPaise)}</dd></div>
          <div><dt className="text-muted-foreground">Refunded</dt><dd className="font-semibold tabular-nums text-foreground">{formatRefundPaise(eligibility.previouslyRefundedPaise)}</dd></div>
          <div><dt className="text-muted-foreground">Remaining</dt><dd className="font-semibold tabular-nums text-foreground">{formatRefundPaise(eligibility.remainingPaise)}</dd></div>
        </dl>
        {(eligibility.inFlightPaise ?? 0) > 0 && (
          <p className="mt-1.5 text-[11.5px] text-muted-foreground">
            {formatRefundPaise(eligibility.inFlightPaise ?? 0)} is being refunded and is not yet confirmed by the payment gateway — it is not included in Refunded.
          </p>
        )}
      </div>

      {success && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12.5px] font-medium text-emerald-800">{success}</p>}

      {open && (
        <div className={cn('rounded-lg border px-3 py-2 text-[12.5px]', refundRequestToneCls(open.status))}>
          <p className="font-semibold">{refundRequestStatusLabel(open.status)} · {formatRefundPaise(open.requestedPaise)}</p>
          <p className="mt-0.5">{REFUND_REQUEST_STATUS_HINT[open.status]}</p>
        </div>
      )}

      {!formOpen && eligibility.eligible && (
        <button
          type="button" onClick={openForm} disabled={!token}
          className="flex min-h-11 w-full items-center justify-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-[14px] font-semibold text-amber-700 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400/50 disabled:opacity-50"
        >
          <RotateCw className="size-3.5" aria-hidden />
          Request Refund
        </button>
      )}
      {!formOpen && !eligibility.eligible && !open && eligibility.messages.length > 0 && (
        <p className="text-center text-[12px] text-muted-foreground">{eligibility.messages[0]}</p>
      )}

      {formOpen && (
        <form
          className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/40 p-3"
          onSubmit={e => { e.preventDefault(); void submit() }}
          aria-label="Request a refund"
        >
          <dl className="space-y-1 text-[12px]">
            <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Attendee</dt><dd className="text-right font-medium text-foreground">{eligibility.attendeeName ?? '—'}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Registration</dt><dd className="truncate text-right font-mono text-foreground">{eligibility.registrationRef}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted-foreground">Event</dt><dd className="text-right font-medium text-foreground">{shownEvent ?? '—'}</dd></div>
          </dl>

          <label className="block text-[12.5px] font-semibold text-foreground">
            Amount to refund (₹)
            <input
              inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} disabled={submitting}
              aria-invalid={!!amountProblem} aria-describedby="refund-amount-hint"
              className="mt-1 block h-10 w-full rounded-lg border border-border bg-background px-3 text-[14px] tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            />
          </label>
          <p id="refund-amount-hint" className="-mt-2 text-[11.5px] text-muted-foreground">
            {amountProblem ?? (isFull ? 'Full refund of the original payment.' : `Partial refund — ${formatRefundPaise(amountPaise ?? 0)} of ${formatRefundPaise(eligibility.chargedPaise)}.`)}
          </p>
          {eligibility.fullRefundOnly && !amountProblem && !isFull && (
            <p className="flex gap-1.5 text-[11.5px] text-amber-800">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Only a full refund of the original payment can be sent to the payment gateway. A partial request is recorded for review, but it cannot be approved as a gateway refund.
            </p>
          )}

          <label className="block text-[12.5px] font-semibold text-foreground">
            Reason
            <textarea
              value={reason} onChange={e => setReason(e.target.value)} disabled={submitting} rows={3} maxLength={500}
              placeholder="Why is the attendee being refunded?"
              className="mt-1 block w-full rounded-lg border border-border bg-background px-3 py-2 text-[13px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            />
          </label>

          <p className="text-[11.5px] text-muted-foreground">
            RegisterDesk reviews every request. No money moves until it is approved; the attendee is refunded to their original payment method.
          </p>
          {formError && <p role="alert" className="text-[12px] font-medium text-red-600">{formError}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={() => setFormOpen(false)} disabled={submitting}
              className="h-10 flex-1 rounded-lg border border-border bg-background text-[13px] font-semibold text-foreground hover:bg-muted/50 disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={submitting || !!amountProblem || !!reasonProblem}
              className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-500 text-[13px] font-semibold text-white hover:bg-amber-600 disabled:opacity-50">
              {submitting && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
              {submitting ? 'Submitting…' : 'Submit request'}
            </button>
          </div>
        </form>
      )}

      {requests.length > 0 && (
        <div>
          <p className="mb-1.5 flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
            <History className="size-3.5" aria-hidden /> Refund requests
          </p>
          <ul className="overflow-hidden rounded-xl border border-border bg-card">
            {requests.map(r => (
              <li key={r.requestId} className="border-b border-border/40 px-3 py-2.5 text-[12px] last:border-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold tabular-nums text-foreground">{formatRefundPaise(r.requestedPaise)} · {r.refundType === 'full' ? 'Full' : 'Partial'}</span>
                  <span className={cn('rounded-md border px-1.5 py-0.5 text-[11px] font-semibold', refundRequestToneCls(r.status))}>{refundRequestStatusLabel(r.status)}</span>
                </div>
                <p className="mt-0.5 text-muted-foreground">Requested {when(r.createdAt)}</p>
                <p className="mt-0.5 break-words text-foreground">{r.reason}</p>
                {r.reviewReason && <p className="mt-0.5 break-words text-muted-foreground">Review note: {r.reviewReason}</p>}
                {r.status === 'failed' && r.failureReason && <p className="mt-0.5 break-words text-red-600">{r.failureReason}</p>}
                {r.completedAt && <p className="mt-0.5 text-muted-foreground">Refunded {when(r.completedAt)}</p>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
