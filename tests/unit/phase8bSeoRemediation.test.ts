// RD-SEO-8B (2026-11-16, owner-approved) — Phase 8B crawlability, indexing & navigation.
//
//   SEO-03 · the six commercial pages: a footer Platform line + contextual links on /, /pricing and /about, all in the
//            server-rendered HTML (no dropdown, no JavaScript), descriptive anchors, Solutions intact
//   SEO-10 · robots.txt no longer blocks pages that rely on noindex; /dashboard, /admin, /api/ stay disallowed
//   SEO-11 · X-Robots-Tag: noindex on /dashboard, /dashboard/*, /admin, /admin/* — and on nothing public
//   SEO-13 · speak / sponsor: branded, state-accurate title + description, own canonical, OG + Twitter
//   SEO-14 · /events with any query string is never redirected; /admin's redirect is unchanged
//   SEO-15 · campaigns: active+public indexable; paused / ended / unknown noindex, follow; private noindex, nofollow
//   SEO-17 · the root Open Graph block carries no url
//   SEO-27 · registration-success: noindex, no canonical
//   SEO-28 · auth pages: noindex, no shared /login canonical, each its own title
//
// Pages and helpers are the real ones; only data sources are mocked.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement, type ReactElement } from 'react'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({
  events:    {} as Record<string, Record<string, unknown> | undefined>,
  campaigns: {} as Record<string, Record<string, unknown> | undefined>,
}))

vi.mock('next/navigation', () => ({
  notFound:        () => { throw new Error('NEXT_NOT_FOUND') },
  redirect:        vi.fn(),
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async (slug: string) => {
    const raw = h.events[slug]
    return raw ? { slug, ...raw } : null
  },
}))
vi.mock('@/lib/firebase/firestore/campaigns', () => ({
  getCampaignBySlug:   async (slug: string) => h.campaigns[slug] ?? null,
  getCampaignCounter:  async () => null,
}))
vi.mock('@/lib/campaigns/linkedEventGate', () => ({
  campaignLinkedEventAllows: async () => true,
  linkedEventSlugOf: () => null,
  linkedEventsAllowingCampaigns: async () => new Set<string>(),
}))
// RD-SEO-8F.1 · SEO-12 — the runtime branding override mocked below is NO LONGER read for public URLs; output uses PUBLIC_BASE_URL.
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ baseUrl: 'https://rd.test', platformName: 'RegisterDesk' }) }))
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
vi.mock('@/lib/licensing/publicPricingServer', () => ({ getPublicPricing: async () => null }))
vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: { collection: () => ({ doc: () => ({ get: async () => ({ exists: false }) }) }) } }))
// The campaign page's client islands import the browser Firebase SDK, which has no config in unit tests.
vi.mock('@/lib/firebase/auth', () => ({ auth: {} }))

