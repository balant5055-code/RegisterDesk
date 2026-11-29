// P2.3 WP-7 — the R2 SESSION: three sealed design-B credentials, their verified declarations, their expiries, the time
// budgets, and the stage-stop error.
//
// Credentials arrive as two JSON bundles typed into hidden prompts (never an argument, variable or file); each is minted
// by the owner from a window-only parent token (W7-c, separate approval — the extractor never sees the parent secret):
//   bundle 1 (after the Firestore checkpoint): stage "list-and-private-head" — A (list) and C (privateHead);
//   bundle 2 (after the COMPLETED listing):    stage "public-head"           — B (publicHead) for the discovered keys.
//   { "version": 2, "design": "temporary-credentials", "stage", "accountId", "parentAccessKeyId",
//     "credentials": { "<role>": { "bucket", "actions", ["objectPaths"], "issuedAt", "expiresAt",
//                                  "accessKeyId", "secretAccessKey", "sessionToken" }, … } }
//
// The GENUINE Cloudflare locally signed format (R2 docs, "Temporary credentials" + "Authenticate against R2 with temporary
// credentials"): a JWT (header {alg: HS256, typ: JWT}) signed with the parent secret, whose claims are
//   bucket; EXACTLY ONE of actions | scope (we accept ONLY actions — every scope tier includes GetObject);
//   paths {prefixPaths, objectPaths} only when scoped (absent = the whole bucket); sub = account id;
//   iss = parent access key id; aud = endpoint host; iat; exp;
// and accessKeyId = the PARENT access key id, secretAccessKey = hex(SHA-256(signed JWT)),
// sessionToken = base64("jwt/" + signed JWT).
// Offline we check everything except the HMAC (it needs the parent secret): the token's shape and header, every claim
// against the declaration, the account / issuer / audience, the secret ↔ token relation and the shared parent key id.
// Errors name conditions — never a key id, secret, token, claim value or key path. Secrets are sealed: only the S3
// client's signer reads them; every rendering is redacted.
// R2CredentialRevokedError is a tripwire subclass: 401/403 from R2, or a credential about to expire, STOPS the stage.

import { createHash as importedCreateHash, createHmac as importedCreateHmac, timingSafeEqual as importedTimingSafeEqual } from 'node:crypto'
import { InventoryTripwireError } from '../../inventoryGuards'
import type { SanitizedDataset } from '../datasetSchema'
import {
  R2_TTL as importedR2_TTL, exactSet as importedExactSet, expectedPrivateObjectKeys as importedExpectedPrivateObjectKeys, isR2AccountId as importedIsR2AccountId,
  r2ProductionHost as importedR2ProductionHost, requiredR2Seconds as importedRequiredR2Seconds, validateR2CredentialDeclaration as importedValidateR2CredentialDeclaration,
  type R2CredentialDeclaration, type R2CredentialRole,
} from './r2AccessPolicy'
import { R2_EMPTY_PAYLOAD_SHA256, type R2NetworkTarget } from '../../r2NetworkPolicy'
import { assertProductionActivated as importedAssertProductionActivated } from '../../productionActivation'
import type { SigV4Input, SigV4Output } from './r2S3Client'

// P2.3 WP-7 (M-1) — the security-critical imports, captured ONCE at module load: a later reassignment of an exported
// binding (jiti reads `module.fn` at call time) can never replace the function this module calls.
const createHash = importedCreateHash
const createHmac = importedCreateHmac
const timingSafeEqual = importedTimingSafeEqual
const r2ProductionHost = importedR2ProductionHost
const assertProductionActivated = importedAssertProductionActivated
// P2.3 WP-7 (M-1, F-1) — the credential scope, expiry and budget checks, captured the same way (R2_TTL is a frozen object)
const R2_TTL = importedR2_TTL
const exactSet = importedExactSet
const expectedPrivateObjectKeys = importedExpectedPrivateObjectKeys
const isR2AccountId = importedIsR2AccountId
const requiredR2Seconds = importedRequiredR2Seconds
const validateR2CredentialDeclaration = importedValidateR2CredentialDeclaration

