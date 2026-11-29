#!/usr/bin/env node
/**
 * scripts/merge-reconcile-reports.ts — RD-STORAGE-05 Phase 2C.2
 *
 * OFFLINE merge of reconciliation reports (the segments of one resumable inventory scan) into ONE
 * report the Phase 2B.2 planner accepts. No network at all (every connection is refused), no
 * Firebase, no AWS SDK, no Sentry, no .env file. Writes only the merged report.
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/merge-reconcile-reports.ts \
 *     --offline --checkpoint <dir>/<scanId>.checkpoint.json --output <merged.json>
 *   … --offline --input <a.report.json> --input <b.report.json> [...] --output <merged.json>
 *
 * P2.3 A3: the checkpoint and every segment report must carry a valid HMAC-SHA-256 integrity block and be
 * exactly their signed form; from a checkpoint, each report must also be the one it recorded. All of it is
 * verified BEFORE anything is merged, and the merged report is signed. The integrity key is handed over IN
 * MEMORY by the calling workflow over the Node IPC channel it opened (integrityKeyHandoff.ts) — never by an
 * argument, environment variable, stdin or file.
 *
 * Exit: 0 merged and complete · 1 merged but INCOMPLETE · 2 refused (bad input, overlap, conflict,
 * identity/limit mismatch, altered segment report).
 */

import fs from 'node:fs'
import path from 'node:path'
import { INVENTORY_MIN_NODE, inventoryNodeSupported, installModuleGuard, installNetworkGuard } from '../features/media-studio/inventory/inventoryGuards'
import { checkOutputPath, publishExclusive } from '../features/media-studio/inventory/outputPathPolicy'

const refuse = (msg: string): never => { console.error(`Refusing to merge: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const argv = process.argv.slice(2)
const inputs: string[] = []
let output: string | null = null
let checkpoint: string | null = null
let offline = false
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--offline') { offline = true; continue }
  const v = argv[i + 1]
  if (!['--input', '--output', '--checkpoint'].includes(a)) refuse(`unknown argument ${JSON.stringify(a.slice(0, 60))}.`)
  if (v === undefined || v.startsWith('--')) refuse(`${a} needs a value.`)
  if (/^\.env/.test(path.basename(v))) refuse(`${a} points at an .env file.`)
  if (a === '--input') inputs.push(path.resolve(v))
  else if (a === '--output') output = path.resolve(v)
  else checkpoint = path.resolve(v)
  i++
}
if (!offline) refuse('pass --offline (the merge never connects to anything).')
if (!output) refuse('--output <merged report JSON> is required.')
// RD-STORAGE Commit 1 — judged by the shared policy (repository/worktree incl. links, credential names, existing file).
const outputCheck = checkOutputPath(output!, { repoRoot: path.resolve(__dirname, '..') })
if (!outputCheck.ok) refuse(`--output: ${outputCheck.error}.`)
if (!checkpoint === (inputs.length === 0)) refuse('pass either --checkpoint <file> or one or more --input <report.json>, not both.')
// P2.3 A3 — the integrity key is never read from the environment; a variable that looks like one is refused.
const keyLikeEnv = Object.keys(process.env).find(k => /INTEGRITY|HMAC/i.test(k))
if (keyLikeEnv) refuse(`${keyLikeEnv} is set — the integrity key is never read from the environment (it is handed over in memory).`)

installModuleGuard()
installNetworkGuard(null)

const read = (f: string): string => { try { return fs.readFileSync(f, 'utf8') } catch { return refuse(`cannot read ${path.basename(f)}.`) } }

async function main(): Promise<void> {
  const { mergeVerifiedReports } = await import('../features/media-studio/inventory/reportMerge')
  const { formatSignedArtifact, readSignedArtifactText } = await import('../features/media-studio/inventory/integrity')
  const { receiveIntegrityKey } = await import('../features/media-studio/inventory/integrityKeyHandoff')
  let integrityKey: Uint8Array
  try { integrityKey = await receiveIntegrityKey() } catch (e) { return refuse(`${e instanceof Error ? e.message : 'the integrity key was not handed over'}.`) }
  const files: Array<{ file: string; expectedTag?: string }> = []
  if (checkpoint) {
    // The checkpoint is authenticated BEFORE its segment list is trusted.
    const v = readSignedArtifactText('checkpoint', read(checkpoint), integrityKey)
    if (!v.ok) { const why = (v as { error: string }).error; refuse(why === 'not valid JSON' ? 'the checkpoint is not valid JSON.' : `the checkpoint failed its integrity check — ${why}.`) }
    const cp = (v as Extract<typeof v, { ok: true }>).payload as { kind?: string; segments?: Array<{ reportFile: string; reportTag: string }> }
    if (cp.kind !== 'registerdesk.inventoryCheckpoint' || !Array.isArray(cp.segments) || cp.segments.length === 0) refuse('the file is not an inventory checkpoint with segments.')
    for (const s of cp.segments!) {
      if (typeof s.reportFile !== 'string' || path.basename(s.reportFile) !== s.reportFile) refuse('a checkpoint segment file name is invalid.')
      if (typeof s.reportTag !== 'string') refuse('a checkpoint segment has no report tag.')
      files.push({ file: path.join(path.dirname(checkpoint), s.reportFile), expectedTag: s.reportTag })
    }
  } else {
    for (const f of inputs) files.push({ file: f })
  }
  if (files.some(f => f.file === output)) refuse('--output must not overwrite an input report.')

  const res = mergeVerifiedReports(files.map(({ file, expectedTag }) => ({ label: path.basename(file), text: read(file), expectedTag })), integrityKey)
  if (!res.ok) {
    const errs = (res as { errors: string[] }).errors
    if (checkpoint && errs.some(e => / integrity check failed — /.test(e))) {
      console.error('Refusing to merge: a segment report has been altered since the checkpoint recorded it (integrity check failed):')
    } else console.error('Refusing to merge:')
    for (const e of errs.slice(0, 50)) console.error(`  - ${e}`)
    process.exit(2)
  }
  const merged = (res as Extract<typeof res, { ok: true }>).report
  const tmp = `${output}.tmp-${process.pid}`
  fs.writeFileSync(tmp, formatSignedArtifact('merged-report', merged), { encoding: 'utf8', flag: 'wx' })
  publishExclusive(tmp, output!)                                     // never replaces an existing file
  console.log(`merged ${merged.merge.inputs.length} report(s) → ${merged.scanId}`)
  console.log(`events ${merged.counts.events} · inventory entries ${merged.merge.totals.inventoryEntries} (medium ${merged.merge.totals.medium}, thumbnail ${merged.merge.totals.thumbnail}) · known private source bytes ${merged.merge.totals.knownPrivateSourceBytes} · unknown size ${merged.merge.totals.unknownPrivateSourceSize}`)
  console.log(`window boundaries resolved by continuation: ${merged.merge.resolvedBoundaries.length}`)
  for (const i of merged.incomplete) console.log(`INCOMPLETE: ${i.reason}${i.eventSlug ? ` (${i.eventSlug})` : ''}`)
  console.log(merged.completed ? 'merged report COMPLETE' : 'merged report INCOMPLETE — the planner will label any plan NOT READY')
  console.log(`written: ${output}`)
  process.exit(merged.completed ? 0 : 1)
}

main().catch(err => {
  console.error(`merge failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400))
  process.exit(2)
})
