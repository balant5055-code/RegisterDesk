// Task 1.1 P1 · Bounded, server-safe JPEG STRUCTURE parser.
//
// Reads ONLY the marker segments that precede the first scan (SOS), inside a fixed scan window of
// at most 64 KB, and reports what the file actually is: its real frame dimensions (from the SOF
// header — not the client's claim), its coding process (baseline / extended / progressive) and
// which metadata segment KINDS it carries (EXIF, XMP, IPTC, COM, ICC …).
//
// Safety properties (the parser runs on untrusted bytes):
//   • no pixel decoding and no dependency — pure byte walking;
//   • never allocates based on a length taken from the file; never copies payloads;
//   • every segment length is validated against the window before it is used;
//   • bounded: at most MAX_SEGMENTS segments and MAX_SCAN_BYTES bytes are examined;
//   • never throws; returns a safe reason code for anything it does not accept;
//   • the result carries flags and numbers only — never source bytes or metadata contents.

export const MAX_SCAN_BYTES = 64 * 1024
export const MAX_SEGMENTS = 64

export type JpegCodingProcess = 'baseline' | 'extended' | 'progressive'
export type JpegStructureReason =
  | 'NOT_JPEG'                 // no SOI
  | 'TRUNCATED'                // the bytes end before the first scan (and before the window ends)
  | 'HEADER_TOO_LARGE'         // the first scan is not reached inside the scan window
  | 'TOO_MANY_SEGMENTS'
  | 'MALFORMED_MARKER'         // a non-marker byte where a marker must be, or a marker that cannot occur here
  | 'INVALID_SEGMENT_LENGTH'   // length < 2, or a fixed-size segment with the wrong length
  | 'MISSING_FRAME'            // a scan before any SOF
  | 'MULTIPLE_FRAMES'          // more than one SOF in the header
  | 'MISSING_QUANT_TABLES'     // a scan with no DQT before it
  | 'UNSUPPORTED_PROCESS'      // lossless / hierarchical / arithmetic coding
  | 'UNSUPPORTED_PRECISION'    // sample precision other than 8 bits
  | 'UNSUPPORTED_COMPONENTS'   // not 1 (grey) or 3 (colour) components — e.g. CMYK
  | 'ZERO_HEIGHT_DNL'          // height 0: defined later by a DNL segment
  | 'INVALID_DIMENSIONS'       // width 0

export interface JpegMetadataFlags {
  jfif: boolean       // APP0 "JFIF"/"JFXX"
  exif: boolean       // APP1 "Exif"
  xmp: boolean        // APP1 Adobe XMP (main or extended)
  iptc: boolean       // APP13 "Photoshop 3.0" (IPTC / image resource blocks)
  comment: boolean    // COM
  icc: boolean        // APP2 "ICC_PROFILE"
  adobe: boolean      // APP14 "Adobe"
  mpf: boolean        // APP2 "MPF" (multi-picture)
  otherApp: boolean   // any other APPn
}

export interface JpegStructureResult {
  valid: boolean
  reason: JpegStructureReason | null
  width: number | null
  height: number | null
  process: JpegCodingProcess | null
  precision: number | null
  components: number | null
  metadata: JpegMetadataFlags
  /** Number of APP2 ICC_PROFILE chunks seen (an ICC profile may span several). */
  iccSegments: number
  /** Bytes examined, up to and including the SOS header when reached. */
  headerBytes: number
  segmentCount: number
}

const SOF_PROCESS: Readonly<Record<number, JpegCodingProcess | 'unsupported'>> = {
  0xc0: 'baseline', 0xc1: 'extended', 0xc2: 'progressive',
  0xc3: 'unsupported',                                   // lossless
  0xc5: 'unsupported', 0xc6: 'unsupported', 0xc7: 'unsupported',   // hierarchical (Huffman)
  0xc9: 'unsupported', 0xca: 'unsupported', 0xcb: 'unsupported',   // arithmetic
  0xcd: 'unsupported', 0xce: 'unsupported', 0xcf: 'unsupported',   // hierarchical arithmetic
}

/** True when `b[at..]` starts with the ASCII bytes of `s` (never reads past the end). */
function startsWith(b: Uint8Array, at: number, end: number, s: string): boolean {
  if (at + s.length > end) return false
  for (let i = 0; i < s.length; i++) if (b[at + i] !== s.charCodeAt(i)) return false
  return true
}

const noFlags = (): JpegMetadataFlags => ({ jfif: false, exif: false, xmp: false, iptc: false, comment: false, icc: false, adobe: false, mpf: false, otherApp: false })

