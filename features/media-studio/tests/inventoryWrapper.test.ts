// RD-STORAGE-05 Phase 2C.2 — emulator-only inventory wrapper: guards, read-only surface, pagination,
// resume/checkpoints, limits, merge and planner compatibility. In-process; no global patching here
// (the process-level tripwires are exercised in child processes by inventoryIsolation.test.ts).

import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  APPLICATION_ENV_NAMES, FORBIDDEN_APP_FILES, InventoryTripwireError, checkInventoryEnvironment, forbiddenModuleReason,
  isDemoProject, parseLoopbackHost, readOnlySurface,
} from '@/features/media-studio/inventory/inventoryGuards'
import { assertAllowedFirestoreRequest, createEmulatorFirestore, decodeFields, documentsBase } from '@/features/media-studio/inventory/emulatorFirestore'
import { createMemoryObjectStore, parseStorageFixture } from '@/features/media-studio/inventory/memoryObjectStore'
import { ENV_EXAMPLE_NAMES, LIB_ENV_NAMES_NOT_IN_EXAMPLE } from './fixtures/appEnvironmentNames'
import { READER_SURFACE, createIsolatedInventoryReader } from '@/features/media-studio/inventory/isolatedInventoryReader'
import {
  CHECKPOINT_SCHEMA_VERSION, DEFAULT_INVENTORY_LIMITS, loadCheckpointForResume, runInventory, serializeCheckpoint, sha256,
  type CheckpointIdentity, type InventoryCheckpoint, type InventoryLimits, type ScanIo,
} from '@/features/media-studio/inventory/inventoryScan'
import { mergeUnverifiedReportsForTests, type MergeInput } from '@/features/media-studio/inventory/reportMerge'
import { reconcilePublicMedia, type ReconcileReport } from '@/features/media-studio/reconciliation/publicMediaReconciliation'
import { PLAN_LABEL_INCOMPLETE, PLAN_LABEL_READY, planBackfillFromUnverifiedReport, validateReconcileReport } from '@/features/media-studio/reconciliation/backfillPlanner'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './helpers/fakeFirestoreRest'
import { SIZES, buildWorld, simpleEvents, type EventSpec } from './helpers/inventoryWorld'
import { TEST_INTEGRITY_KEY } from './helpers/integrityTestKey'

const PROJECT = 'demo-rdinv-test'
const CLEAN_ENV = { PATH: 'x', SystemRoot: 'C:\\Windows', TEMP: 'C:\\t', NODE_ENV: 'test' }
const servers: FakeFirestoreRest[] = []
afterEach(async () => { while (servers.length) await servers.pop()!.close() })

async function world(events: EventSpec[], opts: Parameters<typeof buildWorld>[1] = {}) {
  const w = buildWorld(events, opts)
  const fs_ = await startFakeFirestoreRest(PROJECT, w.collections)
  servers.push(fs_)
  const text = JSON.stringify(w.fixture)
  const parsed = parseStorageFixture(text)
  if (!parsed.ok) throw new Error(parsed.error)
  const store = createMemoryObjectStore(parsed.fixture, parsed.sha256)
  const firestore = createEmulatorFirestore({ hostPort: fs_.hostPort, projectId: PROJECT })
  const identity: CheckpointIdentity = {
    mode: 'emulator', deploymentEnv: 'emulator', storage: 'fake', projectId: PROJECT, firestoreEmulatorHost: fs_.hostPort,
    privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256,
  }
  return { server: fs_, store, firestore, identity, fixture: w.fixture }
}

function memIo(): ScanIo & { files: Map<string, string> } {
  const files = new Map<string, string>()
  return { files, readText: f => files.get(path.resolve(f)) ?? null, writeTextAtomic: (f, t) => { files.set(path.resolve(f), t) } }
}
const OUT = path.resolve(os.tmpdir(), 'rd-inv-test')
const limits = (over: Partial<InventoryLimits> = {}): InventoryLimits => ({ ...DEFAULT_INVENTORY_LIMITS, ...over })
const reportsOf = (io: ReturnType<typeof memIo>, cp: InventoryCheckpoint): MergeInput[] =>
  cp.segments.map(s => { const t = io.files.get(path.join(OUT, s.reportFile))!; return { label: s.reportFile, sha256: sha256(t), raw: JSON.parse(t) } })

// ═══ 1. startup guards ════════════════════════════════════════════════════════

