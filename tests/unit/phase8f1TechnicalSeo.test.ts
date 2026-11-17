// RD-SEO-8F.1 — final technical SEO corrections: SEO-12 (one public base URL), SEO-29 (sitemap assembly), SEO-30
// (leaderboard canonical). Pure functions are tested directly; the leaderboard page's real generateMetadata is driven with
// its data services mocked. Fixtures use reserved / fictional hosts and slugs only.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import { normalizePublicBaseUrl, PRODUCTION_BASE_URL, PUBLIC_BASE_URL, publicUrl } from '@/lib/seo/canonicalBase'
import { assembleSitemap, eventSitemapEligible, SITEMAP_URL_LIMIT, SITEMAP_SOURCE_LIMIT, type SitemapEntry } from '@/lib/seo/sitemapAssembly'
import { isLeaderboardFirstPage } from '@/lib/seo/leaderboardCanonical'
import { encodeLeaderboardCursor } from '@/features/race-operations/utils/publicKeys'

const h = vi.hoisted(() => ({ noBoard: false }))
vi.mock('@/features/race-operations/services/publicResults', () => ({
  resultsArePublicFor: async () => true,
  searchRace:          async () => [],
  getLeaderboard:      async (slug: string, pass: string) => (h.noBoard ? null : {
    race: { eventSlug: slug, passSlug: pass, eventName: 'City Run', passName: '10K', finisherCount: 3 },
    rows: [], nextCursor: null, prevCursor: null,
  }),
}))
vi.mock('@/lib/events/resultsStructuredData', () => ({ resultsEventContext: async () => ({ image: null }), resultsWebPageJsonLd: () => null }))
// The runtime branding override is mocked to a DIFFERENT host: nothing public may read it any more (SEO-12).
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ baseUrl: 'https://override.example.invalid', platformName: 'RegisterDesk' }) }))

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

// ═══ SEO-12 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-12 · one public base URL', () => {
  it('normalizes to an origin: no trailing slash, no path / query / hash, lower-case host', () => {
    expect(normalizePublicBaseUrl('https://registerdesk.in/')).toBe('https://registerdesk.in')
    expect(normalizePublicBaseUrl('https://registerdesk.in///')).toBe('https://registerdesk.in')
    expect(normalizePublicBaseUrl('https://RegisterDesk.IN/some/path?x=1#y')).toBe('https://registerdesk.in')
    expect(normalizePublicBaseUrl('  https://registerdesk.in  ')).toBe('https://registerdesk.in')
    expect(normalizePublicBaseUrl('https://www.example.invalid:8443/')).toBe('https://www.example.invalid:8443')
  })
  it('falls back to production for empty, malformed or non-http values', () => {
    for (const v of [undefined, null, '', '   ', 'registerdesk.in', 'not a url', 'ftp://registerdesk.in', 'javascript:alert(1)']) {
      expect(normalizePublicBaseUrl(v as string | undefined), String(v)).toBe(PRODUCTION_BASE_URL)
    }
    expect(PRODUCTION_BASE_URL).toBe('https://registerdesk.in')
  })
  it('non-strict (local / preview builds) keeps an explicit local origin', () => {
    expect(normalizePublicBaseUrl('http://localhost:3000/')).toBe('http://localhost:3000')
  })
  it('strict (a production deployment) never emits localhost, plain http or a *.vercel.app preview host', () => {
    for (const v of ['http://localhost:3000', 'https://localhost', 'https://127.0.0.1', 'http://registerdesk.in', 'https://rd-git-x.vercel.app', 'https://RD.VERCEL.APP/']) {
      expect(normalizePublicBaseUrl(v, true), v).toBe(PRODUCTION_BASE_URL)
    }
    expect(normalizePublicBaseUrl('https://registerdesk.in/', true)).toBe('https://registerdesk.in')
  })
  it('publicUrl joins paths onto the one base', () => {
    expect(publicUrl('/events/x')).toBe(`${PUBLIC_BASE_URL}/events/x`)
    expect(publicUrl('events/x')).toBe(`${PUBLIC_BASE_URL}/events/x`)
    expect(PUBLIC_BASE_URL.endsWith('/')).toBe(false)
  })
  it('every historical name resolves to the same value', async () => {
    const { BASE_URL } = await import('@/lib/env')
    const { SITE } = await import('@/lib/marketing/seo')
    expect(BASE_URL).toBe(PUBLIC_BASE_URL)
    expect(SITE.baseUrl).toBe(PUBLIC_BASE_URL)
  })
  it('the deployment origin (NEXT_PUBLIC_APP_URL) never feeds the public base URL', () => {
    const code = src('lib/seo/canonicalBase.ts').split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    expect(code).toContain('process.env.NEXT_PUBLIC_BASE_URL')
    expect(code).not.toContain('NEXT_PUBLIC_APP_URL')
    expect(src('lib/config/businessConfig.ts')).toContain('baseUrl:         PUBLIC_BASE_URL,')
  })
  it('no public page, sitemap, robots or JSON-LD builds a URL from the runtime branding baseUrl or NEXT_PUBLIC_APP_URL', () => {
    // Allowed: share / download links on noindex, private pages (ticket, registration success) — they are deployment-local
    // by design and never a canonical, og:url or structured-data URL.
    const ALLOW_APP_URL = new Set(['app/tickets/[registrationId]/page.tsx', 'app/events/[slug]/register/success/page.tsx'])
    const PUBLIC_ROOTS = ['app/events', 'app/campaign', 'app/causes', 'app/results', 'app/sitemap.ts', 'app/robots.ts', 'lib/events/resultsStructuredData.ts', 'lib/marketing/seo.ts']
    const files: string[] = []
    const walk = (p: string) => {
      if (statSync(p).isDirectory()) for (const n of readdirSync(p)) walk(path.join(p, n))
      else if (/\.(ts|tsx)$/.test(p)) files.push(p.split(path.sep).join('/'))
    }
    for (const r of PUBLIC_ROOTS) walk(r)
    expect(files.length).toBeGreaterThan(10)
    for (const f of files) {
      const s = src(f)
      expect(s, f).not.toMatch(/\{[^}]*\bbaseUrl\b[^}]*\}\s*=\s*await getBrandingConfig\(\)/)
      expect(s, f).not.toMatch(/getBrandingConfig\(\)\)?\.baseUrl/)
      if (!ALLOW_APP_URL.has(f)) expect(s, f).not.toContain('NEXT_PUBLIC_APP_URL')
    }
  })
  it('robots.txt points at the sitemap on the public base, whatever the runtime override says', async () => {
    const { default: robots } = await import('@/app/robots')
    expect((await robots()).sitemap).toBe(`${PUBLIC_BASE_URL}/sitemap.xml`)
  })
})

