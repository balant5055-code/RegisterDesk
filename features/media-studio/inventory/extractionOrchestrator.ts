// P2.3 Phase A · A4 — orchestration of a production inventory extraction (restricted).
//
// STATUS: the production Firestore and R2 adapters are NOT APPROVED (their factories throw
// AdapterNotApprovedError). scripts/inventory-extract.ts therefore refuses before any key prompt, and this
// orchestrator is exercised only by in-process tests with fake sources presented behind PRODUCTION-KIND
// identities. It has NO fake mode: a `fake`-kind source is refused outright.
//
// Order — every refusal before the first source read:
//   1. keys: two separate, strong keys (pseudonymization ≠ integrity; neither the public fake-source test key)
//   2. target: environment allow-list (production | rehearsal) agreeing with the project; explicit database
//   3. identities: Firestore = the verified inventory service account of exactly that project and database;
//      R2 (full mode) = a verified production-kind identity with its exact scope
//   4. output path policy (outputPathPolicy.ts); a resume input is HMAC-verified and must match the target
//   5. Firestore (canary: ONE run of maxGalleriesPerRun = 1; full: resumed until it stops) → R2 (full only).
//      P2.3 WP-7 (full): the signed Firestore-complete CHECKPOINT is published first (W7-f); then the R2 stage provider
//      establishes the LISTING and PRIVATE HEAD credentials for that exact dataset (W7-d), its identity is checked, the
//      Firestore identity is re-verified, and the listing TIME BUDGET is asserted (W7-e) — all before ANY R2 call. Every
//      listing runs first (incl. the whole-public-bucket key-only listing, W7-g) with NO HEAD; only after a COMPLETE
//      listing does the HEAD phase install the PUBLIC HEAD credential for exactly the discovered approved keys (its
//      own budget checked), then HEAD. An R2 failure (incl. 401/403 — a stage stop, or a refused credential) publishes
//      nothing final; the checkpoint lets the R2 stage alone be rerun (--resume <checkpoint>) with new credentials
//      and a fresh listing (nothing from a failed run is reused).
//      The optional WP-10 counter goes to every Firestore run; the cross-check runs when the walk is exhausted.
//      No counter, a counter that does not read as the source, or any count mismatch ⇒ the dataset is
//      published INCOMPLETE (a non-resumable entry), which the importer refuses. It can never make one complete.
//   6. the final dataset is validated, SIGNED (HMAC-SHA-256), re-read and verified, then published
//      atomically and exclusively (temp file 0600 → hard link → temp removed) with a manifest beside it.
// Nothing is written before step 6; an error or an interruption leaves no file behind. Log lines carry
// stages and counts only — never keys, tags of other artefacts, ids or dataset content.

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  CANONICALIZATION, INTEGRITY_ALGORITHM, assertIntegrityKey, assertKeysSeparate, formatSignedArtifact, integrityKeyId,
  readSignedArtifactText, signArtifact,
} from './integrity'
import { FAKE_SOURCE_TEST_PSEUDONYM_KEY, MIN_PSEUDONYM_KEY_BYTES, assertPseudonymKey, pseudonymKeyId } from './extraction/pseudonym'
import {
  FIRESTORE_REST_ENVIRONMENTS, identityPairingError, inventoryPrincipalFor, isDatasetComplete, sourceIdentityErrors,
  storageIdentityErrors, validateDataset, type SanitizedDataset,
} from './extraction/datasetSchema'
import { extractFirestoreMetadata, type FirestoreMetadataSource } from './extraction/firestoreMetadataExtractor'
import type { FirestoreCountSource } from './extraction/countCrossCheck'
import { R2ExtractionCancelled, extractR2Metadata, storageBlockFor, type R2MetadataSource } from './extraction/r2MetadataExtractor'
import { checkOutputPath } from './outputPathPolicy'
import { estimateR2Work, type R2WorkEstimate } from './extraction/production/r2AccessPolicy'

