// P2.1F · Payout Management — the PURE rules: the payout lifecycle as the records hold it, the amounts at each stage,
// the reconciliation exceptions, reference masking, parameters and the queue's query shapes. No Admin SDK.
//
// THE LIFECYCLE (settlementRequests.status — there is no other payout state):
//   pending  — requested by the organizer; reserved inside the wallet's available balance (inTransitPaise) when
//              `reserved === true` (an open payout review releases it: reserved false)
//   approved — approved by a Super Admin, AWAITING a transfer RegisterDesk does not make (bank transfers happen
//              outside RegisterDesk) — the nearest thing to "processing"; NOT paid
//   paid     — a Super Admin RECORDED the transfer: a unique bank reference (UTR, reserved in payoutTransferReferences),
//              an explicit "transfer completed" confirmation, and the wallet debited in the same transaction. It is an
//              attestation — RegisterDesk never verifies the transfer with a bank.
//   rejected — declined / cancelled; the reservation released. An approved payout whose bank transfer FAILED is
//              rejected with confirmNoTransfer — there is NO separate "failed" state, so "failed" is never inferred.
// UNRESOLVED (on a pending / approved request): payoutReview.status 'open' (a refund left it unbacked; reservation
//   released) · transferException.status 'pending_approval' (a completed transfer to a changed destination awaiting a
//   Super Admin decision — PL-A5B: may be the Super Admin who initiated it).
// A payout is organizer-level: it is paid from the wallet balance and never linked to individual payments.

export const PAYOUT_STATUSES = ['pending', 'approved', 'paid', 'rejected'] as const
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number]

export const STATUS_LABEL: Record<PayoutStatus | 'unknown', string> = {
  pending: 'Requested — awaiting approval', approved: 'Approved — awaiting transfer confirmation', paid: 'Paid — transfer recorded',
  rejected: 'Rejected / cancelled', unknown: 'Unrecognised status',
}

/** An approval older than this without a recorded transfer is reported as stale. */
export const STALE_APPROVAL_DAYS = 7
const DAY = 86_400_000

type Doc = Record<string, unknown>
const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {})
export const intOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)
const ms = (v: unknown): number | null => { const t = v as { toMillis?: () => number } | null; return t && typeof t.toMillis === 'function' ? t.toMillis() : null }

/** What is wrong with a stored amount (null = a usable amount: a positive whole number of paise). */
export type AmountDefect = 'missing' | 'null' | 'text' | 'not_a_number' | 'not_finite' | 'fractional' | 'not_positive'
export function amountDefect(v: unknown): AmountDefect | null {
  if (v === undefined) return 'missing'
  if (v === null) return 'null'
  if (typeof v === 'string') return 'text'
  if (typeof v !== 'number' || Number.isNaN(v)) return 'not_a_number'
  if (!Number.isFinite(v)) return 'not_finite'
  if (!Number.isInteger(v) || !Number.isSafeInteger(v)) return 'fractional'
  return v <= 0 ? 'not_positive' : null
}
export const AMOUNT_DEFECT_LABEL: Record<AmountDefect, string> = {
  missing: 'missing', null: 'null', text: 'stored as text', not_a_number: 'not a number', not_finite: 'not a finite number',
  fractional: 'not a whole number of paise', not_positive: 'zero or negative',
}

export const statusOf = (d: Doc): PayoutStatus | 'unknown' => ((PAYOUT_STATUSES as readonly unknown[]).includes(d.status) ? d.status as PayoutStatus : 'unknown')

export interface PayoutAmounts {
  /** settlementRequests.amountPaise (null when missing / not whole paise) */
  requestedPaise: number | null
  /** held in the wallet's inTransitPaise for this request now (reserved === true on a pending / approved request) */
  reservedPaise: number | null
  /** taken from the wallet's available balance when it was recorded paid; null when only the audit row records it */
  debitedPaise: number | null
  debitedSource: 'request' | 'audit_only' | 'not_debited'
  /** recorded paid (an attested transfer); 0 for any other status */
  confirmedPaidPaise: number | null
  /** the part of a paid amount the wallet could not cover — recorded as a payout_shortfall clawback */
  shortfallPaise: number | null
}

