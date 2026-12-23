// Attendee ticket PDF generator — server-only.
//
// ═══ RD-TICKET-MOBILE (2026-12-23, owner-approved design) ════════════════════
// One 9:16 portrait page (405 × 720 pt — the 1080 × 1920 reference at 2⅔ px per pt), drawn as
// vectors: text, QR modules, icons and the brand mark are never rasterised. White-first, navy
// ink, the indigo → violet brand accents, the RegisterDesk mark, and the site's own faces —
// Fraunces (display), Geist (text) and Geist Mono (identifiers), embedded from ./fonts.
//
// Names in Tamil, Hindi, Telugu, Kannada, Bengali and the other Indian scripts are shaped by
// ./indicText with the bundled Noto fonts and drawn as vector outlines; Cyrillic is drawn in
// Geist. Right-to-left scripts (Arabic, Urdu) are NOT supported on this ticket: they are never
// shaped, so their letters are left out rather than drawn in the wrong order. Any character no
// font can show is left out, never drawn as an empty box. If the brand fonts cannot be read the
// page is still produced, in the standard PDF fonts.
//
// ═══ LAYOUT DISCIPLINE (kept from the A4 redesign) ═══════════════════════════
// pdf-lib does not clip: a string wider than its box is painted past the edge and lost. Every
// string is therefore measured with the REAL font and wrapped (`layoutText`), an unbreakable
// token is hard-split, truncation is shown with an ellipsis, and every block is measured BEFORE
// anything is drawn. The page then picks the roomiest arrangement that fits (`ARRANGEMENTS`)
// and shares out what is left between the sections, so a long event name or venue shrinks the
// spacing, then the type, but never pushes anything off the page or under the footer.
//
// ═══ WHAT IS DELIBERATELY NOT TOUCHED ════════════════════════════════════════
// This module receives `qrValue` and `ticketCode` as data and renders them. It does not derive,
// regenerate or alter either — check-in compatibility depends on the QR payload being
// byte-identical to what the route already computed. A voided ticket gets NO QR (PL-A7 · P2-13,
// M2-10). The registration id is NOT printed anywhere on the ticket (RD-TICKET-PAYMENT): the
// generator is not even given it. Payment facts arrive already decided (lib/tickets/ticketPayment);
// this module only lays them out.

import { promises as fs } from 'fs'
import path from 'path'
import fontkit from '@pdf-lib/fontkit'
import {
  PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, LineCapStyle, rgb, type RGB, type PDFOperator,
  pushGraphicsState, popGraphicsState, moveTo, lineTo, appendBezierCurve, closePath, clip, endPath, setCharacterSpacing,
  setFillingRgbColor, fill,
} from 'pdf-lib'
import { qrModules } from '@/lib/qr/draw'
import { hasIndicText, hasRightToLeftText, shapeIndicWords, type TextRun } from './indicText'
import type { TicketPaymentDetails, TicketPaymentTone } from './ticketPayment'

// ─── Data shape ───────────────────────────────────────────────────────────────

export interface TicketData {
  /** Rendered verbatim into the QR. Computed by the caller; never derived here. */
  qrValue:        string
  ticketCode:     string
  attendeeName:   string
  passName:       string
  eventName:      string
  /** Pre-formatted, e.g. "Sat, 22 August 2026". Omitted from the ticket when absent. */
  eventDate?:     string
  /** Pre-formatted, e.g. "10:00 AM". */
  eventTime?:     string
  venue?:         string
  /** Pre-formatted registration date. */
  registeredOn?:  string
  /** Raw registration status — 'confirmed' | 'cancelled' | 'pending' | … (PL-A7: 'refunded' for a refunded ticket) */
  status:         string
  /** PL-A7 · P2-13 — refunded / cancelled: the QR is NOT drawn; the box says the ticket is not valid for entry.
   *  M2-10 — the route sets it for EVERY registration that is not a usable ticket (lib/tickets/publicTicketAccess),
   *  and the entry instruction then says "not valid for entry" instead of "show this QR code". */
  voided?:        boolean
  /** The event's organizer, shown on the right of the header. Absent → the RegisterDesk brand alone, no placeholder. */
  organizer?:     { name: string; logo?: { bytes: Uint8Array; type: 'png' | 'jpeg' } | null } | null
  /** RD-TICKET-PAYMENT — the Payment Details section, decided by ticketPaymentDetails(); absent/null → no section. */
  payment?:       TicketPaymentDetails | null
}

// ─── Page and palette ─────────────────────────────────────────────────────────

const W = 405                  // 9:16 portrait (pt)
const H = 720
const M = 20                   // side margin for page-level content
const CARD_X = 16              // the ticket card sits a little wider than the text column
const CARD_W = W - 2 * CARD_X
const FOOTER_TOP = H - 66      // distance from the top where the footer band begins

const hex = (h: string): RGB => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255)
const NAVY      = hex('#0B1533')
const INK_SOFT  = hex('#47536B')
const INK_MID   = hex('#283352')
const INDIGO    = hex('#4F46E5')
const INDIGO_D  = hex('#4338CA')
const VIOLET    = hex('#7C3AED')
const DESK      = hex('#5B3FE6')
const WASH      = hex('#F4F2FF')
const WASH_LINE = hex('#E3DEFC')
const CARD_LINE = hex('#E1DEF5')
const RULE      = hex('#ECEAF5')
const DASH      = hex('#D6D2EE')
const WHITE     = rgb(1, 1, 1)
const GRAD_FROM: [number, number, number] = [0x4f / 255, 0x46 / 255, 0xe5 / 255]
const GRAD_TO:   [number, number, number] = [0x7c / 255, 0x3a / 255, 0xed / 255]

interface Tone { fg: RGB; bg: RGB; line: RGB; icon: string }
const TONE_OK:    Tone = { fg: hex('#047857'), bg: hex('#ECFDF5'), line: hex('#A7F3D0'), icon: 'M7.5 12.5l3 3l6-6.5' }
const TONE_WARN:  Tone = { fg: hex('#B45309'), bg: hex('#FFFBEB'), line: hex('#FDE68A'), icon: 'M12 7v5l3 2' }
const TONE_STOP:  Tone = { fg: hex('#B91C1C'), bg: hex('#FEF2F2'), line: hex('#FECACA'), icon: 'M15 9l-6 6M9 9l6 6' }
const TONE_QUIET: Tone = { fg: hex('#47536B'), bg: hex('#F1F5F9'), line: hex('#E2E8F0'), icon: 'M8 12h8' }
const PAYMENT_TONE: Record<TicketPaymentTone, Tone> = { ok: TONE_OK, pending: TONE_WARN, refund: TONE_STOP }

