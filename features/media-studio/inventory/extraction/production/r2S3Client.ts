// P2.3 WP-7 — design B: R2 metadata over the S3 API with locally signed temporary credentials.
//
// STATUS: the PRODUCTION endpoint is REFUSED (lock 2: productionActivation; lock 1: AdapterNotApprovedError) before
// anything is formed or sent. In WP-7 the only executable target is a LOOPBACK test double (an injected transport).
//
//   • SigV4, hand-rolled (no AWS SDK — the module guard forbids it); checked against AWS's published test vectors.
//   • Path-style requests only: HEAD /<bucket>/<key> and ListObjectsV2 (GET /<public bucket>?list-type=2…). Every
//     request is checked against the R2 rules (r2AccessPolicy.evaluateR2RequestShape) before it is signed or sent:
//     a GET with an object path (GetObject), any write, another bucket or parameter is refused.
//   • The credential is DERIVED from the verified request purpose: LIST → A (listing), public HEAD → B (exact public
//     keys; no public HEAD before B is installed), private HEAD → C (exact private keys).
//   • Before EVERY request: that credential must have ≥ 30 s left (R2CredentialRevokedError otherwise — a stage stop).
//   • 401/403 → R2CredentialRevokedError (stage stop, never retried); 404 → NOT_FOUND; 429/5xx → numeric (transient,
//     WP-8 retry); network → UNAVAILABLE; timeout → TIMEOUT (the request is really cancelled); malformed → INVALID_RESPONSE.
//   • redirect: 'manual' (every 3xx refused), bodies capped, strict bounded XML parsing (no DOCTYPE, entities beyond
//     the five XML ones and numeric references, comments, CDATA or processing instructions; known elements only).
//   • Errors never contain a credential, a signature, a key path or a response body.

import { InventoryTripwireError, parseLoopbackHost, productionR2Fetch as importedProductionR2Fetch, readOnlySurface } from '../../inventoryGuards'
import { AdapterNotApprovedError } from './firestoreProductionAdapter'
import { assertProductionActivated as importedAssertProductionActivated } from '../../productionActivation'
import { R2_PURPOSE_ROLE as importedR2_PURPOSE_ROLE, R2_STAGE_ACTIONS, checkR2ProductionHost, evaluateR2RequestShape as importedEvaluateR2RequestShape, type R2CredentialRole, type R2NetworkProfile } from './r2AccessPolicy'
import { r2AuthFailureFor as importedR2AuthFailureFor, r2SessionTargetMismatch as importedR2SessionTargetMismatch, rfc3986 as sigV4Rfc3986, signR2Request as importedSignR2Request, signV4, type R2Session, type SealedR2Credential } from './r2Session'
import { r2NetworkHost, validateR2NetworkTarget, type R2NetworkTarget } from '../../r2NetworkPolicy'
import type { R2HeadResult, R2ListItem, R2MetadataSource } from '../r2MetadataExtractor'

// P2.3 WP-7 (M-1) — the activation check, captured ONCE at module load (an exported binding reassigned later never reaches the locks).
const assertProductionActivated = importedAssertProductionActivated
// P2.3 WP-7 (M-1, F-1) — the request-scope, credential-purpose, target-match and 401/403 stage-stop checks, captured the same way
const evaluateR2RequestShape = importedEvaluateR2RequestShape
const R2_PURPOSE_ROLE = importedR2_PURPOSE_ROLE
const r2AuthFailureFor = importedR2AuthFailureFor
const r2SessionTargetMismatch = importedR2SessionTargetMismatch
// P2.3 WP-7 (M-1) — the production fetch boundary (the guard's own fetch), captured the same way: a reassigned export can
// never hand the production branch another fetch (which would receive every signed header)
const productionR2Fetch = importedProductionR2Fetch
// P2.3 WP-7 (F-2) — the ONE production signer (the sealed session signer), captured the same way
const signR2Request = importedSignR2Request

// ─── SigV4 ─────────────────────────────────────────────────────────────────────

