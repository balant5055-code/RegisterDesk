// RD-SEO-8D (2026-11-16, owner-approved) — Phase 8D performance, assets and technical SEO.
//
//   SEO-04 · the canonical logo SVG is optimised (both layers kept, ≤ 2.5 MB), and is no longer preloaded at high priority
//   SEO-08 · event-template heroes are visible in the SERVER HTML (no `opacity:0`), via CSS entrances that need no JS
//   SEO-24 · the homepage stage renders data-armed="0"; unarmed backdrops are display:none (no early download)
//   SEO-25 · video embeds render as a click-to-load facade — no iframe and no video-host URL in the initial HTML
//   SEO-35 · the OG image default is the 285 KB JPEG (<300 KB, WhatsApp-safe); favicon.svg (unused) is gone; dead Swiper CSS removed
//   SEO-36 · the stale Fraunces comment is corrected (the font itself is unchanged and still preloaded)
//   SEO-38 · no X-Powered-By; no robots Host line; the conference lightbox photo has a real alt
//   8C follow-up · a finished or cancelled PRIVATE event is `noindex, nofollow`; public ones keep their rule
//
// Rendered with react-dom/server where behaviour is visible in markup; source-level where it is configuration.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'

// RD-SEO-8F.1 · SEO-12 — the runtime branding override mocked below is NO LONGER read for public URLs; output uses PUBLIC_BASE_URL.
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ baseUrl: 'https://rd.test', platformName: 'RegisterDesk' }) }))
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'

const read = (p: string) => readFileSync(p, 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1').replace(/\{\/\*[\s\S]*?\*\/\}/g, '')

// ═══ SEO-04 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-04 · the logo', () => {
  const svg = read('public/logo/RegisterDesk-Logo.svg')
  it('keeps BOTH layers (embedded PNG + the 254 traced paths), the 1254 viewBox, and drops editor metadata', () => {
    expect(svg).toMatch(/<image\b[^>]*xlink:href="data:image\/png;base64,/)
    expect((svg.match(/<path\b/g) ?? []).length).toBe(254)
    expect(svg).toContain('viewBox="0 0 1254 1254"')
    expect(svg).not.toMatch(/sodipodi|inkscape:/)
    expect(statSync('public/logo/RegisterDesk-Logo.svg').size).toBeLessThan(2_500_000)
  })
  it('the lockup preloads only the light PNG mark; the retired SVG is drawn nowhere', () => {
    // 2026-11-28 rebrand: every tone draws the 57 KB PNG ticket mark, so an above-the-fold
    // lockup simply preloads it. The ~2.4 MB SVG that made this tone-dependent is unreferenced.
    const lockup = code(read('components/marketing/BrandLockup.tsx'))
    expect(lockup).toContain('priority={priority}')
    expect(lockup).not.toContain('RegisterDesk-Logo.svg')
    expect(statSync('public/logo/RegisterDesk-Mark.png').size).toBeLessThan(100_000)
    const sidebar = code(read('components/dashboard/Sidebar.tsx'))
    expect(sidebar).toContain('loading="eager"')
    expect(sidebar).toContain('fetchPriority="low"')
    expect(sidebar).not.toMatch(/\bpriority\b/)
  })
})

