// RD-STORAGE-08 Phase 2C.5 — the SHARED adapter conformance suite.
//
// Every Firestore / R2 metadata source — the fakes today, any future production adapter — must pass
// these tests unchanged. A production adapter would be run against its own (non-production) test
// double or a sandbox; it must NEVER be pointed at production to run this suite.

import { describe, expect, it } from 'vitest'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { FIELD_ALLOW_LIST, validateDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import { FIRESTORE_SOURCE_SURFACE, extractFirestoreMetadata, type FirestoreMetadataSource } from '@/features/media-studio/inventory/extraction/firestoreMetadataExtractor'
import { R2_SOURCE_SURFACE, extractR2Metadata, type R2MetadataSource, type R2Side } from '@/features/media-studio/inventory/extraction/r2MetadataExtractor'
import type { RawCollections, FakeR2Object } from '@/features/media-studio/inventory/extraction/fakeSources'
import { CANARY, mainWorld } from './extractionWorld'
import { TEST_INTEGRITY_KEY, sealDataset } from './integrityTestKey'

export interface FirestoreHooks { fail?: (path: string) => Error | null; hang?: (path: string) => boolean }
export interface R2Hooks {
  fail?: (side: R2Side, op: 'list' | 'head', k: string) => Error | null
  hang?: (side: R2Side, op: 'list' | 'head', k: string) => boolean
  onCall?: (side: R2Side, op: 'list' | 'head', k: string) => void
}
type R2Model = { privateBucket: string; publicBucket: string; private: FakeR2Object[]; public: FakeR2Object[] }

const text = (x: unknown) => JSON.stringify(x)
/** Explicit key for every run (non-fake sources require one). */
const CONFORMANCE_KEY = new Uint8Array(Buffer.from('conformance-suite-pseudonym-key-0123456789abcdef'))
/** The extraction project is pinned to the source's own identity (fakes: the demo project). */
// P2.3 A2 — environment from the allow-list: a fake source runs as 'emulator'; a keyless-contract
// simulation (firestore-rest over fake data) runs as 'simulation'.
const start = (s: FirestoreMetadataSource, limits: Record<string, number> = {}) => ({ projectId: s.identity().projectId ?? 'demo-rdinv-test', environment: s.identity().kind === 'fake' ? 'emulator' : 'simulation', limits })
const run = (s: FirestoreMetadataSource, limits: Record<string, number> = {}) => extractFirestoreMetadata({ source: s, start: start(s, limits), pseudonymKey: CONFORMANCE_KEY })

type MaybeAsync<T> = T | Promise<T>
export function defineFirestoreSourceConformance(label: string, make: (collections: RawCollections, hooks?: FirestoreHooks) => MaybeAsync<FirestoreMetadataSource>): void {
  describe(`conformance · Firestore source · ${label}`, () => {
    it('read-only surface: exactly identity/getDocument/queryPage; any other member trips', async () => {
      const s = await make(mainWorld().collections)
      expect(Object.keys(s).sort()).toEqual([...FIRESTORE_SOURCE_SURFACE].sort())
      for (const m of ['set', 'update', 'delete', 'add', 'commit', 'batch', 'runTransaction', 'collection', 'doc', 'export', 'listCollections']) {
        expect(() => (s as unknown as Record<string, unknown>)[m], m).toThrow(InventoryTripwireError)
      }
    })

    it('identity: verified before any read; an unverified identity is refused', async () => {
      const s = await make(mainWorld().collections)
      expect(s.identity().verified).toBe(true)
      const unverified: FirestoreMetadataSource = { identity: () => ({ kind: 'impersonated-service-account', verified: false, principal: null, projectId: 'p', databaseId: '(default)' }), getDocument: s.getDocument, queryPage: s.queryPage }
      await expect(extractFirestoreMetadata({ source: unverified, start: { projectId: 'demo-rdinv-test', environment: 'emulator' }, pseudonymKey: CONFORMANCE_KEY })).rejects.toThrow(/identity is not verified/)
      const unpinned: FirestoreMetadataSource = { ...unverified, identity: () => ({ kind: 'impersonated-service-account', verified: true, principal: null, projectId: 'demo-rdinv-test', databaseId: '(default)' }) }
      await expect(extractFirestoreMetadata({ source: unpinned, start: { projectId: 'demo-rdinv-test', environment: 'emulator' }, pseudonymKey: CONFORMANCE_KEY })).rejects.toThrow(/did not pin a principal/)
      if (s.identity().kind !== 'fake') {
        const other: FirestoreMetadataSource = { identity: s.identity, getDocument: s.getDocument, queryPage: s.queryPage }
        await expect(extractFirestoreMetadata({ source: other, start: { projectId: 'some-other-project', environment: 'emulator' }, pseudonymKey: CONFORMANCE_KEY })).rejects.toThrow(/project differs/)
        await expect(extractFirestoreMetadata({ source: other, start: start(s) })).rejects.toThrow(/pseudonymization key is required/)
      }
    })

    it('collection allow-list: other collections and system documents are refused', async () => {
      const s = await make(mainWorld().collections)
      await expect(s.getDocument('registrations' as never, 'r1', [])).rejects.toThrow(InventoryTripwireError)
      await expect(s.getDocument('system', 'reminderSettings', [])).rejects.toThrow(InventoryTripwireError)
      await expect(s.queryPage({ collection: 'payments' as never, equals: [], startAfterId: null, limit: 1, mask: [] })).rejects.toThrow(InventoryTripwireError)
    })

    it('field projection: the extracted dataset contains only allow-listed fields and no sensitive value', async () => {
      const d = await run(await make(mainWorld().collections))
      expect(validateDataset(JSON.parse(text(d))).ok).toBe(true)
      expect(text(d)).not.toMatch(CANARY)
      for (const g of d.records.galleries) expect(Object.keys(g).sort()).toEqual(['id', ...FIELD_ALLOW_LIST.mediaGalleries].sort())
      for (const e of d.records.events) expect(Object.keys(e).sort()).toEqual(['id', ...FIELD_ALLOW_LIST.events].sort())
    })

    it('access denied: recorded as an error (cause class only) and incompleteness; never silent', async () => {
      const denied = Object.assign(new Error('PERMISSION_DENIED for canary.user@example.com'), { code: 403 })
      const d = await run(await make(mainWorld().collections, { fail: p => (p === 'events/race-b-Ab12' ? denied : null) }))
      expect(d.errors).toContainEqual({ stage: 'firestore', where: 'events/race-b-Ab12', cause: 'HTTP_403' })
      expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'event race-b-Ab12 unreadable', resumable: false })
      expect(text(d)).not.toMatch(CANARY)
    })

    it('timeouts: a hanging read is bounded and recorded', async () => {
      const d = await run(await make(mainWorld().collections, { hang: p => p === 'events/race-c-Ab12' }), { perCallTimeoutMs: 50 })
      expect(d.errors).toContainEqual({ stage: 'firestore', where: 'events/race-c-Ab12', cause: 'TIMEOUT' })
      expect(d.incomplete.some(i => i.reason === 'event race-c-Ab12 unreadable')).toBe(true)
    }, 10_000)

    it('incomplete pagination: a failed later asset page is recorded, earlier records kept', async () => {
      const w = mainWorld()
      const d = await run(await make(w.collections, { fail: p => (p.startsWith('query:mediaAssets:') && p.includes(',evA,ready:') && !p.endsWith(':') ? new Error('canary page failure') : null) }), { galleryPageSize: 2 })
      expect(d.incomplete).toContainEqual({ stage: 'firestore', reason: 'asset listing failed for event race-a-Ab12 (ready)', resumable: false })
      expect(d.records.mediaAssets.filter(a => a.eventId === 'evA').length).toBe(2)            // first page kept
      expect(text(d)).not.toMatch(CANARY)
    })
  })
}