/** Shown by the CLI while the production adapters are blocked. */
export const PRODUCTION_EXTRACTION_UNAVAILABLE =
  'production extraction is unavailable: the production Firestore source and its count() counter (WP-1), identity acquisition and verification (WP-2), ' +
  'the production guard profile (WP-3) and the production R2 source for the chosen path (WP-7, decision D4) are not implemented or approved, ' +
  'and the required non-production proofs (the R2 deny-proof and the WP-11 throwaway-project rehearsal) are not complete'

export const MANIFEST_KIND = 'registerdesk.inventoryArtifactManifest' as const
/** D10: datasets are kept at most 30 days (or until the migration decision). Enforcement is A10. */
export const RETENTION_MAX_DAYS = 30

export class OrchestrationRefusal extends Error {
  constructor(message: string) { super(message); this.name = 'OrchestrationRefusal' }
}
export class ExtractionInterrupted extends Error {
  constructor() { super('the extraction was interrupted; nothing was published'); this.name = 'ExtractionInterrupted' }
}

// ─── keys ──────────────────────────────────────────────────────────────────────

const MAX_KEY_BYTES = 1024
const MIN_DISTINCT_BYTES = 16

/**
 * Decodes typed key text. Unambiguous rule: text made only of hex digits with an even length is HEX (never
 * reinterpreted as base64); anything else must be canonical base64 / base64url. Keys must be RANDOM bytes
 * (e.g. 32 bytes from a CSPRNG) — passphrases are refused. Never echoes the input.
 */
export function decodeKeyInput(raw: Uint8Array): Uint8Array {
  const text = Buffer.from(raw).toString('latin1').trim()
  let bytes: Buffer | null = null
  if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0) {
    bytes = Buffer.from(text, 'hex')
  } else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) {
    const url = text.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const b = Buffer.from(url, 'base64url')
    if (b.toString('base64url') === url) bytes = b
  }
  if (!bytes) throw new OrchestrationRefusal('a key must be random bytes entered as hex or base64 (passphrases are refused)')
  try { return checkKeyStrength(new Uint8Array(bytes)) } finally { bytes.fill(0) }
}

function checkKeyStrength(k: Uint8Array): Uint8Array {
  if (k.length < MIN_PSEUDONYM_KEY_BYTES) throw new OrchestrationRefusal(`a key must be at least ${MIN_PSEUDONYM_KEY_BYTES} random bytes`)
  if (k.length > MAX_KEY_BYTES) throw new OrchestrationRefusal(`a key must be at most ${MAX_KEY_BYTES} bytes`)
  if (new Set(k).size < MIN_DISTINCT_BYTES) throw new OrchestrationRefusal('a key is not random enough (too few distinct bytes)')
  return k
}

/** Two strong, separate keys; neither is the public fake-source test key. Throws OrchestrationRefusal. */
export function assertExtractionKeys(keys: { pseudonymKey: unknown; integrityKey: unknown }): void {
  const { pseudonymKey: p, integrityKey: i } = keys
  if (!(p instanceof Uint8Array)) throw new OrchestrationRefusal('the pseudonymization key is required')
  if (!(i instanceof Uint8Array)) throw new OrchestrationRefusal('the integrity key is required')
  try {
    assertPseudonymKey(p); checkKeyStrength(p)
    if (pseudonymKeyId(p) === pseudonymKeyId(FAKE_SOURCE_TEST_PSEUDONYM_KEY)) throw new OrchestrationRefusal('the public fake-source test key can never be a pseudonymization key')
    assertIntegrityKey(i); checkKeyStrength(i)
    assertKeysSeparate(i, p)
  } catch (e) {
    if (e instanceof OrchestrationRefusal) throw e
    throw new OrchestrationRefusal((e as Error).message)
  }
}

// ─── atomic, exclusive publication ─────────────────────────────────────────────

