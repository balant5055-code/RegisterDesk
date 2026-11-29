// RD-STORAGE-09 Phase 2C.6 — Firestore KEYLESS authentication CONTRACT (pure; NON-EXECUTABLE in production).
//
// A future production adapter may read only after `evaluateKeylessAuth` accepts ALL of:
//   approved service account · approved project · approved database · verified effective principal ·
//   impersonation from a USER credential (never a key) · no app credentials or key files in the
//   environment · metadata-server fallback disabled · no unapproved delegation · exact read-only
//   permission set (nothing missing, nothing extra).
// Any failure is a refusal — there is no fallback to another identity, the application's Firebase
// Admin client, a key file or the metadata server. This module never authenticates, never creates a
// token and never reads a file: evidence is supplied to it.
//
// `simulateContractVerifiedSource` is a LOCAL SIMULATION for tests: it wraps an injected (fake)
// source and presents the verified identity — only if the contract accepts the evidence.

import { readOnlySurface } from '../../inventoryGuards'
import type { FirestoreMetadataSource } from '../firestoreMetadataExtractor'
import { validateProductionFirestoreConfig, type ProductionFirestoreConfig } from './firestoreProductionAdapter'
import { evaluateGrantedPermissions } from './productionAccessPolicy'
import { TOKEN_LIFETIME } from './identityEvidence'

export interface KeylessAuthConfig extends ProductionFirestoreConfig {
  /** Delegation chains are refused unless each hop is explicitly approved here (default: none). */
  approvedDelegates?: readonly string[]
}

/** What a future adapter would observe — supplied, never fetched, by this module. */
export interface KeylessAuthEvidence {
  /**
   * How the session authenticates. ONLY 'cloud-shell-impersonation' is accepted: the token is minted outside the
   * extractor (gcloud --impersonate-service-account) and supplied on fd 3. P2.3 WP-2 (W2-b) — 'impersonated-adc' is
   * RETIRED and refused: its evidence is the ADC file, which holds the operator's refresh token, and reading
   * credential files is forbidden (plan §4.1). Key-based, metadata-server, unknown or any other value is refused.
   */
  credentialSource: 'cloud-shell-impersonation' | 'impersonated-adc' | 'service-account-key' | 'metadata-server' | 'unknown'
  /** The impersonated principal (the --impersonate-service-account target, proven by tokeninfo). */
  impersonationTarget?: string | null
  delegates?: readonly string[]
  /** tokeninfo for the minted access token (effective principal). */
  tokenInfo: { email?: unknown; error?: unknown } | null
  /** P2.3 WP-2 (W2-d) — tokeninfo `expires_in`: required; must be ≥ 600 s and ≤ 3600 s. */
  tokenExpiresInSeconds: number | null
  /** The project and database the session will actually address. */
  effectiveProjectId: string | null
  effectiveDatabaseId: string | null
  /** projects.testIamPermissions result for TESTED_PERMISSIONS. */
  grantedPermissions: readonly string[] | null
}

/**
 * P2.3 O-4 — the required reads, the exact allow-list and the set asked of testIamPermissions come from the ONE
 * shared policy (productionAccessPolicy.ts), which the design adapter also uses — they can never disagree.
 */
export { REQUIRED_READ_PERMISSIONS, ALLOWED_PERMISSIONS, TESTED_PERMISSIONS } from './productionAccessPolicy'

export type KeylessAuthResult = { ok: true; principal: string } | { ok: false; reasons: string[] }

export function evaluateKeylessAuth(cfg: KeylessAuthConfig, evidence: KeylessAuthEvidence | null | undefined, env: Record<string, string | undefined>): KeylessAuthResult {
  const reasons = [...validateProductionFirestoreConfig(cfg, env)]
  if (!evidence) return { ok: false, reasons: [...reasons, 'identity evidence is missing'] }

  // credential source: keyless impersonation, token minted outside this process — nothing else
  if (evidence.credentialSource === 'service-account-key') reasons.push('a service-account key identity is refused')
  else if (evidence.credentialSource === 'metadata-server') reasons.push('metadata-server credentials are refused')
  else if (evidence.credentialSource === 'impersonated-adc') reasons.push('impersonated ADC credentials are retired: they require reading a credential file (plan §4.1)')
  else if (evidence.credentialSource === 'cloud-shell-impersonation') {
    if (evidence.impersonationTarget !== cfg.approvedPrincipal) reasons.push('the impersonation target is not the approved inventory identity')
  } else reasons.push('the credential source is unknown')                     // 'unknown' and ANY other value

  // token lifetime (W2-d) — required evidence
  const ttl = evidence.tokenExpiresInSeconds
  if (typeof ttl !== 'number' || !Number.isSafeInteger(ttl) || ttl <= 0) reasons.push('the token expiry is unknown')
  else if (ttl > TOKEN_LIFETIME.maxLifetimeSec) reasons.push(`the token lifetime exceeds ${TOKEN_LIFETIME.maxLifetimeSec} s`)
  else if (ttl < TOKEN_LIFETIME.minRemainingAtStartSec) reasons.push(`the token expires in less than ${TOKEN_LIFETIME.minRemainingAtStartSec} s`)

  // delegation
  const approvedDelegates = new Set(cfg.approvedDelegates ?? [])
  const delegates = evidence.delegates ?? []
  if (delegates.some(d => !approvedDelegates.has(d))) reasons.push('delegated impersonation is not approved')

  // effective principal
  if (!evidence.tokenInfo) reasons.push('the effective principal is unknown (no token information)')
  else if (evidence.tokenInfo.error) reasons.push('identity verification failed')
  else if (evidence.tokenInfo.email !== cfg.approvedPrincipal) reasons.push('the effective principal is not the approved inventory identity')

  // explicit project + database pinning
  if (evidence.effectiveProjectId !== cfg.projectId) reasons.push('the session targets a different project')
  if (evidence.effectiveDatabaseId !== cfg.databaseId) reasons.push('the session targets a different database')

  // exact permission set — the SHARED verdict (identical to the adapter's verifyGrantedPermissions)
  reasons.push(...evaluateGrantedPermissions(evidence.grantedPermissions))
  return reasons.length ? { ok: false, reasons } : { ok: true, principal: cfg.approvedPrincipal }
}

export class KeylessAuthRefusedError extends Error {
  constructor(public reasons: string[]) { super(`keyless authentication refused: ${reasons.slice(0, 4).join('; ')}`); this.name = 'KeylessAuthRefusedError' }
}

/**
 * LOCAL SIMULATION ONLY. Presents `inner` (a fake/test source) as a contract-verified impersonated
 * identity. Refuses — with no fallback — unless the contract accepts the evidence.
 */
export function simulateContractVerifiedSource(cfg: KeylessAuthConfig, evidence: KeylessAuthEvidence | null, env: Record<string, string | undefined>, inner: FirestoreMetadataSource): FirestoreMetadataSource {
  const r = evaluateKeylessAuth(cfg, evidence, env)
  if (!r.ok) throw new KeylessAuthRefusedError(r.reasons)
  return readOnlySurface({
    identity: () => ({ kind: 'impersonated-service-account' as const, verified: true, principal: r.principal, projectId: cfg.projectId, databaseId: cfg.databaseId }),
    getDocument: inner.getDocument,
    queryPage: inner.queryPage,
  }, 'keylessFirestoreSource')
}
