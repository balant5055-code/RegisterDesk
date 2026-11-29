// P2.3 WP-7 — the ONE access policy for the production R2 inventory (design B: locally signed temporary
// credentials). Pure: no network, no credential, no environment, no filesystem. Mirrors the O-4 policy for Firestore.
//
// THREE credentials, one per operation (a Cloudflare credential carries ONE `paths` scope that applies to ALL of its
// actions, so a credential cannot list a whole bucket yet HEAD only exact keys):
//   A  list         — public bucket, actions EXACTLY [ListObjectsV2], NO `paths` (the whole bucket: the key-only
//                     listing that detects strays outside every per-event folder; W7-g);
//   B  publicHead   — public bucket, actions EXACTLY [HeadObject], `paths.objectPaths` = EXACTLY the approved public
//                     photo keys the completed listing discovered (minted only after the listing);
//   C  privateHead  — private bucket, actions EXACTLY [HeadObject], `paths.objectPaths` = EXACTLY the dataset's private
//                     keys (W7-d).
// Never a permission tier (`scope`: every tier includes GetObject), never a prefix, never GetObject / PutObject /
// CopyObject / DeleteObject / multipart / admin; exact production bucket names; lifetime ≤ 3600 s.
//   • the time-budget estimator (W7-e) — each credential must outlive the calls it will serve;
//   • the R2 NETWORK RULES (W7-i) — data and a pure evaluator only; NOT wired into the WP-3 guard. The S3 client applies
//     the same rules to every request and derives the credential from the verified request purpose.

import { assertPublicListPrefix, classifyPublicObjectKey } from '@/features/platform-storage/utils/publicObjects'
import { assertSafeKey } from '@/features/platform-storage/utils/paths'
import type { SanitizedDataset } from '../datasetSchema'
import { R2_NETWORK_PRODUCTION_BUCKETS } from '../../r2NetworkPolicy'

// ─── the permission matrix ─────────────────────────────────────────────────────

export type R2CredentialRole = 'list' | 'publicHead' | 'privateHead'
export const R2_ROLES: readonly R2CredentialRole[] = Object.freeze(['list', 'publicHead', 'privateHead'] as const)
/** The exact actions of each credential. */
export const R2_ROLE_ACTIONS: Readonly<Record<R2CredentialRole, readonly string[]>> = Object.freeze({
  list: Object.freeze(['ListObjectsV2']),
  publicHead: Object.freeze(['HeadObject']),
  privateHead: Object.freeze(['HeadObject']),
})
/** Which bucket each credential is minted for. */
export const R2_ROLE_SIDE: Readonly<Record<R2CredentialRole, 'public' | 'private'>> = Object.freeze({ list: 'public', publicHead: 'public', privateHead: 'private' })
/** The union the R2 stage holds (recorded in the dataset's storage block). */
export const R2_STAGE_ACTIONS = Object.freeze(['HeadObject', 'ListObjectsV2'] as const)
/** Named for clarity: refused even though any action outside the exact role sets is already refused. */
export const R2_FORBIDDEN_ACTIONS = Object.freeze([
  'GetObject', 'PutObject', 'CopyObject', 'DeleteObject', 'DeleteObjects', 'CreateMultipartUpload', 'UploadPart', 'UploadPartCopy',
  'CompleteMultipartUpload', 'AbortMultipartUpload', 'ListMultipartUploads', 'ListParts', 'ListObjectsV1', 'GetBucketLocation', 'ListBuckets',
  'CreateBucket', 'DeleteBucket', 'PutBucketCors', 'GetBucketCors', 'PutBucketLifecycleConfiguration', 'GetBucketLifecycleConfiguration', 'PutBucketEncryption',
] as const)