const COMMERCIAL = [
  '/event-management-software', '/event-registration-platform', '/event-ticketing-platform',
  '/event-booking-platform', '/qr-code-event-check-in', '/marathon-registration',
]
const SOLUTIONS = ['/solutions/sports', '/solutions/conferences', '/solutions/schools', '/solutions/corporate', '/solutions/fundraisers']
/** Every <a href="…">anchor</a> in rendered HTML, with its visible text. */
const anchors = (html: string) => [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
  .map(m => ({ href: m[1], text: m[2].replace(/<[^>]+>/g, '').trim() }))
const read = (p: string) => readFileSync(p, 'utf8')
/** The page body only — the shared footer (which now also links the six pages) is checked on its own. */
const body = (html: string) => html.slice(0, html.indexOf('<footer'))
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1').replace(/\{\/\*[\s\S]*?\*\/\}/g, '')

const { SITE } = await import('@/lib/marketing/seo')

beforeEach(() => { h.events = {}; h.campaigns = {} })

// ═══ SEO-03 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-03 · commercial pages are linked in server HTML', () => {
  it('the footer renders a Platform line with all six pages, and Solutions is intact', async () => {
    const { HomeFooter } = await import('@/components/discovery/home/HomeFooter')
    const html = renderToStaticMarkup(createElement(HomeFooter))
    const a = anchors(html)
    for (const href of [...COMMERCIAL, ...SOLUTIONS]) expect(a.some(x => x.href === href), href).toBe(true)
    expect(html).toContain('>Platform</h3>')
    expect(html).toContain('>Solutions</h3>')
    // order: Discover, Platform, Solutions, Company
    const order = ['Discover', 'Platform', 'Solutions', 'Company'].map(g => html.indexOf(`>${g}</h3>`))
    expect([...order].sort((x, y) => x - y)).toEqual(order)
    // no accordion / dropdown / script needed to see them
    for (const el of ['<details', '<button', 'aria-expanded']) expect(html).not.toContain(el)
  })

  it('the homepage band lists all six pages with descriptive anchor text; the homepage renders it', async () => {
    const { OrganizerPlatformBand, PLATFORM_PAGES } = await import('@/components/marketing/PlatformPageLinks')
    expect(PLATFORM_PAGES.map(p => p.href)).toEqual(COMMERCIAL)
    const a = anchors(renderToStaticMarkup(createElement(OrganizerPlatformBand)))
    expect(a.map(x => x.href)).toEqual(COMMERCIAL)
    for (const x of a) expect(x.text, x.href).not.toMatch(/^(learn more|read more|click here|more)$/i)
    expect(code(read('app/page.tsx'))).toContain('<OrganizerPlatformBand />')
  })

  it('/about links all six in one sentence, each with its own descriptive anchor', async () => {
    const { default: About } = await import('@/app/about/page')
    const a = anchors(body(renderToStaticMarkup(About() as ReactElement))).filter(x => COMMERCIAL.includes(x.href))
    expect(a.map(x => x.href).sort()).toEqual([...COMMERCIAL].sort())
    expect(a.map(x => x.text)).toEqual([
      'event management software', 'online event registration', 'event ticketing',
      'event booking pages', 'QR code check-in', 'marathon registration',
    ])
  })

  it('/pricing links all six from the "Everything included" section (pricing unavailable → still rendered)', async () => {
    const { default: Pricing } = await import('@/app/pricing/page')
    const html = renderToStaticMarkup(await Pricing() as ReactElement)
    const a = anchors(body(html)).filter(x => COMMERCIAL.includes(x.href))
    expect(a.map(x => x.href).sort()).toEqual([...COMMERCIAL].sort())
    for (const x of a) expect(x.text.length, x.href).toBeGreaterThan(8)
    expect(new Set(a.map(x => x.text)).size).toBe(a.length)                     // no repeated generic anchor
  })

  it('no URL is typed outside the registry', () => {
    for (const f of ['components/marketing/PlatformPageLinks.tsx', 'app/about/page.tsx', 'app/pricing/page.tsx', 'components/discovery/home/HomeFooter.tsx']) {
      const src = code(read(f))
      for (const href of COMMERCIAL) expect(src, `${f} types ${href}`).not.toContain(`'${href}'`)
    }
  })
})

// ═══ SEO-10 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

/** Google's robots matching: the longest matching rule wins; Allow wins a tie. */
function crawlable(rules: { allow: string[]; disallow: string[] }, path: string): boolean {
  const best = (list: string[]) => Math.max(-1, ...list.filter(p => path.startsWith(p)).map(p => p.length))
  return best(rules.allow) >= best(rules.disallow)
}