describe('2C.2 · environment and target guards', () => {
  const expect_ = { projectId: PROJECT, emulatorHostPort: '127.0.0.1:18085' }

  it('valid emulator-only startup: a clean environment passes', () => {
    expect(checkInventoryEnvironment(CLEAN_ENV, expect_)).toBeNull()
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, FIRESTORE_EMULATOR_HOST: '127.0.0.1:18085', GCLOUD_PROJECT: PROJECT, VERCEL_ENV: 'development' }, expect_)).toBeNull()
  })

  it('production / preview deployments are refused', () => {
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, VERCEL_ENV: 'production' }, expect_)).toMatch(/VERCEL_ENV is "production"/)
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, VERCEL_ENV: 'preview' }, expect_)).toMatch(/VERCEL_ENV is "preview"/)
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, VERCEL_URL: 'x.vercel.app' }, expect_)).toMatch(/VERCEL_URL/)
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, GCLOUD_PROJECT: 'registerdesk-c91a3' }, expect_)).toMatch(/different project/)
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' }, expect_)).toMatch(/differs/)
  })

  // RD-STORAGE Commit 1 — the names come from a TRACKED fixture: .env.example is git-ignored, so reading it failed on
  // every fresh clone and on CI.
  it('.env.local (any application variable) is refused — every variable in .env.example is covered', () => {
    const names = [...ENV_EXAMPLE_NAMES]
    expect(names.length).toBeGreaterThan(20)
    for (const n of names) {
      expect(checkInventoryEnvironment({ ...CLEAN_ENV, [n]: 'value' }, expect_), n).not.toBeNull()
    }
    expect(APPLICATION_ENV_NAMES).toEqual(expect.arrayContaining(names))
  })

  it('the tracked name list cannot drift from lib/env.ts: every declared name is listed or explicitly reviewed', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'lib/env.ts'), 'utf8')
    const declared = [...new Set([...src.matchAll(/(?:optional|required|requiredServer|optionalServer|requireEnv|env)\(\s*'([A-Z][A-Z0-9_]*)'/g)].map(m => m[1]))]
    expect(declared.length).toBeGreaterThan(20)
    const unreviewed = declared.filter(n => !ENV_EXAMPLE_NAMES.includes(n) && !LIB_ENV_NAMES_NOT_IN_EXAMPLE.includes(n))
    expect(unreviewed, 'add new lib/env.ts names to features/media-studio/tests/fixtures/appEnvironmentNames.ts').toEqual([])
  })

  it('service-account credentials, credential files and Admin fallbacks are refused', () => {
    for (const k of ['FIREBASE_SERVICE_ACCOUNT_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'CLOUDSDK_CONFIG', 'FIREBASE_TOKEN', 'FIREBASE_CONFIG', 'GCE_METADATA_HOST_TOKEN']) {
      expect(checkInventoryEnvironment({ ...CLEAN_ENV, [k]: 'x' }, expect_), k).not.toBeNull()
    }
  })

  it('real R2 credentials, endpoints and public-domain configuration are refused', () => {
    for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_BUCKET', 'R2_PUBLIC_URL', 'R2_ENDPOINT', 'AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'CLOUDFLARE_API_TOKEN', 'CF_ACCOUNT_ID', 'NEXT_PUBLIC_R2_URL']) {
      expect(checkInventoryEnvironment({ ...CLEAN_ENV, [k]: 'x' }, expect_), k).not.toBeNull()
    }
  })

  it('Sentry configuration is refused (Sentry is never initialised)', () => {
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, SENTRY_DSN: 'x' }, expect_)).not.toBeNull()
    expect(checkInventoryEnvironment({ ...CLEAN_ENV, NEXT_PUBLIC_SENTRY_DSN: 'x' }, expect_)).not.toBeNull()
  })

  it('only loopback emulator hosts and demo- projects are accepted', () => {
    expect(parseLoopbackHost('127.0.0.1:18085')).toMatchObject({ host: '127.0.0.1', port: 18085 })
    expect(parseLoopbackHost('[::1]:8080')).toMatchObject({ host: '::1', port: 8080 })
    for (const bad of ['firestore.googleapis.com:443', '10.0.0.5:8080', '127.0.0.1', 'http://127.0.0.1:8080', '0.0.0.0:8080', '127.0.0.2:8080', 'localhost:0']) expect(parseLoopbackHost(bad), bad).toBeNull()
    expect(isDemoProject('demo-rdinv-test')).toBe(true)
    for (const bad of ['registerdesk-c91a3', 'demo', 'Demo-x', '']) expect(isDemoProject(bad), bad).toBe(false)
  })

  it('the module guard refuses Firebase / Google auth / AWS / Sentry packages and credential-bearing app modules', () => {
    for (const p of ['firebase-admin', 'firebase-admin/app', 'firebase', '@google-cloud/firestore', 'google-auth-library', 'gcp-metadata', '@aws-sdk/client-s3', '@aws-sdk/s3-request-presigner', '@smithy/node-http-handler', '@sentry/node', '@sentry/nextjs']) {
      expect(forbiddenModuleReason(p, null), p).toMatch(/real Firebase\/Google\/AWS\/Sentry client/)
    }
    const root = process.cwd()
    for (const f of ['lib/env.ts', 'lib/firebase/admin.ts', 'lib/monitoring/sentry.ts', 'features/platform-storage/index.ts', 'features/platform-storage/providers/cloudflare-r2/CloudflareR2Provider.ts',
      'features/platform-storage/services/StorageService.ts', 'features/media-studio/reconciliation/reconciliationReader.ts', 'features/media-studio/repositories/assetRepo.ts',
      'features/public-gallery/services/publicGalleryService.ts', 'lib/config/resolveMediaConfig.ts', 'lib/config/businessConfigService.ts', '.env.local', '.env.emulator']) {
      expect(forbiddenModuleReason('./x', path.join(root, f)), f).not.toBeNull()
    }
    for (const f of ['features/media-studio/reconciliation/publicMediaReconciliation.ts', 'features/platform-storage/utils/paths.ts', 'lib/config/businessConfig.ts', 'lib/events/publicEventGate.ts']) {
      expect(forbiddenModuleReason('./x', path.join(root, f)), f).toBeNull()
    }
  })

  it('static import graph: the wrapper and merge commands never reach a forbidden module or external package', () => {
    const root = process.cwd()
    const seen = new Set<string>(); const externals = new Set<string>()
    const resolve = (from: string, spec: string): string | null => {
      let base: string
      if (spec.startsWith('@/')) base = path.join(root, spec.slice(2))
      else if (spec.startsWith('.')) base = path.resolve(path.dirname(from), spec)
      else { externals.add(spec); return null }
      for (const c of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), base]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
      throw new Error(`unresolved ${spec} from ${from}`)
    }
    const walk = (f: string) => {
      if (seen.has(f)) return; seen.add(f)
      const src = fs.readFileSync(f, 'utf8')
      const re = /^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/gm
      let m: RegExpExecArray | null
      while ((m = re.exec(src))) { const r = resolve(f, m[1] || m[2] || m[3]); if (r) walk(r) }
    }
    walk(path.join(root, 'scripts/inventory-emulator.ts'))
    walk(path.join(root, 'scripts/merge-reconcile-reports.ts'))
    const files = [...seen].map(f => path.relative(root, f).split(path.sep).join('/'))
    expect(files).toEqual(expect.arrayContaining(['features/media-studio/reconciliation/publicMediaReconciliation.ts', 'features/media-studio/inventory/isolatedInventoryReader.ts']))
    for (const f of seen) expect(FORBIDDEN_APP_FILES.some(re => re.test(f)), f).toBe(false)
    expect([...externals].every(e => e.startsWith('node:')), [...externals].join(',')).toBe(true)
  })
})

