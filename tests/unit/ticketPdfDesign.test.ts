// RD-TICKET-REDESIGN — the attendee ticket PDF, at the HTTP boundary.
//
// ═══ THE DEFECT THIS REPLACES ════════════════════════════════════════════════
// The previous layout drew every field with a bare `page.drawText(value, …)` — no maxWidth,
// no wrapping, no measurement. pdf-lib does not clip; it paints past the page edge and the
// text is silently lost. On the old 360×560pt page that was the NORMAL case, not an edge case:
//
//   • the live event's real venue — "Nallammal Temple, Mangalam (Near Tirupur Rotary West),
//     Tirupur" — ended at x=359 on a 360pt page
//   • a longer venue ended at x=555: 195pt (54%) beyond the page, entirely invisible
//   • a long pass name ended at x=441, a long attendee name at x=375
//
// The event name and header meta line used `.slice(0, 46)` / `.slice(0, 72)` — character
// counts, which have no relationship to rendered width.
//
// So these tests measure GEOMETRY, not byte counts. "The PDF generated successfully" and "the
// venue is missing from it" were both true before, and only measurement separates them.
//
// ═══ WHAT MUST NOT CHANGE ════════════════════════════════════════════════════
// The QR payload, ticket code and registration id are check-in infrastructure. The redesign
// is presentation only, and the tests below pin that: same payload, same code, no writes, no
// storage, no extra reads, unchanged authorization.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readPdfGeometry, findLayoutProblems, geometryText, embeddedFontNames } from '../helpers/pdfGeometry'

const REG    = 'reg_7Kd91mQb3x'
const TICKET = 'RD-AN6FWNCA'
const SLUG   = 'vanathukkul-noyyal-marathon-2026'
const ORG    = 'org_abc123'
const QR     = `RD:${SLUG}:${REG}:${TICKET}`

/** RD-TICKET-MOBILE — a 9:16 portrait page (405×720pt = 1080×1920px reference) with a 16pt safe margin. */
const PAGE_W = 405, PAGE_H = 720, MARGIN = 16

type Doc = Record<string, unknown>

let registration: Doc
let eventDetails: Doc
let docReads = 0
// vi.mock factories are hoisted above ordinary consts, so anything they touch must be
// hoisted too — otherwise the factory runs before the const is initialised.
const { storageCalls, writes } = vi.hoisted(() => ({
  storageCalls: [] as string[],
  writes:       [] as string[],
}))

const freshRegistration = (o: Doc = {}): Doc => ({
  id: REG, eventSlug: SLUG, passId: 'p1', passName: '5 KM Walkathon',
  eventName: 'VANATHUKKUL NOYYAL MARATHON', organizerUid: ORG, uid: 'attendee_1',
  attendee: { name: 'Bala', email: 'bala@example.com', phone: '+919840012345' },
  status: 'confirmed', paymentStatus: 'paid', amount: 50000, ticketCode: TICKET,
  ticket: { ticketId: REG, qrValue: QR, qrGeneratedAt: null },
  registeredAt: { toDate: () => new Date('2026-06-02T09:15:00Z') },
  updatedAt: { toDate: () => new Date('2026-06-10T10:00:00Z'), toMillis: () => 1781431200000 },
  ...o,
})

const freshEvent = (o: Doc = {}): Doc => ({
  info: { name: 'VANATHUKKUL NOYYAL MARATHON' },
  schedule: { startDate: '2026-08-22', startTime: '05:00 AM' },
  venue: { type: 'physical', physical: {
    name: 'Nallammal Temple, Mangalam (Near Tirupur Rotary West)', city: 'Tirupur' } },
  organizer: { name: 'Vanathukkul Trust' },
  ...o,
})

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({
      doc: () => ({
        get: async () => { docReads += 1; return { exists: true, data: () => registration } },
        // Any mutation would be VISIBLE here. The claim under test is that rendering a
        // ticket writes nothing at all, so these must never be called.
        set:    async () => { writes.push('set') },
        update: async () => { writes.push('update') },
        delete: async () => { writes.push('delete') },
      }),
      add: async () => { writes.push('add') },
    }),
    runTransaction: async () => { writes.push('runTransaction') },
    batch: () => { writes.push('batch'); return {} },
  },
  adminAuth: { verifyIdToken: async () => ({ uid: ORG }) },
}))

