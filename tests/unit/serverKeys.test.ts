// lib/security/serverKeys — keyed identifiers for rate-limit ids and attendee log tags.
import { describe, it, expect } from 'vitest'
import { createHash } from 'crypto'
import { keyedId, isStrongServerSecret, WeakServerSecretError, MIN_SERVER_SECRET_LENGTH } from '@/lib/security/serverKeys'

const STRONG = 'a'.repeat(4) + '0123456789abcdef0123456789abcdef0123456789abcdef'
const OTHER  = 'b'.repeat(4) + 'fedcba9876543210fedcba9876543210fedcba9876543210'

describe('serverKeys', () => {
  it('is deterministic for the same secret, purpose and value', () => {
    expect(keyedId('rate-limit-id', '203.0.113.7', STRONG)).toBe(keyedId('rate-limit-id', '203.0.113.7', STRONG))
  })

  it('is NOT a plain SHA-256 of the value (cannot be reversed by hashing candidates)', () => {
    const plain = createHash('sha256').update('203.0.113.7').digest('hex')
    expect(keyedId('rate-limit-id', '203.0.113.7', STRONG)).not.toBe(plain)
  })

  it('separates purposes: the same value gives different ids per purpose', () => {
    expect(keyedId('rate-limit-id', 'x@rd.test', STRONG)).not.toBe(keyedId('attendee-auth-email-log', 'x@rd.test', STRONG))
  })

  it('depends on the secret', () => {
    expect(keyedId('rate-limit-id', 'v', STRONG)).not.toBe(keyedId('rate-limit-id', 'v', OTHER))
  })

  it('never contains the raw value', () => {
    const id = keyedId('rate-limit-id', 'person@example.com', STRONG)
    expect(id).toMatch(/^[0-9a-f]{64}$/)
    expect(id).not.toContain('person')
  })

  it.each([
    ['empty', ''],
    ['short', 'x'.repeat(MIN_SERVER_SECRET_LENGTH - 1) ],
    ['repetitive', 'a'.repeat(64)],
  ])('refuses a %s secret (fails closed)', (_label, secret) => {
    expect(isStrongServerSecret(secret)).toBe(false)
    expect(() => keyedId('rate-limit-id', 'v', secret)).toThrow(WeakServerSecretError)
  })

  it('accepts a 32-random-byte hex secret', () => {
    expect(isStrongServerSecret('9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08')).toBe(true)
  })
})
