// RD-FIN-505 · PURE plan for the ONE historical wallet repair approved on 2026-12-10. No Firestore, no I/O.
//
// ═══ THE INCIDENT (forensic report 2026-12-10, re-verified against production read-only) ═══════════════════
// On 2026-08-16 six registrations of `noyyal-marathon-2026` were refunded AFTER their ledger rows had been
// released. The reversal code deployed then (computeWalletDebit, pending-first) took their net — 50,500 paise —
// out of pendingPaise instead of recovering it from released money. pendingPaise therefore no longer backs the
// two still-unreleased rows (75,000 paise), and the release job refuses both (INSUFFICIENT) on every run.
// Fixed for new refunds in 9673d8b (walletBucketForRelease); this repairs the historical state only.
//
// ═══ THE REPAIR — the EXISTING clawback model, nothing new ══════════════════════════════════════════════════
//   • pendingPaise 24,500 → 75,000: the 50,500 wrongly taken from pending is put back, so pending again equals
//     the nets of the unreleased rows (lib/reconciliation/walletBuckets.ts expectedPending).
//   • six walletClawbacks (one per refunded released row, deterministic id clawback_{transactionId}, reason
//     'refund', status 'open', outstanding = that row's net): the ₹505 the organizer was paid for refunded
//     registrations is recorded as debt. lib/reconciliation/wallets.ts counts open debt as wallet-held
//     (clawbackWalletHeldPaise), so the balance identity holds immediately after the repair.
//   • NOTHING else: no ledger row, refund, registration or settlement is written; no money is released. A LATER,
//     separately authorised release (lib/settlements/releaseFunds.ts, unchanged) recovers the debt inside its own
//     transaction (lib/clawbacks/recoveryPlan.ts) and credits only the remainder — 24,500 paise — to available.
//
// Every expected value is pinned below. Any difference from this baseline refuses the repair.

import { planClawbackRecovery } from '@/lib/clawbacks/recoveryPlan'

export const RD_FIN_505_REPAIR_ID = 'RD-FIN-505-2026-12'
/** adminAuditLogs/{id} — the durable idempotency marker. Written with create(): a second commit cannot succeed. */
export const RD_FIN_505_MARKER_ID = 'finance_repair_RD-FIN-505-2026-12'

export interface AffectedRow { transactionId: string; registrationId: string; refundId: string; netPaise: number }
export interface BlockedRow  { transactionId: string; registrationId: string; netPaise: number }

export const RD_FIN_505_BASELINE = {
  organizerUid: '6WwbkmjkjecWypPJMGJRncm29f22',
  eventSlug:    'noyyal-marathon-2026',
  wallet: { pendingPaise: 24_500, availablePaise: 0, inTransitPaise: 0, settledPaise: 33_226_100 },
  /** The six refunds of ALREADY-RELEASED rows whose reversal was taken from pending. */
  affected: [
    { transactionId: 'ptx_17852641-9f86-4050-91db-45832eeb1eaf', registrationId: '17852641-9f86-4050-91db-45832eeb1eaf', refundId: 'rfnd_TQSGKZY5aLVOcO', netPaise: 100 },
    { transactionId: 'ptx_84a92bee-4734-4794-b1c1-7e19451a036d', registrationId: '84a92bee-4734-4794-b1c1-7e19451a036d', refundId: 'rfnd_TQSTJUruhUxNJD', netPaise: 100 },
    { transactionId: 'ptx_c7a7ade0-9d04-4609-b59a-edcb7c0130bd', registrationId: 'c7a7ade0-9d04-4609-b59a-edcb7c0130bd', refundId: 'rfnd_TQSTszAp3G87E5', netPaise: 100 },
    { transactionId: 'ptx_c7d33c80-887f-45b9-9dc8-0fe9c0ae7c55', registrationId: 'c7d33c80-887f-45b9-9dc8-0fe9c0ae7c55', refundId: 'rfnd_TQSLtRVwVrnI0U', netPaise: 100 },
    { transactionId: 'ptx_d1b07a38-9fe0-4ad1-9602-c6c7c97e3a08', registrationId: 'd1b07a38-9fe0-4ad1-9602-c6c7c97e3a08', refundId: 'rfnd_TQSTc2XQ7HABLX', netPaise: 100 },
    { transactionId: 'ptx_ca16b54a-2494-4748-bc66-8b12dad4bc33', registrationId: 'ca16b54a-2494-4748-bc66-8b12dad4bc33', refundId: 'rfnd_TQSMs43Z4W4Ofz', netPaise: 50_000 },
  ] as readonly AffectedRow[],
  /** The two unreleased rows the release job refuses today. */
  blocked: [
    { transactionId: 'ptx_ad0274ba-34f4-48d6-9cad-717e37eb1103', registrationId: 'ad0274ba-34f4-48d6-9cad-717e37eb1103', netPaise: 50_000 },
    { transactionId: 'ptx_454f4f2c-459c-4b1b-8660-58874dd15ca9', registrationId: '454f4f2c-459c-4b1b-8660-58874dd15ca9', netPaise: 25_000 },
  ] as readonly BlockedRow[],
  debtPaise:          50_500,
  pendingAfterPaise:  75_000,
  netPayablePaise:    24_500,
} as const

