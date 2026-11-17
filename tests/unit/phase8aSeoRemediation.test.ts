// RD-SEO-8A (2026-11-16, owner-approved) — Phase 8A critical SEO security & privacy remediation.
//
//   SEO-01 · results JSON-LD stored XSS — organizer-written event / pass names can no longer close the ld+json
//            <script>: serialized through lib/marketing/seo `serializeJsonLd` (escapes < > & U+2028 U+2029), and the
//            JSON a parser reads back is unchanged. Proven on the REAL /results/{event} and /results/{event}/{race}
//            pages with hostile names, by rendering the emitted <script> element to HTML.
//   SEO-02 · an invite-only event's gallery (index + album pages, every ?album= view) is `noindex, nofollow`; a public
//            event's gallery keeps its rule; invitees still reach it; a non-public event still 404s; no gallery URL is
//            ever in the sitemap.
//   SEO-19 · ticket metadata names no person; every branch (bad id, missing, failed read, found) is noindex, nofollow.
//   SEO-06 · race leaderboards stay public (no login) but are `noindex, follow` in every page / search state and are
//            not in the sitemap; the runner page keeps `noindex, follow`; the event results page stays indexable.
//
// Only the data layer is mocked; every page, the sitemap, the gallery resolver and the robots rule are the real ones.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { isValidElement, type ReactElement, type ReactNode } from 'react'

const h = vi.hoisted(() => ({
  eventName: 'City Marathon',
  passName:  '10K',
  noBoard:   false,
  events:    {} as Record<string, Record<string, unknown> | undefined>,      // events/{slug} documents
  regs:      {} as Record<string, Record<string, unknown> | undefined>,      // registrations/{id}
  regReadFails: false,
  liveEvents: [] as Array<{ id: string; data: Record<string, unknown> }>,    // sitemap events source
  snapshots:  [] as Array<{ id: string; data: Record<string, unknown> }>,    // sitemap results source
  galleryPhotos: 12,
}))

vi.mock('next/navigation', () => ({
  notFound:        () => { throw new Error('NEXT_NOT_FOUND') },
  redirect:        vi.fn(),
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
}))

// ── results: the public read service (snapshot reads) ────────────────────────────────────────────────────────────────
const race = (eventSlug = 'run', passSlug = '10k') => ({
  eventSlug, passSlug, eventName: h.eventName, passName: h.passName, eventDate: '2026-08-22',
  publishedAt: '2026-08-23T00:00:00.000Z', totalCount: 3, finisherCount: 3,
})
const row = {
  bibNumber: '101', name: 'Runner One', chipTimeMs: 3_000_000, gunTimeMs: 3_010_000, status: 'finished', overallRank: 1,
  gender: null, category: null, ageGroup: null, distanceMeters: 10_000, distanceRaw: '10K', genderRank: null,
  genderTotal: null, ageGroupRank: null, ageGroupTotal: null, paceMsPerKm: 300_000, speedKmh: 12,
}
vi.mock('@/features/race-operations/services/publicResults', () => ({
  resultsArePublicFor: async () => true,
  getEventResults:     async (slug: string) => ({ eventSlug: slug, eventName: h.eventName, eventDate: '2026-08-22', races: [race(slug)] }),
  getLeaderboard:      async (slug: string, pass: string) => (h.noBoard ? null : { race: race(slug, pass), rows: [row], nextCursor: null, prevCursor: null }),
  searchRace:          async (slug: string, pass: string) => ({ race: race(slug, pass), rows: [row], matched: 'name' }),
  getRunnerResult:     async (slug: string, pass: string) => ({ race: race(slug, pass), result: row, splits: [] }),
}))
vi.mock('@/features/race-operations/services/resultPhotos', () => ({ resolveResultPhotos: async () => null }))