// ═══ 2. read-only surface ═════════════════════════════════════════════════════

describe('2C.2 · read-only operation surface and tripwires', () => {
  it('the Firestore client exposes only reads; any non-read request shape is a tripwire', () => {
    const base = documentsBase('127.0.0.1:18085', PROJECT)
    expect(() => assertAllowedFirestoreRequest(base, 'GET', `${base}/events/race-1`)).not.toThrow()
    expect(() => assertAllowedFirestoreRequest(base, 'POST', `${base}:runQuery`)).not.toThrow()
    const writes: Array<[string, string]> = [
      ['PATCH', `${base}/events/race-1`], ['DELETE', `${base}/mediaAssets/a1`], ['POST', `${base}:commit`], ['POST', `${base}:batchWrite`],
      ['POST', `${base}:beginTransaction`], ['POST', `${base}/mediaAssets`], ['GET', `${base}/registrations/r1`], ['GET', `${base}/events`],
      ['GET', `${base}/events/x/sub/y`], ['POST', `${base}:listen`], ['GET', 'http://127.0.0.1:18085/v1/projects/registerdesk-c91a3/databases/(default)/documents/events/x'],
    ]
    for (const [m, u] of writes) expect(() => assertAllowedFirestoreRequest(base, m, u), `${m} ${u}`).toThrow(InventoryTripwireError)
    const client = createEmulatorFirestore({ hostPort: '127.0.0.1:18085', projectId: PROJECT })
    expect(Object.keys(client).sort()).toEqual(['getDocument', 'queryPage'])
  })

  it('the Firestore client refuses production targets at construction', () => {
    expect(() => createEmulatorFirestore({ hostPort: 'firestore.googleapis.com:443', projectId: PROJECT })).toThrow(/loopback/)
    expect(() => createEmulatorFirestore({ hostPort: '127.0.0.1:8080', projectId: 'registerdesk-c91a3' })).toThrow(/demo-/)
  })

  it('Firestore write tripwires: a write attempt through the client fails before any request is sent', async () => {
    let sent = 0
    const client = createEmulatorFirestore({ hostPort: '127.0.0.1:18085', projectId: PROJECT, fetchImpl: (async () => { sent++; return new Response('[]') }) as typeof fetch })
    await expect(client.queryPage({ collection: 'registrations' as never, equals: [], startAfterId: null, limit: 1 })).rejects.toThrow(InventoryTripwireError)
    for (const m of ['set', 'update', 'delete', 'add', 'commit', 'batch', 'runTransaction', 'collection', 'doc']) expect((client as unknown as Record<string, unknown>)[m], m).toBeUndefined()
    expect(sent).toBe(0)
  })

  it('R2 write/copy/delete and signed/public URL tripwires on the reader; the fake store has no write member at all', async () => {
    const w = await world(simpleEvents(1))
    const reader = createIsolatedInventoryReader({ firestore: w.firestore, store: w.store, identity: { projectId: PROJECT, firestoreEmulatorHost: w.server.hostPort } })
    for (const m of ['upload', 'putObject', 'copyObject', 'copyToPublic', 'deleteObject', 'deleteFromPublic', 'publishCopy', 'unpublish', 'signedUrl', 'generateSignedUrl', 'getSignedUrl', 'publicUrl', 'repair', 'backfill', 'confirmPublicCopy', 'setDocument', 'updateDocument']) {
      expect(() => (reader as unknown as Record<string, unknown>)[m], m).toThrow(InventoryTripwireError)
    }
    expect(() => { (reader as unknown as Record<string, unknown>).upload = () => 1 }).toThrow(InventoryTripwireError)
    expect(() => { delete (reader as unknown as Record<string, unknown>).privateHead }).toThrow(InventoryTripwireError)
    expect(Object.keys(reader).sort()).toEqual([...READER_SURFACE].sort())
    expect(Object.keys(w.store).sort()).toEqual(['fixtureSha256', 'head', 'list', 'privateBucket', 'publicBucket'])
    const meta = await reader.privateHead(Object.values(w.fixture.private)[0].key)
    expect(Object.keys(meta).sort()).toEqual(['checksum', 'mimeType', 'path', 'size', 'updatedAt'])          // a key, never a URL
    await expect(reader.publicList('events/../', null, 10)).rejects.toThrow()
    await expect(reader.publicHead('events/x/certificates/a.pdf')).rejects.toThrow()
  })

  it('the storage fixture refuses URLs, endpoints, credentials and unsafe keys', () => {
    const base = { kind: 'registerdesk.inventoryStorageFixture', schemaVersion: 1, privateBucket: 'a-priv', publicBucket: 'a-pub', private: [], public: [] }
    expect(parseStorageFixture(JSON.stringify(base)).ok).toBe(true)
    for (const bad of [
      { ...base, endpoint: 'https://acct.r2.cloudflarestorage.com' }, { ...base, accessKeyId: 'x' }, { ...base, publicUrl: 'https://media.example' },
      { ...base, private: [{ key: 'events/x/photos/medium/a.jpg', size: 1, mimeType: 'image/jpeg', etag: 'e', url: 'https://x' }] },
      { ...base, private: [{ key: '../escape', size: 1, mimeType: 'image/jpeg', etag: 'e' }] },
      { ...base, publicBucket: 'a-priv' }, { ...base, schemaVersion: 2 }, { ...base, kind: 'other' },
    ]) expect(parseStorageFixture(JSON.stringify(bad)).ok, JSON.stringify(bad).slice(0, 80)).toBe(false)
  })

  it('REST value decoding matches what the reader expects', () => {
    expect(decodeFields({ a: { stringValue: 'x' }, b: { integerValue: '42' }, c: { booleanValue: false }, d: { nullValue: null }, e: { mapValue: { fields: { f: { doubleValue: 1.5 } } } }, g: { arrayValue: { values: [{ stringValue: 'y' }] } } }))
      .toEqual({ a: 'x', b: 42, c: false, d: null, e: { f: 1.5 }, g: ['y'] })
  })
})

