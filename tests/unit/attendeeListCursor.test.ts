// lib/attendee/listCursor — signed keyset cursors (P-1).
import { describe, it, expect, vi } from 'vitest'

// lib/env is evaluated at import; give it a STRONG attendee secret before anything loads
// (tests/setup.ts only provides a short TICKET_SECRET, which serverKeys rightly refuses).
vi.hoisted(() => { process.env.ATTENDEE_SESSION_SECRET = 'unit-test-attendee-secret-0123456789abcdefABCDEF' })

import { encodeCursor, decodeCursor, InvalidCursorError, isValidDocId } from '@/lib/attendee/listCursor'
import { keyedId } from '@/lib/security/serverKeys'

const A = 'alice@rd.test'
const B = 'bob@rd.test'
const POS = { seconds: 1_762_600_000, nanos: 500_200_000, id: '3f0c1e2a-0000-4000-8000-000000000001' }

/** White-box: sign an arbitrary payload exactly as the module does, to reach body validation. */
function signRaw(kind: string, email: string, body: unknown): string {
  const payload = Buffer.from(JSON.stringify(body), 'utf8').toString('base64url')
  return `${payload}.${keyedId('attendee-list-cursor', `${kind}\u0000${email}\u0000${payload}`)}`
}

const bad = (raw: string, kind: Parameters<typeof decodeCursor>[1] = 'registrations', email = A) =>
  expect(() => decodeCursor(raw, kind, email)).toThrow(InvalidCursorError)

describe('attendee list cursor', () => {
  it('round-trips seconds, NANOseconds and the id exactly', () => {
    const c = encodeCursor('registrations', A, POS)
    expect(decodeCursor(c, 'registrations', A)).toEqual(POS)
  })

  it('carries no email or session identifier in the payload', () => {
    const c = encodeCursor('registrations', A, POS)
    const payload = Buffer.from(c.split('.')[0], 'base64url').toString('utf8')
    expect(payload).not.toContain('alice')
    expect(payload).not.toContain('@')
    expect(Object.keys(JSON.parse(payload)).sort()).toEqual(['id', 'k', 'n', 's', 'v'])
  })

  it('rejects a cursor minted for ANOTHER attendee', () => {
    bad(encodeCursor('registrations', A, POS), 'registrations', B)
  })

  it('rejects a cursor minted for ANOTHER list', () => {
    bad(encodeCursor('registrations', A, POS), 'donations')
    bad(encodeCursor('tickets', A, POS), 'registrations')
  })

  it('rejects any tampering with the payload or the signature', () => {
    const c = encodeCursor('registrations', A, POS)
    const [p, s] = c.split('.')
    const flip    = (str: string, i: number) => str.slice(0, i) + (str[i] === 'A' ? 'B' : 'A') + str.slice(i + 1)
    // Always a DIFFERENT hex digit (a substitution that happens to equal the original
    // would leave the signature valid and prove nothing).
    const flipHex = (str: string, i: number) => str.slice(0, i) + (str[i] === '0' ? '1' : '0') + str.slice(i + 1)
    bad(`${flip(p, 3)}.${s}`)
    bad(`${p}.${flipHex(s, 10)}`)
    bad(`${p}.${flipHex(s, 63)}`)
    bad(`${p}.${'0'.repeat(64)}`)
    // Re-encoding a modified body with the OLD signature.
    const forged = Buffer.from(JSON.stringify({ v: 1, k: 'registrations', s: 1, n: 0, id: 'x' })).toString('base64url')
    bad(`${forged}.${s}`)
  })

  it.each([
    ['empty', ''],
    ['no dot', 'abcdef'],
    ['empty payload', `.${'a'.repeat(64)}`],
    ['short signature', 'eyJ2IjoxfQ.abcd'],
    ['non-hex signature', `eyJ2IjoxfQ.${'z'.repeat(64)}`],
    ['payload not base64url', `a/b.${'a'.repeat(64)}`],
    ['a raw document id (the old cursor format)', '3f0c1e2a-0000-4000-8000-000000000001'],
    ['an id containing a slash', 'a/b'],
    ['oversized', `${'a'.repeat(3000)}.${'a'.repeat(64)}`],
  ])('rejects a malformed cursor: %s', (_label, raw) => bad(raw))

  it.each([
    ['wrong version',                { v: 2, k: 'registrations', s: 1, n: 0, id: 'ok' }],
    ['kind mismatch inside payload', { v: 1, k: 'tickets',       s: 1, n: 0, id: 'ok' }],
    ['non-integer seconds',          { v: 1, k: 'registrations', s: 1.5, n: 0, id: 'ok' }],
    ['seconds out of range',         { v: 1, k: 'registrations', s: 1e15, n: 0, id: 'ok' }],
    ['negative nanos',               { v: 1, k: 'registrations', s: 1, n: -1, id: 'ok' }],
    ['nanos ≥ 1e9',                  { v: 1, k: 'registrations', s: 1, n: 1_000_000_000, id: 'ok' }],
    ['id with a slash',              { v: 1, k: 'registrations', s: 1, n: 0, id: 'a/b' }],
    ['reserved id',                  { v: 1, k: 'registrations', s: 1, n: 0, id: '__x__' }],
    ['empty id',                     { v: 1, k: 'registrations', s: 1, n: 0, id: '' }],
    ['not an object',                'just a string'],
  ])('rejects a correctly SIGNED cursor with an invalid body: %s', (_label, body) => {
    bad(signRaw('registrations', A, body))
  })

  it('refuses to encode an invalid position', () => {
    expect(() => encodeCursor('registrations', A, { ...POS, id: 'a/b' })).toThrow()
    expect(() => encodeCursor('registrations', A, { ...POS, nanos: 0.5 })).toThrow()
  })

  it('validates document ids like Firestore does', () => {
    expect(isValidDocId('RDC-2026-AB12CD')).toBe(true)
    expect(isValidDocId('a/b')).toBe(false)
    expect(isValidDocId('..')).toBe(false)
    expect(isValidDocId('__name__')).toBe(false)
    expect(isValidDocId('')).toBe(false)
  })
})
