// P2.3 WP-7 — test-only fixtures for design B (three locally signed temporary credentials):
//   • a Firestore-COMPLETE, production-kind dataset (fake data behind the keyless-contract simulation);
//   • GENUINE-FORMAT Cloudflare credentials, minted here with a TEST parent secret exactly as the R2 docs' local-signing
//     example does: an HS256 JWT {bucket, actions, [paths], sub, iss, aud, iat, exp}; accessKeyId = the parent access key
//     id (shared by every credential); secretAccessKey = hex(SHA-256(JWT)); sessionToken = base64("jwt/" + JWT).
//     Bundle 1 = A (list) + C (privateHead); bundle 2 = B (publicHead). Every secret value is registered for leak checks;
//   • an S3 STAND-IN reached only through an injected transport (no socket): like Cloudflare, it verifies the token's
//     HMAC with the parent secret, recomputes every SigV4 signature with the derived secret, and enforces the TOKEN'S OWN
//     bucket / actions / paths (403 otherwise); it serves HEAD and ListObjectsV2 from an in-memory model and records
//     every request with the role of the credential that signed it. Fault injection by request number.
// Nothing here touches a network, a cloud, an environment variable or a credential file. The parent secret is a test value.

import { createHash, createHmac, randomBytes } from 'node:crypto'
import { simulateContractVerifiedSource } from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { createFakeFirestoreCounter, createFakeFirestoreSource, type FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { inventoryPrincipalFor, type ExtractionLimits, type SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { expectedPrivateObjectKeys, r2ProductionHost, type R2CredentialRole } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { EMPTY_PAYLOAD_SHA256, signV4 } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { mainWorld } from './extractionWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
export const PROJECT = 'registerdesk-sim1'
export const PRINCIPAL = inventoryPrincipalFor(PROJECT)
export const ACCOUNT = '0123456789abcdef0123456789abcdef'
export const HOST = r2ProductionHost(ACCOUNT)
export const T0 = Date.parse('2026-11-24T09:00:00.000Z')
export const PRIVATE_BUCKET = 'emu-private-assets'
export const PUBLIC_BUCKET = 'emu-public-assets'
/** The (test) parent R2 API token. Never a real value; it only signs test tokens. */
export const PARENT_AKID = 'SENTINELPARENTKEY000000000000001'
export const PARENT_SECRET = 'SENTINEL-test-parent-secret-not-a-real-credential'
export const OTHER_PARENT_AKID = 'SENTINELOTHERKEY0000000000000002'
/** P2.3 WP-7 (H-1) — a REAL-FORMAT (32 hex, no SENTINEL prefix) test parent key: its sessions are real-endpoint-only.
 *  Still a test value (it only signs test tokens with PARENT_SECRET); Cloudflare never issued it. */
export const REAL_FORMAT_PARENT_AKID = '0f1e2d3c4b5a69788796a5b4c3d2e1f0'

/** Every credential value minted here (parent id/secret, JWTs, JWT signatures, derived secrets, session tokens). */
export const SECRET_VALUES = new Set<string>([PARENT_AKID, PARENT_SECRET, OTHER_PARENT_AKID, REAL_FORMAT_PARENT_AKID])
/** Asserts that a rendering contains none of the minted credential values. Returns the offending value (or null). */
export function leakedSecret(text: string): string | null {
  for (const v of SECRET_VALUES) if (text.includes(v)) return v.slice(0, 12)
  return null
}

const SIM_CFG = { projectId: PROJECT, databaseId: '(default)', approvedPrincipal: PRINCIPAL }
const SIM_EVIDENCE = {
  credentialSource: 'cloud-shell-impersonation' as const, impersonationTarget: PRINCIPAL, delegates: [],
  tokenInfo: { email: PRINCIPAL }, tokenExpiresInSeconds: 3000, effectiveProjectId: PROJECT, effectiveDatabaseId: '(default)',
  grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'],
}
type World = ReturnType<typeof mainWorld>
export function prodFirestoreSource(w: World): FirestoreMetadataSource {
  return simulateContractVerifiedSource(SIM_CFG, SIM_EVIDENCE, { METADATA_SERVER_DETECTION: 'none' }, createFakeFirestoreSource(w.collections))
}

/** Firestore → exhausted, production-kind (firestore-rest) dataset with a matching WP-10 counter. */
export async function firestoreComplete(w: World = mainWorld(), limits: Partial<ExtractionLimits> = {}): Promise<SanitizedDataset> {
  const source = prodFirestoreSource(w)
  const sourceIdentity = source.identity()
  const counter = createFakeFirestoreCounter(w.collections, { identity: () => sourceIdentity })
  let t = T0
  const d = await extractFirestoreMetadata({ source, counter, pseudonymKey: new Uint8Array(randomBytes(32)), now: () => (t += 10), start: { projectId: PROJECT, environment: 'rehearsal', limits } })
  if (d.extraction.firestore.state !== 'exhausted') throw new Error(`fixture: Firestore did not finish (${d.extraction.firestore.state})`)
  return d
}

// ─── genuine-format credentials ────────────────────────────────────────────────

const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
/** HS256 over "<header>.<payload>" with the given secret (the parent secret by default) — as jose's SignJWT does. */
export function signJwt(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }, secret = PARENT_SECRET): string {
  const input = `${b64u(header)}.${b64u(claims)}`
  return `${input}.${createHmac('sha256', secret).update(input).digest('base64url')}`
}
export const sessionTokenOf = (jwt: string) => Buffer.from(`jwt/${jwt}`, 'utf8').toString('base64')

export interface MintOpts {
  bucket?: string
  actions?: string[]
  /** Exact keys (HEAD roles). Omitted for the listing credential (no `paths` claim = the whole bucket). */
  objectPaths?: string[]
  issuedAtMs?: number
  ttlSec?: number
  parentAkid?: string
  /** Tamper hooks: claims before signing; header before signing; the declared (non-secret) fields; the final credential. */
  claims?: (c: any) => void
  header?: (h: any) => void
  decl?: (d: any) => void
  cred?: (c: any) => void
  signWith?: string
}
const ROLE_DEFAULTS: Record<R2CredentialRole, { bucket: string; actions: string[] }> = {
  list: { bucket: PUBLIC_BUCKET, actions: ['ListObjectsV2'] },
  publicHead: { bucket: PUBLIC_BUCKET, actions: ['HeadObject'] },
  privateHead: { bucket: PRIVATE_BUCKET, actions: ['HeadObject'] },
}
/**
 * P2.3 WP-7 (F-2, finding 1) — the PRIVATE provenance registry: every credential object mintCredential creates, with
 * the values it minted (recorded BEFORE the caller's `cred` hook). Nothing exported can add to it.
 */
interface MintedRecord { readonly role: R2CredentialRole; readonly bucket: unknown; readonly accessKeyId: unknown; readonly secretAccessKey: unknown; readonly sessionToken: unknown }
const MINTED_CREDENTIALS = new WeakMap<object, MintedRecord>()
/**
 * True only for a credential object THIS fixture minted, for exactly `role`, still carrying exactly the values it was
 * minted with (a copy, a modified object or an arbitrary — e.g. real — credential is never recognised). Read-only.
 */
export function isFixtureMintedCredential(c: unknown, role: string): boolean {
  return fixtureMintedValues(c, role) !== null
}
/** The frozen values recorded when this fixture minted `c` for exactly `role` (or null). The ONLY values a signer may use. */
export interface FixtureMintedValues { readonly role: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken: string }
const MINTED_FIELDS = ['bucket', 'accessKeyId', 'secretAccessKey', 'sessionToken'] as const
export function fixtureMintedValues(c: unknown, role: string): FixtureMintedValues | null {
  const rec = c && typeof c === 'object' ? MINTED_CREDENTIALS.get(c) : undefined
  if (!rec || rec.role !== role) return null
  // own DATA properties only, compared through their descriptors: no getter is ever invoked, an accessor is refused
  for (const f of MINTED_FIELDS) {
    const d = Object.getOwnPropertyDescriptor(c, f)
    if (!d || !('value' in d) || d.value !== rec[f]) return null
  }
  return rec as FixtureMintedValues
}

/** One credential (declaration + accessKeyId/secretAccessKey/sessionToken) exactly as the local-signing example builds it. */
export function mintCredential(role: R2CredentialRole, o: MintOpts = {}): any {
  const def = ROLE_DEFAULTS[role]
  const iat = Math.floor((o.issuedAtMs ?? T0) / 1000)
  const exp = iat + (o.ttlSec ?? 3000)
  const parent = o.parentAkid ?? PARENT_AKID
  const bucket = o.bucket ?? def.bucket
  const actions = o.actions ?? def.actions
  const claims: Record<string, unknown> = { bucket, actions: [...actions] }
  if (o.objectPaths !== undefined) claims.paths = { prefixPaths: [], objectPaths: [...o.objectPaths] }
  Object.assign(claims, { sub: ACCOUNT, iss: parent, aud: HOST, iat, exp })
  o.claims?.(claims)
  const header: Record<string, unknown> = { alg: 'HS256', typ: 'JWT' }
  o.header?.(header)
  const jwt = signJwt(claims, header, o.signWith ?? PARENT_SECRET)
  const secret = sha256hex(jwt)
  const token = sessionTokenOf(jwt)
  for (const v of [jwt, jwt.split('.')[2], secret, token]) SECRET_VALUES.add(v)
  const decl: any = { bucket, actions: [...actions], ...(o.objectPaths !== undefined ? { objectPaths: [...o.objectPaths] } : {}), issuedAt: new Date(iat * 1000).toISOString(), expiresAt: new Date(exp * 1000).toISOString() }
  o.decl?.(decl)
  const cred = { ...decl, accessKeyId: parent, secretAccessKey: secret, sessionToken: token }
  // F-2 (finding 1) — record provenance BEFORE the caller's hook: a hook-modified credential is no longer recognised
  MINTED_CREDENTIALS.set(cred, Object.freeze({ role, bucket: cred.bucket, accessKeyId: cred.accessKeyId, secretAccessKey: cred.secretAccessKey, sessionToken: cred.sessionToken }))
  o.cred?.(cred)
  return cred
}

export interface BundleOpts { parentAkid?: string; accountId?: string; bundle?: (b: any) => void }
/** Bundle 1: A (list, whole public bucket) + C (privateHead on the dataset's exact private keys). */
export function bundle1(d: Pick<SanitizedDataset, 'records'>, o: BundleOpts & { list?: MintOpts; privateHead?: MintOpts } = {}): { text: string; blob: any } {
  const parent = o.parentAkid ?? PARENT_AKID
  const blob: any = {
    version: 2, design: 'temporary-credentials', stage: 'list-and-private-head', accountId: o.accountId ?? ACCOUNT, parentAccessKeyId: parent,
    credentials: { list: mintCredential('list', { parentAkid: parent, ...o.list }), privateHead: mintCredential('privateHead', { parentAkid: parent, objectPaths: expectedPrivateObjectKeys(d), ...o.privateHead }) },
  }
  o.bundle?.(blob)
  return { text: JSON.stringify(blob), blob }
}
/** Bundle 2: B (publicHead on exactly `keys`). */
export function bundle2(keys: readonly string[], o: BundleOpts & { publicHead?: MintOpts } = {}): { text: string; blob: any } {
  const parent = o.parentAkid ?? PARENT_AKID
  const blob: any = {
    version: 2, design: 'temporary-credentials', stage: 'public-head', accountId: o.accountId ?? ACCOUNT, parentAccessKeyId: parent,
    credentials: { publicHead: mintCredential('publicHead', { parentAkid: parent, objectPaths: [...keys], ...o.publicHead }) },
  }
  o.bundle?.(blob)
  return { text: JSON.stringify(blob), blob }
}

// ─── the S3 stand-in (injected transport) ──────────────────────────────────────

export interface DoubleRequest { n: number; method: string; bucket: string; key: string | null; query: Record<string, string>; credential: R2CredentialRole | 'unknown'; status: number }
export interface S3Model { privateBucket: string; publicBucket: string; private: FakeR2Object[]; public: FakeR2Object[] }
export interface S3DoubleOpts {
  /** By 1-based request number: a status to answer instead (401/403/404/429/5xx…), 'hang', 'network' or a raw list body. */
  fault?: (n: number, r: { method: string; bucket: string; key: string | null; query: Record<string, string>; credential: R2CredentialRole | 'unknown' }) => number | 'hang' | 'network' | { body: string } | null
}
const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** P2.3 WP-7 (W7-i) — S3's encoding-type=url form of a Key / Prefix value (every byte outside unreserved as %XX). */
export const s3UrlEncode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
export function listXml(bucket: string, prefix: string, maxKeys: number, items: Array<{ key: string; size: number; etag: string }>, next: string | null, encoding: 'url' | null = null): string {
  const v = (s: string) => xmlEsc(encoding === 'url' ? s3UrlEncode(s) : s)
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xmlEsc(bucket)}</Name><Prefix>${v(prefix)}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>${encoding === 'url' ? '<EncodingType>url</EncodingType>' : ''}<IsTruncated>${next ? 'true' : 'false'}</IsTruncated>${
    items.map(i => `<Contents><Key>${v(i.key)}</Key><LastModified>2026-11-18T08:00:00.000Z</LastModified><ETag>&quot;${xmlEsc(i.etag)}&quot;</ETag><Size>${i.size}</Size><StorageClass>STANDARD</StorageClass></Contents>`).join('')
  }${next ? `<NextContinuationToken>${xmlEsc(next)}</NextContinuationToken>` : ''}</ListBucketResult>`
}

/** What Cloudflare is expected to do with a session token: verify its HMAC with the parent secret and read its claims. */
function cloudflareToken(token: string | undefined): { jwt: string; claims: any } | null {
  if (!token) return null
  const text = Buffer.from(token, 'base64').toString('utf8')
  if (!text.startsWith('jwt/')) return null
  const jwt = text.slice(4)
  const [h, p, s] = jwt.split('.')
  if (!h || !p || !s || createHmac('sha256', PARENT_SECRET).update(`${h}.${p}`).digest('base64url') !== s) return null
  try { return { jwt, claims: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) } } catch { return null }
}
const roleOf = (c: any): R2CredentialRole | 'unknown' =>
  Array.isArray(c.actions) && c.actions.length === 1 && c.actions[0] === 'ListObjectsV2' ? 'list'
    : Array.isArray(c.actions) && c.actions.length === 1 && c.actions[0] === 'HeadObject' ? (c.bucket === PRIVATE_BUCKET ? 'privateHead' : 'publicHead') : 'unknown'

/**
 * For EVERY request the stand-in checks: the access key id is the parent's; the session token's HMAC (parent secret);
 * the SigV4 signature recomputed with hex(SHA-256(JWT)); the payload hash header; the auto/s3 scope — and the TOKEN'S
 * OWN scope: the request's action must be in its actions, its bucket must match, a scoped token covers only its exact
 * object paths / prefixes. Anything else → 403 (as Cloudflare is expected to answer).
 */
export function createS3Double(model: S3Model, opts: S3DoubleOpts = {}) {
  const requests: DoubleRequest[] = []
  const signatureFailures: string[] = []
  let n = 0
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input))
    const method = String(init.method ?? 'GET')
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v)
    const parts = url.pathname.split('/')
    const bucket = decodeURIComponent(parts[1] ?? '')
    const key = parts.length > 2 ? parts.slice(2).map(decodeURIComponent).join('/') : null
    const query: Record<string, string> = {}
    const pairs: Array<[string, string]> = []
    for (const [k, v] of url.searchParams) { query[k] = v; pairs.push([k, v]) }
    const req: DoubleRequest = { n: ++n, method, bucket, key, query, credential: 'unknown', status: 0 }
    requests.push(req)
    const reply = (status: number, body: string | null = null, extra: Record<string, string> = {}) => { req.status = status; return new Response(method === 'HEAD' ? null : body, { status, headers: extra }) }

    // 1. the token (HMAC with the parent secret) and the signature (derived secret)
    const tok = cloudflareToken(headers['x-amz-security-token'])
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/auto\/s3\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? '')
    if (!tok || !m) { signatureFailures.push(`${req.n}: unknown credential`); return reply(403) }
    req.credential = roleOf(tok.claims)
    if (m[1] !== tok.claims.iss) signatureFailures.push(`${req.n}: access key id is not the token's issuer`)
    if (init.redirect !== 'manual') signatureFailures.push(`${req.n}: redirects not manual`)
    if (headers['x-amz-content-sha256'] !== EMPTY_PAYLOAD_SHA256) signatureFailures.push(`${req.n}: payload hash`)
    if (headers.host !== undefined) signatureFailures.push(`${req.n}: host header set by the caller`)
    const signedHeaders: Record<string, string> = {}
    for (const h of m[3].split(';')) if (h !== 'host' && h !== 'x-amz-date' && h !== 'x-amz-security-token') signedHeaders[h] = headers[h] ?? ''
    const expect = signV4({
      method, host: url.host, path: url.pathname, query: pairs, headers: signedHeaders, payloadHash: EMPTY_PAYLOAD_SHA256,
      region: 'auto', service: 's3', accessKeyId: m[1], secretAccessKey: sha256hex(tok.jwt), sessionToken: headers['x-amz-security-token'], amzDate: headers['x-amz-date'] ?? '',
    })
    if (expect.authorization !== headers.authorization) { signatureFailures.push(`${req.n}: signature mismatch`); return reply(403) }
    if (m[2] !== (headers['x-amz-date'] ?? '').slice(0, 8)) signatureFailures.push(`${req.n}: date scope`)

    // 2. injected faults
    const f = opts.fault?.(req.n, { method, bucket, key, query, credential: req.credential })
    if (f === 'network') { req.status = -1; throw new TypeError('fetch failed') }
    if (f === 'hang') {
      req.status = -2
      return new Promise<Response>((_, reject) => {
        const sig: AbortSignal | undefined = init.signal
        sig?.addEventListener('abort', () => reject(sig.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    }
    if (typeof f === 'number') return reply(f)

    // 3. the token's own scope, as Cloudflare is expected to enforce it
    const c = tok.claims
    const action = method === 'HEAD' ? 'HeadObject' : method === 'GET' && key === null ? 'ListObjectsV2' : method === 'GET' ? 'GetObject' : method
    if (!Array.isArray(c.actions) || !c.actions.includes(action) || c.bucket !== bucket || 'scope' in c) return reply(403)
    if (c.paths) {
      if (key === null) return reply(403)                                         // a path-scoped token never lists here
      const inObj = (c.paths.objectPaths ?? []).includes(key)
      const inPre = (c.paths.prefixPaths ?? []).some((pre: string) => key.startsWith(pre))
      if (!inObj && !inPre) return reply(403)
    }

    // 4. serve
    if (method === 'HEAD') {
      const o = (bucket === model.privateBucket ? model.private : model.public).find(x => x.key === key)
      if (!o) return reply(404)
      return reply(200, null, { 'content-length': String(o.size), 'content-type': o.contentType, etag: `"${o.etag}"`, 'last-modified': 'Wed, 18 Nov 2026 08:00:00 GMT' })
    }
    if (typeof f === 'object' && f !== null) return reply(200, f.body, { 'content-type': 'application/xml' })
    const prefix = query.prefix ?? ''
    const maxKeys = Number(query['max-keys'] ?? 1000)
    const all = model.public.filter(o => o.key.startsWith(prefix)).sort((a, b) => (a.key < b.key ? -1 : 1))
    const start = query['continuation-token'] ? Number(Buffer.from(query['continuation-token'], 'base64url').toString().replace('after:', '')) : 0
    const page = all.slice(start, start + maxKeys)
    const next = start + maxKeys < all.length ? Buffer.from(`after:${start + maxKeys}`).toString('base64url') : null
    return reply(200, listXml(bucket, prefix, maxKeys, page, next, query['encoding-type'] === 'url' ? 'url' : null), { 'content-type': 'application/xml' })
  }) as typeof fetch
  return { fetchImpl, requests, signatureFailures, heads: () => requests.filter(r => r.method === 'HEAD'), lists: () => requests.filter(r => r.method === 'GET') }
}
