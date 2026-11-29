// P2.2A · Test-only: an INDEPENDENT SigV4 presigned-URL verifier and a fake object store that
// enforces the INTENDED write-once upload contract.
//
// What this is — and is not:
//   • `verifyPresignedPut` re-derives the AWS Signature V4 for a request from the spec, using only
//     node:crypto. It shares NO code with the SDK that signed the URL, so a URL it accepts for a set
//     of header values — and rejects when any one value changes — really does bind those values.
//   • `SignedPutStore` models what the bucket is EXPECTED to do with such a URL: verify the
//     signature against the headers actually sent, refuse `If-None-Match: *` when the key exists
//     (412), refuse a body whose length differs from the sent Content-Length. It is a model of the
//     contract. It proves NOTHING about Cloudflare R2, which must be verified on a real bucket.
//   • `browserFetch` models what a browser sends for `fetch(url, { method: 'PUT', body, headers })`:
//     the script's headers, `host` from the URL, and a Content-Length the browser DERIVES from the
//     body (a script-supplied Content-Length is a forbidden header and is dropped).
//
// Credentials here are dummies; every endpoint is under `.invalid`, so nothing can reach a network.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export const DUMMY_ACCESS_KEY_ID = 'AKIDTESTWRITEONCE'
export const DUMMY_SECRET = 'test-secret-not-a-real-credential'
export const DUMMY_BUCKET = 'test-private-bucket'
export const DUMMY_R2_CONFIG = {
  accountId: 'test-account', bucket: DUMMY_BUCKET, accessKeyId: DUMMY_ACCESS_KEY_ID, secretAccessKey: DUMMY_SECRET,
  publicUrl: '', publicBucket: '', endpoint: 'https://test-account.r2.cloudflarestorage.invalid',
}

// ─── Independent SigV4 verification ──────────────────────────────────────────

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest()

export type VerifyResult =
  | { ok: true; signedHeaders: string[] }
  | { ok: false; reason: 'MALFORMED' | 'EXPIRED' | 'MISSING_SIGNED_HEADER' | 'SIGNATURE_MISMATCH' }

/** `headers` = what is actually on the wire, any case. `host` is taken from the URL if absent. */
export function verifyPresignedRequest(input: { method: string; url: string; headers: Record<string, string>; secret: string; now?: Date }): VerifyResult {
  let u: URL
  try { u = new URL(input.url) } catch { return { ok: false, reason: 'MALFORMED' } }
  const q = u.searchParams
  const algorithm = q.get('X-Amz-Algorithm'), credential = q.get('X-Amz-Credential'), amzDate = q.get('X-Amz-Date')
  const expires = q.get('X-Amz-Expires'), signedHeaderList = q.get('X-Amz-SignedHeaders'), signature = q.get('X-Amz-Signature')
  if (algorithm !== 'AWS4-HMAC-SHA256' || !credential || !amzDate || !expires || !signedHeaderList || !signature) return { ok: false, reason: 'MALFORMED' }
  const [, shortDate, region, service, terminator] = credential.split('/')
  if (!shortDate || !region || !service || terminator !== 'aws4_request') return { ok: false, reason: 'MALFORMED' }

  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(amzDate)
  if (!m) return { ok: false, reason: 'MALFORMED' }
  const signedAt = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
  if ((input.now ?? new Date()).getTime() > signedAt + Number(expires) * 1000) return { ok: false, reason: 'EXPIRED' }

  const sent: Record<string, string> = { host: u.host }
  for (const [k, v] of Object.entries(input.headers)) sent[k.toLowerCase()] = v
  const names = signedHeaderList.split(';')
  for (const n of names) if (sent[n] === undefined) return { ok: false, reason: 'MISSING_SIGNED_HEADER' }

  const pairs = [...q.entries()].filter(([k]) => k !== 'X-Amz-Signature').map(([k, v]) => [enc(k), enc(v)] as const)
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
  const canonicalQuery = pairs.map(([k, v]) => `${k}=${v}`).join('&')
  const canonicalHeaders = names.map(n => `${n}:${sent[n].trim().replace(/\s+/g, ' ')}\n`).join('')
  const payloadHash = q.get('X-Amz-Content-Sha256') ?? 'UNSIGNED-PAYLOAD'
  const canonicalRequest = [input.method.toUpperCase(), u.pathname, canonicalQuery, canonicalHeaders, signedHeaderList, payloadHash].join('\n')

  const scope = `${shortDate}/${region}/${service}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  let key = hmac(`AWS4${input.secret}`, shortDate)
  for (const part of [region, service, 'aws4_request']) key = hmac(key, part)
  const expected = createHmac('sha256', key).update(stringToSign, 'utf8').digest()
  const given = Buffer.from(signature, 'hex')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'SIGNATURE_MISMATCH' }
  return { ok: true, signedHeaders: names }
}

// ─── The intended store contract ─────────────────────────────────────────────

export interface StoredObject { bytes: Uint8Array; contentType: string; etag: string }

export class SignedPutStore {
  readonly objects = new Map<string, StoredObject>()
  readonly log: Array<{ key: string; status: number; reason?: string }> = []
  constructor(private readonly secret = DUMMY_SECRET, private readonly bucket = DUMMY_BUCKET, private readonly now: () => Date = () => new Date()) {}

  /** Object key from a path-style (`/bucket/key`) or virtual-hosted (`bucket.host/key`) URL. */
  keyOf(url: string): string {
    const u = new URL(url)
    const path = decodeURIComponent(u.pathname)
    return path.startsWith(`/${this.bucket}/`) ? path.slice(this.bucket.length + 2) : path.replace(/^\//, '')
  }

  put(url: string, headers: Record<string, string>, body: Uint8Array): { status: number; reason?: string } {
    const key = this.keyOf(url)
    const h: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v
    const done = (status: number, reason?: string) => { this.log.push({ key, status, reason }); return { status, reason } }

    const v = verifyPresignedRequest({ method: 'PUT', url, headers: h, secret: this.secret, now: this.now() })
    if (!v.ok) return done(403, v.reason)
    if (h['content-length'] !== undefined && Number(h['content-length']) !== body.byteLength) return done(400, 'BODY_LENGTH_MISMATCH')
    if (h['if-none-match'] === '*' && this.objects.has(key)) return done(412, 'PRECONDITION_FAILED')
    if (h['if-none-match'] !== undefined && h['if-none-match'] !== '*') return done(501, 'UNSUPPORTED_CONDITION')

    this.objects.set(key, { bytes: body.slice(), contentType: h['content-type'] ?? 'application/octet-stream', etag: createHash('md5').update(body).digest('hex') })
    return done(200)
  }

  delete(key: string): void { this.objects.delete(key) }
}

/**
 * A `fetch` that behaves like a browser PUT against `store`: script headers (minus forbidden ones),
 * `host` from the URL, and Content-Length DERIVED from the body. Records what was sent.
 */
export function browserFetch(store: SignedPutStore, sent: Array<{ url: string; headers: Record<string, string> }> = []) {
  const FORBIDDEN = new Set(['content-length', 'host', 'connection', 'expect', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'keep-alive'])
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const raw = new Headers(init?.headers)
    const headers: Record<string, string> = {}
    raw.forEach((value, name) => { if (!FORBIDDEN.has(name)) headers[name] = value })
    const body = init?.body instanceof Blob ? new Uint8Array(await init.body.arrayBuffer()) : new Uint8Array(0)
    sent.push({ url: String(url), headers: { ...headers } })
    const { status } = store.put(String(url), { ...headers, 'content-length': String(body.byteLength) }, body)
    return new Response(null, { status })
  }
}
