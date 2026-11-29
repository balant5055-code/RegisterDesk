// P2.3 Phase A · A3 — authenticated integrity (HMAC-SHA-256) for inventory artefacts.
//
// Replaces the unkeyed SHA-256 checks. Every artefact the offline inventory pipeline stores carries an
// embedded `integrity` block:
//
//   { version: 1, algorithm: 'hmac-sha256', canonicalization: 'rd-canonical-json-v1',
//     artifact: 'dataset' | 'checkpoint' | 'segment-report' | 'merged-report', keyId, tag }
//
//   tag   = HMAC-SHA-256(integrityKey, DOMAIN(artifact) ‖ canonicalJson(artefact WITHOUT `integrity`))
//   keyId = HMAC-SHA-256(integrityKey, 'rd-inventory-integrity-key-id:v1')[:16 hex] — identifies the key
//           without revealing it (never an unkeyed hash of the key).
//
// • The key is ALWAYS supplied in memory by the calling workflow. This module never reads argv, the
//   environment or any file, and the key never appears in an artefact, log line or error message.
//   JavaScript cannot guarantee key material is erased from memory (immutable strings, GC copies); see
//   the known limitation documented in integrityKeyHandoff.ts.
// • Trust boundaries that verify (P2.3 A3/A3.1): scan resume (checkpoint + reports), mergeVerifiedReports,
//   the planner (verifiedPlanner.ts), dataset import, Firestore extraction resume and R2 extraction.
// • The integrity key is separate from the organizer pseudonymization key: it must differ from it, and
//   from the public fake-source test key.
// • DOMAIN binds the tag to the artefact type, so a checkpoint tag can never authenticate a report.
// • canonicalJson: sorted keys (UTF-16 code-unit order), no whitespace, JSON string escaping, ECMAScript
//   number formatting (finite only); object members whose value is `undefined` are omitted (as JSON
//   does); non-plain objects, functions, bigint, symbols and undefined array items are refused.
// • A STORED artefact must also be byte-for-byte its signed form (`formatSignedArtifact`), so any edit
//   to the file — even whitespace — is refused, and duplicate-key tricks cannot survive.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, pseudonymKeyId } from './extraction/pseudonym'

export const INTEGRITY_FIELD = 'integrity' as const
export const INTEGRITY_VERSION = 1 as const
export const INTEGRITY_ALGORITHM = 'hmac-sha256' as const
export const CANONICALIZATION = 'rd-canonical-json-v1' as const
// RD-STORAGE Commit 1 — 'import-marker': the signed record of what was imported into the dedicated emulator.
export const INTEGRITY_ARTIFACTS = ['dataset', 'checkpoint', 'segment-report', 'merged-report', 'import-marker'] as const
export type IntegrityArtifact = typeof INTEGRITY_ARTIFACTS[number]
export const MIN_INTEGRITY_KEY_BYTES = 32
export const MAX_INTEGRITY_KEY_BYTES = 1024
const MAX_DEPTH = 100

export interface IntegrityBlock {
  version: typeof INTEGRITY_VERSION
  algorithm: typeof INTEGRITY_ALGORITHM
  canonicalization: typeof CANONICALIZATION
  artifact: IntegrityArtifact
  keyId: string
  tag: string
}
const BLOCK_KEYS = ['algorithm', 'artifact', 'canonicalization', 'keyId', 'tag', 'version']
const KEY_ID = /^[a-f0-9]{16}$/
const TAG = /^[a-f0-9]{64}$/

