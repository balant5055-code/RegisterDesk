// Reads the QR back out of a rendered ticket PNG (test helper for both WhatsApp QR ticket suites).

import { createRequire } from 'node:module'
import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from '@zxing/library'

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

/** Reads it the way a camera does: the decoder misses a few pixel-perfect pictures at one size, so it looks again at others. */
export function scanTicketQr(bytes: Uint8Array): string {
  for (const width of [undefined, 720, 500, 333]) { try { return decodeTicketQr(bytes, width) } catch { /* next size */ } }
  return decodeTicketQr(bytes, 300)
}
