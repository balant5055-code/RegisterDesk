// Who may receive a certificate. PURE, client-safe — the ONE rule behind every path that issues one (single issue, bulk
// jobs, a replacement, the capacity pre-check) and behind the read-only review the organizer sees before generating.

import { PLACEHOLDERS } from './placeholders'

export type CertificateExclusion =
  | 'cancelled' | 'rejected' | 'refunded' | 'waitlisted' | 'payment_pending' | 'awaiting_approval' | 'not_confirmed'

export const CERTIFICATE_EXCLUSION_REASONS: Readonly<Record<CertificateExclusion, string>> = {
  cancelled:         'The registration is cancelled.',
  rejected:          'The registration was not approved.',
  refunded:          'The payment was refunded.',
  waitlisted:        'On the waitlist — not a confirmed participant.',
  payment_pending:   'The payment is still pending.',
  awaiting_approval: 'The registration is waiting for approval.',
  not_confirmed:     'The registration is not confirmed.',
}

/**
 * Why this registration may not receive a certificate, or null when it may. A refund leaves `status` at 'confirmed', so
 * the payment is looked at separately. A refund still in progress, or a partial one, keeps the registration valid —
 * exactly as it does at the entry gate.
 */
export function certificateExclusion(reg: { status?: unknown; paymentStatus?: unknown } | null | undefined): CertificateExclusion | null {
  if (reg?.status === 'cancelled')        return 'cancelled'
  if (reg?.status === 'rejected')         return 'rejected'
  if (reg?.paymentStatus === 'refunded')  return 'refunded'
  if (reg?.status === 'waitlisted')       return 'waitlisted'
  if (reg?.paymentStatus === 'pending')   return 'payment_pending'
  if (reg?.status === 'pending')          return 'awaiting_approval'
  return reg?.status === 'confirmed' ? null : 'not_confirmed'
}

/** The payment states of a CONFIRMED registration that still exclude it. Used where registrations are counted, not read. */
export const EXCLUDING_PAYMENT_STATUSES = ['refunded', 'pending'] as const

export const EVENT_CANCELLED_CODE = 'EVENT_CANCELLED'
export const EVENT_CANCELLED_MESSAGE =
  'This event is cancelled, so new certificates can’t be generated for it. Certificates already issued are not affected.'

export const DESIGN_NOT_APPROVED_CODE = 'DESIGN_NOT_APPROVED'
export const DESIGN_NOT_APPROVED_MESSAGE =
  'The certificate design changed after you approved it. Look at the preview again and approve the current design.'
/** The same refusal for a design replacement: the design was never approved, or is not the one that was. */
export const REPLACEMENT_NOT_REVIEWED_MESSAGE = 'Preview and approve the design before replacing a certificate. Nothing was replaced.'
export const REPLACEMENT_DESIGN_CHANGED_MESSAGE =
  'The certificate design changed after you opened it here, so nothing was replaced. Review and approve the new version, then try again.'

// ─── The review shown before generation ──────────────────────────────────────────────────────

export type ReviewGroup =
  | 'eligible' | 'already_issued' | 'revoked' | 'not_checked_in' | 'team_incomplete' | CertificateExclusion

export const REVIEW_GROUPS: readonly { id: ReviewGroup; label: string; hint: string }[] = [
  { id: 'eligible',          label: 'Will get a new certificate', hint: 'Each one uses one credit.' },
  { id: 'already_issued',    label: 'Already issued',             hint: 'Kept as it is. No credit is used.' },
  { id: 'revoked',           label: 'Certificate revoked',        hint: 'Stays revoked and no credit is used. Restore it in Recipients if it should be valid.' },
  { id: 'payment_pending',   label: 'Payment pending',            hint: CERTIFICATE_EXCLUSION_REASONS.payment_pending },
  { id: 'cancelled',         label: 'Cancelled',                  hint: CERTIFICATE_EXCLUSION_REASONS.cancelled },
  { id: 'rejected',          label: 'Rejected',                   hint: CERTIFICATE_EXCLUSION_REASONS.rejected },
  { id: 'refunded',          label: 'Refunded',                   hint: CERTIFICATE_EXCLUSION_REASONS.refunded },
  { id: 'waitlisted',        label: 'Waitlisted',                 hint: CERTIFICATE_EXCLUSION_REASONS.waitlisted },
  { id: 'awaiting_approval', label: 'Awaiting approval',          hint: CERTIFICATE_EXCLUSION_REASONS.awaiting_approval },
  { id: 'not_checked_in',    label: 'Not checked in',             hint: 'Only checked-in participants are included in this run.' },
  { id: 'team_incomplete',   label: 'Team without members',       hint: 'No active team member qualifies for a certificate.' },
  { id: 'not_confirmed',     label: 'Other',                      hint: CERTIFICATE_EXCLUSION_REASONS.not_confirmed },
]
export const isReviewGroup = (v: unknown): v is ReviewGroup => REVIEW_GROUPS.some(g => g.id === v)

// ─── Corrections ─────────────────────────────────────────────────────────────────────────────

export interface DetailChange { key: string; label: string; from: string; to: string }

/** Printed on every certificate from its own record; different by definition, so never "a correction". */
const OWN_VALUES = new Set(['certificateId', 'issueDate', 'registrationId'])

/**
 * What a replacement would print differently: the saved details of the issued certificate against the details as they are
 * now. A value that is empty now is not a correction — the issued value is kept (`merged`).
 */
export function correctedDetails(
  issued: Readonly<Record<string, unknown>>, now: Readonly<Record<string, unknown>>,
): { changes: DetailChange[]; merged: Record<string, string> } {
  const changes: DetailChange[] = []
  const merged: Record<string, string> = {}
  for (const p of PLACEHOLDERS) {
    if (OWN_VALUES.has(p.key)) continue
    const from = String(issued[p.key] ?? '').trim()
    const to   = String(now[p.key] ?? '').trim()
    merged[p.key] = to || from
    if (to && to !== from) changes.push({ key: p.key, label: p.label, from, to })
  }
  return { changes, merged }
}
