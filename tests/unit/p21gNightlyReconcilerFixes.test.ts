// P2.1G corrections to the EXISTING nightly reconciler — the PURE verdicts (lib/reconciliation/registrationRefunds.ts
// evaluateRegistrationRefunds) and SOURCE pins for the release checks. What changed, and what must NOT have:
//   • a refund the gateway has not confirmed (P1-B accepted-not-confirmed — isConfirmedRefundRecord — or a recorded
//     gateway answer 'pending' / 'unknown') is UNVERIFIABLE (awaiting / unknown, "_overdue" after 7 days), never
//     refundNotCounted; a legacy record with no such evidence still is (unchanged)
//   • a partial refund ACCOUNTED on the row (gatewayPartialRefund — planned P1-B / F-09) needs no hold and is not M4;
//     its accounted gross must match the counted amounts (new check); an UNACCOUNTED partial keeps every old check
//   • a refund operation attempted with no refund after 30 min is reported unverifiable (outcome unknown)
//   • the stuck-release replay and the release-evidence sweep price a row with releasableAmountPaise (the job's own
//     amount, gateway partial reversals included)
// Real-engine behaviour (claim → gateway attempt → initiated → confirmed; duplicate and out-of-order events; partial
// then release): tests/emulator/p21gNightlyReconcilerFixes.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/monitoring/sentry', () => ({ captureError: () => undefined, captureFinancialError: () => undefined }))

import { evaluateRegistrationRefunds, GATEWAY_PENDING_OVERDUE_MS, REFUND_COUNT_GRACE_MS, type RegistrationRefundFacts } from '@/lib/reconciliation/registrationRefunds'
import { exportAuditMetadata } from '@/lib/finance/reconciliation/exportRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const NOW = Date.UTC(2026, 10, 6, 6, 0, 0)
const H = 3_600_000
const ts = (m: number) => ({ toMillis: () => m })
type Doc = { id: string } & Record<string, unknown>
const intent = (counted: Record<string, number> = {}, extra: Record<string, unknown> = {}): Doc => ({ id: 'order_1', amount: 10_000, registrationId: 'reg1', ...(Object.keys(counted).length ? { gatewayRefundsPaise: counted } : {}), ...extra })
const rec = (id: string, amountPaise: number, extra: Record<string, unknown> = {}): Doc => ({ id, amountPaise, status: 'linked', createdAt: ts(NOW - 3 * 24 * H), ...extra })
const ptx = (extra: Record<string, unknown> = {}): Doc => ({ id: 'ptx_reg1', status: 'completed', releaseStatus: 'pending', netSettlementPaise: 9_000, ...extra })
const ev = (f: Partial<RegistrationRefundFacts>) => evaluateRegistrationRefunds({ orderId: 'order_1', intent: intent(), records: [], recordsCapped: false, ptx: ptx(), registration: { id: 'reg1', paymentStatus: 'paid' }, reversalQueued: false, nowMs: NOW, ...f })
const fields = (v: { mismatches: Array<{ field: string }> }) => v.mismatches.map(m => m.field)
const reasons = (v: { unverifiable: Array<{ check: string; reason: string }> }) => v.unverifiable.map(u => `${u.check}=${u.reason}`)
const p1b = { origin: 'organizer', metadata: { refundOperationId: 'rop_aaaaaaaa', gatewayStatus: 'created' } }

describe('pending gateway refund — never a mismatch', () => {
  it('P1-B: accepted by the gateway, not confirmed (isConfirmedRefundRecord) → awaiting confirmation, then overdue', () => {
    const v = ev({ records: [rec('a', 3_000, p1b)] })
    expect(v.mismatches).toEqual([]); expect(reasons(v)).toEqual(['refund:a=awaiting_gateway_confirmation'])
    expect(reasons(ev({ records: [rec('a', 3_000, { ...p1b, createdAt: ts(NOW - GATEWAY_PENDING_OVERDUE_MS - 1) })] }))).toEqual(['refund:a=awaiting_gateway_confirmation_overdue'])
  })
  it('a recorded gateway answer "pending" (the legacy organizer path) → awaiting confirmation', () => {
    expect(ev({ records: [rec('a', 10_000, { origin: 'organizer', metadata: { gatewayStatus: 'pending' } })] })).toMatchObject({ mismatches: [], unverifiable: [expect.objectContaining({ reason: 'awaiting_gateway_confirmation' })] })
  })
  it('once the gateway confirms (counted), it is compared as before', () => {
    expect(ev({ intent: intent({ a: 3_000 }), records: [rec('a', 3_000, { ...p1b, status: 'processed' })], ptx: ptx({ gatewayPartialRefund: { refundIds: ['a'], refundedGrossPaise: 3_000 } }) })).toEqual({ mismatches: [], unverifiable: [] })
  })
  it('NOT weakened: a legacy record with no pending evidence, uncounted for a day, is still refundNotCounted', () => {
    expect(fields(ev({ records: [rec('a', 500)] }))).toEqual(['refundNotCounted:a'])
    expect(fields(ev({ records: [rec('a', 500, { origin: 'webhook', metadata: { gatewayStatus: 'processed' } })] }))).toEqual(['refundNotCounted:a'])
    expect(ev({ records: [rec('a', 500, { createdAt: ts(NOW - REFUND_COUNT_GRACE_MS + H) })] })).toMatchObject({ mismatches: [], unverifiable: [expect.objectContaining({ reason: 'awaiting_gateway_webhook' })] })
  })
})

