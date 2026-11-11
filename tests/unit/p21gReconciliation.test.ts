// P2.1G — Financial Reconciliation & Exports: the PURE rules (every comparison formula and its states, the exception
// model and filters, the CSV encoder and its privacy / formula-injection / ordering rules), the STATIC composite-index
// coverage, and SOURCE-TEXT pins (read-only, Super Admin, GET-only, no-store, no money module). Behaviour on real
// Firestore with records produced by the existing writers: tests/emulator/p21gReconciliation.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  paymentChecks, duplicateReferences, releaseChecks, reversalChecks, intentRefundChecks, uncountedRecordState, requestChecks,
  liabilityCheck, disputeCheck, clawbackCheck, walletBalanceDefects, comparisonState, exceptionOf, affectedPaise, parseExceptionFilter,
  applyExceptionFilter, sortExceptions, LEDGER_GRACE_MS, REFUND_COUNT_GRACE_MS, OPERATION_UNKNOWN_AFTER_MS, type ExceptionInput,
} from '@/lib/finance/reconciliation/reconRules'
import { buildCsv, cell, paiseToInr, istStamp, maskReference, compareRows, parseExport, FORBIDDEN_KEY, type Column } from '@/lib/finance/reconciliation/exportRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const NOW = Date.UTC(2026, 10, 6, 6, 0, 0)
const H = 3_600_000
const ts = (m: number) => ({ toMillis: () => m })
const kinds = (xs: ExceptionInput[]) => xs.map(x => `${x.kind}:${x.state}`).sort()
const ex = (xs: ExceptionInput[]) => xs.map(x => exceptionOf('payments', 'c', x, new Date(NOW).toISOString()))

describe('A · payments — paid intent ↔ registration ↔ ledger row', () => {
  const intent = (o: Record<string, unknown> = {}) => ({ status: 'paid', amount: 50_000, registrationId: 'r1', paymentId: 'pay_1', organizerUid: 'o1', eventSlug: 'ev', currency: 'INR', createdAt: ts(NOW - 72 * H), ...o })
  const reg = (o: Record<string, unknown> = {}) => ({ amount: 50_000, paymentOrderId: 'order_1', paymentId: 'pay_1', paymentStatus: 'paid', ...o })
  const legacyLedger = (o: Record<string, unknown> = {}) => ({ grossAmountPaise: 50_000, gatewayOrderId: 'order_1', gatewayPaymentId: 'pay_1', currency: 'INR', ...o })
  const run = (i: Record<string, unknown>, r: Record<string, unknown> | null, l: Record<string, unknown> | null) => paymentChecks({ id: 'order_1', intent: i, registration: r, ledger: l, nowMs: NOW })
  it('matching records: no exception (legacy ledger: gross = charge)', () => {
    expect(run(intent(), reg(), legacyLedger())).toEqual({ registration: [], ledger: [], uncomparable: 0 })
  })
  it('financials ledger: the charge is financials.chargeAmountPaise (gross is the ticket base) — no false mismatch', () => {
    const l = legacyLedger({ grossAmountPaise: 47_000, financials: { ticketBasePaise: 47_000, chargeAmountPaise: 50_000 } })
    expect(run(intent(), reg(), l).ledger).toEqual([])
    expect(kinds(run(intent(), reg(), { ...l, financials: { ticketBasePaise: 47_000, chargeAmountPaise: 49_000 } }).ledger)).toEqual(['amount_mismatch:mismatch'])
  })
  it('amount, order, payment-reference and currency mismatches', () => {
    expect(kinds(run(intent(), reg({ amount: 40_000 }), legacyLedger()).registration)).toEqual(['amount_mismatch:mismatch'])
    expect(run(intent(), reg({ amount: 40_000 }), legacyLedger()).registration[0]).toMatchObject({ expectedPaise: 50_000, observedPaise: 40_000 })
    expect(kinds(run(intent(), reg({ paymentOrderId: 'order_X' }), legacyLedger()).registration)).toEqual(['registration_order_mismatch:mismatch'])
    expect(kinds(run(intent(), reg({ paymentOrderId: undefined, razorpayOrderId: 'order_1' }), legacyLedger()).registration)).toEqual([])      // legacy order id
    expect(kinds(run(intent(), reg({ paymentId: 'pay_2' }), legacyLedger()).registration)).toEqual(['payment_reference_mismatch:mismatch'])
    expect(kinds(run(intent(), reg(), legacyLedger({ grossAmountPaise: 1 })).ledger)).toEqual(['amount_mismatch:mismatch'])
    expect(kinds(run(intent(), reg(), legacyLedger({ currency: 'USD' })).ledger)).toEqual(['currency_mismatch:mismatch'])
  })
  it('missing registration / ledger; delayed (pending) ledger; refunded-before-credit; zero-amount', () => {
    expect(kinds(run(intent(), null, legacyLedger()).registration)).toEqual(['registration_missing:mismatch'])
    expect(kinds(run(intent(), reg(), null).ledger)).toEqual(['ledger_row_missing:mismatch'])
    expect(kinds(run(intent({ createdAt: ts(NOW - 2 * H) }), reg(), null).ledger)).toEqual(['ledger_row_pending:pending'])      // inside the sweep window
    expect(kinds(run(intent({ createdAt: ts(NOW - LEDGER_GRACE_MS - 1) }), reg(), null).ledger)).toEqual(['ledger_row_missing:mismatch'])
    expect(kinds(run(intent(), reg({ paymentStatus: 'refunded' }), null).ledger)).toEqual(['ledger_row_absent_refunded:incomplete'])
    expect(run(intent({ amount: 0 }), reg({ amount: 0 }), null)).toEqual({ registration: [], ledger: [], uncomparable: 0 })
    expect(kinds(run(intent({ registrationId: undefined }), null, null).registration)).toEqual(['paid_without_registration_link:mismatch'])
  })
  it('malformed amounts are incomplete — never compared, never summed', () => {
    for (const a of ['500', 10.5, null, undefined]) expect(run(intent({ amount: a }), reg(), legacyLedger())).toMatchObject({ uncomparable: 1, registration: [expect.objectContaining({ kind: 'malformed_amount', state: 'incomplete' })] })
    expect(kinds(run(intent(), reg({ amount: '50000' }), legacyLedger()).registration)).toEqual(['malformed_amount:incomplete'])
  })
  it('duplicate references: potential duplicate on every record sharing it; masked', () => {
    const d = duplicateReferences([{ collection: 'paymentIntents', id: 'a', reference: 'pay_ABCDEF12345' }, { collection: 'paymentIntents', id: 'b', reference: 'pay_ABCDEF12345' }, { collection: 'paymentIntents', id: 'c', reference: 'pay_other' }, { collection: 'paymentIntents', id: 'd', reference: null }], 'gateway payment id')
    expect(d.map(x => `${x.record.id}:${x.state}`)).toEqual(['a:potential_duplicate', 'b:potential_duplicate'])
    expect(d[0].reason).not.toContain('pay_ABCDEF12345'); expect(d[0].sources).toEqual(['paymentIntents/b'])
  })
})

