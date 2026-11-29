// RD-PREPROD · the web app manifest and /favicon.ico.
//
// The manifest had lost start_url, scope and description, and its icons were maskable-only (a
// maskable icon is cropped to a circle/squircle, so it is the wrong artwork wherever an `any`
// icon is wanted). /favicon.ico 404'd because app/favicon.ico — the file Next emits it from —
// was deleted with the old homepage; it now carries the CURRENT artwork from public/favicon.
import { describe, it, expect } from 'vitest'
import { readFileSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'

const manifest = JSON.parse(readFileSync('public/favicon/site.webmanifest', 'utf8')) as {
  name: string; description?: string; start_url?: string; scope?: string; display?: string
  theme_color?: string; background_color?: string
  icons: { src: string; sizes: string; type: string; purpose?: string }[]
}

describe('site.webmanifest', () => {
  it('declares start_url, scope and a description', () => {
    expect(manifest.start_url).toBe('/')
    expect(manifest.scope).toBe('/')
    expect((manifest.description ?? '').length).toBeGreaterThan(10)
  })

  // 2026-11-29 (RD ticket rebrand) — supersedes "an `any` AND a `maskable` icon": the approved
  // android-chrome icons fill their canvas edge to edge, so declared `maskable` they would have their
  // corners cropped. Each size is `any`, and every src must be a real file — the generator's output
  // pointed at /android-chrome-*.png at the site ROOT, which 404'd.
  it('has an `any` icon at 192 and 512, each pointing at a real file of that size', () => {
    for (const size of ['192x192', '512x512']) {
      const icon = manifest.icons.find(i => i.sizes === size && (i.purpose ?? 'any').split(' ').includes('any'))
      expect(icon, size).toBeTruthy()
      expect(icon!.src.startsWith('/favicon/'), icon!.src).toBe(true)
      expect(existsSync(`public${icon!.src}`), icon!.src).toBe(true)
      const png = readFileSync(`public${icon!.src}`)
      expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(size)
    }
    for (const icon of manifest.icons) expect(existsSync(`public${icon.src}`), icon.src).toBe(true)
  })

  it('names the app (the generator left name and short_name empty)', () => {
    expect(manifest.name).toBe('RegisterDesk')
    expect((manifest as { short_name?: string }).short_name).toBe('RegisterDesk')
  })

  // RD-SEO-8E · SEO-34 — supersedes "keeps the current theme": theme_color is now the brand action colour, the SAME
  // value app/layout declares as <meta name="theme-color"> (#4F46E5 = --action). White disagreed with every page.
  it('uses the brand theme colour the pages declare, a white background and standalone display', () => {
    expect(manifest.theme_color).toBe('#4F46E5')
    expect(readFileSync('app/layout.tsx', 'utf8')).toContain("themeColor: '#4F46E5'")
    expect(manifest.background_color).toBe('#ffffff')
    expect(manifest.display).toBe('standalone')
  })
})

describe('/favicon.ico', () => {
  it('app/favicon.ico exists and is the CURRENT artwork (public/favicon/favicon.ico)', () => {
    const md5 = (p: string) => createHash('md5').update(readFileSync(p)).digest('hex')
    expect(existsSync('app/favicon.ico')).toBe(true)
    expect(md5('app/favicon.ico')).toBe(md5('public/favicon/favicon.ico'))
  })
})
