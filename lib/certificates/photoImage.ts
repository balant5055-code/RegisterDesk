// The image check behind a PUBLIC certificate-photo upload. Server-only (zlib), no new dependency.
//
// `sniffImageMime` reads the first bytes only. This walks the whole file, so what is stored is a well-formed picture of a
// sane size and nothing else: hidden data (EXIF with GPS, XMP, comments, text chunks) and anything after the end of the
// image are dropped. The pixels are never re-encoded.
//
// The browser already sends a fresh ≤1024 px JPEG (AttendeePhotoCard). These rules bind whoever does not use the page.
// WebP is refused here: the PDF writer cannot embed it, so it would be "saved" and then never appear.

import { inflateSync } from 'node:zlib'

/** Twice the size the page produces. Bounds the memory a later PDF render needs. */
export const PHOTO_MAX_EDGE = 2048

const bad = null

/** The cleaned file, or null when it is not a complete, supported image. Never throws. */
export function cleanCertificatePhoto(bytes: Uint8Array, mime: 'image/jpeg' | 'image/png' | 'image/webp'): Uint8Array | null {
  try {
    const clean = mime === 'image/jpeg' ? cleanJpeg(bytes) : mime === 'image/png' ? cleanPng(bytes) : bad
    return clean && new Uint8Array(clean)                                // its own memory: pdf-lib ignores a view's offset
  } catch {
    return bad
  }
}

const okEdge = (w: number, h: number) => w >= 1 && h >= 1 && w <= PHOTO_MAX_EDGE && h <= PHOTO_MAX_EDGE
const ascii = (b: Uint8Array, at: number, text: string) => [...text].every((c, i) => b[at + i] === c.charCodeAt(0))

// ─── JPEG ────────────────────────────────────────────────────────────────────────

function cleanJpeg(b: Uint8Array): Uint8Array | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return bad
  const keep: Uint8Array[] = [b.subarray(0, 2)]
  let at = 2, frame = false, scan = false
  while (at + 1 < b.length) {
    if (b[at] !== 0xff) return bad
    const m = b[at + 1]
    if (m === 0xff) { at++; continue }                                   // fill byte
    if (m === 0xd9) return frame && scan ? Buffer.concat([...keep, b.subarray(at, at + 2)]) : bad
    if (m === 0x00 || m === 0x01 || (m >= 0xd0 && m <= 0xd8)) return bad  // stand-alone markers have no place here
    if (at + 4 > b.length) return bad
    const end = at + 2 + ((b[at + 2] << 8) | b[at + 3])
    if (end < at + 4 || end > b.length) return bad

    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      // Baseline, extended or progressive Huffman only, 8-bit, one frame, grey or colour.
      if (m > 0xc2 || frame || end - at < 10) return bad
      const comps = b[at + 9]
      if (b[at + 4] !== 8 || (comps !== 1 && comps !== 3)) return bad
      if (!okEdge((b[at + 7] << 8) | b[at + 8], (b[at + 5] << 8) | b[at + 6])) return bad
      frame = true
    }
    // Keep only the APP segments that change how the picture is decoded: JFIF, the ICC profile, Adobe's colour flag.
    const app = m >= 0xe0 && m <= 0xef
    const wanted = !app
      ? m !== 0xfe                                                        // COM
      : (m === 0xe0 && ascii(b, at + 4, 'JFIF')) || (m === 0xe2 && ascii(b, at + 4, 'ICC_PROFILE')) || (m === 0xee && ascii(b, at + 4, 'Adobe'))
    if (wanted) keep.push(b.subarray(at, end))
    at = end

    if (m === 0xda) {
      if (!frame) return bad
      // Entropy-coded data runs to the next real marker (FF00 is a stuffed byte, FFD0–D7 are restarts).
      const from = at
      while (at + 1 < b.length && !(b[at] === 0xff && b[at + 1] !== 0x00 && !(b[at + 1] >= 0xd0 && b[at + 1] <= 0xd7))) at++
      if (at === from) return bad
      keep.push(b.subarray(from, at))
      scan = true
    }
  }
  return bad                                                              // no end-of-image: cut short
}

// ─── PNG ─────────────────────────────────────────────────────────────────────────

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
function crc32(b: Uint8Array): number {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
/** Everything the picture itself needs; text, EXIF, time and private chunks are not on the list. */
const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP'])
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

function cleanPng(b: Uint8Array): Uint8Array | null {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  const keep: Uint8Array[] = [b.subarray(0, 8)], data: Uint8Array[] = []
  let at = 8, expected = 0
  while (at + 12 <= b.length) {
    const length = buf.readUInt32BE(at), type = buf.toString('latin1', at + 4, at + 8), end = at + 12 + length
    if (end > b.length || crc32(b.subarray(at + 4, end - 4)) !== buf.readUInt32BE(end - 4)) return bad
    if ((type === 'IHDR') !== (at === 8)) return bad
    if (type === 'IHDR') {
      const w = buf.readUInt32BE(at + 8), h = buf.readUInt32BE(at + 12), depth = b[at + 16], channels = CHANNELS[b[at + 17]]
      // Not interlaced: a browser never writes one, and it would need its own size arithmetic.
      if (length !== 13 || !okEdge(w, h) || !channels || ![1, 2, 4, 8, 16].includes(depth) || b[at + 20] !== 0) return bad
      expected = h * (1 + Math.ceil((w * channels * depth) / 8))
    }
    if (type === 'IDAT') data.push(b.subarray(at + 8, end - 4))
    if (PNG_KEEP.has(type)) keep.push(b.subarray(at, end))
    at = end
    if (type === 'IEND') {
      // The compressed pixels must unpack to exactly the size the header promises. Bounded, so a "bomb" cannot expand.
      return inflateSync(Buffer.concat(data), { maxOutputLength: expected + 1 }).length === expected ? Buffer.concat(keep) : bad
    }
  }
  return bad
}
