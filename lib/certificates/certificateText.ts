// Certificate text in every supported script. Server-only.
//
// Two ways of drawing, chosen per text element:
//   • Latin, Greek and Cyrillic — real PDF text. The design's own standard font when it has every character; otherwise
//     the bundled Liberation family, whose letter widths match Helvetica / Times / Courier, so the design keeps its look.
//   • The Indian scripts and Urdu — the letters are shaped by the font's own rules and drawn as outlines (scriptText.ts).
//     pdf-lib places one glyph after another and ignores mark positions, which breaks these scripts.
//
// Nothing is dropped silently. A character no bundled font can draw is reported (CertificateTextError) and the caller
// refuses the certificate. Two exceptions keep existing designs working: emoji and symbols outside the participant's name
// are left out as they always were, and `lenient` reproduces a certificate issued before this check existed.

import { promises as fs } from 'fs'
import path from 'path'
import fontkit from '@pdf-lib/fontkit'
import { degrees, type Color, type PDFDocument, type PDFFont, type PDFPage } from 'pdf-lib'
import { complexScriptOf, complexTextLayout, hasComplexText, isIsolate, isJoiner, type LinePart } from './scriptText'
import type { FontSet, FontStyle } from './fonts'
import type { FontFamily } from './types'

const SUPPORTED = 'English and other Latin letters, Greek, Cyrillic, Hindi, Marathi, Tamil, Telugu, Kannada, Malayalam, Bengali, Gujarati, Punjabi, Odia or Urdu'

/** The message reaches the organizer. It names the characters, never the whole name (it may be logged). */
export class CertificateTextError extends Error {
  constructor(public readonly field: 'participantName' | 'other', public readonly characters: string[]) {
    const shown = characters.slice(0, 8).join(' ')
    super(field === 'participantName'
      ? `The participant’s name contains characters that cannot be printed on a certificate (${shown}). Names can use ${SUPPORTED}.`
      : `The certificate text contains characters that cannot be printed (${shown}). Use ${SUPPORTED}.`)
    this.name = 'CertificateTextError'
  }
}

/** The bundled fonts could not be read: a deployment fault, not something about the participant. */
export class CertificateFontUnavailableError extends Error {
  constructor() {
    super('The fonts needed for this certificate could not be loaded. Please try again.')
    this.name = 'CertificateFontUnavailableError'
  }
}

// ─── Bundled Latin / Greek / Cyrillic fonts (SIL OFL 1.1 — ./fonts/OFL.txt) ───────────────────────────────────

type Style = 'Regular' | 'Bold' | 'Italic' | 'BoldItalic'
const styleOf = (s: FontStyle): Style => (s.bold ? (s.italic ? 'BoldItalic' : 'Bold') : s.italic ? 'Italic' : 'Regular')

// Literal paths, so the build's file tracing ships each font with the functions that render certificates.
const FONT_FILES: Record<FontFamily, Record<Style, () => Promise<Buffer>>> = {
  helvetica: {
    Regular:    () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSans-Regular.ttf')),
    Bold:       () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSans-Bold.ttf')),
    Italic:     () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSans-Italic.ttf')),
    BoldItalic: () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSans-BoldItalic.ttf')),
  },
  times: {
    Regular:    () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSerif-Regular.ttf')),
    Bold:       () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSerif-Bold.ttf')),
    Italic:     () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSerif-Italic.ttf')),
    BoldItalic: () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationSerif-BoldItalic.ttf')),
  },
  courier: {
    Regular:    () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationMono-Regular.ttf')),
    Bold:       () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationMono-Bold.ttf')),
    Italic:     () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationMono-Italic.ttf')),
    BoldItalic: () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/LiberationMono-BoldItalic.ttf')),
  },
}

interface BundledFont { bytes: Uint8Array; has(codePoint: number): boolean }
const bundled = new Map<string, Promise<BundledFont>>()

function bundledFont(family: FontFamily, style: Style): Promise<BundledFont> {
  const key = `${family}:${style}`
  let f = bundled.get(key)
  if (!f) {
    f = FONT_FILES[family][style]().then(buf => {
      const bytes = new Uint8Array(buf)
      const face  = fontkit.create(bytes) as unknown as { hasGlyphForCodePoint(cp: number): boolean }
      return { bytes, has: (cp: number) => face.hasGlyphForCodePoint(cp) }
    }).catch(() => { bundled.delete(key); throw new CertificateFontUnavailableError() })
    bundled.set(key, f)
  }
  return f
}

// ─── Which characters go where ────────────────────────────────────────────────────────────────────

/** Windows-1252, the character set of the PDF standard fonts. */
const CP1252_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'
const inStandardFont = (ch: string): boolean => {
  const c = ch.codePointAt(0)!
  return (c >= 0x20 && c <= 0x7E) || (c >= 0xA0 && c <= 0xFF) || CP1252_EXTRA.includes(ch)
}
/** Invisible formatting characters that carry no letter: removing them loses nothing. */
const isInvisible = (ch: string): boolean => {
  const c = ch.codePointAt(0)!
  return (c < 0x20 && c !== 0x0A) || (c >= 0x7F && c < 0xA0) || c === 0xAD || c === 0x061C || c === 0x200B || c === 0x200E || c === 0x200F
    || (c >= 0x2028 && c <= 0x202E) || (c >= 0x2060 && c <= 0x2064) || c === 0xFEFF
}

