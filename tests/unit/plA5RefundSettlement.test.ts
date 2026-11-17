// PL-A5 — attendee refund, settlement hold and payout integrity: the PURE rules + source contracts. The behaviour is
// proved end to end in tests/emulator/plA5RefundSettlementIntegrity.emu.test.ts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/razorpay/client', () => ({ razorpay: {}, RAZORPAY_KEY_SECRET: 'x', RAZORPAY_KEY_ID: 'x' }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

const { inFlightRefundShare } = await import('@/lib/settlements/payoutExposure')
const { evaluatePartialApply } = await import('@/lib/settlements/refundHoldRules')
const { matchClaimedRefund } = await import('@/lib/refunds/pendingRefundFinalizer')

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('P2-02 · inFlightRefundShare (the reservation of a refund in flight)', () => {
  const base = { remainingNetPaise: 90_000, netPaise: 90_000, chargedPaise: 100_000, countedRefundGrossPaise: 0 }
  it('a full refund reserves everything left; a partial its proportional share, rounded UP', () => {
    expect(inFlightRefundShare({ ...base, inFlightGrossPaise: 100_000 })).toBe(90_000)
    expect(inFlightRefundShare({ ...base, inFlightGrossPaise: 40_000 })).toBe(36_000)
    expect(inFlightRefundShare({ ...base, inFlightGrossPaise: 33_333 })).toBe(30_000)            // 29_999.7 → 30_000
  })
  it('a refund completing the charge (with earlier counted refunds) reserves exactly what is left', () => {
    expect(inFlightRefundShare({ ...base, remainingNetPaise: 54_000, countedRefundGrossPaise: 40_000, inFlightGrossPaise: 60_000 })).toBe(54_000)
  })
  it('never more than what is left; nothing for nothing; unknown inputs reserve everything left', () => {
    expect(inFlightRefundShare({ ...base, remainingNetPaise: 10_000, inFlightGrossPaise: 40_000 })).toBe(10_000)
    expect(inFlightRefundShare({ ...base, remainingNetPaise: 0, inFlightGrossPaise: 40_000 })).toBe(0)
    expect(inFlightRefundShare({ ...base, inFlightGrossPaise: 0 })).toBe(0)
    expect(inFlightRefundShare({ ...base, chargedPaise: 0, inFlightGrossPaise: 1 })).toBe(90_000)
  })
})

describe('P2-03 · evaluatePartialApply', () => {
  const ok = {
    isDonation: false, ledgerStatus: 'completed', releaseStatus: 'held', alreadyReleased: false,
    manualRefundHold: false, disputeHold: false, refundInFlight: false, fullyRefunded: false,
    holdRefundIds: ['rf1'], records: [{ id: 'rf1', status: 'linked', amountPaise: 40_000, reviewReasons: ['partial_refund'] }],
    counted: { rf1: 40_000 }, chargedPaise: 100_000, gatewayProcessedTotalPaise: 40_000,
  }
  it('applies exactly one counted, linked, partial-only refund that Razorpay confirms', () => {
    expect(evaluatePartialApply(ok)).toEqual({ ok: true, refundId: 'rf1', amountPaise: 40_000 })
  })
  it.each([
    ['donation_not_supported', { isDonation: true }],
    ['manual_refund_hold', { manualRefundHold: true }],
    ['dispute_hold', { disputeHold: true }],
    ['settlement_already_released', { releaseStatus: 'released' }],
    ['settlement_already_released', { alreadyReleased: true }],
    ['not_held', { releaseStatus: 'pending' }],
    ['ledger_not_completed', { ledgerStatus: 'refunded' }],
    ['refund_in_flight', { refundInFlight: true }],
    ['fully_refunded', { fullyRefunded: true }],
    ['not_exactly_one_refund', { holdRefundIds: ['rf1', 'rf2'] }],
    ['not_exactly_one_refund', { holdRefundIds: [] }],
    ['refund_record_missing', { records: [] }],
    ['refund_already_applied', { records: [{ id: 'rf1', status: 'processed', amountPaise: 40_000, reviewReasons: ['partial_refund'] }] }],
    ['refund_not_linked', { records: [{ id: 'rf1', status: 'failed', amountPaise: 40_000, reviewReasons: [] }] }],
    ['refund_not_counted', { counted: {} }],
    ['refund_not_counted', { counted: { rf1: 39_999 } }],
    ['review_reason_not_partial', { records: [{ id: 'rf1', status: 'linked', amountPaise: 40_000, reviewReasons: ['partial_refund', 'payment_mismatch'] }] }],
    ['fully_refunded', { counted: { rf1: 40_000, rfX: 60_000 }, records: [{ id: 'rf1', status: 'linked', amountPaise: 40_000, reviewReasons: ['partial_refund'] }, { id: 'rfX', status: 'linked', amountPaise: 60_000, reviewReasons: [] }] }],
    ['other_refund_unsettled', { records: [{ id: 'rf1', status: 'linked', amountPaise: 40_000, reviewReasons: ['partial_refund'] }, { id: 'rf2', status: 'linked', amountPaise: 5_000, reviewReasons: [] }] }],
    ['gateway_disagrees', { gatewayProcessedTotalPaise: null }],
    ['gateway_disagrees', { gatewayProcessedTotalPaise: 45_000 }],
  ] as const)('refuses: %s', (why, over) => {
    expect(evaluatePartialApply({ ...ok, ...over } as typeof ok)).toEqual({ ok: false, why })
  })
})

