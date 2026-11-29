#!/usr/bin/env node
/**
 * scripts/import-inventory-dataset.ts — RD-STORAGE-07 Phase 2C.4
 *
 * Imports a SANITIZED inventory dataset into the local Firestore EMULATOR and writes the matching
 * fake-storage fixture for scripts/inventory-emulator.ts. EMULATOR-ONLY: loopback host, demo-
 * project, no credentials, no Firebase SDK, no Cloudflare, no Vercel. Never imports into production.
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/import-inventory-dataset.ts \
 *     --emulator --firestore-emulator-host 127.0.0.1:18086 --project demo-rdinv-local \
 *     --dataset <dataset.json> --fixture-out <storage-fixture.json> \
 *     [--allow-incomplete-test-only] [--reset-emulator-test-only]
 *
 * P2.3 A3: the dataset must carry a valid HMAC-SHA-256 integrity block. The integrity key is handed over IN
 * MEMORY by the calling workflow over the Node IPC channel it opened (integrityKeyHandoff.ts) — never by an
 * argument, environment variable, stdin or file. Run without that channel, the import refuses.
 *
 * Exit: 0 imported (complete, no investigation findings) · 1 imported but investigation required /
 * incomplete (test-only override) · 2 refused · 3 tripwire.
 */

import fs from 'node:fs'
import path from 'node:path'
import { checkOutputPath, publishExclusive } from '../features/media-studio/inventory/outputPathPolicy'
import { DEDICATED_PROJECT_REFUSAL, INVENTORY_MIN_NODE, inventoryNodeSupported, checkInventoryEnvironment, installModuleGuard, installNetworkGuard, isDedicatedInventoryProject, parseLoopbackHost } from '../features/media-studio/inventory/inventoryGuards'

