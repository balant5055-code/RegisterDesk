// PO-1 · Optimized JPEG uploads — `processImage` with a recording fake canvas.
//
// There is no canvas implementation in this repository (and no dependency may be added), so the
// DOM pieces are replaced by recording fakes: `createImageBitmap` returns a bitmap of a chosen
// size, and every canvas records what was drawn and what `toBlob` was asked to encode. That
// proves exactly what OUR code asks the browser to do: the source File is never returned, every
// rendition is a fresh `toBlob('image/jpeg', q)`, sizes/qualities follow the approved policy,
// aspect ratio is kept, nothing is upscaled, and white is painted before every JPEG draw.
//
// LIMITATION (stated, not hidden): a fake encoder cannot prove what a real browser's JPEG
// encoder writes. What IS proven is structural — no source byte reaches the output, because the
// only output path is `canvas.toBlob`, which encodes the canvas pixels. That canvas pixels carry
// no source EXIF/GPS is how canvas encoding works in browsers, but it is not verifiable here;
// a cross-browser check is listed as remaining work.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  MASTER_JPEG_QUALITY_MAX, MASTER_MAX_EDGE, MEDIUM_JPEG_QUALITY_MAX, MEDIUM_MAX_EDGE, THUMBNAIL_JPEG_QUALITY, THUMBNAIL_MAX_EDGE,
  processImage,
} from '@/features/media-studio/utils/browserImage'
import { COMPRESSION_PROFILES, findProfile, type CompressionProfile } from '@/features/media-studio/utils/compressionProfiles'

interface Op { op: string; args: unknown[] }
interface FakeCanvas { width: number; height: number; ops: Op[]; encoded: { mime: string; quality: number } | null }

const PLAN = { keepOriginal: true, generateMedium: true, generateThumbnail: true }
const SOURCE_MARKER = 'EXIF-GPS-SOURCE-MARKER-37.7749N-122.4194W'
let canvases: FakeCanvas[] = []
let bitmapOpts: unknown[] = []

