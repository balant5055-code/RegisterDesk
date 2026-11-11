// P2.3 · WS4-D2 — dispute webhook DELIVERY evidence: the PURE rules (delivery key, timestamps, amounts, the changed-LOST
// comparison, effects) and the handler's contract pinned on SOURCE (replay before any logic, append-only create in the
// same transaction, outcome vs delivery metadata). Behaviour on real Firestore: tests/emulator/p23DisputeDelivery.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'node:crypto'
import {
  deliveryKeyFromRawBody, parseProviderTimestamp, gatewayPaise, compareLostAmounts, deliveryEffect, DELIVERY_KEY_RE, DELIVERY_EFFECTS, LOST_AMOUNT_REASON,
} from '@/lib/disputes/disputeDelivery'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const NOW = Date.UTC(2026, 10, 6, 12)

describe('delivery key', () => {
  it('WS4-D2.1: the route passes the x-razorpay-event-id header and the EXACT raw body; without a header the key is the exact-body SHA-256', () => {
    const route = src('app/api/webhooks/razorpay/route.ts')
    expect(route).toContain('handleDisputeEvent(parsed.event, { key: deliveryKeyFor(rawBody, req.headers.get(PROVIDER_EVENT_ID_HEADER)), providerCreatedAt: event.created_at })')
    expect(deliveryKeyFromRawBody('{}').source).toBe('body_sha256')
  })
  it('SHA-256 of the EXACT raw bytes: same body → same key; any byte different (even whitespace or key order) → another key', () => {
    const body = '{"event":"payment.dispute.lost","payload":{"dispute":{"entity":{"id":"disp_1","amount":500}}},"created_at":1800000000}'
    const k = deliveryKeyFromRawBody(body).key
    expect(k).toBe(createHash('sha256').update(Buffer.from(body, 'utf8')).digest('hex'))
    expect(k).toMatch(DELIVERY_KEY_RE)
    expect(deliveryKeyFromRawBody(body).key).toBe(k)
    expect(deliveryKeyFromRawBody(body + ' ').key).not.toBe(k)
    expect(deliveryKeyFromRawBody(JSON.stringify(JSON.parse(body), null, 1)).key).not.toBe(k)
    const uni = '{"note":"₹ refund — ok"}'
    expect(deliveryKeyFromRawBody(uni).key).toBe(createHash('sha256').update(Buffer.from(uni, 'utf8')).digest('hex'))
  })
})

describe('provider timestamps (evidence only)', () => {
  it('valid integer seconds → normalised; everything else recorded as invalid, never invented', () => {
    expect(parseProviderTimestamp(1_790_000_000, NOW)).toEqual({ raw: 1_790_000_000, valid: true, iso: new Date(1_790_000_000_000).toISOString(), invalidReason: null })
    expect(parseProviderTimestamp(undefined, NOW)).toEqual({ raw: null, valid: false, iso: null, invalidReason: 'absent' })
    expect(parseProviderTimestamp(null, NOW)).toMatchObject({ valid: false, invalidReason: 'absent' })
    expect(parseProviderTimestamp('1790000000', NOW)).toEqual({ raw: '1790000000', valid: false, iso: null, invalidReason: 'not_integer_seconds' })
    expect(parseProviderTimestamp(1_790_000_000.5, NOW)).toMatchObject({ valid: false, invalidReason: 'not_integer_seconds' })
    expect(parseProviderTimestamp(1_790_000_000_000, NOW)).toMatchObject({ valid: false, invalidReason: 'out_of_range' })   // milliseconds, not seconds
    expect(parseProviderTimestamp(1_000, NOW)).toMatchObject({ valid: false, invalidReason: 'out_of_range' })
    expect(parseProviderTimestamp({ a: 1 }, NOW)).toMatchObject({ raw: 'object', valid: false })
    expect(parseProviderTimestamp('x'.repeat(100), NOW).raw).toHaveLength(40)
  })
})

describe('amounts (integer paise) and the changed-LOST comparison', () => {
  it('gatewayPaise: a non-negative safe integer, else null — never 0 for a missing value', () => {
    expect([gatewayPaise(0), gatewayPaise(500), gatewayPaise(-1), gatewayPaise(1.5), gatewayPaise('500'), gatewayPaise(null), gatewayPaise(undefined), gatewayPaise(NaN)]).toEqual([0, 500, null, null, null, null, null, null])
  })
  it('compares the disputed amount AND amount_deducted; one side missing is ambiguous; both missing is not a change', () => {
    const r = { amountPaise: 1000, amountDeductedPaise: 1000 }
    expect(compareLostAmounts(r, { amountPaise: 1000, amountDeductedPaise: 1000 })).toBe('same')
    expect(compareLostAmounts(r, { amountPaise: 900, amountDeductedPaise: 1000 })).toBe('changed')
    expect(compareLostAmounts(r, { amountPaise: 1000, amountDeductedPaise: 400 })).toBe('changed')
    expect(compareLostAmounts(r, { amountPaise: 1000, amountDeductedPaise: null })).toBe('ambiguous')
    expect(compareLostAmounts(r, { amountPaise: null, amountDeductedPaise: 1000 })).toBe('ambiguous')
    expect(compareLostAmounts({ amountPaise: 1000, amountDeductedPaise: null }, { amountPaise: 1000, amountDeductedPaise: undefined })).toBe('same')
    expect(compareLostAmounts(r, { amountPaise: 900, amountDeductedPaise: null })).toBe('changed')                 // a change wins over an ambiguity
    // a recorded disputed amount of 0 is the parser's placeholder for an INVALID amount — not comparable, never "0 vs 1000"
    expect(compareLostAmounts({ amountPaise: 0, amountDeductedPaise: 1000 }, { amountPaise: 1000, amountDeductedPaise: 1000 })).toBe('ambiguous')
    expect(LOST_AMOUNT_REASON).toEqual({ changed: 'lost_amount_changed', ambiguous: 'lost_amount_ambiguous' })
  })
})

