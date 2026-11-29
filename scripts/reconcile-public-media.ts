#!/usr/bin/env node
/**
 * scripts/reconcile-public-media.ts — RD-STORAGE-04 Phase 2B.1 / 2B.1.1
 *
 * READ-ONLY, EMULATOR-ONLY reconciliation of private/public photo storage against media records and
 * event eligibility. It WRITES NOTHING (no R2 object, no Firestore document) and has no repair mode,
 * no schedule and no production option. Recommendations in the report are descriptive only.
 *
 *   JITI_TSCONFIG_PATHS=true npx --no-install jiti scripts/reconcile-public-media.ts \
 *     --read-only --env-file .env.emulator [options]
 *
 *   --read-only            REQUIRED.
 *   --env-file <path>      REQUIRED. No default: .env.local is never loaded. The file is authoritative
 *                          for every connection variable; a differing shell value is refused (the shell
 *                          may only point the emulator HOSTS at another loopback port).
 *   --expect-project <id>  the expected Firebase emulator project (default demo-rdinv-local; must be a dedicated
 *                          demo-rdinv-… project — the shared demo-registerdesk development emulator is refused)
 *   --event <slug>         scan ONE event (default: all events, bounded)
 *   --gallery-cursor <id>  resume an all-events scan from a previous report's resume cursor
 *   --max-events <n> (25)  --page-size <n> (100)  --max-assets <n> (3000)  --max-public-pages <n> (20)
 *   --timeout-ms <n> (10000 per call)  --budget-ms <n> (50000)  --max-findings <n> (2000)
 *   --json <path>          also write the JSON report to this local file
 *
 * Refuses (exit 2) — see features/media-studio/reconciliation/cliPreflight.ts — unless the Firestore
 * EMULATOR is configured on loopback, the Admin project is the expected demo project, and NO R2
 * credential / public bucket is configured (so Cloudflare R2 is never contacted; private and public
 * inspection are reported as SKIPPED). Output: banner, human summary, JSON. No URLs, no secrets.
 */

import fs   from 'node:fs'
import path from 'node:path'
// Relative on purpose: the safety preflight must not depend on alias resolution.
import { INVENTORY_MIN_NODE, formatPreflightBanner, inventoryNodeSupported, runPreflight } from '../features/media-studio/reconciliation/cliPreflight'

if (!inventoryNodeSupported()) {
  console.error(`Refusing to run: Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
  process.exit(2)
}

const argv = process.argv.slice(2)
const preflight = runPreflight({
  argv,
  shellEnv: { ...process.env },
  readFile: p => { try { return fs.readFileSync(path.resolve(process.cwd(), p), 'utf8') } catch { return null } },
})
if (!preflight.ok) {
  console.error(preflight.error)
  process.exit(preflight.exitCode)
}
// Apply EXACTLY the environment the preflight decided — before any module that reads it is loaded.
for (const [k, v] of Object.entries(preflight.apply)) process.env[k] = v
console.log(formatPreflightBanner(preflight))

function arg(name: string): string | undefined {
  const i = argv.indexOf(name)
  return i === -1 ? undefined : argv[i + 1]
}
const num = (name: string) => { const v = arg(name); return v === undefined ? undefined : Number(v) }

async function main(): Promise<void> {
  const ok = preflight as Extract<typeof preflight, { ok: true }>
  // RD-STORAGE Commit 1 — the report file is judged BEFORE anything is scanned: never inside the repository or a
  // worktree (also through symlinks/junctions), never an .env / credential name, never an existing file.
  const { checkOutputPath, writeFileExclusive } = await import('../features/media-studio/inventory/outputPathPolicy')
  const jsonArg = arg('--json')
  const jsonOut = jsonArg === undefined ? null : checkOutputPath(jsonArg, { repoRoot: path.resolve(__dirname, '..') })
  if (jsonOut && !jsonOut.ok) {
    console.error(`Refusing to run: --json: ${jsonOut.error}.`)
    process.exit(2)
  }
  const { reconcilePublicMedia, formatReconcileSummary } = await import('@/features/media-studio/reconciliation/publicMediaReconciliation')
  const { createReconciliationReader } = await import('@/features/media-studio/reconciliation/reconciliationReader')
  const reader = createReconciliationReader()

  // Defence in depth: the storage layer must agree that it can reach NOTHING real.
  const env = reader.environment()
  if (env.privateInspectable || env.publicInspectable || process.env.FIRESTORE_EMULATOR_HOST !== ok.firestore.emulatorHost) {
    console.error('Refusing to run: the resolved storage/emulator configuration disagrees with the preflight.')
    process.exit(2)
  }

  const slug = arg('--event')
  const report = await reconcilePublicMedia(reader, {
    scope: slug ? { kind: 'event', eventSlug: slug } : { kind: 'all', galleryCursor: arg('--gallery-cursor') ?? null },
    maxEvents: num('--max-events'), pageSize: num('--page-size'), maxAssetsPerEvent: num('--max-assets'),
    maxPublicListPages: num('--max-public-pages'), perCallTimeoutMs: num('--timeout-ms'), timeBudgetMs: num('--budget-ms'),
    maxFindings: num('--max-findings'),
  })
  console.log(formatReconcileSummary(report))
  const json = JSON.stringify(report, null, 2)
  if (jsonOut && jsonOut.ok) { writeFileExclusive(jsonOut.path, json); console.log(`JSON report written to ${jsonOut.path}`) }
  else console.log(json)
  process.exit(report.completed ? 0 : 1)
}

main().catch(err => { console.error('reconciliation failed:', err instanceof Error ? err.message : err); process.exit(1) })