describe('unknown gateway outcome', () => {
  it('a recorded gateway answer "unknown" → outcome unknown (unverifiable), overdue after 7 days', () => {
    expect(reasons(ev({ records: [rec('a', 3_000, { origin: 'organizer', metadata: { refundOperationId: 'rop_x', gatewayStatus: 'unknown' } })] }))).toEqual(['refund:a=gateway_outcome_unknown'])
    expect(reasons(ev({ records: [rec('a', 3_000, { metadata: { gatewayStatus: 'unknown' }, createdAt: ts(NOW - GATEWAY_PENDING_OVERDUE_MS - 1) })] }))).toEqual(['refund:a=gateway_outcome_unknown_overdue'])
  })
  it('an operation attempted at the gateway with no refund linked: reported after 30 min, not before; never a mismatch', () => {
    const op = (ageMs: number) => intent({}, { refundOperations: { rop_unknown1: { status: 'initiating', gatewayAttemptedAtMs: NOW - ageMs, refundId: null, amountPaise: 2_000 } } })
    expect(ev({ intent: op(31 * 60_000), ptx: ptx({ releaseStatus: 'held', releaseHold: { placedBy: 'refund_operation', refundIds: [], refundOperationIds: ['rop_unknown1'] } }) })).toEqual({ mismatches: [], unverifiable: [expect.objectContaining({ entityId: 'reg1', check: 'refund_operation:rop_unknown1', reason: 'gateway_outcome_unknown' })] })
    expect(ev({ intent: op(5 * 60_000) })).toEqual({ mismatches: [], unverifiable: [] })
    expect(ev({ intent: intent({}, { refundOperations: { rop_n: { status: 'initiating', refundId: null } } }) })).toEqual({ mismatches: [], unverifiable: [] })   // never attempted
  })
})

describe('planned and confirmed partial refunds', () => {
  it('a PLANNED partial (P1-B): accounted on the row, hold deliberately lifted, row back to pending → clean (was partialRefundNotHeld)', () => {
    expect(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000, { status: 'processed' })], ptx: ptx({ releaseStatus: 'pending', gatewayPartialRefund: { refundIds: ['p1'], refundedGrossPaise: 3_000, reversedNetPaise: 2_700 } }) })).toEqual({ mismatches: [], unverifiable: [] })
  })
  it('a CONFIRMED partial of RELEASED money accounted by F-09 → clean (was m4PartialRefundOnReleasedFunds)', () => {
    expect(ev({ intent: intent({ p1: 2_500 }), records: [rec('p1', 2_500)], ptx: ptx({ releaseStatus: 'released', releaseHold: { refundIds: ['p1'], alreadyReleased: true }, gatewayPartialRefund: { refundIds: ['p1'], refundedGrossPaise: 2_500 } }) })).toEqual({ mismatches: [], unverifiable: [] })
  })
  it('NEW check: the accounted gross must equal what the payment counts for the accounted refunds', () => {
    expect(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)], ptx: ptx({ gatewayPartialRefund: { refundIds: ['p1'], refundedGrossPaise: 2_000 } }) }).mismatches)
      .toEqual([expect.objectContaining({ field: 'partialReversalGrossMismatch', expected: 3_000, actual: 2_000 })])
    expect(reasons(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)], ptx: ptx({ gatewayPartialRefund: { refundIds: ['p1', 'ghost'], refundedGrossPaise: 3_000 } }) }))).toEqual(['gatewayPartialRefund=accounts_a_refund_not_counted'])
  })
  it('NOT weakened: UNACCOUNTED partials keep every old check (held / marker / M4 with the unaccounted amount)', () => {
    expect(fields(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)] }))).toEqual(['partialRefundNotHeld'])
    expect(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)], ptx: ptx({ releaseStatus: 'held', releaseHold: { refundIds: ['p1'] } }) })).toEqual({ mismatches: [], unverifiable: [] })
    expect(fields(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)], ptx: ptx({ releaseStatus: 'released' }) }))).toEqual(['partialRefundMarkerMissing', 'm4PartialRefundOnReleasedFunds'])
    // one accounted, one not: M4 reports only the unaccounted 1,000
    const mixed = ev({ intent: intent({ p1: 3_000, p2: 1_000 }), records: [rec('p1', 3_000), rec('p2', 1_000)], ptx: ptx({ releaseStatus: 'released', releaseHold: { refundIds: ['p1', 'p2'], alreadyReleased: true }, gatewayPartialRefund: { refundIds: ['p1'], refundedGrossPaise: 3_000 } }) })
    expect(mixed.mismatches).toEqual([expect.objectContaining({ field: 'm4PartialRefundOnReleasedFunds', actual: 1_000 })])
    expect(fields(ev({ intent: intent({ p1: 3_000 }), records: [rec('p1', 3_000)], registration: { id: 'reg1', paymentStatus: 'refunded' }, ptx: ptx({ releaseStatus: 'held', releaseHold: { refundIds: ['p1'] } }) }))).toEqual(['registrationRefundedOnPartial'])
  })
})

