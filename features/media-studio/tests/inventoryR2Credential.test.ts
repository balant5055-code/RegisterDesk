// P2.3 WP-7 — design B with THREE credentials: the R2 access policy, the genuine Cloudflare token format, and the
// sealed R2 session.
//
//   • the permission matrix: A = ListObjectsV2 on the whole public bucket (no paths); B = HeadObject on EXACTLY the
//     approved public keys the listing discovered; C = HeadObject on EXACTLY the dataset's private keys; never a tier,
//     never GetObject / Put / Copy / Delete / multipart / admin
//   • the genuine format: accessKeyId = the parent access key id (shared by all three); secretAccessKey =
//     hex(SHA-256(JWT)); sessionToken = base64("jwt/" + JWT); header {alg: HS256, typ: JWT}; claims bucket, actions
//     (never scope), paths, sub = account, iss = parent key id, aud = endpoint host, iat, exp — each checked offline
//   • manipulation of bundles, declarations and tokens (malformed, expired, wrong account / issuer / audience / bucket /
//     action, tiers, prefixes, extra or missing keys) — every refusal names no value
//   • B is installed once, only for the exact discovered keys; a refused B closes the session
//   • sealing (no rendering reveals a key id, secret or token); 401/403 stop; per-role expiry floor and budgets
//   • the R2 network rules (not wired into WP-3) and the production host rule; the policy builders
// Pure: no network, no credential file, no environment. The parent secret is a test value.

