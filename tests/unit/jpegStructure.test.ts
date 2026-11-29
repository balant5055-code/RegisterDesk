// Task 1.1 P1 · lib/uploads/jpegStructure.ts — bounded JPEG structure parser.
//
// Two kinds of input:
//   • SYNTHETIC byte sequences built below (marker structure only, no real entropy data) — used for
//     the malformed / unsupported / boundary cases no browser would produce;
//   • REAL browser output in tests/fixtures/jpeg/browser (canvas.toBlob in Chrome, Edge, Firefox —
//     see manifest.json). There is NO Safari fixture: none was available on this host.

import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { parseJpegStructure, MAX_SCAN_BYTES, MAX_SEGMENTS } from '@/lib/uploads/jpegStructure'

// ── synthetic builders ───────────────────────────────────────────────────────
const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))
function seg(marker: number, payload: number[]): number[] {
  const len = payload.length + 2
  return [0xff, marker, (len >> 8) & 0xff, len & 0xff, ...payload]
}
function sof(marker: number, o: { precision?: number; h: number; w: number; comps?: number; lenOverride?: number }): number[] {
  const comps = o.comps ?? 3
  const payload = [o.precision ?? 8, (o.h >> 8) & 0xff, o.h & 0xff, (o.w >> 8) & 0xff, o.w & 0xff, comps]
  for (let i = 0; i < comps; i++) payload.push(i + 1, 0x11, 0)
  const s = seg(marker, payload)
  if (o.lenOverride !== undefined) { s[2] = (o.lenOverride >> 8) & 0xff; s[3] = o.lenOverride & 0xff }
  return s
}
const SOI = [0xff, 0xd8]
const EOI = [0xff, 0xd9]
const DQT = seg(0xdb, [0, ...new Array(64).fill(1)])
const DHT = seg(0xc4, [0, ...new Array(16).fill(0)])
const SOS = seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0])
const ENTROPY = [0x12, 0x34, 0xff, 0x00, 0x56]
const JFIF = seg(0xe0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0])
const u8 = (...parts: number[][]) => new Uint8Array(parts.flat())
const jpeg = (...middle: number[][]) => u8(SOI, ...middle, SOS, ENTROPY, EOI)
const baseline = (w = 1200, h = 800) => jpeg(JFIF, DQT, sof(0xc0, { h, w }), DHT)

describe('parseJpegStructure — valid structures', () => {
  it('baseline: real dimensions from SOF0', () => {
    const r = parseJpegStructure(baseline(1200, 800))
    expect(r).toMatchObject({ valid: true, reason: null, process: 'baseline', width: 1200, height: 800, precision: 8, components: 3 })
    expect(r.metadata.jfif).toBe(true)
    expect(r.headerBytes).toBe(2 + JFIF.length + DQT.length + 19 + DHT.length + SOS.length)
  })
  it('progressive (SOF2) and extended sequential (SOF1)', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc2, { h: 3000, w: 4000 }), DHT))).toMatchObject({ valid: true, process: 'progressive', width: 4000, height: 3000 })
    expect(parseJpegStructure(jpeg(DQT, sof(0xc1, { h: 10, w: 20 })))).toMatchObject({ valid: true, process: 'extended' })
  })
  it('greyscale (1 component) is supported', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 5, w: 7, comps: 1 })))).toMatchObject({ valid: true, components: 1 })
  })
  it('20,000 px dimensions are parsed and reported (no enforcement in P1)', () => {
    expect(parseJpegStructure(baseline(20_000, 15_000))).toMatchObject({ valid: true, width: 20_000, height: 15_000 })
    expect(parseJpegStructure(baseline(65_535, 65_535))).toMatchObject({ valid: true, width: 65_535, height: 65_535 })
  })
  it('accepts 0xFF fill bytes before a marker', () => {
    const withFill = u8(SOI, [0xff, 0xff], DQT, sof(0xc0, { h: 2, w: 3 }), SOS, ENTROPY, EOI)
    expect(parseJpegStructure(withFill)).toMatchObject({ valid: true, width: 3, height: 2 })
  })
  it('a valid DRI segment is skipped', () => {
    expect(parseJpegStructure(jpeg(DQT, seg(0xdd, [0, 16]), sof(0xc0, { h: 2, w: 2 })))).toMatchObject({ valid: true })
  })
})

