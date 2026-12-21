// Organizer-branded tickets — UNIT layer. Images and PDFs are really rendered and their QR really decoded. Firestore is
// a read-only double that records any write, and global fetch is replaced: nothing leaves the machine.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { PNG, decodeTicketQr as decode } from '../emulator/helpers/decodeTicketQr'
import { ticketPdfImage } from '../emulator/helpers/ticketPdfImage'
import { geometryText, readPdfGeometry } from '../helpers/pdfGeometry'

const h = vi.hoisted(() => ({
  flag: true as boolean | 'throws', reads: [] as string[], writes: [] as string[], fetches: [] as string[],
  docs: {} as Record<string, Record<string, unknown> | undefined>,
}))
vi.mock('@/lib/env', async orig => ({ ...(await orig<object>()), FIREBASE_STORAGE_BUCKET: 'demo-registerdesk.appspot.com' }))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({
  getFeatureFlags: async () => { if (h.flag === 'throws') throw new Error('config down'); return { brandedTickets: h.flag, whatsappTicketQr: true } },
}))
vi.mock('@/lib/firebase/admin', () => {
  const doc = (path: string) => ({
    get: async () => { h.reads.push(path); return { exists: !!h.docs[path], data: () => h.docs[path] } },
    ...Object.fromEntries(['set', 'update', 'create', 'delete'].map(m => [m, async () => { h.writes.push(`${m} ${path}`) }])),
  })
  return { adminDb: { collection: (c: string) => ({ doc: (id: string) => doc(`${c}/${id}`), add: async () => { h.writes.push(`add ${c}`) } }), doc }, adminAuth: {} }
})

import { BUSINESS_CONFIG_DEFAULTS, FEATURE_FLAG_KEYS } from '@/lib/config/businessConfig'
import { FIREBASE_STORAGE_BUCKET } from '@/lib/env'
import { buildQrValue } from '@/lib/tickets/generate'
import { ticketCodeFromQr } from '@/lib/checkin/qr'
import { qrModules } from '@/lib/qr/draw'
import { qrTicketGeometry } from '@/lib/tickets/qrTicketImage'
import { BRANDED_QR_BOX, renderBrandedTicketPng, type BrandedTicketImageInput } from '@/lib/tickets/brandedTicketImage'
import { brandedTicketPdf } from '@/lib/tickets/brandedTicketPdf'
import { brandedTicketPdfOrNull, brandedTicketPng, resolveOrganizerBranding } from '@/lib/tickets/brandedTicket'
import { forgetLogos } from '@/lib/tickets/organizerLogo'
import { BRANDING_PROBLEM_TEXT, drawableText, explicitTicketBranding, isTicketBrandingOff, ticketEventFacts, ticketOrganizer, ticketTime } from '@/lib/tickets/ticketBranding'
import { BRANDED_IMAGE_BUDGET_MS, prepareTicketQrMessage, TICKET_QR_PREPARE_BUDGET_MS } from '@/lib/registrations/whatsappTicketQr'
import { WHATSAPP_TEMPLATE_REGISTRY } from '@/lib/whatsapp/registry'

const sharp = createRequire(import.meta.url)('sharp')
const UID = 'org_brand', SLUG = 'sample-community-conference', ID = 'AbCdEf0123456789xyzQ', CODE = 'RD-TEST1234'
const QR = buildQrValue(SLUG, ID, CODE)

const flat = (w: number, hgt: number) => sharp({ create: { width: w, height: hgt, channels: 3, background: '#0f766e' } })
const uri = (mime: string, b: Buffer) => `data:${mime};base64,${b.toString('base64')}`
const logoPng  = async (w = 300, hgt = 300) => uri('image/png', await flat(w, hgt).png().toBuffer())
const storage  = (path: string, bucket = FIREBASE_STORAGE_BUCKET) => `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=t`

