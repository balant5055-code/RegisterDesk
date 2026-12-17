// The organizer-branded ticket as a portrait PNG, made in memory — SERVER ONLY.
//
// One picture for both surfaces: the WhatsApp ticket message sends it, the ticket PDF places it on its page. Like
// ./qrTicketImage (whose QR and text shaping it uses) it is a PRESENTATION of the ticket: the QR value comes from the
// caller and is drawn exactly as given. It names the organizer and the event, and nobody else.
//
// The caller cleans every text with drawableText first, so nothing here makes the renderer fetch a font.
// Satori rules: literal styles only, and every parent needs `display`.

import { ImageResponse } from 'next/og'
import { hasIndicText, shapeIndicWords } from './indicText'
import { qrSvgDataUri, textLine } from './qrTicketImage'

export const BRANDED_TICKET_WIDTH  = 1080
export const BRANDED_TICKET_HEIGHT = 1350
/** The QR and its quiet zone. Centred on the page, so a chat preview that crops to the middle still shows all of it. */
export const BRANDED_QR_BOX = 600

const W = BRANDED_TICKET_WIDTH, H = BRANDED_TICKET_HEIGHT
const WHITE = '#ffffff', SOFT = '#ede9fe', INK = '#1e1033', MUTED = '#5b5270'
/** Average advance of the built-in font in em; only used to choose a size. */
const LATIN_EM = 0.56

export interface BrandedTicketImageInput {
  eventName:    string
  /** The stored ticket QR value (RD:{event}:{registration}:{code}). */
  qrValue:      string
  ticketCode:   string
  attendeeName: string
  /** A team member's place, e.g. "Member 2 of 4". */
  position?:    string
  when:         string
  venue:        string
  passName:     string
  organizer:    { name: string; phone: string; logoDataUri: string }
}

interface Fit { width: number; height: number; max: number; min: number; lines: number; color: string; align?: 'center' | 'flex-start'; strong?: boolean }

const graphemes = (s: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].map(g => g.segment)
const shorten   = (s: string, max: number) => { const g = graphemes(s); return g.length <= max ? s : `${g.slice(0, max - 1).join('').trimEnd()}…` }

/** The smallest size textLine draws shaped words at. */
const SHAPED_MIN = 22

/** The largest size at which shaped words fit the lines they have, or null when they do not fit at all. */
async function shapedSize(text: string, f: Fit): Promise<number | null> {
  const words = await shapeIndicWords(text)
  if (!words) throw new Error('the font for this script could not be read')         // never let the renderer fetch one
  const widths = words.map(runs => 0.26 + runs.reduce((w, r) => w + (r.kind === 'path' ? r.widthEm : [...r.text].length * LATIN_EM), 0))
  const total  = widths.reduce((a, b) => a + b, 0)
  for (let size = Math.round(f.max * 0.86); size >= SHAPED_MIN; size--) {
    let lines = 1, used = 0
    for (const w of widths) { if (used && (used + w) * size > f.width) { lines++; used = 0 } used += w }
    if (lines <= f.lines && Math.max(...widths) * size <= f.width && total * size <= f.width * f.lines * 0.9) return size
  }
  return null
}

/** Text that always stays inside its box: it shrinks first, then wraps, then ends in an ellipsis. */
async function fitted(text: string, f: Fit) {
  const align = f.align ?? 'center'
  const box = { display: 'flex', width: f.width, height: f.height, overflow: 'hidden', alignItems: 'center', justifyContent: align } as const
  if (!text) return <div style={box} />
  if (hasIndicText(text)) {
    let shown = text, size = await shapedSize(text, f)
    // Too long even at the smallest size: the longest shortened form that fits, found by halving (shaping is slow).
    for (let low = 1, high = size === null ? graphemes(text).length - 1 : 0; low <= high;) {
      const mid = (low + high) >> 1, tried = shorten(text, mid), fits = await shapedSize(tried, f)
      if (fits === null) high = mid - 1
      else { shown = tried; size = fits; low = mid + 1 }
    }
    return <div style={box}>{await textLine(shown, { width: f.width, max: size ?? SHAPED_MIN, lines: f.lines, color: f.color, align })}</div>
  }
  const size = Math.max(f.min, Math.min(f.max, Math.floor((f.width * f.lines * (f.lines > 1 ? 0.88 : 0.98)) / ([...text].length * LATIN_EM))))
  return (
    <div style={box}>
      <div
        style={{
          display: 'block', maxWidth: f.width, lineClamp: f.lines, fontSize: size, lineHeight: 1.18, color: f.color,
          textAlign: align === 'center' ? 'center' : 'left', wordBreak: 'break-word',
          // The renderer has one font weight; a hairline outline makes the main lines read as semibold.
          ...(f.strong ? { WebkitTextStrokeWidth: 1.2, WebkitTextStrokeColor: f.color } : {}),
        }}
      >{text}</div>
    </div>
  )
}

const at = (top: number, left: number, width: number, height: number) =>
  ({ display: 'flex', position: 'absolute', top, left, width, height } as const)

