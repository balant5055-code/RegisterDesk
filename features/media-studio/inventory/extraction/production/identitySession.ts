// P2.3 WP-2 — establishing and keeping a VERIFIED production identity (plan §4.1, §7 E2/E4, §9).
//
// establishProductionIdentity runs the approved sequence and returns a session only when EVERYTHING passes:
//   0. configuration (project, database, the pinned principal, no app credentials, METADATA_SERVER_DETECTION=none)
//      — checked first, with no network;
//   1. tokeninfo: the approved principal (verified email), lifetime ≥ 600 s and ≤ 3600 s, clock skew ≤ 300 s,
//      approved scopes only;
//   2. testIamPermissions: only names that were asked, then O-4's exact verdict (inside evaluateKeylessAuth);
//   3. database metadata: exactly projects/{p}/databases/{d}, Firestore Native;
//   4. evaluateKeylessAuth over the assembled evidence (credentialSource 'cloud-shell-impersonation' — the token
//      was minted outside this process; tokeninfo is the proof of who it is for).
// Any failure throws IdentityVerificationError BEFORE a verified identity exists, so nothing can be read.
//
// assertFresh() — called before every extraction run and before the R2 stage — re-checks the local expiry margin
// (≥ 120 s) and re-runs tokeninfo; a failure throws IdentityRevokedError, a tripwire subclass that the extractor,
// WP-8 retry and the WP-10 cross-check re-throw (never retried, never recorded as a per-event failure), so the run
// STOPS and nothing is published. A new CLI process (including --resume) always runs the full sequence again.
// Residual limit: tokeninfo proves WHICH service account a token is for, not HOW it was minted (a key-minted token
// would look the same) — covered by go/no-go G-6 (the owner confirms the account has no keys).

import { InventoryTripwireError } from '../../inventoryGuards'
import type { FirestoreSourceIdentity } from '../firestoreMetadataExtractor'
import { evaluateKeylessAuth, type KeylessAuthConfig, type KeylessAuthEvidence } from './firestoreAuthContract'
import { validateProductionFirestoreConfig } from './firestoreProductionAdapter'
import { TOKEN_LIFETIME, verifyPermissionResponse, verifyTokenInfo, type IdentityEvidenceClient } from './identityEvidence'
import type { AccessToken } from './tokenChannel'
import type { FirestoreRestAuth } from './firestoreRestClient'

/** The identity could not be established. Reasons name conditions, never values or token material. */
export class IdentityVerificationError extends Error {
  readonly reasons: string[]
  constructor(reasons: string[]) { super(`production identity refused: ${reasons.slice(0, 4).join('; ')}`); this.name = 'IdentityVerificationError'; this.reasons = reasons }
}

/** A verified identity was lost mid-run (expired, revoked, 401/403). A tripwire: the run stops, nothing is published. */
export class IdentityRevokedError extends InventoryTripwireError {
  constructor(message: string) { super(message); this.name = 'IdentityRevokedError' }
}

export interface ProductionIdentitySession {
  /** The verified identity the source AND the counter must share. */
  readonly identity: FirestoreSourceIdentity
  /** Authentication for the REST readers — the sealed token, never exposed otherwise. */
  readonly auth: FirestoreRestAuth
  readonly expiresAtMs: number
  /** Before every extraction run and the R2 stage: expiry margin + a fresh tokeninfo. Throws IdentityRevokedError. */
  assertFresh(): Promise<void>
}

const evidenceFailure = (what: string, e: unknown): never => {
  if (e instanceof InventoryTripwireError) throw e
  const code = (e as { code?: unknown })?.code
  const tag = typeof code === 'number' ? `HTTP ${code}` : typeof code === 'string' && /^[A-Z_]{1,30}$/.test(code) ? code : 'ERROR'
  throw new IdentityVerificationError([`${what} could not be obtained (${tag})`])
}