// ── events, galleries, config ────────────────────────────────────────────────────────────────────────────────────────
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async (slug: string) => {
    const raw = h.events[slug]
    return raw ? { slug, ...raw, lifecycleStatus: (raw.lifecycleStatus as string) ?? 'published' } : null
  },
}))
vi.mock('@/lib/config/resolveMediaConfig', () => ({ resolveMediaConfig: async () => ({ publicGalleryEnabled: true }) }))
vi.mock('@/features/public-gallery/services/publicGalleryService', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/features/public-gallery/services/publicGalleryService')>()
  const gallery = { slug: 'day-1', name: 'Day 1', description: null, photoCount: h.galleryPhotos, coverUrl: null }
  return {
    ...real,                                                  // resolvePublicEvent is the REAL resolver
    getPublicGalleryIndex: async (ctx: { eventName: string; eventSlug: string }) => ({
      eventName: ctx.eventName, eventSlug: ctx.eventSlug,
      galleries: h.galleryPhotos > 0 ? [{ ...gallery, photoCount: h.galleryPhotos }] : [],
      totalPhotos: h.galleryPhotos,
    }),
    getPublicGallery: async (ctx: { eventName: string; eventSlug: string }, slug: string) => (slug === 'day-1'
      ? { eventName: ctx.eventName, eventSlug: ctx.eventSlug, gallery, albums: [{ slug: 'finish', name: 'Finish', photoCount: 4 }],
          initial: { photos: [], nextCursor: null } }
      : null),
    resolveGalleryId: async () => 'g1',
    resolveAlbumId:   async () => 'a1',
    listPublicPhotos: async () => ({ photos: [], nextCursor: null }),
  }
})

// ── Firestore admin (ticket read + sitemap sources) ──────────────────────────────────────────────────────────────────
// RD-SEO-8F.1 · SEO-12 — the runtime branding override mocked below is NO LONGER read for public URLs; output uses PUBLIC_BASE_URL.
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ baseUrl: 'https://rd.test', platformName: 'RegisterDesk' }) }))
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
vi.mock('@/lib/campaigns/linkedEventGate', () => ({ linkedEventSlugOf: () => null, linkedEventsAllowingCampaigns: async () => new Set<string>() }))
vi.mock('@/lib/firebase/admin', () => {
  const rows = (name: string) => name === 'events' ? h.liveEvents : name === 'raceResultSnapshots' ? h.snapshots : []
  const query = (name: string) => {
    const q = {
      where: () => q, select: () => q, limit: () => q, orderBy: () => q,
      get: async () => ({ docs: rows(name).map(r => ({ id: r.id, data: () => r.data })) }),
      doc: (id: string) => ({
        get: async () => {
          if (h.regReadFails) throw Object.assign(new Error('unavailable'), { code: 14 })
          const d = h.regs[id]
          return { exists: !!d, data: () => d }
        },
      }),
    }
    return q
  }
  return { adminAuth: {}, adminDb: {
    collection: (name: string) => query(name),
    doc: (p: string) => ({ path: p }),
    getAll: async (...refs: Array<{ path: string }>) => refs.map(r => { const d = h.events[r.path.split('/')[1]]; return { exists: !!d, data: () => d } }),
  } }
})

const { serializeJsonLd } = await import('@/lib/marketing/seo')
const { galleryRobots }   = await import('@/lib/events/eventIndexability')

const PUBLIC_EVENT  = { lifecycleStatus: 'completed', visibility: 'public',  uid: 'org-1', draftId: 'ev-1', eventDetails: { info: { name: 'Open Run' } } }
const PRIVATE_EVENT = { lifecycleStatus: 'completed', visibility: 'private', uid: 'org-1', draftId: 'ev-2', eventDetails: { info: { name: 'Invite Gala' } } }
const PRIVATE_LIVE  = { ...PRIVATE_EVENT, lifecycleStatus: 'published' }
const DRAFT_EVENT   = { ...PUBLIC_EVENT, lifecycleStatus: 'draft' }

beforeEach(() => {
  h.eventName = 'City Marathon'; h.passName = '10K'; h.noBoard = false; h.regReadFails = false; h.galleryPhotos = 12
  h.events = { open: PUBLIC_EVENT, gala: PRIVATE_EVENT, galalive: PRIVATE_LIVE, draft: DRAFT_EVENT }
  h.regs = {}; h.liveEvents = []; h.snapshots = []
})

/** Every <script type="application/ld+json"> element in a returned (unrendered) server-component tree. */
function ldScripts(node: ReactNode): ReactElement[] {
  const out: ReactElement[] = []
  const walk = (n: ReactNode): void => {
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (!isValidElement(n)) return
    const props = n.props as { type?: string; children?: ReactNode }
    if (n.type === 'script' && props.type === 'application/ld+json') out.push(n)
    walk(props.children)
  }
  walk(node)
  return out
}

/**
 * What a browser's HTML tokenizer does with the rendered element: script data runs to the FIRST `</script`
 * (case-insensitive). Returns that text, and whether anything follows the element's own close tag.
 */
function asParsedByBrowser(el: ReactElement): { body: string; trailing: string } {
  const html = renderToStaticMarkup(el)
  const open = html.indexOf('>') + 1
  const close = html.search(/<\/script/i)
  return { body: html.slice(open, close), trailing: html.slice(html.indexOf('>', close) + 1) }
}

