// Reads the QR back out of a rendered ticket PNG (test helper for both WhatsApp QR ticket suites).

import { createRequire } from 'node:module'
import { BinaryBitmap, BitMatrix, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from '@zxing/library'
import QRCodeDecoder from '@zxing/library/cjs/core/qrcode/decoder/Decoder'

export const { PNG } = createRequire(import.meta.url)('pngjs') as { PNG: { sync: { read(b: Buffer): { width: number; height: number; data: Buffer } } } }

/** Decode the QR out of a PNG, optionally after shrinking it the way a phone screen would. */
export function decodeTicketQr(bytes: Uint8Array, width?: number): string {
  const png = PNG.sync.read(Buffer.from(bytes))
  const w = width ?? png.width, scale = png.width / w
  const lum = new Uint8ClampedArray(w * w)
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    let sum = 0, n = 0
    for (let sy = Math.floor(y * scale); sy < Math.max((y + 1) * scale, y * scale + 1) && sy < png.height; sy++) {
      for (let sx = Math.floor(x * scale); sx < Math.max((x + 1) * scale, x * scale + 1) && sx < png.width; sx++) {
        const i = (sy * png.width + sx) * 4
        sum += (png.data[i] + png.data[i + 1] + png.data[i + 2]) / 3; n++
      }
    }
    lum[y * w + x] = sum / n
  }
  return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, w, w)))).getText()
}

/**
 * Reads the QR of a plain WhatsApp ticket (lib/tickets/qrTicketImage) from its own modules, with no image detector.
 *
 * Why: zxing's detector misreads a few percent of PERFECTLY drawn symbols in a pixel-perfect picture — its finder
 * search accepts a 1:1:3:1:1 run of data modules as a corner (measured: 30 of 1,200 correct team tickets at full size,
 * 58 of 1,200 after a camera-like blur and turn). Tests whose QR values change every run (they contain the process id)
 * then fail at random. This reads the exact grid the image holds — the finder's outer edge gives the module size and
 * position — and runs zxing's own decoder on it (format information, mask, Reed–Solomon). Deterministic, no retries,
 * and strict: a single wrong module that error correction cannot repair, or a QR that is not on whole pixels, fails.
 * 0 of the same 1,200 tickets missed.
 */
export function readTicketQrSymbol(bytes: Uint8Array): string {
  const png = PNG.sync.read(Buffer.from(bytes)), W = png.width
  const dark = (x: number, y: number) => png.data[(y * W + x) * 4] < 128
  // The QR band of the plain ticket: below the event name, above the holder line.
  let x0 = W, y0 = -1, x1 = -1, y1 = -1
  for (let y = 210; y < 852; y++) for (let x = 0; x < W; x++) if (dark(x, y)) { if (y0 < 0) y0 = y; y1 = y; if (x < x0) x0 = x; if (x > x1) x1 = x }
  if (y0 < 0) throw new Error('no QR in the ticket')
  let run = 0; while (dark(x0 + run, y0)) run++                    // the top edge of the top-left finder: 7 modules
  const modulePx = run / 7, dim = Math.round((x1 - x0 + 1) / modulePx)
  if (!Number.isInteger(modulePx) || (x1 - x0 + 1) !== dim * modulePx || (y1 - y0 + 1) !== dim * modulePx) throw new Error(`not a whole-pixel QR (module ${modulePx} px)`)
  const bits = new BitMatrix(dim)
  for (let r = 0; r < dim; r++) for (let c = 0; c < dim; c++) if (dark(x0 + c * modulePx + (modulePx >> 1), y0 + r * modulePx + (modulePx >> 1))) bits.set(c, r)
  return new QRCodeDecoder().decodeBitMatrix(bits, new Map()).getText()
}

/** Reads it the way a camera does: the decoder misses a few pixel-perfect pictures at one size, so it looks again at others. */
export function scanTicketQr(bytes: Uint8Array): string {
  for (const width of [undefined, 720, 500, 333]) { try { return decodeTicketQr(bytes, width) } catch { /* next size */ } }
  return decodeTicketQr(bytes, 300)
}
