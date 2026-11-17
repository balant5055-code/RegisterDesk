// R-C — the full-refund finalizer's PURE scheduling rules (check identity, back-off, retry cap, manual review) and the
// wiring that makes discovery fair (ordered, paged, index-backed, with the pre-R-C fallback).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: {} }))

const { fullCheckId, planFullCheck, fullCheckDue, FINALIZER_MAX_CHECKS, FINALIZER_GRACE_MS } = await import('@/lib/refunds/pendingRefundFinalizer')
const { recoveryBackoffMs } = await import('@/lib/refunds/refundRecoveryRules')

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const NOW = 1_800_000_000_000
const MIN = 60_000

describe('R-C · fullCheckId: one durable record per CLAIM', () => {
  it('keyed by the operation, else the refund id, else the claim time — a new claim gets a new record', () => {
    expect(fullCheckId('reg1', { operationId: 'op_a', refundId: 'rfnd_x', at: 5 })).toBe('full:reg1:op_op_a')
    expect(fullCheckId('reg1', { refundId: 'rfnd_x', at: 5 })).toBe('full:reg1:rf_rfnd_x')
    expect(fullCheckId('reg1', { at: { toMillis: () => 1234 } })).toBe('full:reg1:at_1234')
    expect(fullCheckId('reg1', { operationId: 'op_b' })).not.toBe(fullCheckId('reg1', { operationId: 'op_a' }))
  })
  it('never collides with a partial check id (orderId:operationId) and is always a valid document id', () => {
    const id = fullCheckId('weird/id with spaces', { operationId: 'op:with:colons' })!
    expect(id).toMatch(/^full:h[0-9a-f]{32}:h[0-9a-f]{32}$/)
    expect(id).not.toContain('/')
  })
  it('no claim identity → null (never an unscheduled check)', () => {
    expect(fullCheckId('reg1', {})).toBeNull()
    expect(fullCheckId('reg1', null)).toBeNull()
    expect(fullCheckId('', { operationId: 'op' })).toBeNull()
  })
})

describe('R-C · planFullCheck: bounded retries with durable back-off', () => {
  it('retryable outcomes back off exactly like the R-D partial pass (recoveryBackoffMs: 2, 4, 8 … min, hourly cap)', () => {
    for (const outcome of ['gateway_unavailable', 'gateway_pending', 'no_matching_refund', 'replay_not_acknowledged', 'error'] as const) {
      for (const prev of [0, 1, 2, 5, 10]) {
        expect(planFullCheck(prev, outcome, NOW)).toEqual({ checks: prev + 1, state: 'scheduled', nextCheckAtMs: NOW + recoveryBackoffMs(prev + 1), reviewReason: null })
      }
    }
    expect(planFullCheck(0, 'gateway_pending', NOW).nextCheckAtMs).toBe(NOW + 2 * MIN)
    expect(planFullCheck(10, 'gateway_pending', NOW).nextCheckAtMs).toBe(NOW + 60 * MIN)
  })
  it(`the ${FINALIZER_MAX_CHECKS}th retryable check enters MANUAL REVIEW (retries_exhausted), never a guessed outcome`, () => {
    expect(planFullCheck(FINALIZER_MAX_CHECKS - 2, 'gateway_unavailable', NOW).state).toBe('scheduled')
    expect(planFullCheck(FINALIZER_MAX_CHECKS - 1, 'gateway_unavailable', NOW)).toEqual({ checks: FINALIZER_MAX_CHECKS, state: 'manual_review', nextCheckAtMs: null, reviewReason: 'retries_exhausted:gateway_unavailable' })
  })
  it('the retry window ≈ 20 h after the grace (long enough for a slow refund; bounded)', () => {
    let total = 0
    for (let c = 1; c < FINALIZER_MAX_CHECKS; c++) total += recoveryBackoffMs(c)
    expect(total).toBeGreaterThan(18 * 60 * MIN)
    expect(total).toBeLessThan(24 * 60 * MIN)
    expect(FINALIZER_GRACE_MS).toBe(30 * MIN)
  })
  it('contradictory / terminal evidence enters manual review at ONCE — never retried', () => {
    for (const outcome of ['ambiguous', 'payment_entity_mismatch', 'replayed_still_pending', 'gateway_refund_failed'] as const) {
      expect(planFullCheck(0, outcome, NOW, 'why')).toEqual({ checks: 1, state: 'manual_review', nextCheckAtMs: null, reviewReason: `${outcome}:why` })
    }
  })
  it('applied → closed, nothing scheduled', () => {
    expect(planFullCheck(3, 'applied_processed', NOW)).toEqual({ checks: 4, state: 'closed', nextCheckAtMs: null, reviewReason: null })
  })
  it('a corrupt check count is treated as 0', () => {
    expect(planFullCheck(Number.NaN, 'gateway_pending', NOW).checks).toBe(1)
    expect(planFullCheck(-4, 'gateway_pending', NOW).checks).toBe(1)
  })
})

