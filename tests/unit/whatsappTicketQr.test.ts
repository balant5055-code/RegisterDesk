// WhatsApp event ticket QR — UNIT layer. The PNG is really rendered and really decoded; Meta is a stub (global
// fetch is replaced, so nothing can leave the machine).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { writeFileSync } from 'node:fs'
import { PNG, decodeTicketQr as decode } from '../emulator/helpers/decodeTicketQr'

const h = vi.hoisted(() => ({ flag: false as boolean | 'throws', flagReads: 0, updates: [] as Record<string, unknown>[] }))
vi.mock('@/lib/config/resolveFeatureFlags', () => ({
  getFeatureFlags: async () => { h.flagReads++; if (h.flag === 'throws') throw new Error('config down'); return { whatsappTicketQr: h.flag } },
}))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: { collection: () => ({ doc: () => ({ update: async (p: Record<string, unknown>) => { h.updates.push(p) } }) }) }, adminAuth: {},
}))

import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'
import { buildQrValue } from '@/lib/tickets/generate'
import { ticketCodeFromQr } from '@/lib/checkin/qr'
import { qrModules } from '@/lib/qr/draw'
import { QR_TICKET_IMAGE_SIZE, qrTicketEventName, qrTicketGeometry, qrTicketHolderLine, renderQrTicketPng } from '@/lib/tickets/qrTicketImage'
import { MetaWhatsAppProvider, type WhatsAppProvider } from '@/lib/whatsapp/provider'
import { buildTemplatePayload } from '@/lib/whatsapp/payload'
import { isOrganizerBroadcastTemplate, resolveWhatsAppTemplate, resolveWhatsAppTemplateByType, WHATSAPP_TEMPLATE_REGISTRY } from '@/lib/whatsapp/registry'
import { prepareTicketQrMessage, recordTicketQrFormat, TICKET_QR_PREPARE_BUDGET_MS } from '@/lib/registrations/whatsappTicketQr'
import { shapeIndicWords } from '@/lib/tickets/indicText'
import { ticketTemplateMismatches } from '@/lib/whatsapp/ticketTemplateCheck'
import { callbackDataFor, parseCallbackData } from '@/lib/whatsapp/acceptance'
import { memberTicketRecipient } from '@/lib/whatsapp/memberTicketQr'
import type { RegistrationDocument } from '@/lib/registrations/types'


const SLUG = 'sample-community-conference', ID = 'AbCdEf0123456789xyzQ', CODE = 'RD-TEST1234'
const QR = buildQrValue(SLUG, ID, CODE)
const REG = (o: Record<string, unknown> = {}) => ({
  eventSlug: SLUG, status: 'confirmed', paymentStatus: 'not_required', ticketCode: CODE, ticket: { qrValue: QR }, attendee: { name: 'Test Attendee' }, ...o,
}) as unknown as RegistrationDocument
const entry = WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR as { metaStatus: string }
const SHIPPED_STATUS = entry.metaStatus   // what production runs, before any test changes it

const uploads: { bytes: Uint8Array; mimeType: string }[] = []
let uploadResult: () => Promise<unknown>
const provider = { uploadMedia: async (m: { bytes: Uint8Array; mimeType: string }) => { uploads.push(m); return uploadResult() } } as unknown as WhatsAppProvider
const prepare = (reg = REG()) => prepareTicketQrMessage({ provider, reg, registrationId: ID, to: '919800000000', attendeeName: 'Test Attendee', eventName: 'Sample Event' })

