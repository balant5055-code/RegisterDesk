// The organizer's logo: downloading it for tickets (slow, failing, repeated) and showing it on the public event page.
// The regression this pins: a good logo that took over 2 s was dropped and every ticket silently kept the old design.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRequire } from 'node:module'
import { PNG, decodeTicketQr as decode } from '../emulator/helpers/decodeTicketQr'
import { ticketPdfImage } from '../emulator/helpers/ticketPdfImage'

const h = vi.hoisted(() => ({ docs: {} as Record<string, Record<string, unknown> | undefined>, masks: [] as unknown[], getAllFails: false, flag: true }))
const drawn = vi.hoisted(() => ({ standard: 0 }))
vi.mock('@/lib/tickets/qrTicketImage', async orig => {
  const real = await orig<typeof import('@/lib/tickets/qrTicketImage')>()
  return { ...real, renderQrTicketPng: (i: Parameters<typeof real.renderQrTicketPng>[0]) => { drawn.standard++; return real.renderQrTicketPng(i) } }
})
vi.mock('@/lib/env', async orig => ({ ...(await orig<object>()), FIREBASE_STORAGE_BUCKET: 'demo-registerdesk.appspot.com' }))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({ getFeatureFlags: async () => ({ brandedTickets: h.flag, whatsappTicketQr: true }) }))
vi.mock('@/lib/firebase/admin', () => {
  const doc = (path: string) => ({ path, get: async () => ({ exists: !!h.docs[path], data: () => h.docs[path] }) })
  return {
    adminAuth: {},
    adminDb: {
      doc, collection: (c: string) => ({ doc: (id: string) => doc(`${c}/${id}`) }),
      getAll: async (ref: { path: string }, o: unknown) => {
        h.masks.push([ref.path, o]); if (h.getAllFails) throw new Error('unavailable')
        return [{ data: () => h.docs[ref.path] && { branding: h.docs[ref.path]!.branding } }]
      },
    },
  }
})
vi.mock('@/lib/firebase/firestore/registrationCounters', () => ({ getRegistrationCounter: async () => null }))
vi.mock('@/lib/firebase/firestore/campaigns', () => ({ getCampaignBySlug: async () => null, getCampaignCounter: async () => null }))
vi.mock('@/lib/platform/pricing/resolver', () => ({ resolvePlatformPricing: async () => ({ features: {} }) }))

import { brandedTicketPdfOrNull, brandedTicketPng, LOGO_WAIT_MS, resolveOrganizerBranding, warmOrganizerLogo } from '@/lib/tickets/brandedTicket'
import { forgetLogos, LOGO_DOWNLOAD_MS } from '@/lib/tickets/organizerLogo'
import { BRANDED_IMAGE_BUDGET_MS, prepareTicketQrMessage, TICKET_QR_PREPARE_BUDGET_MS } from '@/lib/registrations/whatsappTicketQr'
import { renderQrTicketPng } from '@/lib/tickets/qrTicketImage'
import { buildQrValue } from '@/lib/tickets/generate'
import { ticketCodeFromQr } from '@/lib/checkin/qr'
import { buildEventPageProps, loadEventPageData } from '@/lib/events/eventPageProps'
import { OrganizerLogo } from '@/components/event-templates/shared/people/OrganizerLogo'
import { ConferenceOrganizer } from '@/components/event-templates/conference/ConferenceOrganizer'
import { AwardsOrganizer } from '@/components/event-templates/awards/AwardsOrganizer'
import { CommunityOrganizer } from '@/components/event-templates/community/CommunityOrganizer'
import { CulturalOrganizer } from '@/components/event-templates/cultural/CulturalOrganizer'
import { ExhibitionOrganizer } from '@/components/event-templates/exhibition/ExhibitionOrganizer'
import { WorkshopOrganizer } from '@/components/event-templates/workshop/WorkshopOrganizer'
import { OrganizerSection } from '@/components/event-templates/shared/people/OrganizerSection'
import { OrganizerShowcase } from '@/components/event-templates/shared/people/OrganizerShowcase'
import type { PublishedEvent } from '@/lib/firebase/firestore/events'