describe('processing effects', () => {
  it('only what the committed transaction did — a loss is "pending" (its reversal is the next, separate step)', () => {
    expect(deliveryEffect('protected', 'open', false)).toBe('protected')
    expect(deliveryEffect('protected', 'won', true)).toBe('re_protected')
    expect(deliveryEffect('released', 'won', false)).toBe('released')
    expect(deliveryEffect('loss_applied', 'lost', false)).toBe('loss_pending')
    expect(deliveryEffect('review', 'won', false)).toBe('review')
    expect(deliveryEffect('duplicate', 'won', false)).toBe('duplicate')
    expect(deliveryEffect('updated', 'won', false)).toBe('evidence_only')
    expect(deliveryEffect('created', 'won', false)).toBe('not_applicable')
    expect(DELIVERY_EFFECTS).not.toContain('loss_applied')
  })
})

describe('handler contract (SOURCE)', () => {
  const s = src('lib/disputes/paymentDisputes.ts')
  const code = s.replace(/^\s*\/\/.*$/gm, '')
  it('an exact replay is recognised after the reads and BEFORE any review / lifecycle logic, and writes nothing but (WS4-D2.3) a write-once fingerprint backfill', () => {
    const replay = code.slice(code.indexOf("    if (identity.kind === 'replay') {"), code.indexOf('    const problems = [...ev.problems]'))
    expect(replay.length).toBeGreaterThan(50)
    expect(code.indexOf("    if (identity.kind === 'replay') {")).toBeLessThan(code.indexOf('    const problems = [...ev.problems]'))
    expect(replay.match(/tx\.(set|update|create|delete)\(/g)).toEqual(['tx.create('])                      // the fingerprint backfill only
    expect(replay).toContain('tx.create(fpRef, {')
    expect(replay).not.toMatch(/tx\.(set|update|delete)\(|review\(|protect\(|unprotect\(/)
    expect(replay).toContain("const resume = rec?.status === 'lost' && rec.lossApplied !== true && !!ptxRef")   // a pending loss still resumes
    expect(replay).toContain('replayed: true')
  })
  it('the delivery is created append-only (create) in the SAME transaction, after the decision; lastDeliveredEvent likewise', () => {
    expect(code.match(/tx\.create\(deliveryRef,/g)).toHaveLength(1)
    expect(code).not.toMatch(/tx\.(set|update)\(deliveryRef/)
    expect(code.indexOf('const result = decide()')).toBeLessThan(code.indexOf('tx.create(deliveryRef,'))
    expect(code).toContain('tx.update(ref, { lastDeliveredEvent: { ...eventRef, processedAt: now } })')
    expect(code.match(/lastDeliveredEvent/g)).toHaveLength(1)
  })
  it('lastOutcomeEvent is written ONLY on a lifecycle transition: a new record, a win applied, a loss marked', () => {
    expect(code.match(/lastOutcomeEvent: eventRef/g)).toHaveLength(3)
    expect(code).toContain("status: 'won', outcome: 'won', resolvedAt: FieldValue.serverTimestamp(), lastOutcomeEvent: eventRef")
    expect(code).toContain("status: 'lost', outcome: 'lost', lossApplied: false, lastOutcomeEvent: eventRef")
  })
  it('a changed / ambiguous LOST amount goes to review and never resumes or re-applies a loss', () => {
    // (WS4-G: the review first records the refund-gross reservation the LOST implies — never a debit / reversal)
    expect(code).toContain("if (lostCmp !== 'same') { reserveChargeback(); tx.update(ref, { ...base, ...reviewFields() }); return out('review', 'lost') }")
    expect(code).toContain("if (blockers.length || status === 'review' || lostCmp !== 'same') {")
    expect(code.indexOf("if (lostCmp !== 'same') { reserveChargeback(); tx.update")).toBeLessThan(code.indexOf("return out('loss_applied', 'lost', ptxRef?.id ?? null)"))
  })
  it('backward compatible: the delivery is optional, lastEventType / lastEntityStatus and the first-per-type events map are kept', () => {
    expect(code).toContain('export async function handleDisputeEvent(ev: ParsedDisputeEvent, delivery?: DisputeDelivery)')
    expect(code).toContain('lastEventType: ev.eventType, lastEntityStatus: ev.entityStatus, updatedAt: FieldValue.serverTimestamp(),')
    expect(code).toContain('[`events.${evKey}`]: duplicateEvent ? seen[evKey] : eventEntry,')
    // a record with no LOST evidence yet compares as "same" (never invented)
    expect(code).toContain("const lostCmp = recordedLost ? compareLostAmounts(")
  })
})
