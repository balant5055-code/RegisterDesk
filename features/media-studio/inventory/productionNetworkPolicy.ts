// P2.3 WP-3 — the PRODUCTION network policy enforced by the network guard (inventoryGuards.ts). Pure: no I/O.
//
// Derived from — never widening — the O-4 policy (productionAccessPolicy.ts, unchanged): exactly its three hosts, each
// limited to its purpose rows. A request passes ONLY if ALL hold:
//   • https: on port 443; no user info, no fragment; the RAW authority is exactly an approved lowercase host (so an
//     uppercase, trailing-dot, IP-literal, regional / mtls / private / restricted variant never matches);
//   • the RAW path equals the normalized path (no dot segments) and matches a purpose row, with the project (and, for
//     Firestore, the database) PINNED to the profile;
//   • the method matches the row; only a document GET may carry a query, and only mask.fieldPaths (≥ 1);
//   • `redirect: 'manual'` and an AbortSignal are present (never followed, always bounded);
//   • a Google bearer token (ya29.…) goes only to a Google host (confinement; no R2 or other host is approved here).
// Connection-level rules: TLS only to an approved host on 443 with servername === host; every address the connection
// resolves to must be PUBLIC (isPublicAddress — loopback, link-local/metadata, private, CGNAT, documentation,
// benchmarking, multicast, reserved, ULA, NAT64, 6to4, Teredo and IPv4-mapped non-public are refused).
// R2 hosts are NOT among the Google purpose rows above: WP-7 (W7-i) defines their own purpose block in r2NetworkPolicy.ts,
// and this guard admits them only through that block AND only once production is activated (assertProductionActivated).

import { isIP as importedIsIP } from 'node:net'
import { INVENTORY_FIRESTORE_HOSTS, INVENTORY_FIRESTORE_HOST_PURPOSES } from './extraction/production/productionAccessPolicy'
import {
  checkR2TlsTarget as importedCheckR2TlsTarget, evaluateR2NetworkRequest as importedEvaluateR2NetworkRequest, isAws4Authorization as importedIsAws4Authorization,
  isR2SigV4Authorization as importedIsR2SigV4Authorization, r2NetworkHost as importedR2NetworkHost, validateR2NetworkTarget as importedValidateR2NetworkTarget, type R2NetworkTarget,
} from './r2NetworkPolicy'
import { assertProductionActivated as importedAssertProductionActivated } from './productionActivation'

// P2.3 WP-7 (M-1) — the functions this policy calls per request, captured ONCE at module load: a later reassignment of
// an exported binding (jiti reads `module.fn` at call time) can never replace a verdict or the activation check.
const isIP = importedIsIP
const checkR2TlsTarget = importedCheckR2TlsTarget
const evaluateR2NetworkRequest = importedEvaluateR2NetworkRequest
const isAws4Authorization = importedIsAws4Authorization
const isR2SigV4Authorization = importedIsR2SigV4Authorization
const r2NetworkHost = importedR2NetworkHost
const validateR2NetworkTarget = importedValidateR2NetworkTarget
const assertProductionActivated = importedAssertProductionActivated

/**
 * P2.3 WP-7 (M-2) — R2 traffic needs the ONE activation policy (productionActivation.ts), read afresh on every call:
 * null while activated, otherwise the refusal. No parameter, flag or variable can stand in for it.
 */
function r2ActivationRefusal(): string | null {
  try { assertProductionActivated('Production R2 access'); return null } catch (e) { return e instanceof Error ? e.message : 'Production R2 access is not activated' }
}

/** P2.3 WP-7 (W7-i, M-1) — exactly ONE bearer token (no list, no second credential appended by header merging). */
const SINGLE_BEARER = /^\s*bearer\s+[^\s,]+\s*$/i

export interface ProductionNetworkTarget {
  projectId: string; databaseId: string
  /** P2.3 WP-7 (W7-i) — the ONE R2 account and its two buckets (r2NetworkPolicy.ts); absent ⇒ no R2 host at all. */
  r2?: R2NetworkTarget
}
export interface GuardedRequest {
  url: string
  method: string
  /** The fetch `redirect` mode as supplied. */
  redirect: unknown
  hasSignal: boolean
  /** The Authorization header value, if any (never echoed). */
  authorization: string | null
  /** P2.3 WP-7 (W7-i) — whether an x-amz-security-token header is present (never its value). */
  hasAmzSecurityToken?: boolean
  /** P2.3 WP-7 (W7-i) — whether a request body is present (an R2 request never has one). */
  hasBody?: boolean
  /**
   * P2.3 WP-7 (W7-i, M-1 / L-2) — every request header NAME, lower-cased, duplicates kept (never a value); null when the
   * headers cannot be read as a plain record, an array of pairs or a Headers instance. The guard always supplies it.
   */
  headerNames?: readonly string[] | null
  /** P2.3 WP-7 (W7-i, L-2) — the x-amz-content-sha256 value, if any (a payload hash, not a credential). */
  amzContentSha256?: string | null
}
export type RequestVerdict = { ok: true; host: string; purpose: string } | { ok: false; reason: string }