/**
 * P2.3 WP-7 (F-2) — EVERY session is a real R2 session: credentials are never classified by their text. The ONLY thing
 * this module ever signs is a request for the session account's own R2 endpoint, after the activation check — there is
 * no loopback signing here at all (a loopback test double brings its own signer holding its own test secrets).
 * Test helpers may additionally REVOKE a session's endpoint signing (one-way; it can only take capability away).
 */
interface SessionState { readonly id: symbol }
/** The sessions whose endpoint signing was revoked (module-private, one-way: nothing here ever removes an entry). */
const REVOKED = new WeakSet<SessionState>()
/** session object → its private state (so a forged or copied session object is never recognised). */
const SESSION_STATE = new WeakMap<object, SessionState>()

/** 401/403 from R2, or a credential that is (about to be) expired: the R2 stage STOPS (nothing final is published). */
export class R2CredentialRevokedError extends InventoryTripwireError {
  constructor(message: string) { super(message); this.name = 'R2CredentialRevokedError' }
}
/** A credential bundle is refused (before any R2 call it would serve). Never carries credential material. */
export class R2SessionRefusal extends Error {
  readonly reasons: string[]
  constructor(reasons: string[]) { super(`the R2 credential is refused: ${reasons.slice(0, 4).join('; ')}`); this.name = 'R2SessionRefusal'; this.reasons = reasons }
}

const ROLE_LABEL: Readonly<Record<R2CredentialRole, string>> = { list: 'listing', publicHead: 'public HEAD', privateHead: 'private HEAD' }
const RERUN = 'the R2 stage stops — mint new credentials and rerun the R2 stage from the Firestore checkpoint'
/** W7-h — 401/403 stop the stage; everything else is the caller's (404 = missing, transient = retried). */
export function r2AuthFailureFor(status: number, role?: R2CredentialRole): R2CredentialRevokedError | null {
  return status === 401 || status === 403 ? new R2CredentialRevokedError(`the R2 ${role ? `${ROLE_LABEL[role]} ` : ''}credential was rejected (HTTP ${status}); ${RERUN}`) : null
}

const REDACTED = '[redacted R2 credential]'
/** P2.3 WP-7 (M-2, D3) — a sealed credential names its role and bucket only; its secrets never leave this module. */
export interface SealedR2Credential { readonly role: R2CredentialRole; readonly bucket: string }
interface SealedSecrets { readonly accountId: string; readonly akid: string; readonly secret: string; readonly token: string; readonly state: SessionState }
/** P2.3 WP-7 (M-2, D3) — the secrets of every credential THIS module sealed, keyed by the sealed object (never exported). */
const SEALED = new WeakMap<SealedR2Credential, SealedSecrets>()
function seal(role: R2CredentialRole, bucket: string, accountId: string, state: SessionState, akid: string, secret: string, token: string): SealedR2Credential {
  const cred: SealedR2Credential = Object.freeze({
    role, bucket,
    toString: () => REDACTED, toJSON: () => REDACTED, [Symbol.for('nodejs.util.inspect.custom')]: () => REDACTED, [Symbol.toPrimitive]: () => REDACTED,
  })
  SEALED.set(cred, Object.freeze({ accountId, akid, secret, token, state }))
  return cred
}

// ─── SigV4 and the sealed signer (P2.3 WP-7, M-2 / D3) ─────────────────────────

export const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