export interface PublishIo {
  /** Creates `file` exclusively with `mode`; fails if it exists. */
  writeExclusive(file: string, text: string, mode: number): void
  /** Hard-links `from` to `to`; fails if `to` exists (never overwrites). */
  link(from: string, to: string): void
  unlink(file: string): void
}
export const nodePublishIo: PublishIo = {
  writeExclusive(file, text, mode) {
    const fd = fs.openSync(file, 'wx', mode)
    try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  },
  link: (from, to) => fs.linkSync(from, to),
  unlink: file => { try { fs.unlinkSync(file) } catch { /* already gone */ } },
}

/** Temp files of an in-flight publication, so an interruption handler can remove them synchronously. */
const partials = new Set<string>()
export function cleanupPartialFiles(io: Pick<PublishIo, 'unlink'> = nodePublishIo): number {
  let n = 0
  for (const f of [...partials]) { io.unlink(f); partials.delete(f); n++ }
  return n
}
export const pendingPartialFiles = () => [...partials]

function publish(files: Array<{ target: string; text: string }>, io: PublishIo, signal?: AbortSignal): void {
  const temps: string[] = []
  const published: string[] = []
  try {
    for (const f of files) {
      const tmp = path.join(path.dirname(f.target), `.${path.basename(f.target)}.partial-${process.pid}-${randomBytes(6).toString('hex')}`)
      partials.add(tmp); temps.push(tmp)
      io.writeExclusive(tmp, f.text, 0o600)
      if (signal?.aborted) throw new ExtractionInterrupted()
    }
    for (const [i, f] of files.entries()) {
      if (signal?.aborted) throw new ExtractionInterrupted()
      io.link(temps[i], f.target)
      published.push(f.target)
    }
  } catch (e) {
    for (const p of published.reverse()) io.unlink(p)                    // all-or-nothing
    throw e
  } finally {
    for (const t of temps) { io.unlink(t); partials.delete(t) }
  }
}

// ─── orchestration ─────────────────────────────────────────────────────────────

export interface ExtractionTarget { environment: string; projectId: string; databaseId: string }
export type ExtractionMode = 'canary' | 'full'

/**
 * P2.3 WP-7 — what an R2 stage provider returns (three credentials): the source, the pre-listing time-budget check of
 * the listing credential (W7-e), and the HEAD phase that installs the public HEAD credential for EXACTLY the approved
 * public keys of the completed listing, checks the HEAD budgets of the public and private HEAD credentials, and returns
 * the source to HEAD with.
 */
export interface R2Stage {
  source: R2MetadataSource
  /** Throws (refusing the stage BEFORE any R2 call) unless the listing credential outlives the estimated listing. */
  assertBudget(estimate: R2WorkEstimate, nowMs: number): void
  /** After a COMPLETE listing only: obtains and verifies the public HEAD credential (refused ⇒ the stage stops). */
  beginHeads(approvedPublicKeys: readonly string[], estimate: R2WorkEstimate, nowMs: number): Promise<R2MetadataSource>
  /**
   * P2.3 WP-7 (L4) — invalidates every credential of the stage. The orchestrator calls it exactly once when the stage
   * ends, whatever the outcome. Must be idempotent and must not throw (an error is ignored, never masks the outcome).
   */
  close(): void
}
export type R2StageProvider = (firestoreComplete: SanitizedDataset) => Promise<R2Stage>