describe('P2-04 · matchClaimedRefund (never guesses)', () => {
  const claim = { paymentId: 'pay_1', amountPaise: 100_000, refundId: null, operationId: null }
  const rf = (id: string, o: Record<string, unknown> = {}) => ({ id, amount: 100_000, status: 'processed', payment_id: 'pay_1', notes: {}, ...o })
  it('by refund id, then by the operation id in the notes, then (legacy) the single live refund of the claimed amount', () => {
    expect(matchClaimedRefund({ ...claim, refundId: 'r2' }, [rf('r1'), rf('r2')])).toMatchObject({ kind: 'match', refund: { id: 'r2' } })
    expect(matchClaimedRefund({ ...claim, operationId: 'op9' }, [rf('r1'), rf('r2', { notes: { refundOperationId: 'op9' } })])).toMatchObject({ kind: 'match', refund: { id: 'r2' } })
    expect(matchClaimedRefund(claim, [rf('r1'), rf('r0', { status: 'failed' })])).toMatchObject({ kind: 'match', refund: { id: 'r1' } })
  })
  it('none / ambiguous instead of a guess', () => {
    expect(matchClaimedRefund(claim, [])).toEqual({ kind: 'none' })
    expect(matchClaimedRefund(claim, [rf('r1'), rf('r2', { amount: 100 })])).toEqual({ kind: 'ambiguous', why: 'several_live_refunds' })
    expect(matchClaimedRefund({ ...claim, refundId: 'r1' }, [rf('r1', { payment_id: 'pay_other' })])).toEqual({ kind: 'ambiguous', why: 'payment_mismatch' })
    expect(matchClaimedRefund({ ...claim, refundId: 'r1' }, [rf('r1', { amount: 99_999 })])).toEqual({ kind: 'ambiguous', why: 'amount_mismatch' })
    expect(matchClaimedRefund({ ...claim, operationId: 'op9' }, [rf('r1')])).toEqual({ kind: 'none' })
  })
})

