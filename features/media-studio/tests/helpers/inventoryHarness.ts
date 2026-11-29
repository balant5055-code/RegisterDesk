// Test helper — wires a fake emulator world into the isolated inventory reader / scan runner, with
// optional failure injection on Firestore requests and storage calls. Test-only.

import path from 'node:path'
import os from 'node:os'
import { createEmulatorFirestore, type EmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import { createMemoryObjectStore, parseStorageFixture, type MemoryObjectStore } from '@/features/media-studio/inventory/memoryObjectStore'
import { DEFAULT_INVENTORY_LIMITS, runInventory, sha256, type CheckpointIdentity, type InventoryCheckpoint, type InventoryLimits, type ScanIo } from '@/features/media-studio/inventory/inventoryScan'
import type { MergeInput } from '@/features/media-studio/inventory/reportMerge'
import { startFakeFirestoreRest, type FakeFirestoreRest } from './fakeFirestoreRest'
import { buildWorld, type EventSpec } from './inventoryWorld'
import { TEST_INTEGRITY_KEY, testProvenance } from './integrityTestKey'

export const OUT = path.resolve(os.tmpdir(), 'rd-inv-harness')
export const limits = (over: Partial<InventoryLimits> = {}): InventoryLimits => ({ ...DEFAULT_INVENTORY_LIMITS, ...over })

export interface Harness {
  server: FakeFirestoreRest; firestore: EmulatorFirestore; store: MemoryObjectStore; identity: CheckpointIdentity
  io: ScanIo & { files: Map<string, string> }
  run(l: Partial<InventoryLimits>, maxSegments?: number): Promise<InventoryCheckpoint>
  segments(cp: InventoryCheckpoint): MergeInput[]
}

export async function harness(events: EventSpec[], opts: {
  project?: string
  world?: Parameters<typeof buildWorld>[1]
  /** Return a Response to fail this Firestore request, or null to pass it through. */
  failFirestore?: (url: string, body: string) => Response | null
  /** Throw to fail a storage call. */
  failStorage?: (op: 'head' | 'list', side: 'private' | 'public', key: string) => void
  register: (s: FakeFirestoreRest) => void
  /** RD-STORAGE Commit 1 — the source dataset's extraction time (default: one hour ago). */
  extractedAt?: string
}): Promise<Harness> {
  const project = opts.project ?? 'demo-rdinv-test'
  const w = buildWorld(events, opts.world)
  const server = await startFakeFirestoreRest(project, w.collections)
  opts.register(server)
  const parsed = parseStorageFixture(JSON.stringify(w.fixture))
  if (!parsed.ok) throw new Error(parsed.error)
  const base = createMemoryObjectStore(parsed.fixture, parsed.sha256)
  const store: MemoryObjectStore = opts.failStorage ? {
    ...base,
    async head(side, key) { opts.failStorage!('head', side, key); return base.head(side, key) },
    async list(side, prefix, cursor, limit) { opts.failStorage!('list', side, prefix); return base.list(side, prefix, cursor, limit) },
  } : base
  const fetchImpl = opts.failFirestore
    ? (async (u: string, init: RequestInit) => opts.failFirestore!(String(u), String(init?.body ?? '')) ?? fetch(u, init)) as typeof fetch
    : undefined
  const firestore = createEmulatorFirestore({ hostPort: server.hostPort, projectId: project, fetchImpl })
  const identity: CheckpointIdentity = {
    mode: 'emulator', deploymentEnv: 'emulator', storage: 'fake', projectId: project, firestoreEmulatorHost: server.hostPort,
    privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256,
    provenance: testProvenance(store.fixtureSha256, opts.extractedAt),
  }
  const files = new Map<string, string>()
  const io = { files, readText: (f: string) => files.get(path.resolve(f)) ?? null, writeTextAtomic: (f: string, t: string) => { files.set(path.resolve(f), t) } }
  return {
    server, firestore, store, identity, io,
    async run(l, maxSegments = 50) {
      return (await runInventory({ firestore, store, identity, io, integrityKey: TEST_INTEGRITY_KEY, maxSegments, start: { outDir: OUT, limits: limits(l) } })).checkpoint
    },
    segments(cp) {
      return cp.segments.map(s => { const t = files.get(path.join(OUT, s.reportFile))!; return { label: s.reportFile, sha256: sha256(t), raw: JSON.parse(t) } })
    },
  }
}

/** Deep clone + mutate a merge input's report (adversarial tampering). */
export function tamper(input: MergeInput, mutate: (r: Record<string, any>) => void, label = `${input.label}~tampered`): MergeInput { // eslint-disable-line @typescript-eslint/no-explicit-any
  const raw = JSON.parse(JSON.stringify(input.raw))
  mutate(raw)
  return { label, sha256: 'tampered', raw }
}
