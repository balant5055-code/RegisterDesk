// RD-SEO-8C (2026-11-16) — Phase 8C over REAL Firestore (emulator). Only `next/navigation` and the browser Firebase
// SDK (imported by client islands) are mocked; pages, queries and builders are real.
//
//   SEO-39       · /causes ItemList comes from the real listCampaigns query: active + public only, positions in order
//   DonateAction · stored active / paused / ended / private campaigns → markup only for the active public one
//   SEO-05       · a stored live results snapshot → the results page is a WebPage about the stored event's @id
//   SEO-31       · a stored private event's page emits no JSON-LD; a public one emits Event + Home → Events → event

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { isValidElement, type ReactElement, type ReactNode } from 'react'

vi.mock('next/navigation', () => ({
  notFound:        () => { throw new Error('NEXT_NOT_FOUND') },
  redirect:        vi.fn(),
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/firebase/auth', () => ({ auth: {} }))
vi.mock('@/components/event-templates/TemplateRouter', () => ({ TemplateRouter: () => null }))
vi.mock('@/components/report/ReportButton', () => ({ default: () => null }))

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `p8c${process.pid}`

function ldOf(node: ReactNode): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  const walk = (n: ReactNode): void => {
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (!isValidElement(n)) return
    const p = n.props as { type?: string; children?: ReactNode }
    if (n.type === 'script' && p.type === 'application/ld+json') {
      const html = renderToStaticMarkup(n)
      const body = html.slice(html.indexOf('>') + 1, html.search(/<\/script/i))
      const v = JSON.parse(body); (Array.isArray(v) ? v : [v]).forEach(x => out.push(x))
    }
    walk(p.children)
  }
  walk(node)
  return out
}

describeEmu('Phase 8C over the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let baseUrl = ''
  const docs: string[] = []
  const slug = (k: string) => `${P}-${k}`
  async function put(path: string, data: Record<string, unknown>) { docs.push(path); await adminDb.doc(path).set(data) }
  function campaign(k: string, status: string, visibility: string, publishedAt: Date) {
    return {
      slug: slug(k), uid: `${P}-org`, draftId: `${P}-draft-${k}`, campaignType: 'donation_only', eventSubtype: null, visibility,
      campaignDetails: {
        basics: { title: `Cause ${k}`, tagline: `Tagline ${k}`, story: 'Synthetic story' },
        media: { coverImageUrl: null, promoVideoUrl: null },
        beneficiary: { name: 'Synthetic Trust', type: 'organization', description: '', ngoName: '', ngoRegistrationNo: '' },
        goal: { targetAmountRupees: 1000, startDate: '2026-10-01', endDate: '2099-12-31', allowOverFunding: true, showGoalAmount: true },
        organizer: { name: 'Synthetic Org', email: 'org@rd.test', phone: '', website: '' },
        taxConfig: { enabled: false },
      },
      donationSettings: {
        amounts: { suggestedAmountsRupees: [100, 500], allowCustomAmount: true, minimumAmountRupees: 10, maximumAmountRupees: null },
        donorExperience: { allowAnonymous: true, allowDedications: true, allowMessages: true, showDonorNames: true, showDonorCount: true, thankYouMessage: '' },
        notifications: { onEveryDonation: true, milestoneAlerts: [] },
      },
      status, totalRaisedPaise: 0, donorCount: 0, publishedAt, updatedAt: publishedAt,
    }
  }
  const event = (k: string, visibility: string) => ({
    slug: slug(k), uid: `${P}-org`, draftId: `${P}-ev-${k}`, status: 'published', lifecycleStatus: 'published', visibility, eventType: 'sports',
    pricing: { eventType: 'free', passes: [] }, totalCapacity: null,
    eventDetails: {
      info: { name: `Run ${k}`, shortDesc: 'A synthetic run.' },
      schedule: { timezone: 'Asia/Kolkata', startDate: '2099-05-01', startTime: '06:00', endDate: '', endTime: '10:00' },
      venue: { type: 'physical', physical: { name: 'QA Grounds', city: 'Chennai', state: 'Tamil Nadu', country: 'IN' } },
      media: { coverBanner: { value: 'https://cdn.example.invalid/run.jpg' } },
    },
  })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ baseUrl } = await (await import('@/lib/config/resolveBrandingConfig')).getBrandingConfig())
    // Two active public causes (published far in the future so they sort first among anything else in the emulator)
    await put(`donationCampaigns/${slug('a1')}`, campaign('a1', 'active', 'public', new Date('2099-02-01T00:00:00Z')))
    await put(`donationCampaigns/${slug('a2')}`, campaign('a2', 'active', 'public', new Date('2099-03-01T00:00:00Z')))
    await put(`donationCampaigns/${slug('paused')}`, campaign('paused', 'paused', 'public', new Date('2099-04-01T00:00:00Z')))
    await put(`donationCampaigns/${slug('ended')}`, campaign('ended', 'ended', 'public', new Date('2099-04-02T00:00:00Z')))
    await put(`donationCampaigns/${slug('priv')}`, campaign('priv', 'active', 'private', new Date('2099-04-03T00:00:00Z')))
    await put(`events/${slug('pub')}`, event('pub', 'public'))
    await put(`events/${slug('inv')}`, event('inv', 'private'))
    const sid = `${slug('pub')}__10k`
    await put(`raceResultSnapshots/${sid}`, {
      snapshotId: sid, version: 1, schemaVersion: 1, status: 'live', eventSlug: slug('pub'), passSlug: '10k',
      eventName: 'Run pub', passName: '10K', eventDate: '2099-05-01', publishedAt: new Date('2099-05-02T00:00:00Z'), totalCount: 0, finisherCount: 0,
    })
  }, T)

  afterAll(async () => { for (const p of docs) await adminDb.doc(p).delete().catch(() => null) }, T)

  it('SEO-39 · /causes ItemList: only the active public causes, newest first, canonical URLs', async () => {
    const { default: Causes } = await import('@/app/causes/page')
    const [list] = ldOf(await Causes() as ReactElement)
    const mine = (list.itemListElement as { position: number; url: string; name: string }[]).filter(i => i.url.includes(P))
    expect(mine.map(i => i.url)).toEqual([`${baseUrl}/campaign/${slug('a2')}`, `${baseUrl}/campaign/${slug('a1')}`])
    expect(mine.map(i => i.name)).toEqual(['Cause a2', 'Cause a1'])
    const positions = (list.itemListElement as { position: number }[]).map(i => i.position)
    expect(positions).toEqual(positions.map((_, i) => i + 1))
    expect(list.numberOfItems).toBe(positions.length)
  }, T)

  it('DonateAction · only the active public campaign carries it', async () => {
    const { default: Page } = await import('@/app/campaign/[slug]/page')
    const ld = async (k: string) => ldOf(await Page({ params: Promise.resolve({ slug: slug(k) }) }) as ReactElement)
    const [a1] = await ld('a1')
    expect(a1['@type']).toBe('DonateAction')
    expect(a1.url).toBe(`${baseUrl}/campaign/${slug('a1')}`)
    for (const k of ['paused', 'ended', 'priv']) expect(await ld(k), k).toEqual([])
  }, T)

  it('SEO-05 · stored results snapshot → WebPage about the stored event @id', async () => {
    const { default: Page } = await import('@/app/results/[eventSlug]/page')
    const [page] = ldOf(await Page({ params: Promise.resolve({ eventSlug: slug('pub') }) }) as ReactElement)
    expect(page['@type']).toBe('WebPage')
    expect(page.about).toEqual({ '@id': `${baseUrl}/events/${slug('pub')}#event`, url: `${baseUrl}/events/${slug('pub')}`, name: 'Run pub' })
  }, T)

  it('SEO-31 · stored public event: Event @id + Home → Events → event; stored private event: no JSON-LD', async () => {
    const { default: EventPage } = await import('@/app/events/[slug]/page')
    const [ev, crumbs] = ldOf(await EventPage({ params: Promise.resolve({ slug: slug('pub') }) }) as ReactElement)
    expect(ev['@id']).toBe(`${baseUrl}/events/${slug('pub')}#event`)
    expect(ev.endDate).toBe('2099-05-01T10:00:00+05:30')
    expect((crumbs.itemListElement as { name: string }[]).map(i => i.name)).toEqual(['Home', 'Events', 'Run pub'])
    expect(ldOf(await EventPage({ params: Promise.resolve({ slug: slug('inv') }) }) as ReactElement)).toEqual([])
  }, T)
})