// ═══ 3. reader parity ═════════════════════════════════════════════════════════

describe('2C.2 · isolated reader through the real engine', () => {
  it('eligibility and classification: published / draft / taken down / event-disabled / global-disabled', async () => {
    const ev = (slug: string, id: string, extra: Partial<EventSpec> = {}): EventSpec => ({ slug, eventId: id, uid: `o-${id}`, assets: [{ publish: [], confirm: [] }], ...extra })
    const w = await world([ev('pub-1', 'e1'), ev('draft-1', 'e2', { lifecycle: 'draft' }), ev('down-1', 'e3', { moderation: 'taken_down' }), ev('off-1', 'e4', { disabledByOverride: true })])
    const reader = createIsolatedInventoryReader({ firestore: w.firestore, store: w.store, identity: { projectId: PROJECT, firestoreEmulatorHost: w.server.hostPort } })
    const r = await reconcilePublicMedia(reader, { scope: { kind: 'all' }, scanId: 't' })
    const elig = Object.fromEntries(r.events.map(e => [e.eventSlug, e.eligibility]))
    expect(elig).toEqual({ 'pub-1': 'eligible', 'draft-1': 'unpublished', 'down-1': 'taken_down', 'off-1': 'gallery_disabled_event' })
    expect(r.completed).toBe(true)
    expect(r.byCode.EVENT_ELIGIBILITY_MISMATCH ?? 0).toBe(0)
    const plan = planBackfillFromUnverifiedReport(r)
    expect(plan.items.filter(i => i.class === 'COPY_REQUIRED').map(i => `${i.eventSlug}:${i.rendition}`).sort()).toEqual(['pub-1:medium', 'pub-1:thumbnail'])
    expect(plan.bytes.knownToCopy).toBe(SIZES.medium + SIZES.thumbnail)
    expect(w.server.refused).toEqual([])
    expect(w.server.requests.every(q => q.auth === 'Bearer owner' && (q.method === 'GET' || q.path.endsWith(':runQuery')))).toBe(true)

    const g = await world([ev('pub-2', 'e5')], { globalGalleryDisabled: true })
    const r2 = await reconcilePublicMedia(createIsolatedInventoryReader({ firestore: g.firestore, store: g.store, identity: { projectId: PROJECT, firestoreEmulatorHost: g.server.hostPort } }), { scope: { kind: 'all' } })
    expect(r2.events[0].eligibility).toBe('gallery_disabled_global')
  })

  it('a failed settings read is indeterminate (never defaulted to eligible)', async () => {
    const w = await world(simpleEvents(1))
    delete w.server.data.system
    const failing = createEmulatorFirestore({ hostPort: w.server.hostPort, projectId: PROJECT, fetchImpl: (async (u: string, init: RequestInit) => String(u).includes('/system/') ? new Response('{}', { status: 503 }) : fetch(u, init)) as typeof fetch })
    const r = await reconcilePublicMedia(createIsolatedInventoryReader({ firestore: failing, store: w.store, identity: { projectId: PROJECT, firestoreEmulatorHost: w.server.hostPort } }), { scope: { kind: 'all' } })
    expect(r.events[0].eligibility).toBe('unknown')
    expect(r.errors.some(e => e.cause === 'FIRESTORE_ERROR')).toBe(true)
  })
})

