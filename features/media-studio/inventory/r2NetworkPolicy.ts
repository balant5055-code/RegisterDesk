// P2.3 WP-7 (W7-i) — the R2 network policy enforced by the WP-3 network guard. Pure, and free of imports ON PURPOSE:
// the guard (inventoryGuards.ts → productionNetworkPolicy.ts) loads before anything else, through relative imports only.
//
// ONE R2 host per process, pinned in the guard profile BEFORE any credential is prompted (CLI --r2-account):
//   https://<accountId>.r2.cloudflarestorage.com on port 443 — the default-jurisdiction S3 endpoint, the same endpoint
//   the application's storage provider uses for these buckets (platform-storage cloudflare-r2/config.ts r2Endpoint).
//   A jurisdiction (.eu / .fedramp), virtual-hosted, r2.dev, custom-domain, IP, user-info, trailing-dot, uppercase or
//   other-port form never matches. The host is SEPARATE from the Google host list (that list and its O-4 check are
//   unchanged).
// A request to that host passes ONLY if ALL hold. This is STRUCTURE; the S3 client additionally enforces the EXACT key
// sets of each credential (r2AccessPolicy.evaluateR2RequestShape) and Cloudflare enforces each token's own scope:
//   • path-style, canonical: HEAD /<private|public bucket>/events/… (no query; every key segment unescaped
//     [A-Za-z0-9._-]) or GET /<public bucket> with exactly list-type=2, encoding-type=url, prefix ('' or one event's
//     rendition folder), max-keys 1–1000 and an optional continuation-token — nothing else, nothing repeated;
//   • no body; redirect: 'manual'; an AbortSignal;
//   • Authorization is AWS4-HMAC-SHA256 with the auto/s3 scope and exactly host;x-amz-content-sha256;x-amz-date;
//     x-amz-security-token signed, and the session-token header is present (temporary credentials only).
// Credential confinement (productionNetworkPolicy.ts): a Google token never goes to the R2 host, and an AWS4
// signature or an x-amz-security-token never goes anywhere else.
// TLS: that host on 443 only, servername === host, certificate verification never disabled, trust store, identity
// check or client certificate never replaced. DNS: the guard's connection-scoped lookup (public addresses only).

export type R2NetworkEnvironment = 'production' | 'rehearsal'
/** The R2 part of the production guard profile: the ONE account and the TWO buckets this process may reach. */
export interface R2NetworkTarget { environment: R2NetworkEnvironment; accountId: string; privateBucket: string; publicBucket: string }

/** The production buckets (must equal r2AccessPolicy.PRODUCTION_R2_BUCKETS — checked there at load). */
export const R2_NETWORK_PRODUCTION_BUCKETS = Object.freeze({ private: 'registerdesk-assets', public: 'registerdesk-public' })
export const R2_S3_HOST_SUFFIX = '.r2.cloudflarestorage.com'

const ACCOUNT = /^[0-9a-f]{32}$/
const BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/
const TARGET_FIELDS = 'accountId,environment,privateBucket,publicBucket'

/** The exact S3 API host of an account (default jurisdiction, path-style). */
export const r2NetworkHost = (accountId: string): string => `${accountId}${R2_S3_HOST_SUFFIX}`

/** Refusal reason for an R2 network target (null = acceptable). Names conditions only — never a value. */
export function validateR2NetworkTarget(t: unknown): string | null {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return 'the R2 network target is malformed'
  const o = t as Record<string, unknown>
  if (Object.keys(o).sort().join() !== TARGET_FIELDS) return 'the R2 network target must state exactly its environment, account and two buckets'
  if (o.environment !== 'production' && o.environment !== 'rehearsal') return 'the R2 environment must be production or rehearsal'
  if (typeof o.accountId !== 'string' || !ACCOUNT.test(o.accountId)) return 'the R2 account id must be exactly 32 lowercase hexadecimal characters'
  if (typeof o.privateBucket !== 'string' || !BUCKET.test(o.privateBucket)) return 'the R2 private bucket name is not valid'
  if (typeof o.publicBucket !== 'string' || !BUCKET.test(o.publicBucket)) return 'the R2 public bucket name is not valid'
  if (o.privateBucket === o.publicBucket) return 'the R2 private and public buckets must differ'
  const prod = R2_NETWORK_PRODUCTION_BUCKETS
  if (o.environment === 'production' && (o.privateBucket !== prod.private || o.publicBucket !== prod.public)) return 'production must use exactly the production private and public buckets'
  if (o.environment === 'rehearsal' && [prod.private, prod.public].some(b => b === o.privateBucket || b === o.publicBucket)) return 'a rehearsal must never use a production bucket'
  return null
}