const sharp = createRequire(import.meta.url)('sharp')
const UID = 'org_logo', SLUG = 'logo-event', ID = 'AbCdEf0123456789xyzQ', CODE = 'RD-TEST1234'
const QR = buildQrValue(SLUG, ID, CODE)
const FACTS = { qrValue: QR, ticketCode: CODE, eventName: 'Sample Event', attendeeName: 'Secret Attendee', passName: 'Delegate' }
const link = (name = 'logo.png', token = 'private-token') => `https://firebasestorage.googleapis.com/v0/b/demo-registerdesk.appspot.com/o/${encodeURIComponent(`organizer-assets/${UID}/${name}`)}?alt=media&token=${token}`
const image = (format: 'png' | 'jpeg', background = '#0f766e') => sharp({ create: { width: 240, height: 240, channels: 3, background } })[format]().toBuffer() as Promise<Buffer>
const event = (logoUrl = '') => ({ uid: UID, slug: SLUG, eventDetails: { schedule: { startDate: '2027-03-20' }, organizer: { name: 'Sample Foundation', phone: '+91 98765 43210', logoUrl }, publicPage: {} } })
const account = (logoUrl: string) => { h.docs[`users/${UID}`] = { branding: { logoUrl }, mobile: { e164: '+911111111111' }, email: 'private@example.com' } }
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