// ═══ 4. pagination, resume, checkpoints ═══════════════════════════════════════

describe('2C.2 · bounded, resumable scans', () => {
  it('cursor pagination: 7 events, page 2, 3 per segment → 3 contiguous segments, every event exactly once', async () => {
    const w = await world(simpleEvents(7))
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, start: { outDir: OUT, limits: limits({ maxEvents: 3, pageSize: 2 }) } })
    const cp = res.checkpoint
    expect(cp.state).toBe('covered')
    expect(cp.segments.map(s => s.eventsInspected)).toEqual([3, 3, 1])
    expect(cp.segments.map(s => [s.startGalleryCursor, s.nextGalleryCursor])).toEqual([[null, 'g03'], ['g03', 'g06'], ['g06', null]])
    expect(cp.segments.map(s => s.completed)).toEqual([false, false, true])        // boundaries are recorded, never hidden
    expect(cp.inspectedEventIds.sort()).toEqual(['ev01', 'ev02', 'ev03', 'ev04', 'ev05', 'ev06', 'ev07'])
    expect(cp.scanId).toMatch(/^inv_[a-z0-9]+_[a-f0-9]{8}$/)
    expect(cp.segments.map(s => s.segmentScanId)).toEqual([1, 2, 3].map(i => `${cp.scanId}.s00${i}`))
  })

  it('an event with galleries on both sides of a segment boundary is inspected once', async () => {
    const events = simpleEvents(4)
    events[0].galleries = ['g01', 'g05']                               // ev01 reappears after the first window
    const w = await world(events)
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, start: { outDir: OUT, limits: limits({ maxEvents: 2, pageSize: 2 }) } })
    expect(res.checkpoint.state).toBe('covered')
    const all = res.checkpoint.segments.flatMap(s => (JSON.parse(io.files.get(path.join(OUT, s.reportFile))!) as ReconcileReport).events.map(e => e.eventId))
    expect(all.sort()).toEqual(['ev01', 'ev02', 'ev03', 'ev04'])
  })

  it('resume without duplicates: interrupted after one segment, resumed from the checkpoint, equals a single full run', async () => {
    const w = await world(simpleEvents(5, 2))
    const io = memIo()
    const first = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 1, start: { outDir: OUT, limits: limits({ maxEvents: 2 }) } })
    expect(first.checkpoint.state).toBe('in_progress')
    const loaded = loadCheckpointForResume(first.checkpointPath, w.identity, io, TEST_INTEGRITY_KEY)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    const resumed = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, resume: { checkpointPath: first.checkpointPath, checkpoint: loaded.checkpoint, inspectedEventIds: loaded.inspectedEventIds } })
    expect(resumed.checkpoint.scanId).toBe(first.checkpoint.scanId)          // stable scan id
    expect(resumed.checkpoint.state).toBe('covered')
    const merged = mergeUnverifiedReportsForTests(reportsOf(io, resumed.checkpoint))
    expect(merged.ok).toBe(true)
    if (!merged.ok) return
    const ids = merged.report.inventory.map(e => `${e.assetId}/${e.rendition}`)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.length).toBe(5 * 2 * 2)
    expect(merged.report.completed).toBe(true)
    const single = await reconcilePublicMedia(createIsolatedInventoryReader({ firestore: w.firestore, store: w.store, identity: { projectId: PROJECT, firestoreEmulatorHost: w.server.hostPort } }), { scope: { kind: 'all' }, maxEvents: 100 })
    expect(ids.sort()).toEqual(single.inventory.map(e => `${e.assetId}/${e.rendition}`).sort())
  })

  it('invalid checkpoints are refused: other project, emulator, bucket, fixture, schema, limits, tampering, finished scans', async () => {
    const w = await world(simpleEvents(3))
    const io = memIo()
    const r = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 1, start: { outDir: OUT, limits: limits({ maxEvents: 1 }) } })
    const cpPath = r.checkpointPath
    const good = io.files.get(path.resolve(cpPath))!
    expect(loadCheckpointForResume(cpPath, w.identity, io, TEST_INTEGRITY_KEY).ok).toBe(true)
    const refuse = (identity: CheckpointIdentity, mutate?: (cp: InventoryCheckpoint) => void, mutateFiles?: () => void) => {
      const cp = JSON.parse(good) as InventoryCheckpoint
      mutate?.(cp)
      // P2.3 A3 — re-signed with the valid key, so the LOGIC check (not the integrity check) is what refuses it.
      io.files.set(path.resolve(cpPath), serializeCheckpoint(cp, TEST_INTEGRITY_KEY))
      mutateFiles?.()
      const out = loadCheckpointForResume(cpPath, identity, io, TEST_INTEGRITY_KEY)
      io.files.set(path.resolve(cpPath), good)
      return out.ok ? 'ACCEPTED' : out.error
    }
    expect(refuse({ ...w.identity, projectId: 'demo-other' })).toMatch(/different projectId/)
    expect(refuse({ ...w.identity, firestoreEmulatorHost: '127.0.0.1:9999' })).toMatch(/different firestoreEmulatorHost/)
    expect(refuse({ ...w.identity, privateBucket: 'other-bucket' })).toMatch(/different privateBucket/)
    expect(refuse({ ...w.identity, publicBucket: 'other-public' })).toMatch(/different publicBucket/)
    expect(refuse({ ...w.identity, fixtureSha256: 'f'.repeat(64) })).toMatch(/different fixtureSha256/)
    expect(refuse(w.identity, cp => { (cp as { schemaVersion: number }).schemaVersion = CHECKPOINT_SCHEMA_VERSION + 1 })).toMatch(/schema version/)
    expect(refuse(w.identity, cp => { cp.reportSchemaVersion = 99 })).toMatch(/different reconciliation report schema/)
    expect(refuse(w.identity, cp => { cp.limits.maxEvents = 50 })).toMatch(/different limits/)
    expect(refuse(w.identity, cp => { cp.state = 'covered' })).toMatch(/nothing to resume/)
    expect(refuse(w.identity, cp => { cp.inspectedEventIds = [] })).toMatch(/event list disagrees/)
    expect(refuse(w.identity, cp => { cp.nextGalleryCursor = 'g00' })).toMatch(/resume cursor disagrees/)
    expect(refuse(w.identity, cp => { cp.identity = { ...cp.identity, extra: 1 } as never })).toMatch(/unexpected fields/)
    const rep = path.resolve(OUT, r.checkpoint.segments[0].reportFile)
    const repText = io.files.get(rep)!
    expect(refuse(w.identity, undefined, () => io.files.set(rep, repText.replace('"completed": false', '"completed": true')))).toMatch(/altered/)
    io.files.set(rep, repText)
    expect(refuse(w.identity, undefined, () => io.files.delete(rep))).toMatch(/missing/)
    io.files.set(rep, repText)
    io.files.set(path.resolve(cpPath), '{nope'); expect(loadCheckpointForResume(cpPath, w.identity, io, TEST_INTEGRITY_KEY).ok).toBe(false); io.files.set(path.resolve(cpPath), good)
  })

  it('checkpoints and reports carry no credentials, tokens, URLs or personal data', async () => {
    const w = await world(simpleEvents(2))
    const io = memIo()
    await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 5, start: { outDir: OUT, limits: limits({ maxEvents: 1 }) } })
    for (const [f, text] of io.files) {
      expect(text, f).not.toMatch(/https?:\/\//)
      expect(text, f).not.toMatch(/Bearer|owner|X-Amz|signature|secret|password|token|@[a-z0-9.-]+\.[a-z]{2,}/i)
    }
  })
})

