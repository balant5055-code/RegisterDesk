// P2.3 · WS4-D2.1 — Razorpay's x-razorpay-event-id as the PRIMARY dispute delivery key (exact-body SHA-256 fallback):
// extraction, validation, the Firestore-safe derivation, the legacy body-hash lookup, and the handler's replay contract.
// Real Firestore: tests/emulator/p23DisputeDeliveryEventId.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'node:crypto'
import { NextRequest } from 'next/server'
import {
  parseProviderEventId, providerEventKey, deliveryKeyFor, deliveryKeyFromRawBody, replayLookupKeys, PROVIDER_EVENT_ID_HEADER, PROVIDER_EVENT_ID_MAX, DELIVERY_KEY_RE,
} from '@/lib/disputes/disputeDelivery'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const BODY = '{"event":"payment.dispute.lost","payload":{"dispute":{"entity":{"id":"disp_1","amount":500}}},"created_at":1790000000}'

describe('x-razorpay-event-id extraction and validation', () => {
  it('a valid id is used (trimmed); the header NAME is case-insensitive (Headers.get)', () => {
    expect(PROVIDER_EVENT_ID_HEADER).toBe('x-razorpay-event-id')
    expect(parseProviderEventId('KyZtx1oRMjm3dO')).toBe('KyZtx1oRMjm3dO')
    expect(parseProviderEventId('  evt_123  ')).toBe('evt_123')
    for (const name of ['x-razorpay-event-id', 'X-Razorpay-Event-Id', 'X-RAZORPAY-EVENT-ID']) {
      const req = new NextRequest('http://localhost/x', { method: 'POST', headers: { [name]: 'evt_ABC' }, body: '{}' })
      expect(req.headers.get(PROVIDER_EVENT_ID_HEADER), name).toBe('evt_ABC')
    }
  })
  it('missing, empty, malformed and oversized values are unusable (→ body-hash fallback)', () => {
    for (const v of [null, undefined, '', '   ', 42, {}, 'has space', 'tab\tid', 'new\nline', 'ünïcode', 'a/b'.replace('/', '\u0000'), 'x'.repeat(PROVIDER_EVENT_ID_MAX + 1)])
      expect(parseProviderEventId(v), JSON.stringify(v)).toBeNull()
    expect(parseProviderEventId('x'.repeat(PROVIDER_EVENT_ID_MAX))).toBe('x'.repeat(PROVIDER_EVENT_ID_MAX))
    expect(parseProviderEventId('a/b')).toBe('a/b')                    // allowed as data — it never becomes a path
  })
})

describe('the delivery key', () => {
  it('provider key: deterministic, Firestore-safe (64 hex), never the raw value, never a body hash', () => {
    const k = deliveryKeyFor(BODY, 'evt_../../paymentDisputes/x')
    expect(k).toEqual({ key: providerEventKey('evt_../../paymentDisputes/x'), source: 'provider_event_id', bodySha256: sha(BODY), providerEventId: 'evt_../../paymentDisputes/x' })
    expect(k.key).toMatch(DELIVERY_KEY_RE)
    expect(k.key).toBe(sha('razorpay_event_id:evt_../../paymentDisputes/x'))
    expect(k.key).not.toBe(sha('evt_../../paymentDisputes/x'))       // namespaced
    expect(deliveryKeyFor(BODY, 'evt_1').key).toBe(deliveryKeyFor(BODY, 'evt_1').key)
  })
  it('no usable id → the exact-body SHA-256 (no JSON re-serialisation); a valid id never falls back', () => {
    expect(deliveryKeyFor(BODY, null)).toEqual({ key: sha(BODY), source: 'body_sha256', bodySha256: sha(BODY), providerEventId: null })
    expect(deliveryKeyFor(BODY, '  ')).toMatchObject({ source: 'body_sha256', key: sha(BODY) })
    expect(deliveryKeyFromRawBody(BODY)).toEqual(deliveryKeyFor(BODY, null))
    expect(deliveryKeyFor(BODY, 'evt_1').source).toBe('provider_event_id')
    expect(deliveryKeyFor(BODY, 'evt_1').key).not.toBe(sha(BODY))
  })
  it('same provider id with different body bytes → ONE key; different ids with identical bytes → DIFFERENT keys', () => {
    expect(deliveryKeyFor(BODY, 'evt_1').key).toBe(deliveryKeyFor(BODY + ' ', 'evt_1').key)
    expect(deliveryKeyFor(BODY, 'evt_1').bodySha256).not.toBe(deliveryKeyFor(BODY + ' ', 'evt_1').bodySha256)
    expect(deliveryKeyFor(BODY, 'evt_1').key).not.toBe(deliveryKeyFor(BODY, 'evt_2').key)
  })
  it('replay lookup: a provider-keyed delivery also checks its LEGACY body-hash record; a fallback delivery checks only its own', () => {
    expect(replayLookupKeys(deliveryKeyFor(BODY, 'evt_1'))).toEqual([providerEventKey('evt_1'), sha(BODY)])
    expect(replayLookupKeys(deliveryKeyFor(BODY, null))).toEqual([sha(BODY)])
  })
})

describe('handler contract (SOURCE)', () => {
  const code = src('lib/disputes/paymentDisputes.ts').replace(/^\s*\/\/.*$/gm, '')
  it('both the canonical and the legacy record are read IN the transaction, and either one is a replay — before any logic', () => {
    expect(code).toContain('const legacyRefs = delivery ? replayLookupKeys(delivery.key).filter(k => k !== delivery.key.key).map(k => ref.collection(DELIVERIES).doc(k)) : []')
    expect(code).toContain('...legacyRefs.map(r => tx.get(r))])')
    // WS4-D2.3 — the records read are decided by decideDeliveryIdentity (either one ⇒ replay), before any logic
    expect(code).toContain('const bodyHashSnap = legacySnaps.find(x => x?.exists) ?? null')
    expect(code).toContain('decideDeliveryIdentity({ key: delivery.key, deliveryRecord: viewOf(deliverySnap), bodyHashRecord: viewOf(bodyHashSnap),')
    expect(code.indexOf('const identity = delivery')).toBeLessThan(code.indexOf('const problems = [...ev.problems]'))
  })
  it('only the canonical record is created (append-only); the legacy record is never written or migrated; evidence of the key is kept', () => {
    // WS4-D2.3 — one DELIVERY record per processed body; the other creates are the fingerprint (new / backfill) and the conflict evidence
    expect(code.match(/tx\.create\(deliveryRef,/g)).toHaveLength(1)
    expect(code.match(/tx\.create\((\w+)/g)).toEqual(['tx.create(conflictRef', 'tx.create(fpRef', 'tx.create(deliveryRef', 'tx.create(fpRef'])
    expect(code).toContain('tx.create(deliveryRef, {')
    expect(code).not.toMatch(/tx\.(set|update|create|delete)\(legacy/)
    expect(code).toContain('providerEventId: delivery.key.providerEventId, bodySha256: delivery.key.bodySha256,')
  })
})
