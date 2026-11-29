// P2.3 WP-2 — identity EVIDENCE: token information and granted permissions (plan §4.1 checks 1–2).
//
//   tokeninfo          POST https://oauth2.googleapis.com/tokeninfo                                   (form body)
//   testIamPermissions POST https://cloudresourcemanager.googleapis.com/v1/projects/{p}:testIamPermissions
//
// The token goes in the tokeninfo FORM BODY (never a URL) and in the Authorization header of testIamPermissions
// only. Pure verifiers enforce the approved limits (W2-d lifetime/skew, W2-e scopes) and the exact question set
// (O-4 TESTED_PERMISSIONS); the permission VERDICT itself is O-4's evaluateGrantedPermissions (via the contract).
//
// STATUS: the PRODUCTION target is REFUSED (AdapterNotApprovedError) at construction — no evidence request can be
// sent in WP-2. The only executable target is a LOOPBACK test double (an injected transport in tests), which keeps
// the exact paths and rewrites only scheme + host. Each purpose is pinned to its O-4 policy host.
// Transport: `redirect: 'manual'` (every 3xx refused), a cancelling timeout, a 64 KiB body cap, generic errors that
// never contain the token, a URL or a response body.

import { InventoryTripwireError, parseLoopbackHost } from '../../inventoryGuards'
import { AdapterNotApprovedError } from './firestoreProductionAdapter'
import { INVENTORY_FIRESTORE_HOSTS, TESTED_PERMISSIONS } from './productionAccessPolicy'
import type { AccessToken } from './tokenChannel'
import { assertProductionActivated } from '../../productionActivation'

// ─── approved limits (W2-d, W2-e) ──────────────────────────────────────────────

export const TOKEN_LIFETIME = Object.freeze({
  /** at the start of a CLI process (initial run or resume) */
  minRemainingAtStartSec:   600,
  /** before every extraction run and the R2 stage (assertFresh) */
  minRemainingBeforeRunSec: 120,
  /** an impersonated access token lives at most an hour */
  maxLifetimeSec:           3600,
  /** tokeninfo `exp` vs the local clock */
  maxClockSkewSec:          300,
})
export const REQUIRED_TOKEN_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
export const ALLOWED_TOKEN_SCOPES: readonly string[] = Object.freeze([REQUIRED_TOKEN_SCOPE, 'https://www.googleapis.com/auth/userinfo.email', 'openid'])

// ─── request shapes ────────────────────────────────────────────────────────────

export const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo'
const IAM_ORIGIN = 'https://cloudresourcemanager.googleapis.com'
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/
export function testIamPermissionsUrl(projectId: string): string {
  if (!PROJECT.test(projectId)) throw new InventoryTripwireError('the project id is not valid')
  return `${IAM_ORIGIN}/v1/projects/${projectId}:testIamPermissions`
}
// Each evidence purpose is served by its canonical O-4 host (checked at load; never contacted in WP-2).
for (const u of [TOKENINFO_URL, IAM_ORIGIN]) {
  if (!(INVENTORY_FIRESTORE_HOSTS as readonly string[]).includes(new URL(u).host)) throw new Error('an identity-evidence host is not on the canonical inventory host list')
}

// ─── pure verifiers ────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const intOf = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return v
  if (typeof v === 'string' && /^\d{1,12}$/.test(v)) return Number(v)
  return null
}

export type VerifiedTokenInfo = { ok: true; email: string; expiresInSec: number; expiresAtMs: number; scopes: string[] }

/**
 * tokeninfo for the supplied token: the approved principal (verified email), a lifetime within the limits, `exp`
 * agreeing with the local clock, and only approved scopes (cloud-platform required). Reasons never echo values.
 */
export function verifyTokenInfo(raw: unknown, ctx: { approvedPrincipal: string; nowMs: number; minRemainingSec: number }): VerifiedTokenInfo | { ok: false; reasons: string[] } {
  if (!isObj(raw)) return { ok: false, reasons: ['token information is malformed'] }
  if (raw.error !== undefined || raw.error_description !== undefined) return { ok: false, reasons: ['the token was rejected'] }
  const reasons: string[] = []
  if (raw.email !== ctx.approvedPrincipal) reasons.push('the effective principal is not the approved inventory identity')
  if (raw.email_verified !== true && raw.email_verified !== 'true') reasons.push('the effective principal is not verified')
  const expiresIn = intOf(raw.expires_in)
  const exp = intOf(raw.exp)
  if (expiresIn === null || expiresIn <= 0) reasons.push('the token expiry is unknown')
  else {
    if (expiresIn > TOKEN_LIFETIME.maxLifetimeSec) reasons.push(`the token lifetime exceeds ${TOKEN_LIFETIME.maxLifetimeSec} s`)
    if (expiresIn < ctx.minRemainingSec) reasons.push(`the token expires in less than ${ctx.minRemainingSec} s`)
    if (exp === null) reasons.push('the token expiry time is unknown')
    else if (Math.abs(exp * 1000 - (ctx.nowMs + expiresIn * 1000)) > TOKEN_LIFETIME.maxClockSkewSec * 1000) reasons.push('the local clock disagrees with the token expiry (clock skew)')
  }
  const scopes = typeof raw.scope === 'string' ? raw.scope.split(' ').filter(Boolean) : []
  if (!scopes.includes(REQUIRED_TOKEN_SCOPE)) reasons.push('the token lacks the required scope')
  if (scopes.some(s => !ALLOWED_TOKEN_SCOPES.includes(s))) reasons.push('the token carries a scope outside the approved set')
  if (reasons.length) return { ok: false, reasons }
  const expiresAtMs = Math.min(ctx.nowMs + (expiresIn as number) * 1000, (exp as number) * 1000)
  return { ok: true, email: raw.email as string, expiresInSec: expiresIn as number, expiresAtMs, scopes }
}