/** Raised for an unusable key. The message never contains key material. */
export class IntegrityKeyError extends Error {
  constructor(message: string) { super(message); this.name = 'IntegrityKeyError' }
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && timingSafeEqual(a, b)

/** Refuses a key that is missing, too short/long, degenerate, or the public fake-source test key. */
export function assertIntegrityKey(key: unknown): asserts key is Uint8Array {
  if (!(key instanceof Uint8Array)) throw new IntegrityKeyError('an integrity key (bytes, supplied in memory) is required')
  if (key.length < MIN_INTEGRITY_KEY_BYTES) throw new IntegrityKeyError(`the integrity key must be at least ${MIN_INTEGRITY_KEY_BYTES} bytes`)
  if (key.length > MAX_INTEGRITY_KEY_BYTES) throw new IntegrityKeyError(`the integrity key must be at most ${MAX_INTEGRITY_KEY_BYTES} bytes`)
  if (key.every(b => b === key[0])) throw new IntegrityKeyError('the integrity key is degenerate (every byte is the same)')
  if (sameBytes(key, FAKE_SOURCE_TEST_PSEUDONYM_KEY)) throw new IntegrityKeyError('the public fake-source test key can never be an integrity key')
}

/** Key separation: the integrity key must never equal the organizer pseudonymization key. */
export function assertKeysSeparate(integrityKey: Uint8Array, pseudonymKey: Uint8Array): void {
  if (sameBytes(integrityKey, pseudonymKey)) throw new IntegrityKeyError('the integrity key must be different from the pseudonymization key')
}

/** A non-secret identifier of the key (keyed, so it cannot be used to test guesses offline without the key). */
export function integrityKeyId(key: Uint8Array): string {
  assertIntegrityKey(key)
  return createHmac('sha256', key).update('rd-inventory-integrity-key-id:v1').digest('hex').slice(0, 16)
}

// ─── canonical serialization ───────────────────────────────────────────────────

export class CanonicalizationError extends Error {
  constructor(message: string) { super(message); this.name = 'CanonicalizationError' }
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function canon(v: unknown, depth: number, inArray: boolean): string | undefined {
  if (depth > MAX_DEPTH) throw new CanonicalizationError('nested too deeply')
  if (v === null) return 'null'
  switch (typeof v) {
    case 'boolean': return v ? 'true' : 'false'
    case 'string': return JSON.stringify(v)
    case 'number':
      if (!Number.isFinite(v)) throw new CanonicalizationError('a number is not finite')
      return JSON.stringify(v)                                         // ECMAScript Number::toString; -0 → "0"
    case 'undefined':
      if (inArray || depth === 0) throw new CanonicalizationError('undefined is not representable')
      return undefined                                                 // an object member: omitted, as in JSON
    case 'object': {
      if (Array.isArray(v)) return `[${v.map(x => canon(x, depth + 1, true)).join(',')}]`
      if (!isPlainObject(v)) throw new CanonicalizationError('only plain objects are representable')
      const parts: string[] = []
      for (const k of Object.keys(v).sort()) {
        const c = canon((v as Record<string, unknown>)[k], depth + 1, false)
        if (c !== undefined) parts.push(`${JSON.stringify(k)}:${c}`)
      }
      return `{${parts.join(',')}}`
    }
    default: throw new CanonicalizationError(`a ${typeof v} is not representable`)
  }
}

/** The one canonical byte string for a JSON value (version `rd-canonical-json-v1`). */
export function canonicalJson(value: unknown): string {
  return canon(value, 0, false) as string
}

// ─── sign / verify ─────────────────────────────────────────────────────────────

const DOMAIN = (artifact: IntegrityArtifact) => `registerdesk.inventory-integrity\u0000v${INTEGRITY_VERSION}\u0000${CANONICALIZATION}\u0000${artifact}\u0000`
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function withoutIntegrity(v: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(v).filter(([k]) => k !== INTEGRITY_FIELD))
}
function computeTag(artifact: IntegrityArtifact, payload: Record<string, unknown>, key: Uint8Array): string {
  return createHmac('sha256', key).update(DOMAIN(artifact)).update(canonicalJson(payload)).digest('hex')
}
/** A dataset carries the pseudonymization key id; an integrity key with the same id IS that key. */
function datasetKeySeparationError(payload: Record<string, unknown>, key: Uint8Array): string | null {
  const ps = payload.pseudonymization
  return isObj(ps) && ps.keyId === pseudonymKeyId(key) ? 'the integrity key must be different from the pseudonymization key' : null
}

/** Returns a copy of `value` with a fresh `integrity` block (any existing block is replaced). */
export function signArtifact<T extends object>(artifact: IntegrityArtifact, value: T, key: Uint8Array): T & { integrity: IntegrityBlock } {
  assertIntegrityKey(key)
  if (!(INTEGRITY_ARTIFACTS as readonly string[]).includes(artifact)) throw new Error('unsupported integrity artifact type')
  if (!isObj(value) || !isPlainObject(value)) throw new CanonicalizationError('only a plain object can be signed')
  const payload = withoutIntegrity(value)
  if (artifact === 'dataset') { const sep = datasetKeySeparationError(payload, key); if (sep) throw new IntegrityKeyError(sep) }
  const integrity: IntegrityBlock = {
    version: INTEGRITY_VERSION, algorithm: INTEGRITY_ALGORITHM, canonicalization: CANONICALIZATION,
    artifact, keyId: integrityKeyId(key), tag: computeTag(artifact, payload, key),
  }
  return { ...payload, integrity } as T & { integrity: IntegrityBlock }
}

export type VerifyResult = { ok: true; payload: Record<string, unknown>; tag: string } | { ok: false; error: string }

/**
 * Verifies an artefact object against `key`. On success returns the payload WITHOUT the integrity block.
 * Every failure is reported as a reason; reasons never contain the key, the tag or artefact values.
 */
export function verifyArtifact(artifact: IntegrityArtifact, value: unknown, key: Uint8Array): VerifyResult {
  assertIntegrityKey(key)
  if (!isObj(value)) return { ok: false, error: 'not an object' }
  const b = value[INTEGRITY_FIELD]
  if (b === undefined) return { ok: false, error: 'no integrity tag — unauthenticated artefacts are refused' }
  if (!isObj(b)) return { ok: false, error: 'the integrity block is malformed' }
  if (Object.keys(b).length !== BLOCK_KEYS.length || !BLOCK_KEYS.every(k => k in b)) return { ok: false, error: 'the integrity block has missing or unexpected fields' }
  if (b.version !== INTEGRITY_VERSION) return { ok: false, error: 'unsupported integrity version' }
  if (b.algorithm !== INTEGRITY_ALGORITHM) return { ok: false, error: 'unsupported integrity algorithm' }
  if (b.canonicalization !== CANONICALIZATION) return { ok: false, error: 'unsupported canonicalization' }
  if (b.artifact !== artifact) return { ok: false, error: `the artefact is not a ${artifact}` }
  if (typeof b.keyId !== 'string' || !KEY_ID.test(b.keyId) || typeof b.tag !== 'string' || !TAG.test(b.tag)) return { ok: false, error: 'the integrity tag is malformed' }
  const payload = withoutIntegrity(value)
  if (artifact === 'dataset') { const sep = datasetKeySeparationError(payload, key); if (sep) return { ok: false, error: sep } }
  if (!sameBytes(Buffer.from(b.keyId, 'hex'), Buffer.from(integrityKeyId(key), 'hex'))) return { ok: false, error: 'signed with a different integrity key' }
  let expected: string
  try { expected = computeTag(artifact, payload, key) } catch (e) {
    return { ok: false, error: e instanceof CanonicalizationError ? `the content cannot be canonicalized (${e.message})` : 'the content cannot be canonicalized' }
  }
  if (!sameBytes(Buffer.from(b.tag, 'hex'), Buffer.from(expected, 'hex'))) return { ok: false, error: 'the integrity tag does not match — the content was modified' }
  return { ok: true, payload, tag: b.tag }
}

// ─── stored form ───────────────────────────────────────────────────────────────

/** The exact bytes a signed artefact is stored as: datasets compact; checkpoints and reports indented. */
export function formatSignedArtifact(artifact: IntegrityArtifact, signed: object): string {
  return artifact === 'dataset' ? JSON.stringify(signed) : JSON.stringify(signed, null, 2)
}
export function serializeSignedArtifact(artifact: IntegrityArtifact, value: object, key: Uint8Array): string {
  return formatSignedArtifact(artifact, signArtifact(artifact, value, key))
}

/** Parses + verifies a stored artefact. The text must be exactly its signed form. */
export function readSignedArtifactText(artifact: IntegrityArtifact, text: string, key: Uint8Array): VerifyResult {
  assertIntegrityKey(key)
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return { ok: false, error: 'not valid JSON' } }
  const v = verifyArtifact(artifact, parsed, key)
  if (!v.ok) return v
  if (formatSignedArtifact(artifact, parsed as object) !== text) return { ok: false, error: 'the file is not exactly its signed form — it was modified after signing' }
  return v
}
