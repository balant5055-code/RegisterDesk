// RD-SEO-8E (2026-11-17) — Phase 8E: content, brand identity and India-wide SEO.
//
//   SEO-09 · marketing claims match the code: no speaker/sponsor applications, no attendee session picking,
//            no session check-in, no "approved email list" access, no conference-template-only track filter;
//            event types described so they are true whatever the Super Admin release switch says.
//            The CODE facts behind each removal are pinned too — when one changes, this file fails and the
//            copy can be restored deliberately.
//   SEO-21 · the six commercial pages keep distinct intents; no FAQ question repeats across them or /support.
//   SEO-22 · the homepage owns the brand, not /event-management-software's head term.
//   SEO-23 · no typed registration count in marketing copy; the free allowance defers to /pricing.
//   SEO-33 · titles name pages the way their URL / breadcrumb do; event breadcrumbs use the chip labels.
//   SEO-34 · one brand name, one descriptor, one tagline; manifest colour = theme-color; still no sameAs.
//   SEO-12 · no route declares its own base URL.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { COMMERCIAL_PAGES, COMMERCIAL_PAGE_LIST } from '@/content/marketing/commercial-pages'
import { SOLUTION_PAGES } from '@/content/marketing/solution-pages'
import { FAQ_ITEMS } from '@/content/marketing/faq'
import { DISCOVERY_CATEGORIES } from '@/components/marketing/discovery/discoveryTaxonomy'
import { buildEventBreadcrumbs } from '@/lib/events/breadcrumbs'
import { organizationJsonLd, websiteJsonLd } from '@/lib/marketing/seo'
import { BRAND_TAGLINE } from '@/components/marketing/BrandLockup'
import { PLATFORM_PAGES } from '@/components/marketing/PlatformPageLinks'
import { DEFAULT_EVENT_TYPE_AVAILABILITY } from '@/lib/events/eventTypeAvailability'

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const code = (s: string) => s.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Every public marketing string the six commercial pages, five solution pages and the shared FAQ render. */
const CORPUS = JSON.stringify([COMMERCIAL_PAGES, SOLUTION_PAGES, FAQ_ITEMS])
const PRICING_FEATURES = code(read('app/pricing/page.tsx'))
const HOME = code(read('app/page.tsx')) + code(read('components/discovery/home/HomeHero.tsx')) + code(read('components/marketing/PlatformPageLinks.tsx'))

const norm = (q: string) => q.toLowerCase().replace(/[^a-z ]/g, '').replace(/ +/g, ' ').trim()

// ═══ SEO-09 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-09 · claims the product does not support are gone', () => {
  const BANNED: [RegExp, string][] = [
    [/session check-?in/i, 'session check-in (no screen calls /api/checkin/session)'],
    [/into (individual )?(conference )?sessions/i, 'checking delegates into sessions'],
    [/session door/i, 'scanning at the session door'],
    [/per-session capacity/i, 'per-session capacity enforced on attendee picks'],
    [/(pick|choose) (the |their )?sessions/i, 'delegates choosing sessions at registration'],
    [/speakers? (and sponsors? )?appl(y|ications?)/i, 'speaker applications'],
    [/sponsor(ship)? applications?/i, 'sponsor applications'],
    [/apply (online|through their own pages)/i, 'online applications'],
    [/approved (list of )?email|approved guest list|approved participant/i, 'approved-contact access'],
    [/filter for each track/i, 'the conference-template-only track filter'],
  ]
  for (const [re, what] of BANNED) {
    it(`no marketing copy claims ${what}`, () => {
      expect(CORPUS).not.toMatch(re)
      expect(HOME).not.toMatch(re)
    })
  }

  it('the pricing feature list no longer offers speaker or sponsorship applications (Sponsor Display stays)', () => {
    expect(PRICING_FEATURES).not.toContain("'Speaker Applications'")
    expect(PRICING_FEATURES).not.toContain("'Sponsorship Applications'")
    expect(PRICING_FEATURES).toContain("'Sponsor Display'")
  })

  it('the event-types answer is true whatever the release switch says', () => {
    const a = FAQ_ITEMS.find(i => i.question === 'What types of events can I manage?')!.answer
    expect(DEFAULT_EVENT_TYPE_AVAILABILITY.conference).toBe(false)          // why it cannot promise a conference TYPE
    expect(DEFAULT_EVENT_TYPE_AVAILABILITY.custom).toBe(true)
    expect(a).toMatch(/Sports events and fundraisers have their own event type/)
    expect(a).toMatch(/runs as a custom event/)
    for (const f of ['Conferences', 'corporate events', 'workshops', 'expos', 'Rotary and community events', 'marathons'])
      expect(a).toContain(f)
  })

  // ── the code facts each removal rests on (tripwires: restore the copy when one of these changes) ──
  it('FACT: no organizer screen can switch speaker/sponsor applications on (the default is off)', () => {
    expect(read('components/wizard/eventDetailsConfig.ts')).toContain("speaker: { enabled: false, closingDate: '', message: '' }")
    const writers = walk('app').concat(walk('components'), walk('features'))
      .filter(f => /\.tsx$/.test(f) && /applications\.(speaker|sponsor)\.enabled\s*[:=]|setApplications|applications:\s*\{\s*speaker:\s*\{\s*enabled:\s*true/.test(read(f)))
    expect(writers).toEqual([])
  })

  it('FACT: the public registration form sends no session selection', () => {
    expect(read('app/events/[slug]/register/RegisterClient.tsx')).not.toContain('selectedSessions')
  })

  it('FACT: no screen calls the session check-in route', () => {
    const callers = walk('app').concat(walk('components'), walk('features'), walk('lib'))
      .filter(f => /\.(tsx?|jsx?)$/.test(f) && !f.startsWith('app/api/checkin/session') && read(f).includes('/api/checkin/session'))
    expect(callers).toEqual([])
  })

  it('FACT: an approved-contact list is presented as open registration; only an invite code gates', () => {
    expect(read('lib/events/eventPageProps.ts')).toContain("const type = ac?.type === 'invite_code' ? ac.type : 'open'")
  })
})

