// P2.3 WP-7 (W7-i) — the R2 STAGE wiring of the production extraction CLI (scripts/inventory-extract.ts), moved here
// unchanged in behaviour so that it can be exercised end to end offline. It holds no network code and no credential:
//   • the R2 network target (account + buckets) is PINNED by the caller from the CLI flags, before any prompt;
//   • `prompt` reads ONE hidden credential bundle (the CLI binds its terminal and the run's signal);
//   • `createSource` builds the S3 metadata source for the established session — the CLI passes the PRODUCTION target
//     (refused today by both locks); offline tests pass the loopback stand-in. There is no fallback between them.
// Order (unchanged): previous key list removed → bundle 1 (A + C) → session pinned to the target → source → listing
// (the orchestrator) → only after a COMPLETE listing with ≥ 1 approved public key: key list written → bundle 2 (B).
// Zero approved public keys: no key list, no B prompt, no B budget — the private HEADs (C) only.

import type { R2Stage, R2StageProvider } from '../extractionOrchestrator'
import { removeStalePublicHeadKeyList as importedRemoveStalePublicHeadKeyList, writePublicHeadKeyList as importedWritePublicHeadKeyList } from '../publicHeadKeyList'
import type { R2NetworkTarget } from '../r2NetworkPolicy'
import { validateR2NetworkTarget as importedValidateR2NetworkTarget } from '../r2NetworkPolicy'
import { InventoryTripwireError } from '../inventoryGuards'
import { expectedPrivateObjectKeys as importedExpectedPrivateObjectKeys } from './production/r2AccessPolicy'
import {
  MAX_R2_CREDENTIAL_BYTES as importedMAX_R2_CREDENTIAL_BYTES, assertR2Budget as importedAssertR2Budget, establishR2Session as importedEstablishR2Session, type R2Session,
} from './production/r2Session'
import type { R2MetadataSource } from './r2MetadataExtractor'

// P2.3 WP-7 (M-1) — the target pinning, credential establishment, budget, prompt-size and key-list functions, captured
// ONCE at module load: a later reassignment of an exported binding (jiti reads `module.fn` at call time) can never
// replace what the stage calls (nor receive the bundle the stage hands to the session).
const removeStalePublicHeadKeyList = importedRemoveStalePublicHeadKeyList
const writePublicHeadKeyList = importedWritePublicHeadKeyList
const validateR2NetworkTarget = importedValidateR2NetworkTarget
const expectedPrivateObjectKeys = importedExpectedPrivateObjectKeys
const MAX_R2_CREDENTIAL_BYTES = importedMAX_R2_CREDENTIAL_BYTES
const assertR2Budget = importedAssertR2Budget
const establishR2Session = importedEstablishR2Session

export interface R2StageWiring {
  /** The pinned R2 network target (CLI --environment, --r2-account and, for a rehearsal, the bucket flags). */
  network: R2NetworkTarget
  /** The final dataset path (the public HEAD key list is written beside it). */
  outputPath: string
  repoRoot: string
  /** The run's signal (Ctrl-C): closes the session and is passed to the key-list writer. */
  signal: AbortSignal
  /** Reads ONE hidden credential bundle (never an argument, variable or file). */
  prompt(label: string, opts: { maxBytes: number }): Promise<Uint8Array>
  /** An operator notice (stderr in the CLI) — counts, paths and hashes only, never a credential. */
  notice(line: string): void
  /** The S3 metadata source for an established session (production target in the CLI). */
  createSource(session: R2Session): R2MetadataSource
  now?: () => number
}

/** The R2 stage provider handed to runExtraction (`r2`). */
export function createR2StageProvider(w: R2StageWiring): R2StageProvider {
  const bad = validateR2NetworkTarget(w?.network)
  if (bad) throw new InventoryTripwireError(`the R2 stage is refused: ${bad}`)
  const network: R2NetworkTarget = Object.freeze({ ...w.network })
  const { outputPath, repoRoot, signal } = w
  const now = w.now ?? Date.now
  return async (firestoreComplete): Promise<R2Stage> => {
    // F-1: a new R2 run first removes any previous public HEAD key list (a regular file only; a link is refused)
    removeStalePublicHeadKeyList(outputPath, { repoRoot })
    w.notice(`R2 stage: mint the listing credential and the private HEAD credential for the Firestore checkpoint (${expectedPrivateObjectKeys(firestoreComplete).length} exact private object paths), then paste the bundle.`)
    const raw = await w.prompt('R2 listing + private HEAD credentials (JSON, hidden): ', { maxBytes: MAX_R2_CREDENTIAL_BYTES })
    let r2Session: R2Session
    try { r2Session = establishR2Session({ blob: raw, environment: network.environment, dataset: firestoreComplete, nowMs: now(), expected: network }) } finally { raw.fill(0) }
    // F-2: cancellation closes the session (no credential is used again) and cancels any in-flight request
    if (signal.aborted) r2Session.close()
    else signal.addEventListener('abort', () => r2Session.close(), { once: true })
    let source: R2MetadataSource
    // L4: a failure before the stage is handed to the orchestrator also closes the session (today: the production lock)
    try { source = w.createSource(r2Session) } catch (e) { r2Session.close(); throw e }
    return {
      source,
      close: () => r2Session.close(),                                               // L4: the orchestrator closes once, on every outcome
      assertBudget: (estimate, nowMs) => assertR2Budget(r2Session, 'list', { calls: estimate.listPages }, { nowMs }),
      async beginHeads(approved, estimate, nowMs) {
        const heads = { calls: estimate.privateHeads + approved.length }
        assertR2Budget(r2Session, 'privateHead', heads, { nowMs })
        if (approved.length) {
          // F-1: atomic, exclusive, re-validated write; B must match these exact keys
          const kl = writePublicHeadKeyList(outputPath, approved, { repoRoot, signal })
          w.notice(`R2 listing complete: mint the public HEAD credential for exactly ${kl.count} keys (${kl.path}; sha256 ${kl.sha256}), then paste the bundle.`)
          const rawB = await w.prompt('R2 public HEAD credential (JSON, hidden): ', { maxBytes: MAX_R2_CREDENTIAL_BYTES })
          try { r2Session.installPublicHead({ blob: rawB, approvedKeys: approved, nowMs: now() }) } finally { rawB.fill(0) }
          assertR2Budget(r2Session, 'publicHead', heads, { nowMs: now() })
          assertR2Budget(r2Session, 'privateHead', heads, { nowMs: now() })
        }
        return source
      },
    }
  }
}
