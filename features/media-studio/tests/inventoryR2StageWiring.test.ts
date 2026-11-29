// P2.3 WP-7 (W7-i) — the CLI's R2 STAGE wiring (extraction/r2StageWiring.ts), end to end through the REAL orchestrator
// (runExtraction) with fake Firestore data, the S3 stand-in behind the loopback client, and a fake hidden prompt. Proven:
//   • prompt order: bundle 1 (A + C) after the checkpoint, bundle 2 (B) only after a COMPLETE listing with ≥ 1 approved
//     public key, the key list written BEFORE the B prompt; every prompt is capped at MAX_R2_CREDENTIAL_BYTES;
//   • ZERO approved public keys: no key list, no B prompt, no public HEAD — the private HEADs (C) only;
//   • the bundle must match the pinned R2 target (account, buckets, environment) — refused before any R2 request;
//   • the PRODUCTION source (the CLI's createSource) stays refused by both locks; the session is closed; nothing final;
//   • cancellation at the B prompt: ExtractionInterrupted, no further R2 request, session closed, checkpoint kept;
//   • the stage is closed exactly once; no credential value in any notice, error or published file.
// Nothing here touches a network: the only transport is the injected stand-in (no socket).

import { afterAll, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { ExtractionInterrupted, runExtraction, type OrchestratorParams, type R2StageProvider } from '@/features/media-studio/inventory/extractionOrchestrator'
import { createR2StageProvider } from '@/features/media-studio/inventory/extraction/r2StageWiring'
import { createR2S3MetadataSource } from '@/features/media-studio/inventory/extraction/production/r2S3Client'
import { MAX_R2_CREDENTIAL_BYTES, R2SessionRefusal, type R2Session } from '@/features/media-studio/inventory/extraction/production/r2Session'
import { expectedPrivateObjectKeys } from '@/features/media-studio/inventory/extraction/production/r2AccessPolicy'
import { publicHeadKeyListPath } from '@/features/media-studio/inventory/publicHeadKeyList'
import { InventoryTripwireError } from '@/features/media-studio/inventory/inventoryGuards'
import { ProductionNotActivatedError, PRODUCTION_ACTIVATION } from '@/features/media-studio/inventory/productionActivation'
import { AdapterNotApprovedError } from '@/features/media-studio/inventory/extraction/production/firestoreProductionAdapter'
import { createFakeFirestoreCounter } from '@/features/media-studio/inventory/extraction/fakeSources'
import type { SanitizedDataset } from '@/features/media-studio/inventory/extraction/datasetSchema'
import type { R2NetworkTarget } from '@/features/media-studio/inventory/r2NetworkPolicy'
import { mainWorld } from './helpers/extractionWorld'
import { asTestDouble, loopbackSigner, type MintedBundle } from './helpers/r2TestDouble'
import { ACCOUNT, PRIVATE_BUCKET, PROJECT, PUBLIC_BUCKET, T0, bundle1, bundle2, createS3Double, leakedSecret, prodFirestoreSource } from './helpers/r2CredentialWorld'

/* eslint-disable @typescript-eslint/no-explicit-any */
const repo = process.cwd()
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-w7i-'))
afterAll(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })
let dirN = 0
const freshDir = () => { const d = path.join(tmpRoot, `out${++dirN}`); fs.mkdirSync(d); return d }
const CHECKPOINT_FILES = ['inventory-dataset.firestore-checkpoint.json', 'inventory-dataset.firestore-checkpoint.manifest.json']
const LABEL_1 = 'R2 listing + private HEAD credentials (JSON, hidden): '
const LABEL_2 = 'R2 public HEAD credential (JSON, hidden): '
const NETWORK: R2NetworkTarget = Object.freeze({ environment: 'rehearsal', accountId: ACCOUNT, privateBucket: PRIVATE_BUCKET, publicBucket: PUBLIC_BUCKET })

interface Harness {
  params: OrchestratorParams
  dir: string
  prompts: Array<{ label: string; maxBytes: number; keyListExisted: boolean }>
  notices: string[]
  double: ReturnType<typeof createS3Double>
  sessions: R2Session[]
  closes: () => number
  controller: AbortController
  dataset: () => SanitizedDataset | null
}

