/* PL-A9B · P1-2 — fail-closed ISOLATION check for the emulator profile. DEV TOOLING.
 *
 *   dotenv -e .env.emulator -- node --experimental-strip-types --disable-warning=ExperimentalWarning \
 *     scripts/emulator/assertIsolation.mjs [--dev]
 *
 * Wired in front of `emu:dev`, `emu:build` and `emu:serve`. It resolves the environment EXACTLY as Next.js will:
 * dotenv-cli has already applied .env.emulator; @next/env's loadEnvConfig (the loader `next dev` / `next start` use)
 * then fills every key still unset from .env.local and friends — and never overrides one already set. The rules
 * (lib/emulatorIsolation.ts) run on that result; the same rules run again INSIDE the server process at startup
 * (instrumentation.ts), so the check holds however the server is launched.
 *
 * Prints variable NAMES only — never a value. Exit 1 on any violation, 0 when isolated.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { loadEnvConfig } = require('@next/env')
const { emulatorIsolationProblems, r2StagingTestVerdict, R2_STAGING_TEST_BUCKET_NAME } = await import('../../lib/emulatorIsolation.ts')

const root = process.cwd()
const dev = process.argv.includes('--dev')

// The production Super Admin uids, read from .env.local WITHOUT applying them (compared, never printed).
function productionAdminUids() {
  const f = path.join(root, '.env.local')
  if (!fs.existsSync(f)) return []
  const line = fs.readFileSync(f, 'utf8').split(/\r?\n/).map(l => l.trim()).find(l => /^ADMIN_UIDS\s*=/.test(l))
  return line ? line.replace(/^ADMIN_UIDS\s*=\s*/, '').replace(/^["']|["']$/g, '').split(',').map(s => s.trim()).filter(Boolean) : []
}

loadEnvConfig(root, dev, { info: () => {}, error: () => {} })
const env = { ...process.env }
const problems = emulatorIsolationProblems(env, { productionAdminUids: productionAdminUids() })

// AWS config / credentials files must NOT exist (the SDK then reads no profile at all)
for (const k of ['AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE']) {
  const p = env[k]
  if (p && fs.existsSync(path.resolve(root, p))) problems.push({ name: k, reason: 'points at an existing file — it must not exist' })
}

if (problems.length) {
  console.error('\n✖ Emulator profile is NOT isolated from production — refusing to start.\n')
  for (const p of problems) console.error(`  • ${p.name}: ${p.reason}`)
  console.error('\nFix .env.emulator (see its RD-STORAGE-02 / PL-A9B blocks). No value was printed.\n')
  process.exit(1)
}
// P2.2B.2 — say so plainly when the one staging-R2 exception is in effect (the bucket name is a constant, not a secret).
const staging = r2StagingTestVerdict(env)
console.log(staging.active && staging.ok
  ? `✓ Emulator isolation verified (${dev ? 'dev' : 'build/start'}): Firebase → emulators, no live payment / email / telemetry / admin credentials, AWS credential chain disabled. STORAGE → the staging R2 bucket ${R2_STAGING_TEST_BUCKET_NAME} ONLY (P2.2B.2 exception).`
  : `✓ Emulator isolation verified (${dev ? 'dev' : 'build/start'}): Firebase → emulators, no live payment / email / storage / telemetry / admin credentials, AWS credential chain disabled.`)