export const R2_PERMISSION_MATRIX = Object.freeze([
  { operation: 'key-only LIST of the public bucket: approved per-event prefixes and the whole bucket (W7-g)', credential: 'list', bucket: 'public', inventory: true, actions: ['ListObjectsV2'], scope: 'whole public bucket (no paths); never followed by a HEAD of an unapproved key' },
  { operation: 'HEAD approved public photo keys discovered by the completed listing', credential: 'publicHead', bucket: 'public', inventory: true, actions: ['HeadObject'], scope: 'exact object paths (minted after the listing)' },
  { operation: 'HEAD private medium/thumbnail of ready assets', credential: 'privateHead', bucket: 'private', inventory: true, actions: ['HeadObject'], scope: 'exact object paths' },
  { operation: 'reconciliation', credential: 'none', bucket: 'none', inventory: true, actions: [], scope: 'offline over the dataset; no R2 access' },
  { operation: 'read object bodies, write, copy, delete, multipart, administer', credential: 'none', bucket: 'both', inventory: false, actions: [...R2_FORBIDDEN_ACTIONS], scope: 'never' },
  { operation: 'a permission tier (scope): object-read-only, object-read-write, admin-*', credential: 'none', bucket: 'both', inventory: false, actions: [], scope: 'never (every tier includes GetObject)' },
  { operation: 'LIST the private bucket; HEAD an unlisted, unapproved or stray key', credential: 'none', bucket: 'both', inventory: false, actions: [], scope: 'never' },
  { operation: 'public-copy revocation, cleanup, backfill', credential: 'none', bucket: 'both', inventory: false, actions: [], scope: 'a separate, later mutation phase with its own approval' },
] as const)

/** The production buckets (plan §3). A rehearsal must use OTHER buckets. */
export const PRODUCTION_R2_BUCKETS = Object.freeze({ private: 'registerdesk-assets', public: 'registerdesk-public' })
// P2.3 WP-7 (W7-i) — the network guard's copy (import-free module) must name exactly the same production buckets
if (R2_NETWORK_PRODUCTION_BUCKETS.private !== PRODUCTION_R2_BUCKETS.private || R2_NETWORK_PRODUCTION_BUCKETS.public !== PRODUCTION_R2_BUCKETS.public) {
  throw new Error('the R2 network policy does not name the production buckets of the R2 access policy')
}

export const R2_TTL = Object.freeze({
  maxLifetimeSec:        3600,
  minRemainingAtStartSec: 300,
  /** Below this remaining life, the client stops BEFORE sending (no request with a dying credential). */
  minRemainingPerCallSec: 30,
  maxClockSkewSec:        300,
  /** Budget: required = calls × secondsPerCall × safetyFactor + marginSec. */
  safetyFactor:           1.5,
  marginSec:              120,
  defaultSecondsPerCall:  0.25,
  minSecondsPerCall:      0.05,
  maxSecondsPerCall:      5,
})

// ─── the credential declaration (non-secret part of one credential) ─────────────

export interface R2CredentialDeclaration { bucket: string; actions: string[]; objectPaths?: string[]; issuedAt: string; expiresAt: string }
export const R2_DECLARATION_FIELDS = Object.freeze(['bucket', 'actions', 'objectPaths', 'issuedAt', 'expiresAt'])

const ACCOUNT = /^[0-9a-f]{32}$/
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/
export const isR2AccountId = (v: unknown): v is string => typeof v === 'string' && ACCOUNT.test(v)
export const exactSet = (got: unknown, want: readonly unknown[]) => Array.isArray(got) && got.length === want.length && new Set(got).size === got.length && want.every(w => got.includes(w))
const isApprovedPhotoKey = (k: unknown) => { if (typeof k !== 'string') return false; try { assertSafeKey(k) } catch { return false } return classifyPublicObjectKey(k).ok }

/** The exact private keys the R2 stage HEADs for this dataset (same rule as the extractor): ready assets' medium /
 *  thumbnail paths that are safe and on the photo allow-list. Sorted, unique. */
export function expectedPrivateObjectKeys(d: Pick<SanitizedDataset, 'records'>): string[] {
  const keys = new Set<string>()
  for (const a of d.records.mediaAssets) {
    if (a.status !== 'ready') continue
    for (const r of [a.renditions.medium, a.renditions.thumbnail]) if (r?.path && isApprovedPhotoKey(r.path)) keys.add(r.path)
  }
  return [...keys].sort()
}

