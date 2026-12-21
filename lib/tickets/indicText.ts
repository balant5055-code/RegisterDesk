// Text in the Indian scripts and Urdu as vector outlines — SERVER ONLY.
//
// CERT-P4 — Tamil and Devanagari are drawn as they always were, below. Every other script (and text that mixes one of
// them with those two) goes through the certificates' HarfBuzz layout (lib/certificates/scriptText), which fontkit
// cannot replace: it misshapes or throws on ordinary names in those scripts.
//
// `next/og` lays text out one character at a time, so in these scripts conjuncts come apart and vowel signs land in
// the wrong place. @pdf-lib/fontkit (already a dependency: certificates) applies the font's own shaping rules; the
// resulting glyph outlines go into the image as an SVG path, so nothing is shaped again.
//
// Fonts: Noto Sans Tamil / Noto Sans Devanagari (regular and bold), SIL Open Font License (./fonts/OFL.txt), read from
// disk — never fetched. When they cannot be read the caller gets null and the text is drawn as it was before.

import { promises as fs } from 'fs'
import path from 'path'
import fontkit from '@pdf-lib/fontkit'

type Script = 'tamil' | 'devanagari'
const SCRIPT_RUN = /([஀-௿‌‍]+|[ऀ-ॿ‌‍]+)/u
const scriptOf = (run: string): Script | null =>
  /[஀-௿]/.test(run) ? 'tamil' : /[ऀ-ॿ]/.test(run) ? 'devanagari' : null

/** Bengali, Gurmukhi, Gujarati, Odia, Telugu, Kannada, Malayalam, and the Arabic script (Urdu). */
const OTHER_SCRIPT = /[\u0980-\u0B7F\u0C00-\u0D7F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE]/
export const hasRightToLeftText = (s: string): boolean => /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFE]/.test(s)

export const hasIndicText = (s: string): boolean => scriptOf(s) !== null || OTHER_SCRIPT.test(s)

/** The ticket would show blank boxes or wrong letters. The caller sends the text message instead; the reason is kept. */
export class UnsupportedTicketTextError extends Error {
  constructor(readonly characters = '') {
    super('The event or attendee name uses letters the ticket image cannot show')
    this.name = 'UnsupportedTicketTextError'
  }
}

interface ShapingFont {
  unitsPerEm: number
  layout(s: string): { glyphs: { id: number; path: { toSVG(): string } }[]; positions: { xAdvance: number; xOffset: number; yOffset: number }[] }
}