const realFetch = globalThis.fetch
let reply: (url: string, signal?: AbortSignal | null) => Promise<Response>, fetched = 0, lines: string[] = []
/** Answers after `ms`, and gives up exactly as fetch does when its signal fires. */
const after = (ms: number, bytes: Buffer) => (_u: string, signal?: AbortSignal | null) => new Promise<Response>((ok, no) => {
  const t = setTimeout(() => ok(new Response(new Uint8Array(bytes))), ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); no(signal.reason) })
})
beforeEach(() => {
  forgetLogos(); Object.assign(h, { docs: {}, masks: [], getAllFails: false, flag: true }); fetched = 0; lines = []
  vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u)
    if (/^(data|file):/.test(url)) return realFetch(u as string, init)
    fetched++; return reply(url, init?.signal)
  })
  for (const m of ['info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(`${m} ${a.map(String).join(' ')}`) })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
const logged = () => lines.filter(l => l.includes('[branded-ticket] {')).map(l => JSON.parse(l.slice(l.indexOf('{'))) as { surface: string; event: string; design: string; reason: string })
const size = (b: Uint8Array) => { const p = PNG.sync.read(Buffer.from(b)); return [p.width, p.height] }

describe('a slow logo', () => {
  it('2.5 s — more than the old limit — still gives a branded PDF and WhatsApp picture, with the standard ticket’s QR', async () => {
    account(link()); reply = after(2500, await image('png'))
    const pdf = await brandedTicketPdfOrNull(event(), FACTS, { registrationId: ID })
    expect(pdf).not.toBeNull()
    forgetLogos()
    const png = await brandedTicketPng('whatsapp', async () => event(), FACTS)
    expect(size(png!)).toEqual([1080, 1350])
    const standard = await renderQrTicketPng({ eventName: 'Sample Event', qrValue: QR, ticketCode: CODE })
    expect([decode((await ticketPdfImage(pdf!))!), decode(png!), decode(standard)]).toEqual([QR, QR, QR])
    expect(ticketCodeFromQr(decode(png!))).toBe(CODE)                        // what the check-in desk reads
    expect(logged().map(l => [l.surface, l.design, l.reason])).toEqual([['pdf', 'branded', 'ok'], ['whatsapp', 'branded', 'ok']])
  }, 30_000)

  it('too slow for WhatsApp ⇒ the standard picture inside the time allowed, the reason is logged, and the next ticket is branded', async () => {
    h.docs[`events/${SLUG}`] = event(); account(link()); reply = after(LOGO_WAIT_MS.whatsapp + 800, await image('png'))
    const uploads: Uint8Array[] = []
    const provider = { uploadMedia: async (m: { bytes: Uint8Array }) => { uploads.push(m.bytes); return { ok: true, mediaId: 'M1' } } } as never
    const reg = { eventSlug: SLUG, status: 'confirmed', paymentStatus: 'not_required', ticketCode: CODE, ticket: { qrValue: QR }, passName: 'Delegate', attendee: { name: 'Secret Attendee' } } as never
    const prepare = () => prepareTicketQrMessage({ provider, reg, registrationId: ID, to: '919800000000', attendeeName: 'Secret Attendee', eventName: 'Sample Event' })
    const t = Date.now()
    drawn.standard = 0
    expect((await prepare()).format).toBe('qr')
    expect(Date.now() - t).toBeLessThan(TICKET_QR_PREPARE_BUDGET_MS)
    await wait(1200)                                                         // the same download finishes
    expect((await prepare()).format).toBe('qr')
    expect(uploads.map(size)).toEqual([[1080, 1080], [1080, 1350]])
    expect(uploads.map(u => decode(u))).toEqual([QR, QR])
    expect(fetched).toBe(1)
    expect(drawn.standard).toBe(1)                                           // made once, while waiting; not at all once the logo is in memory
    expect(logged().map(l => [l.design, l.reason])).toEqual([['standard', 'account_wait_timeout'], ['branded', 'ok']])
  }, 30_000)

  it('the limits fit together: WhatsApp waits less than its picture budget, which is less than the whole budget', () => {
    expect(LOGO_WAIT_MS.whatsapp).toBeLessThan(BRANDED_IMAGE_BUDGET_MS)
    expect(BRANDED_IMAGE_BUDGET_MS).toBeLessThan(TICKET_QR_PREPARE_BUDGET_MS)
    expect(TICKET_QR_PREPARE_BUDGET_MS).toBe(8_000)
    expect(LOGO_WAIT_MS.pdf).toBeGreaterThan(2_500)
    expect(LOGO_DOWNLOAD_MS).toBeLessThanOrEqual(10_000)
  })
})

describe('repeated downloads', () => {
  it('ten tickets at once, and later ones, share one download; a new upload (a new link) is fetched', async () => {
    account(link()); reply = after(50, await image('jpeg'))
    const all = await Promise.all(Array.from({ length: 10 }, () => resolveOrganizerBranding(event())))
    expect(all.every(r => r.ok)).toBe(true)
    await resolveOrganizerBranding(event())
    expect(fetched).toBe(1)
    account(link('logo.png', 'second')); await resolveOrganizerBranding(event())
    expect(fetched).toBe(2)
  })
  it('a failed download is not remembered', async () => {
    account(link()); const png = await image('png')
    reply = async () => { throw new TypeError('fetch failed') }
    expect(await resolveOrganizerBranding(event())).toMatchObject({ ok: false, problem: 'logo_unreachable' })
    reply = after(0, png)
    expect((await resolveOrganizerBranding(event())).ok).toBe(true)
  })
  it('starting early: the ticket finds the logo ready; nothing is fetched while branding is off', async () => {
    account(link()); reply = after(20, await image('png'))
    h.flag = false; await warmOrganizerLogo(event(), 'whatsapp')
    h.flag = true;  await warmOrganizerLogo({ ...event(), ticketBranding: { surfaces: { whatsapp: false } } }, 'whatsapp'); await warmOrganizerLogo(null, 'whatsapp')
    expect(fetched).toBe(0)
    await warmOrganizerLogo(event(), 'whatsapp')
    expect((await resolveOrganizerBranding(event())).ok).toBe(true)
    expect(fetched).toBe(1)
  })
})

describe('why the standard design was used is always recorded', () => {
  const run = async () => { expect(await brandedTicketPng('pdf', async () => event(), FACTS)).toBeNull(); return logged().at(-1)?.reason }
  it.each([
    ['missing file',       async () => { reply = async () => new Response('no', { status: 404 }) },                       'account_http_404', 1],
    ['refused',            async () => { reply = async () => new Response('no', { status: 403 }) },                       'account_http_403', 1],
    ['storage error',      async () => { reply = async () => new Response('no', { status: 503 }) },                       'account_http_503', 2],
    ['redirect',           async () => { reply = async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }) }, 'account_http_302', 1],
    ['dropped connection', async () => { reply = async () => { throw new TypeError('fetch failed ' + link()) } },         'account_network_error', 2],
    ['not an image',       async () => { reply = after(0, Buffer.from('<html>no</html>')) },                              'account_not_png_or_jpeg', 1],
    ['damaged image',      async () => { const b = await image('png'); reply = after(0, b.subarray(0, b.length - 30)) },  'account_damaged_or_too_many_pixels', 1],
    ['over 5 MB',          async () => { reply = after(0, Buffer.alloc(5 * 1024 * 1024 + 1)) },                           'account_file_too_large', 1],
  ])('%s', async (_n, set, reason, tries) => {
    account(link()); await set()
    expect(await run()).toBe(reason)
    expect(fetched).toBe(tries)
  })
  it('no logo, another site’s logo, and a switch turned off', async () => {
    expect(await run()).toBe('no_logo')
    account('https://example.com/a.png'); expect(await run()).toBe('account_host_not_allowed')
    expect(await brandedTicketPng('pdf', async () => ({ ...event(), ticketBranding: { surfaces: { pdf: false } } }), FACTS)).toBeNull()
    expect(logged().at(-1)?.reason).toBe('turned_off_for_event')
    expect(await brandedTicketPng('pdf', async () => null, FACTS)).toBeNull()
    expect(logged().at(-1)?.reason).toBe('event_not_found')
  })
  it('the log holds no link, token, owner id, attendee, phone, QR or ticket code', async () => {
    account(link()); reply = async () => { throw new TypeError('fetch failed ' + link()) }; await run()
    reply = after(0, await image('png')); await brandedTicketPng('pdf', async () => event(), FACTS)
    const text = lines.join('\n')
    for (const secret of ['firebasestorage', 'private-token', UID, 'Secret Attendee', '98765', QR, CODE, 'organizer-assets']) expect(text).not.toContain(secret)
    expect(logged().length).toBe(2)
  }, 20_000)
})

