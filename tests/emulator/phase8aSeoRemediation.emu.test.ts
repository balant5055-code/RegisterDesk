// RD-SEO-8A (2026-11-16) — Phase 8A over REAL Firestore (emulator): the real sitemap, results pages, gallery
// resolver + pages and ticket metadata, reading documents seeded here. Nothing is mocked but `next/navigation`.
//
//   SEO-01 · a live race snapshot whose event / pass names are hostile renders JSON-LD that cannot close its <script>
//   SEO-02 · an invite-only event's gallery pages are noindex, nofollow and still resolve (invitees); a draft 404s
//   SEO-19 · ticket metadata for a stored registration names no person; a missing ticket is noindex, nofollow
//   SEO-06 · the leaderboard is public + noindex, follow; the sitemap lists /results/{event} only, and never a private
//            event's results, a private event, or any gallery URL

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

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `p8a${process.pid}`
const HOSTILE_EVENT = 'Night Run </script><script>window.__pwned=1</script> & <b>"Co"</b>'
const HOSTILE_PASS  = '10K <img src=x onerror=alert(1)>'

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
/** Script data as an HTML tokenizer reads it: up to the FIRST `</script` (any case). */
function parsedBody(el: ReactElement): { body: string; trailing: string } {
  const html = renderToStaticMarkup(el)
  const close = html.search(/<\/script/i)
  return { body: html.slice(html.indexOf('>') + 1, close), trailing: html.slice(html.indexOf('>', close) + 1) }
}