export function signV4(i: SigV4Input): SigV4Output {
  if (!/^\d{8}T\d{6}Z$/.test(i.amzDate)) throw new Error('invalid amz date')
  const date = i.amzDate.slice(0, 8)
  const hdrs: Record<string, string> = {}
  for (const [k, v] of Object.entries(i.headers ?? {})) hdrs[k.toLowerCase()] = v
  hdrs.host = i.host
  hdrs['x-amz-date'] = i.amzDate
  if (i.sessionToken) hdrs['x-amz-security-token'] = i.sessionToken
  const names = Object.keys(hdrs).sort()
  const canonicalHeaders = names.map(n => `${n}:${hdrs[n].trim().replace(/\s+/g, ' ')}\n`).join('')
  const signedHeaders = names.join(';')
  const canonicalQuery = i.query.map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('&')
  const canonicalRequest = [i.method, i.path, canonicalQuery, canonicalHeaders, signedHeaders, i.payloadHash].join('\n')
  const scope = `${date}/${i.region}/${i.service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
  const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest()
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${i.secretAccessKey}`, date), i.region), i.service), 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  const authorization = `AWS4-HMAC-SHA256 Credential=${i.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return { canonicalRequest, stringToSign, signature, authorization, headers: { ...hdrs, authorization } }
}

export interface R2SigningInput {
  /** Exactly the host the URL carries — only ever the session account's R2 host (nothing else is signed here). */
  host: string
  method: 'HEAD' | 'GET'
  /** The canonical (already encoded) path-style path: /<bucket> or /<bucket>/<key>. */
  path: string
  query: ReadonlyArray<readonly [string, string]>
  /** yyyymmddThhmmssZ */
  amzDate: string
}

/**
 * P2.3 WP-7 (M-2, D3) — the ONLY way to use a sealed credential: signs one R2 request (region auto, service s3, the
 * empty-payload hash, the session token signed) and returns the four headers to send — never a secret. Refuses (before
 * any HMAC): a credential this module did not seal; a session whose endpoint signing was revoked; a method other than
 * HEAD / GET; EVERY host but EXACTLY the session account's R2 host (loopback, localhost, [::1] and every other host
 * included — unconditionally); and that host while production is not activated (the ONE activation policy,
 * productionActivation.ts). Which credential serves which request stays the client's purpose rule.
 */
export function signR2Request(cred: SealedR2Credential, i: R2SigningInput): Record<string, string> {
  const sealed = cred && typeof cred === 'object' ? SEALED.get(cred) : undefined
  if (!sealed) throw new InventoryTripwireError('R2 signing refused: the credential was not sealed by an R2 session')
  // P2.3 WP-7 (F-2) — revocation first: a revoked (test-double) session never signs, whatever the host or activation
  if (REVOKED.has(sealed.state)) throw new InventoryTripwireError('R2 signing refused: endpoint signing was revoked for this session (a test double)')
  if (!i || typeof i !== 'object') throw new InventoryTripwireError('R2 signing refused: the request is malformed')
  const { host, method, path, query, amzDate } = i
  if (method !== 'HEAD' && method !== 'GET') throw new InventoryTripwireError('R2 signing refused: only HEAD and GET are signed')
  if (typeof path !== 'string' || !path.startsWith('/') || !Array.isArray(query)) throw new InventoryTripwireError('R2 signing refused: the request is malformed')
  // P2.3 WP-7 (F-2) — ONE host, compared exactly: the session account's R2 endpoint. There is no loopback branch, so a
  // session's token (hence its secret) is never handed back in a loopback signature, whatever its key id looks like.
  if (typeof host !== 'string' || host !== r2ProductionHost(sealed.accountId)) throw new InventoryTripwireError('R2 signing refused: a session credential signs only for its own account\'s R2 endpoint (never loopback or any other host)')
  assertProductionActivated('Production R2 signing')
  const signed = signV4({
    method, host, path, query, headers: { 'x-amz-content-sha256': R2_EMPTY_PAYLOAD_SHA256 }, payloadHash: R2_EMPTY_PAYLOAD_SHA256,
    region: 'auto', service: 's3', accessKeyId: sealed.akid, secretAccessKey: sealed.secret, sessionToken: sealed.token, amzDate,
  })
  const { host: _h, ...headers } = signed.headers
  void _h
  return headers
}

export type R2BundleStage = 'list-and-private-head' | 'public-head'
const BUNDLE_ROLES: Readonly<Record<R2BundleStage, readonly R2CredentialRole[]>> = { 'list-and-private-head': ['list', 'privateHead'], 'public-head': ['publicHead'] }

export interface R2Session {
  readonly accountId: string
  readonly environment: 'production' | 'rehearsal'
  readonly privateBucket: string
  readonly publicBucket: string
  /** The private HEAD credential's exact keys. */
  readonly privateKeys: ReadonlySet<string>
  /** The listing credential's lifetime (recorded in the dataset storage block). */
  readonly ttlSeconds: number
  /** The sealed credential of a role (null: the public HEAD credential is not installed yet). */
  credential(role: R2CredentialRole): SealedR2Credential | null
  /** The public HEAD credential's exact keys; null until it is installed. */
  publicHeadKeys(): ReadonlySet<string> | null
  expiresAtMs(role: R2CredentialRole): number | null
  /** Before EVERY request: refuses (R2CredentialRevokedError) when that credential has < 30 s left, is absent, or the
   *  session was closed by a refused public HEAD credential. */
  assertCallable(role: R2CredentialRole, nowMs: number): void
  /** Installs B ONCE, verified against EXACTLY the approved public keys of the completed listing. A refusal closes the
   *  session (no further request), so a rerun starts again from the Firestore checkpoint with new credentials. */
  installPublicHead(p: { blob: string | Uint8Array; approvedKeys: readonly string[]; nowMs: number }): void
  /** P2.3 WP-7 (F-2) — closes the session (cancellation): every later request and B installation is refused. Idempotent. */
  close(): void
}

export const MAX_R2_CREDENTIAL_BYTES = 1024 * 1024
const AKID = /^[A-Za-z0-9]{16,128}$/
const SECRET_HEX = /^[0-9a-f]{64}$/
const B64 = /^[A-Za-z0-9+/]+={0,2}$/
const JWT = /^[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{43}$/            // HS256: a 32-byte signature
const CLAIMS = new Set(['bucket', 'actions', 'scope', 'paths', 'sub', 'iss', 'aud', 'iat', 'exp'])
type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const b64urlJson = (s: string): Obj | null => { try { const v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); return isObj(v) ? v : null } catch { return null } }

/** base64("jwt/" + JWT) → the JWT, or null (strict, canonical base64; UTF-8; the "jwt/" marker; three segments). */
export function decodeR2SessionToken(token: unknown): string | null {
  if (typeof token !== 'string' || token.length < 8 || token.length > MAX_R2_CREDENTIAL_BYTES || token.length % 4 !== 0 || !B64.test(token)) return null
  const buf = Buffer.from(token, 'base64')
  if (buf.toString('base64') !== token) return null
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf) } catch { return null }
  if (!text.startsWith('jwt/')) return null
  const jwt = text.slice(4)
  return JWT.test(jwt) ? jwt : null
}
const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const sameHex = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

interface RawCredential { decl: R2CredentialDeclaration; akid: unknown; secret: unknown; token: unknown }
interface ParsedBundle { accountId: string; parentAkid: string; creds: Partial<Record<R2CredentialRole, RawCredential>> }

/** Strict bundle parsing (size cap; exact fields; the expected stage and roles). Errors name fields, never values. */
function parseBundle(blob: string | Uint8Array, stage: R2BundleStage): ParsedBundle {
  const bytes = typeof blob === 'string' ? Buffer.byteLength(blob, 'utf8') : blob.byteLength
  if (bytes === 0 || bytes > MAX_R2_CREDENTIAL_BYTES) throw new R2SessionRefusal(['the R2 credential bundle is empty or too large'])
  let raw: unknown
  try { raw = JSON.parse(typeof blob === 'string' ? blob : Buffer.from(blob).toString('utf8')) } catch { throw new R2SessionRefusal(['the R2 credential bundle is not valid JSON']) }
  if (!isObj(raw)) throw new R2SessionRefusal(['the R2 credential bundle is not an object'])
  const r: string[] = []
  for (const k of Object.keys(raw)) if (!['version', 'design', 'stage', 'accountId', 'parentAccessKeyId', 'credentials'].includes(k)) r.push('the R2 credential bundle has an unexpected field')
  if (raw.version !== 2 || raw.design !== 'temporary-credentials') r.push('only design B (temporary credentials, bundle version 2) is accepted')
  if (raw.stage !== stage) r.push(`this prompt takes the "${stage}" bundle`)
  if (!isR2AccountId(raw.accountId)) r.push('the R2 account id is not valid')
  if (typeof raw.parentAccessKeyId !== 'string' || !AKID.test(raw.parentAccessKeyId)) r.push('the parent access key id is malformed')
  const creds: ParsedBundle['creds'] = {}
  if (!isObj(raw.credentials)) r.push('the bundle has no credentials')
  else {
    const want = BUNDLE_ROLES[stage]
    const got = Object.keys(raw.credentials)
    if (!exactSet(got, want)) r.push(`the "${stage}" bundle must hold exactly the ${want.map(x => ROLE_LABEL[x]).join(' and ')} credential${want.length > 1 ? 's' : ''}`)
    for (const role of want) {
      const c = raw.credentials[role]
      if (!isObj(c)) { if (got.includes(role)) r.push(`the ${ROLE_LABEL[role]} credential is malformed`); continue }
      const { accessKeyId, secretAccessKey, sessionToken, ...decl } = c
      creds[role] = { decl: decl as unknown as R2CredentialDeclaration, akid: accessKeyId, secret: secretAccessKey, token: sessionToken }
    }
  }
  if (r.length) throw new R2SessionRefusal([...new Set(r)])
  return { accountId: raw.accountId as string, parentAkid: raw.parentAccessKeyId as string, creds }
}

/** The genuine-format checks of ONE credential (everything but the HMAC). Returns refusal reasons. */
function verifyCredential(role: R2CredentialRole, c: RawCredential, accountId: string, parentAkid: string): string[] {
  const L = ROLE_LABEL[role]
  const r: string[] = []
  if (typeof c.akid !== 'string' || !AKID.test(c.akid)) r.push(`the ${L} access key id is malformed`)
  else if (!sameHex(c.akid, parentAkid)) r.push(`the ${L} access key id is not the parent access key id`)
  const jwt = decodeR2SessionToken(c.token)
  if (!jwt) { r.push(`the ${L} session token is not base64("jwt/" + a signed JWT)`); return r }
  if (typeof c.secret !== 'string' || !SECRET_HEX.test(c.secret)) r.push(`the ${L} secret is not a SHA-256 hex digest`)
  else if (!sameHex(c.secret, sha256hex(jwt))) r.push(`the ${L} secret does not derive from its session token`)
  const [h, p] = jwt.split('.')
  const header = b64urlJson(h)
  if (!header || !exactSet(Object.keys(header), ['alg', 'typ']) || header.alg !== 'HS256' || header.typ !== 'JWT') r.push(`the ${L} token header is not {alg: HS256, typ: JWT}`)
  const claims = b64urlJson(p)
  if (!claims) { r.push(`the ${L} token does not carry readable claims`); return r }
  for (const k of Object.keys(claims)) if (!CLAIMS.has(k)) r.push(`the ${L} token has an unexpected claim`)
  const d = c.decl
  if ('scope' in claims) r.push(`the ${L} token uses a permission tier (scope); only an explicit action list is accepted`)
  if (!('actions' in claims) && !('scope' in claims)) r.push(`the ${L} token states neither actions nor scope`)
  if (claims.bucket !== d.bucket) r.push(`the ${L} token is for another bucket`)
  if (!exactSet(claims.actions, Array.isArray(d.actions) ? d.actions : [])) r.push(`the ${L} token's actions differ from its declaration`)
  if (role === 'list') {
    if ('paths' in claims) r.push('the listing token is scoped by paths; it must cover the whole public bucket (no paths)')
  } else if (!isObj(claims.paths)) r.push(`the ${L} token is not scoped to object paths`)
  else {
    for (const k of Object.keys(claims.paths)) if (k !== 'objectPaths' && k !== 'prefixPaths') r.push(`the ${L} token has an unexpected path field`)
    const pre = claims.paths.prefixPaths
    if (pre !== undefined && !(Array.isArray(pre) && pre.length === 0)) r.push(`the ${L} token grants prefix paths`)
    if (!exactSet(claims.paths.objectPaths, Array.isArray(d.objectPaths) ? d.objectPaths : [])) r.push(`the ${L} token's object paths differ from its declaration`)
  }
  if (claims.sub !== accountId) r.push(`the ${L} token is for another account`)
  if (typeof claims.iss !== 'string' || !sameHex(claims.iss, parentAkid)) r.push(`the ${L} token has another issuer than the parent access key id`)
  if (claims.aud !== r2ProductionHost(accountId)) r.push(`the ${L} token is for another endpoint`)
  const near = (sec: unknown, iso: unknown) => typeof sec === 'number' && Number.isSafeInteger(sec) && typeof iso === 'string' && Math.abs(sec * 1000 - Date.parse(iso)) <= 1000
  if (!near(claims.iat, d.issuedAt)) r.push(`the ${L} token's issue time differs from its declaration`)
  if (!near(claims.exp, d.expiresAt)) r.push(`the ${L} token's expiry differs from its declaration`)
  return r
}