/**
 * The R2 network target from the CLI flags (owner-supplied; nothing inferred, nothing defaulted except the production
 * bucket names). Production: --r2-account only (the bucket flags are refused). Rehearsal: --r2-account and BOTH bucket
 * flags (its own non-production buckets).
 */
export function r2NetworkTargetFromFlags(f: { environment: string; account?: string; privateBucket?: string; publicBucket?: string }): { ok: true; target: R2NetworkTarget } | { ok: false; error: string } {
  if (f.environment !== 'production' && f.environment !== 'rehearsal') return { ok: false, error: 'the R2 environment must be production or rehearsal' }
  if (f.account === undefined) return { ok: false, error: '--r2-account is required for a full extraction (the R2 account id — not a secret; nothing is inferred)' }
  let privateBucket: string, publicBucket: string
  if (f.environment === 'production') {
    if (f.privateBucket !== undefined || f.publicBucket !== undefined) return { ok: false, error: 'production uses exactly the production buckets: --r2-private-bucket and --r2-public-bucket are refused' }
    privateBucket = R2_NETWORK_PRODUCTION_BUCKETS.private
    publicBucket = R2_NETWORK_PRODUCTION_BUCKETS.public
  } else {
    if (f.privateBucket === undefined || f.publicBucket === undefined) return { ok: false, error: 'a rehearsal needs --r2-private-bucket and --r2-public-bucket (its own non-production buckets)' }
    privateBucket = f.privateBucket
    publicBucket = f.publicBucket
  }
  const target: R2NetworkTarget = { environment: f.environment, accountId: f.account, privateBucket, publicBucket }
  const bad = validateR2NetworkTarget(target)
  return bad ? { ok: false, error: bad } : { ok: true, target }
}

/** True for any AWS SigV4 Authorization value (never echoed). */
export const isAws4Authorization = (a: unknown): boolean => typeof a === 'string' && /^\s*aws4-hmac-sha256\b/i.test(a)

export interface R2GuardedRequest {
  url: string
  method: string
  redirect: unknown
  hasSignal: boolean
  /** The Authorization header value, if any (never echoed). */
  authorization: string | null
  /** Whether an x-amz-security-token header is present (never its value). */
  hasSecurityToken: boolean
  /** Whether a request body is present. */
  hasBody: boolean
  /** P2.3 WP-7 (W7-i, L-2) — every request header NAME, lower-cased, duplicates kept (never a value). */
  headerNames: readonly string[]
  /** P2.3 WP-7 (W7-i, L-2) — the x-amz-content-sha256 value (a payload hash, not a credential). */
  contentSha256: string | null
}

/** P2.3 WP-7 (W7-i, L-2) — EXACTLY the headers an R2 request carries (the S3 client's four signed headers), once each. */
export const R2_REQUEST_HEADER_NAMES = Object.freeze(['authorization', 'x-amz-content-sha256', 'x-amz-date', 'x-amz-security-token'] as const)
/** SHA-256 of the empty payload: the only payload hash an R2 HEAD / ListObjectsV2 request may state (never UNSIGNED-PAYLOAD). */
export const R2_EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
export type R2NetworkVerdict = { ok: true; host: string; purpose: 'r2 list' | 'r2 head' } | { ok: false; reason: string }

const SLUG = '[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?'
const KEY_SEGMENT = /^[A-Za-z0-9._-]{1,255}$/
const LIST_PREFIX = new RegExp(`^events/${SLUG}/[a-z]+(?:/[a-z]+)*/$`)
const LIST_KEYS = new Set(['list-type', 'encoding-type', 'prefix', 'max-keys', 'continuation-token'])
const SIGV4 = /^AWS4-HMAC-SHA256 Credential=[A-Za-z0-9]{16,128}\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/
/** P2.3 WP-7 (W7-i, M-1) — exactly ONE R2 SigV4 Authorization value (a merged or mixed value never matches). */
export const isR2SigV4Authorization = (a: unknown): boolean => typeof a === 'string' && SIGV4.test(a)