describe('B · settlements — release record ↔ ledger row', () => {
  const release = (o: Record<string, unknown> = {}) => ({ transactionId: 'ptx_r1', organizerUid: 'o1', amountPaise: 9_000, recoveredClawbackPaise: 1_000, creditedAvailablePaise: 8_000, ...o })
  const ledger = (o: Record<string, unknown> = {}) => ({ releaseStatus: 'released', organizerUid: 'o1', netSettlementPaise: 9_000, ...o })
  const run = (r: Record<string, unknown>, l: Record<string, unknown> | null, rel: number | null = 9_000) => releaseChecks({ id: 'rel1', release: r, ledger: l, releasablePaise: rel })
  it('matching release: no exception', () => { expect(run(release(), ledger())).toMatchObject({ record: [], amount: [], split: [], splitUncomparable: false, amountUncomparable: false }) })
  it('missing ledger row; ledger not released; organizer differs', () => {
    expect(kinds(run(release(), null).record)).toEqual(['release_without_ledger_row:mismatch'])
    expect(kinds(run(release(), ledger({ releaseStatus: 'held' })).record)).toEqual(['release_ledger_not_released:mismatch'])
    expect(kinds(run(release(), ledger({ organizerUid: 'o2' })).record)).toEqual(['release_organizer_mismatch:mismatch'])
  })
  it('inconsistent amount = mismatch; after a recorded reversal = incomplete (not reconstructable)', () => {
    expect(run(release({ amountPaise: 9_500, creditedAvailablePaise: 8_500 }), ledger()).amount[0]).toMatchObject({ kind: 'release_amount_mismatch', state: 'mismatch', expectedPaise: 9_000, observedPaise: 9_500 })
    const after = run(release(), ledger({ manualRefund: { reversedNetPaise: 3_000, refundIds: ['m1'] } }), 6_000)
    expect(kinds(after.amount)).toEqual(['release_amount_after_reversal:incomplete']); expect(after.amountUncomparable).toBe(true)
    expect(kinds(run(release(), ledger({ gatewayPartialRefund: { reversedNetPaise: 3_000 } }), 6_000).amount)).toEqual(['release_amount_after_reversal:incomplete'])
  })
  it('credit split: amount = recovered + credited; pre-Phase-3 records are not comparable', () => {
    expect(kinds(run(release({ creditedAvailablePaise: 7_000 }), ledger()).split)).toEqual(['release_split_mismatch:mismatch'])
    expect(run(release({ recoveredClawbackPaise: undefined, creditedAvailablePaise: undefined }), ledger())).toMatchObject({ split: [], splitUncomparable: true })
    expect(kinds(run(release({ amountPaise: 9_000.5 }), ledger()).amount)).toEqual(['malformed_amount:incomplete'])
  })
  it('reversal rows: present and summing to the reversed net; missing; amount differs', () => {
    const row = { sourceId: 'r1', organizerUid: 'o1', manualRefund: { refundIds: ['m1', 'm2'], reversedNetPaise: 3_000 }, gatewayPartialRefund: { refundIds: ['rf1'], reversedNetPaise: 500 } }
    const rows = new Map<string, Record<string, unknown> | null>([['ptx_mrefund_m1', { netSettlementPaise: -1_000 }], ['ptx_mrefund_m2', { netSettlementPaise: -2_000 }], ['ptx_r1_partial_rf1', { netSettlementPaise: -500 }]])
    expect(reversalChecks('ptx_r1', row, rows)).toEqual({ out: [], compared: 2 })
    expect(kinds(reversalChecks('ptx_r1', row, new Map([...rows, ['ptx_mrefund_m2', null]])).out)).toEqual(['reversal_row_missing:mismatch'])
    expect(reversalChecks('ptx_r1', row, new Map([...rows, ['ptx_r1_partial_rf1', { netSettlementPaise: -400 }]])).out[0]).toMatchObject({ kind: 'reversal_amount_mismatch', expectedPaise: 500, observedPaise: 400 })
  })
})

