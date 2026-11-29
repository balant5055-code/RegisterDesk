// Task 1.1 P2 · features/media-studio/services/jpegUploadPolicy.ts — the pure enforcement rules.
// Inputs are SYNTHETIC marker structures (built below) and the REAL browser fixtures in
// tests/fixtures/jpeg/browser (Chrome, Edge, Firefox canvas output; no Safari fixture exists).

import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import {
  bindPrepareProfile, boundProfileId, evaluateJpegRendition, jpegPolicyRejectionLog, JPEG_POLICY_SCAN_BYTES,
} from '@/features/media-studio/services/jpegUploadPolicy'
import type { MediaRendition } from '@/features/media-studio/types'

// ── synthetic builders ───────────────────────────────────────────────────────
const ascii = (s: string) => Array.from(s, c => c.charCodeAt(0))
const seg = (m: number, p: number[]) => [0xff, m, ((p.length + 2) >> 8) & 0xff, (p.length + 2) & 0xff, ...p]
const DQT = seg(0xdb, [0, ...new Array(64).fill(1)])
const SOS = seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0])
const sof = (w: number, h: number, o: { marker?: number; precision?: number; comps?: number } = {}) => {
  const comps = o.comps ?? 3
  const p = [o.precision ?? 8, h >> 8, h & 0xff, w >> 8, w & 0xff, comps]
  for (let i = 0; i < comps; i++) p.push(i + 1, 0x11, 0)
  return seg(o.marker ?? 0xc0, p)
}
const jpeg = (w: number, h: number, extra: number[][] = [], o: Parameters<typeof sof>[2] = {}) =>
  new Uint8Array([0xff, 0xd8, ...seg(0xe0, [...ascii('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...extra.flat(), ...DQT, ...sof(w, h, o), ...SOS, 0, 0xff, 0xd9])

const EXIF = seg(0xe1, [...ascii('Exif\0\0'), ...ascii('GPS 12.97N SECRET')])
const XMP = seg(0xe1, [...ascii('http://ns.adobe.com/xap/1.0/\0'), ...ascii('<x:xmpmeta/>')])
const IPTC = seg(0xed, [...ascii('Photoshop 3.0\0'), ...ascii('8BIM')])
const COM = seg(0xfe, ascii('SECRET comment'))
const MPF = seg(0xe2, [...ascii('MPF\0'), 0])
const OTHER = seg(0xec, ascii('Ducky'))
const ICC = (n: number, of: number) => seg(0xe2, [...ascii('ICC_PROFILE\0'), n, of, ...new Array(64).fill(3)])
const ADOBE = seg(0xee, [...ascii('Adobe'), 0, 100, 0, 0, 0, 0, 1])

const ok = (v: ReturnType<typeof evaluateJpegRendition>) => v.ok
const code = (v: ReturnType<typeof evaluateJpegRendition>) => v.ok ? null : v.code

describe('profile binding at /prepare', () => {
  it('omitted (undefined / null) → Balanced', () => {
    expect(bindPrepareProfile(undefined)).toEqual({ ok: true, profileId: 'balanced' })
    expect(bindPrepareProfile(null)).toEqual({ ok: true, profileId: 'balanced' })
  })
  it('exactly the writable presets are accepted', () => {
    for (const id of ['balanced', 'web', 'ultra']) expect(bindPrepareProfile(id)).toEqual({ ok: true, profileId: id })
  })
  it('withdrawn, unknown, mis-cased, padded, empty and non-string ids are refused', () => {
    for (const bad of ['custom', 'original', 'premium', 'unknown', 'WEB', ' web', 'web ', '', 'balanced\0', 4000, true, {}, ['web']]) {
      expect(bindPrepareProfile(bad), JSON.stringify(bad)).toEqual({ ok: false })
    }
  })
})

describe('the profile used at /complete is the BOUND one', () => {
  it('stored preset ids are kept; legacy / unknown / missing resolve to Balanced', () => {
    expect(boundProfileId('web')).toBe('web')
    expect(boundProfileId('ultra')).toBe('ultra')
    for (const legacy of ['unknown', 'custom', 'original', 'premium', '', undefined, null, 7]) expect(boundProfileId(legacy)).toBe('balanced')
  })
})

describe('dimensions — every approved edge exactly, and one pixel above (landscape and portrait)', () => {
  const cases: Array<[MediaRendition, string, number]> = [
    ['original', 'balanced', 4000], ['original', 'web', 2560], ['original', 'ultra', 1920],
    ['medium', 'balanced', 1600], ['medium', 'web', 1600], ['medium', 'ultra', 1600],
    ['thumbnail', 'balanced', 400], ['thumbnail', 'web', 400], ['thumbnail', 'ultra', 400],
  ]
  for (const [rendition, profile, edge] of cases) {
    it(`${rendition} under ${profile}: ${edge}px passes, ${edge + 1}px is refused`, () => {
      const short = Math.round(edge * 0.66)
      expect(evaluateJpegRendition(rendition, profile, jpeg(edge, short))).toEqual({ ok: true, width: edge, height: short })       // landscape
      expect(evaluateJpegRendition(rendition, profile, jpeg(short, edge))).toEqual({ ok: true, width: short, height: edge })       // portrait
      expect(evaluateJpegRendition(rendition, profile, jpeg(edge, edge))).toMatchObject({ ok: true })                              // square
      for (const [w, h] of [[edge + 1, short], [short, edge + 1], [edge + 1, edge + 1]]) {
        const v = evaluateJpegRendition(rendition, profile, jpeg(w, h))
        expect(v).toMatchObject({ ok: false, code: 'UPLOAD_JPEG_DIMENSIONS', reason: 'EDGE_EXCEEDED' })
        if (!v.ok) expect(v.message).toContain(`${edge}px`)
      }
    })
  }
  it('a 20,000 px direct-API JPEG is refused for every rendition and profile', () => {
    for (const r of ['original', 'medium', 'thumbnail'] as const) for (const p of ['balanced', 'web', 'ultra']) {
      expect(code(evaluateJpegRendition(r, p, jpeg(20_000, 15_000)))).toBe('UPLOAD_JPEG_DIMENSIONS')
      expect(code(evaluateJpegRendition(r, p, jpeg(1_000, 20_000)))).toBe('UPLOAD_JPEG_DIMENSIONS')
    }
  })
  it('a profile id the client might send is irrelevant: only the id passed in (the bound one) decides', () => {
    expect(ok(evaluateJpegRendition('original', 'balanced', jpeg(4000, 3000)))).toBe(true)
    expect(code(evaluateJpegRendition('original', 'ultra', jpeg(4000, 3000)))).toBe('UPLOAD_JPEG_DIMENSIONS')
    expect(code(evaluateJpegRendition('original', boundProfileId('custom'), jpeg(4001, 3000)))).toBe('UPLOAD_JPEG_DIMENSIONS')
  })
})

describe('metadata', () => {
  it.each([['EXIF', EXIF], ['XMP', XMP], ['IPTC', IPTC], ['COM', COM], ['MPF', MPF], ['APPN', OTHER]])('%s is refused', (kind, s) => {
    const v = evaluateJpegRendition('original', 'balanced', jpeg(100, 100, [s as number[]]))
    expect(v).toMatchObject({ ok: false, code: 'UPLOAD_JPEG_METADATA', reason: kind })
    if (!v.ok) expect(v.message).not.toMatch(/SECRET|GPS|xmpmeta|8BIM/)
  })
  it('ICC colour profiles (single and multi-chunk), JFIF and Adobe APP14 are allowed', () => {
    expect(evaluateJpegRendition('original', 'balanced', jpeg(100, 80, [ICC(1, 1)]))).toEqual({ ok: true, width: 100, height: 80 })
    expect(ok(evaluateJpegRendition('original', 'balanced', jpeg(100, 80, [ICC(1, 3), ICC(2, 3), ICC(3, 3)])))).toBe(true)
    expect(ok(evaluateJpegRendition('original', 'balanced', jpeg(100, 80, [ADOBE, ICC(1, 1)])))).toBe(true)
  })
  it('metadata hidden next to an allowed ICC profile is still refused', () => {
    expect(code(evaluateJpegRendition('original', 'balanced', jpeg(100, 80, [ICC(1, 1), EXIF])))).toBe('UPLOAD_JPEG_METADATA')
  })
})

describe('structure — anything the parser cannot establish as safe is refused (fail closed)', () => {
  const invalid = (head: Uint8Array | null) => evaluateJpegRendition('original', 'balanced', head)
  it.each([
    ['no bytes', null, 'NOT_JPEG'],
    ['PNG', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), 'NOT_JPEG'],
    ['malformed marker', new Uint8Array([0xff, 0xd8, 0x12, 0x34, ...new Array(40).fill(0)]), 'MALFORMED_MARKER'],
    ['truncated header', jpeg(100, 100).subarray(0, 40), 'TRUNCATED'],
    ['CMYK', jpeg(100, 100, [ADOBE], { comps: 4 }), 'UNSUPPORTED_COMPONENTS'],
    ['12-bit precision', jpeg(100, 100, [], { marker: 0xc1, precision: 12 }), 'UNSUPPORTED_PRECISION'],
    ['lossless process', jpeg(100, 100, [], { marker: 0xc3 }), 'UNSUPPORTED_PROCESS'],
    ['arithmetic process', jpeg(100, 100, [], { marker: 0xc9 }), 'UNSUPPORTED_PROCESS'],
    ['zero height (DNL)', jpeg(100, 0), 'ZERO_HEIGHT_DNL'],
    ['zero width', jpeg(0, 100), 'INVALID_DIMENSIONS'],
  ])('%s → UPLOAD_JPEG_INVALID', (_n, head, reason) => {
    expect(invalid(head as Uint8Array | null)).toMatchObject({ ok: false, code: 'UPLOAD_JPEG_INVALID', reason })
  })
  it('a header that does not reach the scan inside the 64 KB window → UPLOAD_JPEG_INVALID (HEADER_TOO_LARGE)', () => {
    const big = jpeg(100, 100, [ICC(1, 2), seg(0xe2, [...ascii('ICC_PROFILE\0'), 2, 2, ...new Array(65_400).fill(1)])])
    expect(big.length).toBeGreaterThan(JPEG_POLICY_SCAN_BYTES)
    expect(invalid(big.subarray(0, JPEG_POLICY_SCAN_BYTES))).toMatchObject({ ok: false, code: 'UPLOAD_JPEG_INVALID', reason: 'HEADER_TOO_LARGE' })
  })
  it('progressive and extended-sequential JPEGs within limits are accepted', () => {
    expect(ok(invalid(jpeg(4000, 3000, [], { marker: 0xc2 })))).toBe(true)
    expect(ok(invalid(jpeg(100, 100, [], { marker: 0xc1 })))).toBe(true)
    expect(ok(invalid(jpeg(100, 100, [], { comps: 1 })))).toBe(true)                     // greyscale
  })
})

describe('real browser output still passes (Chrome / Edge / Firefox canvas JPEGs)', () => {
  const dir = path.join(process.cwd(), 'tests', 'fixtures', 'jpeg', 'browser')
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg'))
  const asRendition = (f: string): MediaRendition => f.includes('-thumbnail-') ? 'thumbnail' : f.includes('-medium-') ? 'medium' : 'original'
  it('the fixture set is present (30 files: 3 engines × 10)', () => expect(files).toHaveLength(30))
  for (const f of files) {
    it(`${f} is accepted under every profile`, () => {
      const b = fs.readFileSync(path.join(dir, f))
      const head = new Uint8Array(b.buffer, b.byteOffset, Math.min(b.length, JPEG_POLICY_SCAN_BYTES))
      for (const p of ['balanced', 'web', 'ultra']) expect(evaluateJpegRendition(asRendition(f), p, head), `${f} / ${p}`).toMatchObject({ ok: true })
    })
  }
})

describe('rejection diagnostics', () => {
  it('carry kinds and codes only', () => {
    const v = evaluateJpegRendition('original', 'web', jpeg(100, 100, [EXIF]))
    if (v.ok) throw new Error('expected a refusal')
    const line = jpegPolicyRejectionLog('original', 'web', v)
    expect(JSON.parse(line)).toEqual({ event: 'media_jpeg_policy_rejected', rendition: 'original', profile: 'web', code: 'UPLOAD_JPEG_METADATA', reason: 'EXIF' })
    expect(line).not.toMatch(/SECRET|GPS|events\/|http/)
  })
})
