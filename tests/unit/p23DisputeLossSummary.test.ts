// P2.3 · WS4-D3 — dispute loss-summary RECONSTRUCTION (pure) and the dispute_loss_summary_mismatch reconciliation finding,
// plus transaction 3's write boundary pinned on SOURCE. Real Firestore: tests/emulator/p23DisputeLossSummary.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { reconstructLossSummary, reversedNetOf, untouchedDisputeClawbackDebit } from '@/lib/disputes/disputeLossSummary'
import { disputeCheck, lossSummaryCheck } from '@/lib/finance/reconciliation/reconRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const PTX = 'ptx_reg1'
const T0 = { seconds: 1_790_000_000, nanoseconds: 123_000 }, T1 = { seconds: 1_790_000_500, nanoseconds: 0 }
const row = (o: Record<string, unknown> = {}) => ({ status: 'disputed', organizerUid: 'org1', netSettlementPaise: 9_000, releaseStatus: 'released', ...o })
/** exactly what writeClawbackOnShortfall creates for reversal 9,000 with 2,000 debited */
const claw = (o: Record<string, unknown> = {}) => ({ clawbackId: `clawback_${PTX}`, organizerUid: 'org1', sourceType: 'registration', sourceId: 'reg1', transactionId: PTX, reversalAmountPaise: 9_000, recoveredAmountPaise: 2_000, outstandingAmountPaise: 7_000, status: 'partially_recovered', reason: 'dispute', createdAt: T0, updatedAt: T0, resolvedAt: null, resolvedBy: null, ...o })
const R = (rowDoc: Record<string, unknown> | null, c: Record<string, unknown> | null = null) => reconstructLossSummary({ ptxId: PTX, row: rowDoc, clawback: c })

describe('reconstructLossSummary — the authoritative evidence only', () => {
  it('1 · disputed row, no clawback → the whole reversed net was debited (exact)', () => {
    expect(R(row())).toEqual({ ok: true, summary: { reversed: true, reversedNetPaise: 9_000, debitedPaise: 9_000, insolvent: false, debitKnown: true, rowStatus: 'disputed', source: 'reconstructed', reversedByThisDelivery: false, evidence: 'no_clawback' } })
    expect(R(row({ gatewayPartialRefund: { reversedNetPaise: 3_000 } })).ok && (R(row({ gatewayPartialRefund: { reversedNetPaise: 3_000 } })) as { summary: { debitedPaise: number } }).summary.debitedPaise).toBe(6_000)
  })
  it('2 · disputed row + the UNTOUCHED matching clawback → insolvent, debit = its initial recovered amount (exact); a zero debit too', () => {
    expect(R(row(), claw())).toMatchObject({ ok: true, summary: { reversed: true, insolvent: true, debitedPaise: 2_000, debitKnown: true, evidence: 'clawback_untouched' } })
    expect(R(row(), claw({ recoveredAmountPaise: 0, outstandingAmountPaise: 9_000, status: 'open' }))).toMatchObject({ ok: true, summary: { debitedPaise: 0, insolvent: true, debitKnown: true } })
  })
  it('3 · a clawback CHANGED since the reversal (release recovery, off-platform, waived) → insolvent, debit UNKNOWN (null), never the current recovered amount', () => {
    for (const changed of [
      { updatedAt: T1, recoveredAmountPaise: 5_000, outstandingAmountPaise: 4_000, lastRecovery: { amountPaise: 3_000 } },   // release recovery
      { updatedAt: T1, offPlatformRecoveredAmountPaise: 1_000, offPlatformRecoveries: { r: {} }, outstandingAmountPaise: 6_000 }, // off-platform
      { updatedAt: T1, status: 'waived', resolvedAt: T1, resolvedBy: 'admin' },                                                  // waived
      { updatedAt: T1 },                                                                                                         // timestamp alone
      { lastRecovery: { amountPaise: 1 } },                                                                                       // structure alone
      { status: 'recovered' },
    ]) expect(R(row(), claw(changed)), JSON.stringify(changed)).toMatchObject({ ok: true, summary: { reversed: true, insolvent: true, debitedPaise: null, debitKnown: false, evidence: 'clawback_changed_since_reversal' } })
  })
  it('4 / 5 · a clawback that is not THIS reversal\'s (other row, reason, organizer or amount) → ambiguous: insolvent and debit unknown', () => {
    for (const other of [{ transactionId: 'ptx_other' }, { reason: 'refund' }, { organizerUid: 'org2' }, { reversalAmountPaise: 8_000, outstandingAmountPaise: 6_000 }])
      expect(R(row(), claw(other)), JSON.stringify(other)).toMatchObject({ ok: true, summary: { reversed: true, insolvent: null, debitedPaise: null, debitKnown: false, evidence: 'clawback_not_this_reversal' } })
  })
  it('6 / 7 / 8 · no row, a completed row, a refunded row → NOT reconstructed (pending / refusal / ledger_reversed_otherwise are kept)', () => {
    expect(R(null)).toEqual({ ok: false, reason: 'row_missing' })
    for (const status of ['completed', 'refunded', 'pending']) expect(R(row({ status }), claw()), status).toEqual({ ok: false, reason: 'row_not_disputed' })
  })
  it('9 / 10 · negative, non-integer or inconsistent amounts are never used; integer paise only', () => {
    for (const bad of [{ netSettlementPaise: -1 }, { netSettlementPaise: 90.5 }, { netSettlementPaise: '9000' }, { gatewayPartialRefund: { reversedNetPaise: 9_001 } }, { gatewayPartialRefund: { reversedNetPaise: -5 } }])
      expect(R(row(bad)), JSON.stringify(bad)).toMatchObject({ ok: true, summary: { reversed: true, reversedNetPaise: null, debitedPaise: null, insolvent: null, debitKnown: false, evidence: 'row_amounts_invalid' } })
    expect(reversedNetOf(row({ gatewayPartialRefund: { reversedNetPaise: 0 } }))).toBe(9_000)
    expect(reversedNetOf(row({ gatewayPartialRefund: { reversedNetPaise: 9_000 } }))).toBe(0)
    // a clawback whose recovered + outstanding does not equal its reversal is not trusted
    expect(untouchedDisputeClawbackDebit({ ptxId: PTX, row: row(), clawback: claw({ recoveredAmountPaise: 2_500 }), reversedNetPaise: 9_000 })).toEqual({ mine: true, untouched: false, debitedPaise: null })
    expect(untouchedDisputeClawbackDebit({ ptxId: PTX, row: row(), clawback: claw({ recoveredAmountPaise: -1 }), reversedNetPaise: 9_000 })).toMatchObject({ untouched: false, debitedPaise: null })
  })
  it('11 · an unknown debit is null with debitKnown false — never 0', () => {
    const s = R(row(), claw({ updatedAt: T1 }))
    expect(s.ok && s.summary.debitedPaise).toBeNull()
    expect(s.ok && s.summary.debitKnown).toBe(false)
  })
})