// ═══ 5. limits and incompleteness ═════════════════════════════════════════════

describe('2C.2 · limits are reported, never hidden', () => {
  it('asset limit reached → that event stays incomplete through resume and merge; the plan is NOT READY', async () => {
    const w = await world(simpleEvents(3, 3))
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, start: { outDir: OUT, limits: limits({ maxEvents: 2, maxAssetsPerEvent: 2 }) } })
    expect(res.checkpoint.state).toBe('covered')                       // the listing was walked to the end…
    const merged = mergeUnverifiedReportsForTests(reportsOf(io, res.checkpoint))
    if (!merged.ok) throw new Error(merged.errors.join('; '))
    expect(merged.report.completed).toBe(false)                        // …but events were not fully inspected
    expect(merged.report.incomplete.filter(i => /asset limit reached/.test(i.reason)).map(i => i.eventSlug).sort()).toEqual(['race-01-Ab12Cd', 'race-02-Ab12Cd', 'race-03-Ab12Cd'])
    const plan = planBackfillFromUnverifiedReport(merged.report)
    expect(plan.label).toBe(PLAN_LABEL_INCOMPLETE)
  })

  it('time budget: stops only between events, records a resume cursor, and the resumed scan completes the chain', async () => {
    const w = await world(simpleEvents(4, 2))
    let clock = 0
    const now = () => { clock += 1; return clock }                       // every call advances the clock
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 50, now, start: { outDir: OUT, limits: limits({ timeBudgetMs: 3 }) } })
    expect(res.checkpoint.state).toBe('covered')
    const reports = reportsOf(io, res.checkpoint).map(x => x.raw as ReconcileReport)
    expect(reports.length).toBeGreaterThan(1)
    for (const r of reports) {
      for (const i of r.incomplete) {
        expect(i.reason).toBe('time budget reached')
        expect(i.resumeGalleryCursor === null || typeof i.resumeGalleryCursor === 'string').toBe(true)  // a boundary, never a half-event
      }
      for (const e of r.events) expect(e.mediaRecords).toBe(2)          // every started event fully inspected
    }
    const merged = mergeUnverifiedReportsForTests(reportsOf(io, res.checkpoint))
    if (!merged.ok) throw new Error(merged.errors.join('; '))
    expect(merged.report.completed).toBe(true)
    expect(merged.report.counts.events).toBe(4)
  })

  it('a scan that cannot progress is marked stalled, not looped forever', async () => {
    const w = await world(simpleEvents(2))
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 5, now: (() => { let c = 0; return () => (c += 1000) })(), start: { outDir: OUT, limits: limits({ timeBudgetMs: 1 }) } })
    expect(res.checkpoint.state).toBe('stalled')
    expect(res.checkpoint.segments).toHaveLength(1)
  })
})

