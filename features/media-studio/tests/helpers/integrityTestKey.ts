// P2.3 A3 — the in-memory integrity key used by the offline inventory tests, and a child-process runner that
// hands it to an inventory CLI over the IPC channel (never argv, env or a file). Test-only; not a secret.

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { signArtifact } from '@/features/media-studio/inventory/integrity'
import { createEmulatorFirestore } from '@/features/media-studio/inventory/emulatorFirestore'
import { IMPORT_MARKER_COLLECTION, IMPORT_MARKER_ID, buildImportMarker, type DatasetProvenance } from '@/features/media-studio/inventory/datasetProvenance'
import { serveIntegrityKey } from '@/features/media-studio/inventory/integrityKeyHandoff'

export const TEST_INTEGRITY_KEY = new Uint8Array(Buffer.from('a3-test-integrity-key-never-a-pseudonym-key-0123456789'))
export const OTHER_INTEGRITY_KEY = new Uint8Array(Buffer.from('a3-other-integrity-key-for-wrong-key-tests-9876543210'))

/**
 * RD-STORAGE Commit 1 — a valid source-dataset provenance for library-level scans (extracted one hour ago unless
 * stated). Scans through the CLI get theirs from a REAL signed import marker (seedImportMarker below).
 */
export function testProvenance(fixtureSha256: string, extractedAt: string = new Date(Date.now() - 3_600_000).toISOString()): DatasetProvenance {
  return { datasetId: 'ds_testabc1_0a1b2c3d', extractedAt, datasetTag: 'a'.repeat(64), fixtureSha256 }
}

/** RD-STORAGE Commit 1 — writes a genuine signed import marker into a fake emulator (as the importer would). */
export async function seedImportMarker(server: { hostPort: string; data: Record<string, Record<string, Record<string, unknown>>> }, projectId: string, fixtureText: string, extractedAt?: string): Promise<DatasetProvenance> {
  const provenance = testProvenance(createHash('sha256').update(fixtureText).digest('hex'), extractedAt)
  const reader = createEmulatorFirestore({ hostPort: server.hostPort, projectId })
  const m = await buildImportMarker({ reader, integrityKey: TEST_INTEGRITY_KEY, projectId, provenance, nowMs: Date.now() })
  ;(server.data[IMPORT_MARKER_COLLECTION] ??= {})[IMPORT_MARKER_ID] = m.data
  return provenance
}

/**
 * P2.3 A3.1 — a dataset as a stored artefact would be: signed with the test integrity key. Extraction
 * resume and R2 extraction only accept signed datasets. Non-objects pass through unchanged so tests of
 * malformed input still reach the integrity check.
 */
export function sealDataset<T>(d: T): T {
  return (d && typeof d === 'object' && !Array.isArray(d) ? signArtifact('dataset', d as object, TEST_INTEGRITY_KEY) : d) as T
}

export type RunResult = { status: number | null; stdout: string; stderr: string }

/**
 * Runs `jiti script args` in a child process. With `key`, the child gets an IPC channel and the key is
 * handed over in memory when it asks; without, the child has no key channel at all.
 */
export function runInventoryCli(jiti: string, cwd: string, script: string, args: string[], env: NodeJS.ProcessEnv, key?: Uint8Array): Promise<RunResult> {
  return new Promise(resolve => {
    const p = spawn(process.execPath, [jiti, script, ...args], { cwd, env, stdio: key ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'] })
    if (key) serveIntegrityKey(p, key)
    let stdout = '', stderr = ''
    p.stdout!.on('data', d => { stdout += d }); p.stderr!.on('data', d => { stderr += d })
    const timer = setTimeout(() => p.kill(), 90_000)
    p.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
  })
}