/** The bucket rule for one side: production ⇒ exactly the production bucket; rehearsal ⇒ never a production bucket. */
export function r2BucketError(side: 'private' | 'public', bucket: unknown, environment: 'production' | 'rehearsal'): string | null {
  if (typeof bucket !== 'string' || !BUCKET.test(bucket)) return `the ${side} bucket name is not valid`
  if (environment === 'production' && bucket !== PRODUCTION_R2_BUCKETS[side]) return 'production must use exactly the production private and public buckets'
  if (environment === 'rehearsal' && (bucket === PRODUCTION_R2_BUCKETS.private || bucket === PRODUCTION_R2_BUCKETS.public)) return 'a rehearsal must never use a production bucket'
  return null
}

/**
 * Refusal reasons for ONE credential's declaration (empty = acceptable). `expectedKeys` is required for the HEAD roles:
 * the credential's objectPaths must equal it exactly. Reasons name conditions — never key paths, ids or tokens.
 */
export function validateR2CredentialDeclaration(decl: unknown, ctx: { role: R2CredentialRole; environment: 'production' | 'rehearsal'; expectedKeys?: readonly string[]; nowMs: number }): string[] {
  const label = ({ list: 'listing', publicHead: 'public HEAD', privateHead: 'private HEAD' } as const)[ctx.role]
  if (!decl || typeof decl !== 'object' || Array.isArray(decl)) return [`the ${label} credential is malformed`]
  const r: string[] = []
  const d = decl as Partial<R2CredentialDeclaration> & Record<string, unknown>
  for (const k of Object.keys(d)) if (!R2_DECLARATION_FIELDS.includes(k)) r.push(`the ${label} credential has an unexpected field (a permission tier or prefix is never accepted)`)
  const bucketErr = r2BucketError(R2_ROLE_SIDE[ctx.role], d.bucket, ctx.environment)
  if (bucketErr) r.push(bucketErr)
  const want = R2_ROLE_ACTIONS[ctx.role]
  if (!Array.isArray(d.actions) || !d.actions.every(a => typeof a === 'string')) r.push(`the ${label} credential's actions are malformed`)
  else {
    if (d.actions.some(a => (R2_FORBIDDEN_ACTIONS as readonly string[]).includes(a))) r.push(`the ${label} credential grants a forbidden action (content read, write, copy, delete, multipart or administration)`)
    if (!exactSet(d.actions, want)) r.push(`the ${label} credential must grant exactly ${want.join(' and ')}`)
  }
  if (ctx.role === 'list') {
    if (d.objectPaths !== undefined) r.push('the listing credential must not be scoped to object paths (it lists the whole public bucket)')
  } else {
    const paths = d.objectPaths
    if (!Array.isArray(paths) || paths.length === 0 || !paths.every(p => typeof p === 'string')) r.push(`the ${label} credential must list its exact object paths`)
    else {
      if (new Set(paths).size !== paths.length) r.push(`the ${label} object paths repeat a key`)
      if (paths.some(p => !isApprovedPhotoKey(p))) r.push(`a ${label} object path is not an approved photo medium/thumbnail key`)
      const expected = ctx.expectedKeys ?? []
      const wantSet = new Set(expected)
      if (paths.some(p => !wantSet.has(p))) r.push(`the ${label} credential grants objects beyond the exact keys it is for`)
      if (expected.some(k => !paths.includes(k))) r.push(`the ${label} credential does not cover every key it is for`)
    }
  }
  const iat = typeof d.issuedAt === 'string' && ISO.test(d.issuedAt) ? Date.parse(d.issuedAt) : Number.NaN
  const exp = typeof d.expiresAt === 'string' && ISO.test(d.expiresAt) ? Date.parse(d.expiresAt) : Number.NaN
  if (!Number.isFinite(iat) || !Number.isFinite(exp)) r.push(`the ${label} credential's issue and expiry times are missing or malformed`)
  else {
    if (exp <= iat) r.push(`the ${label} credential expires before it is issued`)
    else if ((exp - iat) / 1000 > R2_TTL.maxLifetimeSec) r.push(`the ${label} credential's lifetime exceeds ${R2_TTL.maxLifetimeSec} s`)
    if (iat - ctx.nowMs > R2_TTL.maxClockSkewSec * 1000) r.push(`the ${label} credential is issued in the future (clock skew)`)
    if ((exp - ctx.nowMs) / 1000 < R2_TTL.minRemainingAtStartSec) r.push(`the ${label} credential expires in less than ${R2_TTL.minRemainingAtStartSec} s`)
  }
  return [...new Set(r)]
}