// ═══ SEO-29 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

const B = 'https://registerdesk.in'
const e = (p: string, extra: Partial<SitemapEntry> = {}): SitemapEntry => ({ url: `${B}${p}`, ...extra })

describe('SEO-29 · sitemap assembly', () => {
  it('static pages keep their declared order; each dynamic group is sorted by URL', () => {
    const out = assembleSitemap({
      staticEntries: [e(''), e('/pricing'), e('/events')],
      events:    [e('/events/zeta'), e('/events/alpha'), e('/events/mid')],
      results:   [e('/results/b'), e('/results/a')],
      campaigns: [e('/campaign/y'), e('/campaign/x')],
    })
    expect(out.entries.map(x => x.url.replace(B, '') || '/')).toEqual([
      '/', '/pricing', '/events',
      '/events/alpha', '/events/mid', '/events/zeta',
      '/results/a', '/results/b',
      '/campaign/x', '/campaign/y',
    ])
    expect(out.duplicates).toBe(0)
    expect(out.truncated).toBe(0)
  })
  it('is deterministic: input order never changes the output', () => {
    const ev = Array.from({ length: 200 }, (_, i) => e(`/events/e${String(i).padStart(3, '0')}`))
    const a = assembleSitemap({ staticEntries: [e('')], events: ev, results: [], campaigns: [] })
    const b = assembleSitemap({ staticEntries: [e('')], events: [...ev].reverse(), results: [], campaigns: [] })
    expect(JSON.stringify(b.entries)).toBe(JSON.stringify(a.entries))
  })
  it('never repeats a <loc>: the first occurrence wins (static over dynamic) and duplicates are counted', () => {
    const out = assembleSitemap({
      staticEntries: [e(''), e('/events', { priority: 0.9 })],
      events:    [e('/events/a'), e('/events/a'), e('/events', { priority: 0.1 })],
      results:   [],
      campaigns: [e('/campaign/c'), e('/campaign/c')],
    })
    const urls = out.entries.map(x => x.url)
    expect(new Set(urls).size).toBe(urls.length)
    expect(out.duplicates).toBe(3)
    expect(out.entries.find(x => x.url === `${B}/events`)?.priority).toBe(0.9)
  })
  it('carries priority / changeFrequency / lastModified through unchanged (nothing invented)', () => {
    const lm = new Date('2026-01-01T00:00:00Z')
    const out = assembleSitemap({ staticEntries: [], events: [e('/events/a', { lastModified: lm, changeFrequency: 'weekly', priority: 0.8 })], results: [e('/results/r')], campaigns: [] })
    expect(out.entries[0]).toEqual({ url: `${B}/events/a`, lastModified: lm, changeFrequency: 'weekly', priority: 0.8 })
    expect(out.entries[1]).toEqual({ url: `${B}/results/r` })
  })
  it('does not mutate its inputs', () => {
    const events = [e('/events/b'), e('/events/a')]
    assembleSitemap({ staticEntries: [], events, results: [], campaigns: [] })
    expect(events.map(x => x.url)).toEqual([`${B}/events/b`, `${B}/events/a`])
  })
  it('large dataset: never exceeds the 50,000-URL protocol limit; the static pages always survive', () => {
    expect(SITEMAP_URL_LIMIT).toBe(50_000)
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => e(`/${prefix}/${String(i).padStart(6, '0')}`))
    const staticEntries = [e(''), e('/pricing'), e('/events'), e('/results'), e('/causes')]
    const out = assembleSitemap({ staticEntries, events: many('events', 30_000), results: many('results', 20_000), campaigns: many('campaign', 10_000) })
    expect(out.entries).toHaveLength(SITEMAP_URL_LIMIT)
    expect(out.truncated).toBe(5 + 60_000 - SITEMAP_URL_LIMIT)
    expect(out.entries.slice(0, 5)).toEqual(staticEntries)
    expect(new Set(out.entries.map(x => x.url)).size).toBe(SITEMAP_URL_LIMIT)
    // The tail is dropped deterministically: campaigns (last group) go first.
    expect(out.entries.some(x => x.url.includes('/campaign/'))).toBe(false)
  })
  it('a realistic catalogue (three sources at their read limit) fits one file untouched', () => {
    expect(SITEMAP_SOURCE_LIMIT * 3 + 50).toBeLessThan(SITEMAP_URL_LIMIT)
    const n = SITEMAP_SOURCE_LIMIT
    const out = assembleSitemap({
      staticEntries: [e('')],
      events:    Array.from({ length: n }, (_, i) => e(`/events/${i}`)),
      results:   Array.from({ length: n }, (_, i) => e(`/results/${i}`)),
      campaigns: Array.from({ length: n }, (_, i) => e(`/campaign/${i}`)),
    })
    expect(out.entries).toHaveLength(1 + 3 * n)
    expect(out.truncated).toBe(0)
  })
  it('an empty catalogue lists the static pages only', () => {
    expect(assembleSitemap({ staticEntries: [e('')], events: [], results: [], campaigns: [] }).entries).toEqual([e('')])
  })
})