/** PURE — the amounts at each stage, from the request alone. */
export function payoutAmounts(d: Doc): PayoutAmounts {
  const amt = intOrNull(d.amountPaise)
  const status = statusOf(d)
  const open = status === 'pending' || status === 'approved'
  const review = rec(d.payoutReview), exc = rec(d.transferException)
  const shortfall = review.shortfallPaise === undefined ? null : intOrNull(review.shortfallPaise)
  let debited: number | null = 0, source: PayoutAmounts['debitedSource'] = 'not_debited'
  if (status === 'paid') {
    if (amt === null) { debited = null; source = 'request' }
    else if (shortfall !== null) { debited = amt - shortfall; source = 'request' }           // a review resolved by a recorded transfer
    else if (exc.status === 'approved') { debited = null; source = 'audit_only' }            // the exception path records any shortfall in its audit row only
    else { debited = amt; source = 'request' }                                               // the standard path debits the whole amount
  }
  return {
    requestedPaise: amt,
    reservedPaise: amt === null ? null : open && d.reserved === true ? amt : 0,
    debitedPaise: debited, debitedSource: source,
    confirmedPaidPaise: status === 'paid' ? amt : 0,
    shortfallPaise: shortfall,
  }
}

export type Unresolved = 'review_open' | 'exception_pending' | 'stale_approval'

/** PURE — what is unresolved on a request now. */
export function unresolvedOf(d: Doc, nowMs: number): Unresolved[] {
  const status = statusOf(d)
  if (status !== 'pending' && status !== 'approved') return []
  const u: Unresolved[] = []
  if (rec(d.payoutReview).status === 'open') u.push('review_open')
  if (rec(d.transferException).status === 'pending_approval') u.push('exception_pending')
  const approvedAt = ms(d.approvedAt)
  if (status === 'approved' && approvedAt !== null && nowMs - approvedAt > STALE_APPROVAL_DAYS * DAY && !u.length) u.push('stale_approval')
  return u
}
export const UNRESOLVED_LABEL: Record<Unresolved, string> = {
  review_open: 'On hold for review — a refund left it unbacked', exception_pending: 'Transfer exception awaiting Super Admin approval',
  stale_approval: `Approved more than ${STALE_APPROVAL_DAYS} days ago — no transfer recorded`,
}

/** PURE — a transfer reference shown safely: the first 2 and last 4 characters. */
export function maskReference(v: unknown): string | null {
  if (typeof v !== 'string' || !v.trim()) return null
  const s = v.trim()
  return s.length <= 6 ? `${'•'.repeat(Math.max(0, s.length - 2))}${s.slice(-2)}` : `${s.slice(0, 2)}${'•'.repeat(Math.min(8, s.length - 6))}${s.slice(-4)}`
}

// ─── reconciliation exceptions (read-only — never repaired here) ─────────────────────────────────────────────────

export type ExceptionKind =
  | 'paid_without_reference' | 'paid_reference_invalid' | 'paid_reference_unreserved' | 'duplicate_reference'
  | 'paid_without_confirmation' | 'malformed_amount' | 'paid_without_date'
  | 'settled_below_paid' | 'settled_above_paid' | 'reserved_above_open' | 'open_above_reserved'
  | 'review_open' | 'exception_pending' | 'stale_approval' | 'unreserved_open_request'
export type Severity = 'high' | 'medium' | 'low'