/**
 * One full run's parameters: fake Firestore (production-kind, keyless-contract simulation) → the signed checkpoint →
 * the R2 stage built by createR2StageProvider over the stand-in. `onPrompt` may replace a bundle or act (abort).
 */
function harness(o: {
  network?: R2NetworkTarget
  publicObjects?: 'world' | 'none'
  bundle1?: (d: SanitizedDataset) => string
  onPrompt?: (label: string, h: Harness) => string | undefined
  createSource?: (s: R2Session, h: Harness) => ReturnType<typeof createR2S3MetadataSource>
} = {}): Harness {
  const w = mainWorld()
  const model = { ...w.r2, public: o.publicObjects === 'none' ? [] : w.r2.public }
  const double = createS3Double(model)
  const dir = freshDir()
  const output = path.join(dir, 'inventory-dataset.json')
  const clock = { t: T0 + 1000 }
  const now = () => clock.t
  const controller = new AbortController()
  let current: SanitizedDataset | null = null
  let closes = 0
  const minted: MintedBundle[] = []                                              // F-2: every bundle this harness hands the stage
  const h: Harness = {} as Harness
  const source = prodFirestoreSource(w)
  const sourceIdentity = source.identity()
  const inner = createR2StageProvider({
    network: o.network ?? NETWORK, outputPath: output, repoRoot: repo, signal: controller.signal, now,
    prompt: async (label, opts) => {
      h.prompts.push({ label, maxBytes: opts.maxBytes, keyListExisted: fs.existsSync(publicHeadKeyListPath(output)) })
      const custom = o.onPrompt?.(label, h)
      if (controller.signal.aborted) throw new Error('key entry was interrupted')
      if (custom !== undefined) return new Uint8Array(Buffer.from(custom, 'utf8'))
      if (label === LABEL_1) { const b1 = bundle1(current!); minted.push(b1); return new Uint8Array(Buffer.from(o.bundle1 ? o.bundle1(current!) : b1.text, 'utf8')) }
      const keys: string[] = JSON.parse(fs.readFileSync(publicHeadKeyListPath(output), 'utf8'))
      const b2 = bundle2(keys)
      minted.push(b2)
      return new Uint8Array(Buffer.from(b2.text, 'utf8'))
    },
    notice: line => h.notices.push(line),
    createSource: s => {
      h.sessions.push(s)
      // F-2: the wiring established the session through the real path; the harness revokes its endpoint signing and
      // signs loopback requests with the fixture credentials it handed the stage
      return o.createSource ? o.createSource(s, h) : createR2S3MetadataSource({ target: { kind: 'loopback-double', hostPort: '127.0.0.1:9', sign: loopbackSigner(minted) }, session: asTestDouble(s), timeoutMs: 5000, fetchImpl: double.fetchImpl, now, signal: controller.signal })
    },
  })
  const provider: R2StageProvider = async d => {
    current = d
    const stage = await inner(d)
    return { ...stage, close: () => { closes++; stage.close() } }
  }
  Object.assign(h, {
    dir, prompts: [], notices: [], double, sessions: [], controller, closes: () => closes, dataset: () => current,
    params: {
      target: { environment: 'rehearsal', projectId: PROJECT, databaseId: '(default)' }, mode: 'full',
      firestore: source, counter: createFakeFirestoreCounter(w.collections, { identity: () => sourceIdentity }), r2: provider,
      identity: { assertFresh: async () => undefined }, keys: { pseudonymKey: new Uint8Array(randomBytes(32)), integrityKey: new Uint8Array(randomBytes(32)) },
      output, repoRoot: repo, signal: controller.signal, now, log: () => undefined,
    } satisfies OrchestratorParams,
  })
  return h
}
const visible = (h: Harness, ...extra: unknown[]) => [...h.notices, ...extra.map(x => (x instanceof Error ? `${x.name}: ${x.message}` : String(x)))].join('\n')
const filesIn = (dir: string) => fs.readdirSync(dir).sort()