describe('D · refunds', () => {
  const base = (o: Record<string, unknown> = {}) => ({ amount: 10_000, registrationId: 'r1', organizerUid: 'o1', ...o })
  const run = (it: Record<string, unknown>, recs: Array<[string, Record<string, unknown> | null]> = [], reg: Record<string, unknown> | null = { paymentStatus: 'paid' }, led: Record<string, unknown> | null = { status: 'completed' }) =>
    intentRefundChecks({ id: 'order_1', intent: it, registration: reg, ledger: led, records: new Map(recs), nowMs: NOW })
  it('no refunds: nothing to compare', () => { expect(run(base()).hasRefunds).toBe(false) })
  it('partial: counted + manual ≤ charge; a confirmed refund has its record with the same amount', () => {
    const r = run(base({ gatewayRefundsPaise: { rfnd_1: 3_000 }, manualRefundsPaise: { m1: 2_000 } }), [['rfnd_1', { status: 'processed', amountPaise: 3_000 }]])
    expect([...r.totals, ...r.records, ...r.full, ...r.operations]).toEqual([])
  })
  it('over-refunded; confirmed without record; failed but counted; amount mismatch', () => {
    expect(kinds(run(base({ gatewayRefundsPaise: { a: 8_000 }, manualRefundsPaise: { m: 3_000 } }), [['a', { status: 'processed', amountPaise: 8_000 }]]).totals)).toEqual(['refund_exceeds_charge:mismatch'])
    expect(kinds(run(base({ gatewayRefundsPaise: { a: 1_000 } }), [['a', null]]).records)).toEqual(['confirmed_refund_without_record:mismatch'])
    expect(kinds(run(base({ gatewayRefundsPaise: { a: 1_000 } }), [['a', { status: 'failed', amountPaise: 1_000 }]]).records)).toEqual(['failed_refund_counted:mismatch'])
    expect(run(base({ gatewayRefundsPaise: { a: 1_000 } }), [['a', { status: 'processed', amountPaise: 1_500 }]]).records[0]).toMatchObject({ kind: 'refund_amount_mismatch', expectedPaise: 1_000, observedPaise: 1_500 })
  })
  it('full refund: registration / ledger must follow — refund_pending and a queued reversal are PENDING, not mismatches', () => {
    const full = base({ gatewayRefundsPaise: { a: 10_000 } }), recs: Array<[string, Record<string, unknown>]> = [['a', { status: 'processed', amountPaise: 10_000 }]]
    expect(run(full, recs, { paymentStatus: 'refunded' }, { status: 'refunded' }).full).toEqual([])
    expect(kinds(run(full, recs, { paymentStatus: 'refund_pending' }, { status: 'refunded' }).full)).toEqual(['full_refund_registration_state:pending'])
    expect(kinds(run(full, recs, { paymentStatus: 'paid' }, { status: 'refunded' }).full)).toEqual(['full_refund_registration_state:mismatch'])
    expect(kinds(run(full, recs, { paymentStatus: 'refunded' }, { status: 'completed', releaseHold: { reason: 'refund_reversal_pending' } }).full)).toEqual(['full_refund_ledger_state:pending'])
    expect(kinds(run(full, recs, { paymentStatus: 'refunded' }, { status: 'completed' }).full)).toEqual(['full_refund_ledger_state:mismatch'])
  })
  it('unknown outcome: attempted, no refund id, past 30 min — pending (high), never a mismatch; in flight earlier = info', () => {
    const op = (age: number) => base({ refundOperations: { rop_12345678: { status: 'initiating', gatewayAttemptedAtMs: NOW - age, refundId: null, amountPaise: 2_000 } } })
    expect(run(op(OPERATION_UNKNOWN_AFTER_MS + 1)).operations).toEqual([expect.objectContaining({ kind: 'refund_outcome_unknown', state: 'pending', severity: 'high' })])
    expect(run(op(60_000)).operations).toEqual([expect.objectContaining({ kind: 'refund_outcome_unknown', state: 'pending', severity: 'info' })])
    expect(run(base({ refundOperations: { rop_x: { status: 'processed', refundId: 'rf_1' } } })).opRefs).toEqual([expect.objectContaining({ reference: 'rf_1' })])
  })
  it('a refund record not yet counted: pending (gateway / review / < 24 h), excluded by design, unconfirmed after 24 h', () => {
    const c = new Set(['a'])
    expect(uncountedRecordState({ id: 'a', status: 'processed' }, c, NOW).state).toBe('counted')
    expect(uncountedRecordState({ id: 'b', status: 'failed' }, c, NOW).state).toBe('failed')
    expect(uncountedRecordState({ id: 'b', status: 'linked', metadata: { gatewayStatus: 'pending' }, createdAt: ts(NOW - 99 * H) }, c, NOW).state).toBe('pending')
    expect(uncountedRecordState({ id: 'b', status: 'linked', reviewOpen: true, createdAt: ts(NOW - 99 * H) }, c, NOW).state).toBe('pending')
    expect(uncountedRecordState({ id: 'b', status: 'linked', createdAt: ts(NOW - 1 * H) }, c, NOW).state).toBe('pending')
    // P2.2 · G4 — the ENGINE's own markers: a duplicate-payment refund and a pre-settlement refund (stamped on the
    // intent) are excluded; a refund beyond the charge (reviewReasons) is its own state; 'unlinked' / metadata.kind are not markers
    expect(uncountedRecordState({ id: 'b', status: 'processed', createdAt: ts(0), metadata: { duplicatePaymentRefund: true } }, c, NOW).state).toBe('excluded')
    expect(uncountedRecordState({ id: 'b', status: 'unlinked', createdAt: ts(0) }, c, NOW, new Set(['b'])).state).toBe('excluded')
    expect(uncountedRecordState({ id: 'b', status: 'linked', createdAt: ts(0), reviewOpen: true, reviewReasons: ['refund_exceeds_charge'] }, c, NOW).state).toBe('beyond_charge')
    expect(uncountedRecordState({ id: 'b', status: 'linked', createdAt: ts(0), reviewReasons: ['partial_refund', 'refund_after_full'] }, c, NOW).state).toBe('beyond_charge')
    for (const d of [{ metadata: { kind: 'exceeds' } }, { status: 'unlinked' }]) expect(uncountedRecordState({ id: 'b', status: 'linked', createdAt: ts(0), ...d }, c, NOW).state).toBe('unconfirmed')
    expect(uncountedRecordState({ id: 'b', status: 'linked', createdAt: ts(NOW - REFUND_COUNT_GRACE_MS - 1) }, c, NOW).state).toBe('unconfirmed')
  })
  it('refund requests vs their operation', () => {
    const intent = (op: Record<string, unknown> | null) => ({ refundOperations: op ? { rr_q1: op } : {} })
    expect(kinds(requestChecks('q1', { status: 'processing' }, null, null))).toEqual(['refund_request_processing:pending'])
    expect(kinds(requestChecks('q1', { status: 'approved' }, null, null))).toEqual(['refund_request_unsent_or_unknown:pending'])
    expect(requestChecks('q1', { status: 'processed', gatewayRefundId: 'rf1' }, intent({ status: 'processed', refundId: 'rf1' }), null)).toEqual([])
    expect(kinds(requestChecks('q1', { status: 'processed', gatewayRefundId: 'rf1' }, intent({ status: 'processed', refundId: 'rf2' }), null))).toEqual(['refund_request_reference_mismatch:mismatch'])
    expect(kinds(requestChecks('q1', { status: 'processed', gatewayRefundId: 'rf1' }, intent({ status: 'failed' }), null))).toEqual(['refund_request_operation_state:mismatch'])
    expect(requestChecks('q1', { status: 'processed', gatewayRefundId: 'rf1' }, intent(null), { refundId: 'rf1' })).toEqual([])          // a full refund links via the registration
    expect(kinds(requestChecks('q1', { status: 'processed', gatewayRefundId: 'rf1' }, intent(null), { refundId: null }))).toEqual(['refund_request_untraced:incomplete'])
    expect(requestChecks('q1', { status: 'rejected' }, null, null)).toEqual([])
  })
})

