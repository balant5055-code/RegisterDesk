#!/usr/bin/env node
/**
 * scripts/inventory-extract.ts — P2.3 Phase A · A4 (restricted)
 *
 * PRODUCTION inventory extraction CLI. STATUS: UNAVAILABLE. The production Firestore and R2 adapters
 * are not approved (their factories throw AdapterNotApprovedError), so this command ALWAYS refuses —
 * after validating its arguments and BEFORE asking for any key or reading anything. There is no fake,
 * development, emulator or override mode, and no flag that enables one.
 *
 *   JITI_TSCONFIG_PATHS="$PWD/tsconfig.json" node node_modules/jiti/lib/jiti-cli.mjs scripts/inventory-extract.ts \
 *     --environment production|rehearsal --project <id> --database "(default)"|<name> \
 *     --output <file.json outside every repository/worktree> \
 *     ( --max-galleries 1                                   # canary (plan step E3): Firestore only, one gallery
 *     | --r2-design temporary-credentials                   # full (E4 + E5): design B only (W7-a)
 *       [--resume <signed dataset.json>] )
 *
 * Once the adapters exist (WP-1, WP-2, WP-3, WP-7 and the non-production proofs), the flow continues in Cloud
 * Shell ONLY (Windows is refused — fd 3 is unavailable there): the impersonated access token arrives on fd 3 as a
 * PIPE (never a file, argument or environment variable) —
 *     … scripts/inventory-extract.ts … 3< <(gcloud auth print-access-token --impersonate-service-account=<principal>)
 * — and the identity is verified FIRST (tokeninfo, testIamPermissions, database metadata, evaluateKeylessAuth);
 * then two keys are typed into hidden prompts on an interactive terminal (pseudonymization key, then integrity
 * key; random bytes as hex or base64; never arguments, environment variables, stdin pipes or files), the
 * orchestrator (extractionOrchestrator.ts) verifies identities before any read, extracts, signs the
 * dataset with HMAC-SHA-256 and publishes it atomically (0600) with a manifest. Ctrl-C removes partial files.
 *
 * Exit: 0 published complete · 1 published canary/incomplete · 2 refused (including "unavailable") ·
 *       3 tripwire · 130 interrupted.
 */

import fs from 'node:fs'
import path from 'node:path'
// Relative on purpose: the guards load before anything else.
import { APPLICATION_ENV_NAMES, INVENTORY_MIN_NODE, inventoryNodeSupported, installModuleGuard, installNetworkGuard } from '../features/media-studio/inventory/inventoryGuards'
import { r2NetworkTargetFromFlags, type R2NetworkTarget } from '../features/media-studio/inventory/r2NetworkPolicy'

const refuse = (msg: string): never => { console.error(`Refusing to extract: ${msg}`); process.exit(2) }
if (!inventoryNodeSupported()) refuse(`Node.js ${INVENTORY_MIN_NODE} or later is required (this is ${process.versions.node}).`)
const argv = process.argv.slice(2)
const VALUE_FLAGS = new Set(['--environment', '--project', '--database', '--output', '--max-galleries', '--r2-design', '--resume', '--r2-account', '--r2-private-bucket', '--r2-public-bucket'])
const args: Record<string, string> = {}
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  // Every other flag — including any key, fake, emulator, development or override switch — is unknown.
  if (!VALUE_FLAGS.has(a)) refuse(`unknown argument ${JSON.stringify(a.slice(0, 40))} (keys are never accepted as arguments; there is no fake or override mode).`)
  const v = argv[i + 1]
  if (v === undefined || v.startsWith('--')) refuse(`${a} needs a value.`)
  if (args[a] !== undefined) refuse(`${a} was given twice.`)
  if (/^\.env/i.test(path.basename(v))) refuse(`${a} points at an .env file.`)
  args[a] = v
  i++
}
for (const f of ['--environment', '--project', '--database', '--output']) if (!args[f]) refuse(`${f} is required (nothing is inferred).`)
if (!['production', 'rehearsal'].includes(args['--environment'])) refuse('--environment must be production or rehearsal.')
const canary = args['--max-galleries'] !== undefined
if (canary && args['--max-galleries'] !== '1') refuse('--max-galleries supports only 1 (the canary).')
if (canary && (args['--r2-design'] || args['--resume'])) refuse('the canary (--max-galleries 1) reads Firestore only and always starts fresh: no --r2-design or --resume.')
// P2.3 WP-7 (L2, W7-a) — design B is the only R2 path; design A (metadata-worker) is not accepted as an argument at all.
if (!canary && args['--r2-design'] !== 'temporary-credentials') refuse('a full extraction needs --r2-design temporary-credentials (design B only; design A is not available, W7-a).')
// P2.3 WP-7 (W7-i) — the R2 network target (ONE account, TWO buckets) is pinned from the arguments here, before any
// prompt, credential or read: production names --r2-account only (the production buckets are fixed); a rehearsal also
// names its own non-production buckets. Every credential bundle must then match it exactly.
// L-4: an R2 flag given with an empty or whitespace-only value is refused outright (never silently ignored)
for (const f of ['--r2-account', '--r2-private-bucket', '--r2-public-bucket']) if (args[f] !== undefined && args[f].trim() === '') refuse(`${f} needs a non-empty value.`)
if (canary && (args['--r2-account'] !== undefined || args['--r2-private-bucket'] !== undefined || args['--r2-public-bucket'] !== undefined)) refuse('the canary (--max-galleries 1) reads Firestore only: no --r2-account or R2 bucket flags.')
let r2Network: R2NetworkTarget | undefined
if (!canary) {
  const r = r2NetworkTargetFromFlags({ environment: args['--environment'], account: args['--r2-account'], privateBucket: args['--r2-private-bucket'], publicBucket: args['--r2-public-bucket'] })
  if (!r.ok) refuse(`${(r as { error: string }).error}.`)
  else r2Network = r.target
}

