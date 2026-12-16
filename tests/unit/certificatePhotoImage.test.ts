// The picture check behind a public certificate-photo upload, against real browser-made JPEGs and crafted bad files.

import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'
import { PDFDocument } from 'pdf-lib'
import { cleanCertificatePhoto, PHOTO_MAX_EDGE } from '@/lib/certificates/photoImage'

const DIR = 'tests/fixtures/jpeg/browser/'
const jpeg = new Uint8Array(readFileSync(`${DIR}chrome-portrait-q85.jpg`))
const text = (s: string) => Buffer.from(s, 'latin1')
const u16 = (n: number) => Buffer.from([n >> 8, n & 255])
const segment = (marker: number, body: Uint8Array) => Buffer.concat([Buffer.from([0xff, marker]), u16(body.length + 2), body])
/** Put segments straight after the start-of-image marker, where a camera puts its EXIF. */
const withSegments = (...s: Uint8Array[]) => new Uint8Array(Buffer.concat([jpeg.subarray(0, 2), ...s, jpeg.subarray(2)]))
const resized = (w: number, h: number) => {
  const b = Buffer.from(jpeg)
  for (let i = 2; i < b.length;) { if (b[i + 1] >= 0xc0 && b[i + 1] <= 0xc2) { b.writeUInt16BE(h, i + 5); b.writeUInt16BE(w, i + 7); break } i += 2 + b.readUInt16BE(i + 2) }
  return new Uint8Array(b)
}

describe('JPEG', () => {
  it('accepts every browser-made fixture within the size limit, unchanged in picture and still printable', async () => {
    const files = readdirSync(DIR).filter(f => f.endsWith('.jpg'))
    expect(files.length).toBeGreaterThan(20)
    let checked = 0
    for (const f of files) {
      const b = new Uint8Array(readFileSync(DIR + f))
      const doc = await PDFDocument.create(), img = await doc.embedJpg(b)
      const out = cleanCertificatePhoto(b, 'image/jpeg')
      if (Math.max(img.width, img.height) > PHOTO_MAX_EDGE) { expect(out, f).toBeNull(); continue }
      expect(out, f).not.toBeNull()
      const again = await doc.embedJpg(out!)
      expect([again.width, again.height], f).toEqual([img.width, img.height])
      checked++
    }
    expect(checked).toBeGreaterThan(10)
  })

  it('drops location data, other hidden content and anything after the picture', () => {
    const dirty = Buffer.concat([withSegments(
      segment(0xe1, text('Exif\0\0GPS 11.0168N 76.9558E')), segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0<x/>')),
      segment(0xed, text('Photoshop 3.0')), segment(0xfe, text('a comment')),
    ), text('<?php hidden ?>')])
    const out = Buffer.from(cleanCertificatePhoto(new Uint8Array(dirty), 'image/jpeg')!)
    for (const s of ['GPS', 'adobe.com/xap', 'Photoshop', 'a comment', 'php']) expect(out.includes(s), s).toBe(false)
    expect(out.equals(Buffer.from(cleanCertificatePhoto(jpeg, 'image/jpeg')!))).toBe(true)
  })

  it('refuses a cut-short, empty, oversized, zero-sized, CMYK or disguised file', () => {
    const cmyk = Buffer.from(jpeg); for (let i = 2; i < cmyk.length;) { if (cmyk[i + 1] >= 0xc0 && cmyk[i + 1] <= 0xc2) { cmyk[i + 9] = 4; break } i += 2 + cmyk.readUInt16BE(i + 2) }
    for (const [why, b] of [
      ['cut short', jpeg.slice(0, jpeg.length - 2)], ['half', jpeg.slice(0, jpeg.length >> 1)], ['only a header', jpeg.slice(0, 6)],
      ['too wide', resized(PHOTO_MAX_EDGE + 1, 10)], ['huge', resized(65535, 65535)], ['zero', resized(0, 10)], ['cmyk', new Uint8Array(cmyk)],
      ['html', new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), text('<script>x</script>')]))],
      ['no picture data', new Uint8Array([0xff, 0xd8, 0xff, 0xd9])],
    ] as const) expect(cleanCertificatePhoto(b, 'image/jpeg'), why).toBeNull()
    expect(cleanCertificatePhoto(resized(PHOTO_MAX_EDGE, PHOTO_MAX_EDGE), 'image/jpeg')).not.toBeNull()
  })

  it('never throws and never hangs on damaged input', () => {
    for (let i = 0; i < 400; i++) {
      const b = Uint8Array.from(jpeg)
      for (let k = 0; k < 5; k++) b[(i * 7919 + k * 104729) % 900] = (i * 31 + k * 17) & 255
      expect(() => cleanCertificatePhoto(b, 'image/jpeg')).not.toThrow()
    }
  })
})

describe('PNG', () => {
  const chunk = (type: string, body: Uint8Array) => {
    const td = Buffer.concat([text(type), body]), n = Buffer.alloc(4), c = Buffer.alloc(4)
    n.writeUInt32BE(body.length); c.writeUInt32BE(crc32(td)); return Buffer.concat([n, td, c])
  }
  const png = (o: { w?: number; h?: number; raw?: Uint8Array; interlace?: number; extra?: Buffer[]; end?: boolean } = {}) => {
    const { w = 4, h = 4, interlace = 0, extra = [], end = true } = o
    const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 2, 0, 0, interlace], 8)
    return new Uint8Array(Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), chunk('IHDR', head), ...extra,
      chunk('IDAT', deflateSync(o.raw ?? Buffer.alloc(h * (1 + w * 3)))), ...(end ? [chunk('IEND', Buffer.alloc(0))] : []),
    ]))
  }

  it('keeps the picture and drops everything else', async () => {
    const out = cleanCertificatePhoto(png({ extra: [chunk('eXIf', text('GPS 11.0168N')), chunk('tEXt', text('Comment\0hi'))] }), 'image/png')!
    expect(Buffer.from(out).equals(Buffer.from(png()))).toBe(true)
    expect((await (await PDFDocument.create()).embedPng(out)).width).toBe(4)
    expect(cleanCertificatePhoto(new Uint8Array(Buffer.concat([png(), text('trailer')])), 'image/png')).toEqual(out)
  })

  it('refuses huge, unfinished, damaged, interlaced, mismatched and "bomb" files', () => {
    const damaged = png(); damaged[45] ^= 1
    for (const [why, b] of [
      ['huge', png({ w: PHOTO_MAX_EDGE + 1 })], ['unfinished', png({ end: false })], ['damaged', damaged], ['interlaced', png({ interlace: 1 })],
      ['too little data', png({ raw: Buffer.alloc(3) })], ['bomb', png({ raw: Buffer.alloc(5_000_000) })],
    ] as const) expect(cleanCertificatePhoto(b, 'image/png'), why).toBeNull()
  })
})

it('WebP is refused: the PDF writer cannot draw it', () => {
  expect(cleanCertificatePhoto(new Uint8Array(text('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp')).toBeNull()
})