describe('source contracts', () => {
  const STORE = read('lib/refunds/refundOperationStore.ts')
  const RELEASE = read('lib/settlements/releaseFunds.ts')
  const RETRY = read('app/api/admin/failed-refunds/[id]/retry/route.ts')
  const CRON = read('app/api/cron/registration-reconciliation/route.ts')
  const FINALIZER = read('lib/refunds/pendingRefundFinalizer.ts')
  const EXPOSURE = read('lib/settlements/payoutExposure.ts')

  it('P2-01 · the claim holds the unreleased settlement for a FINAL refund too (not only a partial)', () => {
    const claim = STORE.slice(STORE.indexOf('export async function claimRefundOperation('), STORE.indexOf('export async function markOperationInitiated('))
    expect(claim).not.toMatch(/\} else if \(ptxSnap\.exists\) \{/)
    expect(claim).toMatch(/\n    if \(ptxSnap\.exists\) \{/)
    expect(claim).toMatch(/placedBy: 'refund_operation'/)
  })
  it('P2-01 · the release job refuses a registration whose refund is in flight (read in its transaction)', () => {
    expect(RELEASE).toMatch(/if \(regSnap\?\.exists && regSnap\.get\('paymentStatus'\) === 'refund_pending'\) throw new Error\('REFUND_HOLD'\)/)
  })
  it('P2-02 · every operation exit re-derives refundOpsInFlight; the claim marks it and touches a released row\'s wallet', () => {
    expect(STORE.match(/refundOpsInFlight/g)?.length).toBeGreaterThanOrEqual(3)
    expect(read('lib/refunds/registrationRefunds.ts').match(/refundOpsInFlight: readOperations\(/g)?.length).toBe(2)
    expect(STORE).toMatch(/touchExposureOnWallet\(tx, adminDb\.collection\('organizerRevenueWallets'\)\.doc\(ptx\.organizerUid\)\)/)
    expect(EXPOSURE).toMatch(/where\('refundOpsInFlight', '==', true\)/)
    expect(EXPOSURE).toMatch(/where\('paymentStatus', '==', 'refund_pending'\)/)
    expect(EXPOSURE).toMatch(/totalPaise: clawbackOutstandingPaise \+ liabilityReservedPaise \+ disputeReservedPaise \+ refundReservedPaise/)
  })
  it('P2-04 · the finalizer only READS the gateway and applies through the existing webhook handler; isolated in the cron', () => {
    expect(FINALIZER).not.toMatch(/payments\.refund\(/)
    expect(FINALIZER).toMatch(/await import\('@\/app\/api\/webhooks\/razorpay\/route'\)/)
    expect(FINALIZER).toMatch(/c\.kind !== 'manual'/)
    // R-B — isolated by its own step (runStep), given only what is left of the run's budget
    expect(CRON).toMatch(/runStep\(steps, budget, 'refundFinalizer'[\s\S]{0,200}import\('@\/lib\/refunds\/pendingRefundFinalizer'\)\.then\(m => m\.finalizeStalledRefunds\(\{ budgetMs \}\)\)/)
  })
  it('P2-05 · the retry route checks disputes, claims, in-flight operations and the refundable balance BEFORE claiming', () => {
    const claimTx = RETRY.slice(RETRY.indexOf('const claim = await adminDb.runTransaction'), RETRY.indexOf("txn.update(docRef, { status: 'retrying'"))
    for (const re of [/PAYMENT_DISPUTES/, /x\.get\('status'\) !== 'won'/, /reg\.paymentStatus === 'refund_pending' \|\| reg\.paymentStatus === 'refunded' \|\| reg\.refundClaim/, /readOperations\(pi\.refundOperations\)\.some\(isInFlight\)/, /refundBalance\(/, /planRefund\(balance, d\.amountPaise\)/]) {
      expect(claimTx).toMatch(re)
    }
    expect(RETRY).toMatch(/if \(registrationId && gatewayStatus !== 'processed'\) \{/)
  })
})

describe('PL-A5B · the single Super Admin model', async () => {
  const { approverRelation, AUTHORIZATION_MODEL } = await import('@/lib/admin/financialGuard')
  const MANUAL = read('lib/refunds/manualRefunds.ts')
  const MANUAL_ROUTE = read('app/api/admin/manual-refunds/[id]/route.ts')
  const SETTLE = read('app/api/admin/settlements/[id]/route.ts')
  const PANEL = read('components/admin/RefundHoldsPanel.tsx')
  const RULES = read('lib/settlements/refundHoldRules.ts')
  const REVIEW = read('lib/settlements/refundHoldReview.ts')

  it('approverRelation describes, never gates', () => {
    expect(AUTHORIZATION_MODEL).toBe('single_super_admin')
    expect(approverRelation('a', 'a')).toBe('same_admin')
    expect(approverRelation('a', 'b')).toBe('distinct_approver')
    expect(approverRelation(null, 'b')).toBe('legacy_no_initiator')
  })
  it('no second-Super-Admin requirement remains in the manual-refund flow', () => {
    expect(MANUAL).not.toMatch(/MAKER_CHECKER_REQUIRED/)
    expect(MANUAL_ROUTE).not.toMatch(/MAKER_CHECKER_REQUIRED|configuredSuperAdminCount|different Super Admin/)
    expect(MANUAL).toMatch(/makerChecker: approverRelation\(rec\.requestedBy, input\.adminUid\), authorizationModel: AUTHORIZATION_MODEL/)
  })
  it('payout / transfer-exception audits name the authorization model (three recording paths)', () => {
    expect(SETTLE.match(/authorizationModel: AUTHORIZATION_MODEL/g)?.length).toBe(3)
  })
  it('no UI label or metric promises a second Super Admin', () => {
    for (const f of ['app/(admin)/admin/finance/operations/PageClient.tsx', 'app/(admin)/admin/finance/PageClient.tsx', 'lib/finance/operationsOverview.ts',
      'lib/settlements/payoutManagement.ts', 'lib/settlements/payoutManagementRules.ts', 'app/api/admin/settlements/route.ts']) {
      expect(read(f), f).not.toMatch(/second Super Admin/)
    }
  })
  it('the panel offers apply_partial_refund_and_release, enabled ONLY by the server verdict, and shows the server\'s refusal', () => {
    expect(PANEL).toMatch(/onClick=\{\(\) => void decide\(h, 'apply_partial_refund_and_release'\)\}/)
    expect(PANEL).toMatch(/disabled=\{busy !== null \|\| !h\.partialApplicable\.ok\}/)
    expect(PANEL).toMatch(/text: d\.error \?\? 'The decision failed\.'/)
    expect(REVIEW).toMatch(/const partial = evaluatePartialApply\(\{/)                     // the screen runs the decision's own rule
  })
  it('every refusal code evaluatePartialApply can return is explained on the screen', () => {
    const rule = RULES.slice(RULES.indexOf('export function evaluatePartialApply('), RULES.indexOf('export const LIFT_CLOSABLE_REVIEW_REASONS'))
    const codes = new Set([...rule.matchAll(/why: '([a-z_]+)'/g)].map(m => m[1]))
    for (const m of rule.matchAll(/'([a-z_]+)' : '([a-z_]+)'/g)) { codes.add(m[1]); codes.add(m[2]) }
    expect(codes.size).toBeGreaterThan(10)
    for (const c of codes) expect(PANEL, c).toContain(`  ${c}: '`)
  })
})
