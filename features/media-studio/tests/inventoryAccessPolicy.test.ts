// P2.3 O-4 — the ONE production access policy (productionAccessPolicy.ts): hosts, the exact permission allow-list,
// the testIamPermissions question set, the deny cross-check, and verdict PARITY between the design adapter and the
// keyless contract. Pure checks; no network, no credential, no environment.

import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  ALLOWED_PERMISSIONS, FORBIDDEN_PERMISSION, INVENTORY_FIRESTORE_HOSTS, INVENTORY_FIRESTORE_HOST_PURPOSES, REQUIRED_READ_PERMISSIONS,
  TESTED_PERMISSIONS, evaluateGrantedPermissions,
} from '@/features/media-studio/inventory/extraction/production/productionAccessPolicy'
import {
  AdapterNotApprovedError, FORBIDDEN_PERMISSION as ADAPTER_FORBIDDEN, PRODUCTION_FIRESTORE_HOSTS, REQUIRED_PERMISSIONS,
  createProductionFirestoreCounter, createProductionFirestoreSource, verifyGrantedPermissions,
} from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import {
  ALLOWED_PERMISSIONS as CONTRACT_ALLOWED, REQUIRED_READ_PERMISSIONS as CONTRACT_REQUIRED, TESTED_PERMISSIONS as CONTRACT_TESTED,
  evaluateKeylessAuth, type KeylessAuthConfig, type KeylessAuthEvidence,
} from '@/features/media-studio/inventory/extraction/production/firestoreAuthContract'
import { createProductionR2Source } from '@/features/media-studio/inventory/extraction/production/r2ProductionAdapter'

