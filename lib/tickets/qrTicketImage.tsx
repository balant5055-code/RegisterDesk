// The attendee's event ticket QR as a standalone PNG — SERVER ONLY.
//
// Used as the image header of the WhatsApp ticket message (lib/registrations/whatsappTicketQr). It is a
// PRESENTATION of the existing ticket QR, not a new one: the caller passes the registration's own QR value
// and the modules come from the shared seam (lib/qr/draw qrModules) the ticket PDF uses, so the gate reads
// exactly the same payload. The ticket PDF generator is not involved.
//
// Rendered with `next/og`, like the finisher badge — it ships with Next.js, so there is no new dependency
// and no system font to rely on. Satori rules: literal styles only, and every parent needs `display`.

import { ImageResponse } from 'next/og'
import { qrModules } from '@/lib/qr/draw'
import { hasIndicText, hasRightToLeftText, shapeIndicWords, shapeRightToLeftLines, UnsupportedTicketTextError, type TextRun } from './indicText'
import { drawableText } from './ticketBranding'

export const QR_TICKET_IMAGE_SIZE = 1080
/** ISO/IEC 18004 — four clear modules on every side. */
export const QR_QUIET_ZONE_MODULES = 4
/** The QR and its quiet zone fit inside this square. */
const QR_BOX = 640
/** Below this a phone screen no longer shows a module the gate camera can separate. */
const MIN_MODULE_PX = 5
const MAX_NAME_CHARS = 80

// The same palette as the ticket PDF (lib/tickets/pdf.ts).
const PRIMARY = '#e5277e'
const INK     = '#14141a'
const MUTED   = '#6b6b78'

export interface QrTicketImageInput {
  eventName:  string
  ticketCode: string
  /** The registration's stored ticket QR value (RD:{event}:{registration}:{code}). */
  qrValue:    string
  /** A team member's ticket: printed above the code, so several tickets on one phone can be told apart. */
  holder?:    { name: string; position: string }
}

/** PURE — whole-pixel geometry, so no module edge is blurred by anti-aliasing. */
export function qrTicketGeometry(dim: number, box = QR_BOX): { modulePx: number; sizePx: number } {
  const modules  = dim + QR_QUIET_ZONE_MODULES * 2
  const modulePx = Math.floor(box / modules)
  return { modulePx, sizePx: modulePx * modules }
}

/** PURE — one line of tidy text; a very long name is shortened rather than pushed into the QR. */
export function qrTicketEventName(raw: string): string {
  // By grapheme: a Tamil or Hindi syllable is several code points and must not be cut in half.
  const chars = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(raw.replace(/\s+/g, ' ').trim())].map(s => s.segment)
  return chars.length <= MAX_NAME_CHARS ? chars.join('') : `${chars.slice(0, MAX_NAME_CHARS - 1).join('').trimEnd()}…`
}

/**
 * PURE — the line above the ticket code. A name in a script the server has no font for would be drawn with a font
 * fetched by its characters; a person's name is not sent to a third party for that, so only the position is printed.
 */
export function qrTicketHolderLine(holder: QrTicketImageInput['holder']): string {
  if (!holder) return 'Ticket code'
  const name = qrTicketEventName(holder.name)
  return name && name.length <= 60 && /^[\u0020-\u024F\u0900-\u0D7F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE\u200C\u200D\u2019.…]+$/u.test(name) ? `${name} · ${holder.position}` : holder.position
}

// ─── Text in any script ───────────────────────────────────────────────────────

const ASCENT = 1.0, DESCENT = 0.45          // em; room for the tallest Tamil / Devanagari marks
const LATIN_EM = 0.56                       // average advance, only to choose a size

const runWidth = (r: TextRun) => r.kind === 'path' ? r.widthEm : [...r.text].length * LATIN_EM

/** A line of text that wraps (centred unless told otherwise); words in the Indian scripts and Urdu are drawn from shaped outlines. */
export async function textLine(text: string, sizes: { width: number; max: number; lines: number; color: string; align?: 'center' | 'flex-start' }) {
  const words = hasIndicText(text) ? await shapeIndicWords(text) : null
  if (!words) return null
  const total = words.reduce((w, runs) => w + runs.reduce((a, r) => a + runWidth(r), 0) + 0.26, 0)
  // 0.9: a word that does not fit leaves part of its line empty.
  const size = Math.max(22, Math.min(sizes.max, Math.floor((sizes.width * sizes.lines * 0.9) / total)))
  const box  = (ASCENT + DESCENT) * size
  if (hasRightToLeftText(text)) {
    const lines = await shapeRightToLeftLines(text, sizes.width / size, runs => 0.26 + runs.reduce((a, r) => a + runWidth(r), 0))
    return (
      <div style={{ display: 'flex', flexDirection: 'column', width: sizes.width, color: sizes.color }}>
        {lines.map((line, i) => <div key={i} style={{ display: 'flex', justifyContent: sizes.align ?? 'center', width: sizes.width }}>{drawWords(line)}</div>)}
      </div>
    )
  }
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: sizes.align ?? 'center', width: sizes.width, color: sizes.color }}>
      {drawWords(words)}
    </div>
  )

  function drawWords(list: TextRun[][]) {
    return list.map((runs, w) => (
        <div key={w} style={{ display: 'flex', height: box, marginLeft: size * 0.13, marginRight: size * 0.13 }}>
          {runs.map((r, i) => {
            if (r.kind === 'text') return <div key={i} style={{ display: 'flex', fontSize: size, lineHeight: 1, marginTop: size * (ASCENT - LATIN_BASELINE) }}>{r.text}</div>
            const width = Math.ceil(r.widthEm * size)
            const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${box}" viewBox="0 ${-ASCENT * r.em} ${(width / size) * r.em} ${(ASCENT + DESCENT) * r.em}"><path d="${r.d}" fill="${sizes.color}"/></svg>`
            // eslint-disable-next-line @next/next/no-img-element -- next/image has no meaning inside an ImageResponse tree
            return <img key={i} alt="" width={width} height={box} src={`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`} />
          })}
        </div>
    ))
  }
}
/** Where next/og's built-in font puts the baseline in a line of height 1 (em from the top). */
const LATIN_BASELINE = 0.855

