#!/usr/bin/env node
/**
 * scripts/inventory-offline.ts — P2.3 WP-5 (K-3): the RESTRICTED launcher for the offline inventory steps (E8–E11).
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-offline.ts \
 *     <import | scan | merge | plan>  [the tool's own, non-secret arguments…]
 *
 * It asks for the INTEGRITY key in a hidden prompt on an interactive terminal (nothing echoed), validates it with
 * the same strict rules as the extraction CLI, prints its non-secret key id (compare it with the run log), then
 * starts exactly ONE of the four fixed tools and hands the key over in memory through a private IPC channel. The key
 * is never an argument, an environment variable, a file, a log line or part of any output. No other executable,
 * path or command can be started. HMAC verification and key-id matching are done by the tool itself.
 *
 * Exit: the tool's own exit code · 2 refused · 130 interrupted.
 */

import path from 'node:path'
// Relative on purpose: the guards load before anything else.
import { INVENTORY_MIN_NODE, inventoryNodeSupported, installModuleGuard, installNetworkGuard } from '../features/media-studio/inventory/inventoryGuards'

const refuse = (msg: string): never => { console.error(`Refusing to launch: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const USAGE = 'usage: inventory-offline.ts <import|scan|merge|plan> [tool arguments…]'

installModuleGuard()
installNetworkGuard(null)                       // the launcher itself never connects; the tool installs its own guard

async function main(): Promise<void> {
  const { OfflineLauncherRefusal, checkLauncherEnvironment, checkToolArgs, keyForms, resolveOfflineTool, runOfflineTool } = await import('../features/media-studio/inventory/offlineLauncher')
  const [name, ...toolArgs] = process.argv.slice(2)
  if (!name) return refuse(USAGE)
  let tool: ReturnType<typeof resolveOfflineTool>
  try { tool = resolveOfflineTool(name); checkToolArgs(toolArgs) } catch (e) { return refuse(e instanceof OfflineLauncherRefusal ? e.message : 'invalid invocation') }
  const envProblem = checkLauncherEnvironment(process.env)
  if (envProblem) return refuse(envProblem)

  // the key: hidden prompt on an interactive terminal only — never a pipe, a file or an argument
  const { promptHidden, HiddenPromptError } = await import('../features/media-studio/inventory/hiddenPrompt')
  const { decodeKeyInput, OrchestrationRefusal } = await import('../features/media-studio/inventory/extractionOrchestrator')
  const { integrityKeyId } = await import('../features/media-studio/inventory/integrity')
  // L3: the cancellation signal exists BEFORE the key prompt, so SIGINT/SIGTERM also ends a waiting prompt (never left hanging)
  const controller = new AbortController()
  const onSignal = () => controller.abort()
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal)
  let key: Uint8Array
  try {
    const raw = await promptHidden('Integrity key (hex or base64, hidden): ', { input: process.stdin, output: process.stderr }, { signal: controller.signal })
    try { key = decodeKeyInput(raw) } finally { raw.fill(0) }
  } catch (e) {
    if (e instanceof HiddenPromptError && /interrupt/i.test(e.message)) { console.error('interrupted; nothing was started'); process.exit(130) }
    return refuse(e instanceof HiddenPromptError || e instanceof OrchestrationRefusal ? e.message : 'the integrity key could not be read')
  }
  try {
    const forms = keyForms(key)
    checkToolArgs(toolArgs, forms)
    const again = checkLauncherEnvironment(process.env, forms)
    if (again) { key.fill(0); return refuse(again) }
    console.error(`integrity key id: ${integrityKeyId(key)} (compare it with the run log)`)
  } catch (e) { key.fill(0); return refuse(e instanceof OfflineLauncherRefusal ? e.message : 'the integrity key is not acceptable') }

  let r: Awaited<ReturnType<typeof runOfflineTool>>
  try {
    r = await runOfflineTool({ tool, args: toolArgs, key, repoRoot: path.resolve(__dirname, '..'), env: process.env, stdio: 'inherit', signal: controller.signal })
  } catch (e) {
    return refuse(e instanceof OfflineLauncherRefusal ? e.message : 'the tool could not be started')
  } finally {
    key.fill(0)
  }
  if (r.interrupted) { console.error(`${tool} was interrupted and stopped`); process.exit(130) }
  if (r.spawnError) return refuse(`${tool} could not be started (${r.spawnError})`)
  process.exit(r.status ?? 2)
}

main().catch(() => { console.error('the launcher stopped unexpectedly; nothing further was started'); process.exit(2) })