const HOSTILE = [
  '</script><script>alert(1)</script>',
  '<script>alert(1)</script>',
  '</SCRIPT ><img src=x onerror=alert(1)>',
  '<!-- </script> -->',
  'Tom & Jerry\'s "Run" <10K> ©',
  'Ünïcødé — मैराथन · 東京 🏃 ‘quotes’',
  'line\u2028sep\u2029para',
  '\\u003c/script> already-escaped-looking',
]

// ═══ SEO-01 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-01 · serializeJsonLd', () => {
  it('never emits a raw < > & U+2028 U+2029, and JSON.parse reads back exactly the original value', () => {
    for (const name of HOSTILE) {
      const data = { '@type': 'SportsEvent', name, nested: { superEvent: { name } }, list: [name] }
      const out = serializeJsonLd(data)
      expect(out, name).not.toMatch(/[<>&\u2028\u2029]/)
      expect(out.toLowerCase(), name).not.toContain('</script')
      expect(JSON.parse(out), name).toEqual(data)
    }
  })
  it('is byte-identical to JSON.stringify for data without HTML-significant characters', () => {
    const data = { '@context': 'https://schema.org', '@type': 'SportsEvent', name: 'City Marathon 2026', startDate: '2026-08-22' }
    expect(serializeJsonLd(data)).toBe(JSON.stringify(data))
  })
})

describe('SEO-01 · the real results pages, rendered with hostile organizer names', () => {
  const pages = {
    'event results /results/{event}':     async () => {
      const { default: Page } = await import('@/app/results/[eventSlug]/page')
      return Page({ params: Promise.resolve({ eventSlug: 'run' }) })
    },
    'race leaderboard /results/{e}/{p}':  async () => {
      const { default: Page } = await import('@/app/results/[eventSlug]/[passSlug]/page')
      return Page({ params: Promise.resolve({ eventSlug: 'run', passSlug: '10k' }), searchParams: Promise.resolve({}) })
    },
  }
  for (const [label, render] of Object.entries(pages)) {
    for (const name of HOSTILE) {
      it(`${label} · ${JSON.stringify(name)} cannot close the script; the markup is intact`, async () => {
        h.eventName = name; h.passName = name
        const scripts = ldScripts(await render())
        expect(scripts).toHaveLength(1)
        const { body, trailing } = asParsedByBrowser(scripts[0])
        expect(trailing).toBe('')                                    // nothing escapes the element
        expect(body).not.toMatch(/[<>]/)
        // RD-SEO-8C · SEO-05 — a WebPage `about` the event (by @id): the event name is read back
        // unchanged in `about.name`, and the page name contains it.
        const ld = JSON.parse(body) as { name: string; about: { name: string } }
        expect(ld.name).toContain(name)                              // the original value, read back unchanged
        expect(ld.about.name).toBe(name)
      })
    }
  }
  it('both pages import the shared serializer and no longer embed plain JSON.stringify', async () => {
    const { readFileSync } = await import('node:fs')
    for (const f of ['app/results/[eventSlug]/page.tsx', 'app/results/[eventSlug]/[passSlug]/page.tsx']) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).toContain('__html: serializeJsonLd(jsonLd)')
      expect(src, f).not.toContain('__html: JSON.stringify(jsonLd)')
    }
  })
})

// ═══ SEO-02 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-02 · galleryRobots', () => {
  it('private → noindex, nofollow whatever else; public keeps its own rule', () => {
    expect(galleryRobots(true, true)).toEqual({ index: false, follow: false })
    expect(galleryRobots(true, false)).toEqual({ index: false, follow: false })
    expect(galleryRobots(false, true)).toEqual({ index: true, follow: true })
    expect(galleryRobots(false, false)).toEqual({ index: false, follow: true })
  })
})