/** Scripts the Liberation fonts may draw. Hebrew has glyphs there too, but runs right to left, which is not laid out. */
const SIMPLE_SCRIPT = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Common}\p{Script=Inherited}]$/u
/** Symbols that decorate text and are not letters or digits. */
const DECORATION = /^[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\p{Variation_Selector}\p{So}\p{Sk}\p{Me}]$/u

/** One spelling per letter, no control characters, tabs as spaces. Newlines stay. */
export function normalizeText(s: string): string {
  return [...s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ')].filter(ch => !isInvisible(ch)).join('').normalize('NFC')
}

async function undrawable(text: string, family: FontFamily, style: FontStyle): Promise<string[]> {
  const out = new Set<string>()
  const complex = hasComplexText(text)
  let font: BundledFont | null = null
  for (const ch of text) {
    if (ch === '\n' || inStandardFont(ch) || isIsolate(ch) || complexScriptOf(ch)) continue
    if (isJoiner(ch) && complex) continue
    if (SIMPLE_SCRIPT.test(ch) && !DECORATION.test(ch)) {
      font ??= await bundledFont(family, styleOf(style))
      if (font.has(ch.codePointAt(0)!)) continue
    }
    out.add(ch)
  }
  return [...out]
}

// ─── Prepared text ────────────────────────────────────────────────────────────────────────────

export interface DrawOptions { x: number; y: number; size: number; color: Color; opacity: number; rotateDeg: number }

export interface PreparedText {
  /** What is drawn. Empty ⇒ nothing to draw. */
  text: string
  measure(line: string, size: number): number
  draw(page: PDFPage, line: string, o: DrawOptions): void
}

export interface PrepareArgs {
  family: FontFamily
  style:  FontStyle
  text:   string
  /** The participant's name, when this text shows it: every one of its characters must be drawn. */
  name?:  string | null
  /** Reproduce a certificate from before this check: leave out what cannot be drawn. */
  lenient?: boolean
}

export interface CertificateFonts { prepare(args: PrepareArgs): Promise<PreparedText> }

/** The fonts of ONE PDF document: each bundled font is embedded once, with only the letters used. */
export function buildCertificateFonts(doc: PDFDocument, standard: FontSet): CertificateFonts {
  const embedded = new Map<string, PDFFont>()

  async function latinFont(family: FontFamily, style: FontStyle, text: string): Promise<PDFFont> {
    if ([...text].every(ch => ch === '\n' || inStandardFont(ch))) return (await standard.pick(family, style, '')).font
    const key = `${family}:${styleOf(style)}`
    const cached = embedded.get(key)
    if (cached) return cached
    const font = await doc.embedFont((await bundledFont(family, styleOf(style))).bytes, { subset: true })
    embedded.set(key, font)
    return font
  }

  return {
    async prepare({ family, style, text: raw, name, lenient }) {
      let text = normalizeText(raw)
      const inName = (s: string) => !!name && normalizeText(name).includes(s)

      const bad = await undrawable(text, family, style)
      if (bad.length) {
        if (!lenient) {
          const nameChars = bad.filter(inName)
          if (nameChars.length) throw new CertificateTextError('participantName', nameChars)
          const letters = bad.filter(ch => !DECORATION.test(ch) && !isJoiner(ch))
          if (letters.length) throw new CertificateTextError('other', letters)
        }
        const drop = new Set(bad)
        text = [...text].filter(ch => !drop.has(ch)).join('')
      }

      const complex = hasComplexText(text)
      if (!complex) text = [...text].filter(ch => !isIsolate(ch)).join('')
      // What the outlines do not cover: spaces, digits and any Latin words beside the shaped ones.
      const font = await latinFont(family, style, complex ? [...text].filter(ch => !complexScriptOf(ch) && !isJoiner(ch) && !isIsolate(ch)).join('') : text)

      if (!complex) {
        return {
          text,
          measure: (line, size) => font.widthOfTextAtSize(line, size),
          draw: (page, line, o) => page.drawText(line, {
            x: o.x, y: o.y, size: o.size, font, color: o.color, opacity: o.opacity, rotate: degrees(o.rotateDeg),
          }),
        }
      }

      const layout = await complexTextLayout(text, { bold: style.bold }).catch(() => { throw new CertificateFontUnavailableError() })
      // A letter its script's font does not have. (A certificate from before this check: drawn without it.)
      const missing = text.split('\n').flatMap(layout).flatMap(p => (p.kind === 'path' ? p.missing : []))
      if (missing.length && !lenient) throw new CertificateTextError(missing.some(inName) ? 'participantName' : 'other', [...new Set(missing)])

      const width = (p: LinePart, size: number) =>
        p.kind === 'path' ? p.widthEm * size : font.widthOfTextAtSize(p.kind === 'space' ? ' ' : p.text, size)
      return {
        text,
        measure: (line, size) => layout(line).reduce((sum, p) => sum + width(p, size), 0),
        draw: (page, line, o) => {
          const rad = o.rotateDeg * Math.PI / 180
          let dx = 0
          for (const p of layout(line)) {
            const at = { x: o.x + dx * Math.cos(rad), y: o.y + dx * Math.sin(rad), color: o.color, opacity: o.opacity, rotate: degrees(o.rotateDeg) }
            if (p.kind === 'path') page.drawSvgPath(p.d, { ...at, scale: o.size / p.em })
            else if (p.kind === 'text') page.drawText(p.text, { ...at, size: o.size, font })
            dx += width(p, o.size)
          }
        },
      }
    },
  }
}