describe('SEO-29 · event eligibility (the rule the event page itself reads)', () => {
  const future = { schedule: { startDate: '2099-12-30', endDate: '2099-12-31', timezone: 'Asia/Kolkata' } }
  const past   = { schedule: { startDate: '2020-01-01', endDate: '2020-01-01', timezone: 'Asia/Kolkata' } }
  it('lists a public, live, upcoming event (and a legacy event with no visibility field)', () => {
    expect(eventSitemapEligible({ lifecycleStatus: 'published', visibility: 'public', eventDetails: future })).toBe(true)
    expect(eventSitemapEligible({ lifecycleStatus: 'registration_closed', visibility: null, eventDetails: future })).toBe(true)
  })
  it('withholds private, taken-down, ended, completed, cancelled, draft and paused events', () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['private',    { lifecycleStatus: 'published', visibility: 'private', eventDetails: future }],
      ['taken down', { lifecycleStatus: 'published', visibility: 'public', moderationStatus: 'taken_down', eventDetails: future }],
      ['ended',      { lifecycleStatus: 'published', visibility: 'public', eventDetails: past }],
      ['completed',  { lifecycleStatus: 'completed', visibility: 'public', eventDetails: past }],
      ['cancelled',  { lifecycleStatus: 'cancelled', visibility: 'public', eventDetails: future }],
      ['draft',      { lifecycleStatus: 'draft',     visibility: 'public', eventDetails: future }],
      ['paused',     { lifecycleStatus: 'paused',    visibility: 'public', eventDetails: future }],
    ]
    for (const [label, data] of cases) expect(eventSitemapEligible(data), label).toBe(false)
  })
  it('under review stays listed (only a takedown removes a page)', () => {
    expect(eventSitemapEligible({ lifecycleStatus: 'published', visibility: 'public', moderationStatus: 'under_review', eventDetails: future })).toBe(true)
  })
  it('the sitemap reads bounded sources and assembles through this module', () => {
    const s = src('app/sitemap.ts')
    expect(s).toContain('const BASE_URL = PUBLIC_BASE_URL')
    expect(s).not.toContain('getBrandingConfig')
    expect(s.match(/\.limit\(SITEMAP_SOURCE_LIMIT\)/g)).toHaveLength(3)
    expect(s).not.toMatch(/\.limit\(\d/)
    expect(s).toContain('if (!eventSitemapEligible(data)) continue')
    expect(s).toContain('assembleSitemap({ staticEntries, events: eventEntries, results: resultEntries, campaigns: campaignEntries })')
  })
})