/** One request to the pinned R2 host (see the header). Self-contained: every URL rule is checked again here. */
export function evaluateR2NetworkRequest(req: R2GuardedRequest, t: R2NetworkTarget): R2NetworkVerdict {
  const no = (reason: string): R2NetworkVerdict => ({ ok: false, reason })
  const bad = validateR2NetworkTarget(t)
  if (bad) return no(bad)
  if (!req || typeof req.url !== 'string') return no('the request URL is missing')
  const raw = /^https:\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(req.url)
  if (!raw) return no('only https: requests are permitted to R2')
  const host = r2NetworkHost(t.accountId)
  if (raw[1] !== host && raw[1] !== `${host}:443`) return no('the R2 host must be exactly the approved account endpoint on port 443')
  if (raw[4] !== undefined) return no('a URL fragment is refused')
  let u: URL
  try { u = new URL(req.url) } catch { return no('the request URL is malformed') }
  if (u.protocol !== 'https:' || u.hostname !== host || (u.port !== '' && u.port !== '443') || u.username || u.password) return no('the R2 host must be exactly the approved account endpoint on port 443')
  if (raw[2] !== u.pathname) return no('the R2 path must not contain dot segments or need normalization')
  if (req.redirect !== 'manual') return no("redirects must be disabled (redirect: 'manual')")
  if (req.hasSignal !== true) return no('every R2 request must carry an AbortSignal (timeout)')
  if (req.hasBody !== false) return no('an R2 request never carries a body')
  if (typeof req.authorization !== 'string' || !SIGV4.test(req.authorization)) return no('an R2 request must be signed with SigV4 (AWS4-HMAC-SHA256, auto/s3 scope, exactly the four signed headers)')
  if (req.hasSecurityToken !== true) return no('an R2 request must carry its temporary-credential session token')
  // P2.3 WP-7 (W7-i, L-2) — the header ALLOW-LIST: exactly the four signed headers, each once; the empty-payload hash only
  const names = Array.isArray(req.headerNames) ? [...req.headerNames].sort() : null
  if (!names || names.join() !== [...R2_REQUEST_HEADER_NAMES].join()) return no('an R2 request carries exactly the four signed headers, each once (no other, repeated or missing header)')
  if (req.contentSha256 !== R2_EMPTY_PAYLOAD_SHA256) return no('an R2 request must state the empty-payload hash (x-amz-content-sha256)')
  const path = raw[2]
  if (req.method === 'HEAD') {
    if (raw[3] !== undefined) return no('an R2 HEAD carries no query')
    const m = /^\/([^/]+)\/(.+)$/.exec(path)
    if (!m || (m[1] !== t.privateBucket && m[1] !== t.publicBucket)) return no('the R2 HEAD names another bucket')
    const segs = m[2].split('/')
    if (m[2].length > 1024 || segs.length < 2 || segs[0] !== 'events' || !segs.every(s => KEY_SEGMENT.test(s) && s !== '.' && s !== '..')) return no('the R2 HEAD key is not a canonical, unescaped photo object key')
    return { ok: true, host, purpose: 'r2 head' }
  }
  if (req.method === 'GET') {
    if (path !== `/${t.publicBucket}`) return no('only the public bucket may be listed (a GET never names an object)')
    const seen = new Map<string, string>()
    for (const p of raw[3] === undefined ? [] : raw[3].slice(1).split('&')) {
      const i = p.indexOf('=')
      if (i < 1) return no('the listing query is malformed')
      const k = p.slice(0, i)
      if (!LIST_KEYS.has(k) || seen.has(k)) return no('the listing carries an unapproved or repeated parameter')
      seen.set(k, p.slice(i + 1))
    }
    if (seen.get('list-type') !== '2') return no('only ListObjectsV2 (list-type=2) is permitted')
    if (seen.get('encoding-type') !== 'url') return no('a listing must request URL-encoded keys (encoding-type=url)')
    const mk = seen.get('max-keys')
    if (mk === undefined || !/^[1-9]\d{0,3}$/.test(mk) || Number(mk) > 1000) return no('max-keys must be 1–1000')
    const prefix = seen.get('prefix')
    if (prefix === undefined || !/^(?:[A-Za-z0-9._-]|%2F)*$/.test(prefix)) return no('a listing must state a canonical prefix')
    const decoded = prefix.replace(/%2F/g, '/')
    if (decoded !== '' && !LIST_PREFIX.test(decoded)) return no('the listing prefix is not a per-event rendition folder')
    const tok = seen.get('continuation-token')
    if (tok !== undefined && !/^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,3072}$/.test(tok)) return no('the continuation token is malformed')
    return { ok: true, host, purpose: 'r2 list' }
  }
  return no('only HEAD and ListObjectsV2 (GET on the public bucket) are permitted to R2')
}

/** TLS to R2: the pinned host on 443, servername === host, and no weakened or replaced verification. */
export function checkR2TlsTarget(o: Record<string, unknown>, t: R2NetworkTarget): string | null {
  const host = r2NetworkHost(t.accountId)
  if (o.host !== host) return 'TLS to a host outside the approved production list is refused'
  if (Number(o.port) !== 443) return 'TLS is permitted on port 443 only'
  if (o.servername !== host) return 'the TLS server name must equal the approved host'
  if (o.rejectUnauthorized === false) return 'R2 certificate verification may never be disabled'
  for (const k of ['ca', 'checkServerIdentity', 'secureContext', 'pfx', 'cert', 'key']) if (o[k] !== undefined) return 'the R2 TLS connection may not replace its trust store, identity check or client certificate'
  return null
}
