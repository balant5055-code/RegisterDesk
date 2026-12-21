'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { getAuth }    from 'firebase/auth'
import { cn }         from '@/lib/utils/cn'
import { useFocusTrap } from '@/lib/hooks/useFocusTrap'
import { useToast }   from '@/components/ui/Toast'
import { useConfirm } from '@/components/ui'
import {
  CheckCircle2, Clock, DollarSign, AlertCircle,
  RefreshCw, ChevronDown, ChevronUp, X, Zap, ShieldCheck, ShieldX, RotateCcw,
} from 'lucide-react'
import type { AdminSettlement, AdminSettlementsStats, AdminSettlementsResponse }
  from '@/app/api/admin/settlements/route'
import type { AdminTransaction, AdminTransactionsResponse }
  from '@/app/api/admin/transactions/route'
import type { ReleasePreviewResponse } from '@/app/api/admin/finance/release-preview/route'
import type { ReleaseHistoryResponse, ReleaseRunHistoryRow } from '@/app/api/admin/finance/release-history/route'
import type { ReleaseFundsResponse }   from '@/app/api/admin/finance/release-funds/route'
import { releaseRunNotice }            from '@/lib/settlements/releaseRunSummary'
import { reviewPageQuery, mergeReviewPage, type ReviewListKind } from '@/lib/admin/reviewPagination'
import { checkMarkPaidForm } from '@/lib/settlements/markPaidForm'
import { GatewayVarianceCard } from '@/components/admin/GatewayVarianceCard'
import { RefundHoldsPanel } from '@/components/admin/RefundHoldsPanel'
import { ExternalRefundsPanel } from '@/components/admin/ExternalRefundsPanel'
import { RefundRequestsPanel } from '@/components/admin/RefundRequestsPanel'
// PL-A7 · P2-16 — UI for the existing manual-refund and cancellation-liability APIs
import { ManualRefundsPanel } from '@/components/admin/ManualRefundsPanel'
import { CancellationLiabilitiesPanel } from '@/components/admin/CancellationLiabilitiesPanel'
// Release Engine — the eligible funds event-wise (read-only; the release stays the global action)
import { ReleaseEligibleBreakdownPanel } from '@/components/admin/ReleaseEligibleBreakdownPanel'
import { ledgerRowMeaning } from '@/lib/finance/ledgerRowKind'
import { formatExactINR } from '@/lib/finance/format'
import type {
  AdminPayoutProfileSummary,
  AdminPayoutProfilesResponse,
} from '@/lib/payout/types'
import type {
  FailedRefundSummary,
  FailedRefundsStats,
  FailedRefundsResponse,
} from '@/app/api/admin/failed-refunds/route'

// ─── Utilities ────────────────────────────────────────────────────────────────

// PL-A9B · P3-5 — the shared exact formatter: identical for positives, '−₹121.51' (not '₹-121.51') for reversals
function paise(n: number) {
  return formatExactINR(n)
}

function fmtDate(iso: string | null) {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
}

function fmtDateTime(iso: string | null) {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  })
}