// ─── the time budget (W7-e) ────────────────────────────────────────────────────

export interface R2WorkEstimate { privateHeads: number; expectedPublicObjects: number; listPages: number; calls: number }

/** An estimate of the R2 calls for this dataset (the public side assumes the expected copies of PUBLIC ready assets). */
export function estimateR2Work(d: Pick<SanitizedDataset, 'records'>): R2WorkEstimate {
  const privateHeads = expectedPrivateObjectKeys(d).length
  const expectedPublicObjects = 2 * d.records.mediaAssets.filter(a => a.status === 'ready' && a.visibility === 'PUBLIC').length
  const slugs = new Set(d.records.galleries.map(g => g.eventSlug).filter(Boolean)).size
  const pages = (n: number) => Math.max(1, Math.ceil(n / 1000))
  const listPages = 2 * slugs + pages(expectedPublicObjects) + pages(expectedPublicObjects)           // per-event + slack + whole-bucket listing
  return { privateHeads, expectedPublicObjects, listPages, calls: privateHeads + expectedPublicObjects + listPages }
}

/** Seconds a credential must still be valid for, to serve `calls` requests. */
export function requiredR2Seconds(e: { calls: number }, secondsPerCall: number = R2_TTL.defaultSecondsPerCall): number {
  if (!Number.isFinite(secondsPerCall) || secondsPerCall < R2_TTL.minSecondsPerCall || secondsPerCall > R2_TTL.maxSecondsPerCall) throw new Error('the per-call latency assumption is out of range')
  if (!Number.isSafeInteger(e.calls) || e.calls < 0) throw new Error('the call estimate is invalid')
  return Math.ceil(e.calls * secondsPerCall * R2_TTL.safetyFactor) + R2_TTL.marginSec
}

// ─── the R2 network rules (W7-i: data + evaluator; NOT wired into the WP-3 guard) ─

export interface R2NetworkProfile {
  accountId: string; privateBucket: string; publicBucket: string
  privateKeys: ReadonlySet<string>
  /** The public HEAD credential's exact keys; null until it is installed (no public HEAD before then). */
  publicHeadKeys: ReadonlySet<string> | null
}
export const r2ProductionHost = (accountId: string) => `${accountId}.r2.cloudflarestorage.com`
export type R2RequestPurpose = 'private head' | 'public head' | 'public list'
/** The ONLY credential each verified request purpose may use. */
export const R2_PURPOSE_ROLE: Readonly<Record<R2RequestPurpose, R2CredentialRole>> = Object.freeze({ 'public list': 'list', 'public head': 'publicHead', 'private head': 'privateHead' })
export type R2RequestVerdict = { ok: true; purpose: R2RequestPurpose } | { ok: false; reason: string }
const LIST_QUERY_KEYS = new Set(['list-type', 'prefix', 'max-keys', 'continuation-token', 'encoding-type'])

/**
 * The method / path / query rules every R2 request must satisfy (path-style: /<bucket>[/<key>]). Production adds the
 * host rule (exactly <accountId>.r2.cloudflarestorage.com, https, 443 — `checkR2ProductionHost`).
 *   HEAD /<private>/<key>   — one of the private HEAD credential's exact object paths;
 *   HEAD /<public>/<key>    — one of the public HEAD credential's exact object paths (none before it is installed);
 *   GET  /<public>          — ListObjectsV2 only: list-type=2, prefix = an approved per-event prefix or '' (the
 *                             key-only whole-bucket listing), max-keys 1–1000, optional continuation-token.
 * Everything else — a GET with an object path (GetObject), PUT/POST/DELETE, another bucket, other parameters — is refused.
 */