const refuse = (msg: string): never => { console.error(`Refusing to import: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const argv = process.argv.slice(2)
const VALUE = new Set(['--firestore-emulator-host', '--project', '--dataset', '--fixture-out'])
const BOOL = new Set(['--emulator', '--allow-incomplete-test-only', '--reset-emulator-test-only'])
const args: Record<string, string> = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a.startsWith('--env')) refuse('environment files are never loaded (.env.local and every other .env file are refused).')
  if (BOOL.has(a)) { args[a] = 'true'; continue }
  if (!VALUE.has(a)) refuse(`unknown argument ${JSON.stringify(a.slice(0, 60))}.`)
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) refuse(`${a} needs a value.`)
  if (/^\.env/.test(path.basename(v))) refuse(`${a} points at an .env file.`)
  args[a] = v; i++
}
if (args['--emulator'] !== 'true') refuse('pass --emulator (the local emulator is the only import target; there is no production mode).')
const host = parseLoopbackHost(args['--firestore-emulator-host'])
if (!host) refuse('--firestore-emulator-host must be a loopback host:port.')
if (!isDedicatedInventoryProject(args['--project'])) refuse(`--project: ${DEDICATED_PROJECT_REFUSAL}.`)
if (!args['--dataset'] || !args['--fixture-out']) refuse('--dataset <file> and --fixture-out <file> are required.')
const envError = checkInventoryEnvironment(process.env, { projectId: args['--project'], emulatorHostPort: host!.hostPort })
if (envError) refuse(envError)
// P2.3 A3 — the integrity key is never read from the environment; a variable that looks like one is refused.
const keyLikeEnv = Object.keys(process.env).find(k => /INTEGRITY|HMAC/i.test(k))
if (keyLikeEnv) refuse(`${keyLikeEnv} is set — the integrity key is never read from the environment (it is handed over in memory).`)

installModuleGuard()
installNetworkGuard(host!)

const repoRoot = path.resolve(__dirname, '..')
const inside = (p: string) => { const rel = path.relative(repoRoot, path.resolve(p)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)) }
if (inside(args['--dataset']) || inside(args['--fixture-out'])) refuse('the dataset and fixture must live outside the repository (they are never committed).')
// RD-STORAGE Commit 1 — the fixture output through the shared policy (real location incl. links, credential names,
// never an existing file), BEFORE the key is requested.
const fixtureOut = checkOutputPath(args['--fixture-out'], { repoRoot })
if (!fixtureOut.ok) refuse(`--fixture-out: ${fixtureOut.error}.`)

async function main(): Promise<void> {
  const { importDataset, ImportRefusal } = await import('../features/media-studio/inventory/extraction/datasetImporter')
  const { createEmulatorSeeder } = await import('../features/media-studio/inventory/extraction/emulatorSeeder')
  const { checkDatasetByteLength } = await import('../features/media-studio/inventory/extraction/datasetSchema')
  // P2.3 A1.1 — the size is checked from the file's metadata BEFORE it is read, and again on the bytes
  // actually read BEFORE JSON.parse; oversized input is never parsed.
  const datasetPath = path.resolve(args['--dataset'])
  let stat: fs.Stats
  try { stat = fs.statSync(datasetPath) } catch { return refuse('the dataset cannot be read as JSON.') }
  if (!stat.isFile()) refuse('the dataset cannot be read as JSON.')
  const tooLarge = checkDatasetByteLength(stat.size)
  if (tooLarge) refuse(`${tooLarge}.`)
  let bytes: Buffer
  try { bytes = fs.readFileSync(datasetPath) } catch { return refuse('the dataset cannot be read as JSON.') }
  const tooLargeRead = checkDatasetByteLength(bytes.byteLength)
  if (tooLargeRead) refuse(`${tooLargeRead}.`)
  let text: string
  let raw: unknown
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); raw = JSON.parse(text) } catch { return refuse('the dataset cannot be read as JSON.') }
  // P2.3 A3 — the integrity key arrives IN MEMORY from the calling workflow (IPC); never argv, env or a file.
  // The dataset is authenticated (HMAC + exact signed form) BEFORE anything in it is validated, trusted or
  // written; importDataset then verifies again, strips the integrity block and validates the whole dataset.
  const { receiveIntegrityKey } = await import('../features/media-studio/inventory/integrityKeyHandoff')
  const { formatSignedArtifact, verifyArtifact } = await import('../features/media-studio/inventory/integrity')
  let integrityKey: Uint8Array
  try { integrityKey = await receiveIntegrityKey() } catch (e) { return refuse(`${e instanceof Error ? e.message : 'the integrity key was not handed over'}.`) }
  const auth = verifyArtifact('dataset', raw, integrityKey)
  if (!auth.ok) refuse(`dataset: integrity check failed — ${(auth as { error: string }).error}.`)
  if (formatSignedArtifact('dataset', raw as object) !== text) refuse('dataset: integrity check failed — the file is not exactly its signed form (it was modified after signing).')
  const seeder = createEmulatorSeeder({ hostPort: host!.hostPort, projectId: args['--project'] })
  const { createEmulatorFirestore } = await import('../features/media-studio/inventory/emulatorFirestore')
  const markerReader = createEmulatorFirestore({ hostPort: host!.hostPort, projectId: args['--project'] })
  try {
    const r = await importDataset({ raw, integrityKey, seeder, marker: { reader: markerReader, projectId: args['--project'] }, allowIncompleteTestOnly: args['--allow-incomplete-test-only'] === 'true', resetTestOnly: args['--reset-emulator-test-only'] === 'true' })
    const out = (fixtureOut as { path: string }).path
    const tmp = `${out}.tmp-${process.pid}`
    // RD-STORAGE Commit 1 — exactly the text the import marker fingerprints; published without replacing anything.
    fs.writeFileSync(tmp, r.fixtureText, { flag: 'wx', mode: 0o600 }); publishExclusive(tmp, out)
    console.log('EMULATOR-ONLY IMPORT — sanitized dataset · no production access')
    console.log(`dataset ${r.datasetId} (extracted ${r.provenance.extractedAt}) → emulator ${host!.hostPort} (${args['--project']}) · signed import marker written`)
    console.log(`written: galleries ${r.written.galleries} · events ${r.written.events} · settings ${r.written.mediaSettings} · businessConfiguration ${r.written.businessConfiguration} · assets ${r.written.mediaAssets}`)
    console.log(`fixture: private ${r.fixture.private.length} · public ${r.fixture.public.length} objects → ${out}`)
    console.log(`dataset findings: ${Object.entries(r.findings).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}`)
    console.log(r.complete ? 'dataset complete' : 'dataset INCOMPLETE (imported under the test-only override)')
    process.exit(r.investigationRequired ? 1 : 0)
  } catch (err) {
    if (err instanceof ImportRefusal) { console.error('Refusing to import:'); for (const x of err.reasons.slice(0, 20)) console.error(`  - ${x}`); process.exit(2) }
    throw err
  }
}
main().catch(err => { console.error(`import failed: ${err instanceof Error ? err.message.slice(0, 200) : 'error'}`); process.exit(err instanceof Error && err.name === 'InventoryTripwireError' ? 3 : 1) })
