#!/usr/bin/env node
/**
 * scripts/plan-public-backfill.ts — RD-STORAGE-04 Phase 2B.2 · P2.3 A3.1
 *
 * OFFLINE, DRY-RUN backfill PLANNER. Reads ONE signed MERGED reconciliation report (written by
 * scripts/merge-reconcile-reports.ts) and writes a plan (JSON + Markdown). It loads no Firebase, no
 * S3 client, reads no .env file and contacts nothing. There is no execution / repair mode: the plan
 * authorizes NO writes.
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" npx --no-install jiti scripts/plan-public-backfill.ts \
 *     --dry-run --input <merged-report.json> --output <plan.json>
 *
 *   --dry-run          REQUIRED (the only mode that exists)
 *   --input <path>     REQUIRED signed merged report (integrity artefact 'merged-report')
 *   --output <path>    REQUIRED plan JSON path; the Markdown plan is written next to it (.md)
 *
 * P2.3 A3.1: the report is HMAC-SHA-256 verified (artefact type, exact signed form, key) BEFORE any of its
 * data is used. Unsigned reports — including Phase 2B single reports from reconcile-public-media.ts — wrong
 * keys and modified reports are refused. The integrity key is handed over IN MEMORY by the calling workflow
 * over the Node IPC channel it opened (integrityKeyHandoff.ts) — never by an argument, environment
 * variable, stdin or file. Run without that channel, the planner refuses.
 *
 * Exit codes: 0 plan READY_FOR_REVIEW · 1 plan produced but NOT_READY · 2 refused (bad flags / input).
 */

import fs   from 'node:fs'
import path from 'node:path'
import { formatBackfillPlanMarkdown } from '../features/media-studio/reconciliation/backfillPlanner'
import { planBackfillFromSignedMergedReport } from '../features/media-studio/inventory/verifiedPlanner'
import { receiveIntegrityKey } from '../features/media-studio/inventory/integrityKeyHandoff'
import { INVENTORY_MIN_NODE, inventoryNodeSupported } from '../features/media-studio/inventory/inventoryGuards'
import { checkOutputPath, writeFileExclusive } from '../features/media-studio/inventory/outputPathPolicy'

const argv = process.argv.slice(2)
const refuse = (msg: string): never => { console.error(`Refusing to plan: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const value = (name: string): string | null => {
  const i = argv.indexOf(name)
  if (i === -1) return null
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : null
}

if (!argv.includes('--dry-run')) refuse('pass --dry-run (planning is the only mode; nothing is ever executed).')
const input  = value('--input')  ?? refuse('--input <signed merged report JSON> is required.')
const output = value('--output') ?? refuse('--output <plan JSON path> is required.')
const inPath  = path.resolve(input)
const outJson = path.resolve(output)
const outMd   = outJson.replace(/\.json$/i, '') + '.md'
if (outJson === inPath || outMd === inPath) refuse('--output must not overwrite the input report.')
if (/(^|[\\/])\.env(\.|$)/.test(outJson)) refuse('--output must not target an .env file.')
// RD-STORAGE Commit 1 — both outputs through the shared policy (repository/worktree incl. links, credential names,
// existing files) BEFORE the key is requested; both are then created exclusively.
const repoRoot = path.resolve(__dirname, '..')
const jsonCheck = checkOutputPath(outJson, { repoRoot })
if (!jsonCheck.ok) refuse(`--output: ${jsonCheck.error}.`)
const mdCheck = checkOutputPath(outMd, { repoRoot, extensions: ['.md'] })
if (!mdCheck.ok) refuse(`--output (Markdown companion): ${mdCheck.error}.`)
// P2.3 A3.1 — the integrity key is never read from the environment; a variable that looks like one is refused.
const keyLikeEnv = Object.keys(process.env).find(k => /INTEGRITY|HMAC/i.test(k))
if (keyLikeEnv) refuse(`${keyLikeEnv} is set — the integrity key is never read from the environment (it is handed over in memory).`)

async function main(): Promise<void> {
  let text = ''
  try { text = fs.readFileSync(inPath, 'utf8') } catch (err) {
    refuse(`the input could not be read as JSON (${err instanceof Error ? err.message.slice(0, 120) : 'unreadable'}).`)
  }
  let integrityKey: Uint8Array
  try { integrityKey = await receiveIntegrityKey() } catch (e) { return refuse(`${e instanceof Error ? e.message : 'the integrity key was not handed over'}.`) }

  // Verified BEFORE any report data is used.
  const res = planBackfillFromSignedMergedReport(text, integrityKey)
  if (!res.ok) refuse(`${(res as { error: string }).error}.`)
  const plan = (res as Extract<typeof res, { ok: true }>).plan

  writeFileExclusive((jsonCheck as { path: string }).path, JSON.stringify(plan, null, 2))
  writeFileExclusive((mdCheck as { path: string }).path, formatBackfillPlanMarkdown(plan))

  console.log(`${plan.label}`)
  console.log(`plan ${plan.planId} from scan ${plan.source.scanId} · readiness ${plan.readiness} · writes authorized: no`)
  console.log(`copy ${plan.counts.byClass.COPY_REQUIRED} · confirm ${plan.counts.byClass.CONFIRMATION_REQUIRED} · investigate ${plan.counts.byClass.INVESTIGATION_REQUIRED} · unavailable ${plan.counts.byClass.PUBLIC_STORAGE_UNAVAILABLE} · excluded ${plan.counts.byClass.NOT_ELIGIBLE} · confirmed ${plan.counts.byClass.ALREADY_CONFIRMED}`)
  console.log(`known bytes to copy ${plan.bytes.knownToCopy} (medium ${plan.bytes.medium}, thumbnail ${plan.bytes.thumbnail}) · unknown size ${plan.bytes.unknownSizeCount}`)
  for (const b of plan.blockers) console.log(`BLOCKER: ${b}`)
  console.log(`written: ${outJson}\n         ${outMd}`)
  process.exit(plan.readiness === 'READY_FOR_REVIEW' ? 0 : 1)
}

main().catch(err => {
  console.error(`planning failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 400))
  process.exit(2)
})