describe('SEO-10 · robots.txt', () => {
  it('disallows only the private application and the API; allows /admin/login; declares the sitemap', async () => {
    const { default: robots } = await import('@/app/robots')
    const r = await robots()
    const rule = r.rules as { userAgent: string; allow: string[]; disallow: string[] }
    expect(rule.userAgent).toBe('*')
    expect(rule.disallow).toEqual(['/dashboard', '/admin', '/api/'])
    expect(rule.allow).toEqual(['/', '/admin/login'])
    expect(r.sitemap).toBe(`${PUBLIC_BASE_URL}/sitemap.xml`)
  })
  it('every noindex page is crawlable (its noindex can be read); private routes are not', async () => {
    const { default: robots } = await import('@/app/robots')
    const rule = (await robots()).rules as { allow: string[]; disallow: string[] }
    for (const p of ['/login', '/forgot-password', '/verify-email', '/verify-email-success', '/welcome', '/admin/login',
      '/attendee', '/attendee/tickets', '/attendee/reset', '/staff/login', '/unsubscribe', '/tickets/x', '/events/x/register/success'])
      expect(crawlable(rule, p), p).toBe(true)
    for (const p of ['/dashboard', '/dashboard/events', '/admin', '/admin/dashboard', '/admin/business-configuration', '/api/x', '/api/admin/auth-check'])
      expect(crawlable(rule, p), p).toBe(false)
    for (const p of ['/', '/events', '/pricing', '/event-management-software', '/results/x'])
      expect(crawlable(rule, p), p).toBe(true)
  })
  it('the noindex itself is still declared on those routes', () => {
    expect(code(read('app/(auth)/layout.tsx'))).toContain('noIndex:     true')
    expect(code(read('app/(admin-auth)/layout.tsx'))).toMatch(/noIndex:\s+true/)
    expect(code(read('lib/attendee/pageTitles.ts'))).toContain('noIndex: true')
    expect(code(read('app/staff/layout.tsx'))).toContain('robots: { index: false, follow: false }')
    expect(code(read('app/unsubscribe/page.tsx'))).toMatch(/robots:\s*\{\s*index:\s*false,\s*follow:\s*false\s*\}/)
  })
})

// ═══ SEO-11 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-11 · X-Robots-Tag on the private application', () => {
  /** next.config `source` → RegExp, for the two forms used here (`/x` and `/x/:path*`). */
  const toRe = (src: string) => new RegExp(`^${src.replace('/:path*', '(?:/.*)?')}$`)
  it('is sent on /dashboard, /dashboard/*, /admin, /admin/* and nowhere public; other headers are kept', async () => {
    const { default: config } = await import('@/next.config')
    const entries = await config.headers!()
    const robots = entries.filter(e => e.headers.some(x => x.key === 'X-Robots-Tag'))
    expect(robots.map(e => e.source)).toEqual(['/dashboard', '/dashboard/:path*', '/admin', '/admin/:path*'])
    for (const e of robots) expect(e.headers).toEqual([{ key: 'X-Robots-Tag', value: 'noindex' }])
    const matches = (p: string) => robots.some(e => toRe(e.source).test(p))
    for (const p of ['/dashboard', '/dashboard/events', '/dashboard/events/abc/registrations', '/admin', '/admin/dashboard', '/admin/login'])
      expect(matches(p), p).toBe(true)
    for (const p of ['/', '/events', '/events/run', '/results/run', '/pricing', '/event-management-software', '/administrator', '/dashboards', '/campaign/x'])
      expect(matches(p), p).toBe(false)
    // the security headers and the dashboard cache header are still there
    expect(entries[0].source).toBe('/(.*)')
    expect(entries.some(e => e.source === '/dashboard(.*)' && e.headers.some(x => x.key === 'Cache-Control'))).toBe(true)
  })
})