describeEmu('Phase 8A over the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  const docs: string[] = []
  const slug = (k: string) => `${P}-${k}`
  const future = { schedule: { startDate: '2099-03-01', timezone: 'Asia/Kolkata' } }

  async function put(path: string, data: Record<string, unknown>) { docs.push(path); await adminDb.doc(path).set(data) }
  async function event(k: string, over: Record<string, unknown>) {
    await put(`events/${slug(k)}`, {
      slug: slug(k), uid: `${P}-org`, draftId: `${P}-draft-${k}`, status: 'published',
      eventDetails: { info: { name: `Event ${k}` }, ...future }, ...over,
    })
  }
  async function snapshot(k: string, pass: string, names: { event: string; pass: string }) {
    const id = `${slug(k)}__${pass}`
    await put(`raceResultSnapshots/${id}`, {
      snapshotId: id, version: 1, schemaVersion: 1, status: 'live',
      eventSlug: slug(k), passSlug: pass, eventName: names.event, passName: names.pass,
      eventDate: '2026-08-22', publishedAt: new Date('2026-08-23T00:00:00Z'), totalCount: 0, finisherCount: 0,
    })
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    await event('pub',      { lifecycleStatus: 'completed', visibility: 'public' })
    await event('priv',     { lifecycleStatus: 'completed', visibility: 'private' })
    await event('livepub',  { lifecycleStatus: 'published', visibility: 'public' })
    await event('livepriv', { lifecycleStatus: 'published', visibility: 'private' })
    await event('draft',    { lifecycleStatus: 'draft',     visibility: 'public' })
    await snapshot('pub',  '10k', { event: HOSTILE_EVENT, pass: HOSTILE_PASS })
    await snapshot('pub',  '5k',  { event: HOSTILE_EVENT, pass: '5K' })
    await snapshot('priv', '5k',  { event: 'Private Gala Run', pass: '5K' })
    await put(`registrations/${P}-reg`, {
      eventSlug: slug('pub'), eventName: 'Open Run', status: 'confirmed', paymentStatus: 'not_required', ticketCode: 'RD-P8A-0001',
      attendee: { name: 'Priya Raman', email: 'priya.p8a@rd.test', phone: '+91 90000 08080' }, registeredAt: new Date(),
    })
  }, T)

  afterAll(async () => {
    for (const p of docs) await adminDb.doc(p).delete().catch(() => null)
  }, T)

  // ── SEO-01 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('SEO-01 · /results/{event}: a hostile stored event name cannot close the JSON-LD script', async () => {
    const { default: Page, generateMetadata } = await import('@/app/results/[eventSlug]/page')
    const [el] = ldScripts(await Page({ params: Promise.resolve({ eventSlug: slug('pub') }) }))
    const { body, trailing } = parsedBody(el)
    expect(trailing).toBe('')
    expect(body).not.toMatch(/[<>]/)
    // RD-SEO-8C · SEO-05 — the page is now a WebPage ABOUT the event (by @id); the event name is
    // read back unchanged in both places it appears.
    const page = JSON.parse(body) as { name: string; about: { name: string } }
    expect(page.name).toBe(`${HOSTILE_EVENT} — Results`)
    expect(page.about.name).toBe(HOSTILE_EVENT)
    expect((await generateMetadata({ params: Promise.resolve({ eventSlug: slug('pub') }) })).robots).toBeUndefined()
  }, T)

  it('SEO-01 + SEO-06 · /results/{event}/{race}: escaped JSON-LD, public, noindex, follow in every state', async () => {
    const { default: Page, generateMetadata } = await import('@/app/results/[eventSlug]/[passSlug]/page')
    const params = { params: Promise.resolve({ eventSlug: slug('pub'), passSlug: '10k' }) }
    const [el] = ldScripts(await Page({ ...params, searchParams: Promise.resolve({}) }))
    const { body, trailing } = parsedBody(el)
    expect(trailing).toBe('')
    expect(body).not.toMatch(/[<>]/)
    // RD-SEO-8C · SEO-05 — a WebPage about the event (by @id), no longer a second SportsEvent.
    const ld = JSON.parse(body) as { name: string; about: { name: string } }
    expect(ld.name).toBe(`${HOSTILE_PASS} Results — ${HOSTILE_EVENT}`)
    expect(ld.about.name).toBe(HOSTILE_EVENT)
    for (const q of [{ after: 'x' }, { before: 'x' }, { q: 'Runner' }]) {
      await expect(Page({ ...params, searchParams: Promise.resolve(q) }), JSON.stringify(q)).resolves.toBeTruthy()
    }
    expect((await generateMetadata(params)).robots).toEqual({ index: false, follow: true })
    // a private event's leaderboard is still a real 404 (unchanged)
    await expect(generateMetadata({ params: Promise.resolve({ eventSlug: slug('priv'), passSlug: '5k' }) })).rejects.toThrow('NEXT_NOT_FOUND')
  }, T)

  // ── SEO-02 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('SEO-02 · a private event gallery resolves for invitees and is noindex, nofollow; a draft 404s', async () => {
    const { resolvePublicEvent } = await import('@/features/public-gallery/services/publicGalleryService')
    expect(await resolvePublicEvent(slug('priv'))).toMatchObject({ isPrivate: true, eventSlug: slug('priv') })
    expect(await resolvePublicEvent(slug('livepriv'))).toMatchObject({ isPrivate: true })
    expect(await resolvePublicEvent(slug('pub'))).toMatchObject({ isPrivate: false })
    expect(await resolvePublicEvent(slug('draft'))).toBeNull()

    const gallery = await import('@/app/events/[slug]/gallery/page')
    for (const k of ['priv', 'livepriv']) {
      expect((await gallery.generateMetadata({ params: Promise.resolve({ slug: slug(k) }) })).robots, k).toEqual({ index: false, follow: false })
      await expect(gallery.default({ params: Promise.resolve({ slug: slug(k) }) }), k).resolves.toBeTruthy()
    }
    // a public event with no published photos keeps its existing rule
    expect((await gallery.generateMetadata({ params: Promise.resolve({ slug: slug('pub') }) })).robots).toEqual({ index: false, follow: true })
    await expect(gallery.default({ params: Promise.resolve({ slug: slug('draft') }) })).rejects.toThrow('NEXT_NOT_FOUND')
  }, T)

  // ── SEO-19 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('SEO-19 · ticket metadata for a stored registration names no person; missing is noindex, nofollow', async () => {
    const { generateMetadata } = await import('@/app/tickets/[registrationId]/page')
    const m = await generateMetadata({ params: Promise.resolve({ registrationId: `${P}-reg` }), searchParams: Promise.resolve({}) })
    const flat = JSON.stringify(m)
    for (const p of ['Priya', 'Raman', 'priya.p8a@rd.test', '90000 08080', 'RD-P8A-0001']) expect(flat, p).not.toContain(p)
    expect(m.robots).toEqual({ index: false, follow: false })
    expect(m.title).toBe('Ticket – Open Run – RegisterDesk')
    const missing = await generateMetadata({ params: Promise.resolve({ registrationId: `${P}-nope` }), searchParams: Promise.resolve({}) })
    expect(missing.robots).toEqual({ index: false, follow: false })
  }, T)

  // ── Sitemap ────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('sitemap · /results/{event} only; no leaderboard, no private event or its results, no gallery', async () => {
    const { default: sitemap } = await import('@/app/sitemap')
    const urls = (await sitemap()).map(e => new URL(e.url).pathname).filter(u => u.includes(P))
    expect(urls.filter(u => u.startsWith('/results/')).sort()).toEqual([`/results/${slug('pub')}`])
    expect(urls.some(u => /^\/results\/[^/]+\/[^/]+/.test(u))).toBe(false)
    expect(urls).toContain(`/events/${slug('livepub')}`)
    for (const k of ['priv', 'livepriv', 'draft']) expect(urls.some(u => u.endsWith(slug(k))), k).toBe(false)
    expect(urls.some(u => u.includes('/gallery'))).toBe(false)
  }, T)
})