export function defineR2SourceConformance(label: string, make: (model: R2Model, hooks?: R2Hooks) => MaybeAsync<R2MetadataSource>): void {
  describe(`conformance · R2 metadata source · ${label}`, () => {
    // P2.3 A2 — fake and production identities never mix in one dataset, so the Firestore dataset each R2
    // subject runs over is built with a source of the SAME family: the fake source for a fake subject, the
    // keyless-contract simulation (a firestore-rest dataset) for a production-kind subject.
    const firestoreDone = async (w = mainWorld()) => {
      const { createFakeFirestoreSource } = await import('@/features/media-studio/inventory/extraction/fakeSources')
      const inner = createFakeFirestoreSource(w.collections)
      if ((await make(mainWorld().r2)).bucketIdentity().kind === 'fake') return { w, d: await run(inner) }
      const { simulateContractVerifiedSource } = await import('@/features/media-studio/inventory/extraction/production/firestoreAuthContract')
      const cfg = { projectId: 'registerdesk-sim1', databaseId: '(default)', approvedPrincipal: 'rd-inventory-extractor@registerdesk-sim1.iam.gserviceaccount.com' }
      const evidence = {
        // P2.3 WP-2 — the only accepted source: Cloud Shell impersonation (impersonated-adc is retired)
        credentialSource: 'cloud-shell-impersonation' as const, impersonationTarget: cfg.approvedPrincipal, delegates: [],
        tokenInfo: { email: cfg.approvedPrincipal }, tokenExpiresInSeconds: 3000, effectiveProjectId: cfg.projectId, effectiveDatabaseId: cfg.databaseId,
        grantedPermissions: ['datastore.entities.get', 'datastore.entities.list'],
      }
      return { w, d: await run(simulateContractVerifiedSource(cfg, evidence, { METADATA_SERVER_DETECTION: 'none' }, inner)) }
    }

    it('read-only surface: exactly bucketIdentity/list/head; content, URL, write, copy and delete members trip', async () => {
      const s = await make(mainWorld().r2)
      expect(Object.keys(s).sort()).toEqual([...R2_SOURCE_SURFACE].sort())
      for (const m of ['getObject', 'get', 'body', 'download', 'stream', 'signedUrl', 'getSignedUrl', 'presign', 'publicUrl', 'putObject', 'upload', 'copyObject', 'deleteObject', 'deleteObjects']) {
        expect(() => (s as unknown as Record<string, unknown>)[m], m).toThrow(InventoryTripwireError)
      }
    })

    it('identity: verified; an unverified source is refused before any call', async () => {
      const s = await make(mainWorld().r2)
      expect(s.bucketIdentity().verified).toBe(true)
      const { d } = await firestoreDone()
      const unverified: R2MetadataSource = { bucketIdentity: () => ({ kind: 'metadata-worker', verified: false, privateBucket: 'a-b', publicBucket: 'c-d', principal: null, operations: [] }), list: s.list, head: s.head }
      await expect(extractR2Metadata({ source: unverified, dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })).rejects.toThrow(/identity is not verified/)
    })

    it('LIST + HEAD only, approved photo keys only: originals, other prefixes and private listing are never requested', async () => {
      const calls: string[] = []
      const { w, d } = await firestoreDone()
      const out = await extractR2Metadata({ source: await make(w.r2, { onCall: (side, op, k) => calls.push(`${side}:${op}:${k}`) }), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
      expect(calls.length).toBeGreaterThan(0)
      expect(calls.every(c => /^(private:head|public:head|public:list):events\/[^/]+\/photos\/(medium|thumbnail)\//.test(c))).toBe(true)
      expect(calls.some(c => c.includes('/original/'))).toBe(false)
      expect(out.objects.private.every(o => !o.key.includes('/original/'))).toBe(true)
    })

    it('missing objects stay absent (never invented); lastModified is not collected', async () => {
      const { w, d } = await firestoreDone()
      const out = await extractR2Metadata({ source: await make(w.r2), dataset: sealDataset(d), integrityKey: TEST_INTEGRITY_KEY })
      const missing = (w.collections.mediaAssets['evF-a1'].renditions as Record<string, { path: string }>).medium.path
      expect(out.objects.private.some(o => o.key === missing)).toBe(false)
      expect([...out.objects.private, ...out.objects.public].every(o => o.lastModified === null)).toBe(true)
    })

    it('access denied and timeouts are recorded as errors and incompleteness, with no message leak', async () => {
      const { w, d } = await firestoreDone()
      const denied = Object.assign(new Error('AccessDenied canary-account-id'), { code: 'FORBIDDEN' })
      const out = await extractR2Metadata({ source: await make(w.r2, { fail: (side, op) => (side === 'public' && op === 'list' ? denied : null), hang: (side, op, k) => side === 'private' && op === 'head' && k.includes('race-b') }), dataset: sealDataset({ ...d, limits: { ...d.limits, perCallTimeoutMs: 50 } }), integrityKey: TEST_INTEGRITY_KEY })
      expect(new Set(out.errors.map(e => e.cause))).toEqual(new Set(['FORBIDDEN', 'TIMEOUT']))
      expect(out.extraction.r2.state).toBe('stopped')
      expect(text(out)).not.toMatch(CANARY)
    }, 10_000)

    it('listing truncation is recorded', async () => {
      const { w, d } = await firestoreDone()
      // a second object under race-a's public medium prefix, so a 1-object cap truncates it
      w.r2.public.push({ key: 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg', size: 1, contentType: 'image/jpeg', etag: 'e-extra' })
      const out = await extractR2Metadata({ source: await make(w.r2), dataset: sealDataset({ ...d, limits: { ...d.limits, maxObjectsPerPrefix: 1 } }), integrityKey: TEST_INTEGRITY_KEY })
      expect(out.incomplete.some(i => /public listing truncated for event race-a-Ab12/.test(i.reason))).toBe(true)
      expect(out.extraction.r2.state).toBe('stopped')
    })
  })
}