describe('E/F · wallets, debts, liabilities, disputes', () => {
  it('wallet balances must be whole paise (absent in-transit / settled = 0 on legacy wallets)', () => {
    expect(walletBalanceDefects({ pendingPaise: 0, availablePaise: 100 })).toEqual([])
    expect(walletBalanceDefects({ pendingPaise: '0', availablePaise: 1.5, inTransitPaise: null, settledPaise: 0 })).toEqual(['pendingPaise', 'availablePaise', 'inTransitPaise'])
  })
  it('clawback: reversal = recovered + outstanding + off-platform (waived keeps outstanding)', () => {
    expect(clawbackCheck('c', { reversalAmountPaise: 10_000, recoveredAmountPaise: 4_000, outstandingAmountPaise: 5_000, offPlatformRecoveredAmountPaise: 1_000 })).toEqual([])
    expect(clawbackCheck('c', { status: 'waived', reversalAmountPaise: 10_000, recoveredAmountPaise: 0, outstandingAmountPaise: 10_000 })).toEqual([])
    expect(kinds(clawbackCheck('c', { reversalAmountPaise: 10_000, recoveredAmountPaise: 4_000, outstandingAmountPaise: 5_000 }))).toEqual(['clawback_arithmetic_mismatch:mismatch'])
    expect(kinds(clawbackCheck('c', { reversalAmountPaise: '10000', recoveredAmountPaise: 0, outstandingAmountPaise: 0 }))).toEqual(['malformed_amount:incomplete'])
  })
  it('cancellation liability: outstanding = max(0, charged − refunded)', () => {
    expect(liabilityCheck('l', { payment: { chargedPaise: 10_000 }, refundedPaise: 4_000, outstandingRefundPaise: 6_000 })).toEqual([])
    expect(liabilityCheck('l', { payment: { chargedPaise: 10_000 }, refundedPaise: 12_000, outstandingRefundPaise: 0 })).toEqual([])
    expect(liabilityCheck('l', { payment: { chargedPaise: 10_000 }, refundedPaise: 4_000, outstandingRefundPaise: 5_000 })[0]).toMatchObject({ kind: 'liability_outstanding_mismatch', expectedPaise: 6_000, observedPaise: 5_000 })
  })
  it('dispute hold must be on its ledger row; a lost dispute awaiting reversal is pending', () => {
    const d = { status: 'open', holdActive: true, protection: 'hold', ptxId: 'ptx_1', exposurePaise: 500 }
    expect(disputeCheck('dp1', d, { disputeHolds: { dp1: { amountPaise: 500 } } })).toEqual([])
    expect(kinds(disputeCheck('dp1', d, { disputeHolds: {} }))).toEqual(['dispute_hold_missing:mismatch'])
    expect(kinds(disputeCheck('dp1', d, null))).toEqual(['dispute_ledger_missing:mismatch'])
    expect(disputeCheck('dp1', { ...d, protection: 'reservation' }, null)).toEqual([])                                    // a reservation, not a hold
    expect(kinds(disputeCheck('dp1', { status: 'lost', lossApplied: false }, null))).toEqual(['dispute_loss_pending:pending'])
  })
})

