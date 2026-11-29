// Photos V1 remediation · the REAL upload queue hook (useUploadQueue), driven end to end in Node.
//
// React is replaced by tests/helpers/miniReact (no jsdom in this repo). The network is a fake
// server that models the three upload routes, the pending-only clean-up and object storage, and
// RECORDS every request: its Authorization header and whether its signal was aborted. Image
// processing is the one stub (no canvas in Node); everything else — the driver, the state machine,
// abort/timeout composition, clean-up and error classification — is the production code.
//
//   PH-01 fresh ID token per request · PH-04 cancel during prepare / PUT / complete · PH-05 a lost
//   /complete response never deletes or re-uploads a stored photo · PH-07 Retry restarts the queue ·
//   PH-08 "Upload them anyway" is not re-flagged · PH-09 pause / resume · PH-10 request timeout ·
//   PH-11 duplicate-scan failure is reported · PH-27 Clear cancels in-flight work

import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('react', async () => await import('./helpers/miniReact'))

const h = vi.hoisted(() => ({ token: 'A', tokenCalls: 0 }))
vi.mock('@/components/auth/AuthProvider', () => ({
  useAuth: () => ({ getToken: async () => { h.tokenCalls++; return h.token } }),
}))
vi.mock('@/features/media-studio/utils/browserImage', async orig => {
  const real = await orig<typeof import('@/features/media-studio/utils/browserImage')>()
  return {
    ...real,
    processImage: async (file: File, _p: unknown, _plan: unknown, _o: unknown, onStage?: (s: string) => void, known?: string | null) => {
      onStage?.('read'); onStage?.('checksum'); onStage?.('decode'); onStage?.('encode')
      const blob = (n: number) => new Blob([new Uint8Array(n)], { type: 'image/jpeg' })
      return {
        renditions: [
          { rendition: 'original',  blob: blob(300), width: 40, height: 30, mimeType: 'image/jpeg' },
          { rendition: 'medium',    blob: blob(200), width: 20, height: 15, mimeType: 'image/jpeg' },
          { rendition: 'thumbnail', blob: blob(100), width: 10, height: 8,  mimeType: 'image/jpeg' },
        ],
        source: { width: 40, height: 30 },
        checksum: known ?? await real.hashBytes(await file.arrayBuffer()),
      }
    },
  }
})
vi.mock('@/features/photo-branding/utils/prepareOverlay', () => ({ prepareOverlay: async () => ({ overlay: null, release: () => undefined }) }))
vi.mock('@/features/media-studio/utils/requestSignals', async orig => ({
  ...(await orig<typeof import('@/features/media-studio/utils/requestSignals')>()),
  REQUEST_TIMEOUT_MS: 150,
}))
vi.mock('@/features/media-studio/utils/uploadTimings', async orig => ({
  ...(await orig<typeof import('@/features/media-studio/utils/uploadTimings')>()),
  reportTimings: () => undefined,
}))

import { renderHook } from './helpers/miniReact'
import { useUploadQueue, type UploadQueue, type UploadTarget } from '@/features/media-studio/hooks/useUploadQueue'
import { railStateFor } from '@/features/media-studio/utils/railState'
import { scanForDuplicates } from '@/features/media-studio/utils/duplicates'
import { hashBytes } from '@/features/media-studio/utils/browserImage'