export const EXCEPTION_DEFS: Record<ExceptionKind, { label: string; severity: Severity; source: string }> = {
  paid_without_reference:   { severity: 'high',   label: 'Paid with no bank reference (UTR)', source: 'settlementRequests status paid, utrNumber missing' },
  paid_reference_invalid:   { severity: 'high',   label: 'Paid with a bank reference that is not a recordable UTR', source: 'settlementRequests utrNumber (6–40 letters / digits)' },
  paid_reference_unreserved:{ severity: 'medium', label: 'Paid, but its reference is not reserved to it', source: 'payoutTransferReferences/{UTR} missing or naming another payout' },
  duplicate_reference:      { severity: 'high',   label: 'The same bank reference on more than one paid payout', source: 'settlementRequests status paid, canonical utrNumber' },
  paid_without_confirmation:{ severity: 'medium', label: 'Paid without a recorded "transfer completed" confirmation', source: 'adminAuditLogs settlement.paid metadata (confirmTransferCompleted)' },
  malformed_amount:         { severity: 'high',   label: 'Amount missing, not a number or not whole paise (data quality)', source: 'settlementRequests amountPaise (paid, open and rejected requests; on a rejected request no money moved — low severity, no liability implied)' },
  paid_without_date:        { severity: 'low',    label: 'Paid with no paid date', source: 'settlementRequests paidAt' },
  settled_below_paid:       { severity: 'high',   label: 'Wallet settled total below the paid payouts (a paid payout without its wallet debit)', source: 'organizerRevenueWallets.settledPaise vs Σ settlementRequests paid' },
  settled_above_paid:       { severity: 'high',   label: 'Wallet settled total above the paid payouts (a wallet debit without a paid payout)', source: 'organizerRevenueWallets.settledPaise vs Σ settlementRequests paid' },
  reserved_above_open:      { severity: 'medium', label: 'More reserved in the wallet than its open payouts hold (funds still reserved after a payout closed)', source: 'organizerRevenueWallets.inTransitPaise vs Σ open reserved requests' },
  open_above_reserved:      { severity: 'medium', label: 'Open payouts hold more than the wallet reserves', source: 'organizerRevenueWallets.inTransitPaise vs Σ open reserved requests' },
  review_open:              { severity: 'high',   label: 'Payout on hold for review (a refund left it unbacked)', source: 'settlementRequests payoutReview.status open' },
  exception_pending:        { severity: 'high',   label: 'Transfer exception awaiting Super Admin approval', source: 'settlementRequests transferException.status pending_approval' },
  stale_approval:           { severity: 'medium', label: `Approved more than ${STALE_APPROVAL_DAYS} days ago with no transfer recorded`, source: 'settlementRequests status approved, approvedAt' },
  unreserved_open_request:  { severity: 'low',    label: 'Open payout without a reservation (a request from before reservations, or released by a review)', source: 'settlementRequests reserved' },
}

export interface PayoutException {
  kind: ExceptionKind
  severity: Severity
  /** the payout request, or the organizer for a wallet-level exception */
  subject: { type: 'payout' | 'organizer'; id: string }
  organizerUid: string | null
  /** amounts that support it (paise) */
  detail: Record<string, number | string | null>
}