// ═══ SEO-08 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-08 · hero entrances need no JavaScript', () => {
  it('HeroIn renders the element visible, with a CSS entrance class and its delay', async () => {
    const { HeroIn } = await import('@/components/event-templates/shared/ui/HeroIn')
    const h1 = renderToStaticMarkup(createElement(HeroIn, { as: 'h1', variant: 'rise', delay: 0.05, className: 'x' }, 'Title'))
    expect(h1).toMatch(/^<h1 class="rd-hero-rise x" style="--rd-hero-delay:50ms">Title<\/h1>$/)
    const row = renderToStaticMarkup(createElement(HeroIn, { delay: 0.18, rise: 24 }, 'Row'))
    expect(row).toContain('class="rd-hero-fade"')
    expect(row).toContain('--rd-hero-rise:24px')
    expect(h1 + row).not.toMatch(/opacity/)
  })
  it('the CSS: rise is transform-only; fade completes on its own; both inert under reduced motion', () => {
    const css = read('app/globals.css')
    const rise = /@keyframes rdHeroRise \{([\s\S]*?)\n\}/.exec(css)![1]
    expect(rise).not.toMatch(/opacity/)
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.rd-hero-rise \{/)
    expect(css).toMatch(/\.rd-hero-fade \{\s*animation: rdHeroFade 520ms [^;]* both;/)
  })
  const HEROES = ['conference/ConferenceHero', 'exhibition/ExhibitionHero', 'workshop/WorkshopHero', 'cultural/CulturalHero',
    'awards/AwardsHero', 'community/CommunityHero', 'shared/hero/EventHeroFramework']
  it('no event hero sets an opacity-0 initial state any more (the interactive Community popover excepted)', () => {
    for (const h of HEROES) {
      const src = code(read(`components/event-templates/${h}.tsx`))
      const hidden = [...src.matchAll(/initial[=:]\s*\{\{?\s*opacity:\s*0/g)]
      // CommunityHero keeps ONE: the share popover inside AnimatePresence, mounted on a click — never in the SSR HTML.
      expect(hidden.length, h).toBe(h === 'community/CommunityHero' ? 1 : 0)
      expect(src, h).toContain('HeroIn')
    }
    expect(code(read('components/event-templates/community/CommunityHero.tsx'))).toMatch(/<AnimatePresence>[\s\S]*initial=\{\{ opacity: 0, y: 6/)
  })
  it('the title and the banner use the transform-only variant; banners that ARE the hero are fetchpriority=high', () => {
    for (const h of ['conference/ConferenceHero', 'exhibition/ExhibitionHero', 'workshop/WorkshopHero', 'cultural/CulturalHero', 'awards/AwardsHero']) {
      expect(code(read(`components/event-templates/${h}.tsx`)), h).toMatch(/<HeroIn as="h1" variant="rise"/)
    }
    for (const h of ['conference/ConferenceHero', 'exhibition/ExhibitionHero', 'workshop/WorkshopHero', 'community/CommunityHero']) {
      expect(read(`components/event-templates/${h}.tsx`), h).toContain('fetchPriority="high"')
    }
  })
})

// ═══ SEO-24 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-24 · the homepage hero downloads only the first photograph', () => {
  it('the stage renders data-armed="0" on the server; every slide after the first is display:none until armed', async () => {
    const { HeroStage } = await import('@/components/discovery/home/HeroStage')
    const { HERO_SLIDES } = await import('@/components/discovery/home/heroSlides')
    const html = renderToStaticMarkup(createElement(HeroStage, { backdrop: null, credits: HERO_SLIDES.map(() => null) }))
    expect(html).toContain('data-armed="0"')
    const css = read('app/globals.css').replace(/\r\n/g, '\n')
    // The ONE "hide until armed" rule: every selector pairs :not([data-armed~='N']) with [data-hero-backdrop='N'] (same N),
    // and the rule's only declaration is display: none — which gives the lazy image no box, so it is never fetched early.
    const rule = /((?:\[data-hero-stage\]:not\(\[data-armed~='\d'\]\) \[data-hero-backdrop='\d'\],?\s*)+)\{ display: none; \}/.exec(css)
    expect(rule, 'SEO-24 hide-until-armed rule present').not.toBeNull()
    const pairs = [...rule![1].matchAll(/:not\(\[data-armed~='(\d)'\]\) \[data-hero-backdrop='(\d)'\]/g)].map(m => [m[1], m[2]])
    for (const [armed, backdrop] of pairs) expect(armed, `selector pairs armed~='${armed}' with backdrop='${backdrop}'`).toBe(backdrop)
    // Every slide after the first is deferred — today indices 1, 2, 3 and 4 (five slides). A slide added to HERO_SLIDES
    // without its CSS deferral line fails here instead of silently loading its photograph on first paint.
    const deferred = pairs.map(([, b]) => Number(b)).sort((a, b) => a - b)
    expect(deferred).toEqual(HERO_SLIDES.map((_, i) => i).slice(1))
    expect(deferred).toEqual([1, 2, 3, 4])
    expect(css).not.toMatch(/data-armed~='0'/)                                  // the first photograph is never hidden
    expect(css).not.toMatch(/data-hero-backdrop='0'\][^{]*\{ display: none; \}/)
  })
  it('the backdrop keeps the first photo priority/eager and the rest lazy (unchanged)', () => {
    const src = code(read('components/discovery/home/HeroBackdrop.tsx'))
    expect(src).toContain('priority={i === 0}')
    expect(src).toContain("loading={i === 0 ? 'eager' : 'lazy'}")
  })
  it('arming happens only from callbacks (no synchronous setState in an effect)', () => {
    const src = code(read('components/discovery/home/HeroStage.tsx'))
    expect(src).toContain('const t = setTimeout(() => arm((index + 1) % COUNT), Math.round(autoplayMs() / 2))')
    expect(src).toMatch(/const next = useCallback\(\(\) => \{ const n = \(index \+ 1\) % COUNT; arm\(n\); setIndex\(n\) \}/)
  })
})

// ═══ SEO-25 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-25 · video embeds load on demand', () => {
  const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
  it('PromoVideoSection and HighlightsSection render a play button, no iframe, no video-host URL', async () => {
    const { PromoVideoSection } = await import('@/components/event-templates/shared/media/PromoVideoSection')
    const { HighlightsSection } = await import('@/components/event-templates/shared/media/HighlightsSection')
    for (const html of [
      renderToStaticMarkup(createElement(PromoVideoSection, { promoVideoUrl: YT })),
      renderToStaticMarkup(createElement(HighlightsSection, { promoVideoUrl: YT, gallery: [] })),
    ]) {
      expect(html).not.toContain('<iframe')
      expect(html).not.toMatch(/youtube|ytimg|vimeo/)
      expect(html).toMatch(/<button type="button" aria-label="Play Event promo video"/)
      expect(html).toContain('padding-bottom:56.25%')                          // the same reserved 16:9 box
    }
  })
  it('the conference and custom film blocks use the facade too; no public iframe autoloads a video', () => {
    expect(code(read('components/event-templates/conference/ConferenceTemplate.tsx'))).toMatch(/<VideoFacade\s+src=\{embedUrl\}/)
    const custom = code(read('components/event-templates/custom/CustomSections.tsx'))
    expect(custom).toMatch(/<VideoFacade\s+src=\{src\}/)
    expect(custom).toContain("vertical ? 'aspect-[9/16]' : 'aspect-video'")
    const facade = code(read('components/event-templates/shared/media/VideoFacade.tsx'))
    expect(facade).toContain('autoplay=1')
    expect(facade).toContain('frame.current?.focus()')
  })
})

