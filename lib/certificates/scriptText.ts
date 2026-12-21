// Words in the Indian scripts and Urdu, as vector outlines, in reading order. Server-only.
//
// These scripts cannot be placed letter by letter: vowel signs move and combine, consonants join, and Urdu letters change
// shape with their neighbours and run right to left. HarfBuzz (harfbuzzjs, MIT) applies each font's own rules.
// @pdf-lib/fontkit does not do this safely: it throws on, or misshapes, ordinary Telugu, Kannada, Malayalam, Bengali
// and Punjabi names. The order of mixed right-to-left and left-to-right text follows the Unicode algorithm (bidi-js, MIT).
//
// Fonts: Noto, regular and bold, SIL Open Font License 1.1 (./fonts/OFL-Noto.txt and lib/tickets/fonts/OFL.txt). Read from disk, never fetched.

import { promises as fs } from 'fs'
import path from 'path'
import bidiFactory from 'bidi-js'
import type { Font } from 'harfbuzzjs'
import { placeOutline } from '@/lib/tickets/indicText'

/** ISO 15924 codes, as HarfBuzz takes them. Devanagari covers Hindi and Marathi; Arab covers Urdu; Guru is Punjabi. */
export type ComplexScript = 'Deva' | 'Beng' | 'Guru' | 'Gujr' | 'Orya' | 'Taml' | 'Telu' | 'Knda' | 'Mlym' | 'Arab'

const RANGES: [number, number, ComplexScript][] = [
  [0x0900, 0x097F, 'Deva'], [0x0980, 0x09FF, 'Beng'], [0x0A00, 0x0A7F, 'Guru'], [0x0A80, 0x0AFF, 'Gujr'], [0x0B00, 0x0B7F, 'Orya'],
  [0x0B80, 0x0BFF, 'Taml'], [0x0C00, 0x0C7F, 'Telu'], [0x0C80, 0x0CFF, 'Knda'], [0x0D00, 0x0D7F, 'Mlym'],
  [0x0600, 0x06FF, 'Arab'], [0x0750, 0x077F, 'Arab'], [0x08A0, 0x08FF, 'Arab'], [0xFB50, 0xFDFF, 'Arab'], [0xFE70, 0xFEFE, 'Arab'],
]
export function complexScriptOf(ch: string): ComplexScript | null {
  const c = ch.codePointAt(0)!
  return c < 0x0600 ? null : RANGES.find(([from, to]) => c >= from && c <= to)?.[2] ?? null
}
export const hasComplexText = (s: string): boolean => [...s].some(ch => complexScriptOf(ch) !== null)
export const hasRightToLeft = (s: string): boolean => [...s].some(ch => complexScriptOf(ch) === 'Arab')

/** Zero-width joiner / non-joiner: they shape these scripts and mean nothing elsewhere. */
export const isJoiner = (ch: string): boolean => ch === '\u200C' || ch === '\u200D'
/** Direction isolates. Not printed: they keep a filled-in value from reordering the words around it. */
export const isIsolate = (ch: string): boolean => ch >= '\u2066' && ch <= '\u2069'
export const isolated = (s: string): string => (s ? `\u2068${[...s].filter(ch => !isIsolate(ch)).join('')}\u2069` : s)

// ─── Fonts ────────────────────────────────────────────────────────────────────────────────────