describe('parseJpegStructure — metadata indicators (kinds only, never contents)', () => {
  const EXIF = seg(0xe1, [...ascii('Exif\0\0'), ...ascii('MM'), 0, 42, 0, 0, 0, 8, 0, 0, ...ascii('GPS-SECRET-51.5N')])
  const XMP = seg(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/\0'), ...ascii('<x:xmpmeta>creator SECRET-NAME</x:xmpmeta>')])
  const XMP_EXT = seg(0xe1, [...ascii('http://ns.adobe.com/xmp/extension/\0'), 1, 2, 3])
  const IPTC = seg(0xed, [...ascii('Photoshop 3.0\0'), ...ascii('8BIM'), 4, 4, ...ascii('SECRET-CAPTION')])
  const COM = seg(0xfe, ascii('SECRET-COMMENT phone 9999999999'))
  const ICC1 = seg(0xe2, [...ascii('ICC_PROFILE\0'), 1, 2, ...new Array(40).fill(7)])
  const ICC2 = seg(0xe2, [...ascii('ICC_PROFILE\0'), 2, 2, ...new Array(40).fill(7)])
  const MPF = seg(0xe2, [...ascii('MPF\0'), 0, 0])
  const ADOBE = seg(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 1])
  const OTHER = seg(0xe5, ascii('vendor'))

  it('detects EXIF, XMP, IPTC, COM, ICC (separately, chunk count), MPF, Adobe and other APPn', () => {
    const r = parseJpegStructure(jpeg(JFIF, EXIF, XMP, XMP_EXT, IPTC, COM, ICC1, ICC2, MPF, ADOBE, OTHER, DQT, sof(0xc0, { h: 4, w: 4 })))
    expect(r.valid).toBe(true)
    expect(r.metadata).toEqual({ jfif: true, exif: true, xmp: true, iptc: true, comment: true, icc: true, adobe: true, mpf: true, otherApp: true })
    expect(r.iccSegments).toBe(2)
  })
  it('only the ICC flag is set for an ICC-only file', () => {
    const r = parseJpegStructure(jpeg(ICC1, DQT, sof(0xc0, { h: 4, w: 4 })))
    expect(r.metadata).toMatchObject({ icc: true, exif: false, xmp: false, iptc: false, comment: false })
    expect(r.iccSegments).toBe(1)
  })
  it('an APP1 that is neither EXIF nor XMP is "otherApp", not EXIF', () => {
    const r = parseJpegStructure(jpeg(seg(0xe1, ascii('Exi')), DQT, sof(0xc0, { h: 4, w: 4 })))
    expect(r.metadata).toMatchObject({ exif: false, otherApp: true })
  })
  it('the result carries no payload bytes or metadata contents', () => {
    const r = parseJpegStructure(jpeg(EXIF, XMP, IPTC, COM, DQT, sof(0xc0, { h: 4, w: 4 })))
    const text = JSON.stringify(r)
    for (const secret of ['SECRET', 'GPS', '9999999999', 'xmpmeta', '8BIM']) expect(text).not.toContain(secret)
    for (const v of Object.values(r)) expect(v instanceof Uint8Array).toBe(false)
    expect(Object.keys(r).sort()).toEqual(['components', 'headerBytes', 'height', 'iccSegments', 'metadata', 'precision', 'process', 'reason', 'segmentCount', 'valid', 'width'])
  })
})