interface Installed { cred: SealedR2Credential; decl: R2CredentialDeclaration; expMs: number }
function verifyAndSeal(role: R2CredentialRole, b: ParsedBundle, ctx: { environment: 'production' | 'rehearsal'; expectedKeys?: readonly string[]; nowMs: number; state: SessionState }): { reasons: string[]; installed?: Installed } {
  const c = b.creds[role]!
  const reasons = validateR2CredentialDeclaration(c.decl, { role, environment: ctx.environment, expectedKeys: ctx.expectedKeys, nowMs: ctx.nowMs })
  if (reasons.length) return { reasons }                                          // the declaration is refused first
  const v = verifyCredential(role, c, b.accountId, b.parentAkid)
  if (v.length) return { reasons: [...new Set(v)] }
  const decl = JSON.parse(JSON.stringify(c.decl)) as R2CredentialDeclaration
  return { reasons: [], installed: { cred: seal(role, decl.bucket, b.accountId, ctx.state, c.akid as string, c.secret as string, c.token as string), decl: Object.freeze(decl), expMs: Date.parse(decl.expiresAt) } }
}

/**
 * P2.3 WP-7 (W7-i) — why a session does not serve exactly this R2 network target (null = it does): the same
 * environment, the same account and the same private and public buckets. Names conditions only.
 */