/** Black modules on white, quiet zone included, as an SVG at its exact pixel size. Shared with lib/tickets/brandedTicketImage. */
export function qrSvgDataUri(value: string, box = QR_BOX): { src: string; sizePx: number } {
  const { dim, isDark } = qrModules(value)
  const { modulePx, sizePx } = qrTicketGeometry(dim, box)
  if (modulePx < MIN_MODULE_PX) throw new Error('ticket QR value is too long to print at a scannable size')
  let path = ''
  for (let row = 0; row < dim; row++) {
    for (let col = 0; col < dim; col++) {
      if (!isDark(row, col)) continue
      path += `M${(col + QR_QUIET_ZONE_MODULES) * modulePx} ${(row + QR_QUIET_ZONE_MODULES) * modulePx}h${modulePx}v${modulePx}h-${modulePx}z`
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="0 0 ${sizePx} ${sizePx}" shape-rendering="crispEdges">`
    + `<rect width="${sizePx}" height="${sizePx}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`
  return { src: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`, sizePx }
}

/** Renders the ticket image and returns PNG bytes. Throws when it cannot be rendered. */
export async function renderQrTicketPng(input: QrTicketImageInput): Promise<Uint8Array> {
  // A letter no bundled font has would come out blank, or from a font fetched by the letters of the name.
  if (drawableText(input.eventName) === null) throw new UnsupportedTicketTextError()
  const qr   = qrSvgDataUri(input.qrValue)
  const name = qrTicketEventName(input.eventName)
  const left = Math.round((QR_TICKET_IMAGE_SIZE - qr.sizePx) / 2)
  const top  = Math.round(210 + (QR_BOX - qr.sizePx) / 2)
  const width = QR_TICKET_IMAGE_SIZE - 120
  const holderLine = qrTicketHolderLine(input.holder)
  const [shapedName, shapedHolder] = await Promise.all([
    textLine(name, { width, max: 48, lines: 2, color: INK }),
    textLine(holderLine, { width, max: 26, lines: 1, color: MUTED }),
  ])

  const response = new ImageResponse(
    (
      <div style={{ display: 'flex', position: 'relative', width: '100%', height: '100%', backgroundColor: '#ffffff', color: INK }}>
        <div style={{ display: 'flex', position: 'absolute', top: 0, left: 0, width: QR_TICKET_IMAGE_SIZE, height: 14, backgroundColor: PRIMARY }} />

        <div
          style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            position: 'absolute', top: 30, left: 60, width: QR_TICKET_IMAGE_SIZE - 120, height: 180, textAlign: 'center',
          }}
        >
          {shapedName ?? <div style={{ display: 'flex', justifyContent: 'center', textAlign: 'center', fontSize: name.length > 38 ? 42 : 52, lineHeight: 1.15 }}>{name}</div>}
          <div style={{ display: 'flex', marginTop: shapedName ? 0 : 14, fontSize: 30, color: MUTED }}>Official Entry QR Code</div>
        </div>

        {/* next/image has no meaning inside an ImageResponse tree. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={qr.src} alt="" width={qr.sizePx} height={qr.sizePx} style={{ position: 'absolute', top, left }} />

        <div
          style={{
            display: 'flex', flexDirection: 'column', alignItems: 'center',
            position: 'absolute', top: 858, left: 60, width: QR_TICKET_IMAGE_SIZE - 120,
          }}
        >
          {shapedHolder ?? <div style={{ display: 'flex', fontSize: 26, color: MUTED }}>{holderLine}</div>}
          <div style={{ display: 'flex', marginTop: 4, fontSize: 52, letterSpacing: 3 }}>{input.ticketCode}</div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'center', position: 'absolute', top: 1004, left: 60, width: QR_TICKET_IMAGE_SIZE - 120, fontSize: 30, color: PRIMARY }}>
          RegisterDesk
        </div>
      </div>
    ),
    { width: QR_TICKET_IMAGE_SIZE, height: QR_TICKET_IMAGE_SIZE },
  )

  return new Uint8Array(await response.arrayBuffer())
}
