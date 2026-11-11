// P2.3 · WS4-D2.3 — the dispute body FINGERPRINT (independent of the delivery key): the pure identity decision (cases A–F,
// historical records, conflicts), the conflict key, and the handler's contract pinned on SOURCE.
// Real Firestore: tests/emulator/p23DisputeFingerprint.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createHash } from 'node:crypto'
import {
  deliveryKeyFor, providerEventKey, conflictKeyFor, decideDeliveryIdentity, DELIVERY_KEY_RE, DELIVERY_IDENTITY_CONFLICT_REASON, BODY_FINGERPRINTS, DELIVERY_CONFLICTS,
  type DeliveryRecordView,
} from '@/lib/disputes/disputeDelivery'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const X = '{"event":"payment.dispute.closed","payload":{"dispute":{"entity":{"id":"disp_1"}}},"created_at":1790000000}'
const Y = X.replace('1790000000', '1790000001')
const none = { deliveryRecord: null, bodyHashRecord: null, fingerprintExists: false, legacyMatch: null, conflictExists: false }
const rec = (id: string, o: Partial<DeliveryRecordView> = {}): DeliveryRecordView => ({ id, deliveryKey: id, ...o })

describe('fingerprint and delivery key are independent', () => {
  it('the fingerprint is the exact raw-body SHA-256 whatever the header — present, other, missing or invalid', () => {
    for (const h of ['evt_A', 'evt_B', null, '', 'has space', 'x'.repeat(200)]) expect(deliveryKeyFor(X, h).bodySha256, String(h)).toBe(sha(X))
    expect(deliveryKeyFor(X, 'evt_A').key).toBe(providerEventKey('evt_A'))
    expect(deliveryKeyFor(X, 'evt_B').key).toBe(providerEventKey('evt_B'))
    expect(deliveryKeyFor(X, null).key).toBe(sha(X))
    expect(deliveryKeyFor(X, 'has space')).toMatchObject({ source: 'body_sha256', key: sha(X), providerEventId: null })
    expect(deliveryKeyFor(Y, 'evt_A').bodySha256).not.toBe(sha(X))
  })
  it('the conflict key is deterministic, Firestore-safe, and distinct per (provider id, incoming body)', () => {
    expect(conflictKeyFor('evt_A', sha(Y))).toBe(conflictKeyFor('evt_A', sha(Y)))
    expect(conflictKeyFor('evt_A', sha(Y))).toMatch(DELIVERY_KEY_RE)
    expect(conflictKeyFor('evt_A', sha(Y))).toBe(sha(`razorpay_event_conflict:evt_A:${sha(Y)}`))
    expect(conflictKeyFor('evt_A', sha(Y))).not.toBe(conflictKeyFor('evt_A', sha(X)))
    expect(conflictKeyFor('evt_A', sha(Y))).not.toBe(conflictKeyFor('evt_B', sha(Y)))
    expect(conflictKeyFor('evt_A', sha(Y))).not.toBe(providerEventKey('evt_A'))
    expect([BODY_FINGERPRINTS, DELIVERY_CONFLICTS, DELIVERY_IDENTITY_CONFLICT_REASON]).toEqual(['bodyFingerprints', 'deliveryConflicts', 'delivery_identity_conflict'])
  })
})