/** PURE — exceptions on single requests (references, confirmation, amounts, unresolved states). */
export function requestExceptions(
  docs: ReadonlyArray<{ id: string; data: Doc }>, nowMs: number,
  refs: ReadonlyMap<string, { settlementId: string | null } | null>,     // canonical UTR → its reservation (null = missing)
  confirmations: ReadonlyMap<string, boolean | null>,                  // payout id → recorded confirmation (null = no audit row read)
  canonical: (raw: unknown) => string | null, recordable: (raw: unknown) => string | null,
): PayoutException[] {
  const out: PayoutException[] = []
  const byUtr = new Map<string, string[]>()
  for (const { id, data } of docs) {
    const org = typeof data.organizerUid === 'string' ? data.organizerUid : null
    const add = (kind: ExceptionKind, detail: PayoutException['detail'] = {}, severity: Severity = EXCEPTION_DEFS[kind].severity) => out.push({ kind, severity, subject: { type: 'payout', id }, organizerUid: org, detail })
    const st = statusOf(data)
    const defect = amountDefect(data.amountPaise)
    // a data-quality finding only: on a REJECTED request no money moved, so it is low severity and implies no debit or liability
    if (defect) add('malformed_amount', { status: st, field: 'amountPaise', defect: AMOUNT_DEFECT_LABEL[defect] }, st === 'rejected' ? 'low' : EXCEPTION_DEFS.malformed_amount.severity)
    if (st === 'rejected') continue
    if (st === 'paid') {
      const raw = data.utrNumber
      if (typeof raw !== 'string' || !raw.trim()) add('paid_without_reference')
      else if (!recordable(raw)) add('paid_reference_invalid', { reference: maskReference(raw) })
      else {
        const c = canonical(raw)!
        byUtr.set(c, [...(byUtr.get(c) ?? []), id])
        const r = refs.get(c)
        if (r !== undefined && (r === null || r.settlementId !== id)) add('paid_reference_unreserved', { reference: maskReference(raw), reservedFor: r?.settlementId ?? null })
      }
      if (ms(data.paidAt) === null) add('paid_without_date')
      if (confirmations.get(id) === false) add('paid_without_confirmation')
    }
    for (const u of unresolvedOf(data, nowMs)) add(u, { amountPaise: intOrNull(data.amountPaise) })
    if ((st === 'pending' || st === 'approved') && data.reserved !== true && rec(data.payoutReview).status !== 'open') add('unreserved_open_request', { amountPaise: intOrNull(data.amountPaise) })
  }
  for (const [utr, ids] of byUtr) if (ids.length > 1) {
    for (const id of ids) {
      const d = docs.find(x => x.id === id)!.data
      out.push({ kind: 'duplicate_reference', severity: 'high', subject: { type: 'payout', id }, organizerUid: typeof d.organizerUid === 'string' ? d.organizerUid : null, detail: { reference: maskReference(utr), payouts: ids.length } })
    }
  }
  return out
}

/**
 * PURE — the wallet-level checks for one organizer: settledPaise must equal Σ its paid payouts (mark-paid adds exactly
 * the amount); inTransitPaise must equal Σ its open reserved payouts (request: += amount; paid / reject / review: −=).
 * `null` inputs (not read, or capped) give no verdict.
 */
export function walletExceptions(org: string, wallet: { settledPaise: unknown; inTransitPaise: unknown } | null, paidSum: number | null, openReservedSum: number | null): PayoutException[] {
  if (!wallet) return []
  const out: PayoutException[] = []
  const settled = intOrNull(wallet.settledPaise), inTransit = intOrNull(wallet.inTransitPaise ?? 0)
  const add = (kind: ExceptionKind, detail: PayoutException['detail']) => out.push({ kind, severity: EXCEPTION_DEFS[kind].severity, subject: { type: 'organizer', id: org }, organizerUid: org, detail })
  if (settled !== null && paidSum !== null && settled !== paidSum) add(settled < paidSum ? 'settled_below_paid' : 'settled_above_paid', { walletSettledPaise: settled, paidPayoutsPaise: paidSum, differencePaise: settled - paidSum })
  if (inTransit !== null && openReservedSum !== null && inTransit !== openReservedSum) add(inTransit > openReservedSum ? 'reserved_above_open' : 'open_above_reserved', { walletReservedPaise: inTransit, openReservedPayoutsPaise: openReservedSum, differencePaise: inTransit - openReservedSum })
  return out
}

const SEV_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 }
export const sortExceptions = (xs: PayoutException[]) => [...xs].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.kind.localeCompare(b.kind) || a.subject.id.localeCompare(b.subject.id))

// ─── queue parameters and query shapes ───────────────────────────────────────────────────────────────────────────

export const PAGE_DEFAULT = 25
export const PAGE_MAX = 100
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/
const RUPEES_RE = /^\d{1,10}(\.\d{1,2})?$/
export function rupeesToPaise(text: string): number | null {
  const t = text.trim(); if (!RUPEES_RE.test(t)) return null
  const [r, p = ''] = t.split('.'); const v = Number(r) * 100 + Number((p + '00').slice(0, 2))
  return Number.isSafeInteger(v) ? v : null
}

