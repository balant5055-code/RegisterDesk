// P2.1G · Financial Reconciliation — the PURE rules: the result model, the exception model, every comparison formula,
// and the parameters. No Admin SDK (the server reader lib/finance/reconciliation/reconReads.ts gathers the records and
// computes the shared amounts — releasableAmountPaise, the wallet bucket report, the P2.1F payout checks — then
// hands them here).
//
// ═══ RESULT STATES (one per category — never one generic "failed") ═══════════════════════════════════════════════
//   exact               — a FIGURE read completely (no comparison; e.g. an outstanding liability total)
//   match               — every compared record agreed
//   mismatch            — at least one CONFIRMED disagreement between authoritative records
//   pending             — no disagreement, but records are in a legitimate in-flight state (gateway confirmation not yet
//                         received, inside the ledger sweep window, a review open) — NOT a mismatch
//   incomplete          — the verdict covers only part of the records (a scan hit its cap, legacy records lack a field
//                         the comparison needs, an amount cannot be reconstructed) — never presented as complete
//   unavailable         — the comparison cannot be made from the stored sources at all (the reason says why)
//   failed              — a read failed: no verdict
//   potential_duplicate — two records carry the same identifier that should be unique; needs a person to look
// Precedence when a category has several: failed > mismatch > potential_duplicate > incomplete > pending > match.
//
// Amounts are integer paise. A record whose amount is not a whole number of paise is a data-quality exception and is
// never summed. Categories are NEVER added together (each answers a different question).

import { partialReversedNet, organizerNetReversedByPartials, disputePartialLostGross } from '@/lib/finance/ledgerReversal'   // pure (no imports)
import { disputeChargebackGross, DISPUTE_CHARGEBACKS_FIELD } from '@/lib/refunds/refundOperations'               // pure (imports ledgerReversal only)
import { reversedNetOf } from '@/lib/disputes/disputeLossSummary'          // pure (no imports)

export const RECON_STATES = ['exact', 'match', 'mismatch', 'pending', 'incomplete', 'unavailable', 'failed', 'potential_duplicate'] as const
export type ReconState = (typeof RECON_STATES)[number]
export const SEVERITIES = ['high', 'medium', 'low', 'info'] as const
export type Severity = (typeof SEVERITIES)[number]
export const GROUPS = ['payments', 'settlements', 'payouts', 'refunds', 'wallets', 'liabilities'] as const
export type Group = (typeof GROUPS)[number]
export const GROUP_LABEL: Record<Group, string> = {
  payments: 'Payments', settlements: 'Settlements & releases', payouts: 'Payouts', refunds: 'Refunds', wallets: 'Organizer wallets', liabilities: 'Holds & liabilities',
}

type Doc = Record<string, unknown>
export const rec = (v: unknown): Doc => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : {})
export const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)
/** a whole number of paise (any sign), else null */
export const paise = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)
export const ms = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const t = v as { toMillis?: () => number } | null
  return t && typeof t.toMillis === 'function' ? t.toMillis() : null
}

// ─── exceptions ───────────────────────────────────────────────────────────────────────────────────────────────────

/** An exception's own state: what kind of finding it is (a pending item is listed, but it is not a mismatch). */
export type ExceptionState = 'mismatch' | 'pending' | 'incomplete' | 'potential_duplicate' | 'failed'

export interface ReconException {
  /** deterministic: `${kind}:${record.collection}/${record.id}` — the same finding gets the same reference */
  ref: string
  group: Group
  category: string
  kind: string
  severity: Severity
  state: ExceptionState
  record: { collection: string; id: string }
  organizerUid: string | null
  eventSlug: string | null
  expectedPaise: number | null
  observedPaise: number | null
  /** observed − expected, when both are known */
  differencePaise: number | null
  /** the other records the finding was read from (collection/id) */
  sources: string[]
  reason: string
  /** when THIS calculation found it — there is no persistent per-finding history, so this is not a first-detected time */
  detectedAt: string
}

export interface ExceptionInput {
  kind: string; severity: Severity; state: ExceptionState; record: { collection: string; id: string }
  organizerUid?: unknown; eventSlug?: unknown; expectedPaise?: number | null; observedPaise?: number | null; sources?: string[]; reason: string
}
export function exceptionOf(group: Group, category: string, x: ExceptionInput, detectedAt: string): ReconException {
  const e = x.expectedPaise ?? null, o = x.observedPaise ?? null
  return {
    ref: `${x.kind}:${x.record.collection}/${x.record.id}`, group, category, kind: x.kind, severity: x.severity, state: x.state, record: x.record,
    organizerUid: str(x.organizerUid), eventSlug: str(x.eventSlug), expectedPaise: e, observedPaise: o,
    differencePaise: e !== null && o !== null ? o - e : null, sources: x.sources ?? [], reason: x.reason, detectedAt,
  }
}

// ─── category results ─────────────────────────────────────────────────────────────────────────────────────────────

export interface CategoryResult {
  key: string
  group: Group
  label: string
  state: ReconState
  /** records compared (or, for an exact figure, the records the figure covers) */
  count: number | null
  /** an amount, only where it is reliable: an exact figure's value, or Σ of the amounts the exceptions concern */
  amountPaise: number | null
  amountLabel: string | null
  source: string
  rule: string
  calculatedAt: string
  reason: string
  /** the highest severity among its exceptions (null when none) */
  severity: Severity | null
  exceptions: number
  coverage: { scanned: number | null; capped: boolean; scope: string }
}

const SEV_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 }
export const topSeverity = (xs: ReconException[]): Severity | null => xs.reduce<Severity | null>((t, x) => (t === null || SEV_RANK[x.severity] < SEV_RANK[t] ? x.severity : t), null)

/** PURE — a comparison category's state from its exceptions and its coverage. */
export function comparisonState(xs: ReconException[], o: { compared: number; capped: boolean; uncomparable?: number }): ReconState {
  if (xs.some(x => x.state === 'failed')) return 'failed'
  if (xs.some(x => x.state === 'mismatch')) return 'mismatch'
  if (xs.some(x => x.state === 'potential_duplicate')) return 'potential_duplicate'
  if (o.capped || (o.uncomparable ?? 0) > 0 || xs.some(x => x.state === 'incomplete')) return 'incomplete'
  if (xs.some(x => x.state === 'pending')) return 'pending'
  return 'match'
}

/** Σ |difference| (or the expected amount) of a category's exceptions — only when every one of them has a known amount. */
export function affectedPaise(xs: ReconException[]): number | null {
  if (!xs.length) return 0
  let t = 0
  for (const x of xs) {
    const v = x.differencePaise !== null ? Math.abs(x.differencePaise) : x.expectedPaise ?? x.observedPaise
    if (v === null) return null
    t += Math.abs(v)
  }
  return t
}

// ─── A · payments ─────────────────────────────────────────────────────────────────────────────────────────────────

/** The ledger sweep's window (lib/payments/registrationReconciliation.ts): a paid intent's ledger row may lag this long. */
export const LEDGER_GRACE_MS = 48 * 3_600_000

export interface PaidIntentInput {
  id: string
  intent: Doc
  registration: Doc | null       // registrations/{intent.registrationId} (null = absent)
  ledger: Doc | null             // platformTransactions/ptx_{registrationId} (null = absent)
  nowMs: number
}