/** Presentation label + tone for a registration status. */
function statusStyle(status: string): { label: string; tone: Tone } {
  switch (status) {
    case 'confirmed': return { label: 'CONFIRMED', tone: TONE_OK }
    case 'cancelled': return { label: 'CANCELLED', tone: TONE_STOP }
    case 'refunded':  return { label: 'REFUNDED',  tone: TONE_STOP }
    case 'pending':   return { label: 'PENDING',   tone: TONE_WARN }
    default:          return { label: (typeof status === 'string' ? status.trim().toUpperCase() : '') || 'REGISTERED', tone: TONE_QUIET }
  }
}

// Line icons on a 24-unit grid (stroked).
const ICON = {
  ticket:   'M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z M13 5v2 M13 11v2 M13 17v2',
  calendar: 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M16 2v4 M8 2v4 M3 10h18',
  calCheck: 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M16 2v4 M8 2v4 M3 10h18 M9 16l2 2l4-4',
  clock:    'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M12 7v5l3 2',
  pin:      'M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z M12 7a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5z',
  users:    'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 3a4 4 0 1 0 0 8a4 4 0 1 0 0-8z M22 21v-2a4 4 0 0 0-3-3.87 M16 3.13a4 4 0 0 1 0 7.75',
  file:     'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z M14 2v4a2 2 0 0 0 2 2h4 M16 13H8 M16 17H8 M10 9H8',
  scan:     'M3 7V5a2 2 0 0 1 2-2h2 M17 3h2a2 2 0 0 1 2 2v2 M21 17v2a2 2 0 0 1-2 2h-2 M7 21H5a2 2 0 0 1-2-2v-2 M7 12h10',
  ban:      'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M5.7 5.7l12.6 12.6',
  status:   'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z M8.5 12.5l2.5 2.5l4.5-5',
  wallet:   'M19 7V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3 M21 9h-5a3 3 0 0 0 0 6h5Z M16 12h.01',
  refund:   'M3 12a9 9 0 1 0 3-6.7L3 8 M3 3v5h5',

  card:     'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z M2 10h20 M6 15h4',
}
const PAYMENT_ICON: Record<string, string> = {
  'Amount Paid': ICON.wallet, 'Amount Due': ICON.wallet, Refunded: ICON.refund,
  'Payment Date': ICON.calCheck, 'Payment Method': ICON.card,
}

// ─── Fonts and the mark (read once per process; literal paths so the build traces them) ──

type FaceKey = 'display' | 'regular' | 'medium' | 'semibold' | 'bold' | 'mono'
type FontFiles = Record<FaceKey, Uint8Array>

let fontFiles: Promise<FontFiles | null> | null = null
function readFontFiles(): Promise<FontFiles | null> {
  if (!fontFiles) {
    fontFiles = Promise.all([
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/Fraunces-SemiBold.ttf')),
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/Geist-Regular.ttf')),
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/Geist-Medium.ttf')),
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/Geist-SemiBold.ttf')),
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/Geist-Bold.ttf')),
      fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/GeistMono-Medium.ttf')),
    ]).then(([display, regular, medium, semibold, bold, mono]) => ({
      display: new Uint8Array(display), regular: new Uint8Array(regular), medium: new Uint8Array(medium),
      semibold: new Uint8Array(semibold), bold: new Uint8Array(bold), mono: new Uint8Array(mono),
    })).catch(err => {
      console.error('[ticket-pdf] brand fonts unavailable — standard fonts used:', err instanceof Error ? err.message : err)
      fontFiles = null
      return null
    })
  }
  return fontFiles
}

let markFile: Promise<Uint8Array | null> | null = null
function readMark(): Promise<Uint8Array | null> {
  if (!markFile) {
    markFile = fs.readFile(path.join(process.cwd(), 'public/logo/RegisterDesk-Mark.png'))
      .then(b => new Uint8Array(b))
      .catch(err => {
        console.error('[ticket-pdf] brand mark unavailable — wordmark only:', err instanceof Error ? err.message : err)
        markFile = null
        return null
      })
  }
  return markFile
}

/** Which characters a face can draw. fontkit instances are cached per file. */
const coverage = new Map<Uint8Array, { hasGlyphForCodePoint(cp: number): boolean }>()
const winAnsi = (cp: number) => (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)

interface Face { font: PDFFont; has(cp: number): boolean; ellipsis: string }
type Faces = Record<FaceKey, Face>

async function embedFaces(doc: PDFDocument): Promise<Faces> {
  const files = await readFontFiles()
  if (files) {
    try {
      doc.registerFontkit(fontkit)
      const one = async (bytes: Uint8Array): Promise<Face> => {
        let cov = coverage.get(bytes)
        if (!cov) { cov = fontkit.create(bytes) as unknown as { hasGlyphForCodePoint(cp: number): boolean }; coverage.set(bytes, cov) }
        const c = cov
        return { font: await doc.embedFont(bytes, { subset: true }), has: cp => cp === 0x20 || c.hasGlyphForCodePoint(cp), ellipsis: '…' }
      }
      const [display, regular, medium, semibold, bold, mono] = await Promise.all(
        [files.display, files.regular, files.medium, files.semibold, files.bold, files.mono].map(one))
      return { display, regular, medium, semibold, bold, mono }
    } catch (err) {
      console.error('[ticket-pdf] brand fonts could not be embedded — standard fonts used:', err instanceof Error ? err.message : err)
    }
  }
  const std = async (name: StandardFonts): Promise<Face> => ({ font: await doc.embedFont(name), has: winAnsi, ellipsis: '...' })
  const [r, b, mono] = await Promise.all([std(StandardFonts.Helvetica), std(StandardFonts.HelveticaBold), std(StandardFonts.Courier)])
  return { display: b, regular: r, medium: r, semibold: b, bold: b, mono }
}

// ─── Text: shaping, measuring, wrapping ──────────────────────────────────────

/** A drawable piece of a word: text in one face, or a shaped outline (font units, y down, baseline 0). */
type Piece = { kind: 'text'; text: string; face: Face } | { kind: 'path'; d: string; em: number; widthEm: number }
type Word = Piece[]
interface Line { pieces: Array<Piece & { x: number }>; width: number }
interface Source { text: string; words: Word[]; bold: boolean }

const normalise = (v: unknown): string =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001F\u007F\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim() : ''

/** Split text into same-face pieces: the face itself, else the fallback face, else the character is left out. */
function facePieces(text: string, face: Face, fallback: Face): Piece[] {
  const out: Piece[] = []
  for (const ch of text) {
    const cp = ch.codePointAt(0)!
    const f = face.has(cp) ? face : fallback.has(cp) ? fallback : null
    if (!f) continue
    const last = out[out.length - 1]
    if (last && last.kind === 'text' && last.face === f) last.text += ch
    else out.push({ kind: 'text', text: ch, face: f })
  }
  return out
}