// ═══ SEO-13 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-13 · speak and sponsor metadata', () => {
  const ev = (name: string, apps: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    lifecycleStatus: 'published', visibility: 'public',
    eventDetails: { info: { name }, schedule: { startDate: '2099-05-01', timezone: 'Asia/Kolkata' }, applications: apps }, ...over,
  })
  const md = async (route: 'speak' | 'sponsor', slug: string) => {
    const mod = route === 'speak' ? await import('@/app/events/[slug]/speak/page') : await import('@/app/events/[slug]/sponsor/page')
    return mod.generateMetadata({ params: Promise.resolve({ slug }) })
  }
  const ROOT_DESC = 'Create events, sell tickets, check in attendees, and manage payments — all in one platform.'

  it('open: branded title, accurate description with the closing date, own canonical + OG + Twitter, indexable', async () => {
    h.events = {
      'tech-summit': ev('Tech Summit 2099', { speaker: { enabled: true, closingDate: '2099-03-12' }, sponsor: { enabled: true } }),
      'city-run':    ev('City Run 2099',    { speaker: { enabled: true }, sponsor: { enabled: true, closingDate: '2099-04-01' } }),
    }
    for (const slug of ['tech-summit', 'city-run']) {
      const name = slug === 'tech-summit' ? 'Tech Summit 2099' : 'City Run 2099'
      const s = await md('speak', slug)
      expect(s.title).toBe(`Apply to Speak at ${name} | RegisterDesk`)
      expect(s.description).toMatch(new RegExp(`^Submit a speaker application for ${name} through RegisterDesk\\.`))
      expect(String(s.alternates?.canonical)).toBe(`${SITE.baseUrl}/events/${slug}/speak`)
      expect((s.openGraph as { url?: string }).url).toBe(`${SITE.baseUrl}/events/${slug}/speak`)
      expect((s.openGraph as { title?: string }).title).toBe(s.title)
      expect((s.twitter as { title?: string; description?: string }).description).toBe(s.description)
      expect(s.description).not.toBe(ROOT_DESC)
      expect(s.robots).toBeUndefined()                                         // indexable (site default)
      const p = await md('sponsor', slug)
      expect(p.title).toBe(`Become a Sponsor of ${name} | RegisterDesk`)
      expect(p.description).toMatch(new RegExp(`^Submit a sponsorship application for ${name} through RegisterDesk\\.`))
      expect(String(p.alternates?.canonical)).toBe(`${SITE.baseUrl}/events/${slug}/sponsor`)
      expect((p.openGraph as { url?: string }).url).toBe(`${SITE.baseUrl}/events/${slug}/sponsor`)
    }
    expect((await md('speak', 'tech-summit')).description).toContain('Applications close on 12 March 2099.')
    expect((await md('sponsor', 'city-run')).description).toContain('Applications close on 1 April 2099.')
  })

  it('never claims applications are open when they are not', async () => {
    h.events = {
      closed: ev('Closed Fest', { speaker: { enabled: true, closingDate: '2020-01-01' }, sponsor: { enabled: true, closingDate: '2020-01-01' } }),
      off:    ev('Quiet Meetup', { speaker: { enabled: false }, sponsor: {} }),
    }
    const c = await md('speak', 'closed'), cs = await md('sponsor', 'closed')
    expect(c.title).toBe('Speaker Applications – Closed Fest | RegisterDesk')
    expect(c.description).toBe('Speaker applications for Closed Fest have closed.')
    expect(cs.description).toBe('Sponsorship applications for Closed Fest have closed.')
    const o = await md('speak', 'off'), os = await md('sponsor', 'off')
    expect(o.description).toBe('Speaker applications for Quiet Meetup are not open at the moment.')
    expect(os.title).toBe('Sponsorship Applications – Quiet Meetup | RegisterDesk')
    for (const m of [c, cs, o, os]) {
      expect(String(m.title)).not.toMatch(/Apply to Speak at|Become a Sponsor of/)
      expect(m.robots).toEqual({ index: false, follow: true })                  // unchanged rule
    }
  })

  it('robots rules are unchanged: private parent → noindex, nofollow; ended event → noindex, follow', async () => {
    h.events = {
      priv:  ev('Invite Gala', { speaker: { enabled: true }, sponsor: { enabled: true } }, { visibility: 'private' }),
      ended: ev('Old Run', { speaker: { enabled: true }, sponsor: { enabled: true } }, { eventDetails: { info: { name: 'Old Run' }, schedule: { startDate: '2020-01-01' }, applications: { speaker: { enabled: true }, sponsor: { enabled: true } } } }),
    }
    expect((await md('speak', 'priv')).robots).toEqual({ index: false, follow: false })
    expect((await md('sponsor', 'priv')).robots).toEqual({ index: false, follow: false })
    expect((await md('speak', 'ended')).robots).toEqual({ index: false, follow: true })
  })
})