export function evaluateR2RequestShape(method: string, rawPath: string, search: string, p: R2NetworkProfile): R2RequestVerdict {
  const no = (reason: string): R2RequestVerdict => ({ ok: false, reason })
  if (!rawPath.startsWith('/')) return no('the R2 path is malformed')
  const slash = rawPath.indexOf('/', 1)
  const bucket = slash === -1 ? rawPath.slice(1) : rawPath.slice(1, slash)
  const encodedKey = slash === -1 ? '' : rawPath.slice(slash + 1)
  if (bucket !== p.privateBucket && bucket !== p.publicBucket) return no('the R2 request names another bucket')
  if (method === 'HEAD') {
    if (search !== '') return no('an R2 HEAD carries no query')
    let key: string
    try { key = encodedKey.split('/').map(decodeURIComponent).join('/') } catch { return no('the R2 key is malformed') }
    if (!key) return no('an R2 HEAD needs an object key')
    try { assertSafeKey(key) } catch { return no('the R2 key is not a safe object key') }
    if (!classifyPublicObjectKey(key).ok) return no('an R2 HEAD is permitted only for approved photo medium/thumbnail keys')
    if (bucket === p.privateBucket) return p.privateKeys.has(key) ? { ok: true, purpose: 'private head' } : no('the private key is outside the private HEAD credential\'s exact object paths')
    if (!p.publicHeadKeys) return no('no public HEAD before the public HEAD credential is installed')
    return p.publicHeadKeys.has(key) ? { ok: true, purpose: 'public head' } : no('the public key is outside the public HEAD credential\'s exact object paths')
  }
  if (method === 'GET') {
    if (encodedKey !== '') return no('a GET with an object path (GetObject) is never permitted')
    if (bucket !== p.publicBucket) return no('only the public bucket may be listed')
    const q = new URLSearchParams(search)
    const keys = [...q.keys()]
    if (new Set(keys).size !== keys.length || keys.some(k => !LIST_QUERY_KEYS.has(k))) return no('the listing carries an unapproved or repeated parameter')
    if (q.get('list-type') !== '2') return no('only ListObjectsV2 (list-type=2) is permitted')
    const prefix = q.get('prefix')
    if (prefix === null) return no('a listing must state its prefix')
    if (prefix !== '') { try { assertPublicListPrefix(prefix) } catch { return no('the listing prefix is not an approved per-event photo prefix') } }
    const mk = Number(q.get('max-keys'))
    if (!Number.isInteger(mk) || mk < 1 || mk > 1000) return no('max-keys must be 1–1000')
    const tok = q.get('continuation-token')
    if (tok !== null && (tok === '' || tok.length > 1024)) return no('the continuation token is malformed')
    // P2.3 WP-7 (W7-i) — keys come back URL-encoded and are decoded strictly (r2S3Client.decodeS3UrlEncoded)
    if (q.get('encoding-type') !== 'url') return no('a listing must request URL-encoded keys (encoding-type=url)')
    return { ok: true, purpose: 'public list' }
  }
  return no('only HEAD and ListObjectsV2 (GET on the bucket) are permitted')
}

/** Production host rule: https, port 443, exactly <accountId>.r2.cloudflarestorage.com (no virtual host, jurisdiction or r2.dev). */
export function checkR2ProductionHost(url: string, accountId: string): string | null {
  if (!ACCOUNT.test(accountId)) return 'the R2 account id is not valid'
  const m = /^https:\/\/([^/?#]*)/.exec(url)
  if (!m) return 'only https: is permitted for R2'
  if (m[1] !== r2ProductionHost(accountId) && m[1] !== `${r2ProductionHost(accountId)}:443`) return 'the R2 host must be exactly <account>.r2.cloudflarestorage.com'
  return null
}