/** PURE — a paid payment intent against its registration and its ledger row. */
export function paymentChecks(i: PaidIntentInput): { registration: ExceptionInput[]; ledger: ExceptionInput[]; uncomparable: number } {
  const reg: ExceptionInput[] = [], led: ExceptionInput[] = []
  const it = i.intent, amount = paise(it.amount)
  const regId = str(it.registrationId), org = it.organizerUid, ev = it.eventSlug
  const base = { organizerUid: org, eventSlug: ev }
  let uncomparable = 0
  const R = { collection: 'paymentIntents', id: i.id }
  if (amount === null || amount < 0) {
    reg.push({ ...base, kind: 'malformed_amount', severity: 'high', state: 'incomplete', record: R, reason: 'The payment intent amount is not a whole number of paise — it cannot be compared.' })
    return { registration: reg, ledger: led, uncomparable: 1 }
  }
  if (!regId) {
    reg.push({ ...base, kind: 'paid_without_registration_link', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, reason: 'The intent is paid but names no registration.' })
    return { registration: reg, ledger: led, uncomparable: 0 }
  }
  // registration ↔ intent
  if (!i.registration) {
    reg.push({ ...base, kind: 'registration_missing', severity: 'medium', state: 'mismatch', record: R, expectedPaise: amount, sources: [`registrations/${regId}`],
      reason: 'The paid intent’s registration does not exist (deleted with its event, or never written). Its ledger row and wallet credit are checked separately.' })
  } else {
    const r = i.registration, ra = paise(r.amount)
    const orderId = str(r.paymentOrderId) ?? str(r.razorpayOrderId)
    if (orderId !== null && orderId !== i.id) reg.push({ ...base, kind: 'registration_order_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`registrations/${regId}`], reason: `The registration names another payment order (${orderId}).` })
    if (ra === null) { uncomparable++; reg.push({ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: { collection: 'registrations', id: regId }, sources: [`paymentIntents/${i.id}`], reason: 'The registration amount is not a whole number of paise.' }) }
    else if (ra !== amount) reg.push({ ...base, kind: 'amount_mismatch', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, observedPaise: ra, sources: [`registrations/${regId}`], reason: 'The registration amount differs from the amount the payment intent charged.' })
    const rp = str(r.paymentId), ip = str(it.paymentId)
    if (rp && ip && rp !== ip) reg.push({ ...base, kind: 'payment_reference_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`registrations/${regId}`], reason: 'The registration and the payment intent name different gateway payments.' })
  }
  // intent ↔ ledger (a zero-amount intent has no ledger row by design)
  if (amount > 0) {
    if (!i.ledger) {
      const paidAt = ms(it.updatedAt) ?? ms(it.createdAt)
      const refunded = i.registration && i.registration.paymentStatus === 'refunded'
      if (paidAt !== null && i.nowMs - paidAt < LEDGER_GRACE_MS) led.push({ ...base, kind: 'ledger_row_pending', severity: 'info', state: 'pending', record: R, expectedPaise: amount, sources: [`platformTransactions/ptx_${regId}`], reason: 'Paid within the last 48 hours — the ledger row is written by the settlement or by the ledger sweep.' })
      else if (refunded) led.push({ ...base, kind: 'ledger_row_absent_refunded', severity: 'low', state: 'incomplete', record: R, expectedPaise: amount, sources: [`platformTransactions/ptx_${regId}`], reason: 'No ledger row; the registration was refunded (a credit for a refunded registration is refused by design). Confirm the refund covered the whole payment.' })
      else led.push({ ...base, kind: 'ledger_row_missing', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, sources: [`platformTransactions/ptx_${regId}`], reason: 'The payment is paid but has no ledger row — the organizer has not been credited for it.' })
    } else {
      const l = i.ledger, f = rec(l.financials)
      const go = str(l.gatewayOrderId), gp = str(l.gatewayPaymentId), ip = str(it.paymentId)
      if (go && go !== i.id) led.push({ ...base, kind: 'ledger_order_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`platformTransactions/ptx_${regId}`], reason: 'The ledger row names another payment order.' })
      if (gp && ip && gp !== ip) led.push({ ...base, kind: 'payment_reference_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`platformTransactions/ptx_${regId}`], reason: 'The ledger row and the payment intent name different gateway payments.' })
      // the ledger's charge: financials rows record it as financials.chargeAmountPaise (gross is the ticket base);
      // legacy rows record the charge as grossAmountPaise
      const charged = Object.keys(f).length ? paise(f.chargeAmountPaise) : paise(l.grossAmountPaise)
      if (charged === null) { uncomparable++; led.push({ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: { collection: 'platformTransactions', id: `ptx_${regId}` }, sources: [`paymentIntents/${i.id}`], reason: 'The ledger row’s charged amount is missing or not whole paise.' }) }
      else if (charged !== amount) led.push({ ...base, kind: 'amount_mismatch', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, observedPaise: charged, sources: [`platformTransactions/ptx_${regId}`], reason: 'The ledger row records a different charged amount than the payment intent.' })
      const ic = str(it.currency), lc = str(l.currency)
      if ((ic && ic !== 'INR') || (lc && lc !== 'INR') || (ic && lc && ic !== lc)) led.push({ ...base, kind: 'currency_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`platformTransactions/ptx_${regId}`], reason: `Currency differs (intent ${ic ?? '—'}, ledger ${lc ?? '—'}).` })
    }
  }
  return { registration: reg, ledger: led, uncomparable }
}

/** PURE — the same gateway payment on more than one paid intent / original ledger row (reversal rows legitimately repeat it). */
export function duplicateReferences(items: ReadonlyArray<{ collection: string; id: string; reference: string | null; organizerUid?: unknown; eventSlug?: unknown; amountPaise?: number | null }>, label: string, kind = 'duplicate_payment_reference'): ExceptionInput[] {
  const by = new Map<string, typeof items>()
  for (const x of items) if (x.reference) by.set(x.reference, [...(by.get(x.reference) ?? []), x])
  const out: ExceptionInput[] = []
  for (const [ref, xs] of by) if (xs.length > 1) for (const x of xs) {
    out.push({ kind, severity: 'high', state: 'potential_duplicate', record: { collection: x.collection, id: x.id }, organizerUid: x.organizerUid, eventSlug: x.eventSlug, observedPaise: x.amountPaise ?? null,
      sources: xs.filter(y => y !== x).map(y => `${y.collection}/${y.id}`), reason: `The same ${label} (${maskRef(ref)}) is on ${xs.length} records.` })
  }
  return out
}

export const maskRef = (v: string): string => (v.length <= 6 ? `${'•'.repeat(Math.max(0, v.length - 2))}${v.slice(-2)}` : `${v.slice(0, 4)}…${v.slice(-4)}`)

// ─── B · settlements & releases ───────────────────────────────────────────────────────────────────────────────────

export interface ReleaseInput {
  id: string                       // settlementReleases doc id
  release: Doc
  ledger: Doc | null               // platformTransactions/{release.transactionId}
  /** releasableAmountPaise(ledger) — computed by the server with the release job's own function */
  releasablePaise: number | null
}

/** PURE — one release record against its ledger row (existence, status, owner, amount, credit split). */
export function releaseChecks(i: ReleaseInput): { record: ExceptionInput[]; amount: ExceptionInput[]; split: ExceptionInput[]; splitUncomparable: boolean; amountUncomparable: boolean } {
  const r = i.release, tx = str(r.transactionId), amt = paise(r.amountPaise)
  const R = { collection: 'settlementReleases', id: i.id }
  const base = { organizerUid: r.organizerUid, eventSlug: i.ledger?.entityId }
  const record: ExceptionInput[] = [], amount: ExceptionInput[] = [], split: ExceptionInput[] = []
  let splitUncomparable = false, amountUncomparable = false
  if (!tx || !i.ledger) {
    record.push({ ...base, kind: 'release_without_ledger_row', severity: 'high', state: 'mismatch', record: R, observedPaise: amt, sources: tx ? [`platformTransactions/${tx}`] : [], reason: 'A release record whose ledger row does not exist.' })
    return { record, amount, split, splitUncomparable: true, amountUncomparable: true }
  }
  const L = `platformTransactions/${tx}`
  if (i.ledger.releaseStatus !== 'released') record.push({ ...base, kind: 'release_ledger_not_released', severity: 'high', state: 'mismatch', record: R, observedPaise: amt, sources: [L], reason: `A release record exists but the ledger row is “${String(i.ledger.releaseStatus ?? 'missing')}”, not released.` })
  if (str(i.ledger.organizerUid) && str(r.organizerUid) && i.ledger.organizerUid !== r.organizerUid) record.push({ ...base, kind: 'release_organizer_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [L], reason: 'The release record credits a different organizer than the ledger row names.' })
  if (amt === null) { amountUncomparable = true; amount.push({ ...base, kind: 'malformed_amount', severity: 'high', state: 'incomplete', record: R, sources: [L], reason: 'The released amount is not a whole number of paise.' }) }
  else if (i.releasablePaise === null) amountUncomparable = true
  else if (amt !== i.releasablePaise) {
    const m = rec(i.ledger.manualRefund), g = rec(i.ledger.gatewayPartialRefund)
    if (Object.keys(m).length || Object.keys(g).length) {
      // a manual / partial refund recorded on the row: the release amount was fixed at release time and the row
      // now reflects later reversals — the amount AT release cannot be reconstructed, so no verdict
      amountUncomparable = true
      amount.push({ ...base, kind: 'release_amount_after_reversal', severity: 'info', state: 'incomplete', record: R, expectedPaise: i.releasablePaise, observedPaise: amt, sources: [L], reason: 'The ledger row carries a refund reversal; the releasable amount at release time cannot be reconstructed, so the amounts are not compared.' })
    } else amount.push({ ...base, kind: 'release_amount_mismatch', severity: 'high', state: 'mismatch', record: R, expectedPaise: i.releasablePaise, observedPaise: amt, sources: [L], reason: 'The released amount differs from what the release job computes for the ledger row (net, no reversal recorded).' })
  }
  const rc = r.recoveredClawbackPaise, ca = r.creditedAvailablePaise
  if (rc === undefined && ca === undefined) splitUncomparable = true                         // records from before Phase 3
  else if (amt === null || paise(rc) === null || paise(ca) === null) { splitUncomparable = true; split.push({ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: R, reason: 'The release’s debt-recovery / credited split is not whole paise.' }) }
  else if ((rc as number) + (ca as number) !== amt) split.push({ ...base, kind: 'release_split_mismatch', severity: 'high', state: 'mismatch', record: R, expectedPaise: amt, observedPaise: (rc as number) + (ca as number), reason: 'Debt recovered + credited to available does not equal the released amount.' })
  return { record, amount, split, splitUncomparable, amountUncomparable }
}

/** PURE — a ledger row's recorded reversals against the reversal rows that must exist for them. */
export function reversalChecks(id: string, row: Doc, reversalRows: ReadonlyMap<string, Doc | null>): { out: ExceptionInput[]; compared: number } {
  const out: ExceptionInput[] = []
  let compared = 0
  const base = { organizerUid: row.organizerUid, eventSlug: row.entityId }
  const regId = str(row.sourceId)
  // [label, cumulative state, reversal-row id of one recorded id, the field naming the recorded ids]
  const kinds: Array<[string, Doc, (refundId: string) => string, string]> = [
    ['manual', rec(row.manualRefund), r => `ptx_mrefund_${r}`, 'refundIds'],
    ['gateway partial', rec(row.gatewayPartialRefund), r => `ptx_${regId}_partial_${r}`, 'refundIds'],
    // WS4-C — a dispute partial loss: its own negative row per dispute id
    ['dispute partial loss', rec(row.disputePartialLoss), r => `ptx_${regId}_dsppartial_${r}`, 'disputeIds'],
  ]
  for (const [label, state, rowId, idsField] of kinds) {
    const ids = Array.isArray(state[idsField]) ? (state[idsField] as unknown[]).filter((x): x is string => typeof x === 'string') : []
    if (!ids.length) continue
    compared++
    const reversed = paise(state.reversedNetPaise)
    let sum = 0, complete = true
    for (const r of ids) {
      const rid = rowId(r), d = reversalRows.get(rid)
      if (d === undefined) { complete = false; continue }                                // not read (should not happen)
      if (d === null) { complete = false; out.push({ ...base, kind: 'reversal_row_missing', severity: 'high', state: 'mismatch', record: { collection: 'platformTransactions', id }, sources: [`platformTransactions/${rid}`], reason: `The ${label} refund ${r} is recorded on the row but its reversal row does not exist.` }); continue }
      const n = paise(d.netSettlementPaise)
      if (n === null) { complete = false; continue }
      sum += -n
    }
    if (complete && reversed !== null && sum !== reversed) out.push({ ...base, kind: 'reversal_amount_mismatch', severity: 'medium', state: 'mismatch', record: { collection: 'platformTransactions', id }, expectedPaise: reversed, observedPaise: sum, sources: ids.map(r => `platformTransactions/${rowId(r)}`), reason: `Σ of the ${label} reversal rows differs from the reversed net recorded on the row.` })
  }
  return { out, compared }
}

/**
 * PURE — P2.3 · WS4-C: a settlement row carrying a dispute PARTIAL loss (disputePartialLoss). Report only — never repairs:
 *   more than one dispute id                                  → high   dispute_partial_loss_ambiguous (C7 allows one)
 *   the ONE cap: manual + gateway partial + dispute partial
 *   reversed net > the row's net                              → high   partial_reversal_cap_exceeded (C5)
 *   gateway + dispute platform-fee shares > the row's fee     → medium partial_fee_share_exceeds_fee (C8, information only)
 *   the row reversed IN PLACE as 'disputed' too               → high   dispute_partial_full_conflict (C7: no full loss after it)
 *   unreadable cumulative figures                             → medium malformed_amount
 * A row with no disputePartialLoss returns nothing (every existing row is unchanged).
 */
export function partialLossRowCheck(id: string, row: Doc): ExceptionInput[] {
  const dp = row.disputePartialLoss
  if (dp === undefined || dp === null) return []
  const s = rec(dp), base = { organizerUid: row.organizerUid, eventSlug: row.entityId }, R = { collection: 'platformTransactions', id }
  const out: ExceptionInput[] = []
  const ids = Array.isArray(s.disputeIds) ? (s.disputeIds as unknown[]).filter((x): x is string => typeof x === 'string') : []
  const nonNeg = (v: unknown) => (v === undefined ? 0 : paise(v) !== null && (v as number) >= 0 ? v as number : null)
  if (nonNeg(s.reversedNetPaise) === null || nonNeg(s.lostGrossPaise) === null || nonNeg(s.platformFeeReversedPaise) === null || !Array.isArray(s.disputeIds)) {
    out.push({ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: R, reason: 'The row’s dispute partial-loss figures (reversed net / lost gross / fee share / dispute ids) are missing or not whole paise.' })
  }
  if (ids.length > 1) out.push({ ...base, kind: 'dispute_partial_loss_ambiguous', severity: 'high', state: 'mismatch', record: R, sources: ids.map(x => `paymentDisputes/${x}`), reason: `${ids.length} disputes recorded a partial loss on one settlement row — only one is ever applied (first release).` })
  const net = paise(row.netSettlementPaise), reversed = organizerNetReversedByPartials(row)
  if (net !== null && reversed > net) out.push({ ...base, kind: 'partial_reversal_cap_exceeded', severity: 'high', state: 'mismatch', record: R, expectedPaise: net, observedPaise: reversed, reason: 'Manual + gateway partial + dispute partial reversals exceed the organizer net of the row (the one cumulative cap).' })
  const fee = paise(row.platformFeeTotalPaise) ?? 0
  const feeShares = (paise(rec(row.gatewayPartialRefund).platformFeeReversedPaise) ?? 0) + (paise(s.platformFeeReversedPaise) ?? 0)
  if (feeShares > fee) out.push({ ...base, kind: 'partial_fee_share_exceeds_fee', severity: 'medium', state: 'mismatch', record: R, expectedPaise: fee, observedPaise: feeShares, reason: 'The recorded platform-fee shares of the partial reversals exceed the row’s platform fee (information only — never an organizer debit).' })
  if (row.status === 'disputed') out.push({ ...base, kind: 'dispute_partial_full_conflict', severity: 'high', state: 'mismatch', record: R, sources: ids.map(x => `paymentDisputes/${x}`), reason: 'The row carries a dispute partial loss AND was reversed in place by a dispute — no further dispute loss may follow a partial one.' })
  return out
}

// ─── D · refunds ──────────────────────────────────────────────────────────────────────────────────────────────────

export const sumMap = (v: unknown): { total: number; ids: string[]; malformed: boolean } => {
  let total = 0, malformed = false
  const ids: string[] = []
  for (const [k, x] of Object.entries(rec(v))) { const p = paise(x); if (p === null || p < 0) malformed = true; else { total += p; ids.push(k) } }
  return { total, ids, malformed }
}

/** How long a refund record may remain uncounted before it is reported (a gateway refund normally confirms in minutes). */
export const REFUND_COUNT_GRACE_MS = 24 * 3_600_000
/** = UNRESOLVED_MIN_AGE_MS (lib/refunds/refundOperations.ts): an attempted operation younger than this is still in flight. */
export const OPERATION_UNKNOWN_AFTER_MS = 30 * 60 * 1000

export interface IntentRefundInput {
  id: string
  intent: Doc
  registration: Doc | null
  ledger: Doc | null
  /** registrationRefunds/{refundId} for every refund id counted on the intent (null = absent) */
  records: ReadonlyMap<string, Doc | null>
  nowMs: number
}

/** PURE — WS4-G: the pending partial chargeback gross the intent reserves (confirmed disputes on the row excluded). */
const pendingChargebackPaise = (intent: Doc, ledger: Doc | null): number => disputeChargebackGross({ row: ledger, chargedPaise: intent.amount, entries: intent[DISPUTE_CHARGEBACKS_FIELD] }).pendingPaise

/**
 * PURE — WS4-G: the payment's chargeback RESERVATIONS (paymentIntents.disputeChargebacks) against the settlement row. Report only:
 *   an ambiguous / malformed entry                     → medium refund_blocked_dispute_evidence (refunds of the payment are
 *                                                        refused until it is resolved — no amount is attributed)
 *   a pending entry whose dispute the row already
 *   records as a CONFIRMED partial loss               → medium dispute_chargeback_reservation_stale (both states present; the
 *                                                        refund cap counts it once — the confirmation should have removed it)
 */
export function chargebackReservationChecks(id: string, intent: Doc, ledger: Doc | null, ctx: {
  /** WS4-H — each entry's dispute (undefined = not read: those comparisons are skipped, never guessed; null = missing) */
  disputes?: ReadonlyMap<string, Doc | null>
  /** WS4-H — the audit rows of RESOLVED entries, by their recorded auditId (undefined = not read) */
  audits?: ReadonlyMap<string, Doc | null>
} = {}): ExceptionInput[] {
  const raw = intent[DISPUTE_CHARGEBACKS_FIELD]
  if (raw === undefined || raw === null) return []
  const base = { organizerUid: intent.organizerUid, eventSlug: intent.eventSlug }
  const R = { collection: 'paymentIntents', id }
  const out: ExceptionInput[] = []
  const cb = disputeChargebackGross({ row: ledger, chargedPaise: intent.amount, entries: raw })
  if (cb.blocked) out.push({ ...base, kind: 'refund_blocked_dispute_evidence', severity: 'medium', state: 'pending', record: R, sources: cb.blockingIds.map(x => `paymentDisputes/${x}`),
    reason: 'Verified LOST evidence on this payment is ambiguous or unreadable: every refund is refused until it is resolved (no chargeback amount is assumed).' })
  const confirmed = Array.isArray(rec(ledger?.disputePartialLoss).disputeIds) ? rec(ledger?.disputePartialLoss).disputeIds as unknown[] : []
  const stale = Object.entries(rec(raw)).filter(([k, v]) => rec(v).state === 'pending' && confirmed.includes(k)).map(([k]) => k)
  if (stale.length) out.push({ ...base, kind: 'dispute_chargeback_reservation_stale', severity: 'medium', state: 'mismatch', record: R, sources: stale.map(x => `paymentDisputes/${x}`),
    reason: 'A pending chargeback reservation remains for a dispute the settlement row records as a confirmed partial loss (counted once by the refund cap).' })
  // ── WS4-H — each entry against its own evidence ──
  const mismatch: string[] = [], outstanding: string[] = [], invalid: string[] = []
  for (const [k, v] of Object.entries(rec(raw)).sort(([x], [y]) => x.localeCompare(y))) {
    const e = rec(v)
    const d = ctx.disputes?.get(k)
    if (e.state === 'pending' || e.state === 'full_pending') {
      if (d !== undefined) {
        const lostAmount = paise(rec(rec(d?.events).payment_dispute_lost).amountPaise)
        if (!d || lostAmount === null || lostAmount !== paise(e.amountPaise)) mismatch.push(k)
        // a FULL loss applied (the dispute applied on a row reversed in place) with its full-pending entry still present
        else if (d.lossApplied === true && rec(d.loss).kind !== 'partial') outstanding.push(k)
      }
      if (e.state === 'full_pending' && ledger?.status === 'disputed' && !outstanding.includes(k)) outstanding.push(k)
    } else if (e.state === 'resolved') {
      const r = rec(e.resolution)
      const ok = ['superseded_by_applied_loss', 'chargeback_reversed', 'evidence_recorded_in_error'].includes(String(r.basis)) && !!str(r.by) && !!str(r.requestId) && !!str(r.auditId) && r.at !== undefined && r.at !== null && (!!str(r.evidenceUrl) || !!str(r.justification))
      const auditRead = ctx.audits && str(r.auditId) ? ctx.audits.get(String(r.auditId)) : undefined
      const auditOk = auditRead === undefined || (auditRead !== null && auditRead.action === 'dispute.chargeback_reservation_resolved' && auditRead.entityId === k)
      if (!ok || !auditOk) invalid.push(k)
    }
  }
  if (mismatch.length) out.push({ ...base, kind: 'chargeback_reservation_evidence_mismatch', severity: 'high', state: 'mismatch', record: R, sources: mismatch.map(x => `paymentDisputes/${x}`),
    reason: 'A chargeback reservation does not match its dispute\'s recorded LOST amount (or its dispute is missing).' })
  if (outstanding.length) out.push({ ...base, kind: 'full_loss_reservation_outstanding', severity: 'medium', state: 'mismatch', record: R, sources: outstanding.map(x => `paymentDisputes/${x}`),
    reason: 'A full loss is applied but its full-pending reservation is still recorded (the refund cap counts the charge once — the conversion did not happen).' })
  if (invalid.length) out.push({ ...base, kind: 'chargeback_resolution_invalid', severity: 'high', state: 'mismatch', record: R, sources: invalid.map(x => `paymentDisputes/${x}`),
    reason: 'A chargeback reservation is marked resolved without valid Super Admin resolution evidence (basis, actor, request, audit, evidence).' })
  return out
}

/**
 * PURE — WS4-G: a dispute with VERIFIED partial LOST evidence (review partial_or_mismatched_dispute_amount, not applied) whose
 * payment intent carries NO reservation for it ⇒ high dispute_chargeback_reservation_missing (refunds of that payment are not
 * held back — e.g. a LOST recorded before WS4-G). The intent unreadable ⇒ not judged. Report only.
 */
export function chargebackReservationMissingCheck(id: string, d: Doc, intent: Doc | null): ExceptionInput[] {
  if (!intent || d.lossApplied === true) return []
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons : []
  const lost = rec(rec(d.events).payment_dispute_lost)
  if (!Object.keys(lost).length) return []
  // an entry in ANY state (a resolved one included) is the decision record; its absence is the finding
  if (Object.prototype.hasOwnProperty.call(rec(intent[DISPUTE_CHARGEBACKS_FIELD]), id)) return []
  const R = { collection: 'paymentDisputes', id }, src = str(d.orderId) ? [`paymentIntents/${str(d.orderId)}#disputeChargebacks`] : []
  if (reasons.includes('partial_or_mismatched_dispute_amount')) return [{
    organizerUid: d.organizerUid, eventSlug: null, kind: 'dispute_chargeback_reservation_missing', severity: 'high', state: 'mismatch', record: R,
    observedPaise: paise(lost.amountPaise), sources: src,
    reason: 'A verified partial LOST is recorded for this dispute but its payment carries no chargeback reservation — refunds of this payment are not held back.',
  }]
  // WS4-H (H3) — a FULL LOST awaiting application (lost and not applied, or recorded while in review) holds nothing back
  if ((d.status === 'lost' && d.lossApplied !== true) || reasons.includes('lost_while_in_review')) return [{
    organizerUid: d.organizerUid, eventSlug: null, kind: 'full_loss_reservation_missing', severity: 'high', state: 'mismatch', record: R,
    observedPaise: paise(lost.amountPaise), sources: src,
    reason: 'A verified full LOST awaits application but its payment carries no chargeback reservation — refunds of this payment are not held back.',
  }]
  return []
}

/** PURE — a payment's refunds: totals ≤ charge, counted refunds have records, full refunds reached the registration / ledger, operations. */
export type RefRow = { collection: string; id: string; reference: string | null; organizerUid?: unknown; eventSlug?: unknown; amountPaise?: number | null }
export function intentRefundChecks(i: IntentRefundInput): { totals: ExceptionInput[]; records: ExceptionInput[]; full: ExceptionInput[]; operations: ExceptionInput[]; opRefs: RefRow[]; hasRefunds: boolean } {
  const it = i.intent, amount = paise(it.amount)
  const base = { organizerUid: it.organizerUid, eventSlug: it.eventSlug }
  const R = { collection: 'paymentIntents', id: i.id }
  const counted = sumMap(it.gatewayRefundsPaise), manual = sumMap(it.manualRefundsPaise)
  const ops = Object.entries(rec(it.refundOperations))
  const totals: ExceptionInput[] = [], records: ExceptionInput[] = [], full: ExceptionInput[] = [], operations: ExceptionInput[] = []
  const hasRefunds = counted.ids.length > 0 || manual.ids.length > 0 || ops.length > 0 || counted.malformed || manual.malformed
  const opRefs: RefRow[] = []
  if (!hasRefunds) return { totals, records, full, operations, opRefs, hasRefunds }
  if (counted.malformed || manual.malformed) totals.push({ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: R, reason: 'A counted or manual refund amount on the payment is not whole paise.' })
  else if (amount !== null && counted.total + manual.total > amount) totals.push({ ...base, kind: 'refund_exceeds_charge', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, observedPaise: counted.total + manual.total, reason: 'Gateway-confirmed plus manual refunds exceed the amount charged.' })
  // WS4-F (F2) — + the gross a dispute PARTIAL loss already took back (the settlement row's disputePartialLoss.lostGrossPaise;
  // never inside the refund maps, so counted once). A FULL dispute loss records no gross on the row and is not compared here.
  // WS4-G — + the PENDING partial chargebacks the intent reserves (verified LOST evidence not yet confirmed; a dispute the row
  // already records as confirmed is never counted again)
  else if (amount !== null && counted.total + manual.total + disputePartialLostGross(i.ledger?.disputePartialLoss) + pendingChargebackPaise(it, i.ledger) > amount) {
    const lost = disputePartialLostGross(i.ledger?.disputePartialLoss), pending = pendingChargebackPaise(it, i.ledger)
    totals.push({ ...base, kind: 'refund_exceeds_charge', severity: 'high', state: 'mismatch', record: R, expectedPaise: amount, observedPaise: counted.total + manual.total + lost + pending,
      sources: [`platformTransactions/${str(it.registrationId) ? `ptx_${str(it.registrationId)}` : '?'}#disputePartialLoss`, `paymentIntents/${i.id}#disputeChargebacks`],
      reason: `Gateway-confirmed plus manual refunds plus dispute partial chargebacks (confirmed ${lost} paise, pending ${pending} paise) exceed the amount charged.` })
  }
  // a refund the payment counts (gateway confirmed) must have its internal record, and agree on the amount
  const countedMap = rec(it.gatewayRefundsPaise)
  for (const rid of counted.ids) {
    const d = i.records.get(rid)
    if (d === undefined) continue
    if (d === null) records.push({ ...base, kind: 'confirmed_refund_without_record', severity: 'high', state: 'mismatch', record: R, observedPaise: countedMap[rid] as number, sources: [`registrationRefunds/${rid}`], reason: `Refund ${rid} is counted as confirmed on the payment but its refund record does not exist.` })
    else {
      if (d.status === 'failed') records.push({ ...base, kind: 'failed_refund_counted', severity: 'high', state: 'mismatch', record: { collection: 'registrationRefunds', id: rid }, observedPaise: countedMap[rid] as number, sources: [`paymentIntents/${i.id}`], reason: 'The refund record says failed but the payment still counts it as refunded.' })
      const ra = paise(d.amountPaise)
      if (ra !== null && ra !== countedMap[rid]) records.push({ ...base, kind: 'refund_amount_mismatch', severity: 'high', state: 'mismatch', record: { collection: 'registrationRefunds', id: rid }, expectedPaise: countedMap[rid] as number, observedPaise: ra, sources: [`paymentIntents/${i.id}`], reason: 'The refund record amount differs from the amount the payment counts for it.' })
    }
  }
  // a FULL gateway refund must reach the registration and the ledger row (a queued reversal is pending, not a mismatch)
  if (amount !== null && amount > 0 && counted.total === amount && !counted.malformed) {
    const ps = i.registration?.paymentStatus
    if (i.registration && ps !== 'refunded') full.push({ ...base, kind: 'full_refund_registration_state', severity: ps === 'refund_pending' ? 'info' : 'medium', state: ps === 'refund_pending' ? 'pending' : 'mismatch', record: R, expectedPaise: amount, sources: [`registrations/${str(it.registrationId)}`], reason: `Fully refunded at the gateway; the registration is “${String(ps ?? 'missing')}”.` })
    if (i.ledger && i.ledger.status !== 'refunded') {
      const queued = rec(i.ledger.releaseHold).reason === 'refund_reversal_pending'
      full.push({ ...base, kind: 'full_refund_ledger_state', severity: queued ? 'info' : 'medium', state: queued ? 'pending' : 'mismatch', record: R, expectedPaise: amount, sources: [`platformTransactions/ptx_${str(it.registrationId)}`], reason: queued ? 'Fully refunded; the ledger reversal is queued.' : `Fully refunded at the gateway; the ledger row is “${String(i.ledger.status ?? 'missing')}”, not refunded.` })
    }
  }
  // refund operations: unknown outcome (a call may have reached the gateway, no refund id, past the in-flight window)
  for (const [opId, raw] of ops) {
    const o = rec(raw)
    const attempted = ms(o.gatewayAttemptedAtMs)
    if (o.status === 'initiating' && attempted !== null && !str(o.refundId)) {
      const old = i.nowMs - attempted >= OPERATION_UNKNOWN_AFTER_MS
      operations.push({ ...base, kind: 'refund_outcome_unknown', severity: old ? 'high' : 'info', state: 'pending', record: R, observedPaise: paise(o.amountPaise), sources: [`paymentIntents/${i.id}#refundOperations.${opId}`],
        reason: old ? 'A refund call may have reached the gateway but no refund is linked — the outcome is UNKNOWN; the amount stays reserved until gateway evidence or a Super Admin conclusion.' : 'A refund call is in flight.' })
    }
    opRefs.push({ collection: 'paymentIntents', id: `${i.id}#${opId}`, reference: str(o.refundId), ...base, amountPaise: paise(o.amountPaise) })
  }
  return { totals, records, full, operations, opRefs, hasRefunds }
}

/** PURE — a refund record not (yet) counted by its payment: pending, explained, or unconfirmed — never a mismatch on age alone. */
/**
 * P2.2 · G4 — the classification uses the ENGINE'S OWN markers (it used to look for metadata.kind === 'exceeds' /
 * 'already_full' and treat every 'unlinked' record as excluded — neither is what the engine records):
 *   excluded      — never counted on this payment by design: a refund of ANOTHER captured payment of the order
 *                   (metadata.duplicatePaymentRefund — the webhook's marker) or a refund processed BEFORE settlement
 *                   (its id stamped on the intent as preSettlementRefunds.{id}; the settlement parks the payment)
 *   beyond_charge — recorded, deliberately NOT counted, because it exceeds the charge or follows a full refund
 *                   (reviewReasons refund_exceeds_charge / refund_after_full): money beyond the charge, under review —
 *                   never treated as confirmed or as excluded
 * An 'unlinked' record without one of those markers is an unattributed refund: classified like any other.
 */
export function uncountedRecordState(d: Doc, countedIds: ReadonlySet<string>, nowMs: number, preSettlementIds: ReadonlySet<string> = new Set()): { state: 'counted' | 'excluded' | 'beyond_charge' | 'pending' | 'unconfirmed' | 'failed'; why: string } {
  const id = String(d.id ?? '')
  if (d.status === 'failed') return { state: 'failed', why: 'failed at the gateway' }
  if (countedIds.has(id)) return { state: 'counted', why: '' }
  const m = rec(d.metadata)
  if (m.duplicatePaymentRefund === true) return { state: 'excluded', why: 'a refund of another captured payment of this order — accounted against that capture’s hold' }
  if (preSettlementIds.has(id)) return { state: 'excluded', why: 'processed before the payment was settled — the settlement parks the payment instead of crediting it' }
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons as unknown[] : []
  if (reasons.includes('refund_exceeds_charge')) return { state: 'beyond_charge', why: 'it exceeds the amount charged' }
  if (reasons.includes('refund_after_full')) return { state: 'beyond_charge', why: 'it follows a full refund of the payment' }
  if (m.gatewayStatus === 'pending' || d.reviewOpen === true) return { state: 'pending', why: m.gatewayStatus === 'pending' ? 'awaiting gateway confirmation' : 'a review is open' }
  const created = ms(d.createdAt)
  if (created === null || nowMs - created < REFUND_COUNT_GRACE_MS) return { state: 'pending', why: 'recorded within the last 24 hours' }
  return { state: 'unconfirmed', why: 'recorded more than 24 hours ago and not counted by its payment (a legacy refund, or a confirmation that never arrived)' }
}

/** PURE — a refund REQUEST against its operation (P1-B: rr_{requestId} on the payment), by request status. */
export function requestChecks(id: string, r: Doc, intent: Doc | null, registration: Doc | null): ExceptionInput[] {
  const base = { organizerUid: r.organizerUid, eventSlug: r.eventSlug }
  const R = { collection: 'organizerRefundRequests', id }
  const st = r.status, gid = str(r.gatewayRefundId)
  if (st === 'processing') return [{ ...base, kind: 'refund_request_processing', severity: 'info', state: 'pending', record: R, observedPaise: paise(r.approvedPaise), reason: 'Sent to the gateway; awaiting confirmation.' }]
  if (st === 'approved' && !gid) return [{ ...base, kind: 'refund_request_unsent_or_unknown', severity: 'medium', state: 'pending', record: R, observedPaise: paise(r.approvedPaise), reason: 'Approved with no gateway refund linked — not yet sent, or its outcome is unknown (see the refund operation).' }]
  if (st !== 'processed') return []
  if (!intent) return [{ ...base, kind: 'refund_request_payment_missing', severity: 'medium', state: 'incomplete', record: R, reason: 'The request’s payment intent could not be found — the refund cannot be traced.' }]
  const op = rec(rec(intent.refundOperations)[`rr_${id}`])
  if (Object.keys(op).length) {
    if (op.status !== 'processed') return [{ ...base, kind: 'refund_request_operation_state', severity: 'medium', state: op.status === 'failed' ? 'mismatch' : 'pending', record: R, sources: [`paymentIntents/${str(r.orderId)}#refundOperations.rr_${id}`], reason: `The request is processed but its refund operation is “${String(op.status)}”.` }]
    if (gid && str(op.refundId) && op.refundId !== gid) return [{ ...base, kind: 'refund_request_reference_mismatch', severity: 'high', state: 'mismatch', record: R, sources: [`paymentIntents/${str(r.orderId)}#refundOperations.rr_${id}`], reason: 'The request and its refund operation name different gateway refunds.' }]
    return []
  }
  // a FULL-refund request is linked through the registration instead (no rr_ operation)
  if (gid && registration && str(registration.refundId) === gid) return []
  return [{ ...base, kind: 'refund_request_untraced', severity: 'medium', state: 'incomplete', record: R, reason: 'Processed, but neither a refund operation nor the registration links its gateway refund (a request from before refund operations existed).' }]
}

// ─── F · liabilities ──────────────────────────────────────────────────────────────────────────────────────────────

/** PURE — a cancellation liability's outstanding = max(0, charged − refunded), as last reconciled. */
export function liabilityCheck(id: string, d: Doc): ExceptionInput[] {
  const charged = paise(rec(d.payment).chargedPaise) ?? paise(rec(d.amounts).chargedPaise)
  const refunded = paise(d.refundedPaise) ?? paise(rec(d.amounts).refundedAtCancellationPaise)
  const out = paise(d.outstandingRefundPaise) ?? paise(rec(d.amounts).outstandingRefundPaise)
  const R = { collection: 'registrationCancellationLiabilities', id }
  const base = { organizerUid: d.organizerUid ?? rec(d.ledger).organizerUid, eventSlug: d.eventSlug }
  if (charged === null || refunded === null || out === null) return [{ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: R, reason: 'The liability’s charged / refunded / outstanding amounts are missing or not whole paise.' }]
  const expected = Math.max(0, charged - refunded)
  return out === expected ? [] : [{ ...base, kind: 'liability_outstanding_mismatch', severity: 'medium', state: 'mismatch', record: R, expectedPaise: expected, observedPaise: out, reason: 'Outstanding refund ≠ charged − refunded (as last reconciled).' }]
}

/**
 * PURE — P2.3 · WS4-D1 (D-P3): a dispute WON and then reported LOST (review reason lost_after_won) must be PROTECTED
 * while it waits in review, wherever protection applies:
 *   settlement reversed ('refunded' / 'disputed')     → not applicable (nothing is left to release or pay out)
 *   completed, RELEASED, a net still with the organizer → a reservation (holdActive)
 *   completed, NOT released                            → a hold (holdActive; the row-hold itself is dispute_hold_missing's)
 *   no ledger row / another settlement state            → not judged here (identity / state findings cover them)
 * Flags only an UNPROTECTED record (holdActive not true) — a correctly protected one, or one whose settlement is reversed,
 * is never flagged. Read-only.
 */
export function lostAfterWonProtectionCheck(id: string, d: Doc, ledger: Doc | null): ExceptionInput[] {
  const reasons = Array.isArray(d.reviewReasons) ? d.reviewReasons : []
  if (d.status !== 'won' || !reasons.includes('lost_after_won') || d.holdActive === true || !ledger) return []
  if (ledger.status !== 'completed') return []
  const released = ledger.releaseStatus === 'released'
  if (released) {
    // WS4-C — the net left also excludes dispute partial losses (the shared helper; 0 on every row without one)
    const remaining = Math.max(0, (paise(ledger.netSettlementPaise) ?? 0) - partialReversedNet(ledger) - (paise(rec(ledger.manualRefund).reversedNetPaise) ?? 0))
    if (remaining <= 0) return []
  }
  return [{
    organizerUid: d.organizerUid, eventSlug: null, kind: 'dispute_lost_after_won_unprotected', severity: 'high', state: 'mismatch',
    record: { collection: 'paymentDisputes', id }, observedPaise: paise(d.exposurePaise), sources: [`platformTransactions/${str(d.ptxId) ?? ''}`],
    reason: released
      ? 'Won, then reported LOST: the settlement is released and no reservation protects it — the organizer could withdraw the disputed share.'
      : 'Won, then reported LOST: the settlement is not released and no hold protects it — it could be released.',
  }]
}

/** PURE — an active dispute hold must be on its ledger row (a lost dispute awaiting its reversal is pending). */
export function disputeCheck(id: string, d: Doc, ledger: Doc | null, ctx: { lossAppliedOnRow?: number; partialRow?: Doc | null } = {}): ExceptionInput[] {
  return [...lostAfterWonProtectionCheck(id, d, ledger), ...lossSummaryCheck(id, d, ledger, ctx.lossAppliedOnRow ?? 0, ctx.partialRow), ...disputeHoldCheck(id, d, ledger)]
}

/**
 * PURE — P2.3 · WS4-D3: does the dispute's LOSS SUMMARY agree with the financial evidence? One finding per record
 * (dispute_loss_summary_mismatch, the highest applicable severity, every applicable case named):
 *   A  lost, lossApplied false, but the ledger row is already 'disputed'   → high   (the reversal committed; the record was not finalized)
 *   B  lossApplied, loss.reversed false + debitedPaise 0, row 'disputed' with a reversed net > 0, not reconstructed
 *                                                                           → medium (a legacy understated summary)
 *   C  loss.debitKnown false                                                → info   (the exact debit is not reconstructible)
 *   D  more than one dispute holds this row's reversal (lossApplied), or the summary says attribution 'ambiguous'
 *                                                                           → high   (attribution ambiguous)
 * Never: a genuinely pending loss (row still 'completed'), a refused reversal (row not 'disputed'), a normally finalized or
 * reconstructed summary, ledger_reversed_otherwise (lossApplied false, row not 'disputed'). Read-only: it repairs nothing.
 */
export function lossSummaryCheck(id: string, d: Doc, ledger: Doc | null, lossAppliedOnRow: number, partialRow?: Doc | null): ExceptionInput[] {
  const loss = rec(d.loss)
  const disputed = ledger?.status === 'disputed'
  const cases: Array<{ severity: Severity; text: string }> = []
  // WS4-C — a PARTIAL loss summary against its evidence (the row's disputePartialLoss and the dispute's own negative row;
  // partialRow undefined = not read → the row-level comparison is skipped, never guessed)
  if (d.lossApplied === true && loss.kind === 'partial') cases.push(...partialSummaryCases(id, loss, ledger, partialRow))
  if (d.status === 'lost' && d.lossApplied === false && disputed) cases.push({ severity: 'high', text: 'Reversal committed; dispute record not finalized.' })
  if (d.lossApplied === true && loss.reversed === false && loss.debitedPaise === 0 && loss.source !== 'reconstructed' && disputed && (reversedNetOf(ledger!) ?? 0) > 0) {
    cases.push({ severity: 'medium', text: 'Dispute loss summary understated (records no reversal and no debit, but the row was reversed).' })
  }
  if (loss.debitKnown === false) cases.push({ severity: 'info', text: 'Exact organizer debit is not reconstructible from available evidence.' })
  if ((d.lossApplied === true && lossAppliedOnRow > 1) || loss.attribution === 'ambiguous') cases.push({ severity: 'high', text: 'Reversal attribution is ambiguous (more than one dispute claims this row).' })
  if (!cases.length) return []
  const rank: Record<string, number> = { high: 3, medium: 2, low: 1, info: 0 }
  const severity = cases.reduce<Severity>((s, c) => (rank[c.severity] > rank[s] ? c.severity : s), 'info')
  return [{
    organizerUid: d.organizerUid, eventSlug: null, kind: 'dispute_loss_summary_mismatch', severity, state: 'mismatch', record: { collection: 'paymentDisputes', id },
    expectedPaise: loss.kind === 'partial' ? paise(rec(loss.partial).reversalNetPaise) ?? paise(loss.reversedNetPaise) : ledger ? reversedNetOf(ledger) : null, observedPaise: paise(loss.debitedPaise), sources: str(d.ptxId) ? [`platformTransactions/${str(d.ptxId)}`] : [],
    reason: cases.map(c => c.text).join(' '),
  }]
}

/** PURE — WS4-C: the cases of a partial-loss summary that disagree with the financial evidence (empty ⇒ consistent). */
function partialSummaryCases(id: string, loss: Doc, ledger: Doc | null, partialRow: Doc | null | undefined): Array<{ severity: Severity; text: string }> {
  const c: Array<{ severity: Severity; text: string }> = []
  const p = rec(loss.partial)
  // the ledger transaction records loss.partial; a recovered (reconstructed) summary records reversedNetPaise only
  const share = paise(p.reversalNetPaise) ?? paise(loss.reversedNetPaise)
  const reconstructed = loss.source === 'reconstructed'
  const ids =Array.isArray(rec(ledger?.disputePartialLoss).disputeIds) ? rec(ledger?.disputePartialLoss).disputeIds as unknown[] : []
  if (!ledger || !ids.includes(id)) c.push({ severity: 'high', text: 'Partial loss recorded on the dispute but not on its settlement row (disputePartialLoss).' })
  if (ledger?.status === 'disputed') c.push({ severity: 'high', text: 'Partial and full dispute loss conflict: the row was also reversed in place.' })
  if (partialRow === null) c.push({ severity: 'high', text: 'The partial loss’s negative ledger row does not exist.' })
  else if (partialRow) {
    const n = paise(partialRow.netSettlementPaise)
    if (n === null || share === null || -n !== share) c.push({ severity: 'high', text: 'The partial loss summary’s organizer share differs from its negative ledger row.' })
  }
  // the summary's own debit arithmetic: debited + outstanding (clawback) = share; a clawback exists iff insolvent
  // (a reconstructed summary proves its debit from the clawback itself — loss.debitKnown — and records no clawback fields)
  if (!reconstructed) {
    const debited = paise(loss.debitedPaise), outstanding = paise(p.outstandingPaise) ?? 0, clawId = str(p.clawbackId)
    if (share !== null && debited !== null && debited + outstanding !== share) c.push({ severity: 'medium', text: 'Partial loss summary: debited + clawback outstanding ≠ the organizer share.' })
    if (typeof loss.insolvent === 'boolean' && loss.insolvent !== (clawId !== null)) c.push({ severity: 'medium', text: 'Partial loss summary: the shortfall flag and the clawback record disagree.' })
  }
  return c
}

function disputeHoldCheck(id: string, d: Doc, ledger: Doc | null): ExceptionInput[] {
  const base = { organizerUid: d.organizerUid, eventSlug: null }
  const R = { collection: 'paymentDisputes', id }
  // WS4-D3 — a 'lost, not applied' dispute whose row is ALREADY 'disputed' is not pending: lossSummaryCheck reports it
  if (d.status === 'lost' && d.lossApplied === false && ledger?.status === 'disputed') return []
  if (d.status === 'lost' && d.lossApplied === false) return [{ ...base, kind: 'dispute_loss_pending', severity: 'info', state: 'pending', record: R, observedPaise: paise(d.exposurePaise), reason: 'Lost; the ledger reversal has not been applied yet.' }]
  if (d.holdActive !== true || d.protection !== 'hold') return []
  const ptx = str(d.ptxId)
  if (!ptx || !ledger) return [{ ...base, kind: 'dispute_ledger_missing', severity: 'high', state: 'mismatch', record: R, observedPaise: paise(d.exposurePaise), sources: ptx ? [`platformTransactions/${ptx}`] : [], reason: 'An active dispute hold whose ledger row does not exist.' }]
  return rec(rec(ledger.disputeHolds)[id]) && Object.keys(rec(rec(ledger.disputeHolds)[id])).length ? [] : [{ ...base, kind: 'dispute_hold_missing', severity: 'high', state: 'mismatch', record: R, observedPaise: paise(d.exposurePaise), sources: [`platformTransactions/${ptx}`], reason: 'The dispute holds funds but its ledger row carries no hold for it — the funds could be released.' }]
}

/** PURE — clawback arithmetic: reversal = recovered + outstanding + recovered off-platform (a waiver changes the status only). */
export function clawbackCheck(id: string, d: Doc): ExceptionInput[] {
  const rv = paise(d.reversalAmountPaise), rc = paise(d.recoveredAmountPaise), out = paise(d.outstandingAmountPaise), off = d.offPlatformRecoveredAmountPaise === undefined ? 0 : paise(d.offPlatformRecoveredAmountPaise)
  const R = { collection: 'walletClawbacks', id }
  const base = { organizerUid: d.organizerUid, eventSlug: null }
  if (rv === null || rc === null || out === null || off === null) return [{ ...base, kind: 'malformed_amount', severity: 'medium', state: 'incomplete', record: R, reason: 'The debt’s reversal / recovered / outstanding amounts are missing or not whole paise.' }]
  return rv === rc + out + off ? [] : [{ ...base, kind: 'clawback_arithmetic_mismatch', severity: 'high', state: 'mismatch', record: R, expectedPaise: rv, observedPaise: rc + out + off, reason: 'Recovered + outstanding + recovered off-platform does not equal the reversed amount.' }]
}

/** PURE — a wallet's stored balances must be whole paise before they can be compared (absent inTransit / settled = 0 on legacy wallets). */
export function walletBalanceDefects(w: Doc): string[] {
  const bad: string[] = []
  for (const k of ['pendingPaise', 'availablePaise', 'inTransitPaise', 'settledPaise']) {
    const v = w[k]
    if (v === undefined && (k === 'inTransitPaise' || k === 'settledPaise')) continue
    if (paise(v) === null) bad.push(k)
  }
  return bad
}

// ─── the exception queue's parameters ─────────────────────────────────────────────────────────────────────────────

export const PAGE_DEFAULT = 25
export const PAGE_MAX = 100
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const SLUG_RE = /^[A-Za-z0-9_-]{1,160}$/
const RUPEES_RE = /^\d{1,10}(\.\d{1,2})?$/
export function rupeesToPaise(t: string): number | null {
  const s = t.trim(); if (!RUPEES_RE.test(s)) return null
  const [r, p = ''] = s.split('.'); return Number(r) * 100 + Number((p + '00').slice(0, 2))
}

export interface ExceptionFilter {
  group: Group | null; category: string | null; kind: string | null; severity: Severity | null; state: ExceptionState | null
  organizerUid: string | null; eventSlug: string | null; minPaise: number | null; maxPaise: number | null
  offset: number; limit: number
}

export function parseExceptionFilter(get: (k: string) => string | null): { ok: true; f: ExceptionFilter } | { ok: false; field: string; error: string } {
  const s = (k: string) => (get(k) ?? '').trim()
  const group = s('group') || null
  if (group && !(GROUPS as readonly string[]).includes(group)) return { ok: false, field: 'group', error: `group must be one of: ${GROUPS.join(', ')}.` }
  const category = s('category') || null
  if (category && !/^[a-z_]{1,60}$/.test(category)) return { ok: false, field: 'category', error: 'The category is not valid.' }
  const kind = s('kind') || null
  if (kind && !/^[a-z_]{1,60}$/.test(kind)) return { ok: false, field: 'kind', error: 'The exception type is not valid.' }
  const severity = s('severity') || null
  if (severity && !(SEVERITIES as readonly string[]).includes(severity)) return { ok: false, field: 'severity', error: `severity must be one of: ${SEVERITIES.join(', ')}.` }
  const state = s('state') || null
  if (state && !['mismatch', 'pending', 'incomplete', 'potential_duplicate', 'failed'].includes(state)) return { ok: false, field: 'state', error: 'state must be mismatch, pending, incomplete, potential_duplicate or failed.' }
  const organizerUid = s('organizer') || null
  if (organizerUid && !ID_RE.test(organizerUid)) return { ok: false, field: 'organizer', error: 'The organizer is not valid.' }
  const eventSlug = s('event') || null
  if (eventSlug && !SLUG_RE.test(eventSlug)) return { ok: false, field: 'event', error: 'The event is not valid.' }
  const minRaw = s('min'), maxRaw = s('max')
  const minPaise = minRaw ? rupeesToPaise(minRaw) : null, maxPaise = maxRaw ? rupeesToPaise(maxRaw) : null
  if (minRaw && minPaise === null) return { ok: false, field: 'min', error: 'Minimum amount must be rupees with at most two decimals.' }
  if (maxRaw && maxPaise === null) return { ok: false, field: 'max', error: 'Maximum amount must be rupees with at most two decimals.' }
  if (minPaise !== null && maxPaise !== null && minPaise > maxPaise) return { ok: false, field: 'min', error: 'Minimum amount is above the maximum amount.' }
  const cRaw = s('cursor'), lRaw = s('limit')
  const offset = cRaw ? Number(cRaw) : 0, limit = lRaw ? Number(lRaw) : PAGE_DEFAULT
  if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) return { ok: false, field: 'cursor', error: 'The page cursor is not valid — reload the list.' }
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return { ok: false, field: 'limit', error: `Page size must be 1–${PAGE_MAX}.` }
  return { ok: true, f: { group: group as Group | null, category, kind, severity: severity as Severity | null, state: state as ExceptionState | null, organizerUid, eventSlug, minPaise, maxPaise, offset, limit } }
}

/** The amount an exception is filtered on: |difference| when known, else the expected or observed amount. */
export const filterAmountOf = (x: ReconException): number | null => (x.differencePaise !== null ? Math.abs(x.differencePaise) : x.expectedPaise ?? x.observedPaise)

export function applyExceptionFilter(xs: ReconException[], f: ExceptionFilter): ReconException[] {
  return xs.filter(x =>
    (!f.group || x.group === f.group) && (!f.category || x.category === f.category) && (!f.kind || x.kind === f.kind) &&
    (!f.severity || x.severity === f.severity) && (!f.state || x.state === f.state) &&
    (!f.organizerUid || x.organizerUid === f.organizerUid) && (!f.eventSlug || x.eventSlug === f.eventSlug) &&
    (f.minPaise === null || ((filterAmountOf(x) ?? -1) >= f.minPaise)) && (f.maxPaise === null || (filterAmountOf(x) !== null && (filterAmountOf(x) as number) <= f.maxPaise)))
}

/** Deterministic order: severity, group, category, kind, record. */
export const sortExceptions = (xs: ReconException[]) => [...xs].sort((a, b) =>
  SEV_RANK[a.severity] - SEV_RANK[b.severity] || GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || a.category.localeCompare(b.category) || a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref))