// ═══ SEO-14 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-14 · /events keeps its query string', () => {
  const run = async (url: string) => {
    const { middleware, config } = await import('@/middleware')
    return { res: middleware(new NextRequest(new URL(url, 'https://rd.test'))), config }
  }
  it('the middleware no longer matches /events at all', async () => {
    const { config } = await run('/admin')
    expect(config.matcher).toEqual(['/admin', '/admin/'])
    expect(config.matcher.some((m: string) => m.startsWith('/events'))).toBe(false)
  })
  it('every /events URL passes through untouched (no redirect, no location) — even if it were matched', async () => {
    for (const u of ['/events', '/events?type=conference', '/events?utm_source=google&utm_medium=cpc',
      '/events?type=marathon&utm_campaign=test', '/events?type=sports&utm_source=newsletter&utm_medium=email&utm_campaign=nov&utm_content=hero&utm_term=run']) {
      const { res } = await run(u)
      expect(res.headers.get('location'), u).toBeNull()
      expect(res.status, u).toBe(200)
      expect(res.headers.get('x-middleware-next'), u).toBe('1')
    }
  })
  it('the /admin redirect is unchanged', async () => {
    for (const u of ['/admin', '/admin/']) {
      const { res } = await run(u)
      expect(res.status, u).toBe(307)
      expect(new URL(res.headers.get('location')!).pathname).toBe('/admin/dashboard')
    }
  })
  it('the event index still never reads searchParams, so a query cannot change it or its canonical', () => {
    const src = code(read('app/events/page.tsx'))
    expect(src).not.toContain('searchParams')
    expect(src).toContain("path: '/events'")
  })
})

// ═══ SEO-15 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-15 · campaign indexability', () => {
  it('campaignRobots: active+public index; paused/ended/unknown noindex, follow; private noindex, nofollow', async () => {
    const { campaignRobots, isIndexableCampaign } = await import('@/lib/campaigns/campaignIndexability')
    expect(campaignRobots({ status: 'active', visibility: 'public' })).toBeUndefined()
    for (const status of ['paused', 'ended', 'draft', 'weird', undefined])
      expect(campaignRobots({ status, visibility: 'public' }), String(status)).toEqual({ index: false, follow: true })
    for (const status of ['active', 'paused', 'ended'])
      expect(campaignRobots({ status, visibility: 'private' }), status).toEqual({ index: false, follow: false })
    expect(campaignRobots({ status: 'active' })).toEqual({ index: false, follow: true })            // visibility unknown
    expect(campaignRobots(null)).toEqual({ index: false, follow: true })
    expect(isIndexableCampaign({ status: 'active', visibility: 'public' })).toBe(true)
  })

  const camp = (status: string, visibility = 'public') => ({
    status, visibility, moderationStatus: undefined,
    campaignDetails: { basics: { title: `Cause ${status}`, tagline: 'Help us', story: 'Story' }, media: { coverImageUrl: null } },
  })
  const md = async (slug: string) => {
    const { generateMetadata } = await import('@/app/campaign/[slug]/page')
    return generateMetadata({ params: Promise.resolve({ slug }) })
  }
  it('the real campaign page applies it; missing / cancelled are noindex, nofollow; viewing metadata stays', async () => {
    h.campaigns = { a: camp('active'), p: camp('paused'), e: camp('ended'), v: camp('active', 'private'), x: camp('cancelled') }
    expect((await md('a')).robots).toBeUndefined()
    expect((await md('p')).robots).toEqual({ index: false, follow: true })
    expect((await md('e')).robots).toEqual({ index: false, follow: true })
    expect((await md('v')).robots).toEqual({ index: false, follow: false })
    expect((await md('x')).robots).toEqual({ index: false, follow: false })
    expect((await md('missing')).robots).toEqual({ index: false, follow: false })
    // a paused campaign still has its full preview (it stays viewable)
    const p = await md('p')
    expect(p.title).toBe('Cause paused – RegisterDesk')
    expect(String(p.alternates?.canonical)).toBe(`${PUBLIC_BASE_URL}/campaign/p`)
  })
  it('the sitemap query reads the same two values', () => {
    const src = code(read('app/sitemap.ts'))
    expect(src).toContain(".where('status', '==', CAMPAIGN_INDEXABLE_STATUS)")
    expect(src).toContain(".where('visibility', '==', CAMPAIGN_INDEXABLE_VISIBILITY)")
  })
})