const fromShaped = (runs: TextRun[], face: Face, fallback: Face): Word =>
  runs.flatMap((r): Piece[] => r.kind === 'text' ? facePieces(r.text, face, fallback)
    : r.missing ? [] : [{ kind: 'path', d: r.d, em: r.em, widthEm: r.widthEm }])

/** Shape once (size-independent); the layout measures at any size. */
async function shape(value: unknown, face: Face, fallback: Face, bold: boolean): Promise<Source> {
  const text = normalise(value)
  const plain = (): Word[] => text.split(' ').map(w => facePieces(w, face, fallback)).filter(w => w.length)
  if (!text) return { text, words: [], bold }
  // Right-to-left text is out of scope for this ticket: never shaped (it would read backwards in a
  // left-to-right line); `plain()` leaves its letters out because no embedded face covers them.
  if (hasIndicText(text) && !hasRightToLeftText(text)) {
    try {
      const shaped = await shapeIndicWords(text, { bold })
      if (shaped) return { text, words: shaped.map(w => fromShaped(w, face, fallback)).filter(w => w.length), bold }
    } catch (err) {
      console.error('[ticket-pdf] text could not be shaped — unshapeable letters left out:', err instanceof Error ? err.name : 'error')
    }
  }
  return { text, words: plain(), bold }
}

const pieceWidth = (p: Piece, size: number): number =>
  p.kind === 'text' ? p.face.font.widthOfTextAtSize(p.text, size) : p.widthEm * size
const wordWidth = (w: Word, size: number): number => w.reduce((s, p) => s + pieceWidth(p, size), 0)

/** Greedy wrap in the real fonts. Hard-splits an unbreakable token; a cut is shown with an ellipsis. */
function layoutText(src: Source, face: Face, size: number, maxWidth: number, maxLines: number): { lines: Line[]; truncated: boolean } {
  const space = face.font.widthOfTextAtSize(' ', size)
  // A private copy: truncation trims pieces, and the shaped source is measured again at other sizes.
  let words: Word[] = src.words.map(w => w.map(p => ({ ...p })))

  let grouped: Word[][]
  {
    // Hard-split any single-face text word wider than a line.
    words = words.flatMap(w => {
      if (wordWidth(w, size) <= maxWidth || w.some(p => p.kind !== 'text')) return [w]
      const chunks: Word[] = []
      let cur: Piece[] = [], used = 0
      for (const p of w) {
        if (p.kind !== 'text') continue
        for (const ch of p.text) {
          const cw = p.face.font.widthOfTextAtSize(ch, size)
          if (used + cw > maxWidth && used > 0) { chunks.push(cur); cur = []; used = 0 }
          const last = cur[cur.length - 1]
          if (last && last.kind === 'text' && last.face === p.face) last.text += ch
          else cur.push({ kind: 'text', text: ch, face: p.face })
          used += cw
        }
      }
      if (cur.length) chunks.push(cur)
      return chunks
    })
    grouped = []
    let line: Word[] = [], used = 0
    for (const w of words) {
      const ww = wordWidth(w, size)
      if (line.length && used + space + ww > maxWidth) { grouped.push(line); line = []; used = 0 }
      used += (line.length ? space : 0) + ww
      line.push(w)
    }
    if (line.length) grouped.push(line)
  }

  const truncated = grouped.length > maxLines
  if (truncated) {
    grouped = grouped.slice(0, maxLines)
    const last = grouped[maxLines - 1]
    const ell: Piece = { kind: 'text', text: face.ellipsis, face }
    const lineW = (ws: Word[]) => ws.reduce((s, w, i) => s + wordWidth(w, size) + (i ? space : 0), 0)
    // Trim from the end until the ellipsis fits.
    while (last.length && lineW(last) + pieceWidth(ell, size) > maxWidth) {
      const w = last[last.length - 1]
      const p = w[w.length - 1]
      if (p.kind === 'text' && p.text.length > 1) p.text = [...p.text].slice(0, -1).join('')
      else w.pop()
      if (!w.length) last.pop()
    }
    if (last.length) last[last.length - 1].push(ell)
    else last.push([ell])
  }

  const lines: Line[] = grouped.map(ws => {
    const pieces: Line['pieces'] = []
    let x = 0
    ws.forEach((w, i) => {
      if (i) x += space
      for (const p of w) { pieces.push({ ...p, x }); x += pieceWidth(p, size) }
    })
    return { pieces, width: x }
  })
  return { lines, truncated }
}

// ─── QR ──────────────────────────────────────────────────────────────────────

/**
 * The QR from the shared generation seam (`qrModules`: the same matrix, error correction M, as every RegisterDesk PDF
 * QR), painted as ONE filled shape. Module-by-module rectangles leave anti-aliasing seams where neighbours meet — white
 * hairlines through the dark modules that a scanner can misread (seen at 1080 px). Neighbours in a row are merged and
 * the whole code is filled at once, so there is nothing between modules to show. The payload is passed in verbatim.
 */
function drawQrCode(page: PDFPage, value: string, o: { x: number; y: number; size: number; color: RGB }): void {
  const { dim, isDark } = qrModules(value, 'M')
  const cell = o.size / dim
  const ops: PDFOperator[] = []
  for (let row = 0; row < dim; row++) {
    const y0 = o.y + (dim - row - 1) * cell
    for (let col = 0; col < dim; col++) {
      if (!isDark(row, col)) continue
      let end = col
      while (end + 1 < dim && isDark(row, end + 1)) end++
      const x0 = o.x + col * cell, x1 = o.x + (end + 1) * cell
      ops.push(moveTo(x0, y0), lineTo(x1, y0), lineTo(x1, y0 + cell), lineTo(x0, y0 + cell), closePath())
      col = end
    }
  }
  const c = o.color as unknown as { red: number; green: number; blue: number }
  page.pushOperators(pushGraphicsState(), setFillingRgbColor(c.red, c.green, c.blue), ...ops, fill(), popGraphicsState())
}

// ─── Generator ───────────────────────────────────────────────────────────────

/** Space-sharing arrangements, roomiest first; the first one whose content fits the page is used. */
// `rowH` is the details/payment row pitch; `qr` the QR tile (its code is never smaller than ~2.6 pt a module).
const ARRANGEMENTS = [
  { title: [27, 24], titleLines: 2, name: 17,   nameLines: 2, passLines: 2, venueLines: 2, gap: 1,    rowH: 24,   qr: 140 },
  { title: [22, 20], titleLines: 2, name: 15,   nameLines: 3, passLines: 2, venueLines: 2, gap: 0.8,  rowH: 22,   qr: 140 },
  { title: [20, 18], titleLines: 2, name: 14,   nameLines: 3, passLines: 2, venueLines: 2, gap: 0.6,  rowH: 20.5, qr: 132 },
  { title: [18],     titleLines: 3, name: 13.5, nameLines: 4, passLines: 2, venueLines: 2, gap: 0.5,  rowH: 19.5, qr: 128 },
  { title: [16],     titleLines: 3, name: 13,   nameLines: 4, passLines: 1, venueLines: 1, gap: 0.35, rowH: 18.5, qr: 124 },
  { title: [15],     titleLines: 2, name: 12.5, nameLines: 3, passLines: 1, venueLines: 1, gap: 0.25, rowH: 17.5, qr: 120 },
] as const