// ═══ SEO-21 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-21 · six distinct commercial pages', () => {
  it('six pages, each with its own title, description, hero headline and overview title', () => {
    expect(COMMERCIAL_PAGE_LIST).toHaveLength(6)
    for (const key of ['title', 'description'] as const)
      expect(new Set(COMMERCIAL_PAGE_LIST.map(p => p.seo[key])).size, key).toBe(6)
    expect(new Set(COMMERCIAL_PAGE_LIST.map(p => p.hero.headline)).size).toBe(6)
    expect(new Set(COMMERCIAL_PAGE_LIST.map(p => p.overview!.title)).size).toBe(6)
  })

  it('no overview paragraph is repeated on another commercial page', () => {
    const paras = COMMERCIAL_PAGE_LIST.flatMap(p => p.overview!.paragraphs)
    expect(new Set(paras).size).toBe(paras.length)
  })

  it('no FAQ question appears on two commercial pages, or repeats a /support question', () => {
    const support = new Set(FAQ_ITEMS.map(i => norm(i.question)))
    const seen = new Map<string, string>()
    for (const p of COMMERCIAL_PAGE_LIST) for (const f of p.faqs ?? []) {
      const q = norm(f.question)
      expect(seen.get(q), `"${f.question}" on ${p.slug} and ${seen.get(q)}`).toBeUndefined()
      expect(support.has(q), `"${f.question}" duplicates /support`).toBe(false)
      seen.set(q, p.slug)
    }
  })

  it('the questions /support already answers were replaced, not just reworded', () => {
    const all = COMMERCIAL_PAGE_LIST.flatMap(p => (p.faqs ?? []).map(f => f.question))
    for (const gone of ['Can I manage several events at the same time?', 'Can my team work on an event with me?',
      'Can I export the list of registrations?', 'How do attendees pay for tickets?', 'Do attendees need to download an app to book?'])
      expect(all).not.toContain(gone)
  })

  it('every page keeps substantial prose, a workflow, use cases and a call to action', () => {
    for (const p of COMMERCIAL_PAGE_LIST) {
      const words = p.overview!.paragraphs.join(' ').split(/\s+/).length
      expect(words, p.slug).toBeGreaterThan(150)
      expect(p.workflow!.steps.length, p.slug).toBeGreaterThanOrEqual(5)
      expect(p.useCases.items.length, p.slug).toBeGreaterThanOrEqual(3)
      expect(p.cta.primaryCta, p.slug).toBe('startFree')
    }
  })

  it('the solution pages the audit called thin now have a workflow; sports leaves race detail to the marathon page', () => {
    for (const k of ['schools', 'corporate'] as const) expect(SOLUTION_PAGES[k].workflow?.steps.length, k).toBeGreaterThanOrEqual(5)
    const sports = JSON.stringify(SOLUTION_PAGES.sports)
    expect(sports).toMatch(/team/)
    expect(sports).toMatch(/described on the marathon registration page/)
    expect((SOLUTION_PAGES.sports.faqs ?? []).map(f => f.question)).not.toContain('Can I publish results for a race?')
    expect(SOLUTION_PAGES.sports.related!.links.map(l => l.href)).toContain('/marathon-registration')
  })

  it('India relevance is stated as fact (rupees, UPI, GST, WhatsApp), with no market claims', () => {
    const m = JSON.stringify(COMMERCIAL_PAGES.management)
    expect(m).toMatch(/organizers in India/)
    expect(m).toMatch(/rupees through Razorpay/)
    expect(m).toMatch(/UPI ID/)
    expect(CORPUS).not.toMatch(/India['’]s (leading|largest|best|#1|number one)|market leader|trusted by [0-9]|[0-9][0-9,]*\+? (organi[sz]ers|customers|events hosted)/i)
  })
})