export function parseJpegStructure(input: Uint8Array | null | undefined, opts: { maxScanBytes?: number } = {}): JpegStructureResult {
  const cap = Math.max(4, Math.min(opts.maxScanBytes ?? MAX_SCAN_BYTES, MAX_SCAN_BYTES))
  const bytes = input ?? new Uint8Array(0)
  const end = Math.min(bytes.length, cap)                  // never look past the window
  const windowFull = bytes.length >= cap                   // the caller gave us at least a full window
  const out: JpegStructureResult = {
    valid: false, reason: null, width: null, height: null, process: null, precision: null, components: null,
    metadata: noFlags(), iccSegments: 0, headerBytes: 0, segmentCount: 0,
  }
  const fail = (reason: JpegStructureReason, at: number): JpegStructureResult => {
    out.reason = reason
    out.headerBytes = Math.min(at, end)
    return out
  }
  /** Out of bytes: a short file is TRUNCATED; a full window that still has no scan is HEADER_TOO_LARGE. */
  const outOfBytes = (at: number) => fail(windowFull ? 'HEADER_TOO_LARGE' : 'TRUNCATED', at)

  if (end < 2 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return fail('NOT_JPEG', 0)

  let pos = 2
  let sawFrame = false
  let sawDqt = false
  for (;;) {
    // ── marker: 0xFF, optional 0xFF fill bytes, then the marker code ──
    if (pos >= end) return outOfBytes(pos)
    if (bytes[pos] !== 0xff) return fail('MALFORMED_MARKER', pos)
    while (pos < end && bytes[pos] === 0xff) pos++
    if (pos >= end) return outOfBytes(pos)
    const marker = bytes[pos]
    const markerAt = pos - 1
    pos++

    // markers that cannot appear before the first scan
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      return fail('MALFORMED_MARKER', markerAt)
    }

    // ── every remaining marker here carries a 2-byte length (including itself) ──
    if (pos + 2 > end) return outOfBytes(pos)
    const len = (bytes[pos] << 8) | bytes[pos + 1]
    if (len < 2) return fail('INVALID_SEGMENT_LENGTH', markerAt)
    const segStart = pos + 2                               // first payload byte
    const segEnd = pos + len                               // one past the last payload byte
    if (++out.segmentCount > MAX_SEGMENTS) return fail('TOO_MANY_SEGMENTS', markerAt)

    if (marker === 0xda) {                                 // SOS — the header ends here
      if (!sawFrame) return fail('MISSING_FRAME', markerAt)
      if (!sawDqt) return fail('MISSING_QUANT_TABLES', markerAt)
      if (segEnd > end) return outOfBytes(segEnd)
      out.headerBytes = segEnd
      out.valid = true
      return out
    }

    if (segEnd > end) return outOfBytes(segEnd)            // the whole segment must be inside the window

    if (marker in SOF_PROCESS) {
      if (sawFrame) return fail('MULTIPLE_FRAMES', markerAt)
      sawFrame = true
      if (len < 8) return fail('INVALID_SEGMENT_LENGTH', markerAt)
      const precision = bytes[segStart]
      const height = (bytes[segStart + 1] << 8) | bytes[segStart + 2]
      const width = (bytes[segStart + 3] << 8) | bytes[segStart + 4]
      const components = bytes[segStart + 5]
      if (len !== 8 + 3 * components) return fail('INVALID_SEGMENT_LENGTH', markerAt)
      out.precision = precision
      out.components = components
      out.width = width
      out.height = height
      const process = SOF_PROCESS[marker]
      if (process === 'unsupported') return fail('UNSUPPORTED_PROCESS', markerAt)
      out.process = process
      if (precision !== 8) return fail('UNSUPPORTED_PRECISION', markerAt)
      if (components !== 1 && components !== 3) return fail('UNSUPPORTED_COMPONENTS', markerAt)
      if (height === 0) return fail('ZERO_HEIGHT_DNL', markerAt)
      if (width === 0) return fail('INVALID_DIMENSIONS', markerAt)
    } else if (marker === 0xdb) {
      sawDqt = true
    } else if (marker === 0xdc) {                          // DNL before the first scan is not valid
      return fail('MALFORMED_MARKER', markerAt)
    } else if (marker === 0xdd) {                          // DRI: fixed length 4
      if (len !== 4) return fail('INVALID_SEGMENT_LENGTH', markerAt)
    } else if (marker === 0xfe) {
      out.metadata.comment = true
    } else if (marker >= 0xe0 && marker <= 0xef) {
      const m = out.metadata
      if (marker === 0xe0 && (startsWith(bytes, segStart, segEnd, 'JFIF\0') || startsWith(bytes, segStart, segEnd, 'JFXX\0'))) m.jfif = true
      else if (marker === 0xe1 && startsWith(bytes, segStart, segEnd, 'Exif\0')) m.exif = true
      else if (marker === 0xe1 && (startsWith(bytes, segStart, segEnd, 'http://ns.adobe.com/xap/1.0/\0') || startsWith(bytes, segStart, segEnd, 'http://ns.adobe.com/xmp/extension/\0'))) m.xmp = true
      else if (marker === 0xe2 && startsWith(bytes, segStart, segEnd, 'ICC_PROFILE\0')) { m.icc = true; out.iccSegments++ }
      else if (marker === 0xe2 && startsWith(bytes, segStart, segEnd, 'MPF\0')) m.mpf = true
      else if (marker === 0xed && startsWith(bytes, segStart, segEnd, 'Photoshop 3.0\0')) m.iptc = true
      else if (marker === 0xee && startsWith(bytes, segStart, segEnd, 'Adobe')) m.adobe = true
      else m.otherApp = true
    }
    // DHT (C4), DAC (CC), JPG (C8), APPn, COM, DQT, DRI and reserved markers: skip by validated length.
    pos = segEnd
  }
}