describe('R-C · fullCheckDue', () => {
  it('no record → due; back-off → not before nextCheckAtMs; manual review → never automatically', () => {
    expect(fullCheckDue(undefined, NOW)).toBe('due')
    expect(fullCheckDue({ nextCheckAtMs: NOW + 1 }, NOW)).toBe('backoff')
    expect(fullCheckDue({ nextCheckAtMs: NOW }, NOW)).toBe('due')
    expect(fullCheckDue({ nextCheckAtMs: null, state: 'closed' }, NOW)).toBe('due')
    expect(fullCheckDue({ state: 'manual_review', nextCheckAtMs: null }, NOW)).toBe('review')
    expect(fullCheckDue({ state: 'manual_review', nextCheckAtMs: NOW - 1 }, NOW)).toBe('review')
  })
})

describe('R-C · wiring', () => {
  const SRC = read('lib/refunds/pendingRefundFinalizer.ts')
  const full = SRC.slice(SRC.indexOf('export async function finalizeStalledRefunds'), SRC.indexOf('// ─── R-D'))
  it('discovery is ORDERED and PAGED (claim time, then id; startAfter cursor) — never the unordered first page only', () => {
    expect(full).toMatch(/\.orderBy\('refundClaim\.at'\)\.orderBy\(FieldPath\.documentId\(\)\)/)
    expect(full).toMatch(/q = q\.startAfter\(cursor\)/)
    expect(full).toMatch(/while \(out\.scanned < scanLimit\)/)
  })
  it('back-off and manual review are filtered BEFORE a lookup slot is taken', () => {
    const due = full.indexOf("if (due === 'backoff')"), slot = full.indexOf('out.checked >= maxLookups')
    expect(due).toBeGreaterThan(0)
    expect(slot).toBeGreaterThan(due)
  })
  it('no gateway check starts below FINALIZER_MIN_LOOKUP_MS of the R-B budget', () => {
    expect(full).toMatch(/deadline - Date\.now\(\) < FINALIZER_MIN_LOOKUP_MS/)
  })
  it('the composite index exists, and a missing index falls back to the pre-R-C discovery (nothing disappears)', () => {
    const idx = JSON.parse(read('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string; order?: string }> }> }
    expect(idx.indexes.some(i => i.collectionGroup === 'registrations' && JSON.stringify(i.fields) === JSON.stringify([{ fieldPath: 'paymentStatus', order: 'ASCENDING' }, { fieldPath: 'refundClaim.at', order: 'ASCENDING' }]))).toBe(true)
    expect(full).toMatch(/isMissingIndex\(err\)/)
    expect(full).toMatch(/out\.indexFallback = true/)
  })
  it('manual review writes ONLY the check record — never the registration, intent or settlement', () => {
    const rec = SRC.slice(SRC.indexOf('async function recordFullCheck'), SRC.indexOf('async function checkFullClaim'))
    expect(rec).toMatch(/collection\(PARTIAL_CHECKS_COLLECTION\)/)
    expect(rec).not.toMatch(/registrations|paymentIntents|platformTransactions|releaseHold/)
  })
  it('a manual claim is never finalized from a gateway refund; the finalizer never creates a refund', () => {
    expect(SRC).toMatch(/c\.kind !== 'manual'/)
    expect(SRC).not.toMatch(/payments\.refund\(/)
  })
})