export function r2SessionTargetMismatch(s: Pick<R2Session, 'environment' | 'accountId' | 'privateBucket' | 'publicBucket'>, t: R2NetworkTarget): string | null {
  if (s.environment !== t.environment) return 'the R2 credentials are for another environment than the pinned R2 target'
  if (s.accountId !== t.accountId) return 'the R2 credentials are for another account than --r2-account'
  if (s.privateBucket !== t.privateBucket || s.publicBucket !== t.publicBucket) return 'the R2 credentials are for other buckets than the pinned R2 target'
  return null
}

/**
 * Bundle 1 (after the Firestore checkpoint): the listing credential A and the private HEAD credential C, verified before
 * ANY R2 call. C's object paths must equal the Firestore-complete dataset's exact private keys.
 */
export function establishR2Session(p: {
  blob: string | Uint8Array; environment: 'production' | 'rehearsal'; dataset: Pick<SanitizedDataset, 'records'>; nowMs: number
  /** P2.3 WP-7 (W7-i) — the pinned R2 target (CLI flags): the bundle must be for exactly this account and these buckets. */
  expected?: R2NetworkTarget
}): R2Session {
  const b = parseBundle(p.blob, 'list-and-private-head')
  // P2.3 WP-7 (F-2) — ONE private state for the whole session: A, C and (later) B share it, so a revocation covers them all
  const state: SessionState = Object.freeze({ id: Symbol('R2 session') })
  const a = verifyAndSeal('list', b, { environment: p.environment, nowMs: p.nowMs, state })
  const c = verifyAndSeal('privateHead', b, { environment: p.environment, expectedKeys: expectedPrivateObjectKeys(p.dataset), nowMs: p.nowMs, state })
  const reasons = [...a.reasons, ...c.reasons]
  if (reasons.length) throw new R2SessionRefusal(reasons)
  const list = a.installed!, priv = c.installed!
  if (list.decl.bucket === priv.decl.bucket) throw new R2SessionRefusal(['the private and public buckets must differ'])
  if (p.expected !== undefined) {
    const mismatch = r2SessionTargetMismatch({ environment: p.environment, accountId: b.accountId, privateBucket: priv.decl.bucket, publicBucket: list.decl.bucket }, p.expected)
    if (mismatch) throw new R2SessionRefusal([mismatch])
  }
  const { accountId, parentAkid } = b
  const privateKeys: ReadonlySet<string> = new Set(priv.decl.objectPaths ?? [])
  let pub: (Installed & { keys: ReadonlySet<string> }) | null = null
  let closed = false
  const byRole = (role: R2CredentialRole) => (role === 'list' ? list : role === 'privateHead' ? priv : pub)
  const session: R2Session = {
    accountId, environment: p.environment, privateBucket: priv.decl.bucket, publicBucket: list.decl.bucket, privateKeys,
    ttlSeconds: Math.round((list.expMs - Date.parse(list.decl.issuedAt)) / 1000),
    credential: role => byRole(role)?.cred ?? null,
    publicHeadKeys: () => pub?.keys ?? null,
    expiresAtMs: role => byRole(role)?.expMs ?? null,
    assertCallable(role, nowMs) {
      if (closed) throw new R2CredentialRevokedError(`the R2 session was closed; ${RERUN}`)
      const i = byRole(role)
      if (!i) throw new R2CredentialRevokedError(`the R2 ${ROLE_LABEL[role]} credential is not installed; ${RERUN}`)
      if (i.expMs - nowMs < R2_TTL.minRemainingPerCallSec * 1000) throw new R2CredentialRevokedError(`the R2 ${ROLE_LABEL[role]} credential is about to expire; ${RERUN}`)
    },
    close() { closed = true },
    installPublicHead(q) {
      if (closed) throw new R2CredentialRevokedError(`the R2 session was closed; ${RERUN}`)
      if (pub) { closed = true; throw new R2SessionRefusal(['the public HEAD credential is already installed (it is installed once per run)']) }
      try {
        const keys = [...q.approvedKeys]
        if (!keys.length || new Set(keys).size !== keys.length) throw new R2SessionRefusal(['the approved public keys must be a non-empty list of distinct keys'])
        const b2 = parseBundle(q.blob, 'public-head')
        const r: string[] = []
        if (b2.accountId !== accountId) r.push('the public HEAD credential is for another account')
        if (!sameHex(b2.parentAkid, parentAkid)) r.push('the public HEAD credential comes from another parent access key')
        if (b2.creds.publicHead && (b2.creds.publicHead.decl as Partial<R2CredentialDeclaration>)?.bucket !== list.decl.bucket) r.push('the public HEAD credential is for another bucket than the listing credential')
        if (r.length) throw new R2SessionRefusal(r)
        const v = verifyAndSeal('publicHead', b2, { environment: p.environment, expectedKeys: keys, nowMs: q.nowMs, state })
        if (v.reasons.length) throw new R2SessionRefusal(v.reasons)
        pub = { ...v.installed!, keys: new Set(v.installed!.decl.objectPaths ?? []) }
      } catch (e) { closed = true; throw e }
    },
  }
  Object.defineProperty(session, 'toJSON', { value: () => ({ accountId, privateBucket: session.privateBucket, publicBucket: session.publicBucket, declarations: { list: list.decl, privateHead: priv.decl, publicHead: pub?.decl ?? null } }) })
  Object.defineProperty(session, Symbol.for('nodejs.util.inspect.custom'), { value: () => '[R2 session: redacted]' })
  const frozen = Object.freeze(session)
  SESSION_STATE.set(frozen, state)
  return frozen
}

