// Tamil and Devanagari (Hindi, Marathi…) text as vector outlines — SERVER ONLY.
//
// `next/og` lays text out one character at a time, so in these scripts conjuncts come apart and vowel signs land in
// the wrong place. @pdf-lib/fontkit (already a dependency: certificates) applies the font's own shaping rules; the
// resulting glyph outlines go into the image as an SVG path, so nothing is shaped again.
//
// Fonts: Noto Sans Tamil / Noto Sans Devanagari, SIL Open Font License (./fonts/OFL.txt), read from disk — never
// fetched. When they cannot be read the caller gets null and the text is drawn as it was before.

import { promises as fs } from 'fs'
import path from 'path'
import fontkit from '@pdf-lib/fontkit'

type Script = 'tamil' | 'devanagari'
const SCRIPT_RUN = /([஀-௿‌‍]+|[ऀ-ॿ‌‍]+)/u
const scriptOf = (run: string): Script | null =>
  /[஀-௿]/.test(run) ? 'tamil' : /[ऀ-ॿ]/.test(run) ? 'devanagari' : null

export const hasIndicText = (s: string): boolean => scriptOf(s) !== null

interface ShapingFont {
  unitsPerEm: number
  layout(s: string): { glyphs: { path: { toSVG(): string } }[]; positions: { xAdvance: number; xOffset: number; yOffset: number }[] }
}

const cache = new Map<Script, Promise<ShapingFont | null>>()
function fontFor(script: Script): Promise<ShapingFont | null> {
  let f = cache.get(script)
  if (!f) {
    // Literal paths, so the build's file tracing ships the fonts with the function.
    f = (script === 'tamil'
      ? fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansTamil-Regular.ttf'))
      : fs.readFile(path.join(process.cwd(), 'lib/tickets/fonts/NotoSansDevanagari-Regular.ttf'))
    ).then(buf => fontkit.create(new Uint8Array(buf)) as unknown as ShapingFont)
      .catch(err => {
        console.error(`[qr-ticket] ${script} font unavailable — plain text used:`, err)
        cache.delete(script)
        return null
      })
    cache.set(script, f)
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

/** Part of a word: shaped outlines (`d` in font units, y down, baseline at 0), or text the normal renderer draws. */
export type TextRun = { kind: 'text'; text: string } | { kind: 'path'; d: string; em: number; widthEm: number }

/** Words of runs. Null ⇒ nothing to shape, or a font is missing: draw the text normally. */
export async function shapeIndicWords(s: string): Promise<TextRun[][] | null> {
  if (!hasIndicText(s)) return null
  const words: TextRun[][] = []
  for (const word of s.split(/\s+/).filter(Boolean)) {
    const runs: TextRun[] = []
    for (const part of word.split(SCRIPT_RUN).filter(Boolean)) {
      const script = scriptOf(part)
      if (!script) { runs.push({ kind: 'text', text: part }); continue }
      const font = await fontFor(script)
      if (!font) return null
      const { glyphs, positions } = withGeneratorRuntime(() => font.layout(part))
      let x = 0, d = ''
      glyphs.forEach((g, i) => {
        const p = positions[i]
        d += place(g.path.toSVG(), x + p.xOffset, p.yOffset)
        x += p.xAdvance
      })
      runs.push({ kind: 'path', d, em: font.unitsPerEm, widthEm: x / font.unitsPerEm })
    }
    words.push(runs)
  }
  return words
}

/** Move an absolute path (fontkit emits only M L Q C Z) into position and flip it to SVG's y-down axis. */
function place(d: string, dx: number, dy: number): string {
  return d.replace(/([MLQC])([^MLQCZ]*)/g, (_m, op: string, args: string) => {
    const n = (args.match(/-?\d*\.?\d+(?:e-?\d+)?/g) ?? []).map(Number)
    return op + n.map((v, i) => Math.round(i % 2 ? -(v + dy) : v + dx)).join(' ')
  })
}