// ═══ SEO-22 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-22 · the homepage owns the brand', () => {
  const page = code(read('app/page.tsx'))
  it('title leads with RegisterDesk and leaves "Event Management" to /event-management-software', () => {
    const title = page.match(/title:\s*'([^']+)'/)![1]
    expect(title.startsWith('RegisterDesk')).toBe(true)
    expect(title).not.toMatch(/event management/i)
    expect(COMMERCIAL_PAGES.management.seo.title).toMatch(/^Event Management Software/)
  })
  it('the h1 names the brand and the product', () => {
    const hero = code(read('components/discovery/home/HomeHero.tsx'))
    expect(hero).toContain('{SITE.name}</span>')
    expect(hero).toContain('Event Registration, Ticketing &amp; Check-in Platform for India')
  })
  it('the organizer band explains the range of events and links all six commercial pages', () => {
    const band = code(read('components/marketing/PlatformPageLinks.tsx'))
    for (const t of ['conferences', 'corporate events', 'workshops', 'expos', 'Rotary and community events', 'college fests', 'marathons', 'fundraisers'])
      expect(band).toContain(t)
    expect(PLATFORM_PAGES.map(p => p.href).sort()).toEqual(COMMERCIAL_PAGE_LIST.map(p => p.path!).sort())
  })
})

// ═══ SEO-23 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-23 · no hardcoded registration counts', () => {
  it('no marketing copy types a number of registrations, attendees or participants', () => {
    expect(CORPUS).not.toMatch(/[0-9][0-9,]* (free )?(registrations|attendees|participants|registrants)/i)
    expect(HOME).not.toMatch(/[0-9][0-9,]* (free )?(registrations|attendees|participants)/i)
  })
  it('the free-events answer names the allowance and defers to /pricing', () => {
    const f = FAQ_ITEMS.find(i => i.id === 'free-events')!
    expect(f.answer).not.toMatch(/[0-9]/)
    expect(f.answer).toMatch(/pricing page shows the current allowance/)
    expect(f.href).toBe('/pricing')
  })
})