describe('result model', () => {
  const x = (state: ExceptionInput['state'], severity: ExceptionInput['severity'] = 'high', e: number | null = 100, o: number | null = 50): ExceptionInput => ({ kind: 'k', severity, state, record: { collection: 'c', id: Math.random().toString(36).slice(2) }, expectedPaise: e, observedPaise: o, reason: 'r' })
  it('state precedence: failed > mismatch > potential_duplicate > incomplete > pending > match', () => {
    expect(comparisonState([], { compared: 5, capped: false })).toBe('match')
    expect(comparisonState(ex([x('pending')]), { compared: 5, capped: false })).toBe('pending')
    expect(comparisonState(ex([x('pending')]), { compared: 5, capped: true })).toBe('incomplete')                           // a capped scan is never complete
    expect(comparisonState([], { compared: 5, capped: false, uncomparable: 1 })).toBe('incomplete')
    expect(comparisonState(ex([x('incomplete'), x('potential_duplicate')]), { compared: 5, capped: false })).toBe('potential_duplicate')
    expect(comparisonState(ex([x('potential_duplicate'), x('mismatch')]), { compared: 5, capped: false })).toBe('mismatch')
    expect(comparisonState(ex([x('mismatch'), x('failed')]), { compared: 5, capped: false })).toBe('failed')
  })
  it('exception: deterministic reference, difference = observed − expected; affected amount only when every amount is known', () => {
    const [a] = ex([{ ...x('mismatch'), record: { collection: 'paymentIntents', id: 'o1' }, kind: 'amount_mismatch' }])
    expect(a).toMatchObject({ ref: 'amount_mismatch:paymentIntents/o1', differencePaise: -50 })
    expect(affectedPaise(ex([x('mismatch', 'high', 100, 50), x('mismatch', 'high', 30, null)]))).toBe(80)
    expect(affectedPaise(ex([x('mismatch', 'high', null, null)]))).toBeNull()
  })
  it('filters, amount range (difference when known), paging inputs and deterministic order', () => {
    const xs = ex([{ ...x('mismatch', 'low', 1_000, 900), organizerUid: 'o1' }, { ...x('pending', 'info', null, 5_000), organizerUid: 'o2' }, { ...x('mismatch', 'high', 100_00, 0), organizerUid: 'o1', eventSlug: 'ev' }])
    const f = (o: Record<string, string>) => { const p = parseExceptionFilter(q(o)); if (!p.ok) throw new Error(p.error); return applyExceptionFilter(xs, p.f) }
    expect(f({}).length).toBe(3); expect(f({ organizer: 'o1' }).length).toBe(2); expect(f({ event: 'ev' }).length).toBe(1)
    expect(f({ severity: 'info' }).length).toBe(1); expect(f({ state: 'mismatch' }).length).toBe(2)
    expect(f({ min: '1', max: '2' }).length).toBe(1)                      // |difference| 100 paise = ₹1
    expect(sortExceptions(xs).map(e => e.severity)).toEqual(['high', 'low', 'info'])
    for (const [o, field] of [[{ group: 'x' }, 'group'], [{ severity: 'critical' }, 'severity'], [{ state: 'done' }, 'state'], [{ organizer: 'a/b' }, 'organizer'], [{ min: '-1' }, 'min'], [{ min: '5', max: '1' }, 'min'], [{ cursor: '-1' }, 'cursor'], [{ limit: '101' }, 'limit'], [{ kind: 'DROP TABLE' }, 'kind']] as const) {
      expect(parseExceptionFilter(q(o as Record<string, string>)), JSON.stringify(o)).toMatchObject({ ok: false, field })
    }
  })
})

