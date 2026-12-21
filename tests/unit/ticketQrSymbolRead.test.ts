// The team-member WhatsApp ticket QR that failed once in whatsappTicketQr.emu ("FormatException"), pinned.
//
// Root cause (scratchpad probes, 2026-12-21): the image is right — every module equals the encoder's, and it is byte for
// byte what the released renderer (0e7e40c) draws. zxing's DETECTOR, reading a pixel-perfect picture, accepted a run of
// data modules as a finder pattern and computed a 17-module grid for a 29-module symbol. About 2.5 % of correct tickets
// hit this at full size; the test's QR values contain the process id, so it failed at random. Not a race: generating
// tickets in parallel gives the same bytes as one at a time (below).

import { describe, it, expect } from 'vitest'
import sharp from 'sharp'
import { BinaryBitmap, HybridBinarizer, QRCodeReader, RGBLuminanceSource } from '@zxing/library'
import { PNG, readTicketQrSymbol } from '../emulator/helpers/decodeTicketQr'
import { buildQrValue } from '@/lib/tickets/generate'
import { ticketCodeFromQr } from '@/lib/checkin/qr'
import { qrModules } from '@/lib/qr/draw'
import { QR_TICKET_IMAGE_SIZE, qrTicketGeometry, renderQrTicketPng } from '@/lib/tickets/qrTicketImage'

const memberTicket = (pid: number, code: string, n: number) => {
  const P = `waqr${pid}`, qrValue = buildQrValue(`${P}-ev32`, `${P}-r33`, code)
  return { eventName: 'Sample Event', ticketCode: code, qrValue, holder: { name: `Member ${n}`, position: `Member ${n} of 3` } }
}
// The ticket of the failed run, and one more the probe found.
const HARD = [memberTicket(29572, 'RD-TEST33-1', 2), memberTicket(23908, 'RD-TEST33-1', 2)]

/** Every module of the drawn QR, quiet zone included, against the encoder's matrix for `value`. */
function wrongModules(bytes: Uint8Array, value: string): number {
  const png = PNG.sync.read(Buffer.from(bytes)), { dim, isDark } = qrModules(value), { modulePx, sizePx } = qrTicketGeometry(dim)
  const left = Math.round((QR_TICKET_IMAGE_SIZE - sizePx) / 2), top = Math.round(210 + (640 - sizePx) / 2)
  let bad = 0
  for (let r = -4; r < dim + 4; r++) for (let c = -4; c < dim + 4; c++) {
    const x = left + (c + 4) * modulePx + (modulePx >> 1), y = top + (r + 4) * modulePx + (modulePx >> 1)
    if ((png.data[(y * png.width + x) * 4] < 128) !== (r >= 0 && c >= 0 && r < dim && c < dim && isDark(r, c))) bad++
  }
  return bad
}

/** A phone camera never sees the screen pixel-perfect: a slight turn and blur. */
async function camera(bytes: Uint8Array, width: number): Promise<string> {
  const turned = await sharp(Buffer.from(bytes)).flatten({ background: '#ffffff' }).rotate(3, { background: '#ffffff' }).png().toBuffer()
  const { data, info } = await sharp(turned).resize({ width, kernel: 'lanczos3' }).blur(0.8).greyscale().raw().toBuffer({ resolveWithObject: true })
  const lum = new Uint8ClampedArray(info.width * info.height); for (let i = 0; i < lum.length; i++) lum[i] = data[i * info.channels]
  return new QRCodeReader().decode(new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(lum, info.width, info.height)))).getText()
}

describe('the team-member ticket QR that failed once', () => {
  it.each(HARD)('$ticketCode ($qrValue): every module is right, the symbol decodes to that member, and a camera reads it', async (t) => {
    const bytes = await renderQrTicketPng(t)
    expect(wrongModules(bytes, t.qrValue)).toBe(0)
    expect(readTicketQrSymbol(bytes)).toBe(t.qrValue)
    expect(ticketCodeFromQr(readTicketQrSymbol(bytes))).toBe(t.ticketCode)
    for (const width of [1080, 720, 540, 360]) expect(await camera(bytes, width)).toBe(t.qrValue)
  }, 60_000)
})

describe('generating tickets in parallel', () => {
  it('30 team tickets at once: each holds its own QR, exactly, and the same bytes as one at a time', async () => {
    const tickets = Array.from({ length: 10 }, (_, i) => [1, 2, 3].map(n => memberTicket(41000 + i * 389, n === 1 ? 'RD-TEST33' : `RD-TEST33-${n - 1}`, n))).flat()
    const together = await Promise.all(tickets.map(t => renderQrTicketPng(t)))
    const values = together.map(b => readTicketQrSymbol(b))
    expect(values).toEqual(tickets.map(t => t.qrValue))
    expect(new Set(values).size).toBe(30)
    for (const [i, b] of together.entries()) expect(wrongModules(b, tickets[i].qrValue)).toBe(0)
    for (const i of [0, 7, 29]) expect(Buffer.from(await renderQrTicketPng(tickets[i])).equals(Buffer.from(together[i]))).toBe(true)
  }, 180_000)

  it('the symbol reader is strict: another member’s value, or a picture that is not a whole-pixel QR, is not accepted', async () => {
    const [a, b] = [memberTicket(29572, 'RD-TEST33-1', 2), memberTicket(29572, 'RD-TEST33-2', 3)]
    expect(readTicketQrSymbol(await renderQrTicketPng(a))).not.toBe(b.qrValue)
    const scaled = new Uint8Array(await sharp(Buffer.from(await renderQrTicketPng(a))).resize(1200, 1200).png().toBuffer())
    expect(() => readTicketQrSymbol(scaled)).toThrow()
  }, 60_000)
})
