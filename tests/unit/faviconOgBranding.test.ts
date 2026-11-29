// RD-BRAND-ICONS (2026-11-29) — the favicon / app-icon / Open Graph set for the RD ticket rebrand.
//
// ═══ THE BUG ═════════════════════════════════════════════════════════════════
// The new icon set replaced public/favicon, but the metadata still pointed at the RETIRED files:
//   • app/layout.tsx declared ONLY /favicon/favicon-96x96.png — deleted, so the one PNG <link> 404'd and
//     browsers kept showing whatever icon they had cached (the old R monogram);
//   • app/favicon.ico (the file /favicon.ico is emitted from) was not the approved favicon.ico;
//   • site.webmanifest pointed at /android-chrome-*.png at the site ROOT (404) with an empty name;
//   • the OG image is now 1200×630 but was still declared 1731×909 (the old artwork's size), and the
//     release candidate still carried the old R-monogram og-image.jpg / og-image.png.
// Every check below reads the real files, so a renamed or missing asset fails here, not in a browser.

import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { buildMetadata, SITE } from '@/lib/marketing/seo'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'

const read = (p: string) => readFileSync(p, 'utf8')
/** Source with // and * comment lines removed — comments may name retired files, code may not. */
const code = (p: string) => read(p).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
const pngSize = (p: string) => { const b = readFileSync(p); return `${b.readUInt32BE(16)}x${b.readUInt32BE(20)}` }
function jpegSize(p: string): string {
  const b = readFileSync(p)
  for (let i = 2; i < b.length - 9;) {
    if (b[i] !== 0xff) { i++; continue }
    const m = b[i + 1]
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return `${b.readUInt16BE(i + 7)}x${b.readUInt16BE(i + 5)}`
    i += 2 + b.readUInt16BE(i + 2)
  }
  return 'unknown'
}
function icoSizes(p: string): number[] {
  const b = readFileSync(p)
  return Array.from({ length: b.readUInt16LE(4) }, (_, i) => b[6 + i * 16] || 256)
}

const layout   = code('app/layout.tsx')
const manifest = JSON.parse(read('public/favicon/site.webmanifest')) as { name: string; icons: { src: string; sizes: string }[] }

const RETIRED = ['favicon-96x96.png', 'web-app-manifest-192x192.png', 'web-app-manifest-512x512.png', 'og-image.png', 'RegisterDesk-Logo.svg']

describe('1 · favicon metadata', () => {
  it('declares the 16×16 and 32×32 PNGs, each a real file of that size', () => {
    for (const s of ['16x16', '32x32']) {
      expect(layout).toContain(`url: '/favicon/favicon-${s}.png', sizes: '${s}', type: 'image/png'`)
      expect(pngSize(`public/favicon/favicon-${s}.png`)).toBe(s)
    }
  })
  it('/favicon.ico comes from app/favicon.ico, a byte copy of the approved public/favicon/favicon.ico (16/32/48)', () => {
    expect(readFileSync('app/favicon.ico').equals(readFileSync('public/favicon/favicon.ico'))).toBe(true)
    expect(icoSizes('app/favicon.ico')).toEqual([16, 32, 48])
    expect(layout).not.toContain("'/favicon.ico'")                 // the file convention emits it; never twice
  })
})

describe('2 · Apple and Android icons', () => {
  it('the apple-touch icon is declared and is 180×180', () => {
    expect(layout).toContain("apple: '/favicon/apple-touch-icon.png'")
    expect(pngSize('public/favicon/apple-touch-icon.png')).toBe('180x180')
  })
  it('the Android icons are 192×192 and 512×512', () => {
    expect(pngSize('public/favicon/android-chrome-192x192.png')).toBe('192x192')
    expect(pngSize('public/favicon/android-chrome-512x512.png')).toBe('512x512')
  })
})