describe('SEO-02 · the real gallery pages and resolver', () => {
  const indexPage  = () => import('@/app/events/[slug]/gallery/page')
  const albumPage  = () => import('@/app/events/[slug]/gallery/[gallerySlug]/page')
  const idx   = (slug: string) => ({ params: Promise.resolve({ slug }) })
  const album = (slug: string, query: Record<string, string> = {}) => ({ params: Promise.resolve({ slug, gallerySlug: 'day-1' }), searchParams: Promise.resolve(query) })

  it('the resolver flags an invite-only event and still resolves it (invitees keep access)', async () => {
    const { resolvePublicEvent } = await import('@/features/public-gallery/services/publicGalleryService')
    expect(await resolvePublicEvent('gala')).toMatchObject({ eventSlug: 'gala', isPrivate: true })
    expect(await resolvePublicEvent('galalive')).toMatchObject({ isPrivate: true })
    expect(await resolvePublicEvent('open')).toMatchObject({ eventSlug: 'open', isPrivate: false })
    expect(await resolvePublicEvent('draft')).toBeNull()                       // the access boundary is unchanged
    expect(await resolvePublicEvent('nope')).toBeNull()
  })

  it('public event gallery with photos: index, follow (unchanged)', async () => {
    const { generateMetadata } = await indexPage()
    expect((await generateMetadata(idx('open'))).robots).toEqual({ index: true, follow: true })
    h.galleryPhotos = 0
    expect((await generateMetadata(idx('open'))).robots).toEqual({ index: false, follow: true })
  })

  it('private event gallery: noindex, nofollow — completed or still live, with photos or without', async () => {
    const { generateMetadata } = await indexPage()
    for (const slug of ['gala', 'galalive']) {
      expect((await generateMetadata(idx(slug))).robots, slug).toEqual({ index: false, follow: false })
    }
    h.galleryPhotos = 0
    expect((await generateMetadata(idx('gala'))).robots).toEqual({ index: false, follow: false })
  })

  it('private gallery album page (and every ?album= view): noindex, nofollow; public album unchanged', async () => {
    const { generateMetadata } = await albumPage()
    expect((await generateMetadata(album('gala'))).robots).toEqual({ index: false, follow: false })
    expect((await generateMetadata(album('gala', { album: 'finish' }))).robots).toEqual({ index: false, follow: false })
    expect((await generateMetadata(album('galalive'))).robots).toEqual({ index: false, follow: false })
    expect((await generateMetadata(album('open'))).robots).toEqual({ index: true, follow: true })
  })

  it('an invited visitor still gets the private gallery pages; a non-public event still 404s', async () => {
    const { default: IndexPage } = await indexPage()
    const { default: AlbumPage } = await albumPage()
    await expect(IndexPage(idx('gala'))).resolves.toBeTruthy()
    await expect(AlbumPage(album('gala'))).resolves.toBeTruthy()
    await expect(AlbumPage(album('gala', { album: 'finish' }))).resolves.toBeTruthy()
    await expect(IndexPage(idx('draft'))).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(AlbumPage(album('draft'))).rejects.toThrow('NEXT_NOT_FOUND')
    await expect(IndexPage(idx('nope'))).rejects.toThrow('NEXT_NOT_FOUND')
    // a non-public event's metadata is noindex, nofollow too (unchanged)
    const { generateMetadata } = await indexPage()
    expect((await generateMetadata(idx('draft'))).robots).toEqual({ index: false, follow: false })
  })
})

// ═══ SEO-19 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-19 · ticket page metadata names no person', () => {
  const md = async (registrationId: string) => {
    const { generateMetadata } = await import('@/app/tickets/[registrationId]/page')
    return generateMetadata({ params: Promise.resolve({ registrationId }), searchParams: Promise.resolve({}) })
  }
  const PERSONAL = ['Priya Raman', 'priya.raman@example.com', '+91 98765 43210', 'RD-TCK-0042']
  const reg = {
    eventSlug: 'open', eventName: 'Open Run', status: 'confirmed', ticketCode: 'RD-TCK-0042',
    attendee: { name: 'Priya Raman', email: 'priya.raman@example.com', phone: '+91 98765 43210' },
  }

  it('a found ticket: generic description, no attendee detail anywhere in the metadata, noindex, nofollow', async () => {
    h.regs = { regAbc123: reg }
    const m = await md('regAbc123')
    const flat = JSON.stringify(m)
    for (const p of PERSONAL) expect(flat, p).not.toContain(p)
    expect(m.description).toBe('An event ticket issued through RegisterDesk. Present the QR code or ticket ID at the entry gate.')
    expect(m.title).toBe('Ticket – Open Run – RegisterDesk')
    expect(m.robots).toEqual({ index: false, follow: false })
    expect(m.openGraph).toBeUndefined()                                    // no social tags of its own
    expect(m.twitter).toBeUndefined()
  })
  it('every other branch is noindex, nofollow: malformed id, missing ticket, failed read', async () => {
    expect((await md('bad/id')).robots).toEqual({ index: false, follow: false })
    expect((await md('regMissing1')).robots).toEqual({ index: false, follow: false })
    h.regReadFails = true
    const failed = await md('regAbc123')
    expect(failed.robots).toEqual({ index: false, follow: false })
    expect(failed.title).toBe('Ticket Not Found – RegisterDesk')
  })
  it('the description never reads the attendee (source)', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync('app/tickets/[registrationId]/page.tsx', 'utf8')
    const meta = src.slice(src.indexOf('export async function generateMetadata'), src.indexOf('// ─── Page'))
    expect(meta).not.toMatch(/attendee/)
  })
})