// ═══ 6. merge ═════════════════════════════════════════════════════════════════

describe('2C.2 · offline report merge', () => {
  async function segments(n = 5, maxEvents = 2) {
    const w = await world(simpleEvents(n, 1).map((e, i) => ({ ...e, assets: [{ publish: i % 2 ? [] : ['medium', 'thumbnail'], confirm: i % 2 ? [] : ['medium', 'thumbnail'] }] as EventSpec['assets'] })))
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 10, start: { outDir: OUT, limits: limits({ maxEvents }) } })
    return { w, io, cp: res.checkpoint, inputs: reportsOf(io, res.checkpoint) }
  }

  it('compatible inputs merge into one complete report; totals recomputed; the 2B.2 planner accepts it unchanged', async () => {
    const { inputs, w } = await segments()
    const m = mergeUnverifiedReportsForTests([...inputs].reverse())                  // order-independent
    if (!m.ok) throw new Error(m.errors.join('; '))
    expect(m.report.completed).toBe(true)
    expect(m.report.incomplete).toEqual([])
    expect(m.report.merge.resolvedBoundaries).toHaveLength(2)
    expect(m.report.coverage).toEqual({ startGalleryCursor: null, nextGalleryCursor: null, listingExhausted: true })
    expect(m.report.counts.events).toBe(5)
    expect(m.report.merge.totals).toEqual({ inventoryEntries: 10, medium: 5, thumbnail: 5, knownPrivateSourceBytes: 5 * (SIZES.medium + SIZES.thumbnail), unknownPrivateSourceSize: 0 })
    expect(m.report.environment).toMatchObject({ projectId: PROJECT, deploymentEnv: 'emulator', privateBucket: w.store.privateBucket })
    expect(validateReconcileReport(JSON.parse(JSON.stringify(m.report))).ok).toBe(true)
    const plan = planBackfillFromUnverifiedReport(m.report)
    expect(plan.label).toBe(PLAN_LABEL_READY)
    expect(plan.counts.byClass.COPY_REQUIRED).toBe(4)                     // events 2 and 4: medium + thumbnail
    expect(plan.counts.byClass.ALREADY_CONFIRMED).toBe(6)
    expect(plan.bytes.knownToCopy).toBe(2 * (SIZES.medium + SIZES.thumbnail))
    const single = await reconcilePublicMedia(createIsolatedInventoryReader({ firestore: w.firestore, store: w.store, identity: { projectId: PROJECT, firestoreEmulatorHost: w.server.hostPort } }), { scope: { kind: 'all' }, maxEvents: 100 })
    expect(planBackfillFromUnverifiedReport(single).bytes).toEqual(plan.bytes)
  })

  it('duplicate and conflicting records are rejected', async () => {
    const { inputs } = await segments()
    const dup = mergeUnverifiedReportsForTests([...inputs, { ...inputs[1], label: 'copy-of-s002.json' }])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.errors.join('\n')).toMatch(/duplicate segment|same window \(overlap\)|duplicate event/)
    const tampered = JSON.parse(JSON.stringify(inputs[2].raw)) as ReconcileReport
    tampered.coverage!.startGalleryCursor = 'g02x'                            // pretend a different window (consistently)…
    tampered.scope = { kind: 'all', galleryCursor: 'g02x' }
    const clone = JSON.parse(JSON.stringify(inputs[0].raw)) as ReconcileReport
    tampered.events.push(clone.events[0]); tampered.inventory.push({ ...clone.inventory[0], recorded: { ...clone.inventory[0].recorded, size: 1 } })
    const conflict = mergeUnverifiedReportsForTests([...inputs.slice(0, 2), { label: 'tampered', sha256: 'x', raw: tampered }])
    expect(conflict.ok).toBe(false)
    if (!conflict.ok) {
      expect(conflict.errors.join('\n')).toMatch(/duplicate event race-01/)
      expect(conflict.errors.join('\n')).toMatch(/conflicting versions of ev01-a1\/medium/)
    }
  })

  it('identity, limits and pre-2C.2 reports are refused', async () => {
    const { inputs } = await segments()
    const other = JSON.parse(JSON.stringify(inputs[1].raw)) as ReconcileReport
    other.environment.projectId = 'demo-other'
    expect(mergeUnverifiedReportsForTests([inputs[0], { label: 'o', sha256: 'x', raw: other }])).toMatchObject({ ok: false })
    const bucket = JSON.parse(JSON.stringify(inputs[1].raw)) as ReconcileReport
    bucket.environment.publicBucket = 'elsewhere'
    expect(mergeUnverifiedReportsForTests([inputs[0], { label: 'b', sha256: 'x', raw: bucket }])).toMatchObject({ ok: false })
    const lim = JSON.parse(JSON.stringify(inputs[1].raw)) as ReconcileReport
    lim.limits.maxAssetsPerEvent = 7
    expect(mergeUnverifiedReportsForTests([inputs[0], { label: 'l', sha256: 'x', raw: lim }])).toMatchObject({ ok: false })
    const legacy = JSON.parse(JSON.stringify(inputs[1].raw)) as ReconcileReport
    delete legacy.coverage
    const r = mergeUnverifiedReportsForTests([inputs[0], { label: 'legacy', sha256: 'x', raw: legacy }])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join()).toMatch(/no coverage record/)
    expect(mergeUnverifiedReportsForTests([{ label: 'v2', sha256: 'x', raw: { ...(inputs[0].raw as object), schemaVersion: 2 } }])).toMatchObject({ ok: false })
  })

  it('incomplete status is preserved: a missing middle segment, a missing first segment and an unfinished listing all stay incomplete', async () => {
    const { inputs } = await segments()
    const gap = mergeUnverifiedReportsForTests([inputs[0], inputs[2]])
    if (!gap.ok) throw new Error(gap.errors.join())
    expect(gap.report.completed).toBe(false)
    expect(gap.report.incomplete.map(i => i.reason).join('\n')).toMatch(/coverage gap/)
    expect(planBackfillFromUnverifiedReport(gap.report).label).toBe(PLAN_LABEL_INCOMPLETE)
    const noHead = mergeUnverifiedReportsForTests(inputs.slice(1))
    if (!noHead.ok) throw new Error(noHead.errors.join())
    expect(noHead.report.completed).toBe(false)
    expect(noHead.report.incomplete[0].reason).toMatch(/coverage starts after gallery g02/)
    const noTail = mergeUnverifiedReportsForTests(inputs.slice(0, 2))
    if (!noTail.ok) throw new Error(noTail.errors.join())
    expect(noTail.report.completed).toBe(false)
    expect(noTail.report.incomplete.map(i => i.reason).join('\n')).toMatch(/not walked to its end/)
    const single = mergeUnverifiedReportsForTests([inputs[0]])
    if (!single.ok) throw new Error(single.errors.join())
    expect(single.report.completed).toBe(false)
  })

  it('never invents sizes: unknown source sizes stay unknown after a merge', async () => {
    const events = simpleEvents(2).map(e => ({ ...e, assets: [{ noSource: ['medium'] as const, publish: [], confirm: [] }] as unknown as EventSpec['assets'] }))
    const w = await world(events)
    const io = memIo()
    const res = await runInventory({ firestore: w.firestore, store: w.store, identity: w.identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments: 5, start: { outDir: OUT, limits: limits({ maxEvents: 1 }) } })
    const m = mergeUnverifiedReportsForTests(reportsOf(io, res.checkpoint))
    if (!m.ok) throw new Error(m.errors.join())
    expect(m.report.merge.totals.unknownPrivateSourceSize).toBe(2)
    expect(m.report.inventory.filter(e => e.rendition === 'medium').every(e => e.privateSource.state === 'missing' && e.privateSource.size === null)).toBe(true)
    expect(m.report.errors.length + m.report.findings.length).toBeGreaterThan(0)              // findings carried over
  })
})

// keep the guard proxy honest for promise machinery
describe('2C.2 · readOnlySurface', () => {
  it('can be awaited and inspected without tripping, but any undeclared member trips', async () => {
    const s = readOnlySurface({ read: () => 1 }, 'x')
    await expect(Promise.resolve(s)).resolves.toBe(s)
    expect(() => (s as unknown as Record<string, unknown>).write).toThrow(/TRIPWIRE: x\.write/)
  })
})
