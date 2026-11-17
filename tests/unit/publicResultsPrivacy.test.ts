// RBC release prep (2026-11-10, owner-approved) — race results are public ONLY for an event whose results the public
// may see: publicly viewable (lifecycle allow-list, not taken down) AND not private (lib/events/publicResultsGate).
// Exercised through the REAL pages, route, service and sitemap with the data layer mocked:
//   • /results/{event}, /results/{event}/{race}, /results/{event}/{race}/{bib} → 404 (notFound) for private / draft /
//     archived / taken-down / deleted events — and nothing is read from the result snapshots for them;
//   • the public finisher-badge route → 404, no badge rendered or read;
//   • the /results landing list and the event-page banner (getRecentResults / getEventResults) omit them;
//   • app/sitemap.ts lists results only for those events; each Firestore source fails independently;
//     Solutions + Platform URLs, the conditional /events /results /causes entries, and no duplicate <loc>;
//   • the donation receipt declares NO canonical and stays noindex, nofollow.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const h = vi.hoisted(() => ({
  events: {} as Record<string, Record<string, unknown> | undefined>,   // events/{slug} raw documents
  snapshotReads: 0,
  badgeCalls: 0,
  fail: new Set<string>(),                                              // sitemap sources that throw
  getAllFail: false,
  liveEvents: [] as Array<{ id: string; data: Record<string, unknown> }>,
  snapshots:  [] as Array<{ id: string; data: Record<string, unknown> }>,
  campaigns:  [] as Array<{ id: string; data: Record<string, unknown> }>,
}))

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))

// ── data layer ────────────────────────────────────────────────────────────────────────────────────────────────────────
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async (slug: string) => {
    const raw = h.events[slug]
    return raw ? { slug, ...raw, lifecycleStatus: (raw.lifecycleStatus as string) ?? 'published' } : null
  },
}))
const race = (eventSlug: string, passSlug = '10k') => ({ eventSlug, passSlug, passName: '10K', eventName: `Event ${eventSlug}`, eventDate: '2026-08-22', finisherCount: 1 })
const snapshot = (eventSlug: string, passSlug = '10k') => ({ snapshotId: `s_${eventSlug}`, version: 1, race: race(eventSlug, passSlug) })
vi.mock('@/features/race-operations/utils/publicProjection', () => ({ toPublicRace: (s: { race: unknown }) => s.race }))
vi.mock('@/features/race-operations/repositories/snapshotRepo', () => ({
  listRecentResultEvents: async () => { h.snapshotReads++; return ['pub', 'priv', 'gone', 'down'].map(s => race(s)) },
  listLiveRacesForEvent:  async (s: string) => { h.snapshotReads++; return [snapshot(s)] },
  getLiveSnapshot:        async (s: string, p: string) => { h.snapshotReads++; return snapshot(s, p) },
  fetchLeaderboardPage:   async () => { h.snapshotReads++; return { rows: [{ bib: '101', name: 'Runner One' }], nextCursor: null, prevCursor: null } },
  fetchByBib:             async () => { h.snapshotReads++; return { bib: '101', name: 'Runner One' } },
  fetchSplitsByBib:       async () => { h.snapshotReads++; return null },
  searchByNamePrefix:     async () => { h.snapshotReads++; return [] },
}))
vi.mock('@/features/finisher-badges/services/badgeService', () => ({
  ensureBadge: async () => { h.badgeCalls++; return { ok: true, value: { badge: { bibNumber: '101' } } } },
  readBadgeBytes: async () => { h.badgeCalls++; return new Uint8Array([1]) },
}))

