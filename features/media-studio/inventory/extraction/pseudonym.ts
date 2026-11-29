// RD-STORAGE-08 Phase 2C.5 — keyed pseudonyms for organizer uids (data minimization).
//
// The reconciliation engine uses an organizer uid ONLY as an equality key (the asset query, the
// gallery/event ownership cross-check and the mediaSettings document id). A keyed HMAC preserves
// equality inside one dataset, so ownership validation and object matching are unchanged, while the
// real uid (a personal identifier of an organizer account) never leaves the extraction boundary.
//
// The key is supplied per extraction by the operator (or, for the FAKE source only, a fixed public
// test key), held in memory only, and destroyed after the extraction. The dataset records only a
// key id (a sha-256 prefix) so a resume can prove it uses the same key. Without the key the
// pseudonyms cannot be reversed or linked to other datasets.

import { createHash, createHmac } from 'node:crypto'

export const MIN_PSEUDONYM_KEY_BYTES = 32

export function assertPseudonymKey(key: unknown): asserts key is Uint8Array {
  if (!(key instanceof Uint8Array) || key.byteLength < MIN_PSEUDONYM_KEY_BYTES) {
    throw new Error(`a pseudonymization key of at least ${MIN_PSEUDONYM_KEY_BYTES} bytes is required`)
  }
}

export function pseudonymKeyId(key: Uint8Array): string {
  return createHash('sha256').update('rd-inventory-pseudonym-key-id:').update(key).digest('hex').slice(0, 16)
}

/** `o_` + 24 hex (96 bits). Deterministic for one key; unlinkable across keys. */
export function pseudonymizeOrganizer(key: Uint8Array, uid: string): string {
  return `o_${createHmac('sha256', key).update(`organizerUid:${uid}`).digest('hex').slice(0, 24)}`
}

/** FAKE SOURCES ONLY: a fixed, public test key (never used for real data). */
export const FAKE_SOURCE_TEST_PSEUDONYM_KEY = new Uint8Array(Buffer.from('registerdesk-fake-source-test-pseudonym-key-v1-not-secret', 'utf8'))