// ═══ SEO-30 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-30 · leaderboard canonical', () => {
  const cursor = encodeLeaderboardCursor({ rank: 51, bibKey: 'A101' })
  it('page one is: no params, empty / blank q, missing or malformed cursors, array-valued params', () => {
    for (const sp of [undefined, null, {}, { q: '' }, { q: '   ' }, { after: '' }, { after: 'garbage' }, { before: 'x~' }, { after: '0~A1' },
      { after: [cursor, cursor] as unknown as string }]) {
      expect(isLeaderboardFirstPage(sp), JSON.stringify(sp)).toBe(true)
    }
  })
  it('a valid cursor (either direction) or a search is not page one', () => {
    expect(isLeaderboardFirstPage({ after: cursor })).toBe(false)
    expect(isLeaderboardFirstPage({ before: cursor })).toBe(false)
    expect(isLeaderboardFirstPage({ after: 'garbage', before: cursor })).toBe(false)
    expect(isLeaderboardFirstPage({ q: '101' })).toBe(false)
    expect(isLeaderboardFirstPage({ q: 'Runner', after: cursor })).toBe(false)
  })

  describe('the real generateMetadata', () => {
    const lb = () => import('@/app/results/[eventSlug]/[passSlug]/page')
    const params = Promise.resolve({ eventSlug: 'city-run', passSlug: '10k' })
    const meta = async (sp?: Record<string, unknown>) => (await lb()).generateMetadata({ params, ...(sp ? { searchParams: Promise.resolve(sp) } : {}) } as never)
    const BOARD = `${PUBLIC_BASE_URL}/results/city-run/10k`
    beforeEach(() => { h.noBoard = false })

    it('page one (no searchParams / empty / invalid cursor): self-canonical, the bare board URL, on the public host', async () => {
      for (const sp of [undefined, {}, { after: 'garbage' }, { before: '' }, { utm_source: 'x' }]) {
        const m = await meta(sp)
        expect(String(m.alternates?.canonical), JSON.stringify(sp)).toBe(BOARD)
        expect(m.robots).toEqual({ index: false, follow: true })
      }
    })
    it('page N (after / before cursor) and search views: no canonical at all — never one pointing elsewhere', async () => {
      for (const sp of [{ after: cursor }, { before: cursor }, { q: '101' }, { q: 'Runner Name' }]) {
        const m = await meta(sp)
        expect(m.alternates, JSON.stringify(sp)).toBeUndefined()
        expect(m.robots).toEqual({ index: false, follow: true })
      }
    })
    it('no query string, cursor or irrelevant parameter is ever echoed into metadata', async () => {
      const m = await meta({ after: cursor, q: 'zz-secret', utm_source: 'mail' })
      const json = JSON.stringify(m)
      expect(json).not.toContain(cursor)
      expect(json).not.toContain('zz-secret')
      expect(json).not.toContain('utm_source')
      expect((m.openGraph as { url?: string }).url).toBe(BOARD)
    })
    it('a missing race stays noindex, follow with no canonical', async () => {
      h.noBoard = true
      const m = await meta({})
      expect(m.robots).toEqual({ index: false, follow: true })
      expect(m.alternates).toBeUndefined()
    })
  })
})
