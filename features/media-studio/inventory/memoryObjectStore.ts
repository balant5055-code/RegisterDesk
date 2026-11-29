// RD-STORAGE-05 Phase 2C.2 — the FAKE, in-memory R2 used by the emulator-only inventory wrapper.
//
// Loaded from a fixture file that lists object METADATA (key, size, type, ETag) for a private and a
// public bucket. It has no S3 client, no endpoint, no credential and no write method: the only
// operations are LIST (sorted, bounded, cursor = last key) and HEAD. There is no signed-URL or
// public-URL generation — ObjectMetadata carries a key, never a URL.

import { createHash } from 'node:crypto'
import type { ObjectMetadata } from '@/features/platform-storage/types'
import { StorageError } from '@/features/platform-storage/types/errors'
import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import { classifyPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'

export const STORAGE_FIXTURE_KIND = 'registerdesk.inventoryStorageFixture' as const
export const STORAGE_FIXTURE_SCHEMA_VERSION = 1 as const

/**
 * `mimeType` / `etag` are null ONLY for a stray PUBLIC object (P2.3 O-2): a key listed under an approved photo
 * prefix that is not itself an approved photo key, so it was never HEADed. Every other object needs both.
 */
export interface FixtureObject { key: string; size: number; mimeType: string | null; etag: string | null; updatedAt?: string | null }
export interface StorageFixture {
  kind:          typeof STORAGE_FIXTURE_KIND
  schemaVersion: typeof STORAGE_FIXTURE_SCHEMA_VERSION
  privateBucket: string
  publicBucket:  string
  private:       FixtureObject[]
  public:        FixtureObject[]
}

export type BucketSide = 'private' | 'public'
export interface MemoryObjectStore {
  privateBucket: string
  publicBucket:  string
  /** sha256 of the fixture text — the fake storage's identity, recorded in checkpoints. */
  fixtureSha256: string
  head(side: BucketSide, key: string): Promise<ObjectMetadata>
  list(side: BucketSide, prefix: string, cursor: string | null, limit: number): Promise<{ items: ObjectMetadata[]; nextCursor: string | null }>
}

const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const OBJECT_FIELDS = new Set(['key', 'size', 'mimeType', 'etag', 'updatedAt'])

/** Validates the fixture strictly: unknown fields (a URL, a credential, an endpoint) are refused. */
export function parseStorageFixture(text: string): { ok: true; fixture: StorageFixture; sha256: string } | { ok: false; error: string } {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return { ok: false, error: 'the storage fixture is not valid JSON' } }
  const f = raw as Record<string, unknown>
  if (!f || typeof f !== 'object' || Array.isArray(f)) return { ok: false, error: 'the storage fixture is not a JSON object' }
  const allowedTop = new Set(['kind', 'schemaVersion', 'privateBucket', 'publicBucket', 'private', 'public'])
  for (const k of Object.keys(f)) if (!allowedTop.has(k)) return { ok: false, error: `the storage fixture has an unsupported field "${k}" (no endpoints, URLs or credentials are accepted)` }
  if (f.kind !== STORAGE_FIXTURE_KIND) return { ok: false, error: `the storage fixture kind must be ${STORAGE_FIXTURE_KIND}` }
  if (f.schemaVersion !== STORAGE_FIXTURE_SCHEMA_VERSION) return { ok: false, error: `unsupported storage fixture schema version ${JSON.stringify(f.schemaVersion)}` }
  for (const b of ['privateBucket', 'publicBucket'] as const) if (typeof f[b] !== 'string' || !BUCKET.test(f[b] as string)) return { ok: false, error: `the storage fixture ${b} is invalid` }
  if (f.privateBucket === f.publicBucket) return { ok: false, error: 'the storage fixture private and public buckets must differ' }
  for (const side of ['private', 'public'] as const) {
    const list = f[side]
    if (!Array.isArray(list)) return { ok: false, error: `the storage fixture "${side}" must be an array` }
    const keys = new Set<string>()
    for (const [i, o] of list.entries()) {
      const obj = o as Record<string, unknown>
      if (!obj || typeof obj !== 'object') return { ok: false, error: `${side}[${i}] is not an object` }
      for (const k of Object.keys(obj)) if (!OBJECT_FIELDS.has(k)) return { ok: false, error: `${side}[${i}] has an unsupported field "${k}"` }
      if (typeof obj.key !== 'string') return { ok: false, error: `${side}[${i}].key is missing` }
      try { assertSafeKey(obj.key) } catch { return { ok: false, error: `${side}[${i}].key is not a safe object key` } }
      if (keys.has(obj.key)) return { ok: false, error: `${side}[${i}].key is duplicated` }
      keys.add(obj.key)
      if (typeof obj.size !== 'number' || !Number.isSafeInteger(obj.size) || obj.size < 0) return { ok: false, error: `${side}[${i}].size is invalid` }
      // P2.3 O-2 — null is accepted only for a stray public object (never inspected); never on the private side,
      // never for an approved photo key.
      const stray = side === 'public' && !classifyPublicObjectKey(obj.key).ok
      if (!(stray && obj.mimeType === null) && (typeof obj.mimeType !== 'string' || !obj.mimeType)) return { ok: false, error: `${side}[${i}].mimeType is invalid` }
      if (!(stray && obj.etag === null) && (typeof obj.etag !== 'string' || !obj.etag)) return { ok: false, error: `${side}[${i}].etag is invalid` }
    }
  }
  return { ok: true, fixture: f as unknown as StorageFixture, sha256: createHash('sha256').update(text).digest('hex') }
}

export function createMemoryObjectStore(fixture: StorageFixture, fixtureSha256: string): MemoryObjectStore {
  const sides: Record<BucketSide, Map<string, ObjectMetadata>> = { private: new Map(), public: new Map() }
  const sorted: Record<BucketSide, string[]> = { private: [], public: [] }
  for (const side of ['private', 'public'] as const) {
    for (const o of fixture[side]) {
      // A stray object's unknown type is '' (ObjectMetadata requires a string); the engine never HEADs or types
      // a key outside the allow-list — it reports it (PUBLIC_OBJECT_OUTSIDE_ALLOWLIST) from the listing alone.
      sides[side].set(o.key, Object.freeze({ path: o.key, size: o.size, mimeType: o.mimeType ?? '', updatedAt: o.updatedAt ?? null, checksum: o.etag }))
    }
    sorted[side] = [...sides[side].keys()].sort()
  }
  return {
    privateBucket: fixture.privateBucket,
    publicBucket:  fixture.publicBucket,
    fixtureSha256,
    async head(side, key) {
      const o = sides[side].get(key)
      if (!o) throw new StorageError('NOT_FOUND', `${side} object not found`)
      return { ...o }
    },
    async list(side, prefix, cursor, limit) {
      const n = Math.max(1, Math.min(Math.floor(limit), 1000))
      const keys = sorted[side].filter(k => k.startsWith(prefix) && (cursor === null || k > cursor))
      const page = keys.slice(0, n)
      return {
        items:      page.map(k => ({ ...sides[side].get(k)! })),
        nextCursor: keys.length > n ? page[page.length - 1] : null,
      }
    },
  }
}