describe('W7-i · the R2 stage wiring, end to end through the orchestrator (stand-in transport)', () => {
  it('a clean run: bundle 1 after the checkpoint, the key list BEFORE bundle 2, B for exactly the listed keys; complete', async () => {
    const h = harness()
    const r = await runExtraction(h.params)
    expect(r).toMatchObject({ r2: 'complete', complete: true })
    expect(h.prompts.map(p => p.label)).toEqual([LABEL_1, LABEL_2])
    expect(h.prompts.every(p => p.maxBytes === MAX_R2_CREDENTIAL_BYTES)).toBe(true)
    expect(h.prompts[0].keyListExisted).toBe(false)                                        // the previous list was removed first
    expect(h.prompts[1].keyListExisted).toBe(true)                                         // written atomically before the B prompt
    const keys: string[] = JSON.parse(fs.readFileSync(publicHeadKeyListPath(h.params.output), 'utf8'))
    expect(keys.length).toBeGreaterThan(0)
    expect(h.notices[1]).toContain(`exactly ${keys.length} keys`)
    // every listing first (A), then HEADs signed by B (public) and C (private) only; every signature verified
    const firstHead = h.double.requests.findIndex(x => x.method === 'HEAD')
    expect(h.double.requests.slice(0, firstHead).every(x => x.credential === 'list' && x.query['encoding-type'] === 'url')).toBe(true)
    expect(h.double.requests.slice(firstHead).every(x => x.method === 'HEAD')).toBe(true)
    expect(h.double.heads().filter(x => x.bucket === PUBLIC_BUCKET).every(x => x.credential === 'publicHead' && keys.includes(x.key!))).toBe(true)
    expect(h.double.heads().filter(x => x.bucket === PRIVATE_BUCKET).map(x => x.credential)).toEqual(expectedPrivateObjectKeys(h.dataset()!).map(() => 'privateHead'))
    expect(h.double.signatureFailures).toEqual([])
    expect(h.closes()).toBe(1)
    expect(() => h.sessions[0].assertCallable('list', T0 + 2000)).toThrow(/session was closed/)
    expect(leakedSecret(visible(h))).toBeNull()
    for (const f of filesIn(h.dir)) expect(leakedSecret(fs.readFileSync(path.join(h.dir, f), 'utf8')), f).toBeNull()
  })

  it('ZERO approved public keys: no key list, no B prompt, no public HEAD — the private HEADs (C) only', async () => {
    const h = harness({ publicObjects: 'none' })
    const r = await runExtraction(h.params)
    expect(r.r2).toBe('complete')
    expect(h.double.heads().length).toBeGreaterThan(0)
    expect(h.prompts.map(p => p.label)).toEqual([LABEL_1])
    expect(fs.existsSync(publicHeadKeyListPath(h.params.output))).toBe(false)
    expect(h.notices.some(n => n.startsWith('R2 listing complete'))).toBe(false)
    expect(h.double.requests.some(x => x.credential === 'publicHead')).toBe(false)
    expect(h.double.heads().map(x => x.bucket)).toEqual(expectedPrivateObjectKeys(h.dataset()!).map(() => PRIVATE_BUCKET))
    expect(h.closes()).toBe(1)
  })

  it.each([
    ['another account', { ...NETWORK, accountId: 'fedcba9876543210fedcba9876543210' }, /another account than --r2-account/],
    ['another private bucket', { ...NETWORK, privateBucket: 'emu-private-other' }, /other buckets than the pinned R2 target/],
    ['another public bucket', { ...NETWORK, publicBucket: 'emu-public-other' }, /other buckets than the pinned R2 target/],
  ] as const)('a bundle for %s than the pinned target is refused BEFORE any R2 request; checkpoint kept; nothing final', async (_l, network, msg) => {
    const h = harness({ network })
    const e = await runExtraction(h.params).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2SessionRefusal)
    expect(e.message).toMatch(msg)
    expect(h.double.requests).toEqual([])
    expect(h.prompts.map(p => p.label)).toEqual([LABEL_1])
    expect(filesIn(h.dir)).toEqual([...CHECKPOINT_FILES].sort())
    expect(leakedSecret(visible(h, e))).toBeNull()
  })

  it('a swapped bundle (public bucket as the private side) is refused — no cross-bucket substitution', async () => {
    const h = harness({ bundle1: d => bundle1(d, { privateHead: { bucket: PUBLIC_BUCKET } }).text })
    const e = await runExtraction(h.params).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2SessionRefusal)
    expect(h.double.requests).toEqual([])
    expect(filesIn(h.dir)).toEqual([...CHECKPOINT_FILES].sort())
  })

  it('refuses an invalid pinned target at construction (nothing prompted)', () => {
    const base = { outputPath: path.join(tmpRoot, 'x.json'), repoRoot: repo, signal: new AbortController().signal, prompt: async () => new Uint8Array(), notice: () => undefined, createSource: () => { throw new Error('unused') } }
    for (const network of [
      { ...NETWORK, accountId: 'ABC' }, { ...NETWORK, environment: 'production' }, { ...NETWORK, publicBucket: NETWORK.privateBucket },
      { ...NETWORK, extra: 1 }, null,
    ]) expect(() => createR2StageProvider({ ...base, network: network as any }), JSON.stringify(network)).toThrow(InventoryTripwireError)
  })

  it('the PRODUCTION source (as the CLI builds it) stays refused by both locks: session closed, no request, nothing final', async () => {
    expect(PRODUCTION_ACTIVATION).toEqual({ approved: false, approvalRef: null })
    const h = harness({
      createSource: s => createR2S3MetadataSource({ target: { kind: 'production', ...NETWORK }, session: s, timeoutMs: 10_000, signal: h.controller.signal }),
    })
    const e = await runExtraction(h.params).then(() => null, x => x)
    expect(e).toBeInstanceOf(ProductionNotActivatedError)
    expect(e).toBeInstanceOf(AdapterNotApprovedError)
    expect(h.double.requests).toEqual([])
    expect(() => h.sessions[0].assertCallable('list', T0 + 2000)).toThrow(/session was closed/)
    expect(filesIn(h.dir)).toEqual([...CHECKPOINT_FILES].sort())
  })

  it('cancellation at the B prompt: ExtractionInterrupted; no request after it; session closed once; checkpoint kept', async () => {
    let requestsAtAbort = -1
    const h = harness({ onPrompt: (label, hh) => { if (label === LABEL_2) { requestsAtAbort = hh.double.requests.length; hh.controller.abort() } return undefined } })
    const e = await runExtraction(h.params).then(() => null, x => x)
    expect(e).toBeInstanceOf(ExtractionInterrupted)
    expect(requestsAtAbort).toBeGreaterThan(0)
    expect(h.double.requests).toHaveLength(requestsAtAbort)
    expect(h.double.heads()).toEqual([])
    expect(h.closes()).toBe(1)
    expect(() => h.sessions[0].assertCallable('privateHead', T0 + 2000)).toThrow(/session was closed/)
    expect(filesIn(h.dir).filter(f => !f.endsWith('.public-head-keys.json'))).toEqual([...CHECKPOINT_FILES].sort())
  })

  it('a refused B bundle (keys beyond the listing) stops the stage before ANY HEAD; closed once; nothing final', async () => {
    const h = harness({ onPrompt: (label, hh) => (label === LABEL_2 ? bundle2([...JSON.parse(fs.readFileSync(publicHeadKeyListPath(hh.params.output), 'utf8')), 'events/race-a-Ab12/photos/medium/99999999-c4c4-4c4c-8c4c-4c4c4c4c4c4c.jpg']).text : undefined) })
    const e = await runExtraction(h.params).then(() => null, x => x)
    expect(e).toBeInstanceOf(R2SessionRefusal)
    expect(h.double.heads()).toEqual([])
    expect(h.closes()).toBe(1)
    expect(filesIn(h.dir).filter(f => !f.endsWith('.public-head-keys.json'))).toEqual([...CHECKPOINT_FILES].sort())
    expect(leakedSecret(visible(h, e))).toBeNull()
  })
})
