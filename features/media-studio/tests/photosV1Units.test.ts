// Photos V1 remediation · pure units: error classification by status/code (PH-06), the chunked
// duplicate scan (PH-11), the summary-rail face (PH-09) and request timeout/cancel composition (PH-10).

import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { UploadRequestError, classifyUploadError } from '@/features/media-studio/utils/uploadErrors'
import { scanDuplicatesInChunks } from '@/features/media-studio/utils/duplicateScanClient'
import { scanForDuplicates, type DuplicateCandidate, type ExistingAssetRef } from '@/features/media-studio/utils/duplicates'
import { railStateFor } from '@/features/media-studio/utils/railState'
import { countByState, type UploadItemState } from '@/features/media-studio/utils/queueMachine'
import { throwIfAborted, withTimeout } from '@/features/media-studio/utils/requestSignals'

const api = (status: number, message: string, code: string | null = null) => new UploadRequestError(message, status, code, null)

describe('PH-06 · upload errors are classified by server code and HTTP status first', () => {
  it.each([
    ['401 Unauthorized (expired ID token)',            api(401, 'Unauthorized'),                                         'auth',           true],
    ['403 missing permission',                          api(403, 'Missing required permission: events.'),                'forbidden',      false],
    ['404 gallery deleted',                             api(404, 'Gallery not found'),                                    'missing_target', false],
    ['415 UPLOAD_FORMAT_REJECTED at prepare',           api(415, 'Media Studio stores optimized JPEG photos only.', 'UPLOAD_FORMAT_REJECTED'), 'file_rejected', false],
    ['413 UPLOAD_SIZE_REJECTED at complete',            api(413, 'The original image is larger than allowed for this event.', 'UPLOAD_SIZE_REJECTED'), 'file_rejected', false],
    ['415 UPLOAD_CONTENT_REJECTED at complete',         api(415, 'The original file is not a JPEG.', 'UPLOAD_CONTENT_REJECTED'), 'file_rejected', false],
    ['422 JPEG metadata refused',                       api(422, 'This photo still carries metadata.', 'UPLOAD_JPEG_METADATA'), 'file_rejected', false],
    ['422 JPEG dimensions refused',                     api(422, 'Too large.', 'UPLOAD_JPEG_DIMENSIONS'),                 'file_rejected',  false],
    ['503 content could not be verified (transient)',   api(503, 'We couldn’t verify the uploaded image.', 'UPLOAD_CONTENT_UNVERIFIED'), 'provider', true],
    ['423 platform uploads switched off',               api(423, 'Uploads are paused.', 'UPLOADS_DISABLED'),             'uploads_paused', true],
    ['429 rate limited',                                api(429, 'Slow down'),                                            'provider',       true],
    ['client: no token at all',                         api(401, 'Your session has expired.', 'AUTH_REQUIRED'),           'auth',           true],
  ])('%s', (_label, error, kind, retryable) => {
    const f = classifyUploadError(error)
    expect(f.kind).toBe(kind)
    expect(f.retryable).toBe(retryable)
  })

  it('codes and prose that already worked are unchanged', () => {
    expect(classifyUploadError(api(409, 'full', 'PHOTO_CAPACITY_FULL')).kind).toBe('photo_capacity')
    expect(classifyUploadError(api(412, 'x', 'STORAGE_WRITE_CONFLICT')).kind).toBe('write_conflict')
    expect(classifyUploadError(api(503, 'Media storage is not configured for this deployment.')).kind).toBe('not_configured')
    expect(classifyUploadError(new Error('Upload timed out.')).kind).toBe('timeout')
    expect(classifyUploadError(new TypeError('Failed to fetch')).kind).toBe('network')
    expect(classifyUploadError(new DOMException('The request timed out.', 'TimeoutError')).kind).toBe('timeout')
  })
})

describe('PH-11 · the duplicate scan is sent in chunks the server accepts', () => {
  const hex = (n: number) => n.toString(16).padStart(64, '0')
  const stored = (checksum: string, i: number): ExistingAssetRef => ({ assetId: `s${i}`, checksum, galleryId: 'g', albumId: null, originalFilename: null, uploadedAtMs: 1 })

  it('a 1,300-photo batch against a 300-candidate limit: every chunk ≤ limit, the result equals a single unlimited scan', async () => {
    const LIMIT = 300
    const candidates: DuplicateCandidate[] = Array.from({ length: 1_300 }, (_, i) => ({ itemId: `i${i}`, checksum: hex(i % 1_100) }))   // 200 within-batch repeats
    const storedSet = [hex(5), hex(450), hex(1_050)].map(stored)                                                                   // matches in three different chunks
    const sizes: number[] = []
    const scan = await scanDuplicatesInChunks(candidates, async chunk => {
      sizes.push(chunk.length)
      if (chunk.length > LIMIT) return { ok: false, status: 413 }
      return { ok: true, scan: scanForDuplicates(chunk, storedSet) }
    })
    expect(scan).not.toBeNull()
    expect(scan).toEqual(scanForDuplicates(candidates, storedSet))
    // checksum 5 occurs twice (i=5, i=1105), 450 and 1,050 once each → 4 stored matches;
    // the other 199 repeats are within-batch duplicates, found ACROSS chunk boundaries.
    expect(scan!.matches).toHaveLength(4)
    expect(scan!.intraBatch).toHaveLength(199)
    expect(sizes.filter(s => s <= LIMIT).reduce((a, b) => a + b, 0)).toBe(1_100)    // each distinct checksum looked up once
  })

  it('a chunk that fails for any other reason makes the scan report failure (null), not "no duplicates"', async () => {
    const r = await scanDuplicatesInChunks([{ itemId: 'a', checksum: hex(1) }], async () => ({ ok: false, status: 500 }))
    expect(r).toBeNull()
  })
})