// ═══ SEO-17 / 27 / 28 ════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-17 · root Open Graph', () => {
  it('declares no og:url; keeps title, description, siteName, locale, image and the Twitter defaults', () => {
    const src = code(read('app/layout.tsx'))
    const og = src.slice(src.indexOf('openGraph: {'), src.indexOf('twitter: {'))
    expect(og).not.toMatch(/\burl:\s*BASE_URL/)
    for (const k of ['siteName: NAME', 'title: TITLE', 'description: DESC', 'url: SITE.ogImage.url', "locale: 'en_IN'"]) expect(og, k).toContain(k)
    expect(src).toContain("card: 'summary_large_image'")
    expect(src).toContain('metadataBase: new URL(BASE_URL)')
  })
  it('a page with its own Open Graph keeps its own url (buildMetadata)', async () => {
    const { buildMetadata } = await import('@/lib/marketing/seo')
    expect((buildMetadata({ title: 't', description: 'd', path: '/pricing' }).openGraph as { url?: string }).url).toBe(`${SITE.baseUrl}/pricing`)
  })
})

describe('SEO-27 · registration success', () => {
  it('is noindex, nofollow with no canonical and no og:url', async () => {
    const { metadata } = await import('@/app/events/[slug]/register/success/page')
    expect(metadata.robots).toEqual({ index: false, follow: false })
    expect(metadata.alternates).toBeUndefined()
    expect((metadata.openGraph as { url?: string }).url).toBeUndefined()
    expect(JSON.stringify(metadata)).not.toContain('/events')
  })
})

describe('SEO-28 · authentication pages', () => {
  const layouts = {
    '/login':                'app/(auth)/layout',
    '/forgot-password':      'app/(auth)/forgot-password/layout',
    '/verify-email':         'app/(auth)/verify-email/layout',
    '/verify-email-success': 'app/(auth)/verify-email-success/layout',
    '/welcome':              'app/(auth)/welcome/layout',
  }
  it('each is noindex, nofollow, declares no canonical, and has its own title', async () => {
    const titles = new Set<string>()
    for (const [route, file] of Object.entries(layouts)) {
      const { metadata } = await import(/* @vite-ignore */ `@/${file}`)
      expect(metadata.robots, route).toEqual({ index: false, follow: false })
      expect(metadata.alternates, route).toBeUndefined()
      expect((metadata.openGraph as { url?: string }).url, route).toBeUndefined()
      titles.add(String(metadata.title))
    }
    expect(titles.size).toBe(5)
    expect(titles).toContain('Sign in | RegisterDesk')
    expect(titles).toContain('Reset your password | RegisterDesk')
  })
  it('the route layouts only wrap their pages (no behaviour)', () => {
    for (const f of ['forgot-password', 'verify-email', 'verify-email-success', 'welcome']) {
      const src = code(read(`app/(auth)/${f}/layout.tsx`))
      expect(src, f).toMatch(/return <>\{children\}<\/>/)
      expect(src, f).not.toMatch(/use client|useEffect|redirect|fetch\(/)
    }
  })
})