const event = (o: { logo?: string; organizer?: object; publicPage?: object; surfaces?: object; uid?: string } = {}) => ({
  uid: o.uid ?? UID,
  eventDetails: {
    schedule: { startDate: '2027-03-20', startTime: '10:00' }, venue: { type: 'physical', physical: { name: 'Sample Centre', city: 'Bengaluru' } },
    organizer: { name: 'Sample Foundation', phone: '+91 98765 43210', logoUrl: o.logo ?? '', ...o.organizer }, publicPage: o.publicPage ?? {},
  },
  ...(o.surfaces ? { ticketBranding: { version: 1, surfaces: o.surfaces } } : {}),
})
const FACTS = { qrValue: QR, ticketCode: CODE, eventName: 'Sample Event', attendeeName: 'Asha Rao', passName: 'Delegate' }
const INPUT = async (o: Partial<BrandedTicketImageInput> = {}): Promise<BrandedTicketImageInput> => ({
  ...FACTS, when: 'Sat, 20 March 2027 · 10:00 AM', venue: 'Sample Centre, Bengaluru', organizer: { name: 'Sample Foundation', phone: '+91 98765 43210', logoDataUri: await logoPng() }, ...o,
})
const size = (b: Uint8Array) => { const p = PNG.sync.read(Buffer.from(b)); return [p.width, p.height] }

const realFetch = globalThis.fetch
let fetchReply: (url: string) => Promise<Response>
beforeEach(() => {
  forgetLogos()
  Object.assign(h, { flag: true, reads: [], writes: [], fetches: [], docs: {} })
  fetchReply = async () => { throw new Error('no network') }
  vi.stubGlobal('fetch', async (u: unknown, init?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u)
    if (/^(data|file):/.test(url)) return realFetch(u as string, init)   // the renderer's own engine
    h.fetches.push(url); return fetchReply(url)
  })
  vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { expect(h.writes).toEqual([]); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })   // nothing is ever written

