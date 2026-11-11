// P2.3 · WS4-D1 — LOST after WON. D-P3: the PURE reconciliation check, every settlement state. D-P1: the webhook
// branch's contract, pinned on its SOURCE (the restoration runs inside the webhook transaction; its behaviour per
// settlement state — unreleased hold, released reservation, reversed / not applicable, concurrency, other holds — is
// exercised on real Firestore in tests/emulator/p23DisputeLostAfterWon.emu.test.ts).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { lostAfterWonProtectionCheck, disputeCheck } from '@/lib/finance/reconciliation/reconRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const ID = 'disp_1'
const law = { status: 'won', reviewReasons: ['lost_after_won'], holdActive: false, protection: 'hold', ptxId: 'ptx_r1', organizerUid: 'o1', exposurePaise: 900 }
const unreleased = { status: 'completed', releaseStatus: 'pending', netSettlementPaise: 900, disputeHolds: {} }
const released = { status: 'completed', releaseStatus: 'released', netSettlementPaise: 900 }
const kinds = (xs: Array<{ kind: string }>) => xs.map(x => x.kind)

describe('D-P3 · reconciliation: dispute_lost_after_won_unprotected', () => {
  it('flags an UNPROTECTED lost-after-won on an unreleased (hold expected) and a released (reservation expected) settlement', () => {
    for (const row of [unreleased, released]) {
      const x = lostAfterWonProtectionCheck(ID, law, row)
      expect(x).toHaveLength(1)
      expect(x[0]).toMatchObject({ kind: 'dispute_lost_after_won_unprotected', severity: 'high', state: 'mismatch', record: { collection: 'paymentDisputes', id: ID }, observedPaise: 900 })
    }
    expect(lostAfterWonProtectionCheck(ID, law, unreleased)[0].reason).toMatch(/could be released/)
    expect(lostAfterWonProtectionCheck(ID, law, released)[0].reason).toMatch(/could withdraw/)
  })
  it('never flags a correctly PROTECTED record (hold or reservation)', () => {
    expect(lostAfterWonProtectionCheck(ID, { ...law, holdActive: true, protection: 'hold' }, { ...unreleased, disputeHolds: { [ID]: { amountPaise: 900 } } })).toEqual([])
    expect(lostAfterWonProtectionCheck(ID, { ...law, holdActive: true, protection: 'reservation' }, released)).toEqual([])
  })
  it('never flags a REVERSED settlement (protection not applicable), a released row with no net left, or an unjudgeable one', () => {
    for (const status of ['refunded', 'disputed']) expect(lostAfterWonProtectionCheck(ID, law, { ...released, status }), status).toEqual([])
    expect(lostAfterWonProtectionCheck(ID, law, { ...released, gatewayPartialRefund: { reversedNetPaise: 900 } })).toEqual([])
    expect(lostAfterWonProtectionCheck(ID, law, { ...released, manualRefund: { reversedNetPaise: 900 } })).toEqual([])
    expect(lostAfterWonProtectionCheck(ID, law, { ...released, gatewayPartialRefund: { reversedNetPaise: 899 } })).toHaveLength(1)
    expect(lostAfterWonProtectionCheck(ID, law, null)).toEqual([])
    expect(lostAfterWonProtectionCheck(ID, law, { ...unreleased, status: 'pending' })).toEqual([])
  })
  it('only lost-after-won WON records are judged', () => {
    expect(lostAfterWonProtectionCheck(ID, { ...law, reviewReasons: ['closed_without_outcome'] }, released)).toEqual([])
    for (const status of ['open', 'lost', 'review']) expect(lostAfterWonProtectionCheck(ID, { ...law, status }, released), status).toEqual([])
  })
  it('disputeCheck keeps every existing finding and adds this one (no double report for a protected-but-missing row hold)', () => {
    expect(kinds(disputeCheck(ID, law, unreleased))).toEqual(['dispute_lost_after_won_unprotected'])
    // protected on the record but the row hold is missing → ONLY the existing dispute_hold_missing (not both)
    expect(kinds(disputeCheck(ID, { ...law, holdActive: true }, unreleased))).toEqual(['dispute_hold_missing'])
    // unchanged existing behaviour
    expect(kinds(disputeCheck(ID, { status: 'lost', lossApplied: false, exposurePaise: 1 }, null))).toEqual(['dispute_loss_pending'])
    expect(kinds(disputeCheck(ID, { status: 'open', holdActive: true, protection: 'hold', ptxId: 'ptx_r1' }, { disputeHolds: { [ID]: { a: 1 } } }))).toEqual([])
    expect(kinds(disputeCheck(ID, { status: 'open', holdActive: true, protection: 'hold', ptxId: 'ptx_r1' }, null))).toEqual(['dispute_ledger_missing'])
  })
  it('the read is bounded and read-only', () => {
    const r = src('lib/finance/reconciliation/reconReads.ts')
    expect(r).toContain("adminDb.collection('paymentDisputes').where('reviewReasons', 'array-contains', 'lost_after_won').limit(SCAN_CAP + 1).get()")
    expect(r).toContain('lostAfterWon.size > SCAN_CAP')
  })
})