let eventReads = 0
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async () => { eventReads += 1; return { eventDetails } },
}))
vi.mock('@/lib/rateLimit', () => ({ getClientIp: () => '203.0.113.9' }))
vi.mock('@/lib/rateLimit/policies', () => ({
  RATE_POLICY: { pdfDownload: {} },
  checkPolicy: () => ({ limited: false, retryAfter: 0 }),
}))
vi.mock('@/features/platform-storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload:            async () => { storageCalls.push('upload'); return { metadata: { path: 'x', size: 0 } } },
      download:          async () => { storageCalls.push('download'); throw new Error('no') },
      exists:            async () => { storageCalls.push('exists'); return false },
      generateSignedUrl: async () => { storageCalls.push('sign'); return 'https://x' },
      delete:            async () => { storageCalls.push('delete') },
    },
  }
})

import { GET } from '@/app/api/tickets/[registrationId]/pdf/route'

async function download(opts: { auth?: string } = { auth: 'Bearer organizer-token' }) {
  const req = new NextRequest(`https://registerdesk.in/api/tickets/${REG}/pdf`, {
    headers: opts.auth ? { authorization: opts.auth } : {},
  })
  const res = await GET(req, { params: Promise.resolve({ registrationId: REG }) })
  if (res.status !== 200) return { res, geo: null, text: '' }
  const bytes = new Uint8Array(await res.arrayBuffer())
  const geo = await readPdfGeometry(bytes)
  return { res, geo, text: geometryText(geo), bytes }
}

beforeEach(() => {
  registration = freshRegistration()
  eventDetails = freshEvent()
  docReads = 0; eventReads = 0
  storageCalls.length = 0; writes.length = 0
})

// ─────────────────────────────────────────────────────────────────────────────
describe('the ticket renders', () => {
  it('returns exactly one 9:16 portrait page', async () => {
    const { res, geo } = await download()
    expect(res.status).toBe(200)
    expect(geo!.pageCount).toBe(1)
    expect(Math.round(geo!.width)).toBe(PAGE_W)
    expect(Math.round(geo!.height)).toBe(PAGE_H)
    expect(geo!.height / geo!.width).toBeCloseTo(16 / 9, 3)
  })

  it('embeds the brand faces — Fraunces, Geist and Geist Mono — as vector fonts', async () => {
    const { bytes } = await download()
    const names = await embeddedFontNames(bytes!)
    expect(names.some(n => /^Fraunces/.test(n))).toBe(true)
    expect(names.some(n => /^Geist-/.test(n))).toBe(true)
    expect(names.some(n => /^GeistMono/.test(n))).toBe(true)
    expect(names.some(n => /Helvetica|Courier/.test(n))).toBe(false)
  })

  it('carries every required field', async () => {
    const { text } = await download()
    for (const expected of [
      'Bala',                            // attendee
      '5 KM Walkathon',                  // pass
      'VANATHUKKUL NOYYAL MARATHON',     // event
      'CONFIRMED',                       // status
      TICKET,                            // ticket code
    ]) expect(text).toContain(expected)
  })

  it('shows the event date, time and venue', async () => {
    const { text } = await download()
    expect(text).toContain('22 August 2026')
    expect(text).toContain('05:00 AM')
    expect(text).toContain('Nallammal Temple')
    expect(text).toContain('Tirupur')
  })

  it('a 24-hour stored start time prints in 12-hour form', async () => {
    eventDetails = freshEvent({ schedule: { startDate: '2026-08-22', startTime: '17:30' } })
    const { text } = await download()
    expect(text).toContain('5:30 PM')
    expect(text).not.toContain('17:30')
  })

  it('carries the RegisterDesk branding and entry instruction', async () => {
    const { text } = await download()
    expect(text).toContain('Register Desk')        // wordmark: "Register" + violet "Desk"
    expect(text).toContain('Create. Connect. Celebrate.')
    expect(text).toContain('EVENT TICKET')
    expect(text).toContain('Ticket Details')
    expect(text).toContain('Keep this ticket ready')
    expect(text).toContain('registerdesk.in')
  })
})