export const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
/** RFC 3986 encoding as SigV4 requires (unreserved characters only are kept). */
export const rfc3986 = sigV4Rfc3986
/** An S3 object path: each segment encoded once, "/" kept. */
export const encodeS3Path = (bucket: string, key?: string) => `/${rfc3986(bucket)}${key ? `/${key.split('/').map(rfc3986).join('/')}` : ''}`

export interface SigV4Input {
  method: string
  host: string
  /** The canonical (already encoded) path. */
  path: string
  query: ReadonlyArray<readonly [string, string]>
  /** Extra headers to sign (lower- or mixed-case names); host and x-amz-date are added. */
  headers?: Record<string, string>
  payloadHash: string
  region: string
  service: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string | null
  /** yyyymmddThhmmssZ */
  amzDate: string
}
export interface SigV4Output { canonicalRequest: string; stringToSign: string; signature: string; authorization: string; headers: Record<string, string> }

export { signV4 }
export const amzDateOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

// ─── strict ListObjectsV2 XML ──────────────────────────────────────────────────

export class R2RequestError extends Error {
  readonly code: number | string
  constructor(code: number | string) { super(`R2 request failed (${typeof code === 'number' ? `HTTP ${code}` : code})`); this.name = 'R2RequestError'; this.code = code }
}
const badXml = (): never => { throw new R2RequestError('INVALID_RESPONSE') }
export const MAX_LIST_RESPONSE_BYTES = 8 * 1024 * 1024
const S3_NS = 'http://s3.amazonaws.com/doc/2006-03-01/'
const ROOT_CHILDREN = new Set(['Name', 'Prefix', 'KeyCount', 'MaxKeys', 'IsTruncated', 'NextContinuationToken', 'ContinuationToken', 'StartAfter', 'Contents', 'EncodingType'])

/**
 * P2.3 WP-7 (W7-i) — strict decoding of an `encoding-type=url` value (a listed Key or the echoed Prefix). Accepted:
 * RFC 3986 unreserved and sub-delimiter characters (except "+"), ":", "@", "/" and %XX escapes; the bytes must be
 * valid UTF-8 (a leading BOM is kept, never silently dropped), at most 1024 bytes, without control characters.
 * Refused as malformed or AMBIGUOUS (INVALID_RESPONSE — the listing then fails closed): "+" (space or plus?), a raw
 * space or any other raw character, a truncated or non-hex escape, invalid UTF-8.
 */
const URL_ENCODED_VALUE = /^(?:[A-Za-z0-9\-._~!$&'()*,;=:@/]|%[0-9A-Fa-f]{2})*$/
export function decodeS3UrlEncoded(s: string): string {
  if (typeof s !== 'string' || s.length > 3 * 1024 || !URL_ENCODED_VALUE.test(s)) return badXml()
  const bytes: number[] = []
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '%') { bytes.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2 } else bytes.push(s.charCodeAt(i))
  }
  if (bytes.length > 1024) return badXml()
  let out: string
  try { out = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(bytes)) } catch { return badXml() }
  if ([...out].some(ch => { const c = ch.codePointAt(0) ?? 0; return c < 0x20 || c === 0x7f })) return badXml()
  return out
}
const CONTENT_CHILDREN = new Set(['Key', 'LastModified', 'ETag', 'Size', 'StorageClass', 'ChecksumAlgorithm', 'ChecksumType'])

function decodeText(s: string): string {
  if (/[<>]/.test(s)) return badXml()
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos|[^;]*);?/g, (m, e: string) => {
    if (!m.endsWith(';')) return badXml()
    if (e === 'amp') return '&'; if (e === 'lt') return '<'; if (e === 'gt') return '>'; if (e === 'quot') return '"'; if (e === 'apos') return "'"
    const cp = e.startsWith('#x') ? parseInt(e.slice(2), 16) : e.startsWith('#') ? parseInt(e.slice(1), 10) : Number.NaN
    if (!Number.isInteger(cp) || cp < 0x20 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return badXml()
    return String.fromCodePoint(cp)
  })
}