const cache = new Map<string, Promise<ShapingFont | null>>()
function fontFor(script: Script, bold: boolean): Promise<ShapingFont | null> {
  const key = `${script}${bold ? '-bold' : ''}`
  let f = cache.get(key)
  if (!f) {
    // Literal paths, so the build's file tracing ships the fonts with the function.
    f = (script === 'tamil'
      ? (bold ? fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansTamil-Bold.ttf'))
              : fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansTamil-Regular.ttf')))
      : (bold ? fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansDevanagari-Bold.ttf'))
              : fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansDevanagari-Regular.ttf')))
    ).then(buf => fontkit.create(new Uint8Array(buf)) as unknown as ShapingFont)
      .catch(err => {
        console.error(`[qr-ticket] ${script} font unavailable — plain text used:`, err)
        cache.delete(key)
        return null
      })
    cache.set(key, f)
  }
  return f
}

/**
 * fontkit's published build calls one compiled generator through a global `regeneratorRuntime` it does not ship.
 * Supplied only while `fn` runs (layout is synchronous), then removed: nothing else in the process ever sees it.
 */
function withGeneratorRuntime<T>(fn: () => T): T {
  const g = globalThis as { regeneratorRuntime?: unknown }
  if (g.regeneratorRuntime) return fn()
  type Ctx = { prev: number; next: number; done: boolean; stop(): undefined }
  g.regeneratorRuntime = {
    mark: (f: unknown) => f,
    wrap: (body: (c: Ctx) => unknown) => {
      const c: Ctx = { prev: 0, next: 0, done: false, stop() { this.done = true; return undefined } }
      return {
        next() {
          if (c.done) return { done: true, value: undefined }
          const value = body(c)
          return c.done ? { done: true, value: undefined } : { done: false, value }
        },
        [Symbol.iterator]() { return this },
      }
    },
  }
  try { return fn() } finally { delete g.regeneratorRuntime }
}

/**
 * Part of a word: shaped outlines (`d` in font units, y down, baseline at 0), or text the normal renderer draws.
 * `missing`: the font had no glyph for part of it.
 */
export type TextRun = { kind: 'text'; text: string } | { kind: 'path'; d: string; em: number; widthEm: number; missing?: true }

/** Words of runs. Null ⇒ nothing to shape, or a font is missing: draw the text normally. */
export async function shapeIndicWords(s: string, opts: { bold?: boolean } = {}): Promise<TextRun[][] | null> {
  if (!hasIndicText(s)) return null
  if (OTHER_SCRIPT.test(s)) {
    const layout = await layoutOf(s, opts.bold === true)
    return s.split(/\s+/).filter(Boolean).map(word => layout(word).flat())
  }
  const words: TextRun[][] = []
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const runs: TextRun[] = []
    for (const part of word.split(SCRIPT_RUN).filter(Boolean)) {
      const script = scriptOf(part)
      if (!script) { runs.push({ kind: 'text', text: part }); continue }
      const font = await fontFor(script, opts.bold === true)
      if (!font) return null
      const { glyphs, positions } = withGeneratorRuntime(() => font.layout(part))
      let x = 0, d = ''
      glyphs.forEach((g, i) => {
        const p = positions[i]
        d += placeOutline(g.path.toSVG(), x + p.xOffset, p.yOffset)
        x += p.xAdvance
      })
      runs.push({ kind: 'path', d, em: font.unitsPerEm, widthEm: x / font.unitsPerEm, ...(glyphs.some(g => g.id === 0) ? { missing: true as const } : {}) })
    }
    words.push(runs)
  }
  return words
}

/** One line → its words, left to right on the page. Rejects when a font cannot be read or lacks a letter. */
async function layoutOf(text: string, bold: boolean): Promise<(line: string) => TextRun[][]> {
  const { complexTextLayout } = await import('@/lib/certificates/scriptText')
  const layout = await complexTextLayout(text, { bold })
  return line => {
    const words: TextRun[][] = [[]]
    for (const part of layout(line)) {
      if (part.kind === 'space') { words.push([]); continue }
      if (part.kind === 'text') { words[words.length - 1].push(part); continue }
      if (part.missing.length) throw new UnsupportedTicketTextError(part.missing.join(''))
      words[words.length - 1].push({ kind: 'path', d: part.d, em: part.em, widthEm: part.widthEm })
    }
    return words.filter(w => w.length)
  }
}

/**
 * Text with a right-to-left part, broken into lines BEFORE it is put in page order: words placed right to left cannot
 * be wrapped by the renderer, which would put the end of the sentence on the first line.
 * `maxEm`: the width of a line; `wordEm`: the width of a word, spacing included.
 */
export async function shapeRightToLeftLines(s: string, maxEm: number, wordEm: (runs: TextRun[]) => number): Promise<TextRun[][][]> {
  const layout = await layoutOf(s, false)
  const lines: string[][] = [[]]
  let used = 0
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const w = wordEm(layout(word).flat())
    if (used && used + w > maxEm) { lines.push([]); used = 0 }
    lines[lines.length - 1].push(word)
    used += w
  }
  return lines.map(words => layout(words.join(' ')))
}

/** Move an absolute path (fontkit emits only M L Q C Z) into position and flip it to SVG's y-down axis. */
export function placeOutline(d: string, dx: number, dy: number): string {
  return d.replace(/([MLQC])([^MLQCZ]*)/g, (_m, op: string, args: string) => {
    const n = (args.match(/-?\d*\.?\d+(?:e-?\d+)?/g) ?? []).map(Number)
    return op + n.map((v, i) => Math.round(i % 2 ? -(v + dy) : v + dx)).join(' ')
  })
}