export type QueueUnresolved = 'review' | 'exception'
export interface QueuePlan {
  organizerUid: string | null
  status: PayoutStatus | null
  unresolved: QueueUnresolved | null
  fromMs: number | null; toMs: number | null
  minPaise: number | null; maxPaise: number | null
  sortField: 'requestedAt' | 'amountPaise'
  cursor: string | null
  limit: number
}

/** PURE — the queue's filters; dateRange is resolved by the caller (IST, half-open). */
export function parseQueue(get: (k: string) => string | null, range: { fromMs: number | null; toMs: number | null }): { ok: true; plan: QueuePlan } | { ok: false; field: string; error: string } {
  const s = (k: string) => (get(k) ?? '').trim()
  const organizerUid = s('organizer') || null
  if (organizerUid && !/^[A-Za-z0-9_-]{1,128}$/.test(organizerUid)) return { ok: false, field: 'organizer', error: 'The organizer is not valid.' }
  const st = s('status') || null
  if (st && !(PAYOUT_STATUSES as readonly string[]).includes(st)) return { ok: false, field: 'status', error: `status must be one of: ${PAYOUT_STATUSES.join(', ')}.` }
  const un = s('unresolved') || null
  if (un && un !== 'review' && un !== 'exception') return { ok: false, field: 'unresolved', error: 'unresolved must be review or exception.' }
  if (un && st) return { ok: false, field: 'unresolved', error: 'Choose a status or an unresolved state, not both (an unresolved payout is pending or approved).' }
  const minRaw = s('min'), maxRaw = s('max')
  const minPaise = minRaw ? rupeesToPaise(minRaw) : null, maxPaise = maxRaw ? rupeesToPaise(maxRaw) : null
  if (minRaw && minPaise === null) return { ok: false, field: 'min', error: 'Minimum amount must be rupees with at most two decimals.' }
  if (maxRaw && maxPaise === null) return { ok: false, field: 'max', error: 'Maximum amount must be rupees with at most two decimals.' }
  if (minPaise !== null && maxPaise !== null && minPaise > maxPaise) return { ok: false, field: 'min', error: 'Minimum amount is above the maximum amount.' }
  const hasAmount = minPaise !== null || maxPaise !== null
  if (hasAmount && range.fromMs !== null) return { ok: false, field: 'range', error: 'Choose either a request-date range or an amount range — both together are not supported.' }
  if (hasAmount && un) return { ok: false, field: 'unresolved', error: 'An amount range cannot be combined with an unresolved filter.' }
  const cursor = s('cursor') || null
  if (cursor && !ID_RE.test(cursor)) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
  const limRaw = s('limit'); const limit = limRaw ? Number(limRaw) : PAGE_DEFAULT
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return { ok: false, field: 'limit', error: `Page size must be 1–${PAGE_MAX}.` }
  return { ok: true, plan: { organizerUid, status: st as PayoutStatus | null, unresolved: un as QueueUnresolved | null, fromMs: range.fromMs, toMs: range.toMs, minPaise, maxPaise, sortField: hasAmount ? 'amountPaise' : 'requestedAt', cursor, limit } }
}

export type IndexField = [string, 'ASCENDING' | 'DESCENDING']
/** PURE — the composite index a queue query needs (null = served by a single-field index). */
export function queueIndex(p: Pick<QueuePlan, 'organizerUid' | 'status' | 'unresolved' | 'sortField'>): IndexField[] | null {
  const eq: IndexField[] = [
    ...(p.organizerUid ? [['organizerUid', 'ASCENDING'] as IndexField] : []),
    ...(p.status ? [['status', 'ASCENDING'] as IndexField] : []),
    ...(p.unresolved === 'review' ? [['payoutReview.status', 'ASCENDING'] as IndexField] : []),
    ...(p.unresolved === 'exception' ? [['transferException.status', 'ASCENDING'] as IndexField] : []),
  ]
  return eq.length ? [...eq, [p.sortField, 'DESCENDING']] : null
}