describe('D-P1 · the LOST-after-WON webhook branch (SOURCE contract)', () => {
  const s = src('lib/disputes/paymentDisputes.ts')
  // (WS4-C: the loss decision below the branch now starts with its C7 comment — the slice ends there, unchanged otherwise)
  const branch = s.slice(s.indexOf("    if (status === 'won') {\n      // P2.3 · WS4-D1"), s.indexOf('    // WS4-C · C7 — a row already carrying a dispute partial loss'))
  const code = branch.replace(/^\s*\/\/.*$/gm, '')
  it('keeps the status WON, adds lost_after_won, keeps the review open, and protects through the CANONICAL protect()', () => {
    expect(branch.length).toBeGreaterThan(200)
    expect(code).toContain("review('lost_after_won')")
    expect(code).toContain('const p = protect()')
    expect(code).toContain("return out(restored ? 'protected' : 'review', 'won')")
    expect(code).toContain('...reviewFields()')
    expect(code).not.toMatch(/status:\s*'lost'|outcome:\s*'lost'|lossApplied/)
  })
  it('applies no loss, no reversal, no clawback, no debit / credit, and never removes a hold', () => {
    expect(code).not.toMatch(/reversePlatformTransactionAndDebit|writeClawbackOnShortfall|unprotect\(\)|FieldValue\.delete|walletRef|tx\.set\(/)
    expect(code).not.toMatch(/'loss_applied'/)
    // the only ledger-row write is protect()'s own disputeHolds.{THIS dispute}; the only wallet write its exposure touch
    const protectFn = s.slice(s.indexOf('    const protect = ('), s.indexOf('    // removing THIS dispute'))
    expect(protectFn).toContain('[`disputeHolds.${ev.disputeId}`]')
    expect(protectFn).toContain('touchExposureOnWallet(tx, walletRef)')
    expect(protectFn).not.toMatch(/FieldValue\.delete|pendingPaise|availablePaise|inTransitPaise/)
  })
  it('records the outcome per settlement state (hold / reservation / not applicable) and is idempotent when already protected', () => {
    for (const o of ['not_applicable_ledger_reversed', 'not_applicable_no_remaining_net', 'not_applicable_payment_unidentified', 'not_applicable_settlement_state_unknown'])
      expect(code, o).toContain(`'${o}'`)
    expect(code).toContain("protectionRestoration: { trigger: 'lost_after_won', outcome: why")
    expect(code).toContain("const alreadyProtected = rec?.holdActive === true && (rec.protection === 'reservation' || (rec.protection === 'hold' && rowHeld))")
    expect(code).toContain("if (alreadyProtected) { tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'won') }")
  })
  it('every other transition is unchanged (won after lost, open after won, the loss path)', () => {
    expect(s).toContain("if (status === 'lost') { review('won_after_lost'); tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'lost') }")
    // an update after an outcome (out of order) only adds evidence — WS4-E (E-1): a closure of a still-OPEN dispute also moves it to review
    expect(s).toContain("tx.update(ref, { ...base, ...reviewFields(), ...(toReview ? { status: 'review' } : {}) })   // otherwise only evidence")
    expect(s).toContain("const toReview = ev.action === 'closed' && status === 'open'")
    // WS4-B step 1 — the loss path lives in applyDisputeLoss (moved verbatim); the webhook calls it with the same row
    expect(s).toContain("result = await reversePlatformTransactionAndDebit(ptxId, 'disputed', opts)")   // WS4-B step 3: optional fence pass-through only
    expect(s).toContain('const applied = await applyDisputeLoss(ev.disputeId, run.reverse)')
    expect(s).toContain("if (rec?.lossApplied === true) return out('duplicate', 'lost')")
  })
})