type Node = { name: string; children: Node[]; text: string }
/** A strict, bounded parser for exactly the ListObjectsV2 shape (element-only, depth ≤ 3, no attributes but xmlns). */
export function parseListObjectsV2(xml: string, expect: { bucket: string; prefix: string; maxKeys: number; encoding?: 'url' }): { items: R2ListItem[]; nextCursor: string | null } {
  if (xml.length > MAX_LIST_RESPONSE_BYTES) badXml()
  let s = xml.replace(/^\uFEFF/, '')
  s = s.replace(/^\s*<\?xml\s+version="1\.0"(\s+encoding="UTF-8")?\s*\?>/i, '')
  if (/<!|<\?/.test(s)) badXml()                                               // DOCTYPE, ENTITY, comments, CDATA, PIs
  const stack: Node[] = []
  let root: Node | null = null
  const re = /<(\/?)([A-Za-z][A-Za-z0-9]{0,40})((?:\s+xmlns="[^"<>]*")?)\s*(\/?)>|([^<]+)/gy
  let m: RegExpExecArray | null
  let last = 0
  while ((m = re.exec(s)) !== null) {
    last = re.lastIndex
    if (m[5] !== undefined) {                                                     // text
      if (!stack.length) { if (m[5].trim()) badXml(); continue }
      stack[stack.length - 1].text += m[5]
      continue
    }
    const [, close, name, attr, selfClose] = m
    if (close) {
      const top = stack.pop()
      if (!top || top.name !== name || attr) badXml()
      if (!stack.length) { if (root) badXml(); root = top! }
      continue
    }
    if (attr && (stack.length || attr.trim() !== `xmlns="${S3_NS}"`)) badXml()
    const node: Node = { name, children: [], text: '' }
    if (stack.length) {
      const parent = stack[stack.length - 1]
      if (parent.text.trim()) badXml()
      parent.children.push(node)
    }
    if (stack.length >= 3) badXml()
    if (selfClose) { if (!stack.length) badXml(); continue }
    stack.push(node)
  }
  if (last !== s.length || stack.length || !root) badXml()
  const r = root!
  if (r.name !== 'ListBucketResult' || r.text.trim()) badXml()
  const one = (n: string) => { const c = r.children.filter(x => x.name === n); if (c.length > 1) badXml(); return c[0] }
  for (const c of r.children) {
    if (!ROOT_CHILDREN.has(c.name)) badXml()
    if (c.name !== 'Contents' && c.children.length) badXml()
  }
  if (decodeText(one('Name')?.text ?? '') !== expect.bucket) badXml()
  // P2.3 WP-7 (W7-i) — encoding-type=url: the response must say so, and Key / Prefix are decoded strictly; without it,
  // an EncodingType element is unexpected
  const encodingNode = one('EncodingType')
  if (expect.encoding === 'url') { if (!encodingNode || decodeText(encodingNode.text) !== 'url') badXml() } else if (encodingNode) badXml()
  const value = (s: string) => (expect.encoding === 'url' ? decodeS3UrlEncoded(s) : s)
  const prefixNode = one('Prefix')
  if ((prefixNode ? value(decodeText(prefixNode.text)) : '') !== expect.prefix) badXml()
  const truncated = decodeText(one('IsTruncated')?.text ?? '')
  if (truncated !== 'true' && truncated !== 'false') badXml()
  const contents = r.children.filter(c => c.name === 'Contents')
  if (contents.length > expect.maxKeys) badXml()
  const kc = one('KeyCount')
  if (kc && Number(decodeText(kc.text)) !== contents.length) badXml()
  const items: R2ListItem[] = contents.map(c => {
    if (c.text.trim()) badXml()
    const f: Record<string, string> = {}
    for (const x of c.children) { if (!CONTENT_CHILDREN.has(x.name) || x.children.length || x.name in f) badXml(); f[x.name] = decodeText(x.text) }
    if (!f.Key || f.Size === undefined || !/^\d{1,15}$/.test(f.Size)) badXml()
    const key = value(f.Key)
    if (!key) badXml()
    return { key, size: Number(f.Size), etag: f.ETag ?? null, lastModified: null }
  })
  const next = one('NextContinuationToken')
  const nextCursor = truncated === 'true' ? (next ? decodeText(next.text) : '') : null
  if (truncated === 'true' && !nextCursor) badXml()
  return { items, nextCursor }
}

// ─── the client ────────────────────────────────────────────────────────────────

/**
 * P2.3 WP-7 (F-2) — what a LOOPBACK test double's signer receives: the request's purpose and shape, never a sealed
 * credential or a session (so it can only sign with secrets of its own — a real session's secrets never reach it).
 */
export interface R2LoopbackSigningRequest {
  readonly role: R2CredentialRole; readonly bucket: string; readonly host: string; readonly method: 'HEAD' | 'GET'
  readonly path: string; readonly query: ReadonlyArray<readonly [string, string]>; readonly amzDate: string
}
export type R2LoopbackSigner = (request: R2LoopbackSigningRequest) => Record<string, string>
export type R2S3Target = ({ kind: 'production' } & R2NetworkTarget) | { kind: 'loopback-double'; hostPort: string; sign: R2LoopbackSigner }
export const R2_CLIENT_LIMITS = Object.freeze({ maxTimeoutMs: 60_000, maxErrorBodyBytes: 64 * 1024 })

/** P2.3 WP-7 (W7-i) — where requests go (`origin`) and the host they are signed for (`host`, exactly as sent). */
export interface R2Endpoint { readonly kind: 'production' | 'loopback-double'; readonly origin: string; readonly host: string }

/**
 * P2.3 WP-7 (W7-i, B-1) — ONE read of an externally supplied target: every own field is copied exactly once into a
 * frozen snapshot, so a getter or proxy can never answer the lock checks differently from the branch that follows.
 */
function snapshotR2Target(t: unknown): R2S3Target {
  if (!t || typeof t !== 'object') throw new InventoryTripwireError('an R2 target is required')
  return Object.freeze({ ...(t as Record<string, unknown>) }) as unknown as R2S3Target
}
/** P2.3 WP-7 (W7-i, M-2) — the endpoints THIS module minted; a request is signed only for one of them (never a caller-built object). */
const MINTED_ENDPOINTS = new WeakSet<R2Endpoint>()
const mintEndpoint = (e: R2Endpoint): R2Endpoint => { const f = Object.freeze({ kind: e.kind, origin: e.origin, host: e.host }); MINTED_ENDPOINTS.add(f); return f }

/**
 * P2.3 WP-7 (W7-i) — the PRODUCTION endpoint of a target: https://<accountId>.r2.cloudflarestorage.com (port 443,
 * path-style, default jurisdiction — r2NetworkPolicy.ts). Pure; refuses (tripwire) an invalid account, bucket pair or
 * environment. It forms no request and sends nothing.
 */
export function validateR2ProductionEndpoint(t: unknown): { readonly origin: string; readonly host: string } {
  const snap = snapshotR2Target(t) as unknown as Record<string, unknown>
  if (snap.kind !== 'production') throw new InventoryTripwireError('a production R2 target is required')
  const { kind: _kind, ...network } = snap
  void _kind
  const bad = validateR2NetworkTarget(network)
  if (bad) throw new InventoryTripwireError(`the production R2 target is refused: ${bad}`)
  const accountId = (network as unknown as R2NetworkTarget).accountId
  const host = r2NetworkHost(accountId)
  const origin = `https://${host}`
  const why = checkR2ProductionHost(`${origin}/`, accountId)
  if (why) throw new InventoryTripwireError(`the production R2 target is refused: ${why}`)
  return Object.freeze({ origin, host })
}

/**
 * P2.3 WP-7 (W7-i, M-2) — the PRODUCTION endpoint as a signing capability. Refused (ProductionNotActivatedError, the ONE
 * activation policy) before anything else while production is not activated; then validated as above.
 */
export function resolveR2ProductionEndpoint(t: unknown): R2Endpoint {
  assertProductionActivated('The production R2 endpoint')
  const v = validateR2ProductionEndpoint(t)
  return mintEndpoint({ kind: 'production', origin: v.origin, host: v.host })
}

/** P2.3 WP-7 (W7-i, M-2) — a LOOPBACK test-double endpoint: plain HTTP to a loopback host:port only (never anything else). */
export function loopbackR2Endpoint(hostPort: unknown): R2Endpoint {
  const host = parseLoopbackHost(hostPort)
  if (!host) throw new InventoryTripwireError('the R2 test double must be a loopback host:port')
  return mintEndpoint({ kind: 'loopback-double', origin: `http://${host.hostPort}`, host: host.hostPort })
}

const REDACTED_REQUEST = '[redacted signed R2 request]'
const redact = <T extends object>(o: T): T => {
  Object.defineProperty(o, 'toJSON', { value: () => REDACTED_REQUEST })
  Object.defineProperty(o, Symbol.for('nodejs.util.inspect.custom'), { value: () => REDACTED_REQUEST })
  return o
}
/**
 * P2.3 WP-7 (W7-i) — ONE signed S3 request for an endpoint (production and loopback alike): path-style URL, SigV4 with
 * region `auto` / service `s3`, the empty-payload hash, and the session token signed as x-amz-security-token. The
 * signed `host` is exactly the endpoint host the URL carries (fetch recreates the Host header from it). Pure: sends
 * nothing. The result carries credential material — it is never logged (every rendering is redacted).
 */
export function buildR2SignedRequest(p: {
  endpoint: R2Endpoint; method: 'HEAD' | 'GET'; bucket: string; key?: string; query: ReadonlyArray<readonly [string, string]>
  credential: SealedR2Credential; nowMs: number
  /** P2.3 WP-7 (F-2) — a LOOPBACK endpoint is signed ONLY by this (the test double's own) signer; never for production. */
  loopbackSigner?: R2LoopbackSigner
}): { url: string; headers: Record<string, string> } {
  // P2.3 WP-7 (W7-i, M-2) — only an endpoint minted here; a PRODUCTION one also needs the activation, checked again
  if (!p || !MINTED_ENDPOINTS.has(p.endpoint)) throw new InventoryTripwireError('an R2 request is signed only for an endpoint resolved by the R2 client')
  if (p.endpoint.kind === 'production') assertProductionActivated('A production R2 signed request')
  const path = encodeS3Path(p.bucket, p.key)
  const search = p.query.length ? `?${p.query.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')}` : ''
  let headers: Record<string, string>
  if (p.endpoint.kind === 'production') {
    // P2.3 WP-7 (F-2) — production: ONLY the sealed session signer (account host + activation); never a loopback signer
    if (p.loopbackSigner !== undefined) throw new InventoryTripwireError('a production R2 request is never signed by a loopback signer')
    headers = signR2Request(p.credential, { host: p.endpoint.host, method: p.method, path, query: p.query, amzDate: amzDateOf(p.nowMs) })
  } else {
    // P2.3 WP-7 (F-2) — loopback: ONLY the target's own signer, handed the request shape (never the sealed credential)
    if (typeof p.loopbackSigner !== 'function') throw new InventoryTripwireError('a loopback test-double request is signed only by the signer its target supplies (a session credential never signs for loopback)')
    const role = p.credential && typeof p.credential === 'object' ? p.credential.role : undefined
    if (role !== 'list' && role !== 'publicHead' && role !== 'privateHead') throw new InventoryTripwireError('a loopback test-double request needs the role it is for')
    const out = p.loopbackSigner(Object.freeze({ role, bucket: p.bucket, host: p.endpoint.host, method: p.method, path, query: Object.freeze(p.query.map(([k, v]) => Object.freeze([k, v] as const))), amzDate: amzDateOf(p.nowMs) }))
    if (!out || typeof out !== 'object') throw new InventoryTripwireError('the loopback test-double signer returned no headers')
    headers = {}
    for (const [k, v] of Object.entries(out)) if (typeof v === 'string') headers[k] = v
  }
  // the headers stay a PLAIN record (fetch converts every own key, symbols included); the request object is redacted
  return redact({ url: `${p.endpoint.origin}${path}${search}`, headers })
}

async function readCapped(res: Response, max: number): Promise<string> {
  const declared = res.headers.get('content-length')
  if (declared !== null && Number(declared) > max) { await res.body?.cancel().catch(() => undefined); return badXml() }
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) { await reader.cancel().catch(() => undefined); return badXml() }
    chunks.push(value)
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } catch { return badXml() }
}