describe('parseJpegStructure — unsupported structures', () => {
  it('CMYK (4 components, Adobe APP14) → UNSUPPORTED_COMPONENTS', () => {
    const r = parseJpegStructure(jpeg(seg(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 2]), DQT, sof(0xc0, { h: 4, w: 4, comps: 4 })))
    expect(r).toMatchObject({ valid: false, reason: 'UNSUPPORTED_COMPONENTS', components: 4 })
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 4, w: 4, comps: 2 }))).reason).toBe('UNSUPPORTED_COMPONENTS')
  })
  it('12-bit precision → UNSUPPORTED_PRECISION', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc1, { precision: 12, h: 4, w: 4 })))).toMatchObject({ valid: false, reason: 'UNSUPPORTED_PRECISION', precision: 12 })
  })
  it('lossless, hierarchical and arithmetic processes → UNSUPPORTED_PROCESS', () => {
    for (const m of [0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
      expect(parseJpegStructure(jpeg(DQT, sof(m, { h: 4, w: 4 }))).reason).toBe('UNSUPPORTED_PROCESS')
    }
  })
  it('zero height (DNL-defined) → ZERO_HEIGHT_DNL; zero width → INVALID_DIMENSIONS', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 0, w: 640 })))).toMatchObject({ valid: false, reason: 'ZERO_HEIGHT_DNL' })
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 480, w: 0 })))).toMatchObject({ valid: false, reason: 'INVALID_DIMENSIONS' })
  })
  it('a DNL segment before the first scan → MALFORMED_MARKER', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 4, w: 4 }), seg(0xdc, [0, 4]))).reason).toBe('MALFORMED_MARKER')
  })
})