/**
 * P2.3 WP-7 (F-2) — revokes a session's endpoint signing, ONE-WAY and for ALL of its credentials (B installed later
 * included): every later signR2Request with them is refused, whatever the host or the activation. It only ever removes
 * capability (it grants nothing and reveals nothing); revoking twice is harmless. A forged or copied session is refused.
 */
export function revokeR2EndpointSigning(session: R2Session): void {
  const st = session && typeof session === 'object' ? SESSION_STATE.get(session) : undefined
  if (!st) throw new InventoryTripwireError('only a session established by establishR2Session can be revoked')
  REVOKED.add(st)
}

/** W7-e — refuses (before the calls it would serve) unless the role's credential outlives `work.calls` with the margin. */
export function assertR2Budget(session: Pick<R2Session, 'expiresAtMs'>, role: R2CredentialRole, work: { calls: number }, opts: { nowMs: number; secondsPerCall?: number }): void {
  const exp = session.expiresAtMs(role)
  if (exp === null) throw new R2SessionRefusal([`the ${ROLE_LABEL[role]} credential is not installed`])
  const need = requiredR2Seconds(work, opts.secondsPerCall)
  const left = Math.floor((exp - opts.nowMs) / 1000)
  if (left < need) throw new R2SessionRefusal([`the ${ROLE_LABEL[role]} credential has ${Math.max(0, left)} s left but its part of the R2 stage needs about ${need} s (${work.calls} calls); mint a longer-lived credential (at most ${R2_TTL.maxLifetimeSec} s) — larger inventories need the deferred R2 resumability`])
}

