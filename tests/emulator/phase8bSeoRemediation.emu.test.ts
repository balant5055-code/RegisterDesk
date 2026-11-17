// RD-SEO-8B (2026-11-16) — Phase 8B over REAL Firestore (emulator): the real campaign page metadata and sitemap
// reading stored campaigns (SEO-15), and the real speak / sponsor metadata reading stored events (SEO-13).
// Only `next/navigation` and the browser Firebase SDK (imported by the campaign page's client islands) are mocked.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'

vi.mock('next/navigation', () => ({
  notFound:        () => { throw new Error('NEXT_NOT_FOUND') },
  redirect:        vi.fn(),
  useRouter:       () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname:     () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/firebase/auth', () => ({ auth: {} }))

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `p8b${process.pid}`

describeEmu('Phase 8B over the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  const docs: string[] = []
  const slug = (k: string) => `${P}-${k}`

  async function put(path: string, data: Record<string, unknown>) { docs.push(path); await adminDb.doc(path).set(data) }
  function campaign(k: string, status: string, visibility: string) {
    return {
      slug: slug(k), uid: `${P}-org`, draftId: `${P}-draft-${k}`, campaignType: 'donation_only', eventSubtype: null, visibility,
      campaignDetails: {
        basics: { title: `Cause ${k}`, tagline: `Tagline ${k}`, story: 'Synthetic story' },
        media: { coverImageUrl: null, promoVideoUrl: null },
        beneficiary: { name: 'Synthetic', type: 'organization', description: '', ngoName: '', ngoRegistrationNo: '' },
        goal: { targetAmountRupees: 1000, startDate: '2026-10-01', endDate: '2027-12-31', allowOverFunding: true, showGoalAmount: true },
        organizer: { name: 'Synthetic Org', email: 'org@rd.test', phone: '', website: '' },
        taxConfig: { enabled: false },
      },
      donationSettings: { amounts: { minimumAmountRupees: 10, maximumAmountRupees: null } },
      status, totalRaisedPaise: 0, donorCount: 0, publishedAt: new Date(), updatedAt: new Date(),
    }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    await put(`donationCampaigns/${slug('active')}`,  campaign('active', 'active', 'public'))
    await put(`donationCampaigns/${slug('paused')}`,  campaign('paused', 'paused', 'public'))
    await put(`donationCampaigns/${slug('ended')}`,   campaign('ended', 'ended', 'public'))
    await put(`donationCampaigns/${slug('private')}`, campaign('private', 'active', 'private'))
    const future = { schedule: { startDate: '2099-05-01', timezone: 'Asia/Kolkata' } }
    await put(`events/${slug('summit')}`, {
      slug: slug('summit'), uid: `${P}-org`, draftId: `${P}-ev`, status: 'published', lifecycleStatus: 'published', visibility: 'public',
      eventDetails: { info: { name: 'Synthetic Summit' }, ...future, applications: { speaker: { enabled: true, closingDate: '2099-03-12' }, sponsor: { enabled: false } } },
    })
  }, T)

  afterAll(async () => { for (const p of docs) await adminDb.doc(p).delete().catch(() => null) }, T)

  it('SEO-15 · campaign page robots from stored campaigns: active index; paused / ended noindex, follow; private noindex, nofollow', async () => {
    const { generateMetadata } = await import('@/app/campaign/[slug]/page')
    const md = (k: string) => generateMetadata({ params: Promise.resolve({ slug: slug(k) }) })
    expect((await md('active')).robots).toBeUndefined()
    expect((await md('paused')).robots).toEqual({ index: false, follow: true })
    expect((await md('ended')).robots).toEqual({ index: false, follow: true })
    expect((await md('private')).robots).toEqual({ index: false, follow: false })
    expect((await md('missing')).robots).toEqual({ index: false, follow: false })
    // a paused campaign keeps its full preview — it stays viewable
    expect((await md('paused')).title).toMatch(/^Cause paused – /)
  }, T)

  it('SEO-15 · the sitemap lists the active public campaign only', async () => {
    const { default: sitemap } = await import('@/app/sitemap')
    const urls = (await sitemap()).map(e => new URL(e.url).pathname).filter(u => u.startsWith(`/campaign/${P}`))
    expect(urls).toEqual([`/campaign/${slug('active')}`])
  }, T)

  it('SEO-13 · speak / sponsor metadata from a stored event: open vs not open, own canonical and OG', async () => {
    const speak = await import('@/app/events/[slug]/speak/page')
    const sponsor = await import('@/app/events/[slug]/sponsor/page')
    const s = await speak.generateMetadata({ params: Promise.resolve({ slug: slug('summit') }) })
    expect(s.title).toBe('Apply to Speak at Synthetic Summit | RegisterDesk')
    expect(s.description).toBe('Submit a speaker application for Synthetic Summit through RegisterDesk. Applications close on 12 March 2099.')
    expect(String(s.alternates?.canonical)).toMatch(new RegExp(`/events/${slug('summit')}/speak$`))
    expect((s.openGraph as { url?: string }).url).toMatch(new RegExp(`/events/${slug('summit')}/speak$`))
    expect(s.robots).toBeUndefined()
    const p = await sponsor.generateMetadata({ params: Promise.resolve({ slug: slug('summit') }) })
    expect(p.title).toBe('Sponsorship Applications – Synthetic Summit | RegisterDesk')
    expect(p.description).toBe('Sponsorship applications for Synthetic Summit are not open at the moment.')
    expect(p.robots).toEqual({ index: false, follow: true })
  }, T)
})