// Literal paths, so the build's file tracing ships each font with the functions that render certificates.
const FILES: Record<ComplexScript, [regular: () => Promise<Buffer>, bold: () => Promise<Buffer>]> = {
  Deva: [() => fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansDevanagari-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansDevanagari-Bold.ttf'))],
  Taml: [() => fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansTamil-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansTamil-Bold.ttf'))],
  Beng: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansBengali-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansBengali-Bold.ttf'))],
  Guru: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansGurmukhi-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansGurmukhi-Bold.ttf'))],
  Gujr: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansGujarati-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansGujarati-Bold.ttf'))],
  Orya: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansOriya-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansOriya-Bold.ttf'))],
  Telu: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansTelugu-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansTelugu-Bold.ttf'))],
  Knda: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansKannada-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansKannada-Bold.ttf'))],
  Mlym: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansMalayalam-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoSansMalayalam-Bold.ttf'))],
  Arab: [() => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoNaskhArabic-Regular.ttf')),
         () => fs.readFile(path.join(process.cwd(), 'lib/certificates/fonts/NotoNaskhArabic-Bold.ttf'))],
}

type HarfBuzz = typeof import('harfbuzzjs')
interface Face { hb: HarfBuzz; font: Font; em: number }
const faces = new Map<string, Promise<Face>>()

function faceFor(script: ComplexScript, bold: boolean): Promise<Face> {
  const key = `${script}:${bold}`
  let f = faces.get(key)
  if (!f) {
    f = Promise.all([import('harfbuzzjs'), FILES[script][bold ? 1 : 0]()]).then(([hb, buf]) => {
      const face = new hb.Face(new hb.Blob(new Uint8Array(buf).buffer))
      return { hb, font: new hb.Font(face), em: face.upem }
    }).catch(err => { faces.delete(key); throw err })
    faces.set(key, f)
  }
  return f
}

// ─── Laying out a line ────────────────────────────────────────────────────────────────────────

/** One thing to draw, left to right. `d`: outlines in font units, y down, baseline at 0. */
export type LinePart =
  | { kind: 'space' }
  | { kind: 'text'; text: string }
  | { kind: 'path'; d: string; em: number; widthEm: number; missing: string[] }

interface Piece { text: string; level: number; script: ComplexScript | null; space?: true }

const bidi = bidiFactory()

/** The template's own first letter decides. A text of filled-in values only reads right to left when all its letters are Urdu. */
function baseDirection(text: string): 'ltr' | 'rtl' {
  const letters = (s: string) => [...s].filter(ch => /\p{L}/u.test(ch)).map(ch => complexScriptOf(ch) === 'Arab')
  const own = letters(text.replace(/\u2068[^\u2069]*\u2069?/g, ''))
  return (own.length ? own[0] : letters(text).every(Boolean)) ? 'rtl' : 'ltr'
}

/** A filled-in value wrapped over several lines stays one value on each of them. */
export function isolateLines(lines: string[]): string[] {
  let open = false
  return lines.map(line => {
    const start = open ? '\u2068' : ''
    for (const ch of line) if (isIsolate(ch)) open = ch !== '\u2069'
    return start + line + (open ? '\u2069' : '')
  })
}

/** A line as pieces of one script and one direction, in the order they are typed. */
function piecesOf(line: string, levels: Uint8Array | null): Piece[] {
  const out: Piece[] = []
  let at = 0
  for (const ch of line) {
    const level = levels?.[at] ?? 0
    at += ch.length
    const last = out[out.length - 1]
    if (isIsolate(ch)) continue
    if (/\s/.test(ch)) { if (last && !last.space) out.push({ text: ' ', level, script: null, space: true }); continue }
    if (isJoiner(ch)) { if (last?.script) last.text += ch; continue }   // joins letters of these scripts only
    const script = complexScriptOf(ch)
    if (last && !last.space && last.script === script && last.level === level) last.text += ch
    else out.push({ text: ch, level, script })
  }
  if (out[out.length - 1]?.space) out.pop()
  return out
}

/** Typed order → left-to-right order on the page (Unicode rule L2). */
function inVisualOrder(pieces: Piece[]): Piece[] {
  const out = [...pieces]
  for (let level = Math.max(0, ...out.map(p => p.level)); level > 0; level--) {
    for (let i = 0; i < out.length; i++) {
      let j = i
      while (j < out.length && out[j].level >= level) j++
      if (j > i) { out.splice(i, j - i, ...out.slice(i, j).reverse()); i = j }
    }
  }
  return out
}

/** Lays out lines of `text`. Rejects when a font it needs cannot be read. */
export async function complexTextLayout(text: string, opts: { bold?: boolean }): Promise<(line: string) => LinePart[]> {
  const scripts = [...new Set([...text].map(complexScriptOf))].filter(s => s !== null)
  const loaded  = new Map(await Promise.all(scripts.map(async s => [s, await faceFor(s, opts.bold === true)] as const)))
  const base    = hasRightToLeft(text) ? baseDirection(text) : null
  const shaped  = new Map<string, LinePart>()
  const lines   = new Map<string, LinePart[]>()

  function shape(p: Piece, script: ComplexScript): LinePart {
    const rtl = p.level % 2 === 1
    const key = `${script}:${rtl}:${p.text}`
    const done = shaped.get(key)
    if (done) return done
    const { hb, font, em } = loaded.get(script)!
    const buffer = new hb.Buffer()
    buffer.addText(p.text)
    buffer.setDirection(rtl ? hb.Direction.RTL : hb.Direction.LTR)
    buffer.setScript(script)
    buffer.setLanguage(script === 'Arab' ? 'ur' : 'en')   // Urdu has its own forms of some digits
    hb.shape(font, buffer)
    const positions = buffer.getGlyphPositions()
    const missing: string[] = []
    let x = 0, d = ''
    buffer.getGlyphInfos().forEach((g, i) => {
      const at = positions[i]
      if (g.codepoint === 0) missing.push(String.fromCodePoint(p.text.codePointAt(g.cluster)!))   // no glyph for this character
      else {
        d += placeOutline(font.glyphToPath(g.codepoint), x + at.xOffset, at.yOffset)
        x += at.xAdvance
      }
    })
    const part: LinePart = { kind: 'path', d, em, widthEm: x / em, missing }
    shaped.set(key, part)
    return part
  }

  return line => {
    let parts = lines.get(line)
    if (!parts) {
      const levels = base ? bidi.getEmbeddingLevels(line, base).levels : null
      parts = inVisualOrder(piecesOf(line, levels)).map((p): LinePart => {
        if (p.space)  return { kind: 'space' }
        if (p.script) return shape(p, p.script)
        // Punctuation inside right-to-left text: back to front, with brackets mirrored.
        return { kind: 'text', text: p.level % 2 ? [...p.text].reverse().map(ch => bidi.getMirroredCharacter(ch) ?? ch).join('') : p.text }
      })
      lines.set(line, parts)
    }
    return parts
  }
}