describe('PH-09 · the summary rail face', () => {
  const counts = (states: UploadItemState[]) => countByState(states)
  it('paused with parked photos is "paused", never "complete" or "ready"', () => {
    expect(railStateFor({ running: false, paused: true, counts: counts(['completed', 'completed', 'paused']) })).toBe('paused')
    expect(railStateFor({ running: false, paused: true, counts: counts(['paused', 'paused']) })).toBe('paused')
    expect(railStateFor({ running: true,  paused: true, counts: counts(['uploading', 'paused']) })).toBe('paused')
  })
  it('the other faces are unchanged', () => {
    expect(railStateFor({ running: true,  paused: false, counts: counts(['uploading', 'queued']) })).toBe('uploading')
    expect(railStateFor({ running: false, paused: false, counts: counts(['completed', 'completed']) })).toBe('complete')
    expect(railStateFor({ running: false, paused: false, counts: counts(['queued']) })).toBe('ready')
    expect(railStateFor({ running: false, paused: true,  counts: counts(['completed']) })).toBe('complete')   // paused, but nothing left parked
  })
})

// SOURCE-CONTRACT checks for UI wiring Node cannot render (no DOM in this repo). They pin the exact
// expression each fix depends on; the behaviour itself is React's (a new `key` remounts) or the
// browser's (`onError`).
describe('UI wiring (source contract)', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8')

  it('PH-13 · the public grid is keyed by album, so switching album resets photos and cursor', () => {
    const page = read('app/events/[slug]/gallery/[gallerySlug]/page.tsx')
    expect(page).toMatch(/<PublicPhotoGrid\s[^>]*key=\{albumSlug \?\? 'all'\}/)
    // …and the grid seeds its state from `initial` (so a remount is exactly a reset)
    const grid = read('features/public-gallery/components/PublicPhotoGrid.tsx')
    expect(grid).toContain('useState<PublicPhoto[]>(initial.photos)')
    expect(grid).toContain('useState<string | null>(initial.nextCursor)')
  })

  it('PH-12 · Bulk Move sends the destination gallery with the album', () => {
    expect(read('features/media-studio/components/BulkActionsPanel.tsx')).toContain('{ toGalleryId: galleryId, toAlbumId: moveTo }')
  })

  it('PH-14 · the organizer download asks /links for the master, never the tile thumbnail', () => {
    const src = read('features/media-studio/components/GalleryBrowserClient.tsx')
    const dl = src.slice(src.indexOf('const download = useCallback'), src.indexOf('const removePhoto'))
    expect(dl).toContain('/links`)).downloadUrl')
    expect(dl).not.toContain('downloadFile(\n        asset.thumbnailUrl')
    expect(dl).not.toMatch(/downloadFile\(\s*asset\.thumbnailUrl/)
  })

  it('PH-25 · both grids replace a failed image with a placeholder', () => {
    expect(read('features/public-gallery/components/PublicPhotoGrid.tsx')).toContain('onError={() => markBroken(photo.url)}')
    expect(read('features/media-studio/components/GalleryBrowserClient.tsx')).toContain('onError={() => markTileBroken(asset.thumbnailUrl as string)}')
  })

  it('PH-27 · the detail drawer closes on Escape and takes focus', () => {
    const src = read('features/media-studio/components/PhotoDetailDrawer.tsx')
    expect(src).toContain("if (e.key === 'Escape') onCloseRef.current()")
    expect(src).toContain('panelRef.current?.focus()')
  })
})

describe('PH-10 · request timeout composed with cancellation', () => {
  it('times out with a TimeoutError', async () => {
    const t = withTimeout(null, 20)
    await new Promise(r => setTimeout(r, 60))
    expect(t.signal.aborted).toBe(true)
    expect((t.signal.reason as DOMException).name).toBe('TimeoutError')
  })
  it('a cancellation wins with an AbortError, and done() stops the timer', async () => {
    const run = new AbortController()
    const t = withTimeout(run.signal, 10_000)
    run.abort()
    expect(t.signal.aborted).toBe(true)
    expect((t.signal.reason as DOMException).name).toBe('AbortError')
    expect(() => throwIfAborted(t.signal)).toThrow()
    const u = withTimeout(new AbortController().signal, 20)
    u.done()
    await new Promise(r => setTimeout(r, 60))
    expect(u.signal.aborted).toBe(false)
  })
})