describe('parseJpegStructure — malformed, truncated and oversized input', () => {
  it('non-JPEG input → NOT_JPEG', () => {
    expect(parseJpegStructure(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10])).reason).toBe('NOT_JPEG')
    expect(parseJpegStructure(new Uint8Array(0)).reason).toBe('NOT_JPEG')
    expect(parseJpegStructure(null).reason).toBe('NOT_JPEG')
    expect(parseJpegStructure(new Uint8Array([0xff])).reason).toBe('NOT_JPEG')
  })
  it('truncated anywhere before the end of the SOS header → TRUNCATED', () => {
    const full = baseline()
    const sosEnd = parseJpegStructure(full).headerBytes
    for (let n = 2; n < sosEnd; n++) {
      const r = parseJpegStructure(full.subarray(0, n))
      expect(r.valid, `cut at ${n}`).toBe(false)
      expect(r.reason, `cut at ${n}`).toBe('TRUNCATED')
    }
    expect(parseJpegStructure(full.subarray(0, sosEnd)).valid).toBe(true)   // entropy data is never needed
  })
  it('a segment length running past the data → TRUNCATED (no read past the end)', () => {
    const big = seg(0xe1, ascii('Exif\0\0'))
    big[2] = 0x40; big[3] = 0x00                                            // claims 16 KB
    expect(parseJpegStructure(u8(SOI, big, DQT)).reason).toBe('TRUNCATED')
  })
  it('segment length 0 or 1 → INVALID_SEGMENT_LENGTH', () => {
    expect(parseJpegStructure(u8(SOI, [0xff, 0xe0, 0, 0], DQT)).reason).toBe('INVALID_SEGMENT_LENGTH')
    expect(parseJpegStructure(u8(SOI, [0xff, 0xe0, 0, 1], DQT)).reason).toBe('INVALID_SEGMENT_LENGTH')
  })
  it('a SOF whose length disagrees with its component count → INVALID_SEGMENT_LENGTH', () => {
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 4, w: 4, lenOverride: 14 }))).reason).toBe('INVALID_SEGMENT_LENGTH')
    expect(parseJpegStructure(jpeg(DQT, [0xff, 0xc0, 0, 6, 8, 0, 4, 0]))).toMatchObject({ reason: 'INVALID_SEGMENT_LENGTH' })
  })
  it('a DRI with the wrong length → INVALID_SEGMENT_LENGTH', () => {
    expect(parseJpegStructure(jpeg(DQT, seg(0xdd, [0, 16, 0, 0]), sof(0xc0, { h: 2, w: 2 }))).reason).toBe('INVALID_SEGMENT_LENGTH')
  })
  it('a header that does not reach the scan within 64 KB → HEADER_TOO_LARGE', () => {
    const app = seg(0xe5, new Array(65_000).fill(0x41))                   // one ~64 KB APP segment …
    const r = parseJpegStructure(jpeg(app, app, DQT, sof(0xc0, { h: 4, w: 4 })))
    expect(r).toMatchObject({ valid: false, reason: 'HEADER_TOO_LARGE' })
    expect(r.headerBytes).toBeLessThanOrEqual(MAX_SCAN_BYTES)
  })
  it('the scan window can be narrowed but never widened past 64 KB', () => {
    const app = seg(0xe5, new Array(65_480).fill(0x41))                   // valid header, but it ends just past 64 KB
    const input = jpeg(app, DQT, sof(0xc0, { h: 4, w: 4 }))
    expect(input.length).toBeGreaterThan(MAX_SCAN_BYTES)
    expect(parseJpegStructure(input, { maxScanBytes: 10 * MAX_SCAN_BYTES }).reason).toBe('HEADER_TOO_LARGE')
    const padded = jpeg(seg(0xe5, new Array(200).fill(0)), DQT, sof(0xc0, { h: 4, w: 4 }))
    expect(parseJpegStructure(padded, { maxScanBytes: 64 }).reason).toBe('HEADER_TOO_LARGE')
  })
  it(`more than ${MAX_SEGMENTS} segments → TOO_MANY_SEGMENTS`, () => {
    const many = Array.from({ length: MAX_SEGMENTS + 5 }, () => seg(0xfe, [0x41]))
    expect(parseJpegStructure(jpeg(...many, DQT, sof(0xc0, { h: 4, w: 4 }))).reason).toBe('TOO_MANY_SEGMENTS')
    const ok = Array.from({ length: MAX_SEGMENTS - 4 }, () => seg(0xfe, [0x41]))
    expect(parseJpegStructure(jpeg(...ok, DQT, sof(0xc0, { h: 4, w: 4 }))).valid).toBe(true)
  })
  it('malformed marker sequences → MALFORMED_MARKER', () => {
    const tail = [...DQT, ...sof(0xc0, { h: 4, w: 4 }), ...SOS]
    expect(parseJpegStructure(u8(SOI, [0x00, 0x11], tail)).reason).toBe('MALFORMED_MARKER')        // not a marker
    expect(parseJpegStructure(u8(SOI, [0xff, 0x00], tail)).reason).toBe('MALFORMED_MARKER')        // stuffed zero
    expect(parseJpegStructure(u8(SOI, [0xff, 0xd8], tail)).reason).toBe('MALFORMED_MARKER')        // second SOI
    expect(parseJpegStructure(u8(SOI, [0xff, 0xd9], tail)).reason).toBe('MALFORMED_MARKER')        // EOI before scan
    expect(parseJpegStructure(u8(SOI, [0xff, 0xd3], tail)).reason).toBe('MALFORMED_MARKER')        // RST before scan
    expect(parseJpegStructure(u8(SOI, [0xff, 0x01], tail)).reason).toBe('MALFORMED_MARKER')        // TEM
  })
  it('a scan without a frame or quantisation tables, or two frames → refused', () => {
    expect(parseJpegStructure(jpeg(DQT)).reason).toBe('MISSING_FRAME')
    expect(parseJpegStructure(jpeg(sof(0xc0, { h: 4, w: 4 }))).reason).toBe('MISSING_QUANT_TABLES')
    expect(parseJpegStructure(jpeg(DQT, sof(0xc0, { h: 4, w: 4 }), sof(0xc2, { h: 9, w: 9 }))).reason).toBe('MULTIPLE_FRAMES')
  })
  it('never throws and stays inside the window on random and mutated input', () => {
    let seed = 0x1234567
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed }
    const base = baseline()
    for (let i = 0; i < 3000; i++) {
      const b = i % 2 ? new Uint8Array(rnd() % 300) : base.slice()
      if (i % 2) for (let k = 0; k < b.length; k++) b[k] = rnd() & 0xff
      else for (let k = 0; k < 4; k++) b[rnd() % b.length] = rnd() & 0xff
      if (i % 4 === 1 && b.length >= 2) { b[0] = 0xff; b[1] = 0xd8 }
      const r = parseJpegStructure(b)
      expect(typeof r.valid).toBe('boolean')
      expect(r.valid ? r.reason === null : r.reason !== null).toBe(true)
      expect(r.headerBytes).toBeLessThanOrEqual(Math.min(b.length, MAX_SCAN_BYTES))
      expect(r.segmentCount).toBeLessThanOrEqual(MAX_SEGMENTS + 1)
    }
  })
})