describe('dispute_loss_summary_mismatch — reconciliation (read-only)', () => {
  const kinds = (xs: Array<{ kind: string }>) => xs.map(x => x.kind)
  const one = (xs: Array<Record<string, unknown>>) => { expect(xs).toHaveLength(1); return xs[0] }
  it('12 · A: lost, not applied, but the row is already disputed → high, and NOT dispute_loss_pending', () => {
    const d = { status: 'lost', lossApplied: false, ptxId: PTX, exposurePaise: 9_000 }
    expect(kinds(disputeCheck('d1', d, row()))).toEqual(['dispute_loss_summary_mismatch'])
    expect(one(lossSummaryCheck('d1', d, row(), 0))).toMatchObject({ severity: 'high', state: 'mismatch', reason: expect.stringContaining('Reversal committed; dispute record not finalized.') })
  })
  it('13 · B: a legacy understated summary → medium', () => {
    const d = { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: false, debitedPaise: 0, insolvent: false, rowStatus: 'disputed' } }
    expect(one(lossSummaryCheck('d1', d, row(), 1))).toMatchObject({ kind: 'dispute_loss_summary_mismatch', severity: 'medium', expectedPaise: 9_000, observedPaise: 0, reason: expect.stringContaining('understated') })
  })
  it('14 · C: an unknown debit → info', () => {
    const d = { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: true, debitedPaise: null, debitKnown: false, source: 'reconstructed' } }
    expect(one(lossSummaryCheck('d1', d, row(), 1))).toMatchObject({ severity: 'info', reason: expect.stringContaining('not reconstructible') })
  })
  it('15 · D: two disputes hold one row\'s reversal, or a summary recorded as ambiguous → high', () => {
    const d = { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: true, debitedPaise: 9_000, debitKnown: true } }
    expect(one(lossSummaryCheck('d1', d, row(), 2))).toMatchObject({ severity: 'high', reason: expect.stringContaining('ambiguous') })
    const amb = { status: 'lost', lossApplied: false, ptxId: PTX, loss: { reversed: true, debitedPaise: null, debitKnown: false, attribution: 'ambiguous' } }
    expect(one(lossSummaryCheck('d2', amb, row(), 1))).toMatchObject({ severity: 'high' })
  })
  it('16 / 17 / 18 · excluded: genuinely pending (row completed), refused (row not disputed), normal and reconstructed summaries, ledger_reversed_otherwise', () => {
    expect(kinds(disputeCheck('d1', { status: 'lost', lossApplied: false, ptxId: PTX }, row({ status: 'completed' })))).toEqual(['dispute_loss_pending'])
    expect(lossSummaryCheck('d1', { status: 'lost', lossApplied: false, lossError: 'MANUAL_REFUND_PRESENT:x', ptxId: PTX }, row({ status: 'completed' }), 0)).toEqual([])
    expect(lossSummaryCheck('d1', { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: true, debitedPaise: 9_000, insolvent: false, rowStatus: 'disputed' } }, row(), 1)).toEqual([])
    expect(lossSummaryCheck('d1', { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: true, debitedPaise: 2_000, insolvent: true, debitKnown: true, source: 'reconstructed' } }, row(), 1)).toEqual([])
    expect(lossSummaryCheck('d1', { status: 'lost', lossApplied: false, ptxId: PTX, loss: { reversed: false, debitedPaise: 0, rowStatus: 'refunded' }, reviewReasons: ['ledger_reversed_otherwise'] }, row({ status: 'refunded' }), 0)).toEqual([])
    expect(lossSummaryCheck('d1', { status: 'won', ptxId: PTX }, row(), 0)).toEqual([])
    // a legacy zero summary whose reversed net is 0 is accurate, not understated
    expect(lossSummaryCheck('d1', { status: 'lost', lossApplied: true, ptxId: PTX, loss: { reversed: false, debitedPaise: 0 } }, row({ gatewayPartialRefund: { reversedNetPaise: 9_000 } }), 1)).toEqual([])
  })
  it('19 · the reconciler only READS: no write in reconRules / reconReads', () => {
    for (const f of ['lib/finance/reconciliation/reconRules.ts', 'lib/finance/reconciliation/reconReads.ts', 'lib/disputes/disputeLossSummary.ts'])
      expect(src(f), f).not.toMatch(/\.(set|update|create|delete)\(\{|tx\.(set|update|create|delete)\(|batch\(\)|\.add\(\{/)
    expect(src('lib/finance/reconciliation/reconReads.ts')).toContain("adminDb.collection('paymentDisputes').where('lossApplied', '==', true).limit(SCAN_CAP + 1).get()")
  })
})

describe('transaction 3 — write boundary (SOURCE)', () => {
  const s = src('lib/disputes/paymentDisputes.ts')
  const t3 = s.slice(s.indexOf('// ── transaction 3:'), s.indexOf('/** Record a dispute event that cannot be keyed'))
  const code = t3.replace(/^\s*\/\/.*$/gm, '')
  it('reads the dispute, the row and the canonical clawback (and, only to attribute, a bounded query) BEFORE any write', () => {
    expect(code).toContain('const [snap, rowSnap, clawSnap] = await Promise.all([tx.get(ref), tx.get(ptxRef), tx.get(clawRef)])')
    expect(code).toContain("adminDb.collection('walletClawbacks').doc(`clawback_${ptxId}`)")              // WS4-B step 1: run.reverse → ptxId
    expect(code).toContain(".where('ptxId', '==', ptxRef.id).where('lossApplied', '==', true).limit(2)")
    expect(code.indexOf('.limit(2)')).toBeLessThan(code.indexOf('tx.update('))
    expect(code).toContain("if (!snap.exists || snap.get('lossApplied') === true) return")
  })
  it('writes ONLY the dispute record and the deletion of THIS dispute\'s hold — no wallet, clawback, ledger, payout or refund write', () => {
    // (WS4-H · H3: + the conversion of THIS dispute's own full-pending refund reservation on its payment intent — never a money field)
    expect([...code.matchAll(/tx\.(set|update|create|delete)\((\w+)/g)].map(m => `${m[1]}(${m[2]})`)).toEqual(['update(intentRef)', 'update(rowSnap)', 'update(ref)', 'update(ref)', 'update(ref)'])
    expect(code).toContain("if (intentRef && ownEntry?.state === 'full_pending') tx.update(intentRef, { [`${DISPUTE_CHARGEBACKS_FIELD}.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })")
    expect(code).toContain('tx.update(rowSnap.ref, { [`disputeHolds.${disputeId}`]: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp() })')   // ev.disputeId → disputeId
    expect(code).not.toMatch(/organizerRevenueWallets|organizerWallets|walletTransactions|settlementRequests|reversePlatformTransactionAndDebit|writeClawbackOnShortfall|FieldValue\.increment/)
  })
  it('a no-op reversal result is never written as the loss of a reversed row; the genuine result keeps its existing fields', () => {
    expect(code).toContain("loss: { reversed: true, debitedPaise: result.debited, insolvent: result.insolvent, rowStatus: str(row?.status), at: Timestamp.now(), debitKnown: true, reversedByThisDelivery: true }")
    expect(code).toContain('const rebuilt = rowDisputed ? reconstructLossSummary({ ptxId: ptxRef.id, row, clawback: clawSnap.exists ? clawSnap.data() as Record<string, unknown> : null }) : null')
    expect(code).toContain("lossApplied: !ambiguous, holdActive: false,")
    expect(code).toContain("reviewReasons: FieldValue.arrayUnion('ledger_reversed_otherwise')")
  })
})