beforeEach(() => {
  h.flag = true; h.flagReads = 0; h.updates = []; uploads.length = 0
  uploadResult = async () => ({ ok: true, mediaId: 'MEDIA1' })
  entry.metaStatus = 'active'
  vi.spyOn(console, 'warn').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { entry.metaStatus = SHIPPED_STATUS; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('QR ticket PNG', () => {
  it('is a 1080×1080 8-bit PNG well under Meta’s 5 MB limit', async () => {
    const bytes = await renderQrTicketPng({ eventName: 'Sample Event', ticketCode: CODE, qrValue: QR })
    expect([...bytes.slice(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(bytes[24]).toBe(8)                        // bit depth
    expect([2, 6]).toContain(bytes[25])              // RGB / RGBA
    const png = PNG.sync.read(Buffer.from(bytes))
    expect([png.width, png.height]).toEqual([QR_TICKET_IMAGE_SIZE, QR_TICKET_IMAGE_SIZE])
    expect(bytes.length).toBeLessThan(1024 * 1024)
    if (process.env.QR_SAMPLE_OUT) writeFileSync(process.env.QR_SAMPLE_OUT, bytes)
  })

  it('decodes to EXACTLY the registration’s ticket QR value, which the gate reads as its ticket code', async () => {
    const bytes = await renderQrTicketPng({ eventName: 'Sample Event', ticketCode: CODE, qrValue: QR })
    expect(decode(bytes)).toBe(QR)
    expect(ticketCodeFromQr(decode(bytes))).toBe(CODE)
  })

  it.each([540, 360])('still scans when shown %i px wide', async (w) => {
    expect(decode(await renderQrTicketPng({ eventName: 'Sample Event', ticketCode: CODE, qrValue: QR }), w)).toBe(QR)
  })

  it('a very long event name and event address neither cover the QR nor make it unscannable', async () => {
    const qr = buildQrValue('a-very-long-event-address-'.repeat(4), ID, CODE)
    const bytes = await renderQrTicketPng({ eventName: 'International Conference on Community Development and Leadership '.repeat(3), ticketCode: CODE, qrValue: qr })
    if (process.env.QR_SAMPLE_OUT) writeFileSync(process.env.QR_SAMPLE_OUT.replace('.png', '-long.png'), bytes)
    expect(decode(bytes)).toBe(qr)
    expect([...qrTicketEventName('x'.repeat(500))]).toHaveLength(80)
  })

  it('keeps four clear modules around the QR, on whole pixels', async () => {
    const { dim } = qrModules(QR)
    const { modulePx, sizePx } = qrTicketGeometry(dim)
    expect(Number.isInteger(modulePx)).toBe(true)
    expect(sizePx).toBe((dim + 8) * modulePx)
    const png = PNG.sync.read(Buffer.from(await renderQrTicketPng({ eventName: 'Sample Event', ticketCode: CODE, qrValue: QR })))
    const left = Math.round((1080 - sizePx) / 2), top = Math.round(210 + (640 - sizePx) / 2)
    const at = (x: number, y: number) => png.data[(y * 1080 + x) * 4]
    for (let i = 0; i < sizePx; i++) for (let q = 0; q < modulePx * 4; q += 4) {
      expect(at(left + i, top + q)).toBe(255); expect(at(left + i, top + sizePx - 1 - q)).toBe(255)
      expect(at(left + q, top + i)).toBe(255); expect(at(left + sizePx - 1 - q, top + i)).toBe(255)
    }
    expect(at(left + 4 * modulePx, top + 4 * modulePx)).toBe(0)                              // first finder module, sharp edge
  })
})

describe('Tamil and Hindi', () => {
  const NAMES: [string, string][] = [
    ['tamil', 'தமிழ் மாநாடு கொண்டாட்டம் 2026'], ['hindi', 'हिन्दी सम्मेलन कार्यक्रम, दिल्ली'], ['mixed', 'Chennai தமிழ்-2026 · विद्या Summit'],
    ['long', 'அனைத்திந்திய தமிழ் இலக்கிய மற்றும் பண்பாட்டு மாநாடு சென்னை மாநகரம் கொண்டாட்டம் 2026'],
  ]
  it.each(NAMES)('%s event name: the QR decodes to the exact ticket value, full size and at 360 px, with no network use', async (id, eventName) => {
    const net = vi.fn(async () => { throw new Error('no network') })
    vi.stubGlobal('fetch', net)
    const bytes = await renderQrTicketPng({ eventName, ticketCode: CODE, qrValue: QR, holder: { name: 'கார்த்திக் ஸ்ரீ', position: 'Member 2 of 4' } })
    if (process.env.QR_SAMPLE_OUT) writeFileSync(process.env.QR_SAMPLE_OUT.replace('.png', `-${id}.png`), bytes)
    expect(decode(bytes)).toBe(QR)
    expect(decode(bytes, 360)).toBe(QR)
    expect(net.mock.calls.filter(c => !String((c as unknown[])[0]).startsWith('data:'))).toEqual([])
  })
  it('letters are joined and reordered by the font’s own rules', async () => {
    const width = async (s: string) => { const r = (await shapeIndicWords(s))![0][0]; return r.kind === 'path' ? r.widthEm : NaN }
    // conjuncts are one joined shape, narrower than their letters side by side
    expect(await width('क्ष')).toBeLessThan(await width('क') + await width('ष'))
    expect(await width('ஸ்ரீ')).toBeLessThan(await width('ஸ்') + await width('ரீ'))
    // the vowel sign of हि and the first half of கொ are drawn BEFORE the consonant
    const start = async (s: string) => { const r = (await shapeIndicWords(s))![0][0]; return r.kind === 'path' ? r.d.slice(0, 20) : '' }
    expect(await start('हि')).not.toBe(await start('ह'))
    expect(await start('கொ')).not.toBe(await start('க'))
    expect((globalThis as { regeneratorRuntime?: unknown }).regeneratorRuntime).toBeUndefined()
  })
  it('plain English names take the original path; long names are cut between syllables', async () => {
    expect(await shapeIndicWords('Sample Event')).toBeNull()
    expect(qrTicketEventName('கொ'.repeat(100))).toBe('கொ'.repeat(79) + '…')
  })
  it('a person’s name in a script without a local font is left out rather than fetched for', () => {
    expect(qrTicketHolderLine(undefined)).toBe('Ticket code')
    expect(qrTicketHolderLine({ name: 'Asha Rao', position: 'Member 2 of 4' })).toBe('Asha Rao · Member 2 of 4')
    expect(qrTicketHolderLine({ name: 'கார்த்திக்', position: 'Member 3 of 4' })).toBe('கார்த்திக் · Member 3 of 4')
    expect(qrTicketHolderLine({ name: '田中', position: 'Member 4 of 4' })).toBe('Member 4 of 4')
  })
})

describe('Meta template match', () => {
  const E = WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR
  const META = () => ({
    name: 'registerdesk_event_ticket', language: 'en', status: 'APPROVED', category: 'UTILITY', parameter_format: 'POSITIONAL',
    components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hi {{1}}, your ticket for {{2}} is ready.' }, { type: 'FOOTER', text: 'RegisterDesk' }] as { type: string; format?: string; text?: string; buttons?: { type: string; url?: string }[] }[],
  })
  it('what RegisterDesk sends: exact name, English, image header, two variables', () => {
    expect(E).toMatchObject({ templateName: 'registerdesk_event_ticket', language: 'en', languages: ['en'], category: 'utility', headerMedia: 'image', requiredVariables: ['attendeeName', 'eventName'] })
    expect(ticketTemplateMismatches(E, META())).toEqual([])
  })
  it.each([
    ['another language', { language: 'en_US' }, 'Language'], ['another name', { name: 'registerdesk_event_tickets' }, 'Template name'],
    ['not approved yet', { status: 'PENDING' }, 'Status'], ['re-categorised by Meta', { category: 'MARKETING' }, 'Category'],
    ['named variables', { parameter_format: 'NAMED' }, 'Variable style'],
    ['no image header', { components: [{ type: 'BODY', text: '{{1}} {{2}}' }] }, 'Header'],
    ['one variable', { components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hi {{1}}' }] }, 'Body variables'],
    ['three variables', { components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: '{{1}} {{2}} {{3}}' }] }, 'Body variables'],
    ['a variable button link', { components: [...META().components, { type: 'BUTTONS', buttons: [{ type: 'URL', url: 'https://x.test/{{1}}' }] }] }, 'Buttons'],
  ])('%s ⇒ reported', (_n, over, label) => {
    const m = ticketTemplateMismatches(E, { ...META(), ...over })
    expect(m).toHaveLength(1)
    expect(m[0]).toContain(label)
  })
})

describe('team members', () => {
  it('a ticket goes to the member’s own number, else to the booking’s contact, else nowhere', () => {
    expect(memberTicketRecipient({ phoneNormalized: '9800000002' }, '9800000001')).toEqual({ to: '919800000002', via: 'member' })
    expect(memberTicketRecipient({}, '+91 98000 00001')).toEqual({ to: '919800000001', via: 'lead' })
    expect(memberTicketRecipient({ phoneNormalized: '12' }, '9800000001')).toEqual({ to: '919800000001', via: 'lead' })
    expect(memberTicketRecipient({}, undefined)).toBeNull()
  })
  it('the webhook reference round-trips and is distinct from the registration’s', () => {
    const ref = { kind: 'member_ticket', registrationId: 'r1', memberId: 'r1_m2' } as const
    expect(callbackDataFor(ref)).toBe('rd1:mem:r1:r1_m2')
    expect(parseCallbackData('rd1:mem:r1:r1_m2')).toEqual(ref)
    expect(parseCallbackData('rd1:mem:r1')).toBeNull()
  })
})

describe('the feature flag is the remaining lock, and is off by default', () => {
  it('the template ships active; the QR flag and teamMembersV2 ship false', () => {
    expect(SHIPPED_STATUS).toBe('active')
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags).toMatchObject({ whatsappTicketQr: false, teamMembersV2: false })
  })
  it('a template back in review cannot be sent', () => {
    entry.metaStatus = 'in_review'
    expect(resolveWhatsAppTemplate('EVENT_TICKET_QR', '919800000000', { attendeeName: 'A', eventName: 'E' }, { headerImageId: 'M' })).toMatchObject({ ok: false })
  })
  it('flag ON but template in review ⇒ off: no config read, no upload', async () => {
    entry.metaStatus = 'in_review'
    expect(await prepare()).toEqual({ format: 'off' })
    expect([h.flagReads, uploads.length]).toEqual([0, 0])
  })
  it.each([false, 'throws'] as const)('template approved but flag %s ⇒ off, nothing recorded', async (flag) => {
    h.flag = flag
    const r = await prepare()
    expect(r).toEqual({ format: 'off' })
    await recordTicketQrFormat(ID, r)
    expect([uploads.length, h.updates.length]).toEqual([0, 0])
  })
  it('is never something an organizer can broadcast', () => {
    expect(isOrganizerBroadcastTemplate('EVENT_TICKET_QR')).toBe(false)
  })
})

describe('preparing the message', () => {
  it('uploads the attendee’s own QR and sends it as the template’s image header, by media id', async () => {
    const r = await prepare()
    expect(r.format).toBe('qr')
    if (r.format !== 'qr') return
    expect(uploads).toHaveLength(1)
    expect(uploads[0].mimeType).toBe('image/png')
    expect(decode(uploads[0].bytes)).toBe(QR)
    expect(buildTemplatePayload(r.message)).toMatchObject({
      to: '919800000000',
      template: {
        name: 'registerdesk_event_ticket', language: { code: 'en' },
        components: [
          { type: 'header', parameters: [{ type: 'image', image: { id: 'MEDIA1' } }] },
          { type: 'body', parameters: [{ type: 'text', text: 'Test Attendee' }, { type: 'text', text: 'Sample Event' }] },
        ],
      },
    })
  })
  it('an older registration without a stored QR value gets the one its ticket page builds', async () => {
    await prepare(REG({ ticket: undefined }))
    expect(decode(uploads[0].bytes)).toBe(QR)
  })
  it.each([
    ['pending', { status: 'pending' }], ['rejected', { status: 'rejected' }], ['cancelled', { status: 'cancelled' }],
    ['no ticket code', { ticketCode: '' }], ['a QR for another code', { ticket: { qrValue: buildQrValue(SLUG, ID, 'RD-OTHER000') } }],
  ])('%s ⇒ no QR is rendered or uploaded', async (_n, o) => {
    expect((await prepare(REG(o))).format).toBe('text')
    expect(uploads).toHaveLength(0)
  })
  it('a refused upload falls back to text with a reason that names no secret', async () => {
    uploadResult = async () => ({ ok: false, error: 'x', httpStatus: 400, code: 100 })
    const r = await prepare()
    expect(r).toEqual({ format: 'text', reason: 'QR ticket image upload to Meta failed (HTTP 400, code 100)' })
    await recordTicketQrFormat(ID, r)
    expect(h.updates[0]).toMatchObject({ whatsappTicketQr: { format: 'text', reason: expect.stringContaining('upload') } })
  })
  it('an upload that throws, or never answers, also falls back', async () => {
    uploadResult = async () => { throw new Error('socket') }
    expect((await prepare()).format).toBe('text')
    uploadResult = () => new Promise(() => {})
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const p = prepare()
    await vi.advanceTimersByTimeAsync(TICKET_QR_PREPARE_BUDGET_MS)
    expect(await p).toMatchObject({ format: 'text', reason: expect.stringContaining('in time') })
  })
  it('the resolver refuses the template without an image, and adds no header to any other template', () => {
    expect(resolveWhatsAppTemplateByType('EVENT_TICKET_QR', '919800000000', { attendeeName: 'A', eventName: 'E' })).toMatchObject({ ok: false })
    const text = resolveWhatsAppTemplate('REGISTRATION_CONFIRMATION', '919800000000', { attendeeName: 'A', eventName: 'E', ticketCode: 'T' }, { headerImageId: 'M' })
    expect(text).toMatchObject({ ok: true, message: { templateName: 'registration_confirmation' } })
    expect(JSON.stringify(text)).not.toContain('headerParameters')
  })
})

describe('media upload request', () => {
  const real = new MetaWhatsAppProvider({ accessToken: 'TOKEN', phoneNumberId: 'PNID', businessAccountId: 'W', apiVersion: 'v21.0', apiTimeoutMs: 1000 } as never)
  it('posts multipart form data to /{phone number id}/media and returns the id', async () => {
    const calls: [string, RequestInit][] = []
    vi.stubGlobal('fetch', async (u: string, i: RequestInit) => { calls.push([u, i]); return new Response('{"id":"M9"}') })
    expect(await real.uploadMedia({ bytes: new Uint8Array([1, 2, 3]), mimeType: 'image/png', filename: 'event-ticket.png' })).toEqual({ ok: true, mediaId: 'M9' })
    const [url, init] = calls[0], form = init.body as FormData
    expect(url).toBe('https://graph.facebook.com/v21.0/PNID/media')
    expect(init.headers).not.toHaveProperty('Content-Type')           // fetch must set the boundary itself
    expect([form.get('messaging_product'), form.get('type')]).toEqual(['whatsapp', 'image/png'])
    expect([...new Uint8Array(await (form.get('file') as File).arrayBuffer())]).toEqual([1, 2, 3])
  })
  it('a Meta refusal, an answer without an id, and a network failure are all reported as failures', async () => {
    const m = { bytes: new Uint8Array([1]), mimeType: 'image/png' as const, filename: 'a.png' }
    vi.stubGlobal('fetch', async () => new Response('{"error":{"code":100,"message":"bad"}}', { status: 400 }))
    expect(await real.uploadMedia(m)).toMatchObject({ ok: false, httpStatus: 400, code: 100 })
    vi.stubGlobal('fetch', async () => new Response('{}'))
    expect(await real.uploadMedia(m)).toMatchObject({ ok: false })
    vi.stubGlobal('fetch', async () => { throw new Error('down') })
    expect(await real.uploadMedia(m)).toMatchObject({ ok: false })
  })
  it('JSON posts are unchanged', async () => {
    let init: RequestInit = {}
    vi.stubGlobal('fetch', async (_u: string, i: RequestInit) => { init = i; return new Response('{"messages":[{"id":"w"}]}') })
    await real.sendTemplate({ to: '919800000000', templateName: 't', languageCode: 'en' })
    expect(init.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(typeof init.body).toBe('string')
  })
})