function relativeAge(iso: string | null): string {
  if (!iso) return '—'
  const hours = Math.floor((Date.now() - new Date(iso).getTime()) / 3_600_000)
  if (hours < 1)  return 'just now'
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

async function getToken() {
  const user = getAuth().currentUser
  return user ? user.getIdToken() : ''
}

// ─── Sub-components ───────────────────────────────────────────────────────────

type TabId = 'overview' | 'settlements' | 'transactions' | 'release' | 'payout-profiles' | 'failed-refunds' | 'refund-holds' | 'external-refunds' | 'refund-requests' | 'manual-refunds' | 'cancellation-liabilities'
type SettlementFilter = 'all' | 'pending' | 'approved' | 'paid' | 'rejected'

function StatusBadge({ status }: { status: string }) {
  const map: Record<string, string> = {
    pending:  'bg-amber-100  text-amber-800  dark:bg-amber-900/30  dark:text-amber-300',
    approved: 'bg-blue-100   text-blue-800   dark:bg-blue-900/30   dark:text-blue-300',
    paid:     'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
    rejected: 'bg-red-100    text-red-800    dark:bg-red-900/30    dark:text-red-300',
    completed:'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
    refunded: 'bg-blue-100   text-blue-800   dark:bg-blue-900/30   dark:text-blue-300',
    disputed: 'bg-red-100    text-red-800    dark:bg-red-900/30    dark:text-red-300',
    open:     'bg-red-100    text-red-800    dark:bg-red-900/30    dark:text-red-300',
    retried:  'bg-blue-100   text-blue-800   dark:bg-blue-900/30   dark:text-blue-300',
    // PL-A8 · P3-7 — a retry sent to the gateway whose outcome is not yet recorded (amber: waiting, not failed)
    retrying: 'bg-amber-100  text-amber-800  dark:bg-amber-900/30  dark:text-amber-300',
    resolved: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300',
    ignored:  'bg-muted      text-muted-foreground',
    // RD-PAY-DUP-HOLD — a captured payment held for a human decision, NOT a failed refund.
    // Amber rather than red: nothing failed here, something is waiting to be decided.
    review:   'bg-amber-100  text-amber-800  dark:bg-amber-900/30  dark:text-amber-300',
  }
  return (
    <span className={cn('inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize', map[status] ?? 'bg-muted text-muted-foreground')}>
      {status}
    </span>
  )
}

function KpiCard({ label, value, sub, icon: Icon, accent }: {
  label: string; value: string; sub?: string
  icon: React.ElementType; accent: string
}) {
  return (
    <div className="rounded-xl border border-border bg-card p-5 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-medium text-muted-foreground">{label}</p>
          <p className="mt-1 text-[22px] font-bold leading-tight tracking-tight text-foreground">{value}</p>
          {sub && <p className="mt-0.5 text-[12px] text-muted-foreground">{sub}</p>}
        </div>
        <div className={cn('flex size-9 shrink-0 items-center justify-center rounded-lg', accent)}>
          <Icon className="size-4" aria-hidden />
        </div>
      </div>
    </div>
  )
}

// ─── M1.2 · changed-destination transfer exception (request step) ─────────────
// Records a bank transfer that ALREADY completed to the request's ORIGINAL destination after the organizer's
// payout details changed. It never sends money; a Super Admin approves it (PL-A5B: may be the same one). The server validates
// everything — this form only collects the evidence.

function TransferExceptionModal({ settlement, onClose, onSubmit }: {
  settlement: AdminSettlement
  onClose:    () => void
  onSubmit:   (input: { utrNumber: string; reason: string; source: string; reference: string }) => Promise<void>
}) {
  const [utrNumber, setUtrNumber] = useState('')
  const [reason,    setReason]    = useState('')
  const [source,    setSource]    = useState('bank_statement')
  const [reference, setReference] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [busy,      setBusy]      = useState(false)
  const ready = utrNumber.trim().length >= 6 && reason.trim().length >= 3 && reference.trim().length >= 3 && confirmed && !busy
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-labelledby="tx-exception-title" className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl" onClick={e => e.stopPropagation()}>
        <h2 id="tx-exception-title" className="text-[16px] font-semibold text-foreground">Record a completed transfer — changed destination</h2>
        <p className="mt-0.5 text-[12.5px] text-muted-foreground">{settlement.organizerName || settlement.organizerEmail} · {paise(settlement.amountPaise)}</p>
        <p className="mt-3 text-[12.5px] text-amber-800 dark:text-amber-300">
          Use this only when the bank transfer has ALREADY succeeded to the original destination
          {settlement.destination?.label ? <> (<span className="font-mono">{settlement.destination.label}</span>)</> : null}, and the organizer has
          since changed their payout details. Nothing is sent. It is recorded only once a Super Admin approves it, restating the amount, UTR and evidence and confirming the transfer completed.
        </p>
        <div className="mt-4 space-y-3 text-[13px]">
          <label className="block">UTR / bank transfer reference
            <input value={utrNumber} onChange={e => setUtrNumber(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 font-mono" />
          </label>
          <label className="block">Evidence of the completed transfer
            <select value={source} onChange={e => setSource(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2">
              <option value="bank_statement">Bank statement</option>
              <option value="bank_transfer_confirmation">Bank transfer confirmation</option>
              <option value="payout_report">Payout report</option>
            </select>
          </label>
          <label className="block">Evidence document reference (never account numbers)
            <input value={reference} onChange={e => setReference(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" />
          </label>
          <label className="block">Reason for the exception
            <input value={reason} onChange={e => setReason(e.target.value)} className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2" />
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} className="mt-0.5" />
            <span>I have verified the transfer COMPLETED to the original destination shown above.</span>
          </label>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={onClose} className="rounded-lg border border-border px-3 py-2 text-[13px] font-medium text-muted-foreground hover:text-foreground">Cancel</button>
          <button
            disabled={!ready}
            onClick={async () => { setBusy(true); try { await onSubmit({ utrNumber, reason, source, reference }) } finally { setBusy(false) } }}
            className="rounded-lg bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Request approval
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Mark Paid modal ──────────────────────────────────────────────────────────

interface MarkPaidModalProps {
  settlement: AdminSettlement
  onClose:    () => void
  /** Rejects with the server's message on failure, so the form stays open with what was typed. */
  onConfirm:  (proof: PayoutProof, note: string) => Promise<void>
  /** M1 — 'transfer': record a bank transfer that ALREADY completed for a request under review */
  mode?:      'paid' | 'transfer'
}

interface PayoutProof {
  utrNumber:     string
  bankReference: string
  paidBy:        string
  paymentNotes:  string
  /** RD-SETTLE-PAY-02 — the admin's explicit confirmation that the bank transfer completed (server-required) */
  confirmTransferCompleted: true
}

function MarkPaidModal({ settlement, onClose, onConfirm, mode = 'paid' }: MarkPaidModalProps) {
  const [utrNumber,     setUtrNumber]     = useState('')
  const [bankReference, setBankReference] = useState('')
  const [paidBy,        setPaidBy]        = useState('')
  const [paymentNotes,  setPaymentNotes]  = useState('')
  const [adminNote,     setAdminNote]     = useState(settlement.adminNote)
  const [submitting,    setSubmitting]    = useState(false)
  const [confirmed,     setConfirmed]     = useState(false)
  const [error,         setError]         = useState<string | null>(null)
  const utrRef = useRef<HTMLInputElement>(null)
  const trapRef = useFocusTrap<HTMLDivElement>(true)   // GA-8 P1-5: focus trap + restore

  useEffect(() => { utrRef.current?.focus() }, [])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  // RD-SETTLE-PAY-01/02 — the UTR, the reason (D3, 3–500 characters) and the explicit transfer confirmation are
  // required, checked with the server's own rules; the optional fields are not inputs to the check. The Super Admin
  // who approved the settlement may record it (single-Super-Admin operation; the audit row records it).
  const check     = checkMarkPaidForm({ utrNumber, reason: adminNote, confirmed })
  const canSubmit = check.ok && !submitting
  // A field error shows once something was typed there; until then the button's hint names what is missing.
  const utrHint    = utrNumber.trim() ? check.utrError : null
  const reasonHint = adminNote.trim() ? check.reasonError : null
  const missing    = [check.utrError && !utrHint ? 'the UTR number' : null, check.reasonError && !reasonHint ? 'a reason' : null, check.confirmError ? 'the transfer confirmation' : null].filter(Boolean)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      await onConfirm(
        { utrNumber: utrNumber.trim(), bankReference: bankReference.trim(),
          paidBy: paidBy.trim(), paymentNotes: paymentNotes.trim(), confirmTransferCompleted: true },
        adminNote,
      )
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to mark paid.')
    } finally {
      setSubmitting(false)
    }
  }

  const paise = (n: number) => formatExactINR(n)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      role="presentation"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal
        aria-labelledby="mark-paid-title"
        className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="mb-5 flex items-center justify-between">
          <div>
            <h2 id="mark-paid-title" className="text-[16px] font-semibold text-foreground">
              {mode === 'transfer' ? 'Record completed transfer' : 'Mark as Paid'}
            </h2>
            <p className="mt-0.5 text-[12.5px] text-muted-foreground">
              {settlement.organizerName || settlement.organizerEmail} · {paise(settlement.amountPaise)}
            </p>
            {mode === 'transfer' && (
              <p className="mt-2 text-[12.5px] text-amber-800 dark:text-amber-300">
                Use this only when the bank transfer has already succeeded. Nothing is sent again. If the available balance
                no longer covers the full amount, the difference is recorded as a clawback owed by the organizer.
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* UTR Number — required */}
          <div>
            <label htmlFor="utr-number" className="mb-1 block text-[13px] font-medium text-foreground">
              UTR Number <span className="text-destructive">*</span>
            </label>
            <input
              ref={utrRef}
              id="utr-number"
              type="text"
              value={utrNumber}
              onChange={e => setUtrNumber(e.target.value)}
              placeholder="e.g. HDFC24061700012345"
              required
              aria-invalid={utrHint ? true : undefined}
              aria-describedby={utrHint ? 'utr-number-error' : undefined}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
            {utrHint && <p id="utr-number-error" className="mt-1 text-[12px] text-destructive">{utrHint}</p>}
          </div>

          {/* Bank Reference — optional */}
          <div>
            <label htmlFor="bank-ref" className="mb-1 block text-[13px] font-medium text-foreground">
              Bank Reference <span className="text-[12px] font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="bank-ref"
              type="text"
              value={bankReference}
              onChange={e => setBankReference(e.target.value)}
              placeholder="e.g. Transfer ref #NEFT12345"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>

          {/* Paid By — optional */}
          <div>
            <label htmlFor="paid-by" className="mb-1 block text-[13px] font-medium text-foreground">
              Paid By <span className="text-[12px] font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="paid-by"
              type="text"
              value={paidBy}
              onChange={e => setPaidBy(e.target.value)}
              placeholder="e.g. Accounts team / Razorpay"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>

          {/* Payment Notes — optional */}
          <div>
            <label htmlFor="payment-notes" className="mb-1 block text-[13px] font-medium text-foreground">
              Payment Notes <span className="text-[12px] font-normal text-muted-foreground">(optional)</span>
            </label>
            <input
              id="payment-notes"
              type="text"
              value={paymentNotes}
              onChange={e => setPaymentNotes(e.target.value)}
              placeholder="e.g. Transferred in two batches"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>

          {/* Reason — required (D3) */}
          <div>
            <label htmlFor="admin-note-paid" className="mb-1 block text-[13px] font-medium text-foreground">
              Reason <span className="text-destructive">*</span> <span className="text-[12px] font-normal text-muted-foreground">(3–500 characters)</span>
            </label>
            <input
              id="admin-note-paid"
              type="text"
              value={adminNote}
              onChange={e => setAdminNote(e.target.value)}
              placeholder="Why this payout is being recorded (audited)"
              maxLength={500}
              required
              aria-invalid={reasonHint ? true : undefined}
              aria-describedby={reasonHint ? 'admin-note-paid-error' : undefined}
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
            {reasonHint && <p id="admin-note-paid-error" className="mt-1 text-[12px] text-destructive">{reasonHint}</p>}
          </div>

          {/* RD-SETTLE-PAY-02 — explicit confirmation (required by the server too) */}
          <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
            <input
              id="confirm-transfer-completed"
              type="checkbox"
              checked={confirmed}
              onChange={e => setConfirmed(e.target.checked)}
              disabled={submitting}
              className="mt-0.5 size-4 shrink-0 accent-[var(--primary)]"
            />
            <label htmlFor="confirm-transfer-completed" className="text-[12.5px] leading-relaxed text-foreground">
              I confirm this bank transfer has been completed and the UTR above is the bank&rsquo;s reference for it.
              Recording it marks the payout paid and debits the organizer&rsquo;s wallet; it cannot be undone here.
            </label>
          </div>

          {/* Error */}
          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5 text-[13px] text-destructive">
              <AlertCircle className="size-3.5 shrink-0" aria-hidden />
              {error}
            </div>
          )}

          {/* Actions */}
          {missing.length > 0 && (
            <p className="text-right text-[12px] text-muted-foreground">To confirm, enter {missing.join(' and ')}. The other fields are optional.</p>
          )}
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-border px-4 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
            >
              {submitting ? 'Confirming…' : 'Confirm Paid'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Release Funds confirmation modal ────────────────────────────────────────

interface ReleaseFundsModalProps {
  preview:   ReleasePreviewResponse
  onClose:   () => void
  onConfirm: () => Promise<void>
}

function ReleaseFundsModal({ preview, onClose, onConfirm }: ReleaseFundsModalProps) {
  const [running, setRunning] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const trapRef = useFocusTrap<HTMLDivElement>(true)   // GA-8 P1-5: focus trap + restore

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  async function handleRelease() {
    setRunning(true)
    setError(null)
    try {
      await onConfirm()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Release failed.')
      setRunning(false)
    }
  }

  const fmt = (n: number) => formatExactINR(n)

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      role="presentation"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal
        aria-labelledby="release-modal-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 id="release-modal-title" className="text-[16px] font-semibold text-foreground">
            Release Eligible Funds
          </h2>
          <button
            onClick={onClose}
            aria-label="Close"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        {/* Summary */}
        <div className="mb-4 rounded-lg border border-border bg-muted/30 px-4 py-3 space-y-2">
          <div className="flex items-center justify-between text-[13.5px]">
            <span className="text-muted-foreground">Eligible Transactions</span>
            <span className="font-semibold text-foreground">{preview.eligibleTransactions}</span>
          </div>
          <div className="flex items-center justify-between text-[13.5px]">
            <span className="text-muted-foreground">Eligible Amount</span>
            <span className="font-semibold text-foreground">{fmt(preview.eligibleAmountPaise)}</span>
          </div>
        </div>

        {/* Warning */}
        <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-3 text-[13px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          This action moves funds from pending balance to available balance.
        </div>

        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5 text-[13px] text-destructive">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden />
            {error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            className="rounded-lg border border-border px-4 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void handleRelease()}
            disabled={running}
            className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50"
          >
            <Zap className="size-3.5" aria-hidden />
            {running ? 'Releasing…' : 'Release Funds'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Verify Profile modal ────────────────────────────────────────────────────

interface VerifyProfileModalProps {
  profile:   AdminPayoutProfileSummary
  onClose:   () => void
  onConfirm: () => Promise<void>
}

function VerifyProfileModal({ profile, onClose, onConfirm }: VerifyProfileModalProps) {
  const [running, setRunning] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const trapRef = useFocusTrap<HTMLDivElement>(true)   // GA-8 P1-5: focus trap + restore

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  async function handleConfirm() {
    setRunning(true); setError(null)
    try { await onConfirm(); onClose() }
    catch (err) { setError(err instanceof Error ? err.message : 'Failed.'); setRunning(false) }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      role="presentation"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal
        aria-labelledby="verify-profile-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 id="verify-profile-title" className="text-[16px] font-semibold text-foreground">
            Verify Payout Profile
          </h2>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <div className="mb-5 rounded-lg border border-border bg-muted/30 px-4 py-3 space-y-1.5 text-[13.5px]">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Organizer</span>
            <span className="font-medium text-foreground">{profile.organizerName}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Account Holder</span>
            <span className="font-medium text-foreground">{profile.accountHolderName}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Method</span>
            <span className="font-medium text-foreground capitalize">{profile.payoutMethod}</span>
          </div>
          {profile.payoutMethod === 'bank' && profile.accountNumberMasked && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">Account</span>
              <span className="font-mono text-foreground">{profile.accountNumberMasked}</span>
            </div>
          )}
          {profile.payoutMethod === 'upi' && profile.upiId && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">UPI ID</span>
              <span className="font-mono text-foreground">{profile.upiId}</span>
            </div>
          )}
        </div>

        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5 text-[13px] text-destructive">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden />{error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} disabled={running} className="rounded-lg border border-border px-4 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={() => void handleConfirm()} disabled={running} className="flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50">
            <ShieldCheck className="size-3.5" aria-hidden />
            {running ? 'Verifying…' : 'Verify Profile'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Reject Profile modal ────────────────────────────────────────────────────

interface RejectProfileModalProps {
  profile:   AdminPayoutProfileSummary
  onClose:   () => void
  onConfirm: (note: string) => Promise<void>
}

function RejectProfileModal({ profile, onClose, onConfirm }: RejectProfileModalProps) {
  const [note,    setNote]    = useState('')
  const [running, setRunning] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const trapRef = useFocusTrap<HTMLDivElement>(true)   // GA-8 P1-5: focus trap + restore

  useEffect(() => { inputRef.current?.focus() }, [])
  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  async function handleConfirm(e: React.FormEvent) {
    e.preventDefault()
    if (!note.trim()) return
    setRunning(true); setError(null)
    try { await onConfirm(note.trim()); onClose() }
    catch (err) { setError(err instanceof Error ? err.message : 'Failed.'); setRunning(false) }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      role="presentation"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal
        aria-labelledby="reject-profile-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 id="reject-profile-title" className="text-[16px] font-semibold text-foreground">
            Reject Payout Profile
          </h2>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <p className="mb-4 text-[13.5px] text-muted-foreground">
          Rejecting <strong className="text-foreground">{profile.organizerName}</strong>&apos;s profile.
          The organizer will be notified by email.
        </p>

        <form onSubmit={handleConfirm} className="space-y-4">
          <div>
            <label htmlFor="reject-note" className="mb-1 block text-[13px] font-medium text-foreground">
              Reason for rejection <span className="text-destructive">*</span>
            </label>
            <input
              ref={inputRef}
              id="reject-note"
              type="text"
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="e.g. PAN number does not match bank records"
              className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
            />
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5 text-[13px] text-destructive">
              <AlertCircle className="size-3.5 shrink-0" aria-hidden />{error}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button type="button" onClick={onClose} disabled={running} className="rounded-lg border border-border px-4 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={!note.trim() || running} className="flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-[13px] font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50">
              <ShieldX className="size-3.5" aria-hidden />
              {running ? 'Rejecting…' : 'Reject Profile'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

// ─── Retry Refund modal ───────────────────────────────────────────────────────

interface RetryRefundModalProps {
  refund:    FailedRefundSummary
  onClose:   () => void
  onConfirm: () => Promise<void>
}

function RetryRefundModal({ refund, onClose, onConfirm }: RetryRefundModalProps) {
  const [running, setRunning] = useState(false)
  const [error,   setError]   = useState<string | null>(null)
  const trapRef = useFocusTrap<HTMLDivElement>(true)   // GA-8 P1-5: focus trap + restore
  const fmt = (n: number) => formatExactINR(n)

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  async function handleConfirm() {
    setRunning(true); setError(null)
    try { await onConfirm(); onClose() }
    catch (err) { setError(err instanceof Error ? err.message : 'Retry failed.'); setRunning(false) }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-sm"
      onClick={e => { if (e.target === e.currentTarget) onClose() }}
      role="presentation"
    >
      <div
        ref={trapRef}
        role="dialog"
        aria-modal
        aria-labelledby="retry-refund-title"
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h2 id="retry-refund-title" className="text-[16px] font-semibold text-foreground">
            Retry Refund
          </h2>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground">
            <X className="size-4" aria-hidden />
          </button>
        </div>

        <div className="mb-5 rounded-lg border border-border bg-muted/30 px-4 py-3 space-y-1.5 text-[13.5px]">
          <div className="flex justify-between">
            <span className="text-muted-foreground">Payment ID</span>
            <span className="font-mono text-[12px] text-foreground">{refund.paymentId}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Amount</span>
            <span className="font-semibold text-foreground">{fmt(refund.amountPaise)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">Attendee</span>
            <span className="text-foreground truncate max-w-[180px]">{refund.attendeeEmail}</span>
          </div>
        </div>

        <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-3 text-[13px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          This calls the Razorpay API. Ensure the payment is in a refundable state before retrying.
        </div>

        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.06] px-3 py-2.5 text-[13px] text-destructive">
            <AlertCircle className="size-3.5 shrink-0" aria-hidden />{error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} disabled={running} className="rounded-lg border border-border px-4 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50">
            Cancel
          </button>
          <button type="button" onClick={() => void handleConfirm()} disabled={running} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-[13px] font-semibold text-primary-foreground transition-colors hover:opacity-90 disabled:opacity-50">
            <RotateCcw className="size-3.5" aria-hidden />
            {running ? 'Retrying…' : 'Retry Refund'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Main page ─────────────────────────────────────────────────────────────────

export default function AdminFinancePage({ initialTab = null, initialEvent = null }: { initialTab?: TabId | null; initialEvent?: string | null } = {}) {
  const { confirm, prompt } = useConfirm()   // GA-7D S2: gate money-moving approve · RD-PHASE4-S1: reasons
  const [activeTab,    setActiveTab]    = useState<TabId>(initialTab ?? 'overview')
  const [settlements,  setSettlements]  = useState<AdminSettlement[]>([])
  const [stats,        setStats]        = useState<AdminSettlementsStats | null>(null)
  const [loading,      setLoading]      = useState(true)
  const [error,        setError]        = useState<string | null>(null)
  // P2.1A — the totals are server aggregates over EVERY payout request (statsState says whether they are exact); the
  // list is a separate read: the open queue (pending + approved) here, the full history paged in `history`.
  const [statsState,     setStatsState]     = useState<AdminSettlementsResponse['statsState'] | null>(null)
  const [statsIssues,    setStatsIssues]    = useState<string[]>([])
  const [openTruncated,  setOpenTruncated]  = useState(false)
  const [history,        setHistory]        = useState<AdminSettlement[]>([])
  const [historyCursor,  setHistoryCursor]  = useState<string | null>(null)
  const [historyLoaded,  setHistoryLoaded]  = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError,   setHistoryError]   = useState<string | null>(null)
  const { showToast } = useToast()

  // Transactions (lazy — loaded on first activation)
  const [transactions,  setTransactions]  = useState<AdminTransaction[]>([])
  const [txnsLoaded,    setTxnsLoaded]    = useState(false)
  const [txnsLoading,   setTxnsLoading]   = useState(false)
  // PL-A7 · P2-17 — a failed load is an ERROR, never an empty list
  const [txnsError,     setTxnsError]     = useState<string | null>(null)
  const [txnsCursor,    setTxnsCursor]    = useState<string | null>(null)
  const [txnsHasMore,   setTxnsHasMore]   = useState(false)

  // Release engine state
  const [releasePreview,        setReleasePreview]        = useState<ReleasePreviewResponse | null>(null)
  const [releasePreviewLoading, setReleasePreviewLoading] = useState(false)
  const [releaseModal,          setReleaseModal]          = useState(false)
  const [releaseResult,         setReleaseResult]         = useState<ReleaseFundsResponse | null>(null)
  const [releaseError,          setReleaseError]          = useState<string | null>(null)
  // P2.1A — a failed preview / history read is shown as failed, never as an empty or zero preview
  const [releasePreviewError,   setReleasePreviewError]   = useState<string | null>(null)
  const [releaseRuns,           setReleaseRuns]           = useState<ReleaseRunHistoryRow[]>([])
  const [releaseRunsCursor,     setReleaseRunsCursor]     = useState<string | null>(null)
  const [releaseRunsLoading,    setReleaseRunsLoading]    = useState(false)
  const [releaseRunsError,      setReleaseRunsError]      = useState<string | null>(null)

  // Payout profiles state
  const [payoutProfiles,        setPayoutProfiles]        = useState<AdminPayoutProfileSummary[]>([])
  const [payoutProfilesLoaded,  setPayoutProfilesLoaded]  = useState(false)
  const [payoutProfilesLoading, setPayoutProfilesLoading] = useState(false)
  const [payoutProfilesError,   setPayoutProfilesError]   = useState<string | null>(null)
  const [payoutProfilesTotal,   setPayoutProfilesTotal]   = useState(0)
  const [payoutProfilesPage,    setPayoutProfilesPage]    = useState(1)
  const [payoutProfilesFilter,  setPayoutProfilesFilter]  = useState<'all' | 'pending' | 'verified'>('pending')
  // P2.2 · G7 — cursor pagination: the cursor that STARTS each page (page 1 has none), from the previous page's nextCursor
  const payoutProfileCursors = useRef<Record<number, string | null>>({})
  const [payoutProfilesHasNext, setPayoutProfilesHasNext] = useState(false)
  const [verifyModal,           setVerifyModal]           = useState<AdminPayoutProfileSummary | null>(null)
  const [rejectModal,           setRejectModal]           = useState<AdminPayoutProfileSummary | null>(null)

  // Failed refunds state
  const [failedRefunds,        setFailedRefunds]        = useState<FailedRefundSummary[]>([])
  const [failedRefundsLoaded,  setFailedRefundsLoaded]  = useState(false)
  const [failedRefundsLoading, setFailedRefundsLoading] = useState(false)
  const [failedRefundsError,   setFailedRefundsError]   = useState<string | null>(null)
  const [failedRefundsTotal,   setFailedRefundsTotal]   = useState(0)
  const [failedRefundsPage,    setFailedRefundsPage]    = useState(1)
  const [failedRefundsFilter,  setFailedRefundsFilter]  = useState<'open' | 'review' | 'retrying' | 'retried' | 'resolved' | 'ignored' | 'all'>(initialTab === 'failed-refunds' && initialEvent ? 'all' : 'open')
  // RD-E360-P7 — opened from Event 360 for one event: this tab's lists are limited to it (by the server) until cleared.
  // The overview figures (failedRefundsStats) always stay platform-wide.
  const [failedRefundsEvent,   setFailedRefundsEvent]   = useState<string | null>(initialTab === 'failed-refunds' ? initialEvent : null)
  const [eventHoldCount,       setEventHoldCount]       = useState<number | null>(null)
  const failedRefundsSeq = useRef(0)     // an answer to an earlier filter is discarded
  const [failedRefundsStats,   setFailedRefundsStats]   = useState<FailedRefundsStats | null>(null)
  // PL-A7 · P2-17 — a failed stats load must not read as "nothing needs attention"
  const [failedRefundsStatsError, setFailedRefundsStatsError] = useState<string | null>(null)
  const [retryModal,           setRetryModal]           = useState<FailedRefundSummary | null>(null)
  // F-01 follow-up — every outstanding settlement hold, delivered with each failed-refunds response (any filter).
  const [settlementHolds,      setSettlementHolds]      = useState<FailedRefundSummary[]>([])
  // F-01 follow-up — stranded captures the late recovery pass handed to a Super Admin (read-only).
  const [strandedReviews,      setStrandedReviews]      = useState<NonNullable<FailedRefundsResponse['strandedCaptureReviews']>>([])
  const [strandedCursor,       setStrandedCursor]       = useState<string | null>(null)
  // F-01 follow-up — refused credits awaiting a Super Admin (read-only), paginated likewise
  const [refusedReviews,       setRefusedReviews]       = useState<NonNullable<FailedRefundsResponse['refusedCreditReviews']>>([])
  const [refusedCursor,        setRefusedCursor]        = useState<string | null>(null)
  // one request in flight per list: a repeated click while a page loads fetches nothing twice
  const [reviewLoading,        setReviewLoading]        = useState<ReviewListKind | null>(null)
  const reviewInFlight = useRef<Record<ReviewListKind, boolean>>({ stranded: false, refused: false })
  const [frProcessing,         setFrProcessing]         = useState<string | null>(null)

  // Settlements UI state
  const [filter,         setFilter]         = useState<SettlementFilter>('all')
  const [expanded,       setExpanded]       = useState<{ id: string; action: 'reject' } | null>(null)
  const [noteText,       setNoteText]       = useState('')
  const [processing,     setProcessing]     = useState<string | null>(null) // settlement id being processed
  const [markPaidModal,  setMarkPaidModal]  = useState<AdminSettlement | null>(null)
  const [markPaidMode,   setMarkPaidMode]   = useState<'paid' | 'transfer'>('paid')   // M1
  const [exceptionModal, setExceptionModal] = useState<AdminSettlement | null>(null)   // M1.2

  // ── Fetch settlements ────────────────────────────────────────────────────────

  // `quiet`: a resync after an action — no skeleton, the history already loaded is kept.
  const fetchSettlements = useCallback(async (opts: { quiet?: boolean } = {}) => {
    if (!opts.quiet) {
      setLoading(true)
      setHistory([]); setHistoryCursor(null); setHistoryLoaded(false); setHistoryError(null)
    }
    setError(null)
    try {
      const token = await getToken()
      const res   = await fetch('/api/admin/settlements', {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as AdminSettlementsResponse
      setSettlements(data.settlements)
      setStats(data.stats)
      setStatsState(data.statsState ?? null)
      setStatsIssues(data.statsIssues ?? [])
      setOpenTruncated(data.truncated === true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load settlements')
    } finally {
      if (!opts.quiet) setLoading(false)
    }
  }, [])

  /** P2.1A — one page of the FULL payout history (newest first). Totals ride along and stay current. */
  const fetchHistory = useCallback(async (cursor?: string | null) => {
    setHistoryLoading(true); setHistoryError(null)
    try {
      const token  = await getToken()
      const params = new URLSearchParams({ scope: 'all', limit: '100' })
      if (cursor) params.set('cursor', cursor)
      const res = await fetch(`/api/admin/settlements?${params}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as AdminSettlementsResponse
      setHistory(prev => cursor ? [...prev, ...data.settlements.filter(x => !prev.some(q => q.id === x.id))] : data.settlements)
      setHistoryCursor(data.nextCursor)
      setHistoryLoaded(true)
      setStats(data.stats); setStatsState(data.statsState ?? null); setStatsIssues(data.statsIssues ?? [])
    } catch (e) {
      setHistoryError(e instanceof Error ? e.message : 'Failed to load payout history')
    } finally {
      setHistoryLoading(false)
    }
  }, [])

  const historyFilter = (f: SettlementFilter) => f === 'all' || f === 'paid' || f === 'rejected'
  /** Opening a tab (and choosing a filter) loads what it shows — from the handler, not an effect. */
  const openTab = (id: TabId) => {
    setActiveTab(id)
    if (id === 'settlements' && historyFilter(filter) && !historyLoaded && !historyLoading) void fetchHistory()
  }
  const chooseFilter = (f: SettlementFilter) => {
    setFilter(f)
    if (historyFilter(f) && !historyLoaded && !historyLoading) void fetchHistory()
  }

  useEffect(() => { void fetchSettlements() }, [fetchSettlements])

  // ── Fetch transactions (lazy) ─────────────────────────────────────────────────

  const fetchTransactions = useCallback(async (cursor?: string) => {
    setTxnsLoading(true)
    setTxnsError(null)
    try {
      const token  = await getToken()
      const params = new URLSearchParams({ limit: '50' })
      if (cursor) params.set('cursor', cursor)
      const res  = await fetch(`/api/admin/transactions?${params}`, {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as AdminTransactionsResponse
      setTransactions(prev => cursor ? [...prev, ...data.transactions] : data.transactions)
      setTxnsCursor(data.nextCursor)
      setTxnsHasMore(data.hasMore)
      setTxnsLoaded(true)
    } catch (e) {
      // PL-A7 · P2-17 — said, not swallowed: the list stays as it was AND the error is shown with a retry
      setTxnsError(e instanceof Error ? e.message : 'request failed')
    } finally {
      setTxnsLoading(false)
    }
  }, [])

  // ── Release engine ────────────────────────────────────────────────────────────

  /** P2.1A — the manual release runs, newest first, cursor-paged (replaces the preview's read of every run). */
  const fetchReleaseRuns = useCallback(async (cursor?: string | null) => {
    setReleaseRunsLoading(true); setReleaseRunsError(null)
    try {
      const token  = await getToken()
      const params = new URLSearchParams({ limit: '10' })
      if (cursor) params.set('cursor', cursor)
      const res = await fetch(`/api/admin/finance/release-history?${params}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as ReleaseHistoryResponse
      setReleaseRuns(prev => cursor ? [...prev, ...data.runs.filter(x => !prev.some(q => q.id === x.id))] : data.runs)
      setReleaseRunsCursor(data.nextCursor)
    } catch (e) {
      setReleaseRunsError(e instanceof Error ? e.message : 'Failed to load release history')
    } finally {
      setReleaseRunsLoading(false)
    }
  }, [])

  const fetchReleasePreview = useCallback(async () => {
    setReleasePreviewLoading(true); setReleasePreviewError(null)
    void fetchReleaseRuns()
    try {
      const token = await getToken()
      const res   = await fetch('/api/admin/finance/release-preview', {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      setReleasePreview(await res.json() as ReleasePreviewResponse)
    } catch (e) {
      // P2.1A — shown, never silent: the eligible figures are unknown (an older preview is cleared, not kept as current)
      setReleasePreview(null)
      setReleasePreviewError(e instanceof Error ? e.message : 'Failed to load the release preview')
    } finally {
      setReleasePreviewLoading(false)
    }
  }, [fetchReleaseRuns])

  const fetchPayoutProfiles = useCallback(async (
    page    = payoutProfilesPage,
    status  = payoutProfilesFilter,
  ) => {
    setPayoutProfilesLoading(true)
    setPayoutProfilesError(null)
    try {
      const token  = await getToken()
      const params = new URLSearchParams({ page: String(page), pageSize: '20', status })
      const cursor = page > 1 ? payoutProfileCursors.current[page] : null
      if (page > 1 && !cursor) throw new Error('No cursor for this page')   // never asks for an unpositioned page
      if (cursor) params.set('cursor', cursor)
      const res    = await fetch(`/api/admin/payout-profiles?${params}`, {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as AdminPayoutProfilesResponse
      setPayoutProfiles(data.profiles)
      setPayoutProfilesTotal(data.total)
      payoutProfileCursors.current[page + 1] = data.nextCursor ?? null
      setPayoutProfilesHasNext(!!data.nextCursor)
      setPayoutProfilesLoaded(true)
    } catch (e) {
      setPayoutProfilesError(e instanceof Error ? e.message : 'request failed')
    } finally {
      setPayoutProfilesLoading(false)
    }
  }, [payoutProfilesPage, payoutProfilesFilter])

  // Light stats fetch — runs on page load to populate the overview alert card.
  const fetchFailedRefundsStats = useCallback(async () => {
    setFailedRefundsStatsError(null)
    try {
      const token = await getToken()
      const res   = await fetch('/api/admin/failed-refunds?status=open&pageSize=1', {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as FailedRefundsResponse
      setFailedRefundsStats(data.stats)
      if (failedRefundsEvent) return      // the lists belong to the one event; only the platform figures are refreshed here
      setSettlementHolds(data.settlementHoldsAwaitingReview ?? [])
      setStrandedReviews(data.strandedCaptureReviews ?? [])
      setStrandedCursor(data.strandedCaptureReviewsNextCursor ?? null)
      setRefusedReviews(data.refusedCreditReviews ?? [])
      setRefusedCursor(data.refusedCreditReviewsNextCursor ?? null)
    } catch (e) {
      setFailedRefundsStatsError(e instanceof Error ? e.message : 'request failed')
    }
  }, [failedRefundsEvent])

  const fetchFailedRefunds = useCallback(async (
    page   = failedRefundsPage,
    status = failedRefundsFilter,
  ) => {
    const seq = ++failedRefundsSeq.current
    setFailedRefundsLoading(true)
    setFailedRefundsError(null)
    try {
      const token  = await getToken()
      const params = new URLSearchParams({ page: String(page), pageSize: '20', status, ...(failedRefundsEvent ? { event: failedRefundsEvent } : {}) })
      const res    = await fetch(`/api/admin/failed-refunds?${params}`, {
        headers: { authorization: `Bearer ${token}` },
        cache:   'no-store',
      })
      if (!res.ok) throw new Error(res.status === 404 && failedRefundsEvent ? 'this event was not found' : `HTTP ${res.status}`)
      const data = await res.json() as FailedRefundsResponse
      if (seq !== failedRefundsSeq.current) return
      setFailedRefunds(data.refunds)
      setFailedRefundsTotal(data.total)
      if (failedRefundsEvent) setEventHoldCount(data.stats.settlementHolds?.awaitingReview.count ?? null)
      else setFailedRefundsStats(data.stats)
      setSettlementHolds(data.settlementHoldsAwaitingReview ?? [])
      setStrandedReviews(data.strandedCaptureReviews ?? [])
      setStrandedCursor(data.strandedCaptureReviewsNextCursor ?? null)
      setRefusedReviews(data.refusedCreditReviews ?? [])
      setRefusedCursor(data.refusedCreditReviewsNextCursor ?? null)
      setFailedRefundsLoaded(true)
    } catch (e) {
      if (seq === failedRefundsSeq.current) setFailedRefundsError(e instanceof Error ? e.message : 'request failed')
    } finally {
      if (seq === failedRefundsSeq.current) setFailedRefundsLoading(false)
    }
  }, [failedRefundsPage, failedRefundsFilter, failedRefundsEvent])

  /** Back to every event: the one event's lists are dropped at once, then the whole queue is read (tab effect). */
  const clearFailedRefundsEvent = () => {
    failedRefundsSeq.current++
    setFailedRefundsEvent(null); setEventHoldCount(null); setFailedRefundsFilter('open'); setFailedRefundsPage(1)
    setFailedRefunds([]); setFailedRefundsTotal(0); setSettlementHolds([]); setStrandedReviews([]); setStrandedCursor(null); setRefusedReviews([]); setRefusedCursor(null)
    setFailedRefundsLoaded(false)
  }

  const shownHoldCount = (failedRefundsEvent ? eventHoldCount : failedRefundsStats?.settlementHolds?.awaitingReview.count) ?? settlementHolds.length

  // Load stats on page mount so the overview alert card is populated immediately.
  useEffect(() => { void fetchFailedRefundsStats() }, [fetchFailedRefundsStats])

  // F-01 follow-up — the next page of a review list (every review case reachable; read-only).
  // 100 records per page (lib/admin/reviewPagination.ts), each list with its OWN cursor; a page is appended without
  // duplicates, the cursor advances to the server's next cursor, and the final page (no next cursor) removes the button.
  async function loadMoreReviews(kind: ReviewListKind) {
    const cursor = kind === 'stranded' ? strandedCursor : refusedCursor
    if (!cursor || reviewInFlight.current[kind]) return
    reviewInFlight.current[kind] = true
    const seq = failedRefundsSeq.current
    setReviewLoading(kind)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/failed-refunds?${reviewPageQuery(kind, cursor, failedRefundsEvent)}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = await res.json() as FailedRefundsResponse
      if (seq !== failedRefundsSeq.current) return      // the list was filtered or reloaded meanwhile
      if (kind === 'stranded') {
        setStrandedReviews(prev => mergeReviewPage(prev, data.strandedCaptureReviews ?? [], r => r.orderId))
        setStrandedCursor(data.strandedCaptureReviewsNextCursor ?? null)
      } else {
        setRefusedReviews(prev => mergeReviewPage(prev, data.refusedCreditReviews ?? [], r => r.registrationId))
        setRefusedCursor(data.refusedCreditReviewsNextCursor ?? null)
      }
    } catch {
      showToast('Could not load more review cases — please try again.', 'error')
    } finally {
      reviewInFlight.current[kind] = false
      setReviewLoading(null)
    }
  }

  async function runRetry(fr: FailedRefundSummary) {
    // RD-PHASE4-S4 · D3 — a refund retry carries a reason.
    const reason = (await prompt({ title: 'Reason required', message: 'Reason for retrying this refund:', required: true }))?.trim()
    if (!reason) throw new Error('A reason is required to retry a refund.')
    const token = await getToken()
    const res   = await fetch(`/api/admin/failed-refunds/${fr.id}/retry`, {
      method:  'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body:    JSON.stringify({ reason }),
    })
    if (!res.ok) {
      const body = await res.json() as { error?: string }
      throw new Error(body.error ?? `HTTP ${res.status}`)
    }
    setFailedRefunds(prev => prev.map(r => r.id !== fr.id ? r : { ...r, status: 'retried' as const }))
    if (fr.kind === 'settlement_hold') { void fetchFailedRefundsStats(); return }   // counted under settlementHolds, not openCount
    setFailedRefundsStats(prev => prev
      ? { ...prev, openCount: Math.max(0, prev.openCount - 1), openAmountPaise: Math.max(0, prev.openAmountPaise - fr.amountPaise) }
      : prev,
    )
  }

  // RD-PHASE4-S4 · D4 — captured-payment holds ('review'): approve for refund, or resolve on a
  // verified outcome. The server decides whether the evidence exists; nothing moves money here.
  async function runReview(id: string, action: 'approve_refund' | 'resolve') {
    const reason = (await prompt({
      title:   'Reason required',
      message: action === 'approve_refund' ? 'Reason for approving this hold for refund:' : 'Reason for closing this hold:',
      required: true,
    }))?.trim()
    if (!reason) return
    setFrProcessing(id)
    try {
      const token = await getToken()
      const res   = await fetch(`/api/admin/failed-refunds/${id}/review`, {
        method:  'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body:    JSON.stringify({ action, reason }),
      })
      const body = await res.json().catch(() => ({})) as { error?: string; status?: 'open' | 'resolved' }
      if (!res.ok) {
        showToast(body.error ?? `Action failed (${res.status})`, 'error')
        return
      }
      setFailedRefunds(prev => prev.map(r => r.id !== id ? r : { ...r, status: body.status ?? r.status }))
      setSettlementHolds(prev => prev.filter(r => r.id !== id))
      setEventHoldCount(n => (n === null ? null : Math.max(0, n - 1)))
      void fetchFailedRefundsStats()
      showToast(action === 'approve_refund' ? 'Approved for refund — retry it to issue the refund.' : 'Hold closed.', 'success')
    } catch {
      showToast('Network error — please try again.', 'error')
    } finally {
      setFrProcessing(null)
    }
  }

  async function runFrAction(id: string, action: 'resolved' | 'ignored') {
    // RD-PHASE4-S1 · C3 — the server requires a reason (Super Admin only).
    const reason = (await prompt({ title: 'Reason required', message: `Reason for marking this refund record ${action}:`, required: true }))?.trim()
    if (!reason) return
    setFrProcessing(id)
    try {
      const token = await getToken()
      const res   = await fetch(`/api/admin/failed-refunds/${id}`, {
        method:  'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body:    JSON.stringify({ action, reason }),
      })
      if (!res.ok) {
        const body = await res.json() as { error?: string }
        showToast(body.error ?? `Action failed (${res.status})`, 'error')
        return
      }
      const fr = failedRefunds.find(r => r.id === id)
      setFailedRefunds(prev => prev.map(r => r.id !== id ? r : { ...r, status: action }))
      if (fr) {
        setFailedRefundsStats(prev => prev
          ? { ...prev, openCount: Math.max(0, prev.openCount - 1), openAmountPaise: Math.max(0, prev.openAmountPaise - fr.amountPaise) }
          : prev,
        )
      }
    } catch {
      showToast('Network error — please try again.', 'error')
    } finally {
      setFrProcessing(null)
    }
  }

  type PayoutAction = 'verify' | 'reject' | 'vendor_mark_reviewed' | 'vendor_request_changes'

  async function runPayoutAction(uid: string, action: PayoutAction, note?: string, expectedUpdatedAt?: string | null) {
    const token = await getToken()
    // The two vendor actions carry `reviewNote`; verify/reject carry `rejectionNote`. Same
    // route, same admin gate, same audit mechanism — extended, not duplicated.
    const isVendor = action === 'vendor_mark_reviewed' || action === 'vendor_request_changes'
    const res   = await fetch(`/api/admin/payout-profiles/${uid}`, {
      method:  'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body:    JSON.stringify(
        isVendor            ? { action, reviewNote: note }
        : action === 'verify' ? { action, reason: note, expectedUpdatedAt: expectedUpdatedAt ?? undefined }
        :                       { action, rejectionNote: note, expectedUpdatedAt: expectedUpdatedAt ?? undefined },
      ),
    })
    if (!res.ok) {
      const body = await res.json() as { error?: string }
      throw new Error(body.error ?? `HTTP ${res.status}`)
    }

    if (isVendor) {
      // ONLY the local preparation status moves. `hasCashfreeVendor` is deliberately not
      // touched: no vendor was created, and showing one would be a lie the admin would act on.
      setPayoutProfiles(prev => prev.map(p =>
        p.uid !== uid ? p : {
          ...p,
          vendorStatus:     action === 'vendor_mark_reviewed' ? 'locally_reviewed' : 'changes_requested',
          vendorReviewedAt: new Date().toISOString(),
        },
      ))
      return
    }

    // Optimistic update: remove from list or update isVerified
    setPayoutProfiles(prev => prev.map(p =>
      p.uid !== uid ? p : {
        ...p,
        isVerified:    action === 'verify',
        verifiedAt:    action === 'verify' ? new Date().toISOString() : null,
        verifiedBy:    action === 'verify' ? 'admin' : null,
        rejectionNote: action === 'reject' ? (note ?? null) : null,
        // The server stamped a new updatedAt; the next review must reload the profile.
        updatedAt:     null,
      },
    ))
  }

  async function runRelease() {
    setReleaseError(null)
    const reason = (await prompt({ title: 'Reason required', message: 'Reason for releasing eligible funds now:', required: true }))?.trim()
    if (!reason) throw new Error('A reason is required to release funds.')
    const token = await getToken()
    const res   = await fetch('/api/admin/finance/release-funds', {
      method:  'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body:    JSON.stringify({ reason }),
    })
    if (!res.ok) {
      const body = await res.json() as { error?: string }
      throw new Error(body.error ?? `HTTP ${res.status}`)
    }
    const result = await res.json() as ReleaseFundsResponse
    setReleaseResult(result)
    void fetchReleasePreview()   // refresh counts after release
  }

  const prevTab = useRef<TabId>('overview')
  useEffect(() => {
    if (activeTab === 'transactions' && !txnsLoaded && prevTab.current !== 'transactions') {
      void fetchTransactions()
    }
    prevTab.current = activeTab
  }, [activeTab, txnsLoaded, fetchTransactions])

  useEffect(() => {
    if (activeTab === 'release') {
      void fetchReleasePreview()
    }
  }, [activeTab, fetchReleasePreview])

  useEffect(() => {
    if (activeTab === 'payout-profiles' && !payoutProfilesLoaded) {
      void fetchPayoutProfiles()
    }
  }, [activeTab, payoutProfilesLoaded, fetchPayoutProfiles])

  useEffect(() => {
    if (activeTab === 'failed-refunds' && !failedRefundsLoaded) {
      void fetchFailedRefunds()
    }
  }, [activeTab, failedRefundsLoaded, fetchFailedRefunds])

  // ── Settlement actions ────────────────────────────────────────────────────────

  /**
   * M1 — review resolutions; the list is re-read afterwards (the server decides the resulting state).
   * Resolves with the failure message (null on success). `inline`: the caller shows it, so no toast.
   */
  async function runReviewAction(
    id:     string,
    action: 'resume_review' | 'reject' | 'record_transfer' | 'transfer_exception_initiate' | 'transfer_exception_approve' | 'transfer_exception_decline',
    note:   string,
    extra?: Record<string, unknown>,
    inline = false,
  ): Promise<string | null> {
    setProcessing(id)
    try {
      const token = await getToken()
      const res   = await fetch(`/api/admin/settlements/${id}`, {
        method:  'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body:    JSON.stringify({ action, reason: note, adminNote: action === 'reject' || action === 'record_transfer' ? note : '', ...extra }),
      })
      if (!res.ok) {
        const body = await res.json() as { error?: string }
        const message = body.error ?? `Action failed (${res.status})`
        if (!inline) showToast(message, 'error')
        return message
      }
      setExpanded(null); setNoteText('')
      await fetchSettlements()
      return null
    } catch {
      const message = 'Network error — please try again.'
      if (!inline) showToast(message, 'error')
      return message
    } finally {
      setProcessing(null)
    }
  }

  /** Resolves with the failure message (null on success). `inline`: the caller shows it, so no toast. */
  async function runAction(
    id:     string,
    action: 'approve' | 'reject' | 'paid',
    note?:  string,
    proof?: PayoutProof,
    inline = false,
  ): Promise<string | null> {
    setProcessing(id)
    try {
      const token = await getToken()
      const res   = await fetch(`/api/admin/settlements/${id}`, {
        method:  'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body:    JSON.stringify(action === 'approve'
          ? { action, reason: note ?? '', adminNote: '' }
          : { action, reason: note ?? '', adminNote: note ?? '', ...proof }),
      })
      if (!res.ok) {
        const body = await res.json() as { error?: string }
        const message = body.error ?? `Action failed (${res.status})`
        if (!inline) showToast(message, 'error')
        return message
      }
      // Optimistic row update (both lists)
      const patchRow = (s: AdminSettlement): AdminSettlement => {
        if (s.id !== id) return s
        const now = new Date().toISOString()
        return {
          ...s,
          status:        action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'paid',
          approvedAt:    action === 'approve' ? now : s.approvedAt,
          paidAt:        action === 'paid'    ? now : s.paidAt,
          adminNote:     action === 'approve' ? s.adminNote : (note ?? s.adminNote),
          ...(action === 'paid' && proof ? proof : {}),
        } satisfies AdminSettlement
      }
      setSettlements(prev => prev.map(patchRow))
      setHistory(prev => prev.map(patchRow))
      // P2.1A — the totals are never recomputed in the browser: the exact server aggregates are re-read
      void fetchSettlements({ quiet: true })
      setExpanded(null); setNoteText('')
      return null
    } catch {
      const message = 'Network error — please try again.'
      if (!inline) showToast(message, 'error')
      return message
    } finally {
      setProcessing(null)
    }
  }

  // ─── Derived data ─────────────────────────────────────────────────────────────

  // P2.1A — pending / approved come from the complete open queue; all / paid / rejected from the paged history
  const usesHistory = historyFilter(filter)
  const filtered = (usesHistory ? history : settlements).filter(s => filter === 'all' || s.status === filter)
  const totalRequests = stats ? stats.pendingCount + stats.approvedCount + stats.paidCount + stats.rejectedCount : null

  // ─── Render ───────────────────────────────────────────────────────────────────

  const TABS: { id: TabId; label: string }[] = [
    { id: 'overview',        label: 'Overview' },
    { id: 'settlements',     label: `Settlements${stats ? ` (${stats.pendingCount + stats.approvedCount} active)` : ''}` },
    { id: 'transactions',    label: 'Transactions' },
    { id: 'release',         label: 'Release Engine' },
    { id: 'payout-profiles', label: 'Payout Profiles' },
    {
      id:    'failed-refunds',
      label: (failedRefundsStats && failedRefundsStats.openCount > 0
        ? `Failed Refunds (${failedRefundsStats.openCount})`
        : 'Failed Refunds')
        // F-01 follow-up — captured payments awaiting settlement review are named separately, never as failed refunds.
        + ((failedRefundsStats?.settlementHolds?.awaitingReview.count ?? 0) > 0
          ? ` · ${failedRefundsStats?.settlementHolds?.awaitingReview.count} held`
          : ''),
    },
    // F1 follow-up — settlements held because a refund could not be applied in full.
    { id: 'refund-holds', label: 'Refund Holds' },
    // Financial remediation Phase 4 — Razorpay refunds made outside RegisterDesk (recorded, never applied).
    { id: 'external-refunds', label: 'External Refunds' },
    // P1 — organizer refund requests awaiting Super Admin review (approve → the protected gateway refund).
    { id: 'refund-requests', label: 'Refund Requests' },
    // PL-A7 · P2-16 — refunds paid outside the gateway, and paid-cancellation liabilities
    { id: 'manual-refunds', label: 'Manual Refunds' },
    { id: 'cancellation-liabilities', label: 'Cancellation Liabilities' },
  ]

  return (
    <div className="space-y-6">

      {/* Page header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-foreground">Finance Console</h1>
          <p className="mt-0.5 text-[13.5px] text-muted-foreground">
            Manage settlement requests and review platform transactions.
          </p>
        </div>
        <button
          onClick={() => { void fetchSettlements() }}
          disabled={loading}
          className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-2 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
          Refresh
        </button>
      </div>

      {/* Tabs — the STRIP scrolls sideways on a narrow screen (tabs keep their size, never wrap), so
          the page itself never overflows. Desktop is unchanged: the tabs fit and nothing scrolls. */}
      <div className="border-b border-border">
        <nav className="-mb-px flex gap-1 overflow-x-auto" aria-label="Finance tabs">
          {TABS.map(t => (
            <button
              key={t.id}
              onClick={() => openTab(t.id)}
              className={cn(
                'shrink-0 whitespace-nowrap px-4 py-2.5 text-[13.5px] font-medium transition-colors border-b-2',
                activeTab === t.id
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </div>

      {/* ── Error state ── */}
      {error && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13.5px] text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
          <AlertCircle className="size-4 shrink-0" aria-hidden />
          {error}
        </div>
      )}

      {activeTab === 'refund-holds' && <RefundHoldsPanel />}
      {activeTab === 'external-refunds' && <ExternalRefundsPanel />}
      {activeTab === 'refund-requests' && <RefundRequestsPanel initialEvent={initialEvent} />}
      {activeTab === 'manual-refunds' && <ManualRefundsPanel />}
      {activeTab === 'cancellation-liabilities' && <CancellationLiabilitiesPanel />}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* OVERVIEW TAB                                                          */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          {failedRefundsStatsError && (
            <div role="alert" className="flex items-center justify-between gap-3 rounded-xl border border-amber-300 bg-amber-50 px-5 py-3 text-[13px] text-amber-900 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-200">
              <span>Failed-refund and settlement-hold alerts could not be loaded ({failedRefundsStatsError}). Open items may exist.</span>
              <button type="button" onClick={() => void fetchFailedRefundsStats()} className="rounded-md border border-border px-3 py-1 text-[12.5px] font-medium hover:bg-muted">Retry</button>
            </div>
          )}
          {/* Failed refunds alert — always visible when there are open records */}
          {failedRefundsStats && failedRefundsStats.openCount > 0 && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-5 py-4 dark:border-red-800 dark:bg-red-900/20">
              <div className="flex items-start gap-3">
                <AlertCircle className="mt-0.5 size-5 shrink-0 text-red-600 dark:text-red-400" aria-hidden />
                <div>
                  <p className="text-[14px] font-semibold text-red-800 dark:text-red-300">
                    {failedRefundsStats.openCount} Failed Refund{failedRefundsStats.openCount !== 1 ? 's' : ''} Require Attention
                  </p>
                  <p className="mt-0.5 text-[13px] text-red-700 dark:text-red-400">
                    {paise(failedRefundsStats.openAmountPaise)} total outstanding
                    {failedRefundsStats.oldestOpenCreatedAt && (
                      <> · Oldest: {relativeAge(failedRefundsStats.oldestOpenCreatedAt)}</>
                    )}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setActiveTab('failed-refunds')}
                className="shrink-0 rounded-lg border border-red-300 bg-red-100 px-3 py-1.5 text-[12.5px] font-semibold text-red-800 transition-colors hover:bg-red-200 dark:border-red-700 dark:bg-red-900/30 dark:text-red-300 dark:hover:bg-red-900/50"
              >
                View →
              </button>
            </div>
          )}

          {/* F-01 follow-up — captured payments awaiting settlement review: money taken, no registration, not refunded */}
          {(failedRefundsStats?.settlementHolds?.awaitingReview.count ?? 0) > 0 && (
            <div className="flex items-start justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-5 py-4 dark:border-amber-800 dark:bg-amber-900/20">
              <div className="flex items-start gap-3">
                <AlertCircle className="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
                <div>
                  <p className="text-[14px] font-semibold text-amber-900 dark:text-amber-200">
                    {failedRefundsStats?.settlementHolds?.awaitingReview.count} Captured Payment{failedRefundsStats?.settlementHolds?.awaitingReview.count !== 1 ? 's' : ''} Awaiting Settlement Review
                  </p>
                  <p className="mt-0.5 text-[13px] text-amber-800 dark:text-amber-300">
                    {paise(failedRefundsStats?.settlementHolds?.awaitingReview.amountPaise ?? 0)} captured with no registration · not refunded
                    {failedRefundsStats?.settlementHolds?.awaitingReview.oldestCreatedAt && (
                      <> · Oldest: {relativeAge(failedRefundsStats.settlementHolds.awaitingReview.oldestCreatedAt)}</>
                    )}
                  </p>
                </div>
              </div>
              <button
                onClick={() => setActiveTab('failed-refunds')}
                className="shrink-0 rounded-lg border border-amber-300 bg-amber-100 px-3 py-1.5 text-[12.5px] font-semibold text-amber-900 transition-colors hover:bg-amber-200 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-200 dark:hover:bg-amber-900/50"
              >
                Review →
              </button>
            </div>
          )}

          {loading ? (
            <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
              {[...Array(4)].map((_, i) => (
                <div key={i} className="h-[100px] animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : stats ? (
            <>
              {statsState === 'incomplete' && (
                <div role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                  <p className="font-semibold">These totals are incomplete — the amounts are lower bounds.</p>
                  <ul className="mt-1 list-disc pl-5">{statsIssues.map(i => <li key={i}>{i}</li>)}</ul>
                </div>
              )}
              <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
                <KpiCard
                  label="Pending Requests"
                  value={String(stats.pendingCount)}
                  sub={paise(stats.pendingPaise)}
                  icon={Clock}
                  accent="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
                />
                <KpiCard
                  label="Approved (awaiting payment)"
                  value={String(stats.approvedCount)}
                  sub={paise(stats.approvedPaise)}
                  icon={CheckCircle2}
                  accent="bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300"
                />
                <KpiCard
                  label="Total Paid Out"
                  value={String(stats.paidCount)}
                  sub={paise(stats.paidPaise)}
                  icon={DollarSign}
                  accent="bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300"
                />
                <KpiCard
                  label="Outstanding Liability"
                  value={paise(stats.outstandingPaise)}
                  sub="pending + approved"
                  icon={AlertCircle}
                  accent="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300"
                />
              </div>

              {/* Recent pending settlements */}
              {stats.pendingCount > 0 && (
                <div className="rounded-xl border border-border bg-card shadow-sm">
                  <div className="flex items-center justify-between border-b border-border px-5 py-3.5">
                    <p className="text-[13.5px] font-semibold text-foreground">Needs Attention</p>
                    <button
                      onClick={() => openTab('settlements')}
                      className="text-[12.5px] font-medium text-primary hover:underline"
                    >
                      View all →
                    </button>
                  </div>
                  <div className="divide-y divide-border">
                    {settlements
                      .filter(s => s.status === 'pending')
                      .slice(0, 5)
                      .map(s => (
                        <div key={s.id} className="flex items-center justify-between px-5 py-3.5">
                          <div className="min-w-0">
                            <p className="truncate text-[13.5px] font-medium text-foreground">
                              {s.organizerName || s.organizerEmail || s.organizerUid}
                            </p>
                            <p className="text-[12px] text-muted-foreground">
                              {s.organizationName} · Requested {fmtDate(s.requestedAt)}
                            </p>
                          </div>
                          <div className="ml-4 flex items-center gap-3">
                            <span className="text-[14px] font-semibold text-foreground">{paise(s.amountPaise)}</span>
                            <button
                              onClick={() => { setActiveTab('settlements'); setFilter('pending') }}
                              className="rounded-md bg-primary px-3 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90"
                            >
                              Review
                            </button>
                          </div>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {stats.pendingCount === 0 && stats.approvedCount === 0 && (
                <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
                  <CheckCircle2 className="mb-3 size-8 text-emerald-500" aria-hidden />
                  <p className="text-[14px] font-medium text-foreground">All clear</p>
                  <p className="mt-1 text-[13px] text-muted-foreground">No pending or approved settlement requests.</p>
                </div>
              )}
            </>
          ) : statsState === 'failed' ? (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13.5px] text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
              <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <div>
                <p className="font-semibold">Payout totals could not be loaded.</p>
                <p className="mt-0.5">The figures are unknown — they are not zero. Refresh to try again.</p>
              </div>
            </div>
          ) : null}

          {/* RD-FEE-04 — gateway cost reconciliation (reporting only; Super Admin API). Independent
              of the settlement stats above, so it renders even if they fail. */}
          <GatewayVarianceCard getToken={getToken} scopeLabel="All organizers · lifetime" />
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* SETTLEMENTS TAB                                                       */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'settlements' && (
        <div className="space-y-4">

          {/* Filter pills */}
          <div className="flex flex-wrap gap-2">
            {(['all', 'pending', 'approved', 'paid', 'rejected'] as SettlementFilter[]).map(f => (
              <button
                key={f}
                onClick={() => chooseFilter(f)}
                className={cn(
                  'rounded-full px-3.5 py-1 text-[12.5px] font-medium capitalize transition-colors',
                  filter === f
                    ? 'bg-primary text-primary-foreground'
                    : 'border border-border bg-card text-muted-foreground hover:text-foreground',
                )}
              >
                {/* P2.1A — counts are the platform-wide totals; '—' when they could not be read (never 0) */}
                {f === 'all' ? `All (${totalRequests ?? '—'})` : (
                  f === 'pending'  ? `Pending (${stats?.pendingCount ?? '—'})` :
                  f === 'approved' ? `Approved (${stats?.approvedCount ?? '—'})` :
                  f === 'paid'     ? `Paid (${stats?.paidCount ?? '—'})` :
                                     `Rejected (${stats?.rejectedCount ?? '—'})`
                )}
              </button>
            ))}
          </div>

          {!usesHistory && openTruncated && (
            <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-[12.5px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
              More open requests exist than this list shows (it holds the first {settlements.length}). The counts above are the full totals.
            </p>
          )}
          {usesHistory && historyError && (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-[12.5px] text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
              Payout history could not be loaded ({historyError}). <button type="button" className="font-semibold underline" onClick={() => void fetchHistory()}>Try again</button>
            </p>
          )}

          {loading || (usesHistory && !historyLoaded && (historyLoading || !historyError)) ? (
            <div className="space-y-2">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="h-[72px] animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : usesHistory && !historyLoaded ? null : filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
              <DollarSign className="mb-3 size-8 text-muted-foreground/40" aria-hidden />
              <p className="text-[13.5px] text-muted-foreground">No {filter !== 'all' ? filter : ''} settlements found.</p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-sm">
              <table className="w-full min-w-[720px] text-left text-[13.5px]">
                <thead className="border-b border-border bg-muted/40">
                  <tr>
                    <th className="px-4 py-3 font-semibold text-muted-foreground">Organizer</th>
                    <th className="px-4 py-3 font-semibold text-muted-foreground">Amount</th>
                    <th className="hidden px-4 py-3 font-semibold text-muted-foreground md:table-cell">Requested</th>
                    <th className="px-4 py-3 font-semibold text-muted-foreground">Status</th>
                    <th className="px-4 py-3 font-semibold text-muted-foreground">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filtered.map(s => {
                    const isExpanded = expanded?.id === s.id
                    const busy = processing === s.id
                    return (
                      <>
                        <tr key={s.id} className="transition-colors hover:bg-muted/30">
                          <td className="px-4 py-3.5">
                            <p className="font-medium text-foreground">
                              {s.organizerName || s.organizerEmail || s.organizerUid}
                            </p>
                            {s.organizationName && (
                              <p className="text-[12px] text-muted-foreground">{s.organizationName}</p>
                            )}
                          </td>
                          <td className="px-4 py-3.5 font-semibold text-foreground">{paise(s.amountPaise)}</td>
                          <td className="hidden px-4 py-3.5 text-muted-foreground md:table-cell">
                            {fmtDate(s.requestedAt)}
                          </td>
                          <td className="px-4 py-3.5">
                            <StatusBadge status={s.status} />
                            {s.review && (
                              <span className="ml-1.5" title={`Held for review after a refund (balance then ${paise(s.review.availableAtReviewPaise)}).`}>
                                <StatusBadge status="review" />
                              </span>
                            )}
                            {/* F-09 — the organizer's debt and reserved liabilities (mark-paid keeps this much in the wallet) */}
                            {s.organizerExposure && ('unavailable' in s.organizerExposure
                              ? <p className="mt-1 text-[11.5px] text-amber-800 dark:text-amber-300">Debt / reservations could not be read</p>
                              : s.organizerExposure.totalPaise > 0 && (
                                <p className="mt-1 text-[11.5px] text-amber-800 dark:text-amber-300" title="Kept in the organizer's wallet: mark-paid refuses a payout that would release it.">
                                  Held back {paise(s.organizerExposure.totalPaise)}
                                  {s.organizerExposure.clawbackOutstandingPaise > 0 && <> · owes {paise(s.organizerExposure.clawbackOutstandingPaise)}</>}
                                  {s.organizerExposure.liabilityReservedPaise > 0 && <> · cancellations {paise(s.organizerExposure.liabilityReservedPaise)}</>}
                                  {s.organizerExposure.disputeReservedPaise > 0 && <> · disputes {paise(s.organizerExposure.disputeReservedPaise)}</>}
                                </p>
                              ))}
                          </td>
                          <td className="px-4 py-3.5">
                            <div className="flex items-center gap-2">
                              {/* M1.2 — a pending changed-destination exception: only approve / decline */}
                              {s.transferException && s.status === 'approved' && (
                                <>
                                  <span className="text-[11.5px] text-amber-800 dark:text-amber-300" title={`Requested by ${s.transferException.initiatedBy}: ${s.transferException.reason}`}>
                                    Transfer exception pending · UTR <span className="font-mono">{s.transferException.utrNumber}</span>
                                  </span>
                                  <button
                                    disabled={busy}
                                    onClick={async () => {
                                      const ex = s.transferException!
                                      const ok = await confirm({
                                        title: 'Approve transfer exception?',
                                        message: `This records ${paise(ex.amountPaise)} as ALREADY transferred to the original destination (evidence: ${ex.evidenceSource} · ${ex.evidenceReference}). Nothing is sent. Continue only if you have confirmed this bank transfer was completed.`,
                                        confirmLabel: 'Continue', tone: 'danger',
                                      })
                                      if (!ok) return
                                      const utr = (await prompt({ title: 'Re-enter the UTR', message: 'Type the transfer reference exactly, to confirm it matches the request:', required: true }))?.trim()
                                      if (!utr) return
                                      const reason = (await prompt({ title: 'Reason required', message: 'Reason for approving this exception:', required: true }))?.trim()
                                      if (reason) await runReviewAction(s.id, 'transfer_exception_approve', reason, { utrNumber: utr, expectedAmountPaise: ex.amountPaise, evidenceFingerprint: ex.fingerprint, confirmTransferCompleted: true })
                                    }}
                                    className="rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                  >
                                    Approve exception
                                  </button>
                                  <button
                                    disabled={busy}
                                    onClick={async () => {
                                      const reason = (await prompt({ title: 'Decline exception', message: 'Reason for declining (the evidence is kept):', required: true }))?.trim()
                                      if (reason) await runReviewAction(s.id, 'transfer_exception_decline', reason)
                                    }}
                                    className="rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                                  >
                                    Decline
                                  </button>
                                </>
                              )}
                              {/* M1 — under review: only the review resolutions are offered */}
                              {!s.transferException && s.review && (s.status === 'pending' || s.status === 'approved') && (
                                <>
                                  <button
                                    disabled={busy}
                                    onClick={async () => {
                                      const reason = (await prompt({ title: 'Resume payout request', message: 'It is re-reserved only if the free balance covers it now. Reason:', required: true }))?.trim()
                                      if (reason) await runReviewAction(s.id, 'resume_review', reason)
                                    }}
                                    className="rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                  >
                                    Resume
                                  </button>
                                  {s.status === 'approved' && (
                                    <button
                                      disabled={busy}
                                      onClick={() => { setMarkPaidMode('transfer'); setMarkPaidModal(s) }}
                                      className="rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
                                    >
                                      Record transfer
                                    </button>
                                  )}
                                  <button
                                    disabled={busy}
                                    onClick={async () => {
                                      if (s.status === 'approved') {
                                        const ok = await confirm({
                                          title: 'Reject — no transfer was made?',
                                          message: `Reject ${paise(s.amountPaise)} only if you have confirmed that NO bank transfer was made for it. If it was transferred, use Record transfer instead.`,
                                          confirmLabel: 'No transfer was made — reject',
                                          tone: 'danger',
                                        })
                                        if (!ok) return
                                      }
                                      const reason = (await prompt({ title: 'Reason required', message: 'Reason for rejecting this payout request:', required: true }))?.trim()
                                      if (reason) await runReviewAction(s.id, 'reject', reason, s.status === 'approved' ? { confirmNoTransfer: true } : undefined)
                                    }}
                                    className="rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                                  >
                                    Reject
                                  </button>
                                </>
                              )}
                              {/* pending actions */}
                              {!s.review && s.status === 'pending' && (
                                <>
                                  <button
                                    disabled={busy}
                                    onClick={async () => {
                                      const ok = await confirm({
                                        title: 'Approve settlement?',
                                        message: `Approve ${paise(s.amountPaise)} to ${s.organizerName || s.organizerEmail}? This authorises the payout for processing.`,
                                        confirmLabel: 'Approve',
                                        tone: 'danger',
                                      })
                                      if (!ok) return
                                      // RD-PHASE4-S4 · D3 — every settlement decision carries a reason.
                                      const reason = (await prompt({ title: 'Reason required', message: 'Reason for approving this settlement:', required: true }))?.trim()
                                      if (reason) await runAction(s.id, 'approve', reason)
                                    }}
                                    className="rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                  >
                                    Approve
                                  </button>
                                  <button
                                    disabled={busy}
                                    onClick={() => {
                                      if (isExpanded && expanded?.action === 'reject') {
                                        setExpanded(null)
                                      } else {
                                        setExpanded({ id: s.id, action: 'reject' })
                                        setNoteText(s.adminNote)
                                      }
                                    }}
                                    className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                                  >
                                    Reject
                                    {isExpanded && expanded?.action === 'reject'
                                      ? <ChevronUp className="size-3" />
                                      : <ChevronDown className="size-3" />}
                                  </button>
                                </>
                              )}
                              {/* M1.2 — the changed-destination exception is offered on any approved payout without one pending */}
                              {!s.transferException && s.status === 'approved' && s.destination && (
                                <button
                                  disabled={busy}
                                  onClick={() => setExceptionModal(s)}
                                  title="The organizer's payout details changed after this request, and the transfer had already been made to the original destination."
                                  className="rounded-md border border-amber-300 px-2.5 py-1.5 text-[12px] font-medium text-amber-800 hover:bg-amber-50 disabled:opacity-50 dark:border-amber-800 dark:text-amber-300 dark:hover:bg-amber-900/20"
                                >
                                  Changed-destination transfer
                                </button>
                              )}
                              {/* approved actions */}
                              {!s.transferException && !s.review && s.status === 'approved' && (
                                <>
                                  <button
                                    disabled={busy}
                                    onClick={() => { setMarkPaidMode('paid'); setMarkPaidModal(s) }}
                                    className="rounded-md bg-emerald-600 px-2.5 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                                  >
                                    Mark Paid
                                  </button>
                                  <button
                                    disabled={busy}
                                    onClick={() => {
                                      if (isExpanded && expanded?.action === 'reject') {
                                        setExpanded(null)
                                      } else {
                                        setExpanded({ id: s.id, action: 'reject' })
                                        setNoteText(s.adminNote)
                                      }
                                    }}
                                    className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                                  >
                                    Reject
                                    {isExpanded && expanded?.action === 'reject'
                                      ? <ChevronUp className="size-3" />
                                      : <ChevronDown className="size-3" />}
                                  </button>
                                </>
                              )}
                              {/* terminal states */}
                              {(s.status === 'paid' || s.status === 'rejected') && (
                                <div className="text-[12px] text-muted-foreground">
                                  {s.status === 'paid' ? (
                                    <>
                                      <span>Paid {fmtDate(s.paidAt)}</span>
                                      {s.utrNumber && (
                                        <span className="mt-0.5 block font-mono text-[11px]">
                                          UTR: {s.utrNumber}
                                        </span>
                                      )}
                                    </>
                                  ) : 'Rejected'}
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>

                        {/* Inline expanded note input — reject only */}
                        {isExpanded && (
                          <tr key={`${s.id}-expand`} className="bg-muted/20">
                            <td colSpan={5} className="px-4 pb-4 pt-2">
                              <div className="flex items-end gap-3">
                                <div className="flex-1">
                                  <label className="mb-1 block text-[12px] font-medium text-muted-foreground">
                                    Reason for rejection
                                  </label>
                                  <input
                                    type="text"
                                    value={noteText}
                                    onChange={e => setNoteText(e.target.value)}
                                    placeholder="e.g. Insufficient documentation"
                                    className="w-full rounded-lg border border-border bg-background px-3 py-2 text-[13.5px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                                  />
                                </div>
                                <button
                                  disabled={busy}
                                  onClick={async () => {
                                    if (s.status !== 'approved') { await runAction(s.id, 'reject', noteText); return }
                                    // M1.2 (policy A) — the server refuses without this confirmation
                                    const ok = await confirm({
                                      title: 'Reject — no transfer was made?',
                                      message: `Reject ${paise(s.amountPaise)} only if you have confirmed that NO bank transfer was made for it. If it was transferred, record the transfer instead.`,
                                      confirmLabel: 'No transfer was made — reject', tone: 'danger',
                                    })
                                    if (ok) await runReviewAction(s.id, 'reject', noteText, { confirmNoTransfer: true })
                                  }}
                                  className="shrink-0 rounded-lg bg-red-600 px-4 py-2 text-[13px] font-semibold text-white hover:bg-red-700 disabled:opacity-50"
                                >
                                  {busy ? 'Processing…' : 'Confirm Reject'}
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => { setExpanded(null); setNoteText('') }}
                                  className="shrink-0 rounded-lg border border-border px-3 py-2 text-[13px] font-medium text-muted-foreground hover:text-foreground"
                                >
                                  Cancel
                                </button>
                              </div>
                              {s.adminNote && (
                                <p className="mt-2 text-[12px] text-muted-foreground">
                                  Existing note: {s.adminNote}
                                </p>
                              )}
                            </td>
                          </tr>
                        )}
                      </>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === 'settlements' && usesHistory && historyLoaded && (
        <div className="-mt-2 flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-muted-foreground">
          <span>Showing the {history.length} most recent request{history.length === 1 ? '' : 's'}{totalRequests !== null ? ` of ${totalRequests}` : ''} · totals above cover every request.</span>
          {historyCursor && (
            <button type="button" disabled={historyLoading} onClick={() => void fetchHistory(historyCursor)}
              className="rounded-lg border border-border bg-card px-3 py-1.5 font-medium text-foreground hover:bg-muted disabled:opacity-50">
              {historyLoading ? 'Loading…' : 'Load more'}
            </button>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* TRANSACTIONS TAB                                                      */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'transactions' && (
        <div className="space-y-4">
          {txnsLoading && !txnsLoaded ? (
            <div className="space-y-2">
              {[...Array(8)].map((_, i) => (
                <div key={i} className="h-[64px] animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : txnsError && transactions.length === 0 ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.04] py-10 text-center">
              <p className="text-[13.5px] font-medium text-destructive">Transactions could not be loaded ({txnsError}). This is an error, not an empty ledger.</p>
              <button type="button" onClick={() => void fetchTransactions()} className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted">Retry</button>
            </div>
          ) : transactions.length === 0 && !txnsLoading ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
              <DollarSign className="mb-3 size-8 text-muted-foreground/40" aria-hidden />
              <p className="text-[13.5px] text-muted-foreground">No platform transactions found.</p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-sm">
                <table className="w-full min-w-[720px] text-left text-[13.5px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Date</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Organizer</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground md:table-cell">Payer</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Gross</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground lg:table-cell">Platform Fee</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground lg:table-cell">Net</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {transactions.map(t => { const m = ledgerRowMeaning(t); const rev = m.kind !== 'sale'; return (
                      <tr key={t.id} className={`transition-colors hover:bg-muted/30 ${rev ? 'bg-rose-50/40 dark:bg-rose-500/[0.04]' : ''}`} data-row-kind={m.kind}>
                        <td className="px-4 py-3 text-muted-foreground">{fmtDateTime(t.paidAt)}</td>
                        <td className="px-4 py-3">
                          <span className="font-mono text-[12px] text-muted-foreground">{t.organizerUid.slice(0, 8)}…</span>
                        </td>
                        <td className="hidden px-4 py-3 text-foreground md:table-cell">{t.payerName}</td>
                        {/* PL-A7 · P2-17 — a reversal row says what it is, the amount returned, and the sale it reverses */}
                        <td className="px-4 py-3 font-semibold text-foreground">
                          {rev ? (
                            <span title={m.netMeaning}>
                              <span className="block text-[11.5px] font-semibold uppercase tracking-wide text-rose-700">{m.label}</span>
                              <span className="font-medium">{m.returnedPaise !== null ? `${paise(m.returnedPaise)} returned` : '—'}</span>
                              <span className="block font-mono text-[11px] font-normal text-muted-foreground">of {m.parentId}</span>
                            </span>
                          ) : (
                            <>
                              {paise(t.grossAmountPaise)}
                              {m.label !== 'Sale' && <span className="block text-[11px] font-normal text-muted-foreground">{m.label.replace('Sale — ', '')}</span>}
                            </>
                          )}
                        </td>
                        <td className="hidden px-4 py-3 text-muted-foreground lg:table-cell">
                          {paise(t.platformFeeTotalPaise)}
                        </td>
                        <td className={`hidden px-4 py-3 font-medium lg:table-cell ${t.netSettlementPaise < 0 ? 'text-rose-700' : 'text-emerald-700 dark:text-emerald-400'}`} title={m.netMeaning}>
                          {paise(t.netSettlementPaise)}
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge status={t.status} />
                        </td>
                      </tr>
                    )})}
                  </tbody>
                </table>
              </div>

              {txnsHasMore && (
                <div className="flex justify-center">
                  <button
                    onClick={() => { if (txnsCursor) void fetchTransactions(txnsCursor) }}
                    disabled={txnsLoading}
                    className="rounded-lg border border-border bg-card px-5 py-2.5 text-[13px] font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
                  >
                    {txnsLoading ? 'Loading…' : 'Load more'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* RELEASE ENGINE TAB                                                   */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'release' && (
        <div className="space-y-4">

          {/* Success banner — Phase 3.10D: amber when the run stopped early at its time limit */}
          {releaseResult && (() => {
            const notice = releaseRunNotice(releaseResult)
            const summary = (
              <>
                Released {releaseResult.releasedTransactions} transaction{releaseResult.releasedTransactions !== 1 ? 's' : ''} · {paise(releaseResult.releasedAmountPaise)}
                {releaseResult.skippedTransactions > 0 && ` · ${releaseResult.skippedTransactions} skipped`}
              </>
            )
            return notice.stoppedEarly ? (
              <div role="status" className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-5 py-4 dark:border-amber-800 dark:bg-amber-900/20">
                <AlertCircle className="mt-0.5 size-5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
                <div>
                  <p className="text-[14px] font-semibold text-amber-800 dark:text-amber-300">{notice.title}</p>
                  <p className="mt-0.5 text-[13px] text-amber-800 dark:text-amber-300">{summary}</p>
                  <p className="mt-1 text-[13px] text-amber-800 dark:text-amber-300">{notice.remainderNote}</p>
                </div>
              </div>
            ) : (
              <div className="flex items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-5 py-4 dark:border-emerald-800 dark:bg-emerald-900/20">
                <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
                <div>
                  <p className="text-[14px] font-semibold text-emerald-800 dark:text-emerald-300">{notice.title}</p>
                  <p className="mt-0.5 text-[13px] text-emerald-700 dark:text-emerald-400">{summary}</p>
                </div>
              </div>
            )
          })()}

          {/* Error banner */}
          {releaseError && (
            <div className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.06] px-5 py-4 text-[13.5px] text-destructive">
              <AlertCircle className="size-4 shrink-0" aria-hidden />
              {releaseError}
            </div>
          )}

          {/* Engine card */}
          <div className="rounded-xl border border-border bg-card shadow-sm">
            {/* Card header */}
            <div className="flex items-center justify-between border-b border-border px-5 py-4">
              <div className="flex items-center gap-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                  <Zap className="size-4" aria-hidden />
                </div>
                <div>
                  <p className="text-[14px] font-semibold text-foreground">T+2 Release Engine</p>
                  <p className="text-[12px] text-muted-foreground">
                    Moves net proceeds held ≥ 48 h from pending → available balance.
                  </p>
                </div>
              </div>
              <button
                onClick={() => void fetchReleasePreview()}
                disabled={releasePreviewLoading}
                className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className={cn('size-3', releasePreviewLoading && 'animate-spin')} aria-hidden />
                Refresh
              </button>
            </div>

            {/* Card body */}
            <div className="px-5 py-5">
              {releasePreviewError && !releasePreviewLoading && (
                <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
                  <p className="font-semibold">The release preview could not be loaded.</p>
                  <p className="mt-0.5">Eligible figures are unknown — not zero. ({releasePreviewError})</p>
                </div>
              )}
              {releasePreviewLoading && !releasePreview ? (
                <div className="grid grid-cols-3 gap-4">
                  {[...Array(3)].map((_, i) => (
                    <div key={i} className="h-[76px] animate-pulse rounded-lg bg-muted" />
                  ))}
                </div>
              ) : releasePreview ? (
                <div className="space-y-5">
                  {/* Metric tiles */}
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div className="rounded-lg border border-border bg-muted/30 px-4 py-3.5">
                      <p className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">
                        Eligible Transactions
                      </p>
                      <p className="mt-1.5 text-[24px] font-bold leading-none text-foreground">
                        {releasePreview.eligibleState === 'incomplete' && <span className="mr-1 text-[13px] font-medium text-amber-700 dark:text-amber-300">at least</span>}
                        {releasePreview.eligibleTransactions}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border bg-muted/30 px-4 py-3.5">
                      <p className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">
                        Eligible Amount
                      </p>
                      <p className="mt-1.5 text-[24px] font-bold leading-none text-foreground">
                        {releasePreview.eligibleState === 'incomplete' && <span className="mr-1 text-[13px] font-medium text-amber-700 dark:text-amber-300">at least</span>}
                        {paise(releasePreview.eligibleAmountPaise)}
                      </p>
                    </div>
                    <div className="rounded-lg border border-border bg-muted/30 px-4 py-3.5">
                      <p className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">
                        Last Release Run
                      </p>
                      <p className={cn(
                        'mt-1.5 text-[13.5px] font-medium leading-snug',
                        releasePreview.latestReleaseAt ? 'text-foreground' : 'text-muted-foreground',
                      )}>
                        {releasePreview.latestReleaseState === 'failed' ? 'Unavailable — the read failed' : fmtDateTime(releasePreview.latestReleaseAt)}
                      </p>
                    </div>
                  </div>
                  {releasePreview.eligibleState === 'incomplete' && (
                    <p role="status" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-2.5 text-[12.5px] text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">
                      {releasePreview.matchedTransactions ?? 'More'} transactions match the release criteria; this preview evaluated the oldest {releasePreview.scannedTransactions} (its limit is {releasePreview.scanCap}). The figures above are lower bounds — a release run processes rows in the same order.
                    </p>
                  )}

                  {/* Action row */}
                  <div className="flex items-center justify-end">
                    <button
                      disabled={releasePreview.eligibleTransactions === 0 && releasePreview.eligibleState !== 'incomplete'}
                      onClick={() => setReleaseModal(true)}
                      className="flex items-center gap-2 rounded-lg bg-primary px-5 py-2.5 text-[13.5px] font-semibold text-primary-foreground transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Zap className="size-4" aria-hidden />
                      Release Eligible Funds
                    </button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          {/* The eligible funds event-wise — reloads with the preview above (Refresh, and after a release run) */}
          <ReleaseEligibleBreakdownPanel preview={releasePreview} onRefresh={() => void fetchReleasePreview()} />

          {/* P2.1A — the manual release runs, newest first (paged; the hourly runs report through scheduledRun) */}
          <div className="rounded-xl border border-border bg-card shadow-sm">
            <div className="border-b border-border px-5 py-3.5">
              <p className="text-[13.5px] font-semibold text-foreground">Manual release runs</p>
            </div>
            <div className="px-5 py-4 text-[13px]">
              {releaseRunsError ? (
                <p role="alert" className="text-red-700 dark:text-red-300">Release history could not be loaded ({releaseRunsError}). <button type="button" className="font-semibold underline" onClick={() => void fetchReleaseRuns()}>Try again</button></p>
              ) : releaseRuns.length === 0 ? (
                <p className="text-muted-foreground">{releaseRunsLoading ? 'Loading…' : 'No manual release runs recorded.'}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-[12.5px]">
                    <thead className="text-muted-foreground"><tr>
                      <th className="py-1.5 pr-4 font-semibold">When</th><th className="py-1.5 pr-4 font-semibold">By</th>
                      <th className="py-1.5 pr-4 font-semibold">Released</th><th className="py-1.5 pr-4 font-semibold">Amount</th>
                      <th className="py-1.5 pr-4 font-semibold">Skipped</th><th className="py-1.5 font-semibold">Reason</th>
                    </tr></thead>
                    <tbody>
                      {releaseRuns.map(r => (
                        <tr key={r.id} className="border-t border-border/60">
                          <td className="py-1.5 pr-4 whitespace-nowrap">{fmtDateTime(r.at)}</td>
                          <td className="py-1.5 pr-4 font-mono text-[11.5px]">{r.adminUid ?? '—'}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{r.releasedTransactions ?? '—'}{r.stoppedByBudget || r.stoppedByRowCap ? ' (stopped early)' : ''}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{r.releasedAmountPaise === null ? '—' : paise(r.releasedAmountPaise)}</td>
                          <td className="py-1.5 pr-4 tabular-nums">{r.skippedTransactions ?? '—'}</td>
                          <td className="py-1.5">{r.reason ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {releaseRunsCursor && !releaseRunsError && (
                <button type="button" disabled={releaseRunsLoading} onClick={() => void fetchReleaseRuns(releaseRunsCursor)}
                  className="mt-3 rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted disabled:opacity-50">
                  {releaseRunsLoading ? 'Loading…' : 'Load more'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* PAYOUT PROFILES TAB                                                  */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'payout-profiles' && (
        <div className="space-y-4">

          {/* Filter pills + refresh */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              {(['pending', 'verified', 'all'] as const).map(f => (
                <button
                  key={f}
                  onClick={() => {
                    setPayoutProfilesFilter(f)
                    setPayoutProfilesPage(1)
                    payoutProfileCursors.current = {}
                    setPayoutProfilesLoaded(false)
                    void fetchPayoutProfiles(1, f)
                  }}
                  className={cn(
                    'rounded-full px-3.5 py-1 text-[12.5px] font-medium capitalize transition-colors',
                    payoutProfilesFilter === f
                      ? 'bg-primary text-primary-foreground'
                      : 'border border-border bg-card text-muted-foreground hover:text-foreground',
                  )}
                >
                  {f === 'pending' ? 'Pending Review' : f === 'verified' ? 'Verified' : 'All'}
                </button>
              ))}
            </div>
            <button
              onClick={() => { setPayoutProfilesLoaded(false); void fetchPayoutProfiles(payoutProfilesPage, payoutProfilesFilter) }}
              disabled={payoutProfilesLoading}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              <RefreshCw className={cn('size-3', payoutProfilesLoading && 'animate-spin')} aria-hidden />
              Refresh
            </button>
          </div>

          {payoutProfilesLoading && !payoutProfilesLoaded ? (
            <div className="space-y-2">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="h-[72px] animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : payoutProfilesError ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.04] py-10 text-center">
              <p className="text-[13.5px] font-medium text-destructive">Payout profiles could not be loaded ({payoutProfilesError}). This is an error, not an empty list.</p>
              <button type="button" onClick={() => void fetchPayoutProfiles()} className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted">Retry</button>
            </div>
          ) : payoutProfiles.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
              <ShieldCheck className="mb-3 size-8 text-muted-foreground/40" aria-hidden />
              <p className="text-[13.5px] text-muted-foreground">
                No {payoutProfilesFilter !== 'all' ? payoutProfilesFilter : ''} payout profiles found.
              </p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-sm">
                <table className="w-full min-w-[720px] text-left text-[13.5px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Organizer</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground md:table-cell">Account</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground lg:table-cell">PAN</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Status</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {payoutProfiles.map(p => (
                      <tr key={p.uid} className="transition-colors hover:bg-muted/30">
                        <td className="px-4 py-3.5">
                          <p className="font-medium text-foreground">{p.organizerName}</p>
                          <p className="text-[12px] text-muted-foreground">{p.organizerEmail}</p>
                          <p className="text-[12px] text-muted-foreground">{p.accountHolderName}</p>
                        </td>
                        <td className="hidden px-4 py-3.5 md:table-cell">
                          {p.payoutMethod === 'bank' ? (
                            <div className="space-y-0.5">
                              <p className="font-mono text-[12.5px] text-foreground">{p.accountNumberMasked ?? '—'}</p>
                              {p.bankName && <p className="text-[12px] text-muted-foreground">{p.bankName}</p>}
                              {p.ifscCode && <p className="font-mono text-[11.5px] text-muted-foreground">{p.ifscCode}</p>}
                            </div>
                          ) : (
                            <p className="font-mono text-[12.5px] text-foreground">{p.upiId ?? '—'}</p>
                          )}
                        </td>
                        <td className="hidden px-4 py-3.5 font-mono text-[12.5px] text-foreground lg:table-cell">
                          {p.panNumberMasked ?? '—'}
                        </td>
                        <td className="px-4 py-3.5">
                          {p.isVerified ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300">
                              <ShieldCheck className="size-3" aria-hidden /> Verified
                            </span>
                          ) : p.rejectionNote ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2.5 py-0.5 text-[11px] font-semibold text-red-800 dark:bg-red-900/30 dark:text-red-300">
                              <ShieldX className="size-3" aria-hidden /> Rejected
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
                              <Clock className="size-3" aria-hidden /> Pending
                            </span>
                          )}
                          {/* Cashfree vendor PREPARATION — RegisterDesk's own review state,
                              shown separately from the payout verification above because
                              they are different judgements. The wording says "reviewed",
                              never "approved": Cashfree has not been contacted. */}
                          <span className="mt-1 block text-[11px] text-muted-foreground">
                            Cashfree:{' '}
                            <span className="font-medium text-foreground">
                              {p.vendorStatus === 'locally_reviewed'  ? 'reviewed locally'
                                : p.vendorStatus === 'changes_requested' ? 'changes requested'
                                : p.vendorStatus === 'profile_submitted' ? 'awaiting review'
                                : 'not started'}
                            </span>
                            {p.hasCashfreeVendor
                              ? <span className="ml-1">· vendor created</span>
                              : <span className="ml-1">· no vendor yet</span>}
                          </span>
                        </td>
                        <td className="px-4 py-3.5">
                          <div className="flex items-center gap-2">
                            {!p.isVerified && (
                              <button
                                onClick={() => setVerifyModal(p)}
                                className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700"
                              >
                                <ShieldCheck className="size-3" aria-hidden /> Verify
                              </button>
                            )}
                            <button
                              onClick={() => setRejectModal(p)}
                              className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground"
                            >
                              <ShieldX className="size-3" aria-hidden /> Reject
                            </button>
                          </div>
                          {p.rejectionNote && (
                            <p className="mt-1 text-[11.5px] text-muted-foreground line-clamp-1" title={p.rejectionNote}>
                              Note: {p.rejectionNote}
                            </p>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {payoutProfilesTotal > 20 && (
                <div className="flex items-center justify-between text-[13px]">
                  <span className="text-muted-foreground">
                    Showing {(payoutProfilesPage - 1) * 20 + 1}–{Math.min(payoutProfilesPage * 20, payoutProfilesTotal)} of {payoutProfilesTotal}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      disabled={payoutProfilesPage <= 1 || payoutProfilesLoading}
                      onClick={() => {
                        const p = payoutProfilesPage - 1
                        setPayoutProfilesPage(p)
                        void fetchPayoutProfiles(p, payoutProfilesFilter)
                      }}
                      className="rounded-lg border border-border bg-card px-3 py-1.5 font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      Previous
                    </button>
                    <button
                      disabled={!payoutProfilesHasNext || payoutProfilesLoading}
                      onClick={() => {
                        const p = payoutProfilesPage + 1
                        setPayoutProfilesPage(p)
                        void fetchPayoutProfiles(p, payoutProfilesFilter)
                      }}
                      className="rounded-lg border border-border bg-card px-3 py-1.5 font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════════════════════ */}
      {/* FAILED REFUNDS TAB                                                   */}
      {/* ══════════════════════════════════════════════════════════════════════ */}
      {activeTab === 'failed-refunds' && (
        <div className="space-y-4">
          {failedRefundsEvent && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3 text-[13px]">
              <p className="min-w-0 break-words text-foreground">Showing one event only: <span className="font-mono">{failedRefundsEvent}</span></p>
              <button type="button" onClick={clearFailedRefundsEvent} className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted">Show all events</button>
            </div>
          )}

          {/* F-01 follow-up — every outstanding settlement hold, whatever the filter below. */}
          {settlementHolds.length > 0 && (
            <section aria-labelledby="settlement-holds-heading" className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/60 p-4 dark:border-amber-800 dark:bg-amber-900/10">
              <div>
                <h3 id="settlement-holds-heading" className="text-[14px] font-semibold text-amber-900 dark:text-amber-200">
                  Captured payments awaiting settlement review ({shownHoldCount})
                </h3>
                <p className="mt-0.5 text-[12.5px] text-amber-800 dark:text-amber-300">
                  The payment was captured, but its registration was refused, so no registration exists. Nothing was refunded.
                  Approve a refund, or resolve the hold once its outcome is verified.
                </p>
              </div>
              <div className="overflow-x-auto rounded-lg border border-border bg-card">
                <table className="w-full min-w-[820px] text-left text-[13px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Created</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Order ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Payment ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Event</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Attendee</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Amount</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Reason</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {settlementHolds.map(h => {
                      const busy = frProcessing === h.id
                      return (
                        <tr key={h.id}>
                          <td className="px-3 py-3 text-[12px] text-muted-foreground">{fmtDate(h.createdAt)}</td>
                          <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{h.orderId}</td>
                          <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{h.paymentId}</td>
                          <td className="px-3 py-3 text-[12.5px] text-muted-foreground">{h.eventSlug}</td>
                          <td className="px-3 py-3 text-[12.5px] text-foreground">{h.attendeeEmail}</td>
                          <td className="px-3 py-3 font-semibold tabular-nums text-foreground">{paise(h.amountPaise)}</td>
                          <td className="px-3 py-3 text-[12px] text-muted-foreground"><span className="line-clamp-2" title={h.reason}>{h.reason}</span></td>
                          <td className="px-3 py-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                disabled={busy}
                                onClick={() => void runReview(h.id, 'approve_refund')}
                                className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                              >
                                <RotateCcw className="size-3" aria-hidden /> Approve refund
                              </button>
                              <button
                                disabled={busy}
                                onClick={() => void runReview(h.id, 'resolve')}
                                className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                              >
                                <CheckCircle2 className="size-3" aria-hidden /> Resolve
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {shownHoldCount > settlementHolds.length && (
                <p className="text-[12px] text-amber-800 dark:text-amber-300">
                  Showing the oldest {settlementHolds.length}. The Review filter below lists every one.
                </p>
              )}
            </section>
          )}

          {/* F-01 follow-up — captured payments with no registration and no hold, handed to a Super Admin by the late
              recovery pass. Read-only: nothing here settles, holds or refunds (no resolution workflow exists yet). */}
          {strandedReviews.length > 0 && (
            <section aria-labelledby="stranded-reviews-heading" className="space-y-3 rounded-xl border border-red-200 bg-red-50/60 p-4 dark:border-red-800 dark:bg-red-900/10">
              <div>
                <h3 id="stranded-reviews-heading" className="text-[14px] font-semibold text-red-900 dark:text-red-200">
                  Captured payments needing review ({strandedReviews.length}{strandedCursor ? '+' : ''})
                </h3>
                <p className="mt-0.5 text-[12.5px] text-red-800 dark:text-red-300">
                  The payment was captured, but no registration exists and no hold was created. Automatic recovery stopped:
                  the event or its lifecycle blocks it, the gateway no longer shows the capture, or the payment record is missing.
                  Nothing was settled or refunded.
                </p>
              </div>
              <div className="overflow-x-auto rounded-lg border border-border bg-card">
                <table className="w-full min-w-[760px] text-left text-[13px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Detected</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Order ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Payment ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Event</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Organizer</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Amount</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Why</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {strandedReviews.map(r => (
                      <tr key={r.orderId}>
                        <td className="px-3 py-3 text-[12px] text-muted-foreground">{fmtDate(r.detectedAt)}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{r.orderId}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{r.paymentId ?? '—'}</td>
                        <td className="px-3 py-3 text-[12.5px] text-muted-foreground">{r.eventName || r.eventSlug}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-muted-foreground">{r.organizerUid}</td>
                        <td className="px-3 py-3 font-semibold tabular-nums text-foreground">{paise(r.amountPaise)}</td>
                        <td className="px-3 py-3 text-[12px] text-muted-foreground">{r.reviewReason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {strandedCursor && (
                <button disabled={reviewLoading === 'stranded'} onClick={() => void loadMoreReviews('stranded')} className="rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground hover:bg-muted disabled:opacity-50">
                  {reviewLoading === 'stranded' ? 'Loading…' : 'Load more'}
                </button>
              )}
            </section>
          )}

          {/* F-01 follow-up — deferred credits refused because the registration was deleted with its event, and the payment
              is not conclusively refunded. Read-only: nothing is credited, released or refunded from here. */}
          {refusedReviews.length > 0 && (
            <section aria-labelledby="refused-reviews-heading" className="space-y-3 rounded-xl border border-red-200 bg-red-50/60 p-4 dark:border-red-800 dark:bg-red-900/10">
              <div>
                <h3 id="refused-reviews-heading" className="text-[14px] font-semibold text-red-900 dark:text-red-200">
                  Credits refused after event deletion ({refusedReviews.length}{refusedCursor ? '+' : ''})
                </h3>
                <p className="mt-0.5 text-[12.5px] text-red-800 dark:text-red-300">
                  The organizer was never credited because the registration was deleted with its event, and the payment is not
                  conclusively refunded. Nothing was credited, released or refunded.
                </p>
              </div>
              <div className="overflow-x-auto rounded-lg border border-border bg-card">
                <table className="w-full min-w-[760px] text-left text-[13px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Escalated</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Registration ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Order ID</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Event</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Organizer</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Amount</th>
                      <th className="px-3 py-2.5 font-semibold text-muted-foreground">Why</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {refusedReviews.map(r => (
                      <tr key={r.registrationId}>
                        <td className="px-3 py-3 text-[12px] text-muted-foreground">{fmtDate(r.escalatedAt)}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{r.registrationId}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-foreground">{r.orderId}</td>
                        <td className="px-3 py-3 text-[12.5px] text-muted-foreground">{r.eventSlug}</td>
                        <td className="px-3 py-3 font-mono text-[11.5px] text-muted-foreground">{r.organizerUid}</td>
                        <td className="px-3 py-3 font-semibold tabular-nums text-foreground">{paise(r.amountPaise)}</td>
                        <td className="px-3 py-3 text-[12px] text-muted-foreground">{r.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {refusedCursor && (
                <button disabled={reviewLoading === 'refused'} onClick={() => void loadMoreReviews('refused')} className="rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground hover:bg-muted disabled:opacity-50">
                  {reviewLoading === 'refused' ? 'Loading…' : 'Load more'}
                </button>
              )}
            </section>
          )}

          {/* Filter pills + refresh */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-2">
              {/* PL-A8 · P3-7 — 'retrying': a retry whose gateway outcome is not yet known (the server refuses a second retry);
                  it was reachable only under All */}
              {(['open', 'review', 'retrying', 'retried', 'resolved', 'ignored', 'all'] as const).map(f => (
                <button
                  key={f}
                  onClick={() => {
                    setFailedRefundsFilter(f)
                    setFailedRefundsPage(1)
                    setFailedRefundsLoaded(false)
                    void fetchFailedRefunds(1, f)
                  }}
                  className={cn(
                    'rounded-full px-3.5 py-1 text-[12.5px] font-medium capitalize transition-colors',
                    failedRefundsFilter === f
                      ? 'bg-primary text-primary-foreground'
                      : 'border border-border bg-card text-muted-foreground hover:text-foreground',
                  )}
                >
                  {f === 'all' ? 'All' : f.charAt(0).toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
            <button
              onClick={() => { setFailedRefundsLoaded(false); void fetchFailedRefunds(failedRefundsPage, failedRefundsFilter) }}
              disabled={failedRefundsLoading}
              className="flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              <RefreshCw className={cn('size-3', failedRefundsLoading && 'animate-spin')} aria-hidden />
              Refresh
            </button>
          </div>

          {failedRefundsLoading && !failedRefundsLoaded ? (
            <div className="space-y-2">
              {[...Array(5)].map((_, i) => (
                <div key={i} className="h-[72px] animate-pulse rounded-xl bg-muted" />
              ))}
            </div>
          ) : failedRefundsError ? (
            <div role="alert" className="flex flex-col items-center justify-center gap-2 rounded-xl border border-destructive/30 bg-destructive/[0.04] py-10 text-center">
              <p className="text-[13.5px] font-medium text-destructive">Failed refunds could not be loaded ({failedRefundsError}). This is an error — not &ldquo;no open failed refunds&rdquo;.</p>
              <button type="button" onClick={() => void fetchFailedRefunds()} className="rounded-md border border-border px-3 py-1.5 text-[12.5px] font-medium hover:bg-muted">Retry</button>
            </div>
          ) : failedRefunds.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border py-14 text-center">
              <CheckCircle2 className="mb-3 size-8 text-emerald-500" aria-hidden />
              <p className="text-[14px] font-medium text-foreground">
                {failedRefundsFilter === 'open' ? 'No open failed refunds' : failedRefundsFilter === 'all' ? 'No failed refunds or held payments' : `No ${failedRefundsFilter} records`}
              </p>
              <p className="mt-1 text-[13px] text-muted-foreground">
                {failedRefundsFilter === 'open' ? 'All refund failures have been addressed.' : failedRefundsEvent ? 'Nothing to show for this event and filter.' : 'Nothing to show for this filter.'}
              </p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto rounded-xl border border-border bg-card shadow-sm">
                <table className="w-full min-w-[720px] text-left text-[13.5px]">
                  <thead className="border-b border-border bg-muted/40">
                    <tr>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Created</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Attendee</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground md:table-cell">Event</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Amount</th>
                      <th className="hidden px-4 py-3 font-semibold text-muted-foreground lg:table-cell">Reason</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Status</th>
                      <th className="px-4 py-3 font-semibold text-muted-foreground">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {failedRefunds.map(fr => {
                      const busy = frProcessing === fr.id
                      return (
                        <tr key={fr.id} className="transition-colors hover:bg-muted/30">
                          <td className="px-4 py-3.5 text-[12px] text-muted-foreground">
                            {fmtDate(fr.createdAt)}
                          </td>
                          <td className="px-4 py-3.5">
                            <p className="text-[13px] text-foreground">{fr.attendeeEmail}</p>
                            <p className="font-mono text-[11px] text-muted-foreground">{fr.paymentId}</p>
                            {fr.orderId && <p className="font-mono text-[11px] text-muted-foreground" title="Order ID">{fr.orderId}</p>}
                          </td>
                          <td className="hidden px-4 py-3.5 text-[13px] text-muted-foreground md:table-cell">
                            {fr.eventSlug}
                          </td>
                          <td className="px-4 py-3.5 font-semibold text-foreground">{paise(fr.amountPaise)}</td>
                          <td className="hidden px-4 py-3.5 text-[12.5px] text-muted-foreground lg:table-cell">
                            <span className="line-clamp-2" title={fr.reason}>{fr.reason}</span>
                          </td>
                          <td className="px-4 py-3.5">
                            <StatusBadge status={fr.status} />
                            {/* RD-PAY-DUP-HOLD — say plainly that this money was NOT refunded,
                                so a hold is never mistaken for a refund that merely failed. */}
                            {fr.kind === 'duplicate_hold' && (
                              <p className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                                Duplicate hold · not refunded
                              </p>
                            )}
                            {/* F-01 follow-up — a refused settlement: captured, no registration, never a failed refund */}
                            {fr.kind === 'settlement_hold' && (
                              <p className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-400">
                                Settlement hold · {fr.status === 'review' ? 'not refunded' : 'approved for refund'}
                              </p>
                            )}
                          </td>
                          <td className="px-4 py-3.5">
                            {fr.status === 'open' && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  disabled={busy}
                                  onClick={() => setRetryModal(fr)}
                                  className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                >
                                  <RotateCcw className="size-3" aria-hidden /> Retry
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => void runFrAction(fr.id, 'resolved')}
                                  className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                                >
                                  <CheckCircle2 className="size-3" aria-hidden /> Resolve
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => void runFrAction(fr.id, 'ignored')}
                                  className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:text-foreground disabled:opacity-50"
                                >
                                  <X className="size-3" aria-hidden /> Ignore
                                </button>
                              </div>
                            )}
                            {fr.status === 'review' && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  disabled={busy}
                                  onClick={() => void runReview(fr.id, 'approve_refund')}
                                  className="flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-[12px] font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
                                >
                                  <RotateCcw className="size-3" aria-hidden /> Approve refund
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => void runReview(fr.id, 'resolve')}
                                  className="flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1.5 text-[12px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                                >
                                  <CheckCircle2 className="size-3" aria-hidden /> Resolve
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              {failedRefundsTotal > 20 && (
                <div className="flex items-center justify-between text-[13px]">
                  <span className="text-muted-foreground">
                    Showing {(failedRefundsPage - 1) * 20 + 1}–{Math.min(failedRefundsPage * 20, failedRefundsTotal)} of {failedRefundsTotal}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      disabled={failedRefundsPage <= 1 || failedRefundsLoading}
                      onClick={() => {
                        const p = failedRefundsPage - 1
                        setFailedRefundsPage(p)
                        void fetchFailedRefunds(p, failedRefundsFilter)
                      }}
                      className="rounded-lg border border-border bg-card px-3 py-1.5 font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      Previous
                    </button>
                    <button
                      disabled={failedRefundsPage * 20 >= failedRefundsTotal || failedRefundsLoading}
                      onClick={() => {
                        const p = failedRefundsPage + 1
                        setFailedRefundsPage(p)
                        void fetchFailedRefunds(p, failedRefundsFilter)
                      }}
                      className="rounded-lg border border-border bg-card px-3 py-1.5 font-medium text-foreground shadow-sm transition-colors hover:bg-muted disabled:opacity-50"
                    >
                      Next
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* ── M1.2 · changed-destination transfer exception ── */}
      {exceptionModal && (
        <TransferExceptionModal
          settlement={exceptionModal}
          onClose={() => setExceptionModal(null)}
          onSubmit={async input => {
            const s = exceptionModal
            await runReviewAction(s.id, 'transfer_exception_initiate', input.reason.trim(), {
              utrNumber: input.utrNumber,
              evidence: {
                originalDestination: { verifiedVersion: s.destination?.verifiedVersion, label: s.destination?.label ?? null },
                transfer: { source: input.source, reference: input.reference.trim(), observation: 'transfer_completed' },
              },
            })
            setExceptionModal(null)
          }}
        />
      )}

      {/* ── Mark Paid modal ── */}
      {markPaidModal && (
        <MarkPaidModal
          settlement={markPaidModal}
          mode={markPaidMode}
          onClose={() => setMarkPaidModal(null)}
          onConfirm={async (proof, note) => {
            // RD-SETTLE-PAY-01 — a refusal stays IN the form (the typed UTR and notes are kept) instead of closing it.
            const failure = markPaidMode === 'transfer'
              ? await runReviewAction(markPaidModal.id, 'record_transfer', note, { ...proof }, true)
              : await runAction(markPaidModal.id, 'paid', note, proof, true)
            if (failure) throw new Error(failure)
          }}
        />
      )}

      {/* ── Release Funds confirmation modal ── */}
      {releaseModal && releasePreview && (
        <ReleaseFundsModal
          preview={releasePreview}
          onClose={() => setReleaseModal(false)}
          onConfirm={runRelease}
        />
      )}

      {/* ── Verify Payout Profile modal ── */}
      {verifyModal && (
        <VerifyProfileModal
          profile={verifyModal}
          onClose={() => setVerifyModal(null)}
          onConfirm={async () => {
            const reason = (await prompt({ title: 'Reason required', message: 'Reason for verifying this payout destination:', required: true }))?.trim()
            if (!reason) throw new Error('A reason is required to verify.')
            await runPayoutAction(verifyModal.uid, 'verify', reason, verifyModal.updatedAt)
          }}
        />
      )}

      {/* ── Reject Payout Profile modal ── */}
      {rejectModal && (
        <RejectProfileModal
          profile={rejectModal}
          onClose={() => setRejectModal(null)}
          onConfirm={(note) => runPayoutAction(rejectModal.uid, 'reject', note, rejectModal.updatedAt)}
        />
      )}

      {/* ── Retry Refund modal ── */}
      {retryModal && (
        <RetryRefundModal
          refund={retryModal}
          onClose={() => setRetryModal(null)}
          onConfirm={() => runRetry(retryModal)}
        />
      )}
    </div>
  )
}
