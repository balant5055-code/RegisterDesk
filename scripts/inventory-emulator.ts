#!/usr/bin/env node
/**
 * scripts/inventory-emulator.ts — RD-STORAGE-05 Phase 2C.2
 *
 * EMULATOR-ONLY, READ-ONLY photo inventory wrapper. NOT APPROVED FOR PRODUCTION USE; there is no
 * production mode and no flag that enables one. It reads the Firestore EMULATOR (loopback, demo-
 * project, REST, no credentials) and a FAKE in-memory R2 loaded from a metadata fixture. It loads no
 * Firebase SDK, no AWS SDK, no Sentry, no lib/env, and writes only its own report/checkpoint files.
 *
 * Start:
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-emulator.ts \
 *     --emulator --firestore-emulator-host 127.0.0.1:18085 --project demo-rdinv-local \
 *     --storage fake --storage-fixture <fixture.json> --out-dir <dir outside the repo> [limits] [--max-segments n]
 * Resume (identity flags must be restated and must match the checkpoint):
 *   … scripts/inventory-emulator.ts --emulator --firestore-emulator-host 127.0.0.1:18085 --project demo-rdinv-local \
 *     --storage fake --storage-fixture <fixture.json> --resume <dir>/<scanId>.checkpoint.json [--max-segments n]
 *
 * Limits (start only; a resume always reuses the checkpoint's): --max-events --page-size --max-assets
 *   --max-public-pages --timeout-ms --budget-ms --max-findings --max-inventory
 * P2.3 A3: segment reports and checkpoints are HMAC-SHA-256 signed; a resume verifies them first. The
 * integrity key is handed over IN MEMORY by the calling workflow over the Node IPC channel it opened
 * (integrityKeyHandoff.ts) — never by an argument, environment variable, stdin or file.
 * Exit: 0 listing covered to the end · 1 more to do / stalled / unresumable / failed · 2 refused ·
 *       3 a tripwire fired (a forbidden module, connection or file read was attempted).
 */

import fs from 'node:fs'
import path from 'node:path'
// Relative on purpose, and the ONLY static import besides node built-ins: the guards are armed before
// any other module is resolved.
import {
  DEDICATED_PROJECT_REFUSAL, INVENTORY_MIN_NODE, inventoryNodeSupported, checkInventoryEnvironment, installModuleGuard, installNetworkGuard, isDedicatedInventoryProject, parseLoopbackHost,
} from '../features/media-studio/inventory/inventoryGuards'
import { checkOutputDir } from '../features/media-studio/inventory/outputPathPolicy'