// ═══ SEO-06 ══════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-06 · leaderboards public but noindex, follow', () => {
  const lb = () => import('@/app/results/[eventSlug]/[passSlug]/page')
  const params = { params: Promise.resolve({ eventSlug: 'run', passSlug: '10k' }) }

  it('leaderboard metadata is noindex, follow (and keeps its canonical)', async () => {
    const { generateMetadata } = await lb()
    const m = await generateMetadata(params as never)
    expect(m.robots).toEqual({ index: false, follow: true })
    expect(String(m.alternates?.canonical)).toMatch(/\/results\/run\/10k$/)
  })
  it('every page / search state renders publicly (no login) and shares that one metadata', async () => {
    const { default: Page, generateMetadata } = await lb()
    for (const q of [{}, { after: 'garbage' }, { before: 'garbage' }, { q: '101' }, { q: 'Runner' }]) {
      await expect(Page({ ...params, searchParams: Promise.resolve(q) } as never), JSON.stringify(q)).resolves.toBeTruthy()
    }
    // generateMetadata takes ONE argument; RD-SEO-8F.1 · SEO-30 — it reads searchParams only to decide whether to declare
    // the self-canonical (page one). No query string can change the directive.
    expect(generateMetadata.length).toBe(1)
    for (const q of [{}, { after: 'garbage' }, { before: 'garbage' }, { q: '101' }, { q: 'Runner' }]) {
      expect((await generateMetadata({ ...params, searchParams: Promise.resolve(q) } as never)).robots, JSON.stringify(q)).toEqual({ index: false, follow: true })
    }
  })
  it('a missing race keeps noindex, follow', async () => {
    h.noBoard = true
    const { generateMetadata } = await lb()
    expect((await generateMetadata(params as never)).robots).toEqual({ index: false, follow: true })
  })
  it('the runner page keeps noindex, follow; the event results page stays indexable', async () => {
    const { generateMetadata: runner } = await import('@/app/results/[eventSlug]/[passSlug]/[bibNumber]/page')
    expect((await runner({ params: Promise.resolve({ eventSlug: 'run', passSlug: '10k', bibNumber: '101' }) })).robots).toEqual({ index: false, follow: true })
    const { generateMetadata: event } = await import('@/app/results/[eventSlug]/page')
    expect((await event({ params: Promise.resolve({ eventSlug: 'run' }) })).robots).toBeUndefined()   // site default: index, follow
  })
})

// ═══ Sitemap ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('sitemap · no leaderboard, no gallery, no private event', () => {
  it('lists /results/{event} only — never /results/{event}/{race} — and no /gallery URL of any event', async () => {
    const future = { eventDetails: { schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' } } }
    h.liveEvents = [
      { id: 'open-live', data: { lifecycleStatus: 'published', visibility: 'public', ...future } },
      { id: 'gala-live', data: { lifecycleStatus: 'published', visibility: 'private', ...future } },
    ]
    h.events = { ...h.events, run: { lifecycleStatus: 'completed', visibility: 'public' } }
    h.snapshots = [
      { id: 'run-10k', data: { eventSlug: 'run',  passSlug: '10k', publishedAt: null } },
      { id: 'run-5k',  data: { eventSlug: 'run',  passSlug: '5k',  publishedAt: null } },
      { id: 'gala-5k', data: { eventSlug: 'gala', passSlug: '5k',  publishedAt: null } },
    ]
    const { default: sitemap } = await import('@/app/sitemap')
    const urls = (await sitemap()).map(e => e.url.replace(PUBLIC_BASE_URL, '') || '/')
    expect(urls.filter(u => u.startsWith('/results/'))).toEqual(['/results/run'])
    expect(urls.some(u => /^\/results\/[^/]+\/[^/]+/.test(u))).toBe(false)
    expect(urls.some(u => u.includes('/gallery'))).toBe(false)
    expect(urls).toContain('/events/open-live')
    expect(urls.some(u => u.includes('gala'))).toBe(false)
    expect(urls).toContain('/results')
  })
})