function stubDom(width: number, height: number) {
  canvases = []
  bitmapOpts = []
  vi.stubGlobal('createImageBitmap', async (_blob: Blob, opts: unknown) => { bitmapOpts.push(opts); return { width, height } })
  vi.stubGlobal('document', {
    createElement: (tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element ${tag}`)
      const c: FakeCanvas = { width: 0, height: 0, ops: [], encoded: null }
      const ctx = {
        set fillStyle(v: unknown) { c.ops.push({ op: 'fillStyle', args: [v] }) },
        set imageSmoothingEnabled(v: unknown) { c.ops.push({ op: 'imageSmoothingEnabled', args: [v] }) },
        set imageSmoothingQuality(v: unknown) { c.ops.push({ op: 'imageSmoothingQuality', args: [v] }) },
        fillRect: (...a: unknown[]) => c.ops.push({ op: 'fillRect', args: a }),
        drawImage: (...a: unknown[]) => c.ops.push({ op: 'drawImage', args: a }),
      }
      const el = {
        get width() { return c.width }, set width(v: number) { c.width = v },
        get height() { return c.height }, set height(v: number) { c.height = v },
        getContext: () => ctx,
        toBlob: (cb: (b: Blob | null) => void, mime: string, quality: number) => {
          c.encoded = { mime, quality }
          // The fake encoder emits ONLY a description of the canvas — like a real encoder, it
          // has no access to the source file's bytes.
          cb(new Blob([`ENCODED ${mime} q=${quality} ${c.width}x${c.height}`], { type: mime }))
        },
      }
      canvases.push(c)
      return el
    },
  })
}
const sourceFile = (type = 'image/png') => new File([new Uint8Array(64), SOURCE_MARKER], 'source.png', { type })

beforeEach(() => stubDom(6000, 4000))
afterEach(() => vi.unstubAllGlobals())

describe('PO-1 · every rendition is a fresh optimized JPEG', () => {
  it('every preset, and every legacy/unknown id, produces new JPEG blobs — never the source File', async () => {
    for (const id of [...COMPRESSION_PROFILES.map(p => p.id), 'custom', 'original', 'premium', 'unknown-id']) {
      stubDom(6000, 4000)
      const file = sourceFile()
      const out = await processImage(file, findProfile(id), PLAN, null, undefined, 'a'.repeat(64))
      expect(out.renditions.map(r => r.rendition), id).toEqual(['original', 'medium', 'thumbnail'])
      for (const r of out.renditions) {
        expect(r.blob, `${id}/${r.rendition}`).not.toBe(file)
        expect(r.blob.type).toBe('image/jpeg')
        expect(r.mimeType).toBe('image/jpeg')
        const bytes = await r.blob.text()
        expect(bytes, `${id}/${r.rendition}`).toMatch(/^ENCODED image\/jpeg/)
        expect(bytes).not.toContain(SOURCE_MARKER)                      // no source byte reaches the output
      }
      expect(canvases.every(c => c.encoded?.mime === 'image/jpeg')).toBe(true)
    }
  })

  it('legacy and unknown profile ids resolve to Balanced', async () => {
    for (const id of ['custom', 'original', 'premium', 'unknown-id']) {
      stubDom(6000, 4000)
      const out = await processImage(sourceFile(), findProfile(id), PLAN, null, undefined, 'a'.repeat(64))
      expect(out.renditions.find(r => r.rendition === 'original'), id).toMatchObject({ width: 4000, height: 2667 })
      expect(canvases[0].encoded?.quality, id).toBeCloseTo(0.85)
    }
  })

  it('the passthrough branch is gone from the source', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'features/media-studio/utils/browserImage.ts'), 'utf8')
    expect(src).not.toMatch(/blob:\s*file\b/)
    expect(src).not.toMatch(/targetBytes\s*===\s*null/)
  })
})

describe('PO-1 · approved dimensions and qualities', () => {
  const table: Array<[string, { w: number; h: number; q: number }, { q: number }]> = [
    ['balanced', { w: 4000, h: 2667, q: 0.85 }, { q: 0.82 }],
    ['web',      { w: 2560, h: 1707, q: 0.78 }, { q: 0.78 }],
    ['ultra',    { w: 1920, h: 1280, q: 0.68 }, { q: 0.68 }],
  ]
  it.each(table)('%s: master, medium 1600 and thumbnail 400 with the policy qualities (6000×4000 source)', async (id, master, medium) => {
    const out = await processImage(sourceFile('image/jpeg'), findProfile(id), PLAN, null, undefined, 'a'.repeat(64))
    const by = Object.fromEntries(out.renditions.map((r, i) => [r.rendition, { w: r.width, h: r.height, q: canvases[i].encoded!.quality }]))
    expect(by.original.w).toBe(master.w); expect(by.original.h).toBe(master.h); expect(by.original.q).toBeCloseTo(master.q)
    expect(by.medium).toMatchObject({ w: MEDIUM_MAX_EDGE, h: 1067 }); expect(by.medium.q).toBeCloseTo(medium.q)
    expect(by.thumbnail).toMatchObject({ w: THUMBNAIL_MAX_EDGE, h: 267 }); expect(by.thumbnail.q).toBeCloseTo(THUMBNAIL_JPEG_QUALITY / 100)
    expect(medium.q).toBeLessThanOrEqual(MEDIUM_JPEG_QUALITY_MAX / 100)
  })

  it('preserves aspect ratio for portrait sources', async () => {
    stubDom(3000, 6000)
    const out = await processImage(sourceFile(), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64))
    expect(out.renditions.map(r => [r.rendition, r.width, r.height])).toEqual([['original', 2000, 4000], ['medium', 800, 1600], ['thumbnail', 200, 400]])
  })

  it('never upscales a small source', async () => {
    stubDom(800, 600)
    const out = await processImage(sourceFile(), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64))
    expect(out.renditions.map(r => [r.rendition, r.width, r.height])).toEqual([['original', 800, 600], ['medium', 800, 600], ['thumbnail', 400, 300]])
  })

  it('the master is clamped to 4000 px / q85 even if a profile asked for more', async () => {
    const oversized: CompressionProfile = { ...findProfile('balanced'), id: 'oversized', maxWidth: 12_000, jpegQuality: 100 }
    stubDom(10_000, 5_000)
    const out = await processImage(sourceFile(), oversized, PLAN, null, undefined, 'a'.repeat(64))
    expect(out.renditions[0]).toMatchObject({ rendition: 'original', width: MASTER_MAX_EDGE, height: 2000 })
    expect(canvases[0].encoded?.quality).toBeCloseTo(MASTER_JPEG_QUALITY_MAX / 100)
    expect(canvases[1].encoded?.quality).toBeCloseTo(MEDIUM_JPEG_QUALITY_MAX / 100)
  })

  it('preserves orientation: the bitmap is decoded with imageOrientation "from-image"', async () => {
    await processImage(sourceFile(), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64))
    expect(bitmapOpts).toEqual([{ imageOrientation: 'from-image' }])
  })
})

describe('PO-1 · transparent sources are flattened onto WHITE before every JPEG encode', () => {
  it('each canvas is filled solid white over its full size BEFORE the image is drawn', async () => {
    await processImage(sourceFile('image/png'), findProfile('balanced'), PLAN, null, undefined, 'a'.repeat(64))
    expect(canvases).toHaveLength(3)
    for (const c of canvases) {
      const ops = c.ops.map(o => o.op)
      const fill = ops.indexOf('fillRect')
      const draw = ops.indexOf('drawImage')
      expect(fill).toBeGreaterThanOrEqual(0)
      expect(fill).toBeLessThan(draw)
      expect(c.ops[ops.indexOf('fillStyle')].args[0]).toBe('#ffffff')
      expect(ops.indexOf('fillStyle')).toBeLessThan(fill)
      expect(c.ops[fill].args).toEqual([0, 0, c.width, c.height])
      expect(c.ops[draw].args.slice(1)).toEqual([0, 0, c.width, c.height])   // drawn over the white, full frame
    }
  })
})