describe('the image', () => {
  it('is a 1080 × 1350 8-bit PNG far below Meta’s 5 MB, made without any network use', async () => {
    const bytes = await renderBrandedTicketPng(await INPUT())
    expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(bytes[24]).toBe(8)
    expect(size(bytes)).toEqual([1080, 1350])
    expect(bytes.length).toBeLessThan(1024 * 1024)
    expect(h.fetches).toEqual([])
  }, 30_000)

  it('carries exactly RD:{event}:{registration}:{ticket code}, and scans at full size and at phone sizes', async () => {
    const bytes = await renderBrandedTicketPng(await INPUT())
    expect(QR).toBe(`RD:${SLUG}:${ID}:${CODE}`)
    for (const w of [undefined, 720, 540, 360]) expect(decode(bytes, w)).toBe(QR)
    expect(ticketCodeFromQr(decode(bytes))).toBe(CODE)
  }, 30_000)

  it('still scans after JPEG recompression, as a chat app does to pictures', async () => {
    const png = await renderBrandedTicketPng(await INPUT())
    const jpeg = await sharp(Buffer.from(png)).resize(800).jpeg({ quality: 45 }).toBuffer()
    expect(decode(new Uint8Array(await sharp(jpeg).png().toBuffer()))).toBe(QR)
  }, 30_000)

  it('the QR is centred, on whole pixels, with four clear white modules all round', async () => {
    const { modulePx, sizePx } = qrTicketGeometry(qrModules(QR).dim, BRANDED_QR_BOX)
    const png = PNG.sync.read(Buffer.from(await renderBrandedTicketPng(await INPUT())))
    const left = Math.round((1080 - sizePx) / 2), top = Math.round((1350 - sizePx) / 2), q = modulePx * 4
    const red = (x: number, y: number) => png.data[(y * 1080 + x) * 4]
    for (let i = 0; i < sizePx; i++) for (let d = 0; d < q; d += 4) {
      expect([red(left + i, top + d), red(left + i, top + sizePx - 1 - d), red(left + d, top + i), red(left + sizePx - 1 - d, top + i)]).toEqual([255, 255, 255, 255])
    }
    expect(red(left + q, top + q)).toBe(0)
  }, 30_000)

  it.each([
    ['very long English', { eventName: 'International Conference on Community Development and Leadership '.repeat(4), attendeeName: 'Venkatasubramanian Krishnamoorthy '.repeat(5), position: 'Member 12 of 14', venue: 'Convention Centre Hall '.repeat(12), passName: 'Premium Three-Day Pass '.repeat(10) }],
    ['one unbroken word', { eventName: 'x'.repeat(300), attendeeName: 'y'.repeat(200), passName: 'z'.repeat(200) }],
    ['Tamil',       { eventName: 'அனைத்திந்திய தமிழ் இலக்கிய மற்றும் பண்பாட்டு மாநாடு 2027', attendeeName: 'கார்த்திக் ஸ்ரீனிவாசன்', venue: 'வள்ளுவர் கோட்டம், சென்னை', passName: 'பொது அனுமதி' }],
    ['long Tamil',  { eventName: 'அனைத்திந்திய தமிழ் இலக்கிய மற்றும் பண்பாட்டு மாநாடு '.repeat(5), attendeeName: 'வெங்கடசுப்பிரமணியன் கிருஷ்ணமூர்த்தி '.repeat(3), position: 'Member 2 of 4' }],
    ['Hindi',       { eventName: 'हिन्दी सम्मेलन 2027', attendeeName: 'श्रुति विद्यार्थी', venue: 'विज्ञान भवन, नई दिल्ली', passName: 'प्रतिनिधि पास' }],
    ['only a code', { attendeeName: '', when: '', venue: '', passName: '', organizer: undefined }],
  ])('%s: never covers the QR, changes the size or uses the network', async (_n, o) => {
    const base = await INPUT()
    const bytes = await renderBrandedTicketPng({ ...base, ...o, organizer: { ...base.organizer, ...(o.eventName ? { name: o.eventName } : {}), ...('organizer' in o ? { phone: '' } : {}) } })
    expect(size(bytes)).toEqual([1080, 1350])
    for (const w of [undefined, 360]) expect(decode(bytes, w)).toBe(QR)
    expect(h.fetches).toEqual([])
  }, 60_000)

  it('names RegisterDesk nowhere', async () => {
    for (const f of ['brandedTicketImage.tsx', 'brandedTicketPdf.ts']) {
      const code = readFileSync(`lib/tickets/${f}`, 'utf8').split('\n').filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*')).join('\n')
      expect(code).not.toMatch(/register\s*desk/i)
      expect(code).not.toMatch(/brand\/|logo\.(png|svg)/i)
    }
  })
})

describe('the PDF', () => {
  it('holds the same picture on one A4 page, with the entry instruction and references, and no RegisterDesk text', async () => {
    const pdf = await brandedTicketPdf({ png: await renderBrandedTicketPng(await INPUT()), registrationId: ID, registeredOn: '2 Jan 2027' })
    const text = geometryText(await readPdfGeometry(pdf))
    expect(text).toContain('Show this QR code at the event entrance')
    expect(text).toContain(ID)
    expect(text).toContain('2 Jan 2027')
    expect(text + Buffer.from(pdf).toString('latin1')).not.toMatch(/register\s*desk/i)
    const image = await ticketPdfImage(pdf)
    expect(decode(image!)).toBe(QR)
    expect(pdf.length).toBeLessThan(2 * 1024 * 1024)
  }, 30_000)
})