/* eslint-disable @typescript-eslint/no-explicit-any */
const CFG: KeylessAuthConfig = { projectId: 'registerdesk-sim1', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-sim1.iam.gserviceaccount.com' }
const ENV = { METADATA_SERVER_DETECTION: 'none' }
const EVIDENCE: KeylessAuthEvidence = {
  credentialSource: 'cloud-shell-impersonation', impersonationTarget: CFG.approvedPrincipal, delegates: [],
  tokenInfo: { email: CFG.approvedPrincipal }, tokenExpiresInSeconds: 3000, effectiveProjectId: CFG.projectId, effectiveDatabaseId: CFG.databaseId,
  grantedPermissions: [...REQUIRED_READ_PERMISSIONS],
}
const READS = [...REQUIRED_READ_PERMISSIONS]
const NEW_DANGEROUS = [
  'iam.serviceAccountKeys.create', 'iam.serviceAccounts.signBlob', 'iam.serviceAccounts.signJwt', 'iam.serviceAccounts.implicitDelegation',
  'datastore.databases.create', 'datastore.databases.delete', 'datastore.indexes.update', 'datastore.indexes.delete', 'resourcemanager.projects.getIamPolicy',
]

describe('O-4 · hosts', () => {
  it('exactly firestore, oauth2 (tokeninfo) and cloudresourcemanager (testIamPermissions) — iamcredentials is excluded', () => {
    expect([...INVENTORY_FIRESTORE_HOSTS].sort()).toEqual(['cloudresourcemanager.googleapis.com', 'firestore.googleapis.com', 'oauth2.googleapis.com'])
    expect(INVENTORY_FIRESTORE_HOSTS).not.toContain('iamcredentials.googleapis.com')
    expect(PRODUCTION_FIRESTORE_HOSTS).toBe(INVENTORY_FIRESTORE_HOSTS)                        // the adapter uses THE list
    for (const h of INVENTORY_FIRESTORE_HOSTS) expect(INVENTORY_FIRESTORE_HOST_PURPOSES[h].length).toBeGreaterThan(10)
    expect(Object.isFrozen(INVENTORY_FIRESTORE_HOSTS)).toBe(true); expect(Object.isFrozen(INVENTORY_FIRESTORE_HOST_PURPOSES)).toBe(true)
  })
  it('the policy documents the ONLY condition for reconsidering iamcredentials', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'features/media-studio/inventory/extraction/production/productionAccessPolicy.ts'), 'utf8')
    expect(src).toMatch(/iamcredentials\.googleapis\.com` is deliberately EXCLUDED/)
    expect(src).toMatch(/IN-PROCESS\s*\n?\s*\/\/\s*token-minting flow[^\n]*explicitly approved|IN-PROCESS[\s\S]{0,120}explicitly approved/)
  })
})

describe('O-4 · one permission policy', () => {
  it('the adapter and the contract export THE SAME lists', () => {
    expect(REQUIRED_PERMISSIONS).toBe(REQUIRED_READ_PERMISSIONS); expect(CONTRACT_REQUIRED).toBe(REQUIRED_READ_PERMISSIONS)
    expect(CONTRACT_ALLOWED).toBe(ALLOWED_PERMISSIONS); expect(CONTRACT_TESTED).toBe(TESTED_PERMISSIONS)
    expect(ADAPTER_FORBIDDEN).toBe(FORBIDDEN_PERMISSION)
  })
  it('required ⊆ allowed ⊆ tested; the allow-list is unchanged (exactly four read permissions)', () => {
    expect([...REQUIRED_READ_PERMISSIONS]).toEqual(['datastore.entities.get', 'datastore.entities.list'])
    expect([...ALLOWED_PERMISSIONS].sort()).toEqual(['datastore.databases.get', 'datastore.databases.getMetadata', 'datastore.entities.get', 'datastore.entities.list'])
    for (const r of REQUIRED_READ_PERMISSIONS) expect(ALLOWED_PERMISSIONS.has(r)).toBe(true)
    for (const a of ALLOWED_PERMISSIONS) expect(TESTED_PERMISSIONS).toContain(a)
    expect(new Set(TESTED_PERMISSIONS).size).toBe(TESTED_PERMISSIONS.length)                  // no duplicates
    // immutable at runtime: the allow-list can never be widened (or narrowed) by any importer
    expect(() => (ALLOWED_PERMISSIONS as Set<string>).add('storage.objects.get')).toThrow(/immutable/)
    expect(() => (ALLOWED_PERMISSIONS as Set<string>).delete('datastore.entities.get')).toThrow(/immutable/)
    expect(() => (ALLOWED_PERMISSIONS as Set<string>).clear()).toThrow(/immutable/)
    expect(ALLOWED_PERMISSIONS.size).toBe(4); expect(ALLOWED_PERMISSIONS.has('storage.objects.get')).toBe(false)
    expect(Object.isFrozen(TESTED_PERMISSIONS)).toBe(true); expect(Object.isFrozen(REQUIRED_READ_PERMISSIONS)).toBe(true)
    expect(() => (TESTED_PERMISSIONS as unknown as string[]).pop()).toThrow()
  })
  it('the nine previously-untested dangerous capabilities are now asked about, and none is allowed', () => {
    for (const p of NEW_DANGEROUS) { expect(TESTED_PERMISSIONS, p).toContain(p); expect(ALLOWED_PERMISSIONS.has(p), p).toBe(false); expect(FORBIDDEN_PERMISSION.test(p), p).toBe(true) }
    expect(TESTED_PERMISSIONS.length).toBe(25)
  })
  it('the deny cross-check never overlaps the allow-list; every tested non-allowed name is refused', () => {
    for (const a of ALLOWED_PERMISSIONS) expect(FORBIDDEN_PERMISSION.test(a), a).toBe(false)
    for (const p of TESTED_PERMISSIONS.filter(t => !ALLOWED_PERMISSIONS.has(t))) expect(evaluateGrantedPermissions([...READS, p]), p).not.toEqual([])
  })
})

describe('O-4 · the verdict: exact allow-list, fail closed, adapter ≡ contract', () => {
  const cases: Array<[string, unknown]> = [
    ['the two reads', READS],
    ['all four allowed', [...ALLOWED_PERMISSIONS]],
    ['a read missing', ['datastore.entities.get']],
    ['nothing', []],
    ['a write', [...READS, 'datastore.entities.create']],
    ['an unlisted read the old deny-list accepted', [...READS, 'storage.objects.get']],
    ['an unlisted secret read', [...READS, 'secretmanager.versions.access']],
    ['a new dangerous capability', [...READS, 'iam.serviceAccountKeys.create']],
    ['several', [...READS, 'datastore.entities.delete', 'storage.objects.get', 'iam.serviceAccounts.signJwt']],
    ['a non-string entry', [...READS, 42]],
    ['duplicates of the reads', [...READS, ...READS]],
    ['unknown (null)', null],
    ['not an array', 'datastore.entities.get'],
  ]
  it.each(cases)('%s', (_label, granted) => {
    const reasons = evaluateGrantedPermissions(granted as any)
    const adapterOk = Array.isArray(granted) ? verifyGrantedPermissions(granted as string[]) === null : reasons.length === 0
    const contract = evaluateKeylessAuth(CFG, { ...EVIDENCE, grantedPermissions: granted as any }, ENV)
    expect(adapterOk, 'adapter').toBe(reasons.length === 0)
    expect(contract.ok, 'contract').toBe(reasons.length === 0)                                 // NEVER disagree
    if (!contract.ok) expect(contract.reasons).toEqual(reasons)                              // the evidence is otherwise valid
    if (Array.isArray(granted) && reasons.length) expect(verifyGrantedPermissions(granted as string[])).toBe(reasons.join('; '))
  })
  it('acceptance is exactly: every required read, nothing outside the allow-list', () => {
    expect(evaluateGrantedPermissions(READS)).toEqual([])
    expect(evaluateGrantedPermissions([...ALLOWED_PERMISSIONS])).toEqual([])
    expect(evaluateGrantedPermissions(['datastore.entities.list'])).toEqual(['missing required permission datastore.entities.get'])
    expect(evaluateGrantedPermissions([...READS, 'storage.objects.get'])).toEqual(['excessive permissions: 1 permission(s) beyond read-only'])
    expect(evaluateGrantedPermissions([...READS, 'datastore.entities.delete'])).toEqual(['excessive permissions: 1 permission(s) beyond read-only', 'the identity holds 1 write/admin permission(s) — refusing to scan'])
    expect(evaluateGrantedPermissions(null)).toEqual(['the granted permissions are unknown'])
    expect(evaluateGrantedPermissions(undefined)).toEqual(['the granted permissions are unknown'])
  })
  it('refusal reasons never echo a permission name', () => {
    const odd = 'canary.secret.permission'
    expect(evaluateGrantedPermissions([...READS, odd]).join(' ')).not.toContain(odd)
  })
})

describe('O-4 · purity and the production factories', () => {
  it('the policy module has no imports and no network, credential, environment or filesystem access', () => {
    // code only: block and line comments stripped (comments may say "process", "http"…)
    const src = fs.readFileSync(path.join(process.cwd(), 'features/media-studio/inventory/extraction/production/productionAccessPolicy.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    expect(src).not.toMatch(/^\s*import\s/m)
    expect(src).not.toMatch(/\brequire\(|\bimport\(|\bfetch\(|process\.|node:|readFileSync|writeFileSync|http|globalThis/)
  })
  it('the production Firestore source, counter and R2 factories still throw AdapterNotApprovedError', () => {
    expect(() => createProductionFirestoreSource(CFG)).toThrow(AdapterNotApprovedError)
    expect(() => createProductionFirestoreCounter(CFG)).toThrow(AdapterNotApprovedError)
    for (const d of ['metadata-worker', 'temporary-credentials'] as const) expect(() => createProductionR2Source(d)).toThrow(AdapterNotApprovedError)
  })
})
