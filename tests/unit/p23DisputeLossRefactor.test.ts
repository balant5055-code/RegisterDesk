// P2.3 · WS4-B step 1 — the behaviour-preserving extraction of the dispute LOSS path: fullLossBlockers is proven identical to
// the ORIGINAL handleDisputeEvent closure (kept below verbatim as the oracle) over an exhaustive input grid, and the webhook
// is pinned to the single extracted applyDisputeLoss. Behaviour on real Firestore: tests/emulator/p23DisputeLossRefactor.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { fullLossBlockers } from '@/lib/disputes/disputeLossEligibility'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

/** THE ORIGINAL closure (lib/disputes/paymentDisputes.ts before WS4-B step 1), verbatim apart from its free variables becoming parameters. */
function originalLossBlockers(identityOk: boolean, problems: string[], ptx: Record<string, unknown> | null, charged: number, ev: { amountPaise: number }, remainingCharge: number): string[] {
  const b: string[] = []
  if (!identityOk) b.push('identity_unverified')
  if (problems.length) b.push(...problems)
  if (ptx?.status === 'refunded' || ptx?.status === 'disputed') b.push('ledger_already_reversed')
  else if (ptx?.status !== 'completed') b.push('settlement_state_unknown')
  if (ptx?.manualRefund) b.push('manual_refund_present')
  if (charged <= 0 || ev.amountPaise !== remainingCharge) b.push('partial_or_mismatched_dispute_amount')
  return [...new Set(b)]
}

describe('fullLossBlockers ≡ the original lossBlockers closure', () => {
  it('identical result — codes AND order — over every combination of the inputs it reads', () => {
    const problemSets = [[], ['amount_invalid'], ['payment_unknown', 'amount_invalid'], ['identity_unverified'], ['payment_unknown', 'payment_unknown'], ['manual_refund_present', 'currency_not_inr'], ['ledger_already_reversed']]
    const rows: Array<Record<string, unknown> | null> = [null, {}, { status: 'completed' }, { status: 'refunded' }, { status: 'disputed' }, { status: 'pending' }, { status: undefined },
      { status: 'completed', manualRefund: { reversedNetPaise: 1 } }, { status: 'disputed', manualRefund: true }, { status: 'completed', manualRefund: 0 }, { status: 'completed', manualRefund: '' }]
    let n = 0
    for (const identityOk of [true, false])
      for (const problems of problemSets)
        for (const ptx of rows)
          for (const charged of [0, 1_000, -5])
            for (const amount of [1_000, 900, 0])
              for (const remaining of [1_000, 900, 0]) {
                const expected = originalLossBlockers(identityOk, [...problems], ptx, charged, { amountPaise: amount }, remaining)
                const actual = fullLossBlockers({ identityOk, problems, settlementStatus: ptx?.status, manualRefund: ptx?.manualRefund, chargedPaise: charged, disputedPaise: amount, remainingChargePaise: remaining })
                expect(actual, JSON.stringify({ identityOk, problems, ptx, charged, amount, remaining })).toEqual(expected)
                n++
              }
    expect(n).toBe(2 * 7 * 11 * 3 * 3 * 3)
  })
  it('a clean, conclusive full loss has no blocker; the canonical codes are unchanged', () => {
    expect(fullLossBlockers({ identityOk: true, problems: [], settlementStatus: 'completed', manualRefund: undefined, chargedPaise: 1_000, disputedPaise: 1_000, remainingChargePaise: 1_000 })).toEqual([])
    expect(fullLossBlockers({ identityOk: false, problems: ['payment_unknown'], settlementStatus: undefined, manualRefund: true, chargedPaise: 0, disputedPaise: 5, remainingChargePaise: 0 }))
      .toEqual(['identity_unverified', 'payment_unknown', 'settlement_state_unknown', 'manual_refund_present', 'partial_or_mismatched_dispute_amount'])
  })
  it('the pure module imports nothing (no Admin SDK, no money module)', () => {
    expect(src('lib/disputes/disputeLossEligibility.ts')).not.toMatch(/^import /m)
  })
})

describe('the webhook uses the ONE extracted loss path (SOURCE)', () => {
  const s = src('lib/disputes/paymentDisputes.ts')
  const code = s.replace(/^\s*\/\/.*$/gm, '').replace(/^\s*(\/\*\*|\*).*$/gm, '')                  // line and doc comments out
  const fn = code.slice(code.indexOf('export async function applyDisputeLoss('), code.indexOf('export async function recordUnkeyedDisputeEvent('))
  it('handleDisputeEvent delegates the loss to applyDisputeLoss(ev.disputeId, run.reverse) and maps a refusal to the same outcome as before', () => {
    expect(code.match(/applyDisputeLoss\(/g)).toHaveLength(2)                                       // its definition + the webhook's call
    expect(code).toContain('const applied = await applyDisputeLoss(ev.disputeId, run.reverse)')
    expect(code).toContain("if (applied.refused) return { ...run.outcome, change: 'review', reviewReasons: ['loss_reversal_refused'] }")
    expect(code).toContain('const lossBlockers = (): string[] => fullLossBlockers({')
  })
  it('exactly ONE reversal call site in the module, inside applyDisputeLoss, then transaction 3 — never before the reversal', () => {
    expect(code.match(/reversePlatformTransactionAndDebit\(/g)).toHaveLength(1)
    expect(fn).toContain("result = await reversePlatformTransactionAndDebit(ptxId, 'disputed', opts)")                 // step 3: optional fence pass-through only
    expect(fn).toContain('export async function applyDisputeLoss(disputeId: string, ptxId: string, opts?: ReverseAndDebitOptions): Promise<{ refused: boolean }> {')
    expect(fn.indexOf("reversePlatformTransactionAndDebit(ptxId, 'disputed', opts)")).toBeLessThan(fn.indexOf('await adminDb.runTransaction('))
    expect(fn.match(/adminDb\.runTransaction\(/g)).toHaveLength(1)
  })
  it('the moved body keeps every existing branch: refusal, transient rethrow, idempotency, own result, reconstruction, ambiguity, ledger_reversed_otherwise, hold delete', () => {
    for (const t of [
      "if (/^(MANUAL_REFUND_PRESENT|REVERSAL_BUCKET_UNKNOWN)/.test(msg)) {",
      "await ref.update({ reviewOpen: true, reviewReasons: FieldValue.arrayUnion('loss_reversal_refused'), lossError: msg.slice(0, 200), updatedAt: FieldValue.serverTimestamp() })",
      "captureFinancialError(err, { scope: 'razorpay.dispute.loss_reversal_refused', disputeId: disputeId })",
      'throw err',
      "if (!snap.exists || snap.get('lossApplied') === true) return",
      "loss: { reversed: true, debitedPaise: result.debited, insolvent: result.insolvent, rowStatus: str(row?.status), at: Timestamp.now(), debitKnown: true, reversedByThisDelivery: true },",
      'const rebuilt = rowDisputed ? reconstructLossSummary({ ptxId: ptxRef.id, row, clawback: clawSnap.exists ? clawSnap.data() as Record<string, unknown> : null }) : null',
      "reviewReasons: FieldValue.arrayUnion('loss_attribution_ambiguous')",
      "reviewReasons: FieldValue.arrayUnion('ledger_reversed_otherwise'),",
      'tx.update(rowSnap.ref, { [`disputeHolds.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })',
      'return { refused: true }', 'return { refused: false }',
    ]) expect(fn, t).toContain(t)
    expect(fn).not.toMatch(/\bev\.|\brun\./)                                                       // no webhook state leaks into the shared path
  })
})