// ── sitemap's Firestore + config ─────────────────────────────────────────────────────────────────────────────────────
// RD-SEO-8F.1 · SEO-12 — the runtime branding override mocked below is NO LONGER read for public URLs; output uses PUBLIC_BASE_URL.
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => ({ baseUrl: 'https://rd.test', platformName: 'RegisterDesk' }) }))
import { PUBLIC_BASE_URL } from '@/lib/seo/canonicalBase'
vi.mock('@/lib/campaigns/linkedEventGate', () => ({ linkedEventSlugOf: () => null, linkedEventsAllowingCampaigns: async () => new Set<string>() }))
vi.mock('@/lib/firebase/admin', () => {
  const rows = (name: string) => name === 'events' ? h.liveEvents : name === 'raceResultSnapshots' ? h.snapshots : name === 'donationCampaigns' ? h.campaigns : []
  const query = (name: string) => {
    const q = {
      where: () => q, select: () => q, limit: () => q, orderBy: () => q,
      get: async () => {
        if (h.fail.has(name)) throw Object.assign(new Error(`unavailable ${name}`), { code: 14 })
        return { docs: rows(name).map(r => ({ id: r.id, data: () => r.data })) }
      },
    }
    return q
  }
  return { adminAuth: {}, adminDb: {
    collection: (name: string) => query(name),
    doc: (p: string) => ({ path: p }),
    getAll: async (...refs: Array<{ path: string }>) => {
      if (h.getAllFail) throw Object.assign(new Error('getAll failed'), { code: 14 })
      return refs.map(r => { const d = h.events[r.path.split('/')[1]]; return { exists: !!d, data: () => d } })
    },
  } }
})

const { eventResultsArePublic, rawEventResultsArePublic } = await import('@/lib/events/publicResultsGate')
const svc = await import('@/features/race-operations/services/publicResults')

const PUBLIC  = { lifecycleStatus: 'completed', visibility: 'public' }
const STATES: Record<string, Record<string, unknown> | undefined> = {
  pub:      PUBLIC,
  legacy:   { status: 'published' },                                             // no lifecycleStatus, no visibility
  priv:     { lifecycleStatus: 'completed', visibility: 'private' },
  draft:    { lifecycleStatus: 'draft', visibility: 'public' },
  archived: { lifecycleStatus: 'archived', visibility: 'public' },
  down:     { lifecycleStatus: 'completed', visibility: 'public', moderationStatus: 'taken_down' },
  gone:     undefined,                                                             // deleted
}
const NOT_PUBLIC = ['priv', 'draft', 'archived', 'down', 'gone']

beforeEach(() => {
  h.events = { ...STATES }; h.snapshotReads = 0; h.badgeCalls = 0; h.fail = new Set(); h.getAllFail = false
  h.liveEvents = []; h.snapshots = []; h.campaigns = []
})

describe('the gate reuses the existing event rules', () => {
  it('public = publicly viewable (lifecycle allow-list, not taken down) AND not private', () => {
    expect(eventResultsArePublic({ lifecycleStatus: 'completed', visibility: 'public' })).toBe(true)
    expect(eventResultsArePublic({ lifecycleStatus: 'published' })).toBe(true)
    expect(eventResultsArePublic({ lifecycleStatus: 'cancelled' })).toBe(true)
    expect(eventResultsArePublic({ lifecycleStatus: 'completed', visibility: 'private' })).toBe(false)
    for (const l of ['draft', 'pending_review', 'changes_requested', 'unpublished', 'archived', 'anything'])
      expect(eventResultsArePublic({ lifecycleStatus: l as never }), l).toBe(false)
    expect(eventResultsArePublic({ lifecycleStatus: 'completed', moderationStatus: 'taken_down' })).toBe(false)
    expect(eventResultsArePublic(null)).toBe(false)
  })
  it('raw documents are judged with the lifecycle getEventBySlug derives', () => {
    expect(rawEventResultsArePublic(STATES.pub)).toBe(true)
    expect(rawEventResultsArePublic(STATES.legacy)).toBe(true)
    for (const s of NOT_PUBLIC) expect(rawEventResultsArePublic(STATES[s]), s).toBe(false)
  })
})