/** The id lib/clawbacks/clawbackService.ts `clawbackId()` gives (pinned equal by the emulator suite). */
export const repairClawbackId = (transactionId: string) => `clawback_${transactionId}`

type Doc = Record<string, unknown>

/** Everything the plan reads, as plain data (Admin SDK snapshot data, or read-only API data). */
export interface RepairSnapshot {
  markerExists:         boolean
  wallet:               Doc | null
  transactions:         Record<string, Doc | null>   // affected + blocked, by transaction id
  refunds:              Record<string, Doc | null>   // by refund id
  registrations:        Record<string, Doc | null>   // by registration id
  /** EVERY ledger row of the organizer whose releaseStatus is 'pending' or 'held' (id + data). */
  unreleasedRows:       Array<{ id: string; data: Doc }>
  /** EVERY walletClawbacks document of the organizer (id + status). */
  organizerClawbacks:   Array<{ id: string; status: unknown }>
}

export interface RepairClawback {
  clawbackId: string; transactionId: string; registrationId: string; refundId: string; amountPaise: number
}

export interface RepairPlan {
  repairId:     string
  organizerUid: string
  eventSlug:    string
  wallet: { pendingBeforePaise: number; pendingAfterPaise: number; availablePaise: number; inTransitPaise: number; settledPaise: number }
  clawbacks:    RepairClawback[]
  debtPaise:    number
  unreleasedNetPaise: number
  /** What a later, separately authorised release would do (the release job's own recovery plan, simulated). */
  expectedRelease: {
    steps: Array<{ transactionId: string; releasePaise: number; recoveredPaise: number; creditedPaise: number }>
    recoveredPaise: number
    creditedAvailablePaise: number
    pendingAfterPaise: number
  }
}

export type RepairPlanResult = { ok: true; plan: RepairPlan } | { ok: false; errors: string[] }

const isObj = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v)