// ── real browser output ──────────────────────────────────────────────────────
const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures', 'jpeg', 'browser')
type Manifest = {
  safari: string
  results: { browser: string; version: string; displayP3Context: string; orientation: { decodedWidth?: number; decodedHeight?: number }; files: { file: string }[] }[]
}
const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'manifest.json'), 'utf8')) as Manifest
const load = (f: string) => { const b = fs.readFileSync(path.join(FIXTURES, f)); return new Uint8Array(b.buffer, b.byteOffset, b.length) }
const EXPECTED: Record<string, [number, number]> = {
  'master-balanced-q85': [1200, 800], 'master-web-q78': [1200, 800], 'master-ultra-q68': [1200, 800],
  'medium-q82': [800, 533], 'thumbnail-q72': [400, 267], 'portrait-q85': [600, 900],
  'transparent-whitefill-q85': [400, 300], 'transparent-nofill-q85': [400, 300], 'display-p3-q85': [400, 300],
  'reencoded-from-exif-orientation6-q85': [200, 300],
}

describe('real browser canvas JPEGs (tests/fixtures/jpeg/browser)', () => {
  it('fixtures exist for Chrome, Edge and Firefox — and none for Safari', () => {
    expect(manifest.results.map(r => r.browser).sort()).toEqual(['chrome', 'edge', 'firefox'])
    expect(manifest.safari).toMatch(/UNAVAILABLE/)
    expect(fs.readdirSync(FIXTURES).some(f => /safari|webkit/i.test(f))).toBe(false)
  })
  for (const result of manifest.results) {
    describe(`${result.browser} ${result.version}`, () => {
      for (const { file } of result.files) {
        it(`${file}: valid baseline, real dimensions, no EXIF/XMP/IPTC/COM`, () => {
          const r = parseJpegStructure(load(file))
          const key = file.slice(result.browser.length + 1, -4)
          expect(r).toMatchObject({ valid: true, reason: null, process: 'baseline', precision: 8, components: 3 })
          expect([r.width, r.height]).toEqual(EXPECTED[key])
          expect(r.metadata).toMatchObject({ exif: false, xmp: false, iptc: false, comment: false, mpf: false })
          expect(r.headerBytes).toBeLessThan(4096)
        })
      }
      it('the EXIF orientation-6 source was decoded rotated (from-image) and the EXIF was not carried over', () => {
        expect(result.orientation).toMatchObject({ decodedWidth: 200, decodedHeight: 300 })
      })
      it('ICC behaviour is recorded per engine (detected, not rejected)', () => {
        const icc = result.files.map(f => parseJpegStructure(load(f.file)).iccSegments)
        if (result.browser === 'firefox') expect(icc.every(n => n === 0)).toBe(true)        // Firefox writes no ICC profile
        else expect(icc.every(n => n === 1)).toBe(true)                                     // Chromium embeds one APP2 ICC chunk, even for sRGB
      })
    })
  }
  it('a real browser file cut short is TRUNCATED, and reading only its 64 KB head is enough', () => {
    const f = load('chrome-master-balanced-q85.jpg')
    expect(parseJpegStructure(f.subarray(0, 300)).reason).toBe('TRUNCATED')
    expect(parseJpegStructure(f.subarray(0, Math.min(f.length, MAX_SCAN_BYTES))).valid).toBe(true)
  })
})