describe('which logo', () => {
  it('tickets: the event’s own logo first, then the account’s; an unusable event logo falls back to the account’s', async () => {
    const png = await image('png', '#111111'), jpeg = await image('jpeg', '#eeeeee'); const asked: string[] = []
    reply = async u => { asked.push(/event\.png/.test(u) ? 'event' : 'account'); return new Response(new Uint8Array(/event\.png/.test(u) ? png : jpeg)) }
    account(link('account.jpg'))
    const own = await resolveOrganizerBranding(event(link('event.png'))); expect(own.ok && own.organizer.logoDataUri.startsWith('data:image/png')).toBe(true)
    expect(asked).toEqual(['event'])
    const none = await resolveOrganizerBranding(event()); expect(none.ok && none.organizer.logoDataUri.startsWith('data:image/jpeg')).toBe(true)
    const bad = await resolveOrganizerBranding(event('https://example.com/x.png')); expect(bad.ok).toBe(true)
  })

  const page = async (logoUrl: string, o: { publicPage?: object; uid?: unknown } = {}) => {
    const ev = { slug: SLUG, uid: 'uid' in o ? o.uid : UID, eventType: 'conference', lifecycleStatus: 'published', pricing: { eventType: 'free', passes: [] },
      eventDetails: { info: { name: 'Sample Event' }, organizer: { name: 'Bala', logoUrl, email: '', phone: '', website: '' }, publicPage: o.publicPage ?? {} } } as unknown as PublishedEvent
    return buildEventPageProps(SLUG, ev, await loadEventPageData(SLUG, ev)).props
  }
  it('public page: event logo, then account logo, then none; the account is read only when it is needed', async () => {
    account('https://cdn.example.com/account.png')
    expect((await page('https://cdn.example.com/event.png')).organizer?.logoUrl).toBe('https://cdn.example.com/event.png')
    expect(h.masks).toEqual([])
    expect((await page('')).organizer?.logoUrl).toBe('https://cdn.example.com/account.png')
    expect((await page('blob:https://web.whatsapp.com/x')).organizer?.logoUrl).toBe('https://cdn.example.com/account.png')
    h.docs = {}; expect((await page('')).organizer?.logoUrl).toBe('')
    h.getAllFails = true; expect((await page('')).organizer?.logoUrl).toBe('')
  })
  it('public page: only the logo field of the account is requested, and nothing else of it reaches the page', async () => {
    account('https://cdn.example.com/account.png')
    const props = await page('')
    expect(h.masks).toEqual([[`users/${UID}`, { fieldMask: ['branding.logoUrl'] }]])
    expect(JSON.stringify(props)).not.toMatch(/1111111111|private@example/)
    h.masks = []; await page('', { publicPage: { showOrganizerInfo: false } }); await page('', { uid: undefined })
    expect(h.masks).toEqual([])
  })
})

describe('the organizer section', () => {
  const org = (logoUrl: string) => ({ name: 'Bala', logoUrl, email: '', phone: '', website: '', social: {} }) as never
  const SECTIONS = { ConferenceOrganizer, AwardsOrganizer, CommunityOrganizer, CulturalOrganizer, ExhibitionOrganizer, WorkshopOrganizer, OrganizerSection, OrganizerShowcase } as unknown as Record<string, (p: { organizer: never; showSocial: boolean }) => React.ReactElement>
  it.each(Object.keys(SECTIONS))('%s: the logo when there is one, the initial when there is none', name => {
    const html = (logo: string) => renderToStaticMarkup(createElement(SECTIONS[name], { organizer: org(logo), showSocial: false }))
    const withLogo = html('https://cdn.example.com/l.png'), without = html('  ')
    expect(withLogo).toContain('src="https://cdn.example.com/l.png"')
    expect(withLogo).not.toMatch(/>B<\//)
    expect(without).not.toContain('<img')
    expect(without).toMatch(/>\s*B\s*<\//)
  })
  it('no logo and no fallback ⇒ nothing at all, never an empty image', () => {
    expect(renderToStaticMarkup(createElement(OrganizerLogo, { src: undefined, alt: '', className: 'x' }))).toBe('')
  })
})