export interface OrchestratorParams {
  target: ExtractionTarget
  mode: ExtractionMode
  firestore: FirestoreMetadataSource
  /**
   * P2.3 WP-7 — the R2 STAGE provider. Required in full mode; never in canary mode. The design-B credential is scoped
   * to the EXACT private object paths of the dataset (W7-d), so it can only be minted once Firestore is complete: the
   * provider is called AFTER the signed Firestore checkpoint is published, receives that dataset, and returns the R2
   * source and its pre-stage budget check. Its identity is verified, and the budget asserted, before ANY R2 call.
   */
  r2?: R2StageProvider
  /**
   * P2.3 WP-10 — the independent read-only counting port, handed unchanged to the extractor's existing
   * cross-check. Optional by design: without it (or if it does not read as `firestore`, or counts disagree)
   * the dataset is published INCOMPLETE — fail closed, never complete.
   */
  counter?: FirestoreCountSource
  /**
   * P2.3 WP-2 — the verified production identity session (identitySession.ts). REQUIRED. `assertFresh()` runs
   * before EVERY extraction run (the first and each resumed one) and before the R2 stage; a failure stops the run
   * and nothing is published. A new CLI process establishes a fresh session (full re-verification) first.
   */
  identity: { assertFresh(): Promise<void> }
  keys: { pseudonymKey: Uint8Array; integrityKey: Uint8Array }
  /** Absolute output path; re-checked here against outputPathPolicy. */
  output: string
  /** The repository the CLI runs from (output-path policy). */
  repoRoot: string
  /** A previously published SIGNED dataset (text) to continue — full mode only. */
  resumeText?: string
  signal?: AbortSignal
  io?: PublishIo
  now?: () => number
  log?: (line: string) => void
}
export interface OrchestratorResult {
  output: string; manifest: string
  mode: ExtractionMode; complete: boolean
  firestore: SanitizedDataset['extraction']['firestore']['state']; r2: SanitizedDataset['extraction']['r2']['state']
  integrity: { keyId: string; tag: string }
  counts: { galleries: number; events: number; mediaAssets: number; privateObjects: number; publicObjects: number }
  /** P2.3 WP-7 (W7-f) — the signed Firestore-complete checkpoint published before R2 (full mode, when Firestore ran here). */
  checkpoint?: { output: string; manifest: string; tag: string }
}

function checkTarget(t: ExtractionTarget): void {
  if (!(['production', 'rehearsal'] as readonly string[]).includes(t.environment)) {
    throw new OrchestrationRefusal(`the environment must be production or rehearsal (allowed source environments: ${FIRESTORE_REST_ENVIRONMENTS.join(', ')}; simulation is offline-only)`)
  }
  const errs = sourceIdentityErrors({ kind: 'firestore-rest', projectId: t.projectId, environment: t.environment, databaseId: t.databaseId, principal: inventoryPrincipalFor(String(t.projectId)) })
  if (errs.length) throw new OrchestrationRefusal(`the target is invalid — ${errs.slice(0, 3).join('; ')}`)
}

function checkFirestoreIdentity(src: FirestoreMetadataSource, t: ExtractionTarget): void {
  const id = src.identity()
  if (!id || id.kind !== 'impersonated-service-account') throw new OrchestrationRefusal('the Firestore source is not a production identity (fake sources are refused)')
  if (id.verified !== true) throw new OrchestrationRefusal('the Firestore source identity is not verified')
  if (id.projectId !== t.projectId) throw new OrchestrationRefusal('the Firestore source reads a different project than the target')
  if (id.databaseId !== t.databaseId) throw new OrchestrationRefusal('the Firestore source reads a different database than the target')
  if (id.principal !== inventoryPrincipalFor(t.projectId)) throw new OrchestrationRefusal('the Firestore source does not read as the dedicated inventory service account')
}

function checkR2Identity(src: R2MetadataSource | undefined): void {
  if (!src) throw new OrchestrationRefusal('the R2 stage did not provide an R2 metadata source')
  const id = src.bucketIdentity()
  if (!id || id.kind === 'fake') throw new OrchestrationRefusal('the R2 source is not a production identity (fake sources are refused)')
  if (id.verified !== true) throw new OrchestrationRefusal('the R2 source identity is not verified')
  // P2.3 WP-7 (L1, W7-a) — design B only: a metadata-Worker (design A) or any other kind is refused here too, not only in the CLI
  if (id.kind !== 'temporary-credentials') throw new OrchestrationRefusal('only design B (temporary credentials) is accepted; design A is not available (W7-a)')
  const block = storageBlockFor(id)
  const errs = storageIdentityErrors(block)
  if (errs.length) throw new OrchestrationRefusal(`the R2 source identity is invalid — ${errs.slice(0, 3).join('; ')}`)
  const pairing = identityPairingError('firestore-rest', block.kind)
  if (pairing) throw new OrchestrationRefusal(pairing)
}