/** testIamPermissions reply: only names that were asked (TESTED_PERMISSIONS), no duplicates. The verdict is O-4's. */
export function verifyPermissionResponse(raw: unknown): { ok: true; granted: string[] } | { ok: false; reasons: string[] } {
  if (!isObj(raw) || !Object.keys(raw).every(k => k === 'permissions')) return { ok: false, reasons: ['the permission response is malformed'] }
  const list = raw.permissions ?? []
  if (!Array.isArray(list) || !list.every(p => typeof p === 'string')) return { ok: false, reasons: ['the permission response is malformed'] }
  if (new Set(list).size !== list.length) return { ok: false, reasons: ['the permission response repeats a permission'] }
  if (list.some(p => !(TESTED_PERMISSIONS as readonly string[]).includes(p as string))) return { ok: false, reasons: ['the permission response contains a permission that was not asked about'] }
  return { ok: true, granted: list as string[] }
}

// ─── the executor ──────────────────────────────────────────────────────────────

export const EVIDENCE_LIMITS = Object.freeze({ maxResponseBytes: 64 * 1024, maxTimeoutMs: 60_000 })
export type EvidenceTarget = { kind: 'production' } | { kind: 'loopback-double'; hostPort: string }
export interface IdentityEvidenceClient {
  tokenInfo(token: AccessToken): Promise<unknown>
  testIamPermissions(token: AccessToken, projectId: string): Promise<unknown>
}

/** A failed evidence request. `code` is an HTTP status or a short class; the message never carries data. */
export class IdentityEvidenceError extends Error {
  readonly code: number | string
  constructor(code: number | string) { super(`identity evidence request failed (${typeof code === 'number' ? `HTTP ${code}` : code})`); this.name = 'IdentityEvidenceError'; this.code = code }
}

export function createIdentityEvidenceClient(opts: { target: EvidenceTarget; timeoutMs: number; fetchImpl?: typeof fetch }): IdentityEvidenceClient {
  if (!opts || !isObj(opts.target)) throw new InventoryTripwireError('an identity-evidence target is required')
  if (opts.target.kind === 'production') assertProductionActivated('Production identity evidence collection')   // WP-3 lock 2
  if (opts.target.kind === 'production') throw new AdapterNotApprovedError('Production identity evidence collection')
  if (opts.target.kind !== 'loopback-double') throw new InventoryTripwireError('unknown identity-evidence target')
  const host = parseLoopbackHost(opts.target.hostPort)
  if (!host) throw new InventoryTripwireError('the identity-evidence test double must be a loopback host:port')
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > EVIDENCE_LIMITS.maxTimeoutMs) throw new InventoryTripwireError(`the evidence timeout must be 1–${EVIDENCE_LIMITS.maxTimeoutMs} ms`)
  const doFetch = opts.fetchImpl ?? globalThis.fetch
  /** Same path, loopback scheme + host (the test double); the production URL is never sent. */
  const onDouble = (productionUrl: string) => { const u = new URL(productionUrl); return `http://${host.hostPort}${u.pathname}` }

  async function send(url: string, init: { method: 'POST'; headers: Record<string, string>; body: string }): Promise<unknown> {
    try {
      const res = await doFetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs) })
      if (res.status < 200 || res.status >= 300) { await res.body?.cancel().catch(() => undefined); throw new IdentityEvidenceError(res.status) }
      const declared = res.headers.get('content-length')
      if (declared !== null && Number(declared) > EVIDENCE_LIMITS.maxResponseBytes) { await res.body?.cancel().catch(() => undefined); throw new IdentityEvidenceError('INVALID_RESPONSE') }
      const text = await res.text()
      if (Buffer.byteLength(text, 'utf8') > EVIDENCE_LIMITS.maxResponseBytes) throw new IdentityEvidenceError('INVALID_RESPONSE')
      try { return JSON.parse(text) } catch { throw new IdentityEvidenceError('INVALID_RESPONSE') }
    } catch (e) {
      if (e instanceof IdentityEvidenceError) throw e
      const name = (e as { name?: unknown })?.name
      throw new IdentityEvidenceError(name === 'TimeoutError' || name === 'AbortError' ? 'TIMEOUT' : 'UNAVAILABLE')
    }
  }

  return Object.freeze({
    tokenInfo: (token: AccessToken) => send(onDouble(TOKENINFO_URL), {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `access_token=${encodeURIComponent(token.bearer())}`,                    // the body — never the URL
    }),
    testIamPermissions: (token: AccessToken, projectId: string) => send(onDouble(testIamPermissionsUrl(projectId)), {
      method: 'POST', headers: { Authorization: `Bearer ${token.bearer()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: [...TESTED_PERMISSIONS] }),
    }),
  })
}