describe('fully confirmed refund and the remaining legitimate mismatches (unchanged)', () => {
  it('full refund applied → clean; not applied → missingLedgerReversal + registrationNotRefunded', () => {
    const full = { intent: intent({ f: 10_000 }, { gatewayRefundFullBy: 'f' }), records: [rec('f', 10_000)] }
    expect(ev({ ...full, ptx: ptx({ status: 'refunded' }), registration: { id: 'reg1', paymentStatus: 'refunded' } })).toEqual({ mismatches: [], unverifiable: [] })
    expect(fields(ev(full))).toEqual(['missingLedgerReversal', 'registrationNotRefunded'])
  })
  it('failed-but-counted, amount mismatch, counted without record, over the charge — still mismatches', () => {
    expect(fields(ev({ intent: intent({ a: 1_000 }), records: [rec('a', 1_000, { status: 'failed' })] }))).toContain('failedRefundCounted:a')
    expect(fields(ev({ intent: intent({ a: 1_000 }), records: [rec('a', 1_500)], ptx: ptx({ releaseStatus: 'held', releaseHold: { refundIds: ['a'] } }) }))).toEqual(['refundAmount:a'])
    expect(fields(ev({ intent: intent({ a: 1_000 }), records: [], ptx: ptx({ releaseStatus: 'held', releaseHold: { refundIds: ['a'] } }) }))).toEqual(['countedWithoutRecord:a'])
    expect(fields(ev({ intent: intent({ a: 11_000 }), records: [rec('a', 11_000)] }))).toEqual(expect.arrayContaining(['cumulativeExceedsCharge']))
  })
  it('a failed refund that was never counted is clean (an out-of-order processed → failed leaves nothing counted)', () => {
    expect(ev({ records: [rec('a', 3_000, { status: 'failed' })] })).toEqual({ mismatches: [], unverifiable: [] })
  })
})

describe('the release checks use the release job’s own amount (SOURCE TEXT)', () => {
  it('stuck-release replay and evidence sweep: releasableAmountPaise (manual AND gateway partial reversals)', () => {
    const s = src('lib/reconciliation/stuckReleases.ts'), a = src('lib/settlements/releaseAttempts.ts')
    for (const [f, t] of [['stuckReleases', s], ['releaseAttempts', a]] as const) {
      expect(t, f).toMatch(/import \{ releasableAmountPaise[^}]*\} from '@\/lib\/settlements\/releaseAmount'/)
      expect(t, f).toContain("gatewayPartialRefund: ")
      expect(t, f).not.toContain('releasableNetAfterManualRefunds(')
    }
    expect(a).toContain("if (typeof row.get('netSettlementPaise') !== 'number') return 'inconsistent_release_amount'")      // unreadable net never "confirmed"
    expect(src('lib/settlements/releaseFunds.ts')).not.toMatch(/releasableAmountPaise|stuckReleases/)                            // the release job is unchanged
  })
  it('the reconciler reuses the authoritative lifecycle helpers', () => {
    const r = src('lib/reconciliation/registrationRefunds.ts')
    expect(r).toContain("import { isConfirmedRefundRecord } from '@/lib/refunds/refundPolicy'")
    expect(r).toContain("import { UNRESOLVED_MIN_AGE_MS } from '@/lib/refunds/refundOperations'")
    expect(r).not.toMatch(/\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|runTransaction|\.batch\(\)|FieldValue/)   // still report-only
  })
})

describe('export audit details (exportAuditMetadata) — what was exported, never the content', () => {
  it('records dataset, filters, row count, completion, file name and time — nothing else', () => {
    const m = exportAuditMetadata({ dataset: 'payouts', preset: 'custom', fromDay: '2026-10-01', toDay: '2026-10-31', organizerUid: 'org_1', rowCount: 42, completion: 'TRUNCATED', fileName: 'registerdesk-payouts-2026-10-01_2026-10-31.csv', exportedAtMs: NOW })
    expect(m).toEqual({ dataset: 'payouts', filters: { period: 'custom', fromDay: '2026-10-01', toDay: '2026-10-31', organizerUid: 'org_1' }, rowCount: 42, completionStatus: 'TRUNCATED',
      fileName: 'registerdesk-payouts-2026-10-01_2026-10-31.csv', exportedAt: new Date(NOW).toISOString(), format: 'csv' })
    expect(exportAuditMetadata({ dataset: 'refunds', preset: '30d', fromDay: 'a', toDay: 'b', organizerUid: null, rowCount: null, completion: 'FAILED', fileName: null, exportedAtMs: NOW })).toMatchObject({ completionStatus: 'FAILED', rowCount: null, fileName: null })
    expect(Object.keys(m).sort()).toEqual(['completionStatus', 'dataset', 'exportedAt', 'fileName', 'filters', 'format', 'rowCount'])
  })
})