// ═══ SEO-35 / SEO-36 ════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-35 · assets', () => {
  // 2026-11-29 — the RD ticket OG artwork is 1200×630, and the old R-monogram PNG is retired (owner decision).
  it('the OG image default is the JPEG: its real 1200×630 declared, under 300 KB; the old PNG is gone', async () => {
    const { SITE } = await import('@/lib/marketing/seo')
    expect(SITE.ogImage).toEqual({ url: '/og-image.jpg', width: 1200, height: 630 })
    const size = statSync('public/og-image.jpg').size
    expect(size).toBeGreaterThan(50_000)
    expect(size).toBeLessThan(300_000)
    const b = readFileSync('public/og-image.jpg')
    expect([b[0], b[1], b[2]]).toEqual([0xff, 0xd8, 0xff])                      // really a JPEG
    expect(existsSync('public/og-image.png')).toBe(false)
  })
  it('favicon.svg is removed and referenced nowhere; the icons in use are intact', () => {
    expect(existsSync('public/favicon/favicon.svg')).toBe(false)
    const layout = read('app/layout.tsx'), manifest = read('public/favicon/site.webmanifest')
    expect(layout + manifest).not.toContain('favicon.svg')
    for (const f of ['favicon-16x16.png', 'favicon-32x32.png', 'apple-touch-icon.png', 'android-chrome-192x192.png', 'android-chrome-512x512.png', 'favicon.ico'])
      expect(existsSync(`public/favicon/${f}`), f).toBe(true)
  })
  it('the dead Swiper CSS is gone; the live hero animations remain', () => {
    const css = code(read('app/globals.css'))
    expect(css).not.toMatch(/\.hero-swiper|\.hero-cin-swiper|\.hero-ext-pagination|\.swiper-|kenBurns|\.ken-burns/)
    expect(css).toContain('@keyframes speedStreak')
    expect(css).toContain('@keyframes rdHeroBackdropDrift')
  })
})

