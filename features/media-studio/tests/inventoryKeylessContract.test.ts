// RD-STORAGE-09 Phase 2C.6 — the Firestore KEYLESS authentication contract (pure, non-executable):
// every refusal condition, and the local simulation that refuses with no fallback.

import { describe, expect, it } from 'vitest'
import {
  ALLOWED_PERMISSIONS, KeylessAuthRefusedError, REQUIRED_READ_PERMISSIONS, TESTED_PERMISSIONS, evaluateKeylessAuth, simulateContractVerifiedSource,
  type KeylessAuthConfig, type KeylessAuthEvidence,
} from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { createProductionFirestoreSource, AdapterNotApprovedError } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { extractFirestoreMetadata } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { createFakeFirestoreSource } from '@/features/media-studio/inventory/extraction/fakeSources'
import { mainWorld } from './helpers/extractionWorld'

export const SIM_CFG: KeylessAuthConfig = { projectId: 'registerdesk-sim1', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-sim1.iam.gserviceaccount.com' }
export const SIM_ENV = { METADATA_SERVER_DETECTION: 'none' }
// P2.3 WP-2 — the only accepted source: Cloud Shell impersonation (token minted outside the extractor, on fd 3).
export const VALID_EVIDENCE: KeylessAuthEvidence = {
  credentialSource: 'cloud-shell-impersonation', impersonationTarget: SIM_CFG.approvedPrincipal, delegates: [],
  tokenInfo: { email: SIM_CFG.approvedPrincipal }, tokenExpiresInSeconds: 3000, effectiveProjectId: 'registerdesk-sim1', effectiveDatabaseId: '(default)',
  grantedPermissions: ['datastore.entities.get', 'datastore.entities.list', 'datastore.databases.get'],
}
const refuse = (cfg: KeylessAuthConfig, ev: KeylessAuthEvidence | null, env: Record<string, string | undefined> = SIM_ENV) => {
  const r = evaluateKeylessAuth(cfg, ev, env)
  return r.ok ? 'ACCEPTED' : r.reasons.join(' | ')
}

describe('Firestore keyless authentication contract', () => {
  it('accepts exactly: approved SA + project + database, verified principal, Cloud Shell impersonation, token lifetime, read-only permissions', () => {
    expect(evaluateKeylessAuth(SIM_CFG, VALID_EVIDENCE, SIM_ENV)).toEqual({ ok: true, principal: SIM_CFG.approvedPrincipal })
    for (const ttl of [600, 3600]) expect(evaluateKeylessAuth(SIM_CFG, { ...VALID_EVIDENCE, tokenExpiresInSeconds: ttl }, SIM_ENV).ok, String(ttl)).toBe(true)
  })

  it.each([
    // P2.3 WP-2 (W2-b) — the impersonated-ADC path is RETIRED: refused whatever document accompanies it
    ['retired impersonated ADC credentials', { credentialSource: 'impersonated-adc', impersonationTarget: undefined }, /impersonated ADC credentials are retired/],
    ['retired impersonated ADC credentials (with a canary document)', { credentialSource: 'impersonated-adc', adc: { refresh_token: 'canary-refresh-token-never-echoed' } } as Partial<KeylessAuthEvidence>, /impersonated ADC credentials are retired/],
    ['any other credential source value', { credentialSource: 'gcloud-adc' as never }, /credential source is unknown/],
    ['a different service account (Cloud Shell target)', { impersonationTarget: 'other@registerdesk-sim1.iam.gserviceaccount.com' }, /impersonation target is not the approved/],
    ['a missing impersonation target', { impersonationTarget: null }, /impersonation target is not the approved/],
    // P2.3 WP-2 (W2-d) — token lifetime evidence is required and bounded
    ['an unknown token expiry', { tokenExpiresInSeconds: null }, /token expiry is unknown/],
    ['a non-integer token expiry', { tokenExpiresInSeconds: 1.5 }, /token expiry is unknown/],
    ['an expired token', { tokenExpiresInSeconds: 0 }, /token expiry is unknown/],
    ['a token expiring too soon', { tokenExpiresInSeconds: 599 }, /expires in less than 600 s/],
    ['an over-long token lifetime', { tokenExpiresInSeconds: 3601 }, /lifetime exceeds 3600 s/],
    ['an unexpected effective principal', { tokenInfo: { email: 'firebase-adminsdk-x@registerdesk-sim1.iam.gserviceaccount.com' } }, /effective principal is not the approved/],
    ['a different project', { effectiveProjectId: 'registerdesk-c91a3' }, /different project/],
    ['a different database', { effectiveDatabaseId: 'analytics' }, /different database/],
    ['a key-based identity', { credentialSource: 'service-account-key' }, /service-account key identity is refused/],
    ['the metadata server', { credentialSource: 'metadata-server' }, /metadata-server credentials are refused/],
    ['an unknown credential source', { credentialSource: 'unknown' }, /credential source is unknown/],
    ['missing identity information (no token info)', { tokenInfo: null }, /effective principal is unknown/],
    ['failed identity verification', { tokenInfo: { error: 'invalid_token' } }, /identity verification failed/],
    ['missing permissions', { grantedPermissions: ['datastore.entities.get'] }, /missing required permission datastore.entities.list/],
    ['excessive permissions (write)', { grantedPermissions: [...VALID_EVIDENCE.grantedPermissions!, 'datastore.entities.update'] }, /excessive permissions/],
    ['excessive permissions (other service)', { grantedPermissions: [...VALID_EVIDENCE.grantedPermissions!, 'storage.objects.get'] }, /excessive permissions/],
    ['unknown permissions', { grantedPermissions: null }, /granted permissions are unknown/],
    ['unapproved delegation', { delegates: ['intermediate@registerdesk-sim1.iam.gserviceaccount.com'] }, /delegated impersonation is not approved/],
  ] as Array<[string, Partial<KeylessAuthEvidence>, RegExp]>)('refuses %s', (_name, over, msg) => {
    const out = refuse(SIM_CFG, { ...VALID_EVIDENCE, ...over })
    expect(out).toMatch(msg)
    expect(out).not.toMatch(/canary/i)                                                     // never echoes token or key material
  })

  it('refuses missing evidence, a credential file or application credentials in the environment, and metadata fallback', () => {
    expect(refuse(SIM_CFG, null)).toMatch(/identity evidence is missing/)
    expect(refuse(SIM_CFG, VALID_EVIDENCE, { ...SIM_ENV, GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\sa.json' })).toMatch(/key files are refused/)
    expect(refuse(SIM_CFG, VALID_EVIDENCE, { ...SIM_ENV, FIREBASE_SERVICE_ACCOUNT_KEY: 'eyJ-canary' })).toMatch(/application credentials are refused/)
    expect(refuse(SIM_CFG, VALID_EVIDENCE, {})).toMatch(/METADATA_SERVER_DETECTION/)
    expect(refuse({ ...SIM_CFG, approvedPrincipal: 'rd-inventory-extractor@other.iam.gserviceaccount.com' }, VALID_EVIDENCE)).toMatch(/dedicated inventory service account/)
    expect(refuse({ ...SIM_CFG, databaseId: 'bad db' }, VALID_EVIDENCE)).toMatch(/databaseId/)
  })

  it('an explicitly approved delegate is accepted only when configured', () => {
    const d = 'intermediate@registerdesk-sim1.iam.gserviceaccount.com'
    expect(evaluateKeylessAuth({ ...SIM_CFG, approvedDelegates: [d] }, { ...VALID_EVIDENCE, delegates: [d] }, SIM_ENV).ok).toBe(true)
  })

  it('the tested permission set covers the reads and every forbidden capability; only reads are allowed', () => {
    for (const r of REQUIRED_READ_PERMISSIONS) expect(TESTED_PERMISSIONS).toContain(r)
    expect([...ALLOWED_PERMISSIONS].every(p => /^datastore\.(entities\.(get|list)|databases\.(get|getMetadata))$/.test(p))).toBe(true)
    expect(TESTED_PERMISSIONS.filter(p => !ALLOWED_PERMISSIONS.has(p)).length).toBeGreaterThan(8)
  })

  it('the local simulation refuses with NO fallback: nothing is returned and nothing is read', async () => {
    let reads = 0
    const inner = createFakeFirestoreSource(mainWorld().collections, { onCall: () => { reads++ } })
    expect(() => simulateContractVerifiedSource(SIM_CFG, { ...VALID_EVIDENCE, tokenInfo: { email: 'x@y' } }, SIM_ENV, inner)).toThrow(KeylessAuthRefusedError)
    expect(reads).toBe(0)
    const ok = simulateContractVerifiedSource(SIM_CFG, VALID_EVIDENCE, SIM_ENV, inner)
    expect(ok.identity()).toEqual({ kind: 'impersonated-service-account', verified: true, principal: SIM_CFG.approvedPrincipal, projectId: 'registerdesk-sim1', databaseId: '(default)' })
    const d = await extractFirestoreMetadata({ source: ok, start: { projectId: 'registerdesk-sim1', environment: 'simulation' }, pseudonymKey: new Uint8Array(Buffer.from('simulation-key-simulation-key-simulation-key')) })
    expect(d.source.projectId).toBe('registerdesk-sim1')
    expect(reads).toBeGreaterThan(0)
  })

  it('the production Firestore factory still refuses to execute', () => {
    expect(() => createProductionFirestoreSource(SIM_CFG)).toThrow(AdapterNotApprovedError)
  })
})