export async function runExtraction(p: OrchestratorParams): Promise<OrchestratorResult> {
  const log = p.log ?? (() => undefined)
  const io = p.io ?? nodePublishIo
  const now = p.now ?? Date.now
  const interrupted = () => { if (p.signal?.aborted) throw new ExtractionInterrupted() }
  interrupted()

  // 1–4: everything is checked BEFORE the first source read.
  if (p.mode !== 'canary' && p.mode !== 'full') throw new OrchestrationRefusal('the mode must be canary or full')
  if (!p.identity || typeof p.identity.assertFresh !== 'function') throw new OrchestrationRefusal('a verified production identity session is required')
  assertExtractionKeys(p.keys)
  checkTarget(p.target)
  checkFirestoreIdentity(p.firestore, p.target)
  if (p.mode === 'full') { if (typeof p.r2 !== 'function') throw new OrchestrationRefusal('full mode needs the R2 stage (its credential is established after the Firestore checkpoint)') }
  else if (p.r2) throw new OrchestrationRefusal('canary mode reads Firestore only (no R2 source)')
  if (p.mode === 'canary' && p.resumeText !== undefined) throw new OrchestrationRefusal('a canary always starts a new extraction')
  const out = checkOutputPath(p.output, { repoRoot: p.repoRoot })
  if (!out.ok) throw new OrchestrationRefusal(`the output path is refused — ${out.error}`)
  const manifestPath = out.path.replace(/\.json$/i, '.manifest.json')
  const mf = checkOutputPath(manifestPath, { repoRoot: p.repoRoot })
  if (!mf.ok) throw new OrchestrationRefusal(`the manifest path is refused — ${mf.error}`)
  // P2.3 WP-7 (W7-f) — when Firestore runs here, full mode publishes a signed Firestore-complete checkpoint beside the
  // output before R2. Its paths are checked BEFORE any read; an R2-only resume (from a checkpoint) publishes none.
  let cpPaths: { output: string; manifest: string } | null = null
  const checkCheckpointPaths = () => {
    if (p.mode !== 'full') return
    const cp = checkOutputPath(out.path.replace(/\.json$/i, '.firestore-checkpoint.json'), { repoRoot: p.repoRoot })
    if (!cp.ok) throw new OrchestrationRefusal(`the checkpoint path is refused — ${cp.error}`)
    const cpMf = checkOutputPath(out.path.replace(/\.json$/i, '.firestore-checkpoint.manifest.json'), { repoRoot: p.repoRoot })
    if (!cpMf.ok) throw new OrchestrationRefusal(`the checkpoint manifest path is refused — ${cpMf.error}`)
    cpPaths = { output: cp.path, manifest: cpMf.path }
  }

  const { pseudonymKey, integrityKey } = p.keys
  let d: SanitizedDataset
  if (p.resumeText !== undefined) {
    const v = readSignedArtifactText('dataset', p.resumeText, integrityKey)
    if (!v.ok) throw new OrchestrationRefusal(`the dataset to resume failed its integrity check — ${v.error}`)
    const src = (v.payload as { source?: Record<string, unknown> }).source
    if (!src || src.kind !== 'firestore-rest' || src.projectId !== p.target.projectId || src.environment !== p.target.environment || src.databaseId !== p.target.databaseId) {
      throw new OrchestrationRefusal('the dataset to resume belongs to a different source, project, environment or database')
    }
    d = v.payload as unknown as SanitizedDataset
    // P2.3 WP-7 — a dataset whose R2 stage already ran is never resumed (refused before any read or credential prompt)
    if (p.mode === 'full' && d.extraction?.r2?.state !== 'not_started') throw new OrchestrationRefusal('the dataset to resume already ran its R2 stage; only a Firestore checkpoint or an in-progress dataset can be resumed')
    if (d.extraction.firestore.state === 'in_progress') checkCheckpointPaths()
    log(d.extraction.firestore.state === 'exhausted' && d.extraction.r2.state === 'not_started' ? 'resuming a verified Firestore checkpoint: the R2 stage only' : 'resuming a verified dataset')
  } else {
    checkCheckpointPaths()
    interrupted()
    await p.identity.assertFresh()                                                  // WP-2 — before the first read
    log(`firestore: ${p.mode === 'canary' ? 'canary run (one gallery)' : 'full extraction'} started`)
    d = await extractFirestoreMetadata({
      source: p.firestore, counter: p.counter, pseudonymKey, now,
      start: { projectId: p.target.projectId, environment: p.target.environment, limits: p.mode === 'canary' ? { maxGalleriesPerRun: 1 } : {} },
    })
  }

  // 5: full mode continues Firestore until it stops, then reads R2 once.
  const firestoreRanHere = p.resumeText === undefined || d.extraction.firestore.state === 'in_progress'
  let checkpoint: OrchestratorResult['checkpoint']
  if (p.mode === 'full') {
    while (d.extraction.firestore.state === 'in_progress') {
      interrupted()
      await p.identity.assertFresh()                                                // WP-2 — before every resumed run
      const before = `${d.extraction.firestore.nextGalleryCursor}|${d.extraction.firestore.pagesRead}`
      d = await extractFirestoreMetadata({ source: p.firestore, counter: p.counter, resume: signArtifact('dataset', d, integrityKey), integrityKey, pseudonymKey, now })
      if (d.extraction.firestore.state === 'in_progress' && `${d.extraction.firestore.nextGalleryCursor}|${d.extraction.firestore.pagesRead}` === before) {
        throw new OrchestrationRefusal('the Firestore extraction made no progress; stopping')
      }
    }
    log(`firestore: ${d.extraction.firestore.state} after ${d.extraction.firestore.runs} run(s)`)
    // P2.3 WP-7 (W7-f) — publish the signed Firestore-complete dataset BEFORE R2: if the R2 stage fails, only R2 is redone
    // (--resume <checkpoint>). It is incomplete by design (R2 not started), so the importer refuses it.
    if (firestoreRanHere && d.extraction.firestore.state === 'exhausted' && d.extraction.r2.state === 'not_started') {
      interrupted()
      const paths = cpPaths as { output: string; manifest: string } | null
      const c = signAndPublish(d, paths?.output ?? '', paths?.manifest ?? '', 'firestore-checkpoint')
      checkpoint = { output: c.output, manifest: c.manifest, tag: c.tag }
      log('published the signed Firestore checkpoint (the R2 stage can be rerun from it)')
    }
    interrupted()
    // P2.3 WP-7 — the R2 stage: its credential is established now (exact object scope), verified before ANY R2 call
    const stage = await p.r2!(JSON.parse(JSON.stringify(d)) as SanitizedDataset)
    // L4 — the stage's credentials are closed exactly once on EVERY outcome (success, any failure, cancellation).
    // Closing only invalidates credentials: it never publishes, never touches the checkpoint, and an error from
    // close() itself is swallowed so it can never mask the original outcome.
    let closed = false
    const closeStage = () => {
      if (closed) return
      closed = true
      try { if (stage && typeof stage.close === 'function') stage.close() } catch { /* never masks the outcome */ }
    }
    try {
      if (!stage || typeof stage.assertBudget !== 'function') throw new OrchestrationRefusal('the R2 stage has no budget check')
      if (typeof stage.beginHeads !== 'function') throw new OrchestrationRefusal('the R2 stage has no HEAD phase')
      if (typeof stage.close !== 'function') throw new OrchestrationRefusal('the R2 stage cannot close its credentials')
      checkR2Identity(stage.source)
      interrupted()
      await p.identity.assertFresh()                                                // WP-2 — before the R2 stage
      const estimate = estimateR2Work(d)
      stage.assertBudget(estimate, now())                                           // W7-e — refused before ANY R2 call
      // listing (A only) → the HEAD phase (B for the discovered keys, C) — never entered after an incomplete listing
      const headPhase = async (approved: string[]): Promise<R2MetadataSource> => {
        interrupted()
        const src = await stage.beginHeads(approved, estimate, now())
        checkR2Identity(src)
        return src
      }
      try {
        // F-2: the signal is observed before every LIST / HEAD and before requesting B — no R2 call after cancellation
        d = await extractR2Metadata({ source: stage.source, dataset: signArtifact('dataset', d, integrityKey), integrityKey, now, wholePublicBucketListing: true, headPhase, signal: p.signal })
      } catch (e) {
        if (e instanceof R2ExtractionCancelled || p.signal?.aborted) throw new ExtractionInterrupted()
        throw e
      }
    } finally {
      closeStage()                                                                  // L4 — success, failure or cancellation alike
    }
    log(`r2: ${d.extraction.r2.state}`)
  } else {
    log(`firestore: canary ${d.extraction.firestore.state}`)
  }

  // 6: validate → sign → verify the exact bytes → publish atomically (nothing unsigned is ever written).
  interrupted()
  const fin = signAndPublish(d, out.path, mf.path, p.mode)
  log(`published a signed ${fin.complete ? 'complete' : 'INCOMPLETE'} dataset`)
  const t = fin.dataset.totals
  return {
    output: out.path, manifest: mf.path, mode: p.mode, complete: fin.complete,
    firestore: fin.dataset.extraction.firestore.state, r2: fin.dataset.extraction.r2.state,
    integrity: { keyId: fin.keyId, tag: fin.tag },
    counts: { galleries: t.galleries, events: t.events, mediaAssets: t.mediaAssets, privateObjects: t.privateObjects, publicObjects: t.publicObjects },
    ...(checkpoint ? { checkpoint } : {}),
  }

  /** Validate → sign → verify the exact bytes → publish the dataset and its manifest atomically and exclusively. */
  function signAndPublish(ds: SanitizedDataset, target: string, manifestTarget: string, mode: ExtractionMode | 'firestore-checkpoint') {
    if (!target || !manifestTarget) throw new OrchestrationRefusal('an output path is missing; nothing was published')
    const valid = validateDataset(JSON.parse(JSON.stringify(ds)))
    if (!valid.ok) throw new OrchestrationRefusal(`the extracted dataset is invalid — ${valid.errors.slice(0, 3).join('; ')}`)
    const signed = signArtifact('dataset', valid.dataset, integrityKey)
    const text = formatSignedArtifact('dataset', signed)
    const check = readSignedArtifactText('dataset', text, integrityKey)
    if (!check.ok || check.tag !== signed.integrity.tag) throw new OrchestrationRefusal('the signed dataset did not verify; nothing was published')
    const complete = isDatasetComplete(valid.dataset)
    const manifest = {
      kind: MANIFEST_KIND, schemaVersion: 1,
      artifact: 'dataset', file: path.basename(target), mode, createdAt: new Date(now()).toISOString(),
      integrity: { algorithm: INTEGRITY_ALGORITHM, canonicalization: CANONICALIZATION, keyId: integrityKeyId(integrityKey), tag: signed.integrity.tag },
      extraction: { firestore: valid.dataset.extraction.firestore.state, r2: valid.dataset.extraction.r2.state }, complete,
      retention: { decision: 'D10', maxDays: RETENTION_MAX_DAYS, deleteBy: new Date(now() + RETENTION_MAX_DAYS * 86_400_000).toISOString(), enforcement: 'not implemented (A10)' },
    }
    publish([{ target, text }, { target: manifestTarget, text: JSON.stringify(manifest, null, 2) }], io, p.signal)
    return { dataset: valid.dataset, complete, tag: signed.integrity.tag, keyId: manifest.integrity.keyId, output: target, manifest: manifestTarget }
  }
}
