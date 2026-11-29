// RD-STORAGE-08 Phase 2C.5 — PRODUCTION R2 adapters: DESIGN ONLY. NOT EXECUTABLE. NOT APPROVED.
//
// Two candidate designs, both restricted to LIST + HEAD metadata of APPROVED photo keys:
//   A. "metadata-worker"       — a Cloudflare Worker with an R2 binding exposing only list/head;
//   B. "temporary-credentials" — a locally signed, action-limited temporary credential.
// Neither is assumed secure: each needs independent verification against Cloudflare (RD-STORAGE-08 §5).
// This module defines only the request/response contracts and the policy check; it has no network
// code, no credential, and both factories always throw.

import { assertPublicListPrefix, classifyPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'
import { AdapterNotApprovedError } from './firestoreProductionAdapter'

// ─── A. metadata Worker contract ───────────────────────────────────────────────

export const WORKER_ROUTES = {
  list: { method: 'GET', path: '/v1/list', params: ['side', 'prefix', 'cursor', 'limit'] },
  head: { method: 'GET', path: '/v1/head', params: ['side', 'key'] },
} as const

/** Builds a Worker request; refuses anything outside the approved list/head surface. */
export function buildWorkerRequest(workerOrigin: string, op: 'list' | 'head', p: { side: 'private' | 'public'; prefix?: string; cursor?: string | null; limit?: number; key?: string }): { method: 'GET'; url: string } {
  const u = new URL(workerOrigin)
  if (u.protocol !== 'https:' || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw new Error('worker origin must be a bare https origin')
  if (op === 'list') {
    if (p.side !== 'public') throw new Error('the worker may list the PUBLIC bucket only')
    assertPublicListPrefix(p.prefix)
    const q = new URLSearchParams({ side: 'public', prefix: p.prefix!, limit: String(Math.max(1, Math.min(p.limit ?? 1000, 1000))) })
    if (p.cursor) q.set('cursor', p.cursor)
    return { method: 'GET', url: `${u.origin}${WORKER_ROUTES.list.path}?${q}` }
  }
  if (!p.key || !classifyPublicObjectKey(p.key).ok) throw new Error('the worker may HEAD approved photo medium/thumbnail keys only')
  return { method: 'GET', url: `${u.origin}${WORKER_ROUTES.head.path}?${new URLSearchParams({ side: p.side, key: p.key })}` }
}

const LIST_ITEM_FIELDS = ['key', 'size', 'etag', 'lastModified']
const HEAD_FIELDS = ['key', 'size', 'contentType', 'etag', 'lastModified']
/** Validates a Worker response: exactly the metadata contract, nothing else (no body, URL, EXIF). */
export function validateWorkerResponse(op: 'list' | 'head', json: unknown): string | null {
  if (!json || typeof json !== 'object') return 'response is not an object'
  const o = json as Record<string, unknown>
  if (op === 'head') {
    for (const k of Object.keys(o)) if (!HEAD_FIELDS.includes(k)) return 'response has a field outside the HEAD metadata contract'
    return typeof o.key === 'string' && Number.isSafeInteger(o.size) ? null : 'response is missing key or size'
  }
  for (const k of Object.keys(o)) if (!['items', 'nextCursor'].includes(k)) return 'response has a field outside the LIST contract'
  if (!Array.isArray(o.items)) return 'items must be an array'
  for (const it of o.items) {
    if (!it || typeof it !== 'object') return 'item is not an object'
    for (const k of Object.keys(it)) if (!LIST_ITEM_FIELDS.includes(k)) return 'item has a field outside the LIST metadata contract'
  }
  return null
}

// ─── B. temporary-credential policy ────────────────────────────────────────────

/**
 * A temporary-credential policy. P2.3 WP-7 (W7-d) — a PRIVATE policy is scoped to EXACT object paths (`objectPaths`,
 * HeadObject only, no prefixes); a public policy keeps the per-event photo prefixes. Mixing both is refused.
 */
export interface TemporaryCredentialPolicy { bucket: string; actions: string[]; prefixes: string[]; ttlSeconds: number; objectPaths?: string[]; wholeBucketList?: true }
/** The ONLY policy design B may request: list + metadata, approved prefixes, short TTL. */
export function proposedTemporaryCredentialPolicy(bucket: string, prefixes: string[], ttlSeconds = 900): TemporaryCredentialPolicy {
  const p: TemporaryCredentialPolicy = { bucket, actions: ['ListObjectsV2', 'HeadObject'], prefixes: [...prefixes], ttlSeconds }
  const why = checkTemporaryCredentialPolicy(p)
  if (why) throw new Error(why)
  return p
}
/** Refuses any policy that could read content, write, copy, delete or administer. */
export function checkTemporaryCredentialPolicy(p: TemporaryCredentialPolicy): string | null {
  const allowed = new Set(['ListObjectsV2', 'ListObjects', 'HeadObject'])
  const bad = p.actions.filter(a => !allowed.has(a))
  if (bad.length) return `policy includes non-metadata action(s): ${bad.join(', ').slice(0, 80)}`
  if (!Number.isInteger(p.ttlSeconds) || p.ttlSeconds < 60 || p.ttlSeconds > 3600) return 'policy TTL must be between 60 and 3600 seconds'
  // P2.3 WP-7 — the listing credential (A): ListObjectsV2 ONLY, the whole bucket, no prefixes and no object paths
  if (p.wholeBucketList !== undefined) {
    if (p.wholeBucketList !== true) return 'wholeBucketList must be true when present'
    if (p.actions.length !== 1 || p.actions[0] !== 'ListObjectsV2') return 'a whole-bucket listing policy may grant ListObjectsV2 only'
    if (p.prefixes.length || p.objectPaths !== undefined) return 'a whole-bucket listing policy has no prefixes or object paths'
    return null
  }
  // P2.3 WP-7 (W7-d) — exact object-path scope (B and C): HeadObject only, approved photo keys, unique, never with prefixes
  if (p.objectPaths !== undefined) {
    if (p.prefixes.length) return 'an object-path policy must not also grant prefixes'
    if (p.actions.length !== 1 || p.actions[0] !== 'HeadObject') return 'an object-path policy may grant HeadObject only'
    if (!Array.isArray(p.objectPaths) || !p.objectPaths.length || new Set(p.objectPaths).size !== p.objectPaths.length) return 'an object-path policy needs a non-empty list of distinct object paths'
    if (p.objectPaths.some(k => typeof k !== 'string' || !classifyPublicObjectKey(k).ok)) return 'object paths must be approved photo medium/thumbnail keys'
    return null
  }
  // Per-event photo medium/thumbnail prefixes ONLY — never the broad `events/` (originals, certificates
  // and registration documents live under it). Whether Cloudflare caps the prefix count is UNVERIFIED.
  if (!p.prefixes.length || p.prefixes.some(x => !/^events\/[A-Za-z0-9_-]+\/photos\/(medium|thumbnail)\/$/.test(x))) return 'policy prefixes must be per-event photo medium/thumbnail prefixes'
  return null
}

/** P2.3 WP-7 — the LISTING policy (A): ListObjectsV2 on the whole public bucket, nothing else, short TTL. */
export function proposedPublicListPolicy(bucket: string, ttlSeconds = 900): TemporaryCredentialPolicy {
  const p: TemporaryCredentialPolicy = { bucket, actions: ['ListObjectsV2'], prefixes: [], ttlSeconds, wholeBucketList: true }
  const why = checkTemporaryCredentialPolicy(p)
  if (why) throw new Error(why)
  return p
}

/** P2.3 WP-7 (W7-d) — an EXACT-KEY HEAD policy (B: approved public keys; C: private keys): HeadObject only, short TTL. */
export function proposedPrivateObjectPolicy(bucket: string, objectPaths: string[], ttlSeconds = 900): TemporaryCredentialPolicy {
  const p: TemporaryCredentialPolicy = { bucket, actions: ['HeadObject'], prefixes: [], ttlSeconds, objectPaths: [...objectPaths] }
  const why = checkTemporaryCredentialPolicy(p)
  if (why) throw new Error(why)
  return p
}

/** NOT EXECUTABLE: both designs always throw until separately verified and approved. */
export function createProductionR2Source(design: 'metadata-worker' | 'temporary-credentials'): never {
  void design
  throw new AdapterNotApprovedError('The production R2 metadata adapter')
}