describe('the organizer logo', () => {
  const problem = async (logo: string) => { const r = await resolveOrganizerBranding(event({ logo })); return r.ok ? 'ok' : r.problem }

  it('PNG and JPEG are accepted', async () => {
    expect(await problem(await logoPng())).toBe('ok')
    expect(await problem(uri('image/jpeg', await flat(300, 200).jpeg().toBuffer()))).toBe('ok')
  })
  it('WebP, GIF, SVG, damaged, cut-off, mislabelled and over-sized files are refused', async () => {
    const png = await flat(300, 300).png().toBuffer()
    const broken = Buffer.from(png); broken.fill(0x41, 60, 90)
    expect(await problem(uri('image/webp', await flat(300, 300).webp().toBuffer()))).toBe('logo_unusable')
    expect(await problem(uri('image/gif', await flat(300, 300).gif().toBuffer()))).toBe('logo_unusable')
    expect(await problem(uri('image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')))).toBe('logo_unusable')
    expect(await problem(uri('image/png', broken))).toBe('logo_unusable')
    expect(await problem(uri('image/png', png.subarray(0, png.length - 30)))).toBe('logo_unusable')
    expect(await problem(uri('image/png', Buffer.from('<html>not an image</html>')))).toBe('logo_unusable')
    expect(await problem(await logoPng(3000, 100))).toBe('logo_unusable')
    expect(await problem(uri('image/png', Buffer.alloc(6 * 1024 * 1024)))).toBe('logo_unusable')
  }, 30_000)
  it('only this organizer’s own uploads are fetched: no other site, bucket, folder or organizer', async () => {
    for (const bad of ['https://example.com/logo.png', 'http://169.254.169.254/x', 'http://localhost/x.png', storage(`organizer-assets/${UID}/logo.png`, 'other-bucket'), storage('organizer-assets/someone-else/logo.png'), storage(`attendee-photos/${UID}/a.png`)]) {
      expect(await problem(bad)).toBe('logo_external')
    }
    expect(h.fetches).toEqual([])
    const png = await flat(300, 300).png().toBuffer()
    fetchReply = async () => new Response(new Uint8Array(png), { headers: { 'content-type': 'image/png' } })
    expect(await problem(storage(`organizer-assets/${UID}/logo.png`))).toBe('ok')
    expect(h.fetches).toHaveLength(1)
  })
  it('the event’s logo first, then the one in account settings; a broken link is not fetched twice', async () => {
    h.docs[`users/${UID}`] = { branding: { logoUrl: await logoPng() } }
    expect(await problem('')).toBe('ok')
    expect(await problem('https://example.com/logo.png')).toBe('ok')
    expect(h.reads).toEqual([`users/${UID}`, `users/${UID}`])
    const dead = storage(`organizer-assets/${UID}/gone.png`)
    h.docs[`users/${UID}`] = { branding: { logoUrl: dead } }
    expect(await problem(dead)).toBe('logo_unreachable')
    expect(h.fetches).toEqual([dead, dead])                        // a dropped connection gets one more try, and no more
    h.docs = {}
    expect(await problem('')).toBe('no_logo')
  })
  it('no organizer name, or one in a script that cannot be drawn ⇒ not available', async () => {
    for (const name of ['', '   ', '🎉', '東京クラブ']) expect(await resolveOrganizerBranding(event({ logo: await logoPng(), organizer: { name } }))).toEqual({ ok: false, problem: 'no_name', reason: 'no_name' })
  })
  it('every reason has a sentence for the organizer', () => { for (const t of Object.values(BRANDING_PROBLEM_TEXT)) expect(t.length).toBeGreaterThan(20) })
})