// ── THE REGRESSION ──────────────────────────────────────────────────────────
describe('nothing overflows, clips or overlaps', () => {
  const cases: [string, Doc, Doc][] = [
    ['normal', {}, {}],
    ['long attendee', { attendee: { name: 'Venkataraman Subrahmanyan Balasubramanian Krishnamurthy Iyer', email: 'x@y.com' } }, {}],
    ['long event', { eventName: 'The Greater Chennai Metropolitan Annual Charity Marathon and Community Wellness Festival 2026' }, {}],
    ['long venue', {}, { venue: { type: 'physical', physical: {
      name: 'Jawaharlal Nehru Indoor Stadium, Sydenhams Road, Periamet, Park Town', city: 'Chennai, Tamil Nadu 600003' } } }],
    ['long pass', { passName: 'Premium All-Access Weekend Marathon Pass With Breakfast And Finisher Medal' }, {}],
    ['unbroken token', { attendee: { name: 'A'.repeat(180), email: 'x@y.com' } }, {}],
    ['everything long', {
      attendee: { name: 'Venkataraman Subrahmanyan Balasubramanian Krishnamurthy', email: 'x@y.com' },
      passName: 'Premium All-Access Weekend Marathon Pass With Breakfast',
      eventName: 'The Greater Chennai Metropolitan Annual Charity Marathon and Wellness Festival 2026',
    }, { venue: { type: 'physical', physical: {
      name: 'Jawaharlal Nehru Indoor Stadium, Sydenhams Road, Periamet, Park Town', city: 'Chennai 600003' } } }],
  ]

  for (const [name, regOver, evtOver] of cases) {
    it(`${name}: stays inside the printable area, one page`, async () => {
      registration = freshRegistration(regOver)
      eventDetails = freshEvent(evtOver)
      const { geo } = await download()
      expect(geo!.pageCount).toBe(1)
      expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    })
  }

  it('the long venue actually WRAPS rather than being dropped', async () => {
    eventDetails = freshEvent({ venue: { type: 'physical', physical: {
      name: 'Jawaharlal Nehru Indoor Stadium, Sydenhams Road, Periamet, Park Town', city: 'Chennai, Tamil Nadu 600003' } } })
    const { geo, text } = await download()
    // Both ends of the venue string survive — the old layout lost the tail off-page.
    expect(text).toContain('Jawaharlal Nehru Indoor Stadium')
    expect(text).toContain('600003')
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
  })

  // MUTATION: the checker must be able to fail. A guard that cannot fire proves nothing.
  it('MUTATION: the bounds checker catches an unwrapped run like the old layout produced', async () => {
    const { geo } = await download()
    const sabotaged = {
      ...geo!,
      runs: [...geo!.runs, {
        // The real measurement from the OLD ticket: venue ending at x=555 on a 360pt page.
        x: 20, y: 300, size: 11, bold: true,
        text: 'Jawaharlal Nehru Indoor Stadium, Sydenhams Road, Periamet, Park Town, Chennai',
        width: 535,
      }],
    }
    const problems = findLayoutProblems(sabotaged, MARGIN)
    expect(problems.some(p => p.kind === 'right-overflow')).toBe(true)
  })

  it('MUTATION: the checker catches overlapping text on one baseline', async () => {
    const { geo } = await download()
    const sabotaged = {
      ...geo!,
      runs: [
        { x: 48, y: 400, size: 10, bold: false, text: 'AAAA', width: 100 },
        { x: 60, y: 400, size: 10, bold: false, text: 'BBBB', width: 100 },
      ],
    }
    expect(findLayoutProblems(sabotaged, MARGIN).some(p => p.kind === 'overlap')).toBe(true)
  })
})