/** Renders the ticket and returns PNG bytes. Throws when it cannot be rendered. */
export async function renderBrandedTicketPng(t: BrandedTicketImageInput): Promise<Uint8Array> {
  const qr    = qrSvgDataUri(t.qrValue, BRANDED_QR_BOX)
  const qrTop = Math.round((H - qr.sizePx) / 2), qrLeft = Math.round((W - qr.sizePx) / 2)
  // A long name is cut before the member's place in the team is: that is what tells a team's tickets apart.
  const holder = t.position && t.attendeeName ? `${shorten(t.attendeeName, hasIndicText(t.attendeeName) ? 16 : 30)} · ${t.position}` : t.attendeeName || t.position || ''
  const contactWidth = t.organizer.phone ? 320 : 0
  const [name, person, when, venue, pass, organizer] = await Promise.all([
    fitted(t.eventName,      { width: 960, height: 176, max: 70, min: 40, lines: t.eventName.length > 72 ? 3 : 2, color: WHITE, strong: true }),
    fitted(holder,           { width: 640, height: 46,  max: 33, min: 23, lines: 1, color: MUTED }),
    fitted(t.when,           { width: 980, height: 40,  max: 32, min: 24, lines: 1, color: WHITE, strong: true }),
    fitted(t.venue,          { width: 980, height: 35,  max: 27, min: 21, lines: 1, color: SOFT }),
    fitted(t.passName,       { width: 980, height: 35,  max: 27, min: 21, lines: 1, color: SOFT }),
    fitted(t.organizer.name, { width: 980 - 138 - contactWidth, height: 44, max: 34, min: 21, lines: 1, color: WHITE, align: 'flex-start', strong: true }),
  ])

  const response = new ImageResponse(
    (
      <div style={{ display: 'flex', position: 'relative', width: W, height: H, overflow: 'hidden', backgroundImage: 'linear-gradient(155deg, #2e1065 0%, #5b21b6 42%, #7c3aed 74%, #9333ea 100%)' }}>
        <div style={{ ...at(-260, 620, 760, 760), borderRadius: 380, backgroundImage: 'radial-gradient(circle at center, rgba(216,180,254,0.34), rgba(216,180,254,0) 68%)' }} />
        <div style={{ ...at(860, -300, 820, 820), borderRadius: 410, backgroundImage: 'radial-gradient(circle at center, rgba(129,140,248,0.36), rgba(129,140,248,0) 68%)' }} />

        <div style={at(54, 60, 960, 176)}>{name}</div>
        <div style={{ ...at(252, 0, W, 64), justifyContent: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', padding: '0 34px', height: 64, borderRadius: 32, border: '2px solid rgba(255,255,255,0.45)', backgroundColor: 'rgba(255,255,255,0.14)', fontSize: 30, letterSpacing: 1, color: WHITE }}>Official Entry QR Code</div>
        </div>

        {/* White all round the QR: the gradient never touches its quiet zone. */}
        <div style={{ ...at(355, 180, 720, 724), borderRadius: 44, backgroundColor: 'rgba(255,255,255,0.22)' }} />
        <div style={{ ...at(365, 190, 700, 704), borderRadius: 36, backgroundColor: WHITE }} />
        {/* eslint-disable-next-line @next/next/no-img-element -- next/image has no meaning inside an ImageResponse tree */}
        <img src={qr.src} alt="" width={qr.sizePx} height={qr.sizePx} style={{ position: 'absolute', top: qrTop, left: qrLeft }} />
        <div style={{ ...at(962, 190, 700, 56), alignItems: 'center', justifyContent: 'center', fontSize: t.ticketCode.length > 16 ? 36 : 48, letterSpacing: 3, color: INK, WebkitTextStrokeWidth: 1.2, WebkitTextStrokeColor: INK }}>{t.ticketCode}</div>
        <div style={at(1014, 220, 640, 46)}>{person}</div>

        <div style={at(1096, 50, 980, 40)}>{when}</div>
        <div style={at(1136, 50, 980, 35)}>{venue}</div>
        <div style={at(1171, 50, 980, 35)}>{pass}</div>

        <div style={{ ...at(1220, 50, 980, 104), borderRadius: 28, border: '1px solid rgba(255,255,255,0.28)', backgroundColor: 'rgba(255,255,255,0.15)' }} />
        <div style={{ ...at(1231, 62, 82, 82), borderRadius: 18, backgroundColor: WHITE, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={t.organizer.logoDataUri} alt="" width={72} height={72} style={{ objectFit: 'contain' }} />
        </div>
        <div style={{ ...at(1236, 164, 300, 26), fontSize: 20, color: SOFT }}>Organized by</div>
        <div style={at(1264, 164, 980 - 138 - contactWidth, 44)}>{organizer}</div>
        {t.organizer.phone
          ? <div style={{ ...at(1236, 700, 306, 26), justifyContent: 'flex-end', fontSize: 20, color: SOFT }}>Contact</div>
          : <div style={{ display: 'none' }} />}
        {t.organizer.phone
          ? <div style={{ ...at(1264, 700, 306, 44), alignItems: 'center', justifyContent: 'flex-end', fontSize: t.organizer.phone.length > 17 ? 23 : 28, color: WHITE }}>{t.organizer.phone}</div>
          : <div style={{ display: 'none' }} />}
      </div>
    ),
    { width: W, height: H },
  )
  return new Uint8Array(await response.arrayBuffer())
}