// ── the fake server ──────────────────────────────────────────────────────────
type Mode = 'ok' | 'hang' | 'fail503' | 'hangOnce' | 'commitThenHang' | 'lost' | 'gate'
interface Call { method: string; path: string; auth: string | null; signal: AbortSignal | null | undefined; body: string | null }
const srv = {
  calls: [] as Call[],
  prepare: 'ok' as Mode, put: 'ok' as Mode, complete: 'ok' as Mode, duplicates: 'ok' as 'ok' | 'fail500',
  expired: new Set<string>(),
  onPut: null as null | (() => void),
  assets: new Map<string, 'pending' | 'ready' | 'deleted'>(),
  storedChecksums: [] as string[],
  gate: null as null | Promise<void>,
  prepareGate: null as null | Promise<void>,
  openGate: () => undefined as void,
  seq: 0,
}
const res = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
const hang = (signal: AbortSignal | null | undefined) => new Promise<Response>((_r, reject) => {
  const fire = () => reject(signal?.reason ?? new DOMException('aborted', 'AbortError'))
  if (signal?.aborted) fire(); else signal?.addEventListener('abort', fire, { once: true })
})
const authOf = (init?: RequestInit) => ((init?.headers ?? {}) as Record<string, string>).Authorization ?? null

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), 'http://app.test')
  const method = init?.method ?? 'GET'
  const call: Call = { method, path: url.pathname + url.search, auth: authOf(init), signal: init?.signal, body: typeof init?.body === 'string' ? init.body : null }
  srv.calls.push(call)

  if (url.host === 'r2.test') {                                   // object storage (signed PUT)
    srv.onPut?.()
    if (srv.put === 'hang') return hang(init?.signal)
    if (srv.put === 'gate') { await srv.gate; return new Response(null, { status: 200 }) }
    return new Response(null, { status: 200 })
  }
  if (call.auth && srv.expired.has(call.auth.replace('Bearer ', ''))) return res(401, { error: 'Unauthorized' })

  if (url.pathname.endsWith('/uploads/duplicates')) {
    if (srv.duplicates === 'fail500') return res(500, { error: 'boom' })
    const body = JSON.parse(String(init?.body)) as { candidates: { itemId: string; checksum: string }[] }
    const existing = srv.storedChecksums.map((checksum, i) => ({ assetId: `old${i}`, checksum, galleryId: 'g1', albumId: null, originalFilename: 'old.jpg', uploadedAtMs: 1 }))
    return res(200, scanForDuplicates(body.candidates, existing))
  }
  if (url.pathname.endsWith('/uploads/prepare')) {
    const mode = srv.prepare
    if (mode === 'hangOnce') srv.prepare = 'ok'
    if (mode === 'hang' || mode === 'hangOnce') return hang(init?.signal)
    if (mode === 'gate') await srv.prepareGate
    if (mode === 'fail503') { srv.prepare = 'ok'; return res(503, { error: 'Could not start this upload. Please try again.' }) }
    const body = JSON.parse(String(init?.body)) as { renditions: { rendition: string; mimeType: string }[] }
    const assetId = `asset${++srv.seq}`
    srv.assets.set(assetId, 'pending')
    return res(200, {
      assetId, sessionId: null,
      renditions: body.renditions.map(r => ({ rendition: r.rendition, path: `events/e/photos/${r.rendition}/${assetId}.jpg`, uploadUrl: `https://r2.test/${assetId}/${r.rendition}`, mimeType: r.mimeType, writeOnce: false })),
    })
  }
  if (url.pathname.endsWith('/uploads/complete')) {
    const { assetId } = JSON.parse(String(init?.body)) as { assetId: string }
    if (srv.complete === 'hang') return hang(init?.signal)
    srv.assets.set(assetId, 'ready')                               // the server commits…
    if (srv.complete === 'commitThenHang') return hang(init?.signal)   // …and the response never arrives
    if (srv.complete === 'lost') throw new TypeError('Failed to fetch')
    return res(201, { asset: { assetId, bytesStored: 600 } })
  }
  const del = url.pathname.match(/\/assets\/([^/]+)$/)
  if (del && method === 'DELETE') {
    const id = decodeURIComponent(del[1])
    const state = srv.assets.get(id)
    if (url.searchParams.get('pendingOnly') === '1' && state && state !== 'pending') {
      return res(409, { code: 'ASSET_NOT_PENDING', status: state })
    }
    srv.assets.set(id, 'deleted')
    return res(200, { deleted: true })
  }
  return res(404, { error: 'not found' })
}) as typeof fetch

;(globalThis as { window?: unknown }).window = { addEventListener: () => undefined, removeEventListener: () => undefined }

// ── helpers ──────────────────────────────────────────────────────────────────
const TARGET = {
  eventId: 'e1', galleryId: 'g1', albumId: null,
  profile: { id: 'balanced' } as UploadTarget['profile'],
  plan: { keepOriginal: true, generateMedium: true, generateThumbnail: true },
  branding: null,
} satisfies UploadTarget
let fileSeq = 0
const file = (content = `photo-${++fileSeq}`) => new File([content], `${content}.jpg`, { type: 'image/jpeg' })
const of = (q: UploadQueue) => q.items.map(i => i.state)
const callsTo = (fragment: string, method?: string) => srv.calls.filter(c => c.path.includes(fragment) && (!method || c.method === method))