const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
const DATABASE = /^(\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/
/** A document id path segment (as encodeURIComponent produces it); decoded, it may not contain "/" or be a dot segment. */
const ID_SEGMENT = /^[A-Za-z0-9._~%!$&'()*+,;=:@-]{1,1500}$/

export function validateNetworkTarget(t: ProductionNetworkTarget): string | null {
  if (!t || typeof t.projectId !== 'string' || !PROJECT.test(t.projectId) || t.projectId.startsWith('demo-')) return 'the production network profile needs an explicit, real project id'
  if (typeof t.databaseId !== 'string' || !DATABASE.test(t.databaseId)) return 'the production network profile needs an explicit database id'
  if (t.r2 !== undefined) { const r2 = validateR2NetworkTarget(t.r2); if (r2) return r2 }
  return null
}

type Row = { host: string; method: 'GET' | 'POST'; purpose: string; path: (t: ProductionNetworkTarget, p: string) => boolean; query: 'none' | 'mask' }
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const dbRoot = (t: ProductionNetworkTarget) => `/v1/projects/${t.projectId}/databases/${t.databaseId}`

const ROWS: readonly Row[] = Object.freeze([
  { host: 'firestore.googleapis.com', method: 'GET', purpose: 'database metadata', query: 'none', path: (t, p) => p === dbRoot(t) },
  {
    host: 'firestore.googleapis.com', method: 'GET', purpose: 'document get (masked)', query: 'mask',
    path: (t, p) => {
      const m = new RegExp(`^${esc(dbRoot(t))}/documents/(events|system|mediaSettings)/([^/]+)$`).exec(p)
      if (!m || !ID_SEGMENT.test(m[2])) return false
      let id: string
      try { id = decodeURIComponent(m[2]) } catch { return false }
      return id !== '' && id !== '.' && id !== '..' && !id.includes('/')
    },
  },
  { host: 'firestore.googleapis.com', method: 'POST', purpose: 'runQuery', query: 'none', path: (t, p) => p === `${dbRoot(t)}/documents:runQuery` },
  { host: 'firestore.googleapis.com', method: 'POST', purpose: 'runAggregationQuery', query: 'none', path: (t, p) => p === `${dbRoot(t)}/documents:runAggregationQuery` },
  { host: 'oauth2.googleapis.com', method: 'POST', purpose: 'tokeninfo', query: 'none', path: (_t, p) => p === '/tokeninfo' },
  { host: 'cloudresourcemanager.googleapis.com', method: 'POST', purpose: 'testIamPermissions', query: 'none', path: (t, p) => p === `/v1/projects/${t.projectId}:testIamPermissions` },
])

/** The approved hosts — EXACTLY the O-4 hosts (checked at load: the guard never widens O-4). */
export const PRODUCTION_NETWORK_HOSTS: readonly string[] = Object.freeze([...new Set(ROWS.map(r => r.host))])
{
  const o4 = [...INVENTORY_FIRESTORE_HOSTS].sort().join()
  if ([...PRODUCTION_NETWORK_HOSTS].sort().join() !== o4) throw new Error('the production network policy does not match the O-4 host policy')
  for (const h of PRODUCTION_NETWORK_HOSTS) if (!(h in INVENTORY_FIRESTORE_HOST_PURPOSES)) throw new Error('a production network host has no O-4 purpose')
}
/** Hosts a Google bearer token may be sent to (token confinement). */
const GOOGLE_HOSTS = new Set(PRODUCTION_NETWORK_HOSTS)
const isGoogleBearer = (auth: string | null) => typeof auth === 'string' && /^\s*bearer\s+ya29\./i.test(auth)

const refuse = (reason: string): RequestVerdict => ({ ok: false, reason })

export function evaluateProductionRequest(req: GuardedRequest, target: ProductionNetworkTarget): RequestVerdict {
  const bad = validateNetworkTarget(target)
  if (bad) return refuse(bad)
  if (typeof req?.url !== 'string') return refuse('the request URL is missing')
  const raw = /^https:\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(req.url)
  if (!raw) return refuse('only https: requests are permitted')
  let u: URL
  try { u = new URL(req.url) } catch { return refuse('the request URL is malformed') }
  if (u.protocol !== 'https:') return refuse('only https: requests are permitted')
  if (u.username || u.password || raw[1].includes('@')) return refuse('credentials in the URL are refused')
  if (raw[4] !== undefined) return refuse('a URL fragment is refused')
  if (u.port !== '' && u.port !== '443') return refuse('only port 443 is permitted')
  // token confinement first: a Google token aimed at ANY non-Google host is refused as such (R2 hosts included — they
  // carry R2 SigV4 credentials only, through the WP-7 block below)
  if (isGoogleBearer(req.authorization) && !GOOGLE_HOSTS.has(u.hostname)) return refuse('a Google access token may be sent only to an approved Google host')
  // P2.3 WP-7 (W7-i, M-1) — no credential ambiguity, whatever shape the headers take: at most ONE Authorization header
  // (any case) and one session token, and the Authorization value is exactly ONE credential (a single bearer token or a
  // single R2 SigV4 value) — never two values merged into one header on the way out
  if (req.headerNames === null) return refuse('the request headers must be a plain record, an array of pairs or a Headers instance')
  const named = (n: string) => (req.headerNames ?? []).filter(h => h === n).length
  if (named('authorization') > 1) return refuse('duplicate Authorization headers are refused (one credential per request)')
  if (named('x-amz-security-token') > 1) return refuse('duplicate session-token headers are refused')
  if (typeof req.authorization === 'string' && !SINGLE_BEARER.test(req.authorization) && !isR2SigV4Authorization(req.authorization)) return refuse('the Authorization header must carry exactly one credential')
  // P2.3 WP-7 (W7-i) — the reverse confinement: an R2 SigV4 signature or session token goes ONLY to the pinned R2 host
  const r2Host = target.r2 ? r2NetworkHost(target.r2.accountId) : null
  const amzHeader = (req.headerNames ?? []).some(h => h.startsWith('x-amz-'))
  if ((isAws4Authorization(req.authorization) || req.hasAmzSecurityToken === true || amzHeader) && u.hostname !== r2Host) return refuse('an R2 credential (AWS4 signature or session token) may be sent only to the approved R2 host')
  const authority = raw[1]
  if (authority !== u.hostname && authority !== `${u.hostname}:443`) return refuse('the host must be written exactly (lowercase, no trailing dot)')
  // P2.3 WP-7 (W7-i) — the pinned R2 host has its OWN, separate rules (r2NetworkPolicy.ts); never the Google rows
  if (r2Host !== null && u.hostname === r2Host) {
    const r2Verdict = evaluateR2NetworkRequest({
      url: req.url, method: typeof req.method === 'string' ? req.method : '', redirect: req.redirect, hasSignal: req.hasSignal,
      authorization: req.authorization, hasSecurityToken: req.hasAmzSecurityToken === true, hasBody: req.hasBody !== false,
      headerNames: req.headerNames ?? [], contentSha256: req.amzContentSha256 ?? null,
    }, target.r2!)
    if (!r2Verdict.ok) return r2Verdict
    // P2.3 WP-7 (M-2) — every R2 rule passed; the request still goes nowhere unless production is activated
    const locked = r2ActivationRefusal()
    return locked === null ? r2Verdict : refuse(locked)
  }
  if (!GOOGLE_HOSTS.has(u.hostname)) return refuse('the host is not on the approved production host list')
  if (isIP(u.hostname)) return refuse('an IP literal host is refused')
  if (raw[2] !== u.pathname) return refuse('the path must not contain dot segments or need normalization')

  const method = typeof req.method === 'string' ? req.method.toUpperCase() : ''
  if (req.redirect !== 'manual') return refuse("redirects must be disabled (redirect: 'manual')")
  if (req.hasSignal !== true) return refuse('every production request must carry an AbortSignal (timeout)')

  const row = ROWS.find(r => r.host === u.hostname && r.method === method && r.path(target, u.pathname))
  if (!row) return refuse('the method and path are not an approved request for this host, project and database')
  const params = raw[3] === undefined ? [] : raw[3].slice(1).split('&')
  if (row.query === 'none' && raw[3] !== undefined) return refuse('this request must not carry a query')
  if (row.query === 'mask' && (params.length === 0 || !params.every(p => /^mask\.fieldPaths=[A-Za-z0-9_.%]+$/.test(p)))) return refuse('a document read must carry only mask.fieldPaths parameters')
  return { ok: true, host: row.host, purpose: row.purpose }
}

/** TLS: only an approved host on 443, and the server name presented must be that host. */
export function checkTlsTarget(o: { host?: unknown; servername?: unknown; port?: unknown }, target?: ProductionNetworkTarget | null): string | null {
  const host = typeof o.host === 'string' ? o.host : ''
  if (target?.r2 && host === r2NetworkHost(target.r2.accountId)) return checkR2TlsTarget(o as Record<string, unknown>, target.r2) ?? r2ActivationRefusal()   // P2.3 WP-7 (W7-i)
  if (!GOOGLE_HOSTS.has(host)) return 'TLS to a host outside the approved production list is refused'
  if (Number(o.port) !== 443) return 'TLS is permitted on port 443 only'
  if (o.servername !== host) return 'the TLS server name must equal the approved host'
  return null
}

// ─── public-address check (IPv4 + IPv6) ────────────────────────────────────────

const v4 = (ip: string): number[] | null => {
  const p = ip.split('.')
  if (p.length !== 4 || !p.every(x => /^\d{1,3}$/.test(x) && Number(x) <= 255)) return null
  return p.map(Number)
}
const inV4 = (a: number[], base: string, bits: number) => {
  const b = v4(base)!
  const n = (x: number[]) => ((x[0] << 24) >>> 0) + (x[1] << 16) + (x[2] << 8) + x[3]
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0
  return ((n(a) & mask) >>> 0) === ((n(b) & mask) >>> 0)
}
const V4_NON_PUBLIC: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]
function v4Public(a: number[]): boolean { return !V4_NON_PUBLIC.some(([b, bits]) => inV4(a, b, bits)) }

/** Eight 16-bit groups, or null. Handles "::" compression and an embedded dotted IPv4 tail. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase()
  if (s.includes('%')) return null                                              // zone ids are never public
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s)
  if (tail) { const a = v4(tail[1]); if (!a) return null; s = s.slice(0, -tail[1].length) + `${((a[0] << 8) | a[1]).toString(16)}:${((a[2] << 8) | a[3]).toString(16)}` }
  const parts = s.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : []
  const rest = parts.length === 2 && parts[1] ? parts[1].split(':') : []
  const fill = parts.length === 2 ? 8 - head.length - rest.length : 0
  if (fill < 0 || (parts.length === 1 && head.length !== 8)) return null
  const all = [...head, ...Array(fill).fill('0'), ...rest]
  if (all.length !== 8 || !all.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null
  return all.map(g => parseInt(g, 16))
}
function v6Public(g: number[]): boolean {
  const zeroUpTo = (n: number) => g.slice(0, n).every(x => x === 0)
  if (g.every(x => x === 0)) return false                                       // ::
  if (zeroUpTo(7) && g[7] === 1) return false                                   // ::1
  if (zeroUpTo(5) && g[5] === 0xffff) return v4Public([g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255])   // IPv4-mapped
  if (zeroUpTo(6)) return false                                                 // IPv4-compatible (deprecated)
  if (g[0] === 0x64 && g[1] === 0xff9b) return false                            // NAT64 64:ff9b::/96 (+ local-use /48)
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false    // discard 100::/64
  if (g[0] === 0x2001 && g[1] < 0x200) return false                             // 2001::/23 IETF special (incl. Teredo)
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false                           // documentation
  if (g[0] === 0x2002) return false                                             // 6to4
  if (g[0] === 0x3fff && g[1] < 0x1000) return false                            // documentation 3fff::/20
  if ((g[0] & 0xfe00) === 0xfc00) return false                                  // ULA fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return false                                  // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return false                                  // site-local fec0::/10
  if ((g[0] & 0xff00) === 0xff00) return false                                  // multicast
  return (g[0] & 0xe000) === 0x2000                                             // only global unicast 2000::/3
}

/** True only for a globally routable public address. Anything unparseable is NOT public. */
export function isPublicAddress(ip: unknown): boolean {
  if (typeof ip !== 'string') return false
  const fam = isIP(ip)
  if (fam === 4) { const a = v4(ip); return !!a && v4Public(a) }
  if (fam === 6) { const g = v6Groups(ip); return !!g && v6Public(g) }
  return false
}