// ═══ SEO-33 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-33 · labels, titles and breadcrumbs agree', () => {
  it('event breadcrumbs use the same category label as the /events chips', () => {
    for (const c of DISCOVERY_CATEGORIES) {
      const crumbs = buildEventBreadcrumbs(c.id, 'Probe Event')
      if (c.id === 'custom') { expect(crumbs.map(x => x.label)).toEqual(['Home', 'Events', 'Probe Event']); continue }
      expect(crumbs[2], c.id).toEqual({ label: c.label, href: `/events?type=${c.id}` })
    }
  })
  it('the ticketing and booking titles name the page as its URL and breadcrumb do', () => {
    expect(COMMERCIAL_PAGES.ticketing.seo.title).toContain(COMMERCIAL_PAGES.ticketing.breadcrumbLabel)
    expect(COMMERCIAL_PAGES.booking.seo.title).toContain(COMMERCIAL_PAGES.booking.breadcrumbLabel)
  })
  it('no title promises an app (check-in runs in the browser)', () => {
    for (const p of [...COMMERCIAL_PAGE_LIST, ...Object.values(SOLUTION_PAGES)]) expect(p.seo.title, p.slug).not.toMatch(/\bApp\b/)
  })
  it('the VISIBLE marketing breadcrumb names a solution/commercial page by its breadcrumbLabel, not its slug', () => {
    expect(code(read('components/marketing/solutions/SolutionPage.tsx'))).toContain('<PlatformHero hero={config.hero} breadcrumbLabel={config.breadcrumbLabel} />')
    expect(code(read('components/marketing/platform/PlatformHero.tsx'))).toContain('currentLabel={breadcrumbLabel}')
    const crumb = code(read('components/marketing/MarketingBreadcrumb.tsx'))
    expect(crumb).toContain('i === segments.length - 1 && currentLabel ? currentLabel :')
    expect(COMMERCIAL_PAGES.checkin.breadcrumbLabel).toBe('QR Code Event Check-in')   // not "Qr Code Event Check In"
  })
  it('public titles use one separator per pattern: "<page> | RegisterDesk" or "RegisterDesk – <what it is>"', () => {
    for (const f of ['app/results/page.tsx', 'app/results/[eventSlug]/page.tsx', 'app/results/[eventSlug]/[passSlug]/page.tsx',
      'app/results/[eventSlug]/[passSlug]/[bibNumber]/page.tsx', 'app/verify/certificate/[certificateId]/page.tsx', 'app/layout.tsx', 'app/page.tsx'])
      expect(code(read(f)), f).not.toMatch(/(—|–) RegisterDesk['`]/)
    expect(code(read('app/layout.tsx'))).toContain('const TITLE = `${NAME} – Event Registration, Ticketing & Check-in Platform`')
  })
  it('every title stays on-brand', () => {
    for (const p of [...COMMERCIAL_PAGE_LIST, ...Object.values(SOLUTION_PAGES)]) expect(p.seo.title, p.slug).toMatch(/\| RegisterDesk$/)
  })
})

// ═══ SEO-34 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-34 · one brand', () => {
  const DESCRIPTOR = /event registration, ticketing and check-in platform/i
  const org = organizationJsonLd() as Record<string, unknown>
  const manifest = JSON.parse(read('public/favicon/site.webmanifest')) as Record<string, string>
  const layout = code(read('app/layout.tsx'))

  it('RegisterDesk is the name; the typed variants are alternate names; still no sameAs', () => {
    expect(org.name).toBe('RegisterDesk')
    expect(org.alternateName).toEqual(['Register Desk', 'RegisterDesk.in'])
    expect(websiteJsonLd().name).toBe('RegisterDesk')
    expect(manifest.name).toBe('RegisterDesk')
    expect(JSON.stringify([org, websiteJsonLd()])).not.toContain('sameAs')
  })
  it('the structured-data slogan is the tagline the visible lockup prints', () => {
    expect(String(org.slogan).toLowerCase()).toBe(BRAND_TAGLINE.toLowerCase())
  })
  it('one descriptor: Organization, root metadata, web manifest and the homepage band', () => {
    expect(String(org.description)).toMatch(DESCRIPTOR)
    expect(layout).toMatch(DESCRIPTOR)
    expect(manifest.description).toMatch(DESCRIPTOR)
    expect(code(read('components/marketing/PlatformPageLinks.tsx'))).toMatch(DESCRIPTOR)
    expect(layout).not.toContain('all in one platform')
  })
  it('the manifest theme colour is the theme-color the pages declare', () => {
    expect(layout).toContain("themeColor: '#4F46E5'")
    expect(manifest.theme_color).toBe('#4F46E5')
  })
  it('no "complete platform" superlative survives in brand copy', () => {
    expect(read('content/marketing/footer.ts')).not.toMatch(/The complete/i)
  })
})

// ═══ SEO-12 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('SEO-12 · no route declares its own base URL', () => {
  it('nothing under app/ reads NEXT_PUBLIC_BASE_URL directly — lib/env (and the branding default) own it', () => {
    const offenders = walk('app').filter(f => /\.(tsx?|jsx?)$/.test(f) && read(f).includes('process.env.NEXT_PUBLIC_BASE_URL'))
    expect(offenders).toEqual([])
    for (const f of ['app/results/[eventSlug]/page.tsx', 'app/results/[eventSlug]/[passSlug]/page.tsx', 'app/results/[eventSlug]/[passSlug]/[bibNumber]/page.tsx'])
      expect(read(f), f).toContain("import { BASE_URL } from '@/lib/env'")
  })
})

function walk(dir: string, acc: string[] = []): string[] {
  for (const e of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) { if (!['node_modules', '.git'].includes(e.name) && !e.name.startsWith('.next')) walk(p, acc) }
    else acc.push(relative('.', p).split('\\').join('/'))
  }
  return acc
}
