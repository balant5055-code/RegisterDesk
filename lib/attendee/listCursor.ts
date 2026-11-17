// Signed keyset cursors for the attendee portal lists — server-only (P-1).
//
// ─── Why not a document id ────────────────────────────────────────────────────
// The previous cursor was a raw document id that the server LOOKED UP and passed to
// startAfter(snapshot). That (a) silently restarted at page one when the document had been
// deleted, (b) threw a 500 for an id containing '/', and (c) let an attendee probe another
// attendee's document by using its id as a starting position. A keyset cursor carries the
// position itself — the sort timestamp and the document id — so nothing is looked up.
//
// ─── Format ───────────────────────────────────────────────────────────────────
//   <base64url(JSON {v:1, k, s, n, id})>.<hex HMAC-SHA256>
//     k  — list kind ('registrations' | 'tickets' | 'donations' | 'certificates')
//     s  — sort Timestamp seconds;  n — its nanoseconds (Firestore server timestamps carry
//          sub-millisecond precision; a millisecond cursor would skip or repeat records)
//     id — the document id, the explicit tie-break
// The MAC is keyed (lib/security/serverKeys, purpose 'attendee-list-cursor') over
//   kind NUL ownerEmail NUL payload
// so a cursor is bound to ONE list and ONE signed-in attendee without the email (or any
// session identifier) ever appearing in the payload. Any mismatch throws InvalidCursorError,
// which the routes answer with HTTP 400 { error: 'invalid_cursor' } — never page one.

import { timingSafeEqual } from 'crypto'
import { keyedId } from '@/lib/security/serverKeys'

export type AttendeeListKind = 'registrations' | 'tickets' | 'donations' | 'certificates'

export interface CursorPosition {
  seconds: number
  nanos:   number
  id:      string
}

export class InvalidCursorError extends Error {
  constructor() {
    super('invalid_cursor')
    this.name = 'InvalidCursorError'
  }
}

const VERSION        = 1
const MAX_CURSOR_LEN = 2_048
const SIG_RE         = /^[0-9a-f]{64}$/
const B64URL_RE      = /^[A-Za-z0-9_-]+$/
// Firestore Timestamp range: 0001-01-01 .. 9999-12-31.
const MIN_SECONDS    = -62_135_596_800
const MAX_SECONDS    = 253_402_300_799
const KINDS: ReadonlySet<string> = new Set<AttendeeListKind>(['registrations', 'tickets', 'donations', 'certificates'])

/** A Firestore document id: non-empty, ≤1500 bytes, no '/', not '.' or '..', not __reserved__. */
export function isValidDocId(id: unknown): id is string {
  return typeof id === 'string'
    && id.length > 0
    && Buffer.byteLength(id, 'utf8') <= 1_500
    && !id.includes('/')
    && id !== '.' && id !== '..'
    && !/^__.*__$/.test(id)
}

function mac(kind: AttendeeListKind, ownerEmail: string, payload: string): string {
  return keyedId('attendee-list-cursor', `${kind}\u0000${ownerEmail}\u0000${payload}`)
}

export function encodeCursor(kind: AttendeeListKind, ownerEmail: string, pos: CursorPosition): string {
  if (!isValidDocId(pos.id) || !Number.isInteger(pos.seconds) || !Number.isInteger(pos.nanos)) {
    throw new Error('[attendee/listCursor] refusing to encode an invalid position')
  }
  const payload = Buffer.from(JSON.stringify({ v: VERSION, k: kind, s: pos.seconds, n: pos.nanos, id: pos.id }), 'utf8').toString('base64url')
  return `${payload}.${mac(kind, ownerEmail, payload)}`
}

/**
 * Verifies and decodes a cursor for `kind` and the signed-in `ownerEmail`.
 * Throws InvalidCursorError for anything malformed, tampered, for another list, or minted
 * for another attendee. (A weak server secret propagates as WeakServerSecretError — a server
 * fault, not the caller's.)
 */
export function decodeCursor(raw: string, kind: AttendeeListKind, ownerEmail: string): CursorPosition {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LEN) throw new InvalidCursorError()
  const dot = raw.lastIndexOf('.')
  if (dot <= 0) throw new InvalidCursorError()
  const payload = raw.slice(0, dot)
  const sig     = raw.slice(dot + 1)
  if (!B64URL_RE.test(payload) || !SIG_RE.test(sig)) throw new InvalidCursorError()

  // Signature FIRST, over the exact bytes received: nothing is parsed from an unverified cursor.
  const expected = Buffer.from(mac(kind, ownerEmail, payload), 'hex')
  const actual   = Buffer.from(sig, 'hex')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new InvalidCursorError()

  let body: unknown
  try { body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) } catch { throw new InvalidCursorError() }
  const b = body as { v?: unknown; k?: unknown; s?: unknown; n?: unknown; id?: unknown }
  if (b === null || typeof b !== 'object')                                         throw new InvalidCursorError()
  if (b.v !== VERSION || b.k !== kind || !KINDS.has(String(b.k)))                    throw new InvalidCursorError()
  if (!Number.isInteger(b.s) || (b.s as number) < MIN_SECONDS || (b.s as number) > MAX_SECONDS) throw new InvalidCursorError()
  if (!Number.isInteger(b.n) || (b.n as number) < 0 || (b.n as number) > 999_999_999) throw new InvalidCursorError()
  if (!isValidDocId(b.id))                                                           throw new InvalidCursorError()
  return { seconds: b.s as number, nanos: b.n as number, id: b.id }
}