describe('decideDeliveryIdentity — cases A–F', () => {
  it('E · a new id and a new body → new (processed)', () => {
    expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, 'evt_A'), ...none })).toEqual({ kind: 'new' })
    expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, null), ...none })).toEqual({ kind: 'new' })               // F, first time
  })
  it('A · the provider id recorded with the SAME body → replay (no backfill when the fingerprint exists)', () => {
    const k = deliveryKeyFor(X, 'evt_A')
    expect(decideDeliveryIdentity({ key: k, ...none, deliveryRecord: rec(k.key, { keySource: 'provider_event_id', providerEventId: 'evt_A', bodySha256: sha(X) }), fingerprintExists: true }))
      .toEqual({ kind: 'replay', via: 'delivery_key', backfill: null })
  })
  it('B / F · the fingerprint exists → replay, whatever id the header carries (another, missing, invalid)', () => {
    for (const h of ['evt_B', null, 'has space']) expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, h), ...none, fingerprintExists: true }), String(h)).toEqual({ kind: 'replay', via: 'fingerprint', backfill: null })
  })
  it('C · a legacy body-hash record (no fingerprint) → replay, backfilling the fingerprint from it', () => {
    const legacy = rec(sha(X), { keySource: 'body_sha256', bodySha256: sha(X) })
    expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, 'evt_A'), ...none, bodyHashRecord: legacy }))
      .toEqual({ kind: 'replay', via: 'body_hash_record', backfill: { firstDeliveryKey: sha(X), firstDeliveryKeySource: 'body_sha256', firstProviderEventId: null } })
    // a header-less replay of a header-less (D2) record finds it at its own key; a D2 record without keySource defaults to body_sha256
    expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, null), ...none, deliveryRecord: { id: sha(X) } }))
      .toEqual({ kind: 'replay', via: 'delivery_key', backfill: { firstDeliveryKey: sha(X), firstDeliveryKeySource: 'body_sha256', firstProviderEventId: null } })
  })
  it('historical D2.1 provider-keyed record (bodySha256, no fingerprint) found by the bounded lookup → replay + backfill', () => {
    const hist = rec(providerEventKey('evt_A'), { keySource: 'provider_event_id', providerEventId: 'evt_A', bodySha256: sha(X) })
    for (const h of ['evt_B', null]) expect(decideDeliveryIdentity({ key: deliveryKeyFor(X, h), ...none, legacyMatch: hist }), String(h))
      .toEqual({ kind: 'replay', via: 'legacy_body_sha256', backfill: { firstDeliveryKey: providerEventKey('evt_A'), firstDeliveryKeySource: 'provider_event_id', firstProviderEventId: 'evt_A' } })
  })
  it('D · the provider id recorded with a DIFFERENT body → conflict (and its repeat → conflict_repeat); never a replay or "new"', () => {
    const k = deliveryKeyFor(Y, 'evt_A')
    const orig = rec(providerEventKey('evt_A'), { keySource: 'provider_event_id', providerEventId: 'evt_A', bodySha256: sha(X) })
    expect(decideDeliveryIdentity({ key: k, ...none, deliveryRecord: orig })).toEqual({ kind: 'conflict', existingDeliveryKey: providerEventKey('evt_A'), existingBodySha256: sha(X) })
    expect(decideDeliveryIdentity({ key: k, ...none, deliveryRecord: orig, fingerprintExists: true })).toMatchObject({ kind: 'conflict' })   // the id check comes first
    expect(decideDeliveryIdentity({ key: k, ...none, deliveryRecord: orig, conflictExists: true })).toEqual({ kind: 'conflict_repeat' })
    // a record with no recorded body (cannot tell) is treated as a replay, never a conflict
    expect(decideDeliveryIdentity({ key: k, ...none, deliveryRecord: rec(providerEventKey('evt_A')) })).toMatchObject({ kind: 'replay', via: 'delivery_key' })
  })
})

describe('handler contract (SOURCE)', () => {
  const code = src('lib/disputes/paymentDisputes.ts').replace(/^\s*\/\/.*$/gm, '')
  const idBlock = code.slice(code.indexOf('const legacyQ = '), code.indexOf('const problems = [...ev.problems]'))
  it('every identity read happens in the transaction BEFORE any write; the legacy lookup is dispute-scoped, equality, limit(1)', () => {
    expect(code).toContain('fpRef ? tx.get(fpRef) : Promise.resolve(null), conflictRef ? tx.get(conflictRef) : Promise.resolve(null)')
    expect(idBlock).toContain("await tx.get(ref.collection(DELIVERIES).where('bodySha256', '==', delivery.key.bodySha256).limit(1))")
    expect(code.indexOf("where('bodySha256', '==', delivery.key.bodySha256).limit(1)")).toBeLessThan(code.indexOf('tx.create(conflictRef!'))
    expect(code.indexOf('const identity = delivery')).toBeLessThan(code.indexOf('const problems = [...ev.problems]'))
  })
  it('a conflict writes ONLY its evidence + the review flag (never lifecycle, protection or money); a repeat writes nothing', () => {
    const conflict = idBlock.slice(idBlock.indexOf("if (identity.kind === 'conflict'"), idBlock.indexOf("if (identity.kind === 'replay')"))
    expect(conflict.match(/tx\.(set|update|create|delete)\(/g)).toEqual(['tx.create(', 'tx.update('])
    expect(conflict).toContain('tx.update(ref, { reviewOpen: true, reviewReasons: FieldValue.arrayUnion(DELIVERY_IDENTITY_CONFLICT_REASON), reviewFlaggedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() })')
    expect(conflict).toContain('reverse: null')
    expect(conflict).not.toMatch(/protect\(|status:\s*'|lossApplied|holdActive|lastDeliveredEvent|lastOutcomeEvent/)
  })
  it('a replay writes at most the write-once fingerprint backfill, then (only) resumes a genuinely pending loss', () => {
    const replay = idBlock.slice(idBlock.indexOf("if (identity.kind === 'replay')"))
    expect(replay.match(/tx\.(set|update|create|delete)\(/g)).toEqual(['tx.create('])
    expect(replay).toContain("tx.create(fpRef, { bodySha256: delivery!.key.bodySha256, createdAt: Timestamp.now(), ...identity.backfill, source: 'legacy_record_backfill' })")
    expect(replay).toContain("const resume = rec?.status === 'lost' && rec.lossApplied !== true && !!ptxRef")
  })
  it('a NEW delivery creates exactly one delivery record and one fingerprint (no redundant body-hash record)', () => {
    expect(code).toContain("tx.create(fpRef!, { bodySha256: delivery.key.bodySha256, createdAt: now, firstDeliveryKey: delivery.key.key, firstDeliveryKeySource: delivery.key.source, firstProviderEventId: delivery.key.providerEventId, source: 'new_delivery' })")
    expect(code.match(/tx\.create\(deliveryRef,/g)).toHaveLength(1)
    expect(code.match(/tx\.create\(/g)).toHaveLength(4)                       // delivery, fingerprint (new), fingerprint (backfill), conflict
  })
})