describe('result pages: a real 404 for private and non-public events, and no snapshot is read', () => {
  const pages = {
    event:  () => import('@/app/results/[eventSlug]/page'),
    race:   () => import('@/app/results/[eventSlug]/[passSlug]/page'),
    runner: () => import('@/app/results/[eventSlug]/[passSlug]/[bibNumber]/page'),
  }
  const params = (eventSlug: string) => ({ params: Promise.resolve({ eventSlug, passSlug: '10k', bibNumber: '101' }), searchParams: Promise.resolve({}) })
  for (const [name, load] of Object.entries(pages)) {
    for (const slug of NOT_PUBLIC) {
      it(`${name} page · ${slug} → notFound in metadata AND body, zero snapshot reads`, async () => {
        const mod = await load() as { generateMetadata: (a: unknown) => Promise<unknown>; default: (a: unknown) => Promise<unknown> }
        await expect(mod.generateMetadata(params(slug))).rejects.toThrow('NEXT_NOT_FOUND')
        await expect(mod.default(params(slug))).rejects.toThrow('NEXT_NOT_FOUND')
        expect(h.snapshotReads).toBe(0)
      })
    }
    it(`${name} page · a public event still gets its metadata (results stay public)`, async () => {
      const mod = await load() as { generateMetadata: (a: unknown) => Promise<{ title?: unknown }> }
      const md = await mod.generateMetadata(params('pub'))
      // each page titles itself its own way (event / race / runner name) — what matters is a real, non-404 title
      expect(String(md.title)).toMatch(name === 'runner' ? /Runner One/ : /Event pub/)
      expect(String(md.title)).not.toMatch(/not found/i)
    })
  }
})

describe('finisher badge route: same gate, nothing rendered or read for a non-public event', () => {
  it.each(NOT_PUBLIC)('%s → 404', async slug => {
    const { GET } = await import('@/app/api/public/badges/[eventSlug]/[passSlug]/[bibNumber]/route')
    const res = await GET(new Request(`https://rd.test/api/public/badges/${slug}/10k/101`) as never, { params: Promise.resolve({ eventSlug: slug, passSlug: '10k', bibNumber: '101' }) })
    expect(res.status).toBe(404)
    expect(h.badgeCalls).toBe(0)
  })
  it('a public event still gets its badge', async () => {
    const { GET } = await import('@/app/api/public/badges/[eventSlug]/[passSlug]/[bibNumber]/route')
    const res = await GET(new Request('https://rd.test/api/public/badges/pub/10k/101') as never, { params: Promise.resolve({ eventSlug: 'pub', passSlug: '10k', bibNumber: '101' }) })
    expect(res.status).toBe(200)
  })
})

describe('service: the /results landing list and the event-page banner omit non-public events', () => {
  it('getRecentResults keeps only public events', async () => {
    expect((await svc.getRecentResults()).map(r => r.eventSlug)).toEqual(['pub'])
  })
  it('getEventResults / getLeaderboard / searchRace / getRunnerResult answer null for every non-public event', async () => {
    for (const s of NOT_PUBLIC) {
      expect(await svc.getEventResults(s), s).toBeNull()
      expect(await svc.getLeaderboard(s, '10k'), s).toBeNull()
      expect(await svc.searchRace(s, '10k', 'run'), s).toBeNull()
      expect(await svc.getRunnerResult(s, '10k', '101'), s).toBeNull()
    }
    expect(h.snapshotReads).toBe(0)
    expect(await svc.getEventResults('pub')).not.toBeNull()
  })
})