/** Polls every macrotask (no batched flush) — for cancelling the instant a request is in flight. */
async function soon(ok: () => boolean, label: string) {
  for (let i = 0; i < 5000; i++) { if (ok()) return; await new Promise(r => setTimeout(r, 0)) }
  throw new Error(`timed out waiting for: ${label}`)
}

async function until(flush: () => Promise<void>, ok: () => boolean, label: string) {
  for (let i = 0; i < 300; i++) { if (ok()) return; await flush(); await new Promise(r => setTimeout(r, 10)) }
  throw new Error(`timed out waiting for: ${label}`)
}

beforeEach(() => {
  srv.calls.length = 0
  srv.prepare = 'ok'; srv.put = 'ok'; srv.complete = 'ok'; srv.duplicates = 'ok'
  srv.expired.clear(); srv.onPut = null; srv.assets.clear(); srv.storedChecksums = []; srv.seq = 0
  h.token = 'A'; h.tokenCalls = 0
})

describe('Photos V1 · the real upload queue, end to end against a recording fake server', { timeout: 30_000 }, () => {
  it('happy path: prepare → 3 PUTs → complete, every photo completed, nothing cleaned up', async () => {
    const q = renderHook(useUploadQueue)
    q.result().add([file(), file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => of(q.result()).every(s => s === 'completed'), 'both completed')
    expect(callsTo('/uploads/prepare')).toHaveLength(2)
    expect(srv.calls.filter(c => c.method === 'PUT' && c.path.startsWith('/asset'))).toHaveLength(6)
    expect(callsTo('/uploads/complete')).toHaveLength(2)
    expect(callsTo('/assets/', 'DELETE')).toHaveLength(0)
    expect(q.result().running).toBe(false)
  })

  it('PH-01 · a token that expires mid-upload is replaced: /complete uses the token current at call time', async () => {
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    // The ID token "expires" while the renditions are being PUT: the server now refuses it, and the
    // auth SDK hands out a new one.
    srv.onPut = () => { srv.expired.add('A'); h.token = 'B' }
    q.result().start(TARGET)
    await until(q.flush, () => of(q.result())[0] === 'completed', 'completed after token rotation')
    expect(callsTo('/uploads/prepare')[0].auth).toBe('Bearer A')
    expect(callsTo('/uploads/complete')[0].auth).toBe('Bearer B')
  })

  it('PH-01 · every API request asks for the token itself (no token captured for the whole run)', async () => {
    const q = renderHook(useUploadQueue)
    q.result().add([file(), file(), file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => of(q.result()).every(s => s === 'completed'), 'all completed')
    const apiCalls = srv.calls.filter(c => c.path.startsWith('/api/'))
    expect(apiCalls.length).toBeGreaterThanOrEqual(7)                     // 1 scan + 3 prepare + 3 complete
    expect(h.tokenCalls).toBeGreaterThanOrEqual(apiCalls.length)
  })

  it('PH-04 · Cancel during PREPARE waits for its answer, then releases the reservation it made (no unit left held)', async () => {
    let open!: () => void
    srv.prepareGate = new Promise<void>(r => { open = r })
    srv.prepare = 'gate'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await soon(() => callsTo('/uploads/prepare').length === 1, 'prepare in flight')
    q.result().cancelAll()
    await q.flush()
    // prepare is NOT cancelled: the server may already have committed the reservation
    // (it may still time out on its own; it is never aborted BY THE CANCEL)
    expect((callsTo('/uploads/prepare')[0].signal?.reason as DOMException | undefined)?.name).not.toBe('AbortError')
    open()
    await until(q.flush, () => !q.result().running && !q.result().releasing, 'run wound down')
    expect(srv.assets.get('asset1')).toBe('deleted')                       // released at once
    expect(callsTo('/assets/asset1?pendingOnly=1', 'DELETE')).toHaveLength(1)
    expect(srv.calls.filter(c => c.method === 'PUT')).toHaveLength(0)
    expect(callsTo('/uploads/complete')).toHaveLength(0)
    expect(of(q.result())).toEqual(['cancelled'])
  })

  it('PH-04 · Cancel during the PUTs aborts them and releases the pending reservation (pendingOnly)', async () => {
    srv.put = 'hang'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => srv.calls.filter(c => c.path.startsWith('/asset1/')).length === 3, 'PUTs in flight')
    q.result().cancelAll()
    await until(q.flush, () => !q.result().running && !q.result().releasing, 'run wound down')
    expect(srv.calls.filter(c => c.path.startsWith('/asset1/')).every(c => c.signal?.aborted)).toBe(true)
    expect(callsTo('/assets/asset1?pendingOnly=1', 'DELETE')).toHaveLength(1)
    expect(srv.assets.get('asset1')).toBe('deleted')                       // capacity unit given back
    expect(callsTo('/uploads/complete')).toHaveLength(0)
    expect(of(q.result())).toEqual(['cancelled'])
  })

  it('PH-04 / PH-05 · Cancel during COMPLETE after the server stored the photo: shown as completed, never deleted', async () => {
    srv.complete = 'commitThenHang'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await soon(() => callsTo('/uploads/complete').length === 1, 'complete in flight')
    q.result().cancelAll()
    await until(q.flush, () => !q.result().running && !q.result().releasing, 'run wound down')
    expect(callsTo('/uploads/complete')[0].signal?.aborted).toBe(true)
    expect((callsTo('/uploads/complete')[0].signal?.reason as DOMException | undefined)?.name).toBe('AbortError')
    expect(callsTo('/assets/asset1?pendingOnly=1', 'DELETE')).toHaveLength(1)
    expect(srv.assets.get('asset1')).toBe('ready')                         // the clean-up was refused
    expect(of(q.result())).toEqual(['completed'])
  })

  it('PH-05 · a lost /complete response: the stored photo is recognised, not deleted, not re-uploaded', async () => {
    srv.complete = 'lost'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => !q.result().running && ['completed', 'failed'].includes(of(q.result())[0]), 'settled')
    expect(srv.assets.get('asset1')).toBe('ready')
    expect(of(q.result())).toEqual(['completed'])
    expect(callsTo('/uploads/prepare')).toHaveLength(1)
    expect(q.result().counts.failed).toBe(0)
  })

  it('PH-10 · a request that never answers times out (classified "timeout"), and Retry then succeeds', async () => {
    srv.prepare = 'hangOnce'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => of(q.result())[0] === 'failed', 'timed out')
    expect(q.result().items[0].failure?.kind).toBe('timeout')
    expect(q.result().items[0].failure?.retryable).toBe(true)
    expect(q.result().running).toBe(false)                                 // the slot was freed; the run ended
    q.result().retryFailed()
    q.result().start(TARGET)                                              // the page continues through Start (PH-07)
    await until(q.flush, () => of(q.result())[0] === 'completed', 'retried')
    expect(callsTo('/uploads/prepare')).toHaveLength(2)
  })

  it('PH-07 · Retry re-queues the failed photo; the next Start uploads it to the destination chosen NOW, without re-scanning', async () => {
    srv.prepare = 'fail503'
    const q = renderHook(useUploadQueue)
    q.result().add([file(), file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => !q.result().running && q.result().counts.failed === 1 && q.result().counts.completed === 1, 'one failed')
    const scans = callsTo('/uploads/duplicates').length
    q.result().retryFailed()
    await q.flush()
    expect(q.result().counts.queued).toBe(1)                               // re-queued, not lost and not stuck in failed
    expect(q.result().running).toBe(false)                                  // never restarted against the OLD destination
    q.result().start({ ...TARGET, galleryId: 'g2' })
    await until(q.flush, () => q.result().counts.completed === 2, 'retry completed')
    expect(JSON.parse(callsTo('/uploads/prepare').at(-1)!.body ?? '{}').galleryId).toBe('g2')
    expect(q.result().counts.failed).toBe(0)
    expect(callsTo('/uploads/duplicates')).toHaveLength(scans)              // no re-scan
  })

  it('PH-08 · "Upload them anyway" uploads the duplicate now and it is never re-flagged', async () => {
    const dup = file('already-stored')
    srv.storedChecksums = [await hashBytes(await dup.arrayBuffer())]
    const q = renderHook(useUploadQueue)
    q.result().add([dup, file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => !q.result().running && q.result().counts.completed === 1, 'fresh photo done')
    expect(q.result().counts.duplicate).toBe(1)
    q.result().resolveDuplicates('upload')
    q.result().start(TARGET)                                              // the page continues through Start (PH-08)
    await until(q.flush, () => q.result().counts.completed === 2, 'duplicate uploaded')
    const dupItem = q.result().items.find(i => i.file === dup)
    expect(dupItem?.duplicateAllowed).toBe(true)
    expect(dupItem?.state).toBe('completed')
    expect(callsTo('/uploads/duplicates')).toHaveLength(1)                 // "upload anyway" did not re-scan
    // A later Start (a new photo added) never sends the overridden photo to the scan again.
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => q.result().counts.completed === 3, 'third done')
    const scans = callsTo('/uploads/duplicates')
    expect(scans).toHaveLength(2)
    const second = JSON.parse(scans[1].body ?? '{}') as { candidates: { itemId: string }[] }
    expect(second.candidates.map(c => c.itemId)).not.toContain(dupItem?.id)
    expect(q.result().counts.duplicate).toBe(0)
  })

  it('PH-09 · Pause parks the queue on the "paused" face (never "complete"); Resume finishes it', async () => {
    let open!: () => void
    srv.gate = new Promise<void>(r => { open = r })
    srv.put = 'gate'
    const q = renderHook(useUploadQueue)
    q.result().add(Array.from({ length: 6 }, () => file()))
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => q.result().counts.uploading + q.result().counts.processing === 4, '4 in flight')
    q.result().pause()
    await q.flush()
    expect(q.result().counts.paused).toBe(2)
    expect(railStateFor(q.result())).toBe('paused')
    open()
    await until(q.flush, () => !q.result().running, 'in-flight finished')
    expect(q.result().counts.completed).toBe(4)
    expect(railStateFor(q.result())).toBe('paused')                       // the old code showed "complete" here
    q.result().resume()
    await until(q.flush, () => q.result().counts.completed === 6, 'resumed')
    expect(railStateFor(q.result())).toBe('complete')
  })

  it('PH-07 · Retry WHILE a run is going: the running driver uploads the retried photo itself', async () => {
    srv.prepare = 'fail503'                                               // the first prepare fails, then ok
    let open!: () => void
    srv.gate = new Promise<void>(r => { open = r })
    srv.put = 'gate'                                                      // keep the run alive
    const q = renderHook(useUploadQueue)
    q.result().add([file(), file(), file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => q.result().counts.failed === 1, 'one failed while others upload')
    expect(q.result().running).toBe(true)
    q.result().retryFailed()
    await q.flush()
    open()
    await until(q.flush, () => q.result().counts.completed === 3, 'all three, retried one included')
    expect(callsTo('/uploads/prepare')).toHaveLength(4)
    expect(JSON.parse(callsTo('/uploads/prepare').at(-1)!.body ?? '{}').galleryId).toBe('g1')
  })

  it('review P3-2 · Retry while PAUSED keeps the photo for Resume; Resume uploads it; Cancel clears the pause', async () => {
    srv.prepare = 'fail503'
    let open!: () => void
    srv.gate = new Promise<void>(r => { open = r })
    srv.put = 'gate'
    const q = renderHook(useUploadQueue)
    q.result().add([file(), file(), file(), file(), file(), file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => q.result().counts.failed === 1, 'one failed')
    q.result().pause()
    q.result().retryFailed()
    open()
    await until(q.flush, () => !q.result().running, 'in-flight finished')
    expect(q.result().paused).toBe(true)
    q.result().resume()
    await until(q.flush, () => q.result().counts.completed === 6, 'all six, the retried one included')
    // and a cancel always leaves the queue un-paused
    q.result().pause()
    q.result().cancelAll()
    await q.flush()
    expect(q.result().paused).toBe(false)
  })

  it('PH-11 · a failed duplicate check is reported, and the upload still proceeds', async () => {
    srv.duplicates = 'fail500'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => of(q.result())[0] === 'completed', 'completed')
    expect(q.result().duplicateScanFailed).toBe(true)
  })

  it('PH-27 · Clear while uploading aborts the in-flight photo and releases its reservation', async () => {
    srv.put = 'hang'
    const q = renderHook(useUploadQueue)
    q.result().add([file()])
    await q.flush()
    q.result().start(TARGET)
    await until(q.flush, () => srv.calls.filter(c => c.path.startsWith('/asset1/')).length === 3, 'PUTs in flight')
    q.result().clear()
    await until(q.flush, () => !q.result().running, 'wound down')
    expect(q.result().items).toEqual([])
    expect(callsTo('/assets/asset1?pendingOnly=1', 'DELETE')).toHaveLength(1)
    expect(srv.assets.get('asset1')).toBe('deleted')
  })
})