describe('3 · web manifest', () => {
  it('is linked from the root layout and every icon it lists exists at the declared size', () => {
    expect(layout).toContain("manifest: '/favicon/site.webmanifest'")
    expect(manifest.name).toBe('RegisterDesk')
    expect(manifest.icons.map(i => i.src).sort()).toEqual(['/favicon/android-chrome-192x192.png', '/favicon/android-chrome-512x512.png'])
    for (const i of manifest.icons) expect(pngSize(`public${i.src}`), i.src).toBe(i.sizes)
  })
})

describe('4 · Open Graph image', () => {
  it('is /og-image.jpg, declared at the size the served file really has', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.branding.ogImageUrl).toBe('/og-image.jpg')
    expect(SITE.ogImage).toEqual({ url: '/og-image.jpg', width: 1200, height: 630 })
    expect(jpegSize('public/og-image.jpg')).toBe(`${SITE.ogImage.width}x${SITE.ogImage.height}`)
    expect(statSync('public/og-image.jpg').size).toBeLessThan(300_000)   // WhatsApp drops larger previews
  })
  it('a page built with buildMetadata declares it, with those dimensions', () => {
    const m = buildMetadata({ title: 'T', description: 'D', path: '/x' })
    expect(m.openGraph?.images).toEqual([{ url: '/og-image.jpg', width: 1200, height: 630 }])
  })
  it('the root layout declares the same image for every page without its own', () => {
    expect(layout).toContain('url: SITE.ogImage.url')
    expect(layout).toContain('width: SITE.ogImage.width')
  })
})

describe('5 · Twitter card', () => {
  it('is a large-image card on the same OG image, at root and per page', () => {
    const m = buildMetadata({ title: 'T', description: 'D', path: '/x' })
    expect(m.twitter).toMatchObject({ card: 'summary_large_image', images: ['/og-image.jpg'] })
    expect(layout).toMatch(/twitter:\s*\{[\s\S]*?card: 'summary_large_image'[\s\S]*?images: \[SITE\.ogImage\.url\]/)
  })
})

describe('6 · nothing active references a retired asset', () => {
  it('the retired files are gone from public/', () => {
    for (const f of RETIRED.filter(f => f !== 'RegisterDesk-Logo.svg'))
      expect(existsSync(join('public', f.startsWith('og-') ? f : `favicon/${f}`)), f).toBe(false)
  })
  it('no metadata source names one', () => {
    const sources = [layout, code('lib/marketing/seo.ts'), code('lib/config/businessConfig.ts'), read('public/favicon/site.webmanifest')]
    for (const f of RETIRED) for (const s of sources) expect(s).not.toContain(f)
  })
})

describe('7 · nested metadata cannot override the approved icons', () => {
  const files: string[] = []
  const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name)
    if (e.isDirectory()) walk(p)
    else files.push(p.split('\\').join('/'))
  } }
  walk('app')

  it('no layout or page other than the root declares icons or a manifest', () => {
    const offenders = files
      .filter(f => /\/(layout|page)\.tsx?$/.test(f) && f !== 'app/layout.tsx')
      .filter(f => /^\s*(icons|manifest)\s*:/m.test(code(f)))
    expect(offenders).toEqual([])
  })
  it('no metadata-route file (icon, apple-icon, opengraph-image, twitter-image, manifest) shadows them', () => {
    expect(files.filter(f => /\/(icon|apple-icon|opengraph-image|twitter-image|manifest)\.[a-z]+$/.test(f))).toEqual([])
    expect(files.filter(f => f.endsWith('favicon.ico'))).toEqual(['app/favicon.ico'])
  })
})

describe('8 · every declared asset is a real, non-empty static file', () => {
  it('each URL the metadata hands a browser resolves inside public/ (or app/favicon.ico)', () => {
    const urls = [
      '/favicon/favicon-16x16.png', '/favicon/favicon-32x32.png', '/favicon/apple-touch-icon.png',
      '/favicon/site.webmanifest', SITE.ogImage.url, ...manifest.icons.map(i => i.src),
    ]
    for (const u of urls) expect(statSync(`public${u}`).size, u).toBeGreaterThan(200)
    expect(statSync('app/favicon.ico').size).toBeGreaterThan(200)
  })
})