describe('sitemap', () => {
  const future = { eventDetails: { schedule: { startDate: '2099-01-01', timezone: 'Asia/Kolkata' } } }
  const seed = () => {
    h.liveEvents = [
      { id: 'live-a', data: { lifecycleStatus: 'published', visibility: 'public', ...future } },
      { id: 'live-private', data: { lifecycleStatus: 'published', visibility: 'private', ...future } },
    ]
    h.snapshots = ['pub', 'priv', 'archived', 'down', 'draft', 'gone'].flatMap(s => [
      { id: `${s}-10k`, data: { eventSlug: s, passSlug: '10k', publishedAt: null } },
      { id: `${s}-5k`,  data: { eventSlug: s, passSlug: '5k',  publishedAt: null } },
    ])
    h.campaigns = [{ id: 'cause-1', data: { status: 'active', visibility: 'public' } }]
  }
  const urls = async () => {
    const { default: sitemap } = await import('@/app/sitemap')
    return (await sitemap()).map(e => e.url.replace(PUBLIC_BASE_URL, '') || '/')
  }

  // RD-SEO-8A · SEO-06 (owner decision, 2026-11-16) — race leaderboards are public but `noindex, follow`, so the
  // sitemap lists the EVENT results page only (it previously listed /results/pub/10k and /results/pub/5k as well).
  it('results only for publicly viewable, non-private events — the event URL, never a race leaderboard', async () => {
    seed()
    const u = await urls()
    expect(u.filter(x => x.startsWith('/results/')).sort()).toEqual(['/results/pub'])
    for (const s of ['priv', 'archived', 'down', 'draft', 'gone']) expect(u.some(x => x.startsWith(`/results/${s}`)), s).toBe(false)
  })
  it('the Solutions and Platform pages are listed; only live public events', async () => {
    seed()
    const u = await urls()
    for (const p of ['/solutions/sports', '/solutions/conferences', '/solutions/schools', '/solutions/corporate', '/solutions/fundraisers',
      '/event-management-software', '/event-registration-platform', '/event-ticketing-platform', '/event-booking-platform', '/qr-code-event-check-in', '/marathon-registration'])
      expect(u, p).toContain(p)
    expect(u).toContain('/events/live-a')
    expect(u).not.toContain('/events/live-private')
  })
  it('/events, /results and /causes are listed only while they have content', async () => {
    seed()
    let u = await urls()
    expect(u).toEqual(expect.arrayContaining(['/events', '/results', '/causes']))
    h.liveEvents = []; h.snapshots = h.snapshots.filter(s => s.data.eventSlug === 'priv'); h.campaigns = []
    u = await urls()
    for (const p of ['/events', '/results', '/causes']) expect(u, p).not.toContain(p)
  })
  it('each Firestore source fails on its own — the others still appear (and a failed source fails open for its index page)', async () => {
    seed(); h.fail.add('events')
    let u = await urls()
    expect(u).not.toContain('/events/live-a')
    expect(u).toContain('/results/pub'); expect(u).toContain('/campaign/cause-1')
    expect(u).toContain('/events')                                   // unknown → listed, as its own page decides
    seed(); h.fail = new Set(['raceResultSnapshots'])
    u = await urls()
    expect(u).toContain('/events/live-a'); expect(u).toContain('/campaign/cause-1')
    expect(u.some(x => x.startsWith('/results/'))).toBe(false)
    seed(); h.fail = new Set(); h.getAllFail = true                  // the results gate read fails → no results listed
    u = await urls()
    expect(u.some(x => x.startsWith('/results/'))).toBe(false)
    expect(u).toContain('/events/live-a')
    seed(); h.getAllFail = false; h.fail = new Set(['donationCampaigns'])
    u = await urls()
    expect(u).toContain('/events/live-a'); expect(u).toContain('/results/pub')
    expect(u.some(x => x.startsWith('/campaign/'))).toBe(false)
  })
  it('a failure is logged with the source name and the error code only', async () => {
    seed(); h.fail.add('events')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await urls()
    expect(spy).toHaveBeenCalledWith('[sitemap] events source unavailable — its URLs are omitted this run', { code: 14 })
    spy.mockRestore()
  })
  it('no duplicate <loc>', async () => {
    seed(); h.snapshots.push({ id: 'dup', data: { eventSlug: 'pub', passSlug: '10k', publishedAt: null } })
    const u = await urls()
    expect(new Set(u).size).toBe(u.length)
  })
})

describe('donation receipt: no canonical, still noindex + nofollow', () => {
  it('buildMetadata with path null declares no canonical and no og:url', async () => {
    const { buildMetadata } = await import('@/lib/marketing/seo')
    const md = buildMetadata({ title: 't', description: 'd', path: null, noIndex: true })
    expect(md.alternates).toBeUndefined()
    expect((md.openGraph as { url?: unknown }).url).toBeUndefined()
    expect(md.robots).toEqual({ index: false, follow: false })
    // every other caller is unchanged
    expect(String(buildMetadata({ title: 't', description: 'd', path: '/pricing' }).alternates?.canonical)).toMatch(/\/pricing$/)
  })
  it('the receipt page uses it — /donations is gone', () => {
    const src = readFileSync(path.join(process.cwd(), 'app/donations/receipt/[receiptId]/page.tsx'), 'utf8')
    expect(src).toMatch(/path:\s+null,\s*\n\s*noIndex:\s+true,/)
    expect(src).not.toContain("path:        '/donations'")
  })
})