// ── DYNAMIC DATA ────────────────────────────────────────────────────────────
describe('the ticket always reflects the current registration', () => {
  it('an edited attendee name appears on the next download, and the old one does not', async () => {
    registration.attendee = { name: 'Old Name', email: 'x@y.com' }
    expect((await download()).text).toContain('Old Name')

    registration.attendee = { name: 'New Name', email: 'x@y.com' }
    const after = await download()
    expect(after.text).toContain('New Name')
    expect(after.text).not.toContain('Old Name')
  })

  it('renaming changes NEITHER the ticket code NOR the QR payload', async () => {
    const before = await download()
    registration.attendee = { name: 'Completely Different Person', email: 'x@y.com' }
    const after = await download()

    expect(before.text).toContain(TICKET)
    expect(after.text).toContain(TICKET)
    expect(registration.ticketCode).toBe(TICKET)
    expect((registration.ticket as Doc).qrValue).toBe(QR)
  })

  it('re-reads the registration on every request', async () => {
    await download(); expect(docReads).toBe(1)
    await download(); expect(docReads).toBe(2)
  })

  it('forbids caching', async () => {
    const { res } = await download()
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toBe('application/pdf')
  })
})

// ── SPARSE DATA ─────────────────────────────────────────────────────────────
describe('missing optional data degrades cleanly', () => {
  it('no schedule and no venue still renders one clean page', async () => {
    eventDetails = freshEvent({ schedule: {}, venue: {} })
    const { geo } = await download()
    expect(geo!.pageCount).toBe(1)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
  })

  it('never prints N/A, undefined, null or a bare dash for an absent field', async () => {
    eventDetails = freshEvent({ schedule: {}, venue: {} })
    registration = freshRegistration({ registeredAt: undefined })
    const { text } = await download()
    expect(text).not.toMatch(/\bN\/A\b|\bundefined\b|\bnull\b/)
    expect(text).not.toMatch(/(^|\s)[-—](\s|$)/)
  })

  it('an online event renders its platform as the venue', async () => {
    eventDetails = freshEvent({ venue: { type: 'online', online: { platform: 'Zoom' } } })
    const { text } = await download()
    expect(text).toContain('Zoom')
  })

  it('a cancelled registration shows CANCELLED, not CONFIRMED', async () => {
    registration = freshRegistration({ status: 'cancelled' })
    const { text } = await download()
    expect(text).toContain('CANCELLED')
    expect(text).not.toContain('CONFIRMED')
  })

  it('a pending registration shows PENDING', async () => {
    registration = freshRegistration({ status: 'pending' })
    expect((await download()).text).toContain('PENDING')
  })

  it('a registration with no stored qrValue still renders (payload derived by the route)', async () => {
    registration = freshRegistration({ ticket: undefined })
    const { res, geo } = await download()
    expect(res.status).toBe(200)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
  })
})

// ── SAFETY ──────────────────────────────────────────────────────────────────
describe('the redesign introduced no new side effects', () => {
  it('performs NO Firestore write of any kind', async () => {
    await download()
    expect(writes).toEqual([])
  })

  it('performs NO object-storage call', async () => {
    await download()
    expect(storageCalls).toEqual([])
  })

  it('reads exactly one registration and one event — no unbounded query', async () => {
    await download()
    expect(docReads).toBe(1)
    expect(eventReads).toBe(1)
  })

  it('still refuses a request with no credentials', async () => {
    const res = await GET(
      new NextRequest(`https://registerdesk.in/api/tickets/${REG}/pdf`),
      { params: Promise.resolve({ registrationId: REG }) },
    )
    expect(res.status).toBe(403)
  })
})

