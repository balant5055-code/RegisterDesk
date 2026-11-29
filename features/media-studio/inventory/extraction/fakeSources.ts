// RD-STORAGE-07 Phase 2C.4 — the ONLY source implementations in this phase: in-memory fakes.
//
// The fake Firestore source holds FULL raw documents (including sensitive fields) and returns them
// unmasked, so the tests prove the extractor's own projection — not the source — removes them.
// The fake R2 source models objects WITH bodies and EXIF, yet exposes only bucketIdentity / list /
// head; any other member (getObject, body, signedUrl, publicUrl…) trips immediately.

import { readOnlySurface } from '../inventoryGuards'
import { assertAllowedPath, type FirestoreMetadataSource, type FirestoreSourceIdentity, type RawDoc } from './firestoreMetadataExtractor'
import { assertAllowedCount, type FirestoreCountSource } from './countCrossCheck'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY } from './pseudonym'
import { R2_SOURCE_SURFACE, type R2HeadResult, type R2ListItem, type R2MetadataSource, type R2Side } from './r2MetadataExtractor'

export class FakeSourceError extends Error {
  constructor(public code: string | number, message: string) { super(message); this.name = 'FakeSourceError' }
}

export type RawCollections = Record<string, Record<string, Record<string, unknown>>>

export function createFakeFirestoreSource(collections: RawCollections, opts: {
  /** Return an error to fail this read (path like "events/race-a" or "query:mediaAssets"). */
  fail?: (path: string) => Error | null
  /** Never settle this read (timeout tests). */
  hang?: (path: string) => boolean
  onCall?: (path: string, mask: readonly string[]) => void
} = {}): FirestoreMetadataSource {
  const source: FirestoreMetadataSource = {
    // Verified by construction (in-memory); carries the fixed, PUBLIC test pseudonym key.
    identity: () => ({ kind: 'fake', verified: true, principal: null, projectId: null, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY }),
    async getDocument(collection, id, mask) {
      assertAllowedPath(collection, id)
      opts.onCall?.(`${collection}/${id}`, mask)
      if (opts.hang?.(`${collection}/${id}`)) return new Promise<never>(() => {})
      const f = opts.fail?.(`${collection}/${id}`); if (f) throw f
      const doc = collections[collection]?.[id]
      return doc ? JSON.parse(JSON.stringify(doc)) : null
    },
    async queryPage(q) {
      assertAllowedPath(q.collection)
      opts.onCall?.(`query:${q.collection}`, q.mask)
      const qp = `query:${q.collection}:${q.equals.map(e => e[1]).join(',')}:${q.startAfterId ?? ''}`
      if (opts.hang?.(qp)) return new Promise<never>(() => {})
      const f = opts.fail?.(qp); if (f) throw f
      const all = collections[q.collection] ?? {}
      const ids = Object.keys(all).sort()
        .filter(id => q.equals.every(([k, v]) => all[id][k] === v))
        .filter(id => q.startAfterId === null || id > q.startAfterId)
        .slice(0, q.limit)
      return ids.map((id): RawDoc => ({ id, data: JSON.parse(JSON.stringify(all[id])) }))
    },
  }
  return readOnlySurface(source, 'firestoreSource')
}

/**
 * P2.3 WP-10 — the in-memory COUNTING port over the same raw collections (countCrossCheck.ts). Read-only surface:
 * exactly identity / count; anything else trips. `adjust` lets a test make the authoritative count disagree.
 * Call key: `count:<collection>:<filter values joined by ','>`.
 */
export function createFakeFirestoreCounter(collections: RawCollections, opts: {
  fail?: (call: string) => Error | null
  hang?: (call: string) => boolean
  adjust?: (call: string, n: number) => number
  onCall?: (call: string) => void
  identity?: () => FirestoreSourceIdentity
} = {}): FirestoreCountSource {
  const counter: FirestoreCountSource = {
    identity: opts.identity ?? (() => ({ kind: 'fake', verified: true, principal: null, projectId: null, testPseudonymKey: FAKE_SOURCE_TEST_PSEUDONYM_KEY })),
    async count(q) {
      assertAllowedCount(q)
      const call = `count:${q.collection}:${q.equals.map(e => e[1]).join(',')}`
      opts.onCall?.(call)
      if (opts.hang?.(call)) return new Promise<never>(() => {})
      const f = opts.fail?.(call); if (f) throw f
      const all = collections[q.collection] ?? {}
      const n = Object.keys(all).filter(id => q.equals.every(([k, v]) => all[id][k] === v)).length
      return opts.adjust ? opts.adjust(call, n) : n
    },
  }
  return readOnlySurface(counter, 'firestoreCounter')
}

export interface FakeR2Object { key: string; size: number; contentType: string; etag: string; lastModified?: string; body?: string; exif?: Record<string, string> }

export function createFakeR2MetadataSource(model: { privateBucket: string; publicBucket: string; private: FakeR2Object[]; public: FakeR2Object[] }, opts: {
  fail?: (side: R2Side, op: 'list' | 'head', keyOrPrefix: string) => Error | null
  /** Never settle this call (timeout tests). */
  hang?: (side: R2Side, op: 'list' | 'head', keyOrPrefix: string) => boolean
  /** Observe every call that reaches the source (proves what was — and was not — requested). */
  onCall?: (side: R2Side, op: 'list' | 'head', keyOrPrefix: string) => void
  /** Test-only: make HEAD return an extra field, to prove the contract check trips. */
  leakField?: string
} = {}): R2MetadataSource {
  const index = { private: new Map(model.private.map(o => [o.key, o])), public: new Map(model.public.map(o => [o.key, o])) }
  const source: R2MetadataSource = {
    bucketIdentity: () => ({ kind: 'fake', verified: true, privateBucket: model.privateBucket, publicBucket: model.publicBucket }),
    async list(side, prefix, cursor, limit) {
      opts.onCall?.(side, 'list', prefix)
      if (opts.hang?.(side, 'list', prefix)) return new Promise<never>(() => {})
      const f = opts.fail?.(side, 'list', prefix); if (f) throw f
      const keys = [...index[side].keys()].sort().filter(k => k.startsWith(prefix) && (cursor === null || k > cursor))
      const page = keys.slice(0, limit)
      const items: R2ListItem[] = page.map(k => { const o = index[side].get(k)!; return { key: k, size: o.size, etag: o.etag, lastModified: o.lastModified ?? null } })
      return { items, nextCursor: keys.length > limit ? page[page.length - 1] : null }
    },
    async head(side, key) {
      opts.onCall?.(side, 'head', key)
      if (opts.hang?.(side, 'head', key)) return new Promise<never>(() => {})
      const f = opts.fail?.(side, 'head', key); if (f) throw f
      const o = index[side].get(key)
      if (!o) throw new FakeSourceError('NOT_FOUND', 'not found')
      const h: R2HeadResult = { key, size: o.size, contentType: o.contentType, etag: o.etag, lastModified: o.lastModified ?? null }
      return opts.leakField ? ({ ...h, [opts.leakField]: o.body ?? 'x' } as R2HeadResult) : h
    },
  }
  void R2_SOURCE_SURFACE
  return readOnlySurface(source, 'r2Source')
}