describe('SEO-36 · fonts', () => {
  it('Fraunces is unchanged (normal + italic, opsz, swap) and its comment no longer claims "the hero headline and nowhere else"', () => {
    const layout = read('app/layout.tsx')
    expect(layout).toMatch(/style:\s+\['normal', 'italic'\],\s+axes:\s+\['opsz'\]/)
    expect(layout).not.toContain('It is used by the hero headline and nowhere else')
  })
})

// ═══ SEO-38 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-38 · headers, robots, alt text', () => {
  it('poweredByHeader is false; robots.txt has no Host line', async () => {
    const { default: config } = await import('@/next.config')
    expect(config.poweredByHeader).toBe(false)
    const { default: robots } = await import('@/app/robots')
    const r = await robots()
    expect(r).not.toHaveProperty('host')
    expect(r.sitemap).toBe(`${PUBLIC_BASE_URL}/sitemap.xml`)
  })
  it('the conference lightbox photo has a positional alt; thumbnails stay decorative inside named buttons', () => {
    const src = read('components/event-templates/conference/ConferenceGallery.tsx')
    expect(src).toContain('alt={`Conference photo ${open + 1} of ${images.length}`}')
    expect(src).toContain('aria-label={last ? `View all ${images.length} photos` : `View photo ${i + 1}`}')
  })
})

// ═══ Phase 8C follow-up ═════════════════════════════════════════════════════════════════════════════════════════════

describe('8C follow-up · private events are noindex, nofollow at every lifecycle stage', () => {
  it('visibility × lifecycle', async () => {
    const { eventIndexState, eventRobots, isIndexableLiveEvent } = await import('@/lib/events/eventIndexability')
    const future = { schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' } }
    const past   = { schedule: { startDate: '2020-01-01', timezone: 'Asia/Kolkata' } }
    const cases: [Record<string, unknown>, string, unknown][] = [
      [{ lifecycleStatus: 'published', visibility: 'private', eventDetails: future }, 'private', { index: false, follow: false }],
      [{ lifecycleStatus: 'published', visibility: 'private', eventDetails: past }, 'private', { index: false, follow: false }],
      [{ lifecycleStatus: 'completed', visibility: 'private' }, 'private', { index: false, follow: false }],
      [{ lifecycleStatus: 'cancelled', visibility: 'private' }, 'private', { index: false, follow: false }],
      [{ lifecycleStatus: 'registration_closed', visibility: 'private', eventDetails: future }, 'private', { index: false, follow: false }],
      [{ lifecycleStatus: 'published', visibility: 'public', eventDetails: future }, 'live', undefined],
      [{ lifecycleStatus: 'published', visibility: 'public', eventDetails: past }, 'ended', { index: false, follow: true }],
      [{ lifecycleStatus: 'completed', visibility: 'public' }, 'completed', { index: false, follow: true }],
      [{ lifecycleStatus: 'cancelled', visibility: 'public' }, 'cancelled', { index: false, follow: true }],
      [{ lifecycleStatus: 'draft', visibility: 'private' }, 'not_public', { index: false, follow: true }],
    ]
    for (const [ev, state, robots] of cases) {
      const s = eventIndexState(ev as never)
      expect(s, JSON.stringify(ev)).toBe(state)
      expect(eventRobots(s), JSON.stringify(ev)).toEqual(robots)
    }
    expect(isIndexableLiveEvent({ lifecycleStatus: 'published', visibility: 'private', eventDetails: future } as never)).toBe(false)
  })
})