export function createR2S3MetadataSource(opts: {
  target: R2S3Target; session: R2Session; timeoutMs: number; fetchImpl?: typeof fetch; now?: () => number
  /** P2.3 WP-7 (F-2) — cancellation: nothing is sent once aborted, and an in-flight request is cancelled (CANCELLED, never retried). */
  signal?: AbortSignal
}): R2MetadataSource {
  if (!opts || !opts.target || typeof opts.target !== 'object') throw new InventoryTripwireError('an R2 target is required')
  const target: R2S3Target = snapshotR2Target(opts.target)                                          // W7-i: read before the locks narrow opts.target
  const kind: string = target.kind                                                // B-1: the ONE kind every lock and branch below uses
  if (kind === 'production') assertProductionActivated('The production R2 S3 client')
  if (kind === 'production') throw new AdapterNotApprovedError('The production R2 S3 client')
  if (kind !== 'loopback-double' && kind !== 'production') throw new InventoryTripwireError('unknown R2 target')
  const s = opts.session
  if (!s || typeof s !== 'object') throw new InventoryTripwireError('the R2 client needs an R2 session')
  let endpoint: R2Endpoint
  let doFetch: typeof fetch
  let loopbackSigner: R2LoopbackSigner | undefined
  if (kind === 'production' && target.kind === 'production') {
    // P2.3 WP-7 (F-2) — the production target never carries a loopback signer (it signs only through the sealed session)
    if ((target as unknown as Record<string, unknown>).sign !== undefined) throw new InventoryTripwireError('the production R2 client never takes a loopback signer')
    // P2.3 WP-7 (W7-i) — reachable only once BOTH locks above are lifted (WP-12). HTTPS to the pinned account endpoint,
    // through the installed network guard's OWN fetch (its R2 profile must be exactly this target); never an injected
    // fetch, never the loopback double; the session's credentials must be for exactly this account and these buckets.
    if (opts.fetchImpl !== undefined) throw new InventoryTripwireError('the production R2 client never accepts an injected fetch')
    endpoint = resolveR2ProductionEndpoint(target)
    const network: R2NetworkTarget = { environment: target.environment, accountId: target.accountId, privateBucket: target.privateBucket, publicBucket: target.publicBucket }
    const mismatch = r2SessionTargetMismatch(s, network)
    if (mismatch) throw new InventoryTripwireError(`the production R2 client is refused: ${mismatch}`)
    doFetch = productionR2Fetch(network)
  } else if (kind === 'loopback-double' && target.kind === 'loopback-double') {
    // P2.3 WP-7 (F-2) — a loopback test double MUST bring its own signer (refused before any endpoint, signature or fetch)
    if (typeof target.sign !== 'function') throw new InventoryTripwireError('a loopback test-double target needs its own signer (sign); a session credential never signs for loopback')
    loopbackSigner = target.sign
    endpoint = loopbackR2Endpoint(target.hostPort)
    doFetch = opts.fetchImpl ?? globalThis.fetch
  } else throw new InventoryTripwireError('unknown R2 target')
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > R2_CLIENT_LIMITS.maxTimeoutMs) throw new InventoryTripwireError(`the R2 timeout must be 1–${R2_CLIENT_LIMITS.maxTimeoutMs} ms`)
  const now = opts.now ?? Date.now

  /**
   * ONE request: the shape is checked against the CURRENT profile (no public HEAD before B is installed), the credential
   * is DERIVED from the verified purpose (list → A, public head → B, private head → C — the caller cannot choose), the
   * credential must have ≥ 30 s left — all before anything is signed or sent.
   */
  async function send(method: 'HEAD' | 'GET', bucket: string, key: string | undefined, query: Array<[string, string]>): Promise<{ res: Response; role: R2CredentialRole }> {
    if (opts.signal?.aborted) throw new R2RequestError('CANCELLED')                // F-2: nothing is formed or sent after cancellation
    const path = encodeS3Path(bucket, key)
    const search = query.length ? `?${query.map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`).join('&')}` : ''
    const profile: R2NetworkProfile = { accountId: s.accountId, privateBucket: s.privateBucket, publicBucket: s.publicBucket, privateKeys: s.privateKeys, publicHeadKeys: s.publicHeadKeys() }
    const shape = evaluateR2RequestShape(method, path, search.slice(1), profile)
    if (!shape.ok) throw new InventoryTripwireError(`R2 request refused: ${shape.reason}`)
    const role = R2_PURPOSE_ROLE[shape.purpose]
    s.assertCallable(role, now())                                                 // never send with a dying or absent credential
    const cred = s.credential(role)
    if (!cred || cred.role !== role || cred.bucket !== bucket) throw new InventoryTripwireError('R2 request refused: no credential for this operation')
    const req = buildR2SignedRequest({ endpoint, method, bucket, key, query, credential: cred, nowMs: now(), ...(loopbackSigner ? { loopbackSigner } : {}) })   // W7-i: signed afresh for EVERY attempt
    if (req.url !== `${endpoint.origin}${path}${search}`) throw new InventoryTripwireError('R2 request refused: the signed URL differs from the checked request')
    try {
      const signal = opts.signal ? AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), opts.signal]) : AbortSignal.timeout(opts.timeoutMs)
      return { res: await doFetch(req.url, { method, headers: req.headers, redirect: 'manual', signal }), role }
    } catch (e) {
      if (opts.signal?.aborted) throw new R2RequestError('CANCELLED')
      const name = (e as { name?: unknown })?.name
      throw new R2RequestError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE')
    }
  }
  async function failFor(res: Response, role: R2CredentialRole): Promise<never> {
    await res.body?.cancel().catch(() => undefined)
    const revoked = r2AuthFailureFor(res.status, role)
    if (revoked) { s.close(); throw revoked }                                     // W7-h: stage stop, never retried; L4: all credentials closed at once
    if (res.status >= 300 && res.status < 400) throw new R2RequestError('REDIRECT_REFUSED')   // W7-i: never followed, never retried
    if (res.status === 404) throw new R2RequestError('NOT_FOUND')
    throw new R2RequestError(res.status)                                          // 3xx (never followed), 429/5xx (transient), others
  }

  const source: R2MetadataSource = {
    bucketIdentity: () => ({
      kind: 'temporary-credentials', verified: true, privateBucket: s.privateBucket, publicBucket: s.publicBucket,
      principal: 'inventory-temporary-credential', allowedActions: [...R2_STAGE_ACTIONS], ttlSeconds: s.ttlSeconds,
    }),
    async head(side, key) {
      const { res, role } = await send('HEAD', side === 'private' ? s.privateBucket : s.publicBucket, key, [])
      if (res.status !== 200) return failFor(res, role)
      await res.body?.cancel().catch(() => undefined)
      const len = res.headers.get('content-length')
      if (len === null || !/^\d{1,15}$/.test(len)) throw new R2RequestError('INVALID_RESPONSE')
      return { key, size: Number(len), contentType: res.headers.get('content-type'), etag: res.headers.get('etag'), lastModified: null } satisfies R2HeadResult
    },
    async list(side, prefix, cursor, limit) {
      if (side !== 'public') throw new InventoryTripwireError('the private bucket is never listed')
      const maxKeys = Math.max(1, Math.min(Math.floor(limit), 1000))
      const query: Array<[string, string]> = [['list-type', '2'], ['encoding-type', 'url'], ['prefix', prefix], ['max-keys', String(maxKeys)]]
      if (cursor !== null) query.push(['continuation-token', cursor])
      const { res, role } = await send('GET', s.publicBucket, undefined, query)
      if (res.status !== 200) return failFor(res, role)
      let text: string
      try { text = await readCapped(res, MAX_LIST_RESPONSE_BYTES) } catch (e) {
        if (opts.signal?.aborted) throw new R2RequestError('CANCELLED')
        if (e instanceof R2RequestError) throw e
        const name = (e as { name?: unknown })?.name
        throw new R2RequestError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE')
      }
      return parseListObjectsV2(text, { bucket: s.publicBucket, prefix, maxKeys, encoding: 'url' })
    },
  }
  return readOnlySurface(source, 'r2S3MetadataSource')
}
