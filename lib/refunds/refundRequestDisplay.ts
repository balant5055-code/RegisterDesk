// P1 · organizer refund request presentation. PURE — no Firebase, no React.
//
// ONE vocabulary for the request lifecycle, shared by the organizer's registration drawer and the Super Admin
// Refund Requests section, so the two dashboards can never describe the same request differently.

import type { RefundRequestStatus } from '@/lib/refunds/refundRequests'

export const REFUND_REQUEST_STATUS_LABEL: Record<RefundRequestStatus, string> = {
  pending_review: 'Pending review',
  approved:       'Approved',
  processing:     'Refund processing',
  processed:      'Refunded',
  rejected:       'Rejected',
  failed:         'Failed',
}

/** What the status means, in the organizer's words. */
export const REFUND_REQUEST_STATUS_HINT: Record<RefundRequestStatus, string> = {
  pending_review: 'Waiting for RegisterDesk to review the request.',
  approved:       'Approved — the refund is being sent to the payment gateway.',
  processing:     'The gateway accepted the refund; it completes when the gateway confirms it.',
  processed:      'The gateway confirmed the refund to the attendee.',
  rejected:       'The request was declined. No money moved.',
  failed:         'The refund did not go through. No money moved.',
}

export type RefundRequestTone = 'pending' | 'progress' | 'success' | 'neutral' | 'danger'
export const REFUND_REQUEST_STATUS_TONE: Record<RefundRequestStatus, RefundRequestTone> = {
  pending_review: 'pending', approved: 'progress', processing: 'progress', processed: 'success', rejected: 'neutral', failed: 'danger',
}

export const REFUND_REQUEST_TONE_CLS: Record<RefundRequestTone, string> = {
  pending:  'border-amber-200 bg-amber-50 text-amber-800',
  progress: 'border-sky-200 bg-sky-50 text-sky-800',
  success:  'border-emerald-200 bg-emerald-50 text-emerald-800',
  neutral:  'border-border bg-muted/40 text-muted-foreground',
  danger:   'border-red-200 bg-red-50 text-red-700',
}

export function refundRequestStatusLabel(s: string): string {
  return REFUND_REQUEST_STATUS_LABEL[s as RefundRequestStatus] ?? s
}
export function refundRequestToneCls(s: string): string {
  return REFUND_REQUEST_TONE_CLS[REFUND_REQUEST_STATUS_TONE[s as RefundRequestStatus] ?? 'neutral']
}

/** Paise → "₹1,234.50" (always two decimals: a refund amount is exact). */
export function formatRefundPaise(paise: number): string {
  const neg = paise < 0
  const abs = Math.abs(Math.trunc(paise))
  const rupees = Math.floor(abs / 100).toLocaleString('en-IN')
  return `${neg ? '−' : ''}₹${rupees}.${String(abs % 100).padStart(2, '0')}`
}

/**
 * "1,234.5" / "₹1234.50" / "1234" → paise as an exact integer, or null. Never goes through a float: at most two
 * decimals, digits only. The server re-validates; this only shapes the request.
 */
export function parseRupeesToPaise(input: string): number | null {
  const s = input.replace(/[₹,\s]/g, '')
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return null
  const paise = Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
  return Number.isSafeInteger(paise) ? paise : null
}

/** Paise → the plain editable rupee string ("1234.50"). */
export function paiseToRupeeInput(paise: number): string {
  return `${Math.floor(paise / 100)}.${String(paise % 100).padStart(2, '0')}`
}