describe('what the ticket says', () => {
  it('the contact number is the event’s public one: absent, hidden or malformed ⇒ left out', () => {
    expect(ticketOrganizer(event()).phone).toBe('+91 98765 43210')
    expect(ticketOrganizer(event({ publicPage: { showOrganizerInfo: false } })).phone).toBe('')
    for (const phone of ['', undefined, 'call me', '12', '<b>1234567</b>', 9876543210]) expect(ticketOrganizer(event({ organizer: { phone } })).phone).toBe('')
  })
  it('date, time and venue', () => {
    expect(ticketEventFacts(event())).toEqual({ when: 'Sat, 20 March 2027 · 10:00 am'.replace('am', 'AM'), venue: 'Sample Centre, Bengaluru' })
    expect(ticketEventFacts({ eventDetails: { schedule: { startDate: 'soon' }, venue: { type: 'online', online: { platform: 'Zoom' } } } })).toEqual({ when: '', venue: 'Zoom' })
    expect(ticketEventFacts(null)).toEqual({ when: '', venue: '' })
    expect([ticketTime('00:05'), ticketTime('12:00'), ticketTime('23:59'), ticketTime('05:00 AM'), ticketTime(undefined)]).toEqual(['12:05 AM', '12:00 PM', '11:59 PM', '05:00 AM', ''])
  })
  it('emoji are dropped; text in a script without a font is never half drawn', () => {
    expect(drawableText('  Run 🏃 2027\n  Chennai ')).toBe('Run 2027 Chennai')
    expect(drawableText('தமிழ் हिन्दी Café ₹500')).toBe('தமிழ் हिन्दी Café ₹500')
    // CERT-P4 — the Indian scripts and Urdu have fonts now; a script without one still never half draws.
    for (const t of ['ಕನ್ನಡ', 'తెలుగు', 'മലയാളം', 'বাংলা', 'ਪੰਜਾਬੀ', 'ગુજરાતી', 'ଓଡ଼ିଆ', 'اردو']) expect(drawableText(t)).toBe(t)
    for (const t of ['東京 Run', 'Привет', 'Γεια']) expect(drawableText(t)).toBeNull()
    expect([drawableText(undefined), drawableText('🎉')]).toEqual(['', ''])
  })
  it('the switches: only an explicit false turns a surface off; copying keeps real choices only', () => {
    for (const e of [null, {}, { ticketBranding: null }, { ticketBranding: { surfaces: { pdf: 'false', whatsapp: 0 } } }]) expect([isTicketBrandingOff(e, 'pdf'), isTicketBrandingOff(e, 'whatsapp'), explicitTicketBranding(e)]).toEqual([false, false, null])
    const e = event({ surfaces: { pdf: false, whatsapp: true, other: false } })
    expect([isTicketBrandingOff(e, 'pdf'), isTicketBrandingOff(e, 'whatsapp'), explicitTicketBranding(e)]).toEqual([true, false, { whatsapp: true, pdf: false }])
  })
})

describe('when a ticket is branded', () => {
  it('the platform switch ships off, for new and existing configurations', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.brandedTickets).toBe(false)
    expect(FEATURE_FLAG_KEYS).toContain('brandedTickets')
  })

  // platform × event choice × logo, for both tickets
  const cases = [true, false].flatMap(platform => [undefined, true, false].flatMap(choice => [true, false].map(logo => ({ platform, choice, logo, branded: platform && choice !== false && logo }))))
  it.each(cases)('platform $platform · event switch $choice · logo $logo ⇒ branded $branded', async ({ platform, choice, logo, branded }) => {
    h.flag = platform
    for (const surface of ['whatsapp', 'pdf'] as const) {
      const other = surface === 'pdf' ? 'whatsapp' : 'pdf'
      const e = event({ logo: logo ? await logoPng() : '', surfaces: choice === undefined ? undefined : { [surface]: choice, [other]: !choice } })
      const png = await brandedTicketPng(surface, async () => e, FACTS)
      expect(png !== null).toBe(branded)
      if (png) expect(decode(png)).toBe(QR)
    }
  }, 30_000)

  it('platform off or unreadable ⇒ nothing is read at all', async () => {
    for (const flag of [false, 'throws'] as const) {
      h.flag = flag
      const load = vi.fn(async () => event())
      expect(await brandedTicketPng('pdf', load, FACTS)).toBeNull()
      expect(load).not.toHaveBeenCalled()
    }
    expect([h.reads, h.fetches]).toEqual([[], []])
  })

  it('any problem keeps the existing design instead of failing the ticket', async () => {
    const good = event({ logo: await logoPng() })
    expect(await brandedTicketPng('pdf', async () => { throw new Error('read failed') }, FACTS)).toBeNull()
    expect(await brandedTicketPng('pdf', async () => null, FACTS)).toBeNull()
    expect(await brandedTicketPng('pdf', async () => good, { ...FACTS, eventName: '東京マラソン' })).toBeNull()
    expect(await brandedTicketPng('pdf', async () => good, { ...FACTS, qrValue: 'x'.repeat(5000) })).toBeNull()
    expect(await brandedTicketPdfOrNull(good, { ...FACTS, qrValue: 'x'.repeat(5000) }, { registrationId: ID })).toBeNull()
  }, 30_000)
})