import { beforeAll, describe, expect, it } from 'vitest'
import { inspect } from 'node:util'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import type { SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import {
  PRODUCTION_R2_BUCKETS, R2_FORBIDDEN_ACTIONS, R2_PERMISSION_MATRIX, R2_PURPOSE_ROLE, R2_ROLE_ACTIONS, R2_STAGE_ACTIONS, R2_TTL,
  checkR2ProductionHost, estimateR2Work, evaluateR2RequestShape, expectedPrivateObjectKeys, requiredR2Seconds, validateR2CredentialDeclaration,
  type R2CredentialRole, type R2NetworkProfile,
} from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import {
  MAX_R2_CREDENTIAL_BYTES, R2CredentialRevokedError, R2SessionRefusal, assertR2Budget, decodeR2SessionToken, establishR2Session, r2AuthFailureFor,
} from '@/features/media-studio/inventory/extraction/production/r2Session'
import {
  checkTemporaryCredentialPolicy, proposedPrivateObjectPolicy, proposedPublicListPolicy, proposedTemporaryCredentialPolicy,
} from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'
import { buildExtractionWorld } from './helpers/extractionWorld'
import {
  ACCOUNT, OTHER_PARENT_AKID, PARENT_AKID, PRIVATE_BUCKET, PUBLIC_BUCKET, T0, bundle1, bundle2, firestoreComplete, leakedSecret, mintCredential,
  sessionTokenOf, signJwt, type MintOpts,
} from './helpers/r2CredentialWorld'

let d: SanitizedDataset
let keys: string[]
beforeAll(async () => { d = await firestoreComplete(); keys = expectedPrivateObjectKeys(d) })

const PUB_KEYS = ['events/race-a-Ab12/photos/medium/00000001-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg', 'events/race-a-Ab12/photos/thumbnail/00000003-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg']
const OTHER_KEY = 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const ORIGINAL = 'events/race-a-Ab12/photos/original/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg'
const NOW = T0 + 1000
const establish = (o: Parameters<typeof bundle1>[1] = {}, env: 'production' | 'rehearsal' = 'rehearsal', nowMs = NOW) => establishR2Session({ blob: bundle1(d, o).text, environment: env, dataset: d, nowMs })
/** Asserts a refusal and that no rendering of it carries a credential value or a key path. */
async function refusal(fn: () => unknown): Promise<R2SessionRefusal> {
  try { await fn() } catch (e) {
    expect(e).toBeInstanceOf(R2SessionRefusal)
    const r = e as R2SessionRefusal
    const text = `${r.message}\n${r.reasons.join('\n')}\n${inspect(r)}\n${r.stack}`
    expect(leakedSecret(text)).toBeNull()
    expect(text).not.toMatch(/events\/[^ ]*\.jpg/)
    return r
  }
  throw new Error('expected an R2SessionRefusal')
}

// ═══ 1. the permission matrix ═════════════════════════════════════════════════
describe('WP-7 · the three-credential permission matrix', () => {
  it('A = exactly ListObjectsV2; B and C = exactly HeadObject; nothing that reads content, writes or administers', () => {
    expect(R2_ROLE_ACTIONS).toEqual({ list: ['ListObjectsV2'], publicHead: ['HeadObject'], privateHead: ['HeadObject'] })
    expect([...R2_STAGE_ACTIONS]).toEqual(['HeadObject', 'ListObjectsV2'])
    for (const a of ['GetObject', 'PutObject', 'CopyObject', 'DeleteObject', 'DeleteObjects', 'CreateMultipartUpload', 'UploadPart', 'UploadPartCopy', 'CompleteMultipartUpload', 'AbortMultipartUpload', 'ListMultipartUploads', 'ListParts', 'ListObjectsV1', 'GetBucketLocation', 'ListBuckets', 'CreateBucket', 'DeleteBucket', 'PutBucketCors']) {
      expect(R2_FORBIDDEN_ACTIONS).toContain(a)
    }
    for (const a of R2_STAGE_ACTIONS) expect(R2_FORBIDDEN_ACTIONS).not.toContain(a)
    const allowed = R2_PERMISSION_MATRIX.filter(r => r.inventory)
    expect(allowed.map(r => [r.credential, r.bucket, r.actions])).toEqual([
      ['list', 'public', ['ListObjectsV2']], ['publicHead', 'public', ['HeadObject']], ['privateHead', 'private', ['HeadObject']], ['none', 'none', []],
    ])
    expect(R2_PERMISSION_MATRIX.find(r => /tier/.test(r.operation))).toMatchObject({ inventory: false })
    expect(R2_PURPOSE_ROLE).toEqual({ 'public list': 'list', 'public head': 'publicHead', 'private head': 'privateHead' })
    expect(PRODUCTION_R2_BUCKETS).toEqual({ private: 'registerdesk-assets', public: 'registerdesk-public' })
  })
  it('the dataset\'s exact private keys: ready assets\' approved medium/thumbnail paths only (sorted, unique)', () => {
    expect(keys.length).toBeGreaterThan(4)
    expect([...keys].sort()).toEqual(keys)
    const ready = d.records.mediaAssets.filter(a => a.status === 'ready').flatMap(a => [a.renditions.medium?.path, a.renditions.thumbnail?.path]).filter(Boolean)
    expect(new Set(keys)).toEqual(new Set(ready))
  })
})

// ═══ 2. one credential's declaration ══════════════════════════════════════════
describe('WP-7 · credential declaration validation (per role)', () => {
  const decl = (role: R2CredentialRole, o: MintOpts = {}) => { const c = mintCredential(role, o); delete c.accessKeyId; delete c.secretAccessKey; delete c.sessionToken; return c }
  const v = (role: R2CredentialRole, x: unknown, expectedKeys?: readonly string[], env: 'production' | 'rehearsal' = 'rehearsal', nowMs = NOW) => validateR2CredentialDeclaration(x, { role, environment: env, expectedKeys, nowMs })
  it('accepts the exact A, B and C declarations (and the production buckets in production)', () => {
    expect(v('list', decl('list'))).toEqual([])
    expect(v('publicHead', decl('publicHead', { objectPaths: PUB_KEYS }), PUB_KEYS)).toEqual([])
    expect(v('privateHead', decl('privateHead', { objectPaths: keys }), keys)).toEqual([])
    expect(v('list', decl('list', { bucket: PRODUCTION_R2_BUCKETS.public }), undefined, 'production')).toEqual([])
    expect(v('privateHead', decl('privateHead', { bucket: PRODUCTION_R2_BUCKETS.private, objectPaths: keys }), keys, 'production')).toEqual([])
  })
  type Case = [string, R2CredentialRole, MintOpts, RegExp, (readonly string[])?, ('production' | 'rehearsal')?, number?]
  const cases: Case[] = [
    ['a permission tier field', 'list', { decl: x => { x.permission = 'object-read-only' } }, /permission tier or prefix is never accepted/],
    ['a scope field', 'publicHead', { objectPaths: PUB_KEYS, decl: x => { x.scope = 'object-read-only' } }, /never accepted/, PUB_KEYS],
    ['a prefix field', 'privateHead', { objectPaths: PUB_KEYS, decl: x => { x.prefixPaths = ['events/'] } }, /never accepted/],
    ['GetObject on A', 'list', { actions: ['ListObjectsV2', 'GetObject'] }, /forbidden action/],
    ['PutObject on B', 'publicHead', { actions: ['HeadObject', 'PutObject'], objectPaths: PUB_KEYS }, /forbidden action/, PUB_KEYS],
    ['DeleteObject on C', 'privateHead', { actions: ['DeleteObject'], objectPaths: PUB_KEYS }, /forbidden action/, PUB_KEYS],
    ['CreateMultipartUpload on A', 'list', { actions: ['CreateMultipartUpload'] }, /forbidden action/],
    ['ListObjectsV1 on A', 'list', { actions: ['ListObjectsV1'] }, /forbidden action/],
    ['HeadObject on A', 'list', { actions: ['ListObjectsV2', 'HeadObject'] }, /exactly ListObjectsV2/],
    ['ListObjectsV2 on B', 'publicHead', { actions: ['HeadObject', 'ListObjectsV2'], objectPaths: PUB_KEYS }, /exactly HeadObject/, PUB_KEYS],
    ['ListObjectsV2 on C', 'privateHead', { actions: ['ListObjectsV2'], objectPaths: PUB_KEYS }, /exactly HeadObject/, PUB_KEYS],
    ['a repeated action', 'privateHead', { actions: ['HeadObject', 'HeadObject'], objectPaths: PUB_KEYS }, /exactly HeadObject/, PUB_KEYS],
    ['non-string actions', 'list', { decl: x => { x.actions = [1] } }, /actions are malformed/],
    ['object paths on A', 'list', { decl: x => { x.objectPaths = [OTHER_KEY] } }, /must not be scoped to object paths/],
    ['no object paths on B', 'publicHead', {}, /must list its exact object paths/, PUB_KEYS],
    ['empty object paths on C', 'privateHead', { objectPaths: [] }, /must list its exact object paths/, PUB_KEYS],
    ['a repeated key', 'publicHead', { objectPaths: [...PUB_KEYS, PUB_KEYS[0]] }, /repeat a key/, PUB_KEYS],
    ['an EXTRA key on B', 'publicHead', { objectPaths: [...PUB_KEYS, OTHER_KEY] }, /beyond the exact keys/, PUB_KEYS],
    ['a MISSING key on B', 'publicHead', { objectPaths: PUB_KEYS.slice(1) }, /does not cover every key/, PUB_KEYS],
    ['an original on C', 'privateHead', { objectPaths: [ORIGINAL] }, /not an approved photo medium\/thumbnail key/, [ORIGINAL]],
    ['an unsafe key', 'publicHead', { objectPaths: ['events/../x.jpg'] }, /not an approved photo/, ['events/../x.jpg']],
    ['a malformed bucket', 'list', { bucket: 'Bad_Bucket' }, /bucket name is not valid/],
    ['a production bucket in a rehearsal', 'list', { bucket: PRODUCTION_R2_BUCKETS.public }, /rehearsal must never use a production bucket/],
    ['the private production bucket on A in a rehearsal', 'list', { bucket: PRODUCTION_R2_BUCKETS.private }, /rehearsal must never use a production bucket/],
    ['a non-production bucket in production', 'privateHead', { objectPaths: PUB_KEYS }, /exactly the production/, PUB_KEYS, 'production'],
    ['the public production bucket on C in production', 'privateHead', { bucket: PRODUCTION_R2_BUCKETS.public, objectPaths: PUB_KEYS }, /exactly the production/, PUB_KEYS, 'production'],
    ['a lifetime above 3600 s', 'list', { ttlSec: 3601 }, /lifetime exceeds 3600 s/],
    ['an expiry before issue', 'list', { decl: x => { x.expiresAt = x.issuedAt } }, /expires before it is issued/],
    ['an issue time beyond the clock skew', 'list', { issuedAtMs: T0 + 302_000 }, /issued in the future/],
    ['less than 300 s left', 'list', { ttlSec: 600 }, /expires in less than 300 s/, undefined, 'rehearsal', T0 + 301_000],
    ['an expired credential', 'privateHead', { objectPaths: PUB_KEYS }, /expires in less than 300 s/, PUB_KEYS, 'rehearsal', T0 + 4_000_000],
    ['a malformed expiry', 'list', { decl: x => { x.expiresAt = '2026-11-24 10:00' } }, /missing or malformed/],
  ]
  it.each(cases)('refuses %s', (_l, role, o, msg, expected, env = 'rehearsal', nowMs = NOW) => {
    const r = v(role, decl(role, o), expected, env, nowMs)
    expect(r.join('\n')).toMatch(msg)
    expect(r.join('\n')).not.toMatch(/events\/[^ ]*\.jpg/)
  })
  it('a non-object declaration is refused', () => { for (const x of [null, [], 'x', 1]) expect(v('list', x)).toEqual(['the listing credential is malformed']) })
})

// ═══ 3. bundle 1 and the genuine token format ═════════════════════════════════
describe('WP-7 · bundle 1 (A + C): the genuine Cloudflare token format, verified offline', () => {
  it('the fixture mints exactly the documented format (shared parent id; SHA-256 secret; base64 "jwt/" token)', () => {
    const c = mintCredential('list')
    expect(c.accessKeyId).toBe(PARENT_AKID)
    const jwt = decodeR2SessionToken(c.sessionToken)!
    expect(Buffer.from(c.sessionToken, 'base64').toString()).toBe(`jwt/${jwt}`)
    expect(c.secretAccessKey).toMatch(/^[0-9a-f]{64}$/)
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString())
    expect(Object.keys(claims).sort()).toEqual(['actions', 'aud', 'bucket', 'exp', 'iat', 'iss', 'sub'])   // no paths: the whole bucket
    expect(claims).toMatchObject({ bucket: PUBLIC_BUCKET, actions: ['ListObjectsV2'], sub: ACCOUNT, iss: PARENT_AKID, aud: `${ACCOUNT}.r2.cloudflarestorage.com` })
    const p = mintCredential('privateHead', { objectPaths: keys })
    expect(JSON.parse(Buffer.from(decodeR2SessionToken(p.sessionToken)!.split('.')[1], 'base64url').toString()).paths).toEqual({ prefixPaths: [], objectPaths: keys })
    expect(p.accessKeyId).toBe(c.accessKeyId)                                       // one parent for every credential
  })
  it('a valid bundle yields a sealed session: A and C installed, B absent', () => {
    const s = establish()
    expect(s).toMatchObject({ accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET, ttlSeconds: 3000 })
    expect(s.credential('list')).toMatchObject({ role: 'list', bucket: PUBLIC_BUCKET })
    expect(s.credential('privateHead')).toMatchObject({ role: 'privateHead', bucket: PRIVATE_BUCKET })
    expect(s.credential('publicHead')).toBeNull()
    expect(s.publicHeadKeys()).toBeNull()
    expect([...s.privateKeys].sort()).toEqual(keys)
    expect(Object.isFrozen(s)).toBe(true); expect(Object.isFrozen(s.credential('list'))).toBe(true)
  })
  it('no rendering of the session or a credential reveals a key id, secret, token or the parent secret', () => {
    const s = establish()
    s.installPublicHead({ blob: bundle2(PUB_KEYS).text, approvedKeys: PUB_KEYS, nowMs: NOW })
    const renders = [String(s), JSON.stringify(s), inspect(s, { depth: 10, showHidden: true }), ...(['list', 'publicHead', 'privateHead'] as const).flatMap(r => {
      const c = s.credential(r)!
      return [String(c), `${c}`, JSON.stringify(c), JSON.stringify({ c }), inspect(c, { showHidden: true }), Object.keys(c).join()]
    })]
    for (const r of renders) expect(leakedSecret(r), r.slice(0, 80)).toBeNull()
    expect(String(s.credential('list'))).toBe('[redacted R2 credential]')
    // M-2 (D3) — no raw secret accessor exists any more: only the session's own signer (signR2Request) reads the secrets
    for (const r of ['list', 'publicHead', 'privateHead'] as const) for (const k of ['accessKeyId', 'secretAccessKey', 'sessionToken']) expect(k in (s.credential(r) as object), `${r}.${k}`).toBe(false)
  })
  type Case = [string, () => string | Uint8Array, RegExp]
  const b = (o: Parameters<typeof bundle1>[1]) => () => bundle1(d, o).text
  const lazy = (m: MintOpts | (() => MintOpts)) => (typeof m === 'function' ? m() : m)
  const onList = (m: MintOpts | (() => MintOpts)) => () => bundle1(d, { list: lazy(m) }).text
  const onPriv = (m: MintOpts | (() => MintOpts)) => () => bundle1(d, { privateHead: { objectPaths: keys, ...lazy(m) } }).text
  const cases: Case[] = [
    // the bundle
    ['an empty blob', () => '', /empty or too large/],
    ['an oversized blob', () => 'x'.repeat(MAX_R2_CREDENTIAL_BYTES + 1), /empty or too large/],
    ['invalid JSON', () => '{"version":2,', /not valid JSON/],
    ['an array', () => '[]', /not an object/],
    ['an extra bundle field', b({ bundle: x => { x.parentSecretAccessKey = 'x' } }), /unexpected field/],
    ['bundle version 1 (the pre-correction format)', b({ bundle: x => { x.version = 1 } }), /only design B/],
    ['design A', b({ bundle: x => { x.design = 'metadata-worker' } }), /only design B/],
    ['the public-head stage at this prompt', b({ bundle: x => { x.stage = 'public-head' } }), /takes the "list-and-private-head" bundle/],
    ['a malformed account id', b({ bundle: x => { x.accountId = 'ACCOUNT' } }), /account id is not valid/],
    ['a malformed parent access key id', b({ bundle: x => { x.parentAccessKeyId = 'short' } }), /parent access key id is malformed/],
    ['no credentials', b({ bundle: x => { delete x.credentials } }), /has no credentials/],
    ['a missing private HEAD credential', b({ bundle: x => { delete x.credentials.privateHead } }), /exactly the listing and private HEAD/],
    ['an extra public HEAD credential', b({ bundle: x => { x.credentials.publicHead = mintCredential('publicHead', { objectPaths: PUB_KEYS }) } }), /exactly the listing and private HEAD/],
    ['a credential that is not an object', b({ bundle: x => { x.credentials.list = 'x' } }), /listing credential is malformed/],
    // the declaration
    ['A declaring GetObject', onList({ actions: ['ListObjectsV2', 'GetObject'] }), /forbidden action/],
    ['A declaring object paths', onList(() => ({ objectPaths: keys })), /must not be scoped to object paths/],
    ['C missing a private key', onPriv(() => ({ objectPaths: keys.slice(1) })), /does not cover every key/],
    ['C with an extra key', onPriv(() => ({ objectPaths: [...keys, OTHER_KEY] })), /beyond the exact keys/],
    ['one bucket for A and C', onPriv({ bucket: PUBLIC_BUCKET }), /must differ/],
    ['an expired A', onList({ issuedAtMs: T0 - 3_500_000, ttlSec: 3600 }), /expires in less than 300 s/],
    // the genuine format
    ['an access key id that is not the parent\'s', onList({ cred: c => { c.accessKeyId = OTHER_PARENT_AKID } }), /not the parent access key id/],
    ['a malformed access key id', onPriv({ cred: c => { c.accessKeyId = 'x' } }), /access key id is malformed/],
    ['a raw JWT as the session token (the pre-correction format)', onList({ cred: c => { c.sessionToken = decodeR2SessionToken(c.sessionToken) } }), /not base64\("jwt\/"/],
    ['base64 without the "jwt/" marker', onList({ cred: c => { c.sessionToken = Buffer.from(decodeR2SessionToken(c.sessionToken)!).toString('base64') } }), /not base64\("jwt\/"/],
    ['non-canonical base64', onList({ cred: c => { c.sessionToken = c.sessionToken.replace(/=+$/, '') + (c.sessionToken.endsWith('=') ? '' : '====') } }), /not base64\("jwt\/"/],
    ['a token with a short signature', onList({ cred: c => { c.sessionToken = sessionTokenOf(decodeR2SessionToken(c.sessionToken)!.slice(0, -3)) } }), /not base64\("jwt\/"/],
    ['a secret that is not a SHA-256 hex digest', onList({ cred: c => { c.secretAccessKey = c.secretAccessKey.toUpperCase() } }), /not a SHA-256 hex digest/],
    ['a secret derived from another token', onPriv({ cred: c => { c.secretAccessKey = mintCredential('list').secretAccessKey } }), /does not derive from its session token/],
    ['a token signed "none"', onList({ header: h => { h.alg = 'none' } }), /header is not \{alg: HS256, typ: JWT\}/],
    ['a token header with a key id', onList({ header: h => { h.kid = 'k1' } }), /header is not/],
    ['a token with an unexpected claim', onList({ claims: c => { c.nbf = 1 } }), /unexpected claim/],
    ['a token with a permission tier beside actions', onList({ claims: c => { c.scope = 'object-read-only' } }), /permission tier \(scope\)/],
    ['a token with a tier INSTEAD of actions', onPriv({ claims: c => { delete c.actions; c.scope = 'object-read-only' } }), /permission tier \(scope\)/],
    ['a token with neither actions nor scope', onList({ claims: c => { delete c.actions } }), /neither actions nor scope/],
    ['a token for another bucket', onList({ claims: c => { c.bucket = 'emu-other-bucket' } }), /listing token is for another bucket/],
    ['a token granting GetObject (declaration says ListObjectsV2)', onList({ claims: c => { c.actions = ['ListObjectsV2', 'GetObject'] } }), /actions differ/],
    ['a token granting ListObjectsV2 to C', onPriv({ claims: c => { c.actions = ['HeadObject', 'ListObjectsV2'] } }), /private HEAD token's actions differ/],
    ['a listing token with (empty) paths', onList({ claims: c => { c.paths = { prefixPaths: [], objectPaths: [] } } }), /must cover the whole public bucket \(no paths\)/],
    ['a private token without paths', onPriv({ claims: c => { delete c.paths } }), /not scoped to object paths/],
    ['a private token with prefixes', onPriv({ claims: c => { c.paths.prefixPaths = ['events/'] } }), /grants prefix paths/],
    ['a private token with an extra object', onPriv({ claims: c => { c.paths.objectPaths.push(OTHER_KEY) } }), /object paths differ/],
    ['a private token with an unknown path field', onPriv({ claims: c => { c.paths.bucketPaths = ['x'] } }), /unexpected path field/],
    ['a token for another account', onList({ claims: c => { c.sub = 'f'.repeat(32) } }), /another account/],
    ['a token from another issuer', onPriv({ claims: c => { c.iss = OTHER_PARENT_AKID } }), /another issuer/],
    ['a token for another endpoint', onList({ claims: c => { c.aud = 'evil.example' } }), /another endpoint/],
    ['a token for a jurisdiction endpoint', onList({ claims: c => { c.aud = `${ACCOUNT}.eu.r2.cloudflarestorage.com` } }), /another endpoint/],
    ['a token outliving its declaration', onPriv({ claims: c => { c.exp += 3600 } }), /expiry differs/],
    ['a token issued at another time', onList({ claims: c => { c.iat -= 60 } }), /issue time differs/],
    ['a token with a string expiry', onList({ claims: c => { c.exp = String(c.exp) } }), /expiry differs/],
  ]
  it.each(cases)('refuses %s — naming no value', async (_l, blob, msg) => {
    const r = await refusal(() => establishR2Session({ blob: blob(), environment: 'rehearsal', dataset: d, nowMs: NOW }))
    expect(r.reasons.join('\n')).toMatch(msg)
  })
  it('a credential minted for ANOTHER dataset is refused (exact-key binding); bytes are accepted', async () => {
    expect(establishR2Session({ blob: new Uint8Array(Buffer.from(bundle1(d).text)), environment: 'rehearsal', dataset: d, nowMs: NOW }).ttlSeconds).toBe(3000)
    const other = await firestoreComplete(buildExtractionWorld([{ slug: 'race-z-Zz99', eventId: 'evZ', uid: 'org9', galleries: ['g99'], assets: [{ publish: ['medium'] }] }]))
    const r = await refusal(() => establishR2Session({ blob: bundle1(other).text, environment: 'rehearsal', dataset: d, nowMs: NOW }))
    expect(r.reasons.join()).toMatch(/beyond the exact keys|does not cover every key/)
  })
  it('production: exactly the production buckets', () => {
    const o = { list: { bucket: PRODUCTION_R2_BUCKETS.public }, privateHead: { bucket: PRODUCTION_R2_BUCKETS.private, objectPaths: keys } }
    expect(establish(o, 'production').publicBucket).toBe(PRODUCTION_R2_BUCKETS.public)
    expect(() => establish({}, 'production')).toThrow(/exactly the production/)
  })
  it('decodeR2SessionToken is strict', () => {
    const jwt = signJwt({ a: 1 })
    expect(decodeR2SessionToken(sessionTokenOf(jwt))).toBe(jwt)
    for (const t of [undefined, '', jwt, sessionTokenOf(`jwt/${jwt}`).replace(/=/g, ''), Buffer.from(`JWT/${jwt}`).toString('base64'), Buffer.from(`jwt/${jwt}.x`).toString('base64'), Buffer.from([0xff, 0xfe, 0x6a]).toString('base64')]) {
      expect(decodeR2SessionToken(t)).toBeNull()
    }
  })
})

// ═══ 4. bundle 2: installing B ═════════════════════════════════════════════════
describe('WP-7 · bundle 2 (B): installed once, for EXACTLY the discovered approved public keys', () => {
  const install = (s: ReturnType<typeof establish>, o: Parameters<typeof bundle2>[1] = {}, approved = PUB_KEYS, blobKeys = PUB_KEYS) => s.installPublicHead({ blob: bundle2(blobKeys, o).text, approvedKeys: approved, nowMs: NOW })
  it('a valid B is installed: its exact keys become the only public HEAD keys', () => {
    const s = establish()
    install(s)
    expect(s.credential('publicHead')).toMatchObject({ role: 'publicHead', bucket: PUBLIC_BUCKET })
    expect([...s.publicHeadKeys()!].sort()).toEqual(PUB_KEYS)
    expect(() => s.assertCallable('publicHead', NOW)).not.toThrow()
  })
  type Case = [string, Parameters<typeof bundle2>[1], RegExp, string[]?, string[]?]
  const cases: Case[] = [
    ['an EXTRA key', {}, /beyond the exact keys/, PUB_KEYS, [...PUB_KEYS, OTHER_KEY]],
    ['a MISSING key', {}, /does not cover every key/, PUB_KEYS, PUB_KEYS.slice(1)],
    ['another bucket', { publicHead: { bucket: 'emu-other-public' } }, /another bucket than the listing credential/],
    ['the private bucket', { publicHead: { bucket: PRIVATE_BUCKET } }, /another bucket than the listing credential/],
    ['another parent access key', { parentAkid: OTHER_PARENT_AKID }, /another parent access key/],
    ['another account', { accountId: 'f'.repeat(32) }, /another account/],
    ['the wrong stage', { bundle: x => { x.stage = 'list-and-private-head' } }, /takes the "public-head" bundle/],
    ['a listing credential in its place', { bundle: x => { x.credentials = { list: mintCredential('list') } } }, /exactly the public HEAD credential/],
    ['ListObjectsV2 on B', { publicHead: { actions: ['HeadObject', 'ListObjectsV2'] } }, /exactly HeadObject/],
    ['GetObject on B', { publicHead: { actions: ['GetObject'] } }, /forbidden action/],
    ['a tier on B', { publicHead: { claims: c => { delete c.actions; c.scope = 'object-read-only' } } }, /permission tier/],
    ['a B token scoped by prefix', { publicHead: { claims: c => { c.paths = { prefixPaths: ['events/race-a-Ab12/photos/medium/'], objectPaths: PUB_KEYS } } } }, /grants prefix paths/],
    ['a B token wider than its declaration', { publicHead: { claims: c => { c.paths.objectPaths.push(OTHER_KEY) } } }, /object paths differ/],
    ['an expired B', { publicHead: { issuedAtMs: T0 - 3_500_000, ttlSec: 3600 } }, /expires in less than 300 s/],
    ['a B secret not derived from its token', { publicHead: { cred: c => { c.secretAccessKey = '0'.repeat(64) } } }, /does not derive/],
  ]
  it.each(cases)('refuses %s — and the refusal CLOSES the session (nothing further can run)', async (_l, o, msg, approved = PUB_KEYS, blobKeys = PUB_KEYS) => {
    const s = establish()
    const r = await refusal(() => install(s, o, approved, blobKeys))
    expect(r.reasons.join('\n')).toMatch(msg)
    expect(s.credential('publicHead')).toBeNull()
    for (const role of ['list', 'privateHead', 'publicHead'] as const) expect(() => s.assertCallable(role, NOW)).toThrow(/session was closed/)
    expect(() => install(s)).toThrow(R2CredentialRevokedError)                       // no second attempt in this run
  })
  it('B is installed once per run; an empty or repeated approved key list is refused', async () => {
    const s = establish(); install(s)
    await refusal(() => install(s))
    expect(() => s.assertCallable('list', NOW)).toThrow(/closed/)
    await refusal(() => establish().installPublicHead({ blob: bundle2(PUB_KEYS).text, approvedKeys: [], nowMs: NOW }))
    await refusal(() => establish().installPublicHead({ blob: bundle2(PUB_KEYS).text, approvedKeys: [PUB_KEYS[0], PUB_KEYS[0]], nowMs: NOW }))
  })
})

// ═══ 5. stage stops and the time budgets ══════════════════════════════════════
describe('WP-7 · 401/403 stop the stage; per-role expiry floor; per-role budgets', () => {
  it('401 and 403 are R2CredentialRevokedError (a tripwire: never retried, never an object error); nothing else is', () => {
    for (const s of [401, 403]) for (const role of [undefined, 'list', 'publicHead', 'privateHead'] as const) {
      const e = r2AuthFailureFor(s, role)
      expect(e).toBeInstanceOf(R2CredentialRevokedError)
      expect(e).toBeInstanceOf(InventoryTripwireError)
      expect(e!.message).toMatch(new RegExp(`HTTP ${s}.*rerun the R2 stage from the Firestore checkpoint`))
    }
    for (const s of [200, 301, 400, 404, 409, 429, 500, 503]) expect(r2AuthFailureFor(s)).toBeNull()
  })
  it('assertCallable: each credential\'s own expiry; B is absent until installed', () => {
    const s = establish({ privateHead: { objectPaths: keys, ttlSec: 1200 } })
    expect(() => s.assertCallable('list', s.expiresAtMs('list')! - 30_000)).not.toThrow()
    expect(() => s.assertCallable('list', s.expiresAtMs('list')! - 29_999)).toThrow(/listing credential is about to expire/)
    expect(() => s.assertCallable('privateHead', T0 + 1_171_000)).toThrow(/private HEAD credential is about to expire/)
    expect(() => s.assertCallable('list', T0 + 1_171_000)).not.toThrow()            // A lives longer than C here
    expect(() => s.assertCallable('publicHead', NOW)).toThrow(/public HEAD credential is not installed/)
  })
  it('the estimate and the required seconds follow the documented formula', () => {
    const e = estimateR2Work(d)
    const publicReady = d.records.mediaAssets.filter(a => a.status === 'ready' && a.visibility === 'PUBLIC').length
    const slugs = new Set(d.records.galleries.map(g => g.eventSlug)).size
    expect(e).toEqual({ privateHeads: keys.length, expectedPublicObjects: 2 * publicReady, listPages: 2 * slugs + 2, calls: keys.length + 2 * publicReady + 2 * slugs + 2 })
    expect(requiredR2Seconds(e)).toBe(Math.ceil(e.calls * 0.25 * 1.5) + 120)
    expect(requiredR2Seconds({ calls: 10_000 })).toBe(3750 + 120)
    for (const bad of [0, 0.01, 6, Number.NaN, Infinity]) expect(() => requiredR2Seconds(e, bad)).toThrow(/latency assumption/)
    expect(() => requiredR2Seconds({ calls: -1 })).toThrow(/call estimate/)
    expect(R2_TTL).toMatchObject({ maxLifetimeSec: 3600, minRemainingAtStartSec: 300, minRemainingPerCallSec: 30, maxClockSkewSec: 300 })
  })
  it('assertR2Budget is per credential and refuses before the calls it would serve', async () => {
    const s = establish()
    const need = requiredR2Seconds({ calls: 40 })
    expect(() => assertR2Budget(s, 'list', { calls: 40 }, { nowMs: s.expiresAtMs('list')! - need * 1000 })).not.toThrow()
    const r = await refusal(() => assertR2Budget(s, 'privateHead', { calls: 40 }, { nowMs: s.expiresAtMs('privateHead')! - need * 1000 + 1000 }))
    expect(r.message).toMatch(/private HEAD credential has \d+ s left but its part of the R2 stage needs about \d+ s/)
    await refusal(() => assertR2Budget(s, 'publicHead', { calls: 1 }, { nowMs: NOW }))   // B not installed
    expect(() => assertR2Budget(s, 'list', { calls: 12_000 }, { nowMs: NOW })).toThrow(/deferred R2 resumability/)
  })
})

// ═══ 6. the R2 network rules (W7-i — not wired into WP-3) ═════════════════════
describe('WP-7 · R2 request-shape rules and the production host rule', () => {
  const profile = (publicHeadKeys: string[] | null): R2NetworkProfile => ({ accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET, privateKeys: new Set(keys), publicHeadKeys: publicHeadKeys && new Set(publicHeadKeys) })
  const enc = (k: string) => k.split('/').map(encodeURIComponent).join('/')
  it('permits exactly: HEAD of an exact private key, HEAD of an exact B key, ListObjectsV2 of the public bucket', () => {
    const ok: Array<[string, string, string, string]> = [
      ['HEAD', `/${PRIVATE_BUCKET}/${enc(keys[0])}`, '', 'private head'],
      ['HEAD', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, '', 'public head'],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=url&prefix=events%2Frace-a-Ab12%2Fphotos%2Fmedium%2F&max-keys=1000', 'public list'],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=url&prefix=&max-keys=1000', 'public list'],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=url&prefix=&max-keys=1&continuation-token=abc', 'public list'],
    ]
    for (const [m, p, q, purpose] of ok) expect(evaluateR2RequestShape(m, p, q, profile(PUB_KEYS)), `${m} ${p}?${q}`).toEqual({ ok: true, purpose })
  })
  it('NO public HEAD before B is installed — even for an approved key; never outside B\'s exact keys', () => {
    expect(evaluateR2RequestShape('HEAD', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, '', profile(null))).toEqual({ ok: false, reason: 'no public HEAD before the public HEAD credential is installed' })
    expect(evaluateR2RequestShape('HEAD', `/${PUBLIC_BUCKET}/${enc(OTHER_KEY)}`, '', profile(PUB_KEYS))).toMatchObject({ ok: false, reason: /outside the public HEAD credential's exact object paths/ })
    expect(evaluateR2RequestShape('GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=url&prefix=&max-keys=10', profile(null))).toEqual({ ok: true, purpose: 'public list' })
  })
  it('refuses everything else', () => {
    const no: Array<[string, string, string, RegExp]> = [
      ['GET', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, '', /GetObject/],
      ['GET', `/${PRIVATE_BUCKET}/${enc(keys[0])}`, '', /GetObject/],
      ['PUT', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, '', /only HEAD and ListObjectsV2/],
      ['DELETE', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, '', /only HEAD and ListObjectsV2/],
      ['POST', `/${PUBLIC_BUCKET}`, 'uploads', /only HEAD and ListObjectsV2/],
      ['POST', `/${PUBLIC_BUCKET}`, 'delete', /only HEAD and ListObjectsV2/],
      ['HEAD', `/${PRIVATE_BUCKET}/${enc(OTHER_KEY)}`, '', /outside the private HEAD credential's exact object paths/],
      ['HEAD', `/${PRIVATE_BUCKET}/${enc(ORIGINAL)}`, '', /approved photo medium\/thumbnail keys/],
      ['HEAD', `/${PUBLIC_BUCKET}/${enc(ORIGINAL)}`, '', /approved photo medium\/thumbnail keys/],
      ['HEAD', `/${PUBLIC_BUCKET}/certificates/x.pdf`, '', /approved photo/],
      ['HEAD', `/${PUBLIC_BUCKET}/events/%2E%2E/x.jpg`, '', /safe object key|approved photo/],
      ['HEAD', `/${PUBLIC_BUCKET}/a%ZZ`, '', /malformed/],
      ['HEAD', `/${PUBLIC_BUCKET}/${enc(PUB_KEYS[0])}`, 'x-id=GetObject', /carries no query/],
      ['HEAD', `/${PUBLIC_BUCKET}`, '', /needs an object key/],
      ['HEAD', `/registerdesk-public/${enc(PUB_KEYS[0])}`, '', /another bucket/],
      ['GET', `/${PRIVATE_BUCKET}`, 'list-type=2&prefix=&max-keys=10', /only the public bucket may be listed/],
      ['GET', `/${PUBLIC_BUCKET}`, 'prefix=&max-keys=10', /list-type=2/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=1&prefix=&max-keys=10', /list-type=2/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&max-keys=10', /must state its prefix/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&prefix=events%2F&max-keys=10', /not an approved per-event photo prefix/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&prefix=&max-keys=1001', /max-keys/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&prefix=&max-keys=10&continuation-token=', /continuation token/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&prefix=&max-keys=10&delimiter=%2F', /unapproved or repeated/],
      ['GET', `/${PUBLIC_BUCKET}`, 'uploads&prefix=&max-keys=10', /unapproved/],
      ['GET', `/${PUBLIC_BUCKET}`, 'versions&prefix=&max-keys=10', /unapproved/],
      ['GET', PUBLIC_BUCKET, 'list-type=2&prefix=&max-keys=10', /malformed/],
      // P2.3 WP-7 (W7-i) — a listing must request URL-encoded keys, exactly once
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&prefix=&max-keys=10', /encoding-type=url/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=none&prefix=&max-keys=10', /encoding-type=url/],
      ['GET', `/${PUBLIC_BUCKET}`, 'list-type=2&encoding-type=url&encoding-type=url&prefix=&max-keys=10', /unapproved or repeated/],
    ]
    for (const [m, p, q, msg] of no) {
      const v = evaluateR2RequestShape(m, p, q, profile(PUB_KEYS))
      expect(v.ok, `${m} ${p}?${q}`).toBe(false)
      if (!v.ok) expect(v.reason, `${m} ${p}?${q}`).toMatch(msg)
    }
  })
  it('production host: exactly https://<account>.r2.cloudflarestorage.com[:443]', () => {
    expect(checkR2ProductionHost(`https://${ACCOUNT}.r2.cloudflarestorage.com/x`, ACCOUNT)).toBeNull()
    expect(checkR2ProductionHost(`https://${ACCOUNT}.r2.cloudflarestorage.com:443/x`, ACCOUNT)).toBeNull()
    for (const u of [
      `http://${ACCOUNT}.r2.cloudflarestorage.com/x`, `https://${PUBLIC_BUCKET}.${ACCOUNT}.r2.cloudflarestorage.com/x`,
      `https://${ACCOUNT}.eu.r2.cloudflarestorage.com/x`, 'https://pub-abc.r2.dev/x', `https://${ACCOUNT}.r2.cloudflarestorage.com:8443/x`,
      `https://${'f'.repeat(32)}.r2.cloudflarestorage.com/x`, `https://user@${ACCOUNT}.r2.cloudflarestorage.com/x`,
    ]) expect(checkR2ProductionHost(u, ACCOUNT), u).not.toBeNull()
  })
})

// ═══ 7. the design-B policy builders ══════════════════════════════════════════
describe('WP-7 · proposed policies: A lists the whole bucket only; B and C HEAD exact keys only; TTL first', () => {
  it('A: ListObjectsV2 on the whole bucket, nothing else', () => {
    expect(proposedPublicListPolicy(PUBLIC_BUCKET)).toEqual({ bucket: PUBLIC_BUCKET, actions: ['ListObjectsV2'], prefixes: [], ttlSeconds: 900, wholeBucketList: true })
    const base = { bucket: 'b', actions: ['ListObjectsV2'], prefixes: [] as string[], ttlSeconds: 900, wholeBucketList: true as const }
    expect(checkTemporaryCredentialPolicy({ ...base, actions: ['ListObjectsV2', 'HeadObject'] })).toMatch(/ListObjectsV2 only/)
    expect(checkTemporaryCredentialPolicy({ ...base, actions: ['GetObject'] })).toMatch(/non-metadata action/)
    expect(checkTemporaryCredentialPolicy({ ...base, prefixes: ['events/race-a-Ab12/photos/medium/'] })).toMatch(/no prefixes or object paths/)
    expect(checkTemporaryCredentialPolicy({ ...base, objectPaths: [OTHER_KEY] })).toMatch(/no prefixes or object paths/)
  })
  it('B and C: HeadObject on exactly the given approved keys', () => {
    expect(proposedPrivateObjectPolicy(PRIVATE_BUCKET, keys)).toEqual({ bucket: PRIVATE_BUCKET, actions: ['HeadObject'], prefixes: [], ttlSeconds: 900, objectPaths: keys })
    const base = { bucket: 'b', actions: ['HeadObject'], prefixes: [] as string[], ttlSeconds: 900, objectPaths: [OTHER_KEY] }
    expect(checkTemporaryCredentialPolicy(base)).toBeNull()
    expect(checkTemporaryCredentialPolicy({ ...base, prefixes: ['events/race-a-Ab12/photos/medium/'] })).toMatch(/must not also grant prefixes/)
    expect(checkTemporaryCredentialPolicy({ ...base, actions: ['HeadObject', 'ListObjectsV2'] })).toMatch(/HeadObject only/)
    expect(checkTemporaryCredentialPolicy({ ...base, objectPaths: [OTHER_KEY, OTHER_KEY] })).toMatch(/distinct object paths/)
    expect(checkTemporaryCredentialPolicy({ ...base, objectPaths: [ORIGINAL] })).toMatch(/approved photo/)
  })
  it('TTL is checked first (60–3600) for every policy kind', () => {
    expect(checkTemporaryCredentialPolicy({ bucket: 'b', actions: ['ListObjectsV2'], prefixes: [], ttlSeconds: 3601, wholeBucketList: true })).toMatch(/TTL/)
    expect(checkTemporaryCredentialPolicy({ bucket: 'b', actions: ['HeadObject'], prefixes: [], ttlSeconds: 59, objectPaths: [] })).toMatch(/TTL/)
    expect(() => proposedTemporaryCredentialPolicy('b', ['events/race-a-Ab12/photos/medium/'], 7200)).toThrow(/TTL/)
  })
})

