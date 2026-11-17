// PAID_AT-1 — the payment-time rule (resolvePaidAt) and where it may be written.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

const { resolvePaidAt, PAID_AT_CLOCK_SKEW_MS, PAID_AT_MAX_AGE_MS } = await import('@/lib/payments/paidAtEvidence')

const NOW = 1_800_000_000_000
const CREATED = NOW - 10 * 60_000
const ev = (capturedAt: unknown) => ({ provider: 'test', capturedAt })
const ts = (ms: number) => ({ toMillis: () => ms })
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('PAID_AT-1 · resolvePaidAt', () => {
  it('a valid VERIFIED gateway capture time is used, as gateway_capture (number or Timestamp-like)', () => {
    expect(resolvePaidAt({ evidence: ev(NOW - 60_000), intentCreatedAt: ts(CREATED), nowMs: NOW })).toEqual({ source: 'gateway_capture', atMs: NOW - 60_000 })
    expect(resolvePaidAt({ evidence: ev(ts(NOW - 60_000)), intentCreatedAt: ts(CREATED), nowMs: NOW })).toEqual({ source: 'gateway_capture', atMs: NOW - 60_000 })
  })
  it('NO evidence (every Razorpay path) → the settlement time, nothing rejected', () => {
    expect(resolvePaidAt({ nowMs: NOW })).toEqual({ source: 'settlement', rejected: null })
    expect(resolvePaidAt({ evidence: null, intentCreatedAt: ts(CREATED), nowMs: NOW })).toEqual({ source: 'settlement', rejected: null })
  })
  it('MISSING / MALFORMED gateway time → settlement fallback, reason recorded', () => {
    for (const bad of [undefined, null, 'yesterday', '1799999999000', NaN, Infinity, 1.5e12 + 0.5, {}, [], true]) {
      expect(resolvePaidAt({ evidence: ev(bad), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
    }
  })
  it('a SECONDS value (not milliseconds) or zero is malformed, never re-scaled', () => {
    expect(resolvePaidAt({ evidence: ev(Math.floor(NOW / 1000)), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
    expect(resolvePaidAt({ evidence: ev(0), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
  })
  it('NEGATIVE → rejected', () => {
    expect(resolvePaidAt({ evidence: ev(-5), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'negative' })
  })
  it('FUTURE beyond the skew → rejected; within the skew → accepted', () => {
    expect(resolvePaidAt({ evidence: ev(NOW + PAID_AT_CLOCK_SKEW_MS + 1), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'in_future' })
    expect(resolvePaidAt({ evidence: ev(NOW + PAID_AT_CLOCK_SKEW_MS), nowMs: NOW }).source).toBe('gateway_capture')
  })
  it('BEFORE the intent was created beyond the skew → rejected; within the skew → accepted', () => {
    expect(resolvePaidAt({ evidence: ev(CREATED - PAID_AT_CLOCK_SKEW_MS - 1), intentCreatedAt: ts(CREATED), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'before_intent_created' })
    expect(resolvePaidAt({ evidence: ev(CREATED - PAID_AT_CLOCK_SKEW_MS), intentCreatedAt: ts(CREATED), nowMs: NOW }).source).toBe('gateway_capture')
  })
  it('IMPLAUSIBLY OLD → rejected', () => {
    expect(resolvePaidAt({ evidence: ev(NOW - PAID_AT_MAX_AGE_MS - 1), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'implausibly_old' })
  })
  it('INVALID Firestore timestamp representations → malformed (a throwing / non-numeric toMillis, a bare {seconds})', () => {
    expect(resolvePaidAt({ evidence: ev({ toMillis: () => { throw new Error('x') } }), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
    expect(resolvePaidAt({ evidence: ev({ toMillis: () => 'soon' }), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
    expect(resolvePaidAt({ evidence: ev({ seconds: Math.floor(NOW / 1000), nanoseconds: 0 }), nowMs: NOW })).toEqual({ source: 'settlement', rejected: 'malformed' })
  })
  it('an unreadable intent createdAt only drops that bound (age / future bounds still apply)', () => {
    expect(resolvePaidAt({ evidence: ev(NOW - 60_000), intentCreatedAt: 'garbage', nowMs: NOW }).source).toBe('gateway_capture')
    expect(resolvePaidAt({ evidence: ev(NOW - 60_000), intentCreatedAt: ts(Number.NaN), nowMs: NOW }).source).toBe('gateway_capture')
  })
})

describe('PAID_AT-1 · where paidAt may be written', () => {
  const SETTLE = read('lib/payments/settleCapturedRegistration.ts')
  it('written TWICE, both inside the creating settlement transaction: the registration and the intent, the same value', () => {
    expect(SETTLE.match(/\.\.\.paidAtFields\(\)/g)).toHaveLength(2)
    expect(SETTLE).toMatch(/registeredAt: +FieldValue\.serverTimestamp\(\),\n\s+updatedAt: +FieldValue\.serverTimestamp\(\),\n\s+\.\.\.paidAtFields\(\),/)
    expect(SETTLE).toMatch(/status: 'paid', registrationId, paymentId, updatedAt: FieldValue\.serverTimestamp\(\),\n\s+\.\.\.paidAtFields\(\),/)
    expect(SETTLE).toMatch(/paidAt: paid\.source === 'gateway_capture' \? Timestamp\.fromMillis\(paid\.atMs\) : FieldValue\.serverTimestamp\(\), paidAtSource: paid\.source/)
  })
  it('the replay fast path returns BEFORE any write (a duplicate verify / webhook / sweep never rewrites it)', () => {
    const fast = SETTLE.indexOf("if (intent.status === 'paid' && intent.registrationId)")
    expect(fast).toBeGreaterThan(0)
    expect(fast).toBeLessThan(SETTLE.indexOf('...paidAtFields()'))
  })
  it('NO Razorpay settlement caller passes the payment creation time as capture evidence', () => {
    for (const f of ['app/api/registrations/verify-payment/route.ts', 'app/api/webhooks/razorpay/route.ts', 'lib/payments/registrationReconciliation.ts', 'lib/payments/recoverOrphanedCapture.ts']) {
      expect(read(f), f).not.toMatch(/paidAtEvidence/)
    }
  })
  it('no refund / manual-refund / reconciliation code writes a registration or intent paidAt (only the two pre-existing LEDGER reversal rows carry one)', () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap(n => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : [] })
    const files = [...walk(join(process.cwd(), 'lib/refunds')), join(process.cwd(), 'app/api/webhooks/razorpay/route.ts'), join(process.cwd(), 'lib/payments/registrationReconciliation.ts')]
    const hits = files.filter(f => /\bpaidAt(Source)?\s*:/.test(readFileSync(f, 'utf8'))).map(f => f.replace(/\\/g, '/').replace(/^.*\/lib\//, 'lib/'))
    // gatewayPartialReversal / manualRefunds create a NEGATIVE platformTransactions row (its own ledger paidAt) — not ours
    expect(hits.sort()).toEqual(['lib/refunds/gatewayPartialReversal.ts', 'lib/refunds/manualRefunds.ts'])
    expect(read('lib/refunds/gatewayPartialReversal.ts')).toMatch(/parentTransactionId: input\.ptxRef\.id[\s\S]{0,400}paidAt: now/)
    expect(read('lib/refunds/manualRefunds.ts')).not.toMatch(/paidAtSource/)
  })
  it('the LEDGER paidAt (credit time, drives the 48 h release hold) is unchanged', () => {
    expect(read('lib/firebase/firestore/platformTransactions.ts')).toMatch(/paidAt: +FieldValue\.serverTimestamp\(\),/)
  })
})