export async function establishProductionIdentity(p: {
  cfg: KeylessAuthConfig
  token: AccessToken
  evidence: IdentityEvidenceClient
  /** WP-1 readDatabaseMetadata, bound to this token. Injected (the production REST client is not approved). */
  readDatabaseMetadata: (auth: FirestoreRestAuth) => Promise<unknown>
  env: Record<string, string | undefined>
  now?: () => number
}): Promise<ProductionIdentitySession> {
  const now = p.now ?? Date.now
  const { cfg, token, evidence } = p

  // 0. configuration — no network
  const configErrors = validateProductionFirestoreConfig(cfg, p.env)
  if (configErrors.length) throw new IdentityVerificationError(configErrors)

  // 1. tokeninfo
  let rawInfo: unknown
  try { rawInfo = await evidence.tokenInfo(token) } catch (e) { evidenceFailure('token information', e) }
  const info = verifyTokenInfo(rawInfo, { approvedPrincipal: cfg.approvedPrincipal, nowMs: now(), minRemainingSec: TOKEN_LIFETIME.minRemainingAtStartSec })
  if (!info.ok) throw new IdentityVerificationError(info.reasons)

  // 2. testIamPermissions (the verdict is O-4's, applied by the contract below)
  let rawPerms: unknown
  try { rawPerms = await evidence.testIamPermissions(token, cfg.projectId) } catch (e) { evidenceFailure('the granted permissions', e) }
  const perms = verifyPermissionResponse(rawPerms)
  if (!perms.ok) throw new IdentityVerificationError(perms.reasons)

  // 3. database metadata
  const auth: FirestoreRestAuth = Object.freeze({ bearerToken: () => token.bearer(), toJSON: () => '[redacted]' })
  let md: unknown
  try { md = await p.readDatabaseMetadata(auth) } catch (e) { evidenceFailure('the database metadata', e) }
  const m = md as { name?: unknown; type?: unknown } | null
  const name = typeof m?.name === 'string' ? m.name : ''
  const match = /^projects\/([^/]+)\/databases\/([^/]+)$/.exec(name)
  if (!match || m?.type !== 'FIRESTORE_NATIVE') throw new IdentityVerificationError(['the database metadata is not a Firestore Native database of the expected name'])

  // 4. the contract over the assembled evidence
  const ev: KeylessAuthEvidence = {
    credentialSource: 'cloud-shell-impersonation', impersonationTarget: info.email, delegates: [],
    tokenInfo: { email: info.email }, tokenExpiresInSeconds: info.expiresInSec,
    effectiveProjectId: match[1], effectiveDatabaseId: match[2], grantedPermissions: perms.granted,
  }
  const verdict = evaluateKeylessAuth(cfg, ev, p.env)
  if (!verdict.ok) throw new IdentityVerificationError(verdict.reasons)

  const identity: FirestoreSourceIdentity = Object.freeze({ kind: 'impersonated-service-account' as const, verified: true, principal: verdict.principal, projectId: cfg.projectId, databaseId: cfg.databaseId })
  const expiresAtMs = info.expiresAtMs

  return Object.freeze({
    identity, auth, expiresAtMs,
    async assertFresh() {
      const nowMs = now()
      if (expiresAtMs - nowMs < TOKEN_LIFETIME.minRemainingBeforeRunSec * 1000) throw new IdentityRevokedError('the access token expires too soon; obtain a fresh token and resume')
      let raw: unknown
      try { raw = await evidence.tokenInfo(token) } catch (e) {
        if (e instanceof InventoryTripwireError) throw e
        throw new IdentityRevokedError('the access token could not be re-verified; obtain a fresh token and resume')
      }
      const again = verifyTokenInfo(raw, { approvedPrincipal: cfg.approvedPrincipal, nowMs, minRemainingSec: TOKEN_LIFETIME.minRemainingBeforeRunSec })
      if (!again.ok) throw new IdentityRevokedError(`the identity is no longer valid (${again.reasons[0]}); obtain a fresh token and resume`)
    },
    toJSON: () => ({ identity, expiresAtMs }),
  })
}