/** Commit-time milliseconds from an Admin SDK Timestamp, a Date, an ISO string or `{ value: ISO }`. null = unreadable. */
export function timeMs(v: unknown): number | null {
  if (!v) return null
  if (typeof (v as { toMillis?: unknown }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis()
  if (v instanceof Date) return v.getTime()
  const s = typeof v === 'string' ? v : isObj(v) && typeof v.value === 'string' ? v.value : null
  if (!s) return null
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? ms : null
}

const hasReversalState = (row: Doc) =>
  row.manualRefund != null || row.gatewayPartialRefund != null || row.disputePartialLoss != null

/**
 * The repair plan, or every reason it is refused. PURE: the same input always gives the same answer, and
 * nothing here can write. Refuses on ANY difference from the forensic baseline.
 */
export function planRd505Repair(s: RepairSnapshot): RepairPlanResult {
  const B = RD_FIN_505_BASELINE
  const errors: string[] = []
  const err = (m: string) => { errors.push(m) }

  // ── 1. Never twice ──
  if (s.markerExists) return { ok: false, errors: ['ALREADY_APPLIED: the repair marker exists — the repair has been applied'] }

  // ── 2. Wallet: exactly the baseline ──
  const w = s.wallet
  if (!w) err('WALLET_MISSING')
  else {
    if (w.organizerUid !== undefined && w.organizerUid !== B.organizerUid) err(`WALLET_ORGANIZER_MISMATCH:${String(w.organizerUid)}`)
    for (const [k, v] of Object.entries(B.wallet)) {
      const actual = k === 'inTransitPaise' && w[k] === undefined ? 0 : w[k]
      if (actual !== v) err(`WALLET_${k}_UNEXPECTED: expected ${v}, found ${String(actual)}`)
    }
  }

  // ── 3. Each affected row: a refunded, RELEASED registration row whose full refund happened after its release ──
  for (const a of B.affected) {
    const row = s.transactions[a.transactionId]
    const ref = s.refunds[a.refundId]
    const reg = s.registrations[a.registrationId]
    const tag = a.transactionId
    if (!row) { err(`TX_MISSING:${tag}`); continue }
    if (row.organizerUid !== B.organizerUid) err(`TX_ORGANIZER_MISMATCH:${tag}`)
    if (row.entityId !== B.eventSlug)        err(`TX_EVENT_MISMATCH:${tag}`)
    if (row.sourceType !== 'registration' || row.sourceId !== a.registrationId) err(`TX_SOURCE_MISMATCH:${tag}`)
    if (row.status !== 'refunded')           err(`TX_STATUS_UNEXPECTED:${tag}:${String(row.status)}`)
    if (row.releaseStatus !== 'released')    err(`TX_NOT_RELEASED:${tag}:${String(row.releaseStatus)}`)
    if (row.netSettlementPaise !== a.netPaise) err(`TX_NET_MISMATCH:${tag}: expected ${a.netPaise}, found ${String(row.netSettlementPaise)}`)
    if (hasReversalState(row))               err(`TX_HAS_PARTIAL_REVERSAL_STATE:${tag}`)
    const releasedMs = timeMs(row.releasedAt)
    if (releasedMs === null)                 err(`TX_RELEASED_AT_UNREADABLE:${tag}`)
    if (s.organizerClawbacks.some(c => c.id === repairClawbackId(a.transactionId))) err(`CLAWBACK_ALREADY_EXISTS:${repairClawbackId(a.transactionId)}`)

    if (!ref) { err(`REFUND_MISSING:${a.refundId}`); continue }
    if (ref.status !== 'processed')          err(`REFUND_NOT_PROCESSED:${a.refundId}:${String(ref.status)}`)
    if (ref.ledgerReversed !== true)         err(`REFUND_NOT_LEDGER_REVERSED:${a.refundId}`)
    if (ref.registrationId !== a.registrationId) err(`REFUND_REGISTRATION_MISMATCH:${a.refundId}`)
    if (ref.organizerUid !== B.organizerUid) err(`REFUND_ORGANIZER_MISMATCH:${a.refundId}`)
    if (ref.eventSlug !== B.eventSlug)       err(`REFUND_EVENT_MISMATCH:${a.refundId}`)
    if (ref.gatewayPaymentId !== row.gatewayPaymentId) err(`REFUND_PAYMENT_MISMATCH:${a.refundId}`)
    const charged = isObj(row.financials) ? row.financials.chargeAmountPaise : undefined
    if (typeof charged !== 'number' || ref.amountPaise !== charged) err(`REFUND_NOT_FULL:${a.refundId}: refund ${String(ref.amountPaise)}, charged ${String(charged)}`)

    if (!reg) { err(`REGISTRATION_MISSING:${a.registrationId}`); continue }
    if (reg.paymentStatus !== 'refunded')    err(`REGISTRATION_NOT_REFUNDED:${a.registrationId}:${String(reg.paymentStatus)}`)
    if (reg.refundId !== a.refundId)         err(`REGISTRATION_REFUND_ID_MISMATCH:${a.registrationId}`)
    const refundedMs = timeMs(reg.refundedAt)
    // The defect only applies to a refund made AFTER the release (before it, pending-first was correct).
    if (refundedMs === null || releasedMs === null || !(refundedMs > releasedMs)) err(`REFUND_NOT_AFTER_RELEASE:${a.refundId}`)
  }

  // ── 4. The two blocked rows: completed, unreleased, full net releasable ──
  for (const b of B.blocked) {
    const row = s.transactions[b.transactionId]
    const tag = b.transactionId
    if (!row) { err(`BLOCKED_TX_MISSING:${tag}`); continue }
    if (row.organizerUid !== B.organizerUid) err(`BLOCKED_TX_ORGANIZER_MISMATCH:${tag}`)
    if (row.sourceId !== b.registrationId)   err(`BLOCKED_TX_SOURCE_MISMATCH:${tag}`)
    if (row.status !== 'completed')          err(`BLOCKED_TX_STATUS_UNEXPECTED:${tag}:${String(row.status)}`)
    if (row.releaseStatus !== 'pending')     err(`BLOCKED_TX_RELEASE_STATUS_UNEXPECTED:${tag}:${String(row.releaseStatus)}`)
    if (row.netSettlementPaise !== b.netPaise) err(`BLOCKED_TX_NET_MISMATCH:${tag}`)
    // No manual / partial-gateway / dispute reversal state ⇒ the release job releases the full net (lib/settlements/releaseAmount.ts)
    if (hasReversalState(row)) err(`BLOCKED_TX_RELEASABLE_MISMATCH:${tag}`)
  }

  // ── 5. Organizer-wide: the ONLY unreleased completed rows are the two blocked ones; no clawbacks exist ──
  const live = s.unreleasedRows.filter(r => r.data.status === 'completed')
  const liveIds = live.map(r => r.id).sort()
  const blockedIds = B.blocked.map(b => b.transactionId).sort()
  if (JSON.stringify(liveIds) !== JSON.stringify(blockedIds)) err(`UNRELEASED_SET_UNEXPECTED: ${liveIds.join(',') || '(none)'}`)
  for (const r of live) if (hasReversalState(r.data)) err(`UNRELEASED_ROW_HAS_REVERSAL_STATE:${r.id}`)
  const unreleasedNet = live.reduce((sum, r) => sum + (typeof r.data.netSettlementPaise === 'number' ? r.data.netSettlementPaise : NaN), 0)
  if (unreleasedNet !== B.pendingAfterPaise) err(`UNRELEASED_NET_UNEXPECTED: expected ${B.pendingAfterPaise}, found ${unreleasedNet}`)
  if (s.organizerClawbacks.length !== 0) err(`ORGANIZER_HAS_CLAWBACKS: ${s.organizerClawbacks.map(c => `${c.id}(${String(c.status)})`).join(',')}`)

  // ── 6. Arithmetic ──
  const debt = B.affected.reduce((sum, a) => sum + a.netPaise, 0)
  if (debt !== B.debtPaise) err(`DEBT_ARITHMETIC: ${debt}`)
  if (B.wallet.pendingPaise + debt !== B.pendingAfterPaise) err('PENDING_ARITHMETIC')

  if (errors.length) return { ok: false, errors }

  // ── Plan + the release job's own recovery, simulated (oldest paidAt first, as the job orders them) ──
  const clawbacks: RepairClawback[] = B.affected.map(a => ({
    clawbackId: repairClawbackId(a.transactionId), transactionId: a.transactionId, registrationId: a.registrationId, refundId: a.refundId, amountPaise: a.netPaise,
  }))
  const order = [...B.blocked].sort((x, y) => (timeMs(s.transactions[x.transactionId]!.paidAt) ?? 0) - (timeMs(s.transactions[y.transactionId]!.paidAt) ?? 0))
  let debts = clawbacks.map(c => ({ id: c.clawbackId, outstandingPaise: c.amountPaise, createdAtMs: 0 }))
  const steps: RepairPlan['expectedRelease']['steps'] = []
  for (const b of order) {
    const p = planClawbackRecovery(b.netPaise, debts)
    steps.push({ transactionId: b.transactionId, releasePaise: b.netPaise, recoveredPaise: p.recoveredPaise, creditedPaise: p.creditedPaise })
    const left = new Map(p.takes.map(t => [t.id, t.remainingPaise]))
    debts = debts.map(d => ({ ...d, outstandingPaise: left.get(d.id) ?? d.outstandingPaise }))
  }
  const credited = steps.reduce((sum, x) => sum + x.creditedPaise, 0)
  const recovered = steps.reduce((sum, x) => sum + x.recoveredPaise, 0)

  return {
    ok: true,
    plan: {
      repairId: RD_FIN_505_REPAIR_ID, organizerUid: B.organizerUid, eventSlug: B.eventSlug,
      wallet: { pendingBeforePaise: B.wallet.pendingPaise, pendingAfterPaise: B.pendingAfterPaise, availablePaise: B.wallet.availablePaise, inTransitPaise: B.wallet.inTransitPaise, settledPaise: B.wallet.settledPaise },
      clawbacks, debtPaise: debt, unreleasedNetPaise: unreleasedNet,
      expectedRelease: { steps, recoveredPaise: recovered, creditedAvailablePaise: credited, pendingAfterPaise: B.pendingAfterPaise - steps.reduce((s2, x) => s2 + x.releasePaise, 0) },
    },
  }
}

const inr = (p: number) => `₹${(p / 100).toFixed(2)}`

/** Human-readable dry-run report (paise + rupees). */
export function formatRd505Plan(r: RepairPlanResult): string {
  if (!r.ok) return ['RD-FIN-505 DRY RUN — REFUSED. Nothing would be written.', ...r.errors.map(e => `  ✗ ${e}`)].join('\n')
  const p = r.plan
  const L: string[] = []
  L.push(`RD-FIN-505 DRY RUN — repair ${p.repairId} (read-only; NOTHING was written)`)
  L.push(`Organizer: ${p.organizerUid}   Event: ${p.eventSlug}`)
  L.push('')
  L.push('Historical refunds of ALREADY-RELEASED rows (reversal wrongly taken from pending):')
  for (const c of p.clawbacks) L.push(`  ${c.refundId}  ${c.transactionId}  release status before refund: released  net ${c.amountPaise} paise (${inr(c.amountPaise)})  → ${c.clawbackId}`)
  L.push(`  Total historical clawback: ${p.clawbacks.map(c => c.amountPaise).join(' + ')} = ${p.debtPaise} paise (${inr(p.debtPaise)})`)
  L.push('')
  L.push(`Wallet pendingPaise:   current ${p.wallet.pendingBeforePaise} (${inr(p.wallet.pendingBeforePaise)})  →  proposed ${p.wallet.pendingBeforePaise} + ${p.debtPaise} = ${p.wallet.pendingAfterPaise} (${inr(p.wallet.pendingAfterPaise)})`)
  L.push(`  = Σ unreleased completed rows ${p.unreleasedNetPaise} paise (${inr(p.unreleasedNetPaise)})`)
  L.push(`Wallet availablePaise: ${p.wallet.availablePaise} (unchanged)   inTransitPaise: ${p.wallet.inTransitPaise} (unchanged)   settledPaise: ${p.wallet.settledPaise} (unchanged)`)
  L.push(`Proposed clawback debt: ${p.clawbacks.length} records, ${p.debtPaise} paise (${inr(p.debtPaise)}), status open`)
  L.push('')
  L.push('Expected result of a LATER, separately authorised release (release job unchanged; simulated):')
  for (const s of p.expectedRelease.steps) L.push(`  ${s.transactionId}: release ${s.releasePaise} → debt recovered ${s.recoveredPaise}, credited to available ${s.creditedPaise}`)
  L.push(`  Debt recovered: ${p.expectedRelease.recoveredPaise} paise. Pending after: ${p.expectedRelease.pendingAfterPaise}.`)
  L.push(`  Net additional organizer payable: ${p.wallet.pendingAfterPaise} − ${p.debtPaise} = ${p.expectedRelease.creditedAvailablePaise} paise (${inr(p.expectedRelease.creditedAvailablePaise)})`)
  return L.join('\n')
}