describe('CSV exports — escaping, formula injection, numbers, time, privacy, order', () => {
  const cols: Column[] = [{ key: 'name', label: 'name', kind: 'text' }, { key: 'amount_paise', label: 'amount_paise', kind: 'paise' }, { key: 'amount_inr_src', label: 'amount_inr', kind: 'inr' }, { key: 't', label: 'at', kind: 'time' }]
  const csv = (rows: Record<string, unknown>[], status: 'COMPLETE' | 'TRUNCATED' | 'INCOMPLETE' = 'COMPLETE') => buildCsv({ dataset: 'Test', exportedAtMs: NOW, filters: [['Organizer', 'all']], status, notes: status === 'COMPLETE' ? [] : ['why'], columns: cols, rows })
  it('quotes delimiters, quotes and newlines (RFC 4180)', () => {
    expect(cell('text', 'a,b')).toBe('"a,b"'); expect(cell('text', 'say "hi"')).toBe('"say ""hi"""'); expect(cell('text', 'l1\nl2')).toBe('"l1\nl2"')
  })
  it('neutralises spreadsheet formulas in TEXT cells', () => {
    for (const v of ['=HYPERLINK("x")', '+1+1', '-2+3', '@SUM(A1)', '\tx', '\rx']) expect(cell('text', v).replace(/^"/, '').startsWith("'")).toBe(true)
  })
  it('NUMBERS are validated integers — a negative amount stays numeric (not “\'-…”), a malformed one is blank and named', () => {
    expect(cell('paise', -5_000)).toBe('-5000'); expect(cell('inr', -5)).toBe('-0.05'); expect(cell('inr', 123_456)).toBe('1234.56')
    expect(cell('paise', 10.5)).toBe(''); expect(cell('paise', '=1+1')).toBe(''); expect(paiseToInr(-123_456)).toBe('-1234.56')
    const out = csv([{ name: 'x', amount_paise: '=cmd', amount_inr_src: '=cmd' }])
    expect(out).not.toContain('=cmd'); expect(out).toContain('amount_paise not a whole number')
  })
  it('times are India time; the disclosure block states dataset, time, filters and status', () => {
    expect(istStamp(Date.UTC(2026, 10, 5, 18, 30))).toBe('2026-11-06 00:00:00 IST')
    const out = csv([{ name: 'a', amount_paise: 100, amount_inr_src: 100, t: ts(Date.UTC(2026, 10, 5, 18, 30)) }], 'TRUNCATED')
    expect(out.startsWith('﻿Dataset,Test\r\n')).toBe(true)
    expect(out).toContain('Status,TRUNCATED'); expect(out).toContain('Note 1,why'); expect(out).toContain('Filter: Organizer,all')
    expect(out).toContain('\r\n\r\nname,amount_paise,amount_inr,at,data_issues\r\na,100,1.00,2026-11-06 00:00:00 IST,\r\n')
  })
  it('privacy: references masked; personal / bank keys are forbidden', () => {
    expect(maskReference('UTR1234567890')).toBe('UT•••••••7890')
    for (const k of ['accountNumber', 'ifscCode', 'panNumber', 'upiId', 'recipient', 'payerEmail', 'payerName', 'email', 'phone', 'token']) expect(FORBIDDEN_KEY.test(k), k).toBe(true)
    for (const k of ['amount_paise', 'organizer_uid', 'status']) expect(FORBIDDEN_KEY.test(k), k).toBe(false)
  })
  it('deterministic order: time desc, then source, then id desc (missing time last)', () => {
    const r = [{ t: 1, source: 'b', id: 'x' }, { t: 2, source: 'a', id: 'y' }, { t: 1, source: 'a', id: 'z' }, { t: null, source: 'a', id: 'n' }, { t: 1, source: 'a', id: 'a' }]
    expect([...r].sort(compareRows).map(x => x.id)).toEqual(['y', 'z', 'a', 'x', 'n'])
  })
  it('export parameters', () => {
    expect(parseExport(q({ dataset: 'payouts' }))).toEqual({ ok: true, dataset: 'payouts', organizerUid: null })
    expect(parseExport(q({ dataset: 'bank_accounts' }))).toMatchObject({ ok: false, field: 'dataset' })
    expect(parseExport(q({ dataset: 'payouts', organizer: 'x;drop' }))).toMatchObject({ ok: false, field: 'organizer' })
  })
})

describe('composite index coverage (STATIC — the emulator does not enforce composite indexes)', () => {
  const declared = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
  const has = (g: string, f: Array<[string, string]>) => declared.some(i => i.collectionGroup === g && i.queryScope === 'COLLECTION' && JSON.stringify(i.fields.map(x => [x.fieldPath, x.order])) === JSON.stringify(f))
  it('the release check: released ledger rows by release time', () => {
    expect(src('lib/finance/reconciliation/reconReads.ts')).toContain("scan(adminDb.collection('platformTransactions').where('releaseStatus', '==', 'released'), 'releasedAt', range)")
    expect(has('platformTransactions', [['releaseStatus', 'ASCENDING'], ['releasedAt', 'DESCENDING']])).toBe(true)
  })
  it('every export source filtered by organizer + its time field (descending) has an index; the coverage count uses the same order', () => {
    const e = src('lib/finance/reconciliation/exports.ts')
    expect(e).toContain("if (organizerUid) base = base.where(s.organizerField, '==', organizerUid)")
    expect(e).toContain("q = q.orderBy(s.timeField, 'desc')")
    expect(e).toContain(".where(s.timeField, '>=', Timestamp.fromMillis(0)).orderBy(s.timeField, 'desc').count()")
    const pairs: Array<[string, string]> = [['paymentIntents', 'createdAt'], ['platformTransactions', 'paidAt'], ['settlementReleases', 'releasedAt'], ['settlementRequests', 'requestedAt'],
      ['registrationRefunds', 'createdAt'], ['manualRegistrationRefunds', 'requestedAt'], ['organizerRefundRequests', 'createdAt'], ['registrationCancellationLiabilities', 'createdAt'], ['paymentDisputes', 'createdAt'], ['walletClawbacks', 'createdAt']]
    for (const [g, t] of pairs) {
      expect(e, g).toContain(`collection: '${g}', timeField: '${t}', organizerField: 'organizerUid'`)
      expect(has(g, [['organizerUid', 'ASCENDING'], [t, 'DESCENDING']]), `${g}(${t})`).toBe(true)
    }
  })
  it('single-field / equality-only shapes need no composite index', () => {
    const s = src('lib/finance/reconciliation/reconReads.ts')
    expect(s).toContain(".where('status', 'in', ['open', 'review']).where('kind', '==', 'duplicate_payment_hold').limit(")        // equality + in only
    expect(s).toContain(".where('status', '==', 'lost').where('lossApplied', '==', false).limit(")                                 // equality only
    expect(s).toContain("if (field) x = x.orderBy(field, 'desc')")                                                                 // range + order on ONE field
  })
})

describe('read-only, Super Admin, GET-only (SOURCE TEXT — not a runtime test)', () => {
  const files = ['lib/finance/reconciliation/reconRules.ts', 'lib/finance/reconciliation/reconReads.ts', 'lib/finance/reconciliation/exportRules.ts', 'lib/finance/reconciliation/exports.ts',
    'app/api/admin/finance/reconciliation/route.ts', 'app/api/admin/finance/exports/route.ts']
  const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch|ref|docRef)\.(set|update|delete|create)\(|runTransaction|\.batch\(\)|bulkWriter|FieldValue/
  it('no Firestore write; no money-moving or repairing module (the daily engine’s writer is not imported)', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(firestoreWrite)
      expect(src(f), f).not.toMatch(/releaseEligibleFunds|lib\/settlements\/releaseFunds|confirmedTransfer'|markPaid|clawbackService|refundService|lib\/payments\/razorpay|lib\/razorpay|lib\/payments\/cashfree|runGlobalReconciliation|lib\/reconciliation'|recoverUncredited|recoverCaptured|recoverStranded|syncRefundRequest|readRefundRequestContext|getRefundRequestDetail|lib\/payments\/gatewayRefunds|stageAdminAudit/)
      // the ONLY audit write is the export route's (the existing logAdminAction): no reader / rule module writes one
      if (f !== 'app/api/admin/finance/exports/route.ts') expect(src(f), f).not.toMatch(/logAdminAction\(|from '@\/lib\/admin\/audit'/)
    }
  })
  it('export audit: built first, the audit AWAITED, the file delivered only after it — refused (503) when the audit fails', () => {
    const r = src('app/api/admin/finance/exports/route.ts')
    expect(r).toContain("import { logAdminAction } from '@/lib/admin/audit'")
    expect(r).toContain("action: 'finance.export', entityType: 'finance'")
    const build = r.indexOf('out = await buildExport('), aud = r.indexOf('if (!(await audit(out.status, out.rows, out.filename)))'), file = r.indexOf('return new NextResponse(out.csv')
    expect(build).toBeGreaterThan(0); expect(aud).toBeGreaterThan(build); expect(file).toBeGreaterThan(aud)
    expect(r).toContain("code: 'EXPORT_AUDIT_FAILED'"); expect(r).toContain('status: 503')
    expect(r).toContain('await logAdminAction({')                                                                       // awaited
    expect(r).not.toContain('logAdminActionOrRecord'); expect(r).not.toContain('void logAdminAction')                  // never fire-and-forget
    expect(src('lib/admin/auditConstants.ts')).toContain("'finance.export',")
  })
  it('the routes are GET-only, Super Admin gated, no-store', () => {
    for (const r of ['app/api/admin/finance/reconciliation/route.ts', 'app/api/admin/finance/exports/route.ts']) {
      const s = src(r)
      expect(s, r).toContain('requireSuperAdmin(req)'); expect(s, r).toMatch(/export async function GET\(/)
      expect(s, r).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/); expect(s, r).toContain("'Cache-Control': 'no-store'")
    }
  })
  it('the client imports only pure modules; no repair action on the page', () => {
    const ui = src('app/(admin)/admin/finance/reconciliation/PageClient.tsx') + src('components/admin/finance-operations/FinancialExports.tsx')
    expect(ui).not.toMatch(/from '@\/lib\/finance\/reconciliation\/(reconReads|exports)'/)
    expect(ui).not.toMatch(/method:\s*'(POST|PUT|PATCH|DELETE)'/)
    expect(ui).not.toMatch(/>\s*(Repair|Fix|Resolve)\b/)
    expect(ui).toContain('nothing is repaired from here')
  })
  it('navigation and the Financial Operations links', () => {
    const n = src('config/navigation.ts').replace(/\s+/g, ' ')
    expect(n).toContain("ADMIN_FINANCE_RECONCILIATION: '/admin/finance/reconciliation'"); expect(n).toContain("label: 'Reconciliation'")
    const op = src('app/(admin)/admin/finance/operations/PageClient.tsx')
    expect(op).toContain('<FinancialExports />'); expect(op).toContain('href="/admin/finance/reconciliation"')
  })
})