const refuse = (msg: string): never => { console.error(`Refusing to run: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const argv = process.argv.slice(2)

const FLAGS_WITH_VALUE = new Set([
  '--firestore-emulator-host', '--project', '--storage', '--storage-fixture', '--out-dir', '--resume', '--max-segments',
  '--max-events', '--page-size', '--max-assets', '--max-public-pages', '--timeout-ms', '--budget-ms', '--max-findings', '--max-inventory',
])
const BOOLEAN_FLAGS = new Set(['--emulator'])
const LIMIT_FLAGS: Record<string, string> = {
  '--max-events': 'maxEvents', '--page-size': 'pageSize', '--max-assets': 'maxAssetsPerEvent', '--max-public-pages': 'maxPublicListPages',
  '--timeout-ms': 'perCallTimeoutMs', '--budget-ms': 'timeBudgetMs', '--max-findings': 'maxFindings', '--max-inventory': 'maxInventory',
}
const args: Record<string, string> = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--env-file' || a.startsWith('--env')) refuse('environment files are never loaded by the inventory wrapper (.env.local and every other .env file are refused).')
  if (BOOLEAN_FLAGS.has(a)) { args[a] = 'true'; continue }
  if (!FLAGS_WITH_VALUE.has(a)) refuse(`unknown argument ${JSON.stringify(a.slice(0, 60))}.`)
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) refuse(`${a} needs a value.`)
  if (/^\.env/.test(path.basename(v))) refuse(`${a} points at an .env file — environment files are refused.`)
  args[a] = v
  i++
}

if (args['--emulator'] !== 'true') refuse('pass --emulator (the emulator is the only target this wrapper supports; there is no production mode).')
const host = parseLoopbackHost(args['--firestore-emulator-host'])
if (!host) refuse('--firestore-emulator-host must be a loopback host:port (127.0.0.1 / localhost / [::1]).')
const projectId = args['--project']
if (!isDedicatedInventoryProject(projectId)) refuse(`--project: ${DEDICATED_PROJECT_REFUSAL}.`)
if (args['--storage'] !== 'fake') refuse('--storage fake is required (real R2 is never contacted).')
if (!args['--storage-fixture']) refuse('--storage-fixture <metadata fixture JSON> is required.')
if (!!args['--out-dir'] === !!args['--resume']) refuse('pass exactly one of --out-dir <dir> (new scan) or --resume <checkpoint.json>.')
if (args['--resume'] && Object.keys(LIMIT_FLAGS).some(f => args[f] !== undefined)) refuse('limits cannot be changed on resume — the checkpoint\'s limits are reused.')

const envError = checkInventoryEnvironment(process.env, { projectId: projectId!, emulatorHostPort: host!.hostPort })
if (envError) refuse(envError)
// P2.3 A3 — the integrity key is never read from the environment; a variable that looks like one is refused.
const keyLikeEnv = Object.keys(process.env).find(k => /INTEGRITY|HMAC/i.test(k))
if (keyLikeEnv) refuse(`${keyLikeEnv} is set — the integrity key is never read from the environment (it is handed over in memory).`)

// Arm the guards BEFORE anything else is loaded.
installModuleGuard()
installNetworkGuard(host!)

const repoRoot = path.resolve(__dirname, '..')
const inside = (p: string) => { const rel = path.relative(repoRoot, path.resolve(p)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }

function writeTextAtomic(file: string, text: string): void {
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
  fs.renameSync(tmp, file)
}
const readText = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

async function main(): Promise<void> {
  const { parseStorageFixture, createMemoryObjectStore } = await import('../features/media-studio/inventory/memoryObjectStore')
  const { createEmulatorFirestore } = await import('../features/media-studio/inventory/emulatorFirestore')
  const { DEFAULT_INVENTORY_LIMITS, loadCheckpointForResume, runInventory } = await import('../features/media-studio/inventory/inventoryScan')
  const { receiveIntegrityKey } = await import('../features/media-studio/inventory/integrityKeyHandoff')

  const fixtureText = readText(path.resolve(args['--storage-fixture']))
  if (fixtureText === null) refuse('the storage fixture cannot be read.')
  const fx = parseStorageFixture(fixtureText!)
  if (!fx.ok) refuse(fx.error)
  const fixture = (fx as Extract<typeof fx, { ok: true }>)
  const store = createMemoryObjectStore(fixture.fixture, fixture.sha256)
  const firestore = createEmulatorFirestore({ hostPort: host!.hostPort, projectId: projectId! })
  const identity = {
    mode: 'emulator' as const, deploymentEnv: 'emulator' as const, storage: 'fake' as const,
    projectId: projectId!, firestoreEmulatorHost: host!.hostPort,
    privateBucket: store.privateBucket, publicBucket: store.publicBucket, fixtureSha256: store.fixtureSha256,
  }
  const maxSegments = args['--max-segments'] ? Number(args['--max-segments']) : 1
  if (!Number.isSafeInteger(maxSegments) || maxSegments < 1 || maxSegments > 1000) refuse('--max-segments must be an integer 1–1000.')

  // Every argument, path and limit check happens BEFORE the key is requested.
  const cpPath = args['--resume'] ? path.resolve(args['--resume']) : null
  if (cpPath && inside(cpPath)) refuse('the checkpoint must live outside the repository.')
  // RD-STORAGE Commit 1 — judged by REAL location (symlinks / junctions resolved) with the shared policy.
  if (cpPath) { const c = checkOutputDir(path.dirname(cpPath), { repoRoot }); if (!c.ok) refuse(`--resume: ${c.error}.`) }
  const outDirCheck = cpPath ? null : checkOutputDir(args['--out-dir'], { repoRoot })
  if (outDirCheck && !outDirCheck.ok) refuse(`--out-dir must be outside the repository and other protected locations — ${outDirCheck.error} (inventory output is never committed).`)
  const outDir = outDirCheck && outDirCheck.ok ? outDirCheck.path : null
  if (outDir && inside(outDir)) refuse('--out-dir must be outside the repository (inventory output is never committed).')
  const limits = { ...DEFAULT_INVENTORY_LIMITS }
  if (outDir) {
    for (const [flag, key] of Object.entries(LIMIT_FLAGS)) {
      if (args[flag] === undefined) continue
      const n = Number(args[flag])
      if (!Number.isSafeInteger(n) || n < 1) refuse(`${flag} must be a positive integer.`)
      ;(limits as Record<string, number>)[key] = n
    }
  }

  // P2.3 A3 — reports and checkpoints are signed / verified with a key handed over IN MEMORY (IPC).
  let integrityKey: Uint8Array
  try { integrityKey = await receiveIntegrityKey() } catch (e) { return refuse(`${e instanceof Error ? e.message : 'the integrity key was not handed over'}.`) }

  // RD-STORAGE Commit 1 — the emulator must hold exactly what was imported, from a fresh enough dataset: the signed
  // import marker verifies, the fixture is the one the import wrote, no document changed since, age ≤ 30 days.
  const { verifyImportMarker } = await import('../features/media-studio/inventory/datasetProvenance')
  const marker = await verifyImportMarker({ reader: firestore, integrityKey, projectId: projectId!, fixtureSha256: store.fixtureSha256, nowMs: Date.now() })
  if (!marker.ok) refuse(`${(marker as { error: string }).error}.`)
  const scanIdentity = { ...identity, provenance: (marker as Extract<typeof marker, { ok: true }>).provenance }

  let result: Awaited<ReturnType<typeof runInventory>>
  if (cpPath) {
    const loaded = loadCheckpointForResume(cpPath, scanIdentity, { readText, writeTextAtomic }, integrityKey)
    if (!loaded.ok) refuse(loaded.error)
    const ok = loaded as Extract<typeof loaded, { ok: true }>
    result = await runInventory({ firestore, store, identity: scanIdentity, io: { readText, writeTextAtomic }, maxSegments, integrityKey, resume: { checkpointPath: cpPath, checkpoint: ok.checkpoint, inspectedEventIds: ok.inspectedEventIds } })
  } else {
    fs.mkdirSync(outDir!, { recursive: true })
    result = await runInventory({ firestore, store, identity: scanIdentity, io: { readText, writeTextAtomic }, maxSegments, integrityKey, start: { outDir: outDir!, limits } })
  }

  const cp = result.checkpoint
  console.log('EMULATOR-ONLY INVENTORY — NOT APPROVED FOR PRODUCTION · read-only · no writes')
  console.log(`scan ${cp.scanId} · project ${cp.identity.projectId} · emulator ${cp.identity.firestoreEmulatorHost} · fake storage ${cp.identity.privateBucket} / ${cp.identity.publicBucket}`)
  for (const s of result.segmentsRun) {
    console.log(`segment ${s.segmentScanId}: events ${s.eventsInspected} · after ${s.startGalleryCursor ?? '(start)'} → ${s.listingExhausted ? '(end of listing)' : s.nextGalleryCursor ?? '(unresumable)'} · ${s.completed ? 'complete' : 'INCOMPLETE'}`)
    for (const r of s.incompleteReasons) console.log(`  incomplete: ${r}`)
  }
  console.log(`state: ${cp.state} · segments ${cp.segments.length} · events inspected ${cp.inspectedEventIds.length}`)
  if (cp.state === 'covered') {
    const allComplete = cp.segments.every(s => s.completed || s.incompleteReasons.every(r => /^(event limit reached|time budget reached)/.test(r)))
    console.log(allComplete ? 'the gallery listing was walked to its end; merge the segment reports to check completeness' : 'the listing was walked to its end, but some events were NOT fully inspected (see "incomplete" above)')
  } else if (cp.state === 'in_progress') {
    console.log(`resume with: --resume ${result.checkpointPath}`)
  }
  console.log(`checkpoint: ${result.checkpointPath}`)
  process.exit(cp.state === 'covered' ? 0 : 1)
}

main().catch(err => {
  console.error(`inventory failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400))
  process.exit(err instanceof Error && err.name === 'InventoryTripwireError' ? 3 : 1)
})