export async function generateTicketPdf(data: TicketData): Promise<Uint8Array> {
  const doc  = await PDFDocument.create()
  doc.setTitle('Event ticket')
  const F    = await embedFaces(doc)
  const markBytes = await readMark()
  const mark: PDFImage | null = markBytes ? await doc.embedPng(markBytes).catch(() => null) : null
  const page: PDFPage = doc.addPage([W, H])
  const voided = data.voided === true

  // y helpers: layout is computed top-down; pdf-lib's origin is bottom-left.
  const Y = (top: number) => H - top

  /** The ONLY way text reaches the page: every string is filtered to what its face can draw. */
  const write = (
    str: string, x: number, top: number,
    o: { face: Face; size: number; color?: RGB; opacity?: number; tracking?: number },
  ): void => {
    const t = [...str].filter(ch => o.face.has(ch.codePointAt(0)!)).join('')
    if (!t.trim()) return
    if (o.tracking) page.pushOperators(setCharacterSpacing(o.tracking * o.size))
    page.drawText(t, {
      x, y: Y(top), size: o.size, font: o.face.font, color: o.color ?? NAVY,
      ...(o.opacity != null ? { opacity: o.opacity } : {}),
    })
    if (o.tracking) page.pushOperators(setCharacterSpacing(0))
  }
  const widthOf = (s: string, face: Face, size: number, tracking = 0) =>
    face.font.widthOfTextAtSize([...s].filter(ch => face.has(ch.codePointAt(0)!)).join(''), size) + tracking * size * Math.max(0, [...s].length - 1)

  /** One laid-out line, its baseline at `top`. */
  const drawLine = (line: Line, x: number, top: number, size: number, color: RGB): void => {
    for (const p of line.pieces) {
      if (p.kind === 'text') write(p.text, x + p.x, top, { face: p.face, size, color })
      else page.drawSvgPath(p.d, { x: x + p.x, y: Y(top), scale: size / p.em, color, borderWidth: 0 })
    }
  }

  const icon = (d: string, x: number, top: number, size: number, color: RGB, stroke = 1.9) =>
    page.drawSvgPath(d, { x, y: Y(top), scale: size / 24, borderColor: color, borderWidth: stroke, borderLineCap: LineCapStyle.Round })

  const roundRect = (x: number, top: number, w: number, h: number, r: number, o: { fill?: RGB; line?: RGB; lineWidth?: number; opacity?: number }) => {
    const d = `M${r} 0H${w - r}A${r} ${r} 0 0 1 ${w} ${r}V${h - r}A${r} ${r} 0 0 1 ${w - r} ${h}H${r}A${r} ${r} 0 0 1 0 ${h - r}V${r}A${r} ${r} 0 0 1 ${r} 0Z`
    page.drawSvgPath(d, {
      x, y: Y(top),
      ...(o.fill ? { color: o.fill } : {}),
      ...(o.line ? { borderColor: o.line, borderWidth: o.lineWidth ?? 0.75 } : { borderWidth: 0 }),
      ...(o.opacity != null ? { opacity: o.opacity, borderOpacity: o.opacity } : {}),
    })
  }

  /** A horizontal indigo → violet gradient, clipped to a rounded rectangle. */
  const gradient = (x: number, top: number, w: number, h: number, r: number) => {
    const y = Y(top + h), k = r * 0.5523
    const ops: PDFOperator[] = r > 0 ? [
      moveTo(x + r, y), lineTo(x + w - r, y), appendBezierCurve(x + w - r + k, y, x + w, y + r - k, x + w, y + r),
      lineTo(x + w, y + h - r), appendBezierCurve(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h),
      lineTo(x + r, y + h), appendBezierCurve(x + r - k, y + h, x, y + h - r + k, x, y + h - r),
      lineTo(x, y + r), appendBezierCurve(x, y + r - k, x + r - k, y, x + r, y), closePath(),
    ] : [moveTo(x, y), lineTo(x + w, y), lineTo(x + w, y + h), lineTo(x, y + h), closePath()]
    page.pushOperators(pushGraphicsState(), ...ops, clip(), endPath())
    const steps = Math.max(8, Math.ceil(w / 3))
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1)
      const c = rgb(GRAD_FROM[0] + (GRAD_TO[0] - GRAD_FROM[0]) * t, GRAD_FROM[1] + (GRAD_TO[1] - GRAD_FROM[1]) * t, GRAD_FROM[2] + (GRAD_TO[2] - GRAD_FROM[2]) * t)
      page.drawRectangle({ x: x + (w * i) / steps, y, width: w / steps + 0.4, height: h, color: c })
    }
    page.pushOperators(popGraphicsState())
  }

  // ── Shape every data string once ──
  const [eventSrc, venueSrc, nameSrc, passSrc, passRowSrc, orgSrc] = await Promise.all([
    shape(data.eventName, F.display, F.semibold, true),
    shape(data.venue, F.regular, F.regular, false),
    shape(data.attendeeName, F.bold, F.bold, true),
    shape(data.passName, F.semibold, F.semibold, true),
    shape(data.passName, F.medium, F.medium, false),
    shape(data.organizer?.name, F.semibold, F.semibold, true),
  ])
  const dateText = normalise(data.eventDate)
  const timeText = normalise(data.eventTime)
  const ticketCode = normalise(data.ticketCode)
  const registeredOn = normalise(data.registeredOn)
  const st = statusStyle(data.status)
  // Payment rows: only what the caller decided may be stated; an empty value never becomes a row.
  const payment = data.payment && typeof data.payment === 'object' && data.payment.status
    ? {
        status: { label: normalise(data.payment.status.label), tone: PAYMENT_TONE[data.payment.status.tone] ?? TONE_QUIET },
        rows: (Array.isArray(data.payment.rows) ? data.payment.rows : [])
          .map(r => ({ label: normalise(r?.label), value: normalise(r?.value) }))
          .filter(r => r.label && r.value),
      }
    : null
  const showPayment = !!payment && !!payment.status.label

  // ── Header: the RegisterDesk brand (left) and, when known, the organizer (right) ──
  const HEAD_MID = 31                                   // the brand row's centre line
  const MARK = 30
  const WORD = 13.5, TAG = 7
  const brandX = M + (mark ? MARK + 12 : 0)
  const brandRight = brandX + Math.max(widthOf('RegisterDesk', F.bold, WORD), widthOf('Create. Connect. Celebrate.', F.medium, TAG))
  let org: null | {
    logo: PDFImage | null; logoW: number; logoH: number; initials: string
    lines: Line[]; size: number; capW: number; textW: number; blockH: number
  } = null
  if (orgSrc.words.length) {
    const avail = W - M - (brandRight + 22)             // never closer than 22 pt to the RegisterDesk block
    let logo: PDFImage | null = null
    const lb = data.organizer?.logo
    if (lb && lb.bytes instanceof Uint8Array && lb.bytes.length) {
      logo = await (lb.type === 'jpeg' ? doc.embedJpg(lb.bytes) : doc.embedPng(lb.bytes)).catch(() => null)
    }
    // the logo fits a 30 pt-high box, at most 88 pt (or ~40% of the space) wide, so a wide wordmark stays legible —
    // scaled uniformly, never distorted
    let logoW = 0, logoH = 0
    if (logo) {
      const k = Math.min(30 / logo.height, Math.min(88, avail * 0.42) / logo.width)
      logoW = logo.width * k; logoH = logo.height * k
    }
    // no logo: a monogram when its letters can be drawn, else the name alone
    const initials = logo ? '' : orgSrc.text.split(' ').filter(Boolean).slice(0, 2).map(w => [...w][0] ?? '').join('').toUpperCase()
    const mono = !logo && initials && [...initials].every(ch => F.bold.has(ch.codePointAt(0)!)) ? initials : ''
    const badge = logo ? logoW : mono ? 28 : 0
    const textMax = avail - (badge ? badge + 15 : 0)
    if (textMax >= 48) {
      let size = 10, lines = layoutText(orgSrc, F.semibold, size, textMax, 2)
      if (lines.truncated) { size = 9; lines = layoutText(orgSrc, F.semibold, size, textMax, 2) }
      const capW = widthOf('ORGANISED BY', F.semibold, 6.5, 0.14)
      const textW = Math.max(capW, ...lines.lines.map(l => l.width))
      const blockH = 6.5 * 0.72 + 5 + size * 0.74 + (lines.lines.length - 1) * size * 1.18
      org = { logo, logoW, logoH, initials: mono, lines: lines.lines, size, capW, textW, blockH }
    }
  }
  const HEADER_BOTTOM = HEAD_MID + 20

  // ── Measure: every block's height for an arrangement ──
  const TEXT_W = W - 2 * M
  const RIGHT_W = 156                                   // QR column
  const PERF_X = CARD_X + CARD_W - RIGHT_W - 8          // dashed perforation
  const LEFT_X = CARD_X + 20
  const LEFT_W = PERF_X - 14 - LEFT_X
  const QR_PAD = 13
  const VALUE_X = M + 112
  const VALUE_W = W - M - VALUE_X
  const HEAD_H = 15 * 0.75 + 8 + 3 + 5                  // section heading: Fraunces 15, then its gradient bar

  type Plan = Awaited<ReturnType<typeof measure>>
  async function measure(a: typeof ARRANGEMENTS[number]) {
    // Event name: the largest size that needs no truncation, else the smallest, truncated.
    let titleSize: number = a.title[a.title.length - 1]
    let title = layoutText(eventSrc, F.display, titleSize, TEXT_W, a.titleLines)
    for (const s of a.title) {
      const t = layoutText(eventSrc, F.display, s, TEXT_W, a.titleLines)
      if (!t.truncated) { titleSize = s; title = t; break }
    }
    const titleLead = titleSize * 1.12
    const venue = layoutText(venueSrc, F.regular, 10.5, TEXT_W - 16, a.venueLines)
    // Date and time share a row when they fit; otherwise the time takes its own row.
    const dateW = dateText ? 16 + widthOf(dateText, F.semibold, 11) : 0
    const timeW = timeText ? 16 + widthOf(timeText, F.semibold, 11) : 0
    const whenOneRow = !dateText || !timeText || dateW + 21 + timeW <= TEXT_W
    const whenRows = (dateText ? 1 : 0) + (timeText ? 1 : 0) - (dateText && timeText && whenOneRow ? 1 : 0)

    const eventH = (title.lines.length ? (title.lines.length - 1) * titleLead + titleSize * 0.78 : 0)
      + 14 + 3.5                                                  // gap + gradient bar
      + (whenRows ? 14 + whenRows * 17 - 6 : 0)
      + (venue.lines.length ? (whenRows ? 9 : 14) + venue.lines.length * 14 - 3 : 0)

    // Card, left column
    const name = layoutText(nameSrc, F.bold, a.name, LEFT_W, a.nameLines)
    const pass = layoutText(passSrc, F.semibold, 10.5, LEFT_W - 34, a.passLines)
    const leftH = 4 + 20
      + (name.lines.length ? 8 + 6 + (name.lines.length - 1) * a.name * 1.15 + a.name * 0.75 + 16 : 0)
      + (pass.lines.length ? 8 + 6 + pass.lines.length * 13 + 9 + 14 : 0)
      + 8 + 6 + 23
      + 20
    const QR_TILE = a.qr
    const rightH = 4 + 16 + QR_TILE + 21 + 12 + 16
    const cardH = Math.max(leftH, rightH)

    // Ticket Details — the Registration ID is deliberately not one of them (RD-TICKET-PAYMENT)
    const passRow = layoutText(passRowSrc, F.medium, 10, VALUE_W, a.passLines)
    const rows: Array<{ icon: string; label: string; h: number }> = []
    if (ticketCode)        rows.push({ icon: ICON.ticket, label: 'Ticket Code', h: a.rowH })
    if (passRow.lines.length) rows.push({ icon: ICON.users, label: 'Pass', h: a.rowH + (passRow.lines.length - 1) * 13 })
    if (registeredOn)      rows.push({ icon: ICON.calCheck, label: 'Registered On', h: a.rowH })
    const detailsH = rows.length ? HEAD_H + rows.reduce((s, r) => s + r.h, 0) : 0

    // Payment Details — the status row, then the rows the caller decided may be stated
    const paymentH = showPayment ? HEAD_H + a.rowH * (1 + payment!.rows.length) : 0

    const panelH = 48
    const truncated = [title, venue, name, pass, passRow].filter(x => x.truncated).length
    return { a, QR_TILE, titleSize, titleLead, title, venue, whenOneRow, whenRows, eventH, name, pass, leftH, cardH, passRow, rows, detailsH, paymentH, panelH, truncated }
  }

  const PILL_H = 22
  // header→pill, pill→event, event→card, card→details, details→payment, →panel, panel→footer.
  // A section that is not drawn takes its gap with it, so a hidden Payment Details leaves no hole.
  const baseGaps = (p: Plan) => [14, 14, 17, p.detailsH ? 18 : 0, p.detailsH && p.paymentH ? 16 : 0, p.paymentH || p.detailsH ? 16 : 18, 10]
  // The roomiest arrangement that fits AND shows everything; else the roomiest that fits; else the most compact.
  const tried: Array<{ p: Plan; g: number[]; room: number }> = []
  for (const a of ARRANGEMENTS) {
    const p = await measure(a)
    const g = baseGaps(p).map(v => v * a.gap)
    const used = PILL_H + p.eventH + p.cardH + p.detailsH + p.paymentH + p.panelH + g.reduce((s, v) => s + v, 0)
    tried.push({ p, g, room: FOOTER_TOP - HEADER_BOTTOM - used })
    if (tried[tried.length - 1].room >= 0 && !p.truncated) break
  }
  const fitting = tried.filter(x => x.room >= 0)
  const pick = fitting.find(x => !x.p.truncated)
    ?? fitting.reduce<typeof fitting[number] | undefined>((b, x) => (!b || x.p.truncated < b.p.truncated ? x : b), undefined)
    ?? tried[tried.length - 1]
  const P = pick.p
  const QR_TILE = P.QR_TILE
  // Share what is left evenly between the gaps that exist (at most 16 pt each), so a sparse ticket breathes evenly
  // instead of collecting one empty band above the footer.
  // Nothing fits even the most compact arrangement: the gaps give way (down to none) before anything reaches the footer.
  const live = pick.g.map(v => v > 0)
  const nLive = live.filter(Boolean).length || 1
  const gapSum = pick.g.reduce((s, v) => s + v, 0)
  const squeeze = pick.room >= 0 ? 1 : Math.max(0, 1 + pick.room / (gapSum || 1))
  const extra = pick.room >= 0 ? Math.min(16, pick.room / nLive) : 0
  const gaps = pick.g.map((v, i) => (live[i] ? v * squeeze + extra : 0))

  // ══ BACKGROUND · one soft corner glow and a quiet wave ══════════════════════
  for (let r = 240; r >= 60; r -= 12) {
    page.drawEllipse({ x: W + 20, y: H + 30, xScale: r, yScale: r, color: VIOLET, opacity: 0.0075 })
  }
  page.drawSvgPath(`M${W - 170} 0C${W - 120} 40 ${W - 70} 30 ${W - 40} 80C${W - 20} 115 ${W - 10} 140 ${W} 150V0Z`, {
    x: 0, y: H, color: hex('#EDE9FE'), opacity: 0.55, borderWidth: 0,
  })

  // ══ 1 · BRAND BAR — RegisterDesk left, the organizer right, both centred on one line ══
  const HEAD_RULE = hex('#DCD9EE')
  if (mark) {
    page.drawImage(mark, { x: M - 1, y: Y(HEAD_MID + MARK / 2), width: MARK, height: MARK })
    page.drawLine({ start: { x: M + MARK + 5.5, y: Y(HEAD_MID - 11) }, end: { x: M + MARK + 5.5, y: Y(HEAD_MID + 11) }, thickness: 0.75, color: HEAD_RULE })
  }
  write('Register', brandX, HEAD_MID - 0.5, { face: F.bold, size: WORD, color: NAVY })
  write('Desk', brandX + widthOf('Register', F.bold, WORD), HEAD_MID - 0.5, { face: F.bold, size: WORD, color: DESK })
  write('Create. Connect. Celebrate.', brandX, HEAD_MID + 9.5, { face: F.medium, size: TAG, color: INK_SOFT })

  if (org) {
    const right = W - M
    let textRight = right
    if (org.logo) {
      page.drawImage(org.logo, { x: right - org.logoW, y: Y(HEAD_MID + org.logoH / 2), width: org.logoW, height: org.logoH })
      textRight = right - org.logoW - 7.5
    } else if (org.initials) {
      const cx = right - 14
      page.drawCircle({ x: cx, y: Y(HEAD_MID), size: 14, color: WASH, borderColor: WASH_LINE, borderWidth: 0.75 })
      const iw = widthOf(org.initials, F.bold, 10, 0.02)
      write(org.initials, cx - iw / 2, HEAD_MID + 3.6, { face: F.bold, size: 10, color: INDIGO_D, tracking: 0.02 })
      textRight = right - 28 - 7.5
    }
    if (textRight < right) {
      page.drawLine({ start: { x: textRight, y: Y(HEAD_MID - 11) }, end: { x: textRight, y: Y(HEAD_MID + 11) }, thickness: 0.75, color: HEAD_RULE })
      textRight -= 7.5
    }
    // the caption and name, right-aligned and centred as one block on the brand line
    let ty = HEAD_MID - org.blockH / 2 + 6.5 * 0.72
    write('ORGANISED BY', textRight - org.capW, ty, { face: F.semibold, size: 6.5, color: INDIGO, tracking: 0.14 })
    ty += 5 + org.size * 0.74
    org.lines.forEach((line, i) => drawLine(line, textRight - line.width, ty + i * org!.size * 1.18, org!.size, NAVY))
  }

  // ══ 2 · EVENT ═══════════════════════════════════════════════════════════════
  let t = HEADER_BOTTOM + gaps[0]
  {
    const label = 'EVENT TICKET', size = 9, tr = 0.14
    const lw = widthOf(label, F.semibold, size, tr)
    const pw = 14 + 15 + 7 + lw + 16
    const px = (W - pw) / 2
    roundRect(px, t, pw, PILL_H, PILL_H / 2, { fill: WASH, line: WASH_LINE })
    icon(ICON.ticket, px + 14, t + 4, 14, INDIGO_D, 2)
    write(label, px + 14 + 15 + 7, t + 14.7, { face: F.semibold, size, color: INDIGO_D, tracking: tr })
  }
  t += PILL_H + gaps[1]

  // event name, centred
  P.title.lines.forEach((line, i) => {
    drawLine(line, (W - line.width) / 2, t + P.titleSize * 0.78 + i * P.titleLead, P.titleSize, NAVY)
  })
  t += P.title.lines.length ? (P.title.lines.length - 1) * P.titleLead + P.titleSize * 0.78 : 0
  t += 14
  gradient((W - 34) / 2, t, 34, 3.5, 1.75)
  t += 3.5

  // date · time
  if (P.whenRows) {
    t += 14
    const item = (txt: string, ic: string) => ({ txt, ic, w: 16 + widthOf(txt, F.semibold, 11) })
    const parts = [dateText && item(dateText, ICON.calendar), timeText && item(timeText, ICON.clock)].filter(Boolean) as Array<ReturnType<typeof item>>
    const rows = P.whenOneRow ? [parts] : parts.map(p => [p])
    rows.forEach((row, ri) => {
      const total = row.reduce((s, p) => s + p.w, 0) + (row.length - 1) * 21
      let x = (W - total) / 2
      const base = t + 11 + ri * 17
      row.forEach((p, i) => {
        if (i) { page.drawLine({ start: { x: x + 10, y: Y(base + 2) }, end: { x: x + 10, y: Y(base - 10) }, thickness: 0.75, color: hex('#D9D7EA') }); x += 21 }
        icon(p.ic, x, base - 10.5, 12.5, INDIGO)
        write(p.txt, x + 16, base, { face: F.semibold, size: 11, color: NAVY })
        x += p.w
      })
    })
    t += P.whenRows * 17 - 6
  }

  // venue, centred, the pin before its first line
  if (P.venue.lines.length) {
    t += P.whenRows ? 9 : 14
    P.venue.lines.forEach((line, i) => {
      const lead = i === 0 ? 16 : 0
      const x = (W - line.width - lead) / 2
      const base = t + 10.5 + i * 14
      if (i === 0) icon(ICON.pin, x, base - 10.5, 12.5, INDIGO)
      drawLine(line, x + lead, base, 10.5, INK_MID)
    })
    t += P.venue.lines.length * 14 - 3
  }
  t += gaps[2]

  // ══ 3 · THE TICKET CARD ═════════════════════════════════════════════════════
  const cardTop = t
  const cardH = P.cardH
  for (const [dy, o] of [[6, 0.035], [3, 0.04], [1.5, 0.05]] as const) {
    roundRect(CARD_X, cardTop + dy, CARD_W, cardH, 14, { fill: INDIGO, opacity: o })
  }
  roundRect(CARD_X, cardTop, CARD_W, cardH, 14, { fill: hex('#FDFCFF'), line: CARD_LINE })
  // the brand strip along the top edge, following the card's corners
  {
    const y = Y(cardTop + cardH), x = CARD_X, w = CARD_W, h = cardH, r = 14, k = r * 0.5523
    page.pushOperators(pushGraphicsState(),
      moveTo(x + r, y), lineTo(x + w - r, y), appendBezierCurve(x + w - r + k, y, x + w, y + r - k, x + w, y + r),
      lineTo(x + w, y + h - r), appendBezierCurve(x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h),
      lineTo(x + r, y + h), appendBezierCurve(x + r - k, y + h, x, y + h - r + k, x, y + h - r),
      lineTo(x, y + r), appendBezierCurve(x, y + r - k, x + r - k, y, x + r, y), closePath(), clip(), endPath())
    gradient(CARD_X, cardTop, CARD_W, 4.5, 0)
    page.pushOperators(popGraphicsState())
  }

  // perforation
  page.drawLine({
    start: { x: PERF_X, y: Y(cardTop + 22) }, end: { x: PERF_X, y: Y(cardTop + cardH - 18) },
    thickness: 1, color: DASH, dashArray: [3, 3],
  })

  // left column — who, which pass, whether it is valid
  const label = (txt: string, top: number) => write(txt, LEFT_X, top, { face: F.semibold, size: 8, color: INDIGO, tracking: 0.14 })
  // the left column is centred against the QR column, whichever is taller
  let lt = cardTop + 4 + 20 + Math.max(0, (cardH - P.leftH) / 2)
  if (P.name.lines.length) {
    label('ATTENDEE', lt + 8); lt += 8 + 6
    P.name.lines.forEach((line, i) => drawLine(line, LEFT_X, lt + P.a.name * 0.75 + i * P.a.name * 1.15, P.a.name, NAVY))
    lt += (P.name.lines.length - 1) * P.a.name * 1.15 + P.a.name * 0.75 + 16
  }
  if (P.pass.lines.length) {
    label('PASS', lt + 8); lt += 8 + 6
    const pillH = P.pass.lines.length * 13 + 9
    const pillW = Math.min(LEFT_W, Math.max(...P.pass.lines.map(l => l.width)) + 34 + 10)
    roundRect(LEFT_X, lt, pillW, pillH, 8, { fill: hex('#F1EEFF') })
    icon(ICON.users, LEFT_X + 9, lt + pillH / 2 - 6.5, 13, hex('#3B32B0'), 2)
    P.pass.lines.forEach((line, i) => drawLine(line, LEFT_X + 28, lt + 4.5 + 9.5 + i * 13, 10.5, hex('#2E2A8C')))
    lt += pillH + 14
  }
  label('STATUS', lt + 8); lt += 8 + 6
  {
    const size = 9.5, tr = 0.1
    const pw = 8 + 15 + 7 + widthOf(st.label, F.bold, size, tr) + 12
    roundRect(LEFT_X, lt, Math.min(pw, LEFT_W), 23, 11.5, { fill: st.tone.bg, line: st.tone.line })
    page.drawCircle({ x: LEFT_X + 8 + 7.5, y: Y(lt + 11.5), size: 7.5, color: st.tone.fg })
    icon(st.tone.icon, LEFT_X + 8 + 1.5, lt + 11.5 - 6, 12, WHITE, 2.6)
    write(st.label, LEFT_X + 8 + 15 + 7, lt + 15, { face: F.bold, size, color: st.tone.fg, tracking: tr })
  }

  // right column — the QR (never for a voided ticket) and the ticket code
  const colX = PERF_X + 8
  const colW = CARD_X + CARD_W - colX
  const tileX = colX + (colW - QR_TILE) / 2
  const tileTop = cardTop + 4 + 16
  roundRect(tileX, tileTop, QR_TILE, QR_TILE, 11, { fill: WHITE, line: voided ? TONE_STOP.line : hex('#E6E3F6') })
  if (voided) {
    icon(ICON.ban, tileX + QR_TILE / 2 - 11, tileTop + QR_TILE / 2 - 34, 22, TONE_STOP.fg, 2)
    for (const [i, txt] of ['NOT VALID', 'FOR ENTRY'].entries()) {
      write(txt, tileX + (QR_TILE - widthOf(txt, F.bold, 13, 0.06)) / 2, tileTop + QR_TILE / 2 + 8 + i * 17, { face: F.bold, size: 13, color: TONE_STOP.fg, tracking: 0.06 })
    }
  } else {
    // The payload is passed through untouched — check-in scans this.
    const qr = QR_TILE - 2 * QR_PAD
    drawQrCode(page, data.qrValue, { x: tileX + QR_PAD, y: Y(tileTop + QR_PAD + qr), size: qr, color: NAVY })
  }
  {
    let size = 15.5
    while (size > 9 && widthOf(ticketCode, F.bold, size, 0.03) > colW - 12) size -= 0.5
    const codeTop = tileTop + QR_TILE + 21
    write(ticketCode, colX + (colW - widthOf(ticketCode, F.bold, size, 0.03)) / 2, codeTop, { face: F.bold, size, color: voided ? INK_SOFT : NAVY, tracking: 0.03 })
    const cap = 'TICKET CODE'
    write(cap, colX + (colW - widthOf(cap, F.medium, 7.5, 0.18)) / 2, codeTop + 12, { face: F.medium, size: 7.5, color: INK_SOFT, tracking: 0.18 })
  }
  t = cardTop + cardH + gaps[3]

  // ══ 4 · TICKET DETAILS and 5 · PAYMENT DETAILS — one heading style, one row grid ══
  // Deliberately NOT a repeat of the header or the card's big type: the record fields support
  // needs, with an absent value's row left out — never "N/A", never an empty row.
  const rowH = P.a.rowH
  const heading = (txt: string) => {
    write(txt, M, t + 15 * 0.75, { face: F.display, size: 15, color: NAVY })
    t += 15 * 0.75 + 8
    gradient(M, t, 28, 3, 1.5)
    t += 3 + 5
  }
  /** One row: icon and label on the left, the value from VALUE_X; the baseline sits in the row's optical middle. */
  const row = (ic: string, labelText: string, h: number, value: (base: number) => void) => {
    const base = t + rowH / 2 + 3.6
    icon(ic, M, base - 10, 12.5, INK_SOFT, 1.7)
    write(labelText, M + 20, base, { face: F.regular, size: 10, color: INK_SOFT })
    value(base)
    t += h
    page.drawLine({ start: { x: M, y: Y(t) }, end: { x: W - M, y: Y(t) }, thickness: 0.6, color: RULE })
  }
  const fitted = (txt: string, face: Face, max: number, min: number) => {
    let size = max
    while (size > min && widthOf(txt, face, size) > VALUE_W) size -= 0.25
    return size
  }

  if (P.rows.length) {
    heading('Ticket Details')
    for (const r of P.rows) {
      row(r.icon, r.label, r.h, base => {
        // the identifier in Geist Mono — the ticket's one monospace value
        if (r.label === 'Ticket Code') write(ticketCode, VALUE_X, base, { face: F.mono, size: fitted(ticketCode, F.mono, 10.5, 7), color: NAVY })
        if (r.label === 'Pass') P.passRow.lines.forEach((line, i) => drawLine(line, VALUE_X, base + i * 13, 10, NAVY))
        if (r.label === 'Registered On') write(registeredOn, VALUE_X, base, { face: F.medium, size: fitted(registeredOn, F.medium, 10, 7), color: NAVY })
      })
    }
  }
  t += gaps[4]

  if (showPayment && payment) {
    heading('Payment Details')
    row(ICON.status, 'Payment Status', rowH, base => {
      const tone = payment.status.tone, size = 8, tr = 0.1
      const txt = payment.status.label
      const pw = Math.min(VALUE_W, widthOf(txt, F.bold, size, tr) + 18)
      const ph = Math.min(16, rowH - 4)
      roundRect(VALUE_X, base - 3.6 - ph / 2 + 0.3, pw, ph, ph / 2, { fill: tone.bg, line: tone.line })
      write(txt, VALUE_X + 9, base - 0.6, { face: F.bold, size, color: tone.fg, tracking: tr })
    })
    for (const r of payment.rows) {
      row(PAYMENT_ICON[r.label] ?? ICON.file, r.label, rowH, base => {
        const strong = r.label === 'Amount Paid' || r.label === 'Amount Due'
        const face = strong ? F.bold : F.medium
        write(r.value, VALUE_X, base, { face, size: fitted(r.value, face, strong ? 10.5 : 10, 7), color: NAVY })
      })
    }
  }
  t += gaps[5]

  // ══ 5 · CHECK-IN PANEL ══════════════════════════════════════════════════════
  // M2-10 — a ticket that is not valid for entry must not tell anyone to present it at the gate.
  {
    const tone = voided ? { fill: TONE_STOP.bg, line: TONE_STOP.line, ink: TONE_STOP.fg } : { fill: WASH, line: WASH_LINE, ink: INDIGO_D }
    const top = t, h = P.panelH
    roundRect(CARD_X, top, CARD_W, h, 13, { fill: tone.fill, line: tone.line })
    icon(voided ? ICON.ban : ICON.scan, CARD_X + 16, top + h / 2 - 11, 22, tone.ink, 1.9)
    page.drawLine({ start: { x: CARD_X + 50, y: Y(top + 12) }, end: { x: CARD_X + 50, y: Y(top + h - 12) }, thickness: 0.75, color: tone.line })
    const tx = CARD_X + 62
    const msgW = CARD_X + CARD_W - 12 - tx
    const title = voided ? 'NOT VALID FOR ENTRY' : 'Keep this ticket ready'
    const msg = voided ? 'This ticket cannot be used for check-in. Please contact the organizer.' : 'Show this QR code at the event entrance for check-in.'
    write(title, tx, top + 19.5, { face: F.bold, size: voided ? 11 : 12.5, color: tone.ink, ...(voided ? { tracking: 0.06 } : {}) })
    // The message is short and fixed: one line when it fits, else a slightly smaller size.
    let size = 9.5
    while (size > 7 && widthOf(msg, F.regular, size) > msgW) size -= 0.25
    write(msg, tx, top + 34, { face: F.regular, size, color: INK_MID })
  }

  // ══ 6 · FOOTER — anchored to the page bottom, never to the cursor ═══════════
  page.drawSvgPath(`M0 18C90 2 170 2 245 12C310 21 360 18 ${W} 6V66H0Z`, { x: 0, y: 66, color: hex('#F3F1FE'), borderWidth: 0 })
  page.drawSvgPath(`M0 30C110 14 230 28 ${W} 18V66H0Z`, { x: 0, y: 66, color: hex('#ECE8FD'), opacity: 0.6, borderWidth: 0 })
  write('Powered by ', M, H - 31, { face: F.semibold, size: 10, color: NAVY })
  write('RegisterDesk', M + widthOf('Powered by ', F.semibold, 10), H - 31, { face: F.semibold, size: 10, color: INDIGO })
  write('registerdesk.in', M, H - 18, { face: F.regular, size: 9, color: INK_SOFT })
  page.drawLine({ start: { x: W / 2 + 30, y: 14 }, end: { x: W / 2 + 30, y: 40 }, thickness: 0.75, color: hex('#D9D4F7') })
  const tag = 'Create. Connect. Celebrate.'
  write(tag, W - M - widthOf(tag, F.medium, 9), H - 24, { face: F.medium, size: 9, color: INK_SOFT })

  return doc.save()
}