// The keys are never read from the environment; key-like and application variables are refused outright.
const keyLike = Object.keys(process.env).find(k => /INTEGRITY|HMAC|PSEUDONYM|INVENTORY_KEY/i.test(k))
if (keyLike) refuse(`${keyLike} is set — keys are never read from the environment (they are typed into a hidden prompt).`)
// P2.3 WP-2 — an access token is never taken from the environment either (it arrives on fd 3 only).
const tokenLike = Object.keys(process.env).find(k => /ACCESS_TOKEN|_TOKEN$|TOKEN_FILE/i.test(k))
if (tokenLike) refuse(`${tokenLike} is set — an access token is never read from the environment (it arrives on fd 3 as a pipe).`)
const appVar = Object.keys(process.env).find(k => APPLICATION_ENV_NAMES.includes(k))
if (appVar) refuse(`${appVar} is set — the application environment (e.g. .env.local) must not be loaded. Use a clean shell.`)

installModuleGuard()
// Nothing may connect. P2.3 WP-3: the production profile exists in the guard, but it is selected ONLY by a reviewed
// code change at activation (WP-12, together with PRODUCTION_ACTIVATION) — never by an environment variable or flag.
installNetworkGuard(null)

async function main(): Promise<void> {
  // P2.3 WP-7 (M-1) — the R2 session and client capture their security checks when they load: they are evaluated FIRST
  // after the guards are installed (the module guard and every refusal above still come before them), before any other
  // application module can run.
  await import('../features/media-studio/inventory/extraction/production/r2Session')
  const { createR2S3MetadataSource } = await import('../features/media-studio/inventory/extraction/production/r2S3Client')
  // P2.3 WP-7 (M-1) — then the R2 stage wiring (which captures its own imports) and the hidden prompt, whose function is
  // bound here, before any other application module can reassign it. THREAT-MODEL LIMIT (for the production-readiness
  // review): this does not stop in-process code from reading process.stdin itself; typed credentials remain exposed to
  // any code running in this process.
  const { createR2StageProvider } = await import('../features/media-studio/inventory/extraction/r2StageWiring')
  const { promptHidden } = await import('../features/media-studio/inventory/hiddenPrompt')
  const repoRoot = path.resolve(__dirname, '..')
  const { checkOutputPath } = await import('../features/media-studio/inventory/outputPathPolicy')
  const out = checkOutputPath(args['--output'], { repoRoot })
  if (!out.ok) refuse(`--output is refused — ${(out as { error: string }).error}.`)
  let resumeText: string | undefined
  if (args['--resume']) {
    const r = checkOutputPath(args['--resume'], { repoRoot, mustNotExist: false })
    if (!r.ok) refuse(`--resume is refused — ${(r as { error: string }).error}.`)
    try { resumeText = fs.readFileSync((r as { path: string }).path, 'utf8') } catch { return refuse('--resume cannot be read.') }
  }

  const { validateProductionFirestoreConfig, createProductionFirestoreSource, createProductionFirestoreCounter, AdapterNotApprovedError } = await import('../features/media-studio/inventory/extraction/production/firestoreProductionAdapter')
  const { createProductionR2Source } = await import('../features/media-studio/inventory/extraction/production/r2ProductionAdapter')
  const { inventoryPrincipalFor } = await import('../features/media-studio/inventory/extraction/datasetSchema')
  const cfg = { projectId: args['--project'], databaseId: args['--database'], approvedPrincipal: inventoryPrincipalFor(args['--project']) }
  const cfgErrors = validateProductionFirestoreConfig(cfg, process.env)
  if (cfgErrors.length) refuse(`the production configuration is refused — ${cfgErrors.slice(0, 4).join('; ')}.`)

  // The adapters (and the WP-10 counter) are constructed BEFORE any key prompt. Today every factory throws
  // AdapterNotApprovedError.
  const { PRODUCTION_EXTRACTION_UNAVAILABLE } = await import('../features/media-studio/inventory/extractionOrchestrator')
  type Sources = {
    firestore: import('../features/media-studio/inventory/extraction/firestoreMetadataExtractor').FirestoreMetadataSource
    counter: import('../features/media-studio/inventory/extraction/countCrossCheck').FirestoreCountSource
    r2?: import('../features/media-studio/inventory/extraction/r2MetadataExtractor').R2MetadataSource
  }
  const buildSources = (): Sources => ({
    firestore: createProductionFirestoreSource(cfg),
    counter: createProductionFirestoreCounter(cfg),
    ...(canary ? {} : { r2: createProductionR2Source('temporary-credentials') }),
  })
  let sources: Sources
  try { sources = buildSources() } catch (e) {
    if (e instanceof AdapterNotApprovedError) return refuse(`${PRODUCTION_EXTRACTION_UNAVAILABLE}. No key was requested and nothing was read.`)
    throw e
  }

  // ── Reached only once approved adapters exist. ──────────────────────────────────────────────────────
  // P2.3 WP-2 — the IDENTITY FIRST: the token from fd 3 (a pipe; Windows refused), then tokeninfo, testIamPermissions,
  // the database metadata and evaluateKeylessAuth — before any key prompt and before any source read. Every new
  // process (including --resume) runs this full sequence. Today the evidence client and the production REST client
  // both refuse the production target (AdapterNotApprovedError), so nothing here can reach the network.
  // P2.3 WP-3 — the Cloud Shell environment profile (Linux only; a strict exact-name allow-list; proxies, TLS
  // overrides, credential files, token-like names and NODE_OPTIONS refused) — before fd 3 is touched.
  const { checkCloudShellEnvironment } = await import('../features/media-studio/inventory/cloudShellEnvironment')
  const envReasons = checkCloudShellEnvironment(process.env, { projectId: cfg.projectId, platform: process.platform })
  if (envReasons.length) return refuse(`the Cloud Shell environment is refused — ${envReasons.slice(0, 4).join('; ')}.`)
  const { readAccessTokenFromFd } = await import('../features/media-studio/inventory/extraction/production/tokenChannel')
  const { createIdentityEvidenceClient } = await import('../features/media-studio/inventory/extraction/production/identityEvidence')
  const { establishProductionIdentity } = await import('../features/media-studio/inventory/extraction/production/identitySession')
  const { createFirestoreRestReaders } = await import('../features/media-studio/inventory/extraction/production/firestoreRestClient')
  const token = readAccessTokenFromFd({ fs, platform: process.platform })
  const session = await establishProductionIdentity({
    cfg, token, env: process.env,
    evidence: createIdentityEvidenceClient({ target: { kind: 'production' }, timeoutMs: 10_000 }),
    readDatabaseMetadata: auth => createFirestoreRestReaders({
      target: { kind: 'production', projectId: cfg.projectId, databaseId: cfg.databaseId },
      // provisional (unverified) — the metadata read is itself part of the verification
      identity: { kind: 'impersonated-service-account', verified: false, principal: cfg.approvedPrincipal, projectId: cfg.projectId, databaseId: cfg.databaseId },
      auth, timeoutMs: 10_000,
    }).readDatabaseMetadata(),
  })

  // P2.3 WP-7 (W7-a) — design B only; design A is never an automatic fallback. Refused BEFORE any key prompt.
  if (!canary && args['--r2-design'] !== 'temporary-credentials') return refuse('only design B (--r2-design temporary-credentials) is implemented; design A is not a fallback (W7-a).')

  const { cleanupPartialFiles, decodeKeyInput, runExtraction } = await import('../features/media-studio/inventory/extractionOrchestrator')
  const { cleanupPublicHeadKeyListTemps } = await import('../features/media-studio/inventory/publicHeadKeyList')
  const controller = new AbortController()
  // F-2: Ctrl-C aborts the run (the R2 stage stops issuing calls and closes its credentials); temporary files are removed
  const onSignal = () => { controller.abort(); cleanupPartialFiles(); cleanupPublicHeadKeyListTemps(); process.exitCode = 130 }
  process.on('SIGINT', onSignal); process.on('SIGTERM', onSignal); process.on('exit', () => { cleanupPartialFiles(); cleanupPublicHeadKeyListTemps() })
  const promptIo = { input: process.stdin, output: process.stderr }
  // L3: every hidden prompt observes the run's signal — refused once cancelled, and a waiting prompt is ended (never left hanging)
  const read = async (label: string) => { const raw = await promptHidden(label, promptIo, { signal: controller.signal }); try { return decodeKeyInput(raw) } finally { raw.fill(0) } }
  const pseudonymKey = await read('Pseudonymization key (hex or base64, hidden): ')
  const integrityKey = await read('Integrity key (hex or base64, hidden): ')

  // P2.3 WP-7 — the R2 stage (full mode only; design B only — W7-a: no automatic fallback to design A). THREE
  // credentials, each minted by the owner from a window-only parent token (W7-c) and typed into a hidden prompt (never
  // an argument, variable or file):
  //   3rd prompt — bundle 1, after the Firestore CHECKPOINT: A (ListObjectsV2, whole public bucket) and C (HeadObject on
  //                the checkpoint's EXACT private keys, W7-d); verified, sealed and budgeted (W7-e) before ANY R2 call;
  //   4th prompt — bundle 2, only after a COMPLETE listing: B (HeadObject on EXACTLY the approved public keys the listing
  //                discovered — written beside the output for the minting tool); B and C are budgeted before any HEAD.
  const outputPath = (out as { path: string }).path
  // P2.3 WP-7 (W7-i) — the stage itself lives in r2StageWiring.ts (same order, same checks); here it is bound to this
  // terminal, this run's signal and the PRODUCTION target pinned from the arguments.
  const r2Stage = canary ? undefined : createR2StageProvider({
    network: r2Network!, outputPath, repoRoot, signal: controller.signal,
    prompt: (label, o) => promptHidden(label, promptIo, { maxBytes: o.maxBytes, signal: controller.signal }),
    notice: line => console.error(line),
    // production endpoint: refused until activation (both locks) — this line cannot run today
    createSource: r2Session => createR2S3MetadataSource({ target: { kind: 'production', ...r2Network! }, session: r2Session, timeoutMs: 10_000, signal: controller.signal }),
  })
  try {
    const r = await runExtraction({
      target: { environment: args['--environment'], projectId: cfg.projectId, databaseId: cfg.databaseId },
      mode: canary ? 'canary' : 'full', firestore: sources.firestore, counter: sources.counter, r2: r2Stage, identity: session,
      keys: { pseudonymKey, integrityKey }, output: (out as { path: string }).path, repoRoot, resumeText,
      signal: controller.signal, log: line => console.log(line),
    })
    console.log(`published: ${r.output}\nmanifest:  ${r.manifest}\nintegrity tag (record it for transfer verification): ${r.integrity.tag}`)
    if (r.checkpoint) console.log(`firestore checkpoint: ${r.checkpoint.output} (integrity tag ${r.checkpoint.tag}) — rerun only the R2 stage with --resume ${r.checkpoint.output}`)
    console.log(`firestore ${r.firestore} · r2 ${r.r2} · galleries ${r.counts.galleries} · assets ${r.counts.mediaAssets} · ${r.complete ? 'COMPLETE' : 'INCOMPLETE'}`)
    process.exitCode = r.complete ? 0 : 1
  } finally {
    pseudonymKey.fill(0); integrityKey.fill(0)
  }
}

main().catch(err => {
  const name = err instanceof Error ? err.name : ''
  console.error(`extraction stopped: ${err instanceof Error ? err.message : 'error'}`.slice(0, 400))
  process.exit(name === 'InventoryTripwireError' ? 3 : name === 'ExtractionInterrupted' || (name === 'HiddenPromptError' && /interrupted/.test(String(err?.message))) ? 130 : 2)
})