describe('the WhatsApp ticket message', () => {
  const uploads: Uint8Array[] = []
  const provider = { uploadMedia: async (m: { bytes: Uint8Array }) => { uploads.push(m.bytes); return { ok: true, mediaId: 'MEDIA1' } } } as never
  const reg = (o: object = {}) => ({ eventSlug: SLUG, status: 'confirmed', paymentStatus: 'not_required', ticketCode: CODE, ticket: { qrValue: QR }, passName: 'Delegate', attendee: { name: 'Asha Rao' }, ...o }) as never
  const prepare = (r = reg()) => prepareTicketQrMessage({ provider, reg: r, registrationId: ID, to: '919800000000', attendeeName: 'Asha Rao', eventName: 'Sample Event' })
  beforeEach(() => { uploads.length = 0; (WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR as { metaStatus: string }).metaStatus = 'active' })

  it('branded: same template, same parameters, same QR — only the picture differs', async () => {
    h.flag = false
    const plain = await prepare()
    h.flag = true; h.docs[`events/${SLUG}`] = event({ logo: await logoPng() })
    const branded = await prepare()
    expect(branded).toEqual(plain)
    expect(branded).toMatchObject({ format: 'qr', message: { templateName: 'registerdesk_event_ticket' } })
    expect(uploads.map(size)).toEqual([[1080, 1080], [1080, 1350]])
    expect(uploads.map(u => decode(u))).toEqual([QR, QR])
  }, 30_000)

  it('turned off for WhatsApp, or no logo ⇒ the existing picture', async () => {
    h.docs[`events/${SLUG}`] = event({ logo: await logoPng(), surfaces: { whatsapp: false } }); await prepare()
    h.docs[`events/${SLUG}`] = event(); await prepare()
    expect(uploads.map(size)).toEqual([[1080, 1080], [1080, 1080]])
  }, 30_000)

  it('a logo that never answers ⇒ the existing picture, well inside the time allowed', async () => {
    h.docs[`events/${SLUG}`] = event({ logo: storage(`organizer-assets/${UID}/slow.png`) })
    fetchReply = () => new Promise(() => {})
    const t = Date.now()
    expect((await prepare()).format).toBe('qr')
    expect(uploads.map(size)).toEqual([[1080, 1080]])
    expect(Date.now() - t).toBeLessThan(TICKET_QR_PREPARE_BUDGET_MS)
    expect(BRANDED_IMAGE_BUDGET_MS).toBeLessThan(TICKET_QR_PREPARE_BUDGET_MS)
  }, 30_000)

  it('cancelled, refunded, pending, or a QR of another ticket ⇒ no picture is made', async () => {
    h.docs[`events/${SLUG}`] = event({ logo: await logoPng() })
    for (const o of [{ status: 'cancelled' }, { status: 'pending' }, { paymentStatus: 'refunded' }, { ticketCode: 'RD-OTHER' }]) expect((await prepare(reg(o))).format).toBe('text')
    expect(uploads).toEqual([])
  })
})

describe('nothing is stored', () => {
  it('the branding code has no storage client, no file or database write, no cache and no link to a generated picture', () => {
    for (const f of ['brandedTicket.ts', 'brandedTicketImage.tsx', 'brandedTicketPdf.ts', 'ticketBranding.ts', 'organizerLogo.ts']) {
      // organizerLogo keeps one thing in memory, the organizer's public logo; it never sees a ticket
      const code = readFileSync(`lib/tickets/${f}`, 'utf8').replace(/const kept = new Map[^\n]*/, '')
      if (f === 'organizerLogo.ts') expect(code.replace(/^\s*(\/\/|\/?\*).*$/gm, '')).not.toMatch(/ticketCode|qrValue|registrationId|\battendee\b/)
      expect(code).not.toMatch(/adminStorage|firebase\/storage|aws-sdk|\br2\b|getSignedUrl|writeFile|createWriteStream|\.(set|update|add|upload)\(\{|unstable_cache|new Map/i)
    }
  })
})