describe('the route kept its responsibilities and gave up only the layout', () => {
  const src = readFileSync(
    resolve(process.cwd(), 'app/api/tickets/[registrationId]/pdf/route.ts'), 'utf8')
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

  it('still derives the QR payload exactly as before', () => {
    expect(code).toMatch(/reg\.ticket\?\.qrValue \?\? buildQrValue\(reg\.eventSlug, registrationId, reg\.ticketCode\)/)
  })

  it('still enforces both authorization paths', () => {
    expect(code).toMatch(/verifyTicketToken\(registrationId, tokenParam\)/)
    expect(code).toMatch(/reg\.uid === uid\) \|\| \(reg\.organizerUid === uid/)
  })

  it('still reads exactly one registration document', () => {
    expect(code).toMatch(/collection\('registrations'\)\.doc\(registrationId\)\.get\(\)/)
  })

  it('no longer contains inline layout code', () => {
    expect(code).not.toMatch(/drawField|drawQrToPdf|StandardFonts|addPage/)
    expect(code).toMatch(/generateTicketPdf\(/)
  })

  it('persists nothing', () => {
    expect(code).not.toMatch(/storage\.upload|\.set\(|\.update\(|runTransaction/)
  })
})

describe('the generator cannot crash on unrenderable text', () => {
  it('every drawn string passes through the sanitiser', () => {
    const gen = readFileSync(resolve(process.cwd(), 'lib/tickets/pdf.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    // Exactly one raw drawText may exist — the one inside `write()`.
    expect((gen.match(/page\.drawText\(/g) ?? []).length).toBe(1)
  })

  it('survives non-WinAnsi input in every user-supplied field', async () => {
    registration = freshRegistration({
      attendee: { name: 'பிரதீப் 🏃', email: 'x@y.com' },
      passName: '10K – Timed “Elite”',
      eventName: 'சென்னை Marathon — 2026',
    })
    eventDetails = freshEvent({ venue: { type: 'physical', physical: { name: 'Marina · Beach', city: 'சென்னை' } } })
    const { res, geo, text } = await download()
    expect(res.status).toBe(200)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    // The Latin and typographic characters survive as real text (Geist covers – “ ” ·).
    expect(text).toContain('10K – Timed “Elite”')
    expect(text).toContain('Marina · Beach')
  })

  // RD-TICKET-MOBILE language scope: Tamil, Hindi, Telugu, Kannada, Bengali (shaped Noto outlines) and Cyrillic (Geist).
  it.each([
    ['Tamil',   'பிரதீப் குமார்',         'சென்னை மாரத்தான் 2026'],
    ['Hindi',   'प्रिया शर्मा',            'दिल्ली मैराथन 2026'],
    ['Telugu',  'వెంకట లక్ష్మి నారాయణ',   'హైదరాబాద్ మారథాన్ 2026'],
    ['Kannada', 'ರಾಜ್‌ಕುಮಾರ್ ಶಿವಣ್ಣ',       'ಬೆಂಗಳೂರು ಮ್ಯಾರಥಾನ್ 2026'],
    ['Bengali', 'সৌমিত্র চট্টোপাধ্যায়',     'কলকাতা ম্যারাথন ২০২৬'],
  ])('%s names and event titles render on one clean page as shaped outlines', async (_s, name, event) => {
    registration = freshRegistration({ attendee: { name, email: 'x@y.com' }, eventName: event })
    const { res, geo, text } = await download()
    expect(res.status).toBe(200)
    expect(geo!.pageCount).toBe(1)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    expect(text).not.toContain(name)                // the script itself is vector outlines, never a text run in a font lacking it
  })

  it('Cyrillic renders as real text in Geist', async () => {
    registration = freshRegistration({ attendee: { name: 'Иван Петров', email: 'x@y.com' }, eventName: 'Московский марафон 2026' })
    const { geo, text } = await download()
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    expect(text).toContain('Иван Петров')
    expect(text).toContain('Московский марафон 2026')
  })

  it('right-to-left scripts are out of scope: never shaped, letters left out, the ticket still renders', async () => {
    registration = freshRegistration({ attendee: { name: 'محمد عمران', email: 'x@y.com' } })
    const { res, geo, text } = await download()
    expect(res.status).toBe(200)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    expect(text).not.toMatch(/[\u0600-\u06FF]/)
    expect(text).toContain(TICKET)
    const gen = readFileSync(resolve(process.cwd(), 'lib/tickets/pdf.ts'), 'utf8')
    expect(gen).not.toMatch(/shapeRightToLeftLines/)
  })

  it('a long name is never silently truncated when the layout has room to wrap it', async () => {
    registration = freshRegistration({ attendee: { name: 'Venkataraman Subrahmanyan Balasubramanian Krishnamurthy Iyer', email: 'x@y.com' } })
    const { text } = await download()
    for (const part of ['Venkataraman', 'Subrahmanyan', 'Balasubramanian', 'Krishnamurthy', 'Iyer']) expect(text).toContain(part)
  })
})

// ── RD-TICKET-PAYMENT ───────────────────────────────────────────────────────
describe('the registration id is never printed', () => {
  it('appears nowhere on the page, in any status, with or without payment details', async () => {
    for (const over of [{}, { status: 'cancelled' }, { paymentStatus: 'not_required', amount: 0 }, { paymentId: 'pay_Abc123XYZ', paidAt: { toDate: () => new Date('2026-06-02T09:20:00Z') } }]) {
      registration = freshRegistration(over)
      const { text, bytes } = await download()
      expect(text).not.toContain(REG)
      expect(text).not.toContain('Registration ID')
      expect(Buffer.from(bytes!).toString('latin1')).not.toContain(REG)   // not in metadata either
    }
  })
})

describe('no gateway identifier anywhere in the PDF file (M2-10)', () => {
  it('payment, order and refund ids are absent from the text, the content streams and the metadata', async () => {
    const ids = { paymentId: 'pay_GATEWAYID0001', razorpayOrderId: 'order_GATEWAYID0002', paymentOrderId: 'order_GATEWAYID0002', refundId: 'rfnd_GATEWAYID0003' }
    const paidAt = { toDate: () => new Date('2026-06-02T09:20:00Z') }
    for (const over of [{}, { paymentStatus: 'pending', status: 'pending' }, { paymentStatus: 'refund_pending' }, { paymentStatus: 'refunded', refundAmount: 50000 }, { gatewayRefundedPaise: 20000 }]) {
      registration = freshRegistration({ ...ids, paidAt, ...over })
      const { text, bytes } = await download()
      expect(text).toContain('Payment Details')
      const { inflateSync } = await import('node:zlib')
      const raw = Buffer.from(bytes!).toString('latin1')
      // every FlateDecode stream inflated, so nothing hides in compressed content
      const inflated = [...raw.matchAll(/stream\r?\n([\s\S]*?)endstream/g)].map(m => { try { return inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1') } catch { return '' } }).join('\n')
      for (const id of ['GATEWAYID0001', 'GATEWAYID0002', 'GATEWAYID0003']) {
        expect(text, JSON.stringify(over)).not.toContain(id)
        expect(raw, JSON.stringify(over)).not.toContain(id)
        expect(inflated, JSON.stringify(over)).not.toContain(id)
      }
    }
  })
})

describe('the organizer in the header', () => {
  it('shows the event organizer by name, right of the RegisterDesk brand', async () => {
    const { geo, text } = await download()
    expect(text).toContain('ORGANISED BY')
    const first = geo!.runs.find(r => r.text === 'Vanathukkul')!, name = geo!.runs.find(r => r.text === 'Trust')!
    const brand = geo!.runs.find(r => r.text === 'Register')!
    expect(first.x).toBeGreaterThan(brand.x + 100)
    expect(name.x + name.width).toBeLessThanOrEqual(PAGE_W - MARGIN + 0.5)
    expect(Math.abs(name.y - brand.y)).toBeLessThan(14)          // one brand line
  })

  it('no organizer ⇒ the RegisterDesk brand alone, no caption, no placeholder', async () => {
    eventDetails = freshEvent({ organizer: {} })
    const { text } = await download()
    expect(text).not.toContain('ORGANISED BY')
    expect(text).toContain('Register Desk')
  })

  it('a very long organizer name wraps or truncates inside the page and never collides', async () => {
    eventDetails = freshEvent({ organizer: { name: 'The Greater Chennai Metropolitan Sports and Wellness Promotion Trust (Registered Society No. 1234/2026)' } })
    const { geo } = await download()
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
  })
})

describe('Payment Details — shown only when true', () => {
  const paidAt = { toDate: () => new Date('2026-06-02T09:20:00Z') }
  it('a free registration has NO Payment Details section', async () => {
    registration = freshRegistration({ paymentStatus: 'not_required', amount: 0 })
    const { text } = await download()
    expect(text).not.toContain('Payment Details')
    expect(text).not.toMatch(/\bPAID\b|Amount Paid/)
  })

  it('a captured payment shows PAID, the amount and the date — and no gateway id of any kind (M2-10)', async () => {
    registration = freshRegistration({ paymentId: 'pay_PqR7sT2uVw9XyZ', razorpayOrderId: 'order_SECRETORDER1', paymentOrderId: 'order_SECRETORDER1', paidAt })
    const { text, geo } = await download()
    expect(text).toContain('Payment Details')
    expect(text).toContain('PAID')
    expect(text).toContain('₹500')
    expect(text).toContain('2 Jun 2026')
    expect(text).not.toMatch(/pay_|order_|rfnd_|Payment ID/)
    expect(text).not.toContain('Payment Method')            // a gateway checkout stores no method: never guessed
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    // Ticket Details come first, Payment Details below them, the check-in panel last (pdf y grows upward)
    const y = (s: string) => geo!.runs.find(r => r.text.includes(s))!.y
    expect(y('Ticket Details')).toBeGreaterThan(y('Payment Details'))
    expect(y('Payment Details')).toBeGreaterThan(y('Keep this ticket ready'))
  })

  it('a pending payment never says PAID and states no payment id or date', async () => {
    registration = freshRegistration({ status: 'pending', paymentStatus: 'pending', paymentId: 'pay_NotCaptured01', paidAt })
    const { text } = await download()
    expect(text).toContain('PAYMENT PENDING')
    expect(text).not.toMatch(/\bPAID\b|Amount Paid/)
    expect(text).not.toContain('pay_NotCaptured01')
    expect(text).not.toContain('Payment Date')
  })

  it('a refunded payment says REFUNDED with the refunded amount, and the ticket is void', async () => {
    registration = freshRegistration({ paymentStatus: 'refunded', refundAmount: 50000, paymentId: 'pay_PqR7sT2uVw9XyZ', paidAt })
    const { text } = await download()
    expect(text).toContain('REFUNDED')
    expect(text).toContain('Refunded ₹500')
    expect(text).not.toMatch(/\bPAID\b/)
    expect(text).toContain('NOT VALID')
  })

  it('a partially refunded payment says so, with the counted refunds only', async () => {
    registration = freshRegistration({ paymentId: 'pay_PqR7sT2uVw9XyZ', gatewayRefundedPaise: 20000, paidAt })
    const { text } = await download()
    expect(text).toContain('PARTIALLY REFUNDED')
    expect(text).toContain('Refunded ₹200')
    expect(text).not.toMatch(/\bPAID\b/)
  })

  it('a walk-in payment shows its recorded method and no gateway id', async () => {
    registration = freshRegistration({ registrationSource: 'walkin', paymentMethod: 'cash', paymentId: undefined, paidAt })
    const { text } = await download()
    expect(text).toContain('Cash (at venue)')
    expect(text).not.toContain('Payment ID')
  })

  it('the worst case — every long field plus a refunded payment — stays on one clean page', async () => {
    registration = freshRegistration({
      attendee: { name: 'Venkataraman Subrahmanyan Balasubramanian Krishnamurthy Iyer', email: 'x@y.com' },
      passName: 'Premium All-Access Weekend Marathon Pass With Breakfast And Finisher Medal',
      eventName: 'The Greater Chennai Metropolitan Annual Charity Marathon and Community Wellness Festival 2026',
      paymentStatus: 'refunded', refundAmount: 50000, paymentId: 'pay_PqR7sT2uVw9XyZ', paidAt,
    })
    eventDetails = freshEvent({
      organizer: { name: 'The Greater Chennai Metropolitan Sports and Wellness Promotion Trust' },
      venue: { type: 'physical', physical: { name: 'Jawaharlal Nehru Indoor Stadium, Sydenhams Road, Periamet, Park Town', city: 'Chennai, Tamil Nadu 600003' } },
    })
    const { geo } = await download()
    expect(geo!.pageCount).toBe(1)
    expect(findLayoutProblems(geo!, MARGIN)).toEqual([])
    // nothing above the footer reaches into it: the footer band starts 66 pt above the bottom edge
    const footer = new Set(['Powered by', 'RegisterDesk', 'registerdesk.in', 'Create. Connect. Celebrate.'])
    for (const r of geo!.runs) if (!footer.has(r.text.trim())) expect(r.y, r.text).toBeGreaterThan(66)
  })
})
