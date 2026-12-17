// Organizer-branded tickets, end to end on the emulators: the REAL WhatsApp senders, ticket PDF routes, settings route,
// funding and authorization. Meta is STUBBED: no message leaves the machine. Storage is the emulator, and is compared
// before and after: a ticket must leave nothing behind.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { withWaOptIn } from '../helpers/whatsappConsentFixture'
import { PNG, scanTicketQr } from './helpers/decodeTicketQr'
import { ticketPdfImage } from './helpers/ticketPdfImage'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `brand${process.pid}`
const UID = `${P}-org`, OTHER = `${P}-other`, MEMBER = `${P}-member`

interface Sent { templateName: string; to: string; headerParameters?: unknown[] }
const h = vi.hoisted(() => ({ sends: [] as unknown[], uploads: [] as Uint8Array[], seq: 0, platform: true, qr: true, caller: '', upload: null as null | (() => Promise<unknown>), send: null as null | (() => Promise<unknown>) }))
const sends = () => h.sends as Sent[]

vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...await real.getFeatureFlags(), whatsappTicketQr: h.qr, teamMembersV2: true, brandedTickets: h.platform }) }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  getMetaProvider: async () => ({
    uploadMedia: async (m: { bytes: Uint8Array }) => { h.uploads.push(m.bytes); return h.upload ? h.upload() : { ok: true, mediaId: `media-${h.uploads.length}` } },
    sendTemplate: async (m: unknown) => { h.sends.push(m); return h.send ? h.send() : { success: true, messageId: `wamid.${P}.${++h.seq}` } },
  }),
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.caller ? { uid: h.caller, email: `${h.caller}@rd.test` } : null),
}))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<object>()), checkPolicy: () => ({ limited: false, retryAfter: 0 }) }))

const LOGO = async () => `data:image/png;base64,${(await createRequire(import.meta.url)('sharp')({ create: { width: 200, height: 200, channels: 3, background: '#0f766e' } }).png().toBuffer()).toString('base64')}`
const design = (png: Uint8Array) => { const p = PNG.sync.read(Buffer.from(png)); return p.height === 1350 ? 'branded' : 'standard' }

describeEmu('Organizer-branded tickets: real code, stubbed Meta', () => {
  let db: import('firebase-admin/firestore').Firestore
  let sender: typeof import('@/lib/registrations/sendWhatsAppConfirmation')
  let branding: typeof import('@/app/api/organizer/events/[eventId]/ticket-branding/route')
  let pdfRoute: typeof import('@/app/api/tickets/[registrationId]/pdf/route')
  let memberPdf: typeof import('@/app/api/tickets/[registrationId]/members/[memberId]/pdf/route')
  let retryRoute: typeof import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
  let duplicate: typeof import('@/app/api/organizer/events/[eventId]/duplicate/route')
  let tokens: typeof import('@/lib/tickets/generate')
  let logo = ''
  const trees = new Set<string>()
  let n = 0

  async function event(o: { logo?: boolean; surfaces?: Record<string, boolean>; prefs?: Record<string, boolean> } = {}) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    for (const t of [`events/${slug}`, `eventServiceAllowances/${d}`, `registrationCounters/${slug}`, `users/${UID}/eventDrafts/${d}`]) trees.add(t)
    const shared = {
      eventDetails: {
        info: { name: 'Sample Event' }, seo: { urlSlug: slug }, schedule: { startDate: '2099-12-31', startTime: '10:00' }, venue: { type: 'physical', physical: { name: 'Sample Centre', city: 'Chennai' } },
        organizer: { name: 'Sample Foundation', phone: '+91 98765 43210', logoUrl: o.logo === false ? '' : logo },
      },
      pricing: { whatsappEnabled: true, passes: [{ id: 'p1', name: 'Entry', price: 0, unlimited: true, status: 'active' }] },
      ...(o.surfaces ? { ticketBranding: { version: 1, surfaces: o.surfaces } } : {}),
      ...(o.prefs ? { whatsappNotifications: { version: 1, categories: o.prefs } } : {}),
      lifecycleStatus: 'published', status: 'published',
    }
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, totalCapacity: 500, ...shared })
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, eventType: 'sports', publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: 20, consumed: 0, onExhausted: 'block' } })
    return { d, slug }
  }
  async function registration(slug: string, o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`, ticketCode = `RD-TEST${n}`, qr = `RD:${slug}:${id}:${ticketCode}`
    trees.add(`registrations/${id}`)
    await db.doc(`registrations/${id}`).set(withWaOptIn({
      id, eventSlug: slug, passId: 'p1', passName: 'Entry', eventName: 'Sample Event', organizerUid: UID, status: 'confirmed',
      paymentStatus: 'not_required', amount: 0, ticketCode, ticket: { qrValue: qr },
      attendee: { name: 'Test Attendee', email: `a${n}@rd.test`, phone: `+9197${String(n).padStart(8, '0')}` }, ...o,
    }))
    return { id, qr, ticketCode }
  }
  async function team(slug: string, others: number) {
    const { id, ticketCode } = await registration(slug)
    const { planTeamMembers, memberModelBookingFields } = await import('@/lib/registrations/teamMembers')
    let c = 0
    const plan = planTeamMembers({
      registrationId: id, eventSlug: slug, organizerUid: UID, passId: 'p1', passName: 'Entry', leaderTicketCode: ticketCode, attendee: { name: 'Test Attendee', phone: '+919700000000' },
      team: { name: 'Sample Team', size: others + 1, members: Array.from({ length: others }, (_, i) => ({ name: `Member ${i + 2}`, phone: `96${String(++n).padStart(8, '0')}` })) } as never,
      generateCode: () => `${ticketCode}-${++c}`,
    })
    for (const m of plan.members) { trees.add(`registrationMembers/${m.memberId}`); await db.doc(`registrationMembers/${m.memberId}`).set(m) }
    await db.doc(`registrations/${id}`).update({ ...memberModelBookingFields(plan) })
    return { id, members: plan.members }
  }
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).data()?.whatsapp.consumed as number
  const confirm = (id: string, slug: string) => sender.sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event', ticketCode: 'TK' })
  const eventually = async <V>(read: () => Promise<V>, ok: (v: V) => boolean) => { for (let i = 0; i < 100; i++) { const v = await read(); if (ok(v)) return v; await new Promise(r => setTimeout(r, 50)) } return read() }

  const request = (method: string, body?: unknown) => new NextRequest('http://localhost/api/x', { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  type Answer = { status: number; body: { available: boolean; surfaces: Record<string, boolean>; problem: string | null; code?: string; error?: string } }
  const answer = async (r: Response): Promise<Answer> => ({ status: r.status, body: await r.json() })
  const get = async (d: string) => answer(await branding.GET(request('GET'), { params: Promise.resolve({ eventId: d }) }))
  const put = async (d: string, surfaces: unknown) => answer(await branding.PUT(request('PUT', { surfaces }), { params: Promise.resolve({ eventId: d }) }))
  const audit = async (entityId: string) => (await db.collection('teamAuditLogs').where('entityId', '==', entityId).get()).docs.map(x => x.data())
  const download = (id: string, token = tokens.signTicketToken(id)) => pdfRoute.GET(new NextRequest(`http://localhost/api/tickets/${id}/pdf?token=${token}`), { params: Promise.resolve({ registrationId: id }) })
  const downloadMember = (id: string, m: string, token = tokens.signTicketToken(id)) => memberPdf.GET(new NextRequest(`http://localhost/api/x?token=${token}`), { params: Promise.resolve({ registrationId: id, memberId: m }) })
  const picture = async (r: Response) => ticketPdfImage(new Uint8Array(await r.arrayBuffer()))

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    sender = await import('@/lib/registrations/sendWhatsAppConfirmation')
    branding = await import('@/app/api/organizer/events/[eventId]/ticket-branding/route')
    pdfRoute = await import('@/app/api/tickets/[registrationId]/pdf/route')
    memberPdf = await import('@/app/api/tickets/[registrationId]/members/[memberId]/pdf/route')
    retryRoute = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    duplicate = await import('@/app/api/organizer/events/[eventId]/duplicate/route')
    tokens = await import('@/lib/tickets/generate')
    ;((await import('@/lib/whatsapp/registry')).WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR as { metaStatus: string }).metaStatus = 'active'
    logo = await LOGO()
    for (const uid of [UID, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`users/${MEMBER}`).set({ uid: MEMBER, role: 'organizer', accountStatus: 'active', workspaceOwner: false })
  }, T)
  beforeEach(() => { Object.assign(h, { sends: [], uploads: [], platform: true, qr: true, caller: UID, upload: null, send: null }) })
  afterAll(async () => {
    for (const p of [...trees, `users/${UID}`, `users/${OTHER}`, `users/${MEMBER}`, `teamMembers/${P}-tm`]) await db.recursiveDelete(db.doc(p)).catch(() => null)
    for (const col of ['communicationUsage', 'emailLogs', 'whatsappHolds', 'walletTransactions', 'teamAuditLogs']) {
      for (const d of (await db.collection(col).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(d.ref)
    }
  }, T)

  // ─── every combination ─────────────────────────────────────────────────────────

  const CASES = [true, false].flatMap(platform => [true, false].flatMap(logo => [undefined, true, false].flatMap(whatsapp => [undefined, true, false].map(pdf => ({ platform, logo, whatsapp, pdf })))))
  it.each(CASES)('platform $platform · logo $logo · WhatsApp switch $whatsapp · PDF switch $pdf', async c => {
    h.platform = c.platform
    const surfaces = Object.fromEntries(Object.entries({ whatsapp: c.whatsapp, pdf: c.pdf }).filter(([, v]) => v !== undefined)) as Record<string, boolean>
    const { d, slug } = await event({ logo: c.logo, surfaces })
    const r = await registration(slug)
    const want = (s?: boolean) => c.platform && c.logo && s !== false
    // the settings page, the message and the download always agree
    expect((await get(d)).body).toMatchObject({ available: c.platform, surfaces: { whatsapp: want(c.whatsapp), pdf: want(c.pdf) }, problem: c.platform && !c.logo ? 'no_logo' : null })
    await confirm(r.id, slug)
    expect(sends()).toHaveLength(1)
    expect(sends()[0].templateName).toBe('registerdesk_event_ticket')
    expect(h.uploads.map(design)).toEqual([want(c.whatsapp) ? 'branded' : 'standard'])
    expect(scanTicketQr(h.uploads[0])).toBe(r.qr)
    expect(await consumed(d)).toBe(1)
    const res = await download(r.id)
    expect([res.status, res.headers.get('content-type'), res.headers.get('cache-control')]).toEqual([200, 'application/pdf', 'no-store'])
    expect(res.headers.get('content-disposition')).toBe(`attachment; filename="ticket-${r.ticketCode}.pdf"`)
    const image = await picture(res)
    expect(image !== null).toBe(want(c.pdf))
    if (image) expect(scanTicketQr(image)).toBe(r.qr)
  }, T)

  // ─── delivery rules are untouched ──────────────────────────────────────────────

  it('branding never sends anything: QR switch off, notification off, STOP and Meta’s approval all still decide', async () => {
    const run = async (o: Parameters<typeof event>[0], reg: Record<string, unknown> = {}) => {
      h.sends = []; h.uploads = []
      const { d, slug } = await event(o)
      const r = await registration(slug, reg)
      await confirm(r.id, slug)
      return [sends().map(s => s.templateName), h.uploads.length, await consumed(d)]
    }
    h.qr = false
    expect(await run({})).toEqual([['registration_confirmation'], 0, 1])                      // text message, as today
    h.qr = true
    expect(await run({ prefs: { qrTicket: false } })).toEqual([['registration_confirmation'], 0, 1])
    expect(await run({ prefs: { freeConfirmation: false, qrTicket: false } })).toEqual([[], 0, 0])
    const { WHATSAPP_OPT_OUTS, whatsappPhoneKey } = await import('@/lib/whatsapp/broadcastConsent')
    const stopped = '+919799999999', stop = `${WHATSAPP_OPT_OUTS}/${whatsappPhoneKey(stopped)}`
    trees.add(stop); await db.doc(stop).set({ state: 'opted_out' })
    expect(await run({}, { attendee: { name: 'Test Attendee', email: 's@rd.test', phone: stopped } })).toEqual([[], 0, 0])
    // A booking without a usable ticket never gets a QR picture, whatever the caller does.
    for (const status of ['cancelled', 'pending']) expect((await run({}, { status }))[1]).toBe(0)
  }, T)

  it('upload fails ⇒ the text confirmation, one unit, as before', async () => {
    h.upload = async () => ({ ok: false, error: 'x', httpStatus: 500 })
    const { d, slug } = await event()
    await confirm((await registration(slug)).id, slug)
    expect([sends().map(s => s.templateName), await consumed(d)]).toEqual([['registration_confirmation'], 1])
  }, T)

  it('the organizer’s manual retry sends the branded ticket too, for one unit', async () => {
    h.send = async () => ({ success: false, httpStatus: 400, code: 132001, error: 'refused' })
    const { d, slug } = await event()
    const r = await registration(slug)
    await confirm(r.id, slug)
    const read = async () => (await db.collection('emailLogs').where('registrationId', '==', r.id).get()).docs.map(x => ({ id: x.id, status: x.get('status') as string }))
    const row = (await eventually(read, l => l.some(x => x.status === 'failed'))).find(x => x.status === 'failed')!
    h.send = null; h.sends = []; h.uploads = []
    expect((await retryRoute.POST(request('POST', {}), { params: Promise.resolve({ logId: row.id }) })).status).toBe(200)
    expect([h.uploads.map(design), scanTicketQr(h.uploads[0]), sends().length, await consumed(d)]).toEqual([['branded'], r.qr, 1, 1])
  }, T)

  // ─── team members ──────────────────────────────────────────────────────────────

  it('every team member gets their own branded ticket with their own QR: message and PDF', async () => {
    const { slug } = await event()
    const { id, members } = await team(slug, 2)
    await confirm(id, slug)
    for (const x of (await db.collection('notificationOutbox').where('audience.registrationId', '==', id).get()).docs) trees.add(x.ref.path)
    expect(h.uploads.map(design)).toEqual(['branded', 'branded', 'branded'])
    const qrs = members.map(m => m.qrValue).sort()
    expect(new Set(qrs).size).toBe(3)
    expect(h.uploads.map(u => scanTicketQr(u)).sort()).toEqual(qrs)
    for (const m of members) {
      const res = await downloadMember(id, m.memberId)
      expect([res.status, res.headers.get('cache-control'), res.headers.get('content-disposition')]).toEqual([200, 'no-store', `attachment; filename="ticket-${m.ticketCode}.pdf"`])
      expect(scanTicketQr((await picture(res))!)).toBe(m.qrValue)
    }
    // Someone who left the team, and everyone once the booking is cancelled: the existing "not valid" ticket, without a QR.
    await db.doc(`registrationMembers/${members[1].memberId}`).update({ status: 'cancelled' })
    expect(await picture(await downloadMember(id, members[1].memberId))).toBeNull()
    await db.doc(`registrations/${id}`).update({ status: 'cancelled' })
    expect(await picture(await downloadMember(id, members[2].memberId))).toBeNull()
  }, T)

  // ─── invalid tickets and access ────────────────────────────────────────────────

  it('cancelled, refunded, pending, rejected, waitlisted ⇒ the existing design, never a branded entry QR', async () => {
    const { slug } = await event()
    for (const o of [{ status: 'cancelled' }, { status: 'confirmed', paymentStatus: 'refunded' }, { status: 'pending' }, { status: 'rejected' }, { status: 'waitlisted' }]) {
      const res = await download((await registration(slug, o)).id)
      expect([o.status, res.status, await picture(res)]).toEqual([o.status, 200, null])
    }
  }, T)

  it('who may download is unchanged: no token, a wrong token, another booking’s token ⇒ 403; unknown ⇒ 404', async () => {
    const { slug } = await event()
    const a = await registration(slug), b = await registration(slug)
    const { id, members } = await team(slug, 1)
    for (const token of ['', 'f'.repeat(64), tokens.signTicketToken(b.id)]) {
      expect((await download(a.id, token)).status).toBe(403)
      expect((await downloadMember(id, members[1].memberId, token)).status).toBe(403)
    }
    expect((await download(`${P}-nobody`)).status).toBe(404)
  }, T)

  // ─── the settings route ────────────────────────────────────────────────────────

  it('a switch is written to the draft and the live event together, with one audit row, and nothing else changes', async () => {
    const { d, slug } = await event()
    const before = (await db.doc(`events/${slug}`).get()).data()!
    expect((await put(d, { pdf: false })).body.surfaces).toEqual({ whatsapp: true, pdf: false })
    await put(d, { pdf: false })                                        // no change, no row
    for (const path of [`events/${slug}`, `users/${UID}/eventDrafts/${d}`]) expect((await db.doc(path).get()).get('ticketBranding')).toMatchObject({ version: 1, surfaces: { pdf: false }, updatedBy: UID })
    const after = (await db.doc(`events/${slug}`).get()).data()!
    expect(Object.keys(after).filter(k => JSON.stringify(after[k]) !== JSON.stringify(before[k])).sort()).toEqual(['ticketBranding', 'updatedAt'])
    const rows = await audit(d)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'event.ticket_branding_set', organizerUid: UID, actorUid: UID, metadata: { slug, before: { pdf: true }, after: { pdf: false } } })
    await Promise.all([put(d, { whatsapp: false }), put(d, { pdf: true })])
    expect((await get(d)).body.surfaces).toEqual({ whatsapp: false, pdf: true })                // two tabs: neither is lost
  }, T)

  it('cannot be turned on without the platform switch or a usable logo; can always be turned off', async () => {
    const none = await event({ logo: false, surfaces: { pdf: false } })
    expect(await put(none.d, { pdf: true })).toMatchObject({ status: 409, body: { code: 'LOGO_REQUIRED' } })
    expect((await put(none.d, { whatsapp: false })).status).toBe(200)
    const { d, slug } = await event({ surfaces: { pdf: false } })
    h.platform = false
    expect(await put(d, { pdf: true })).toMatchObject({ status: 409, body: { code: 'BRANDING_UNAVAILABLE' } })
    expect((await put(d, { whatsapp: false })).status).toBe(200)
    expect((await db.doc(`events/${slug}`).get()).get('ticketBranding.surfaces')).toEqual({ pdf: false, whatsapp: false })
  }, T)

  it('a malformed request is refused and changes nothing', async () => {
    const { d, slug } = await event()
    for (const bad of [{}, null, { pdf: 'on' }, { email: true }, { pdf: true, uid: true }, ['pdf']]) expect((await put(d, bad)).status).toBe(400)
    expect((await db.doc(`events/${slug}`).get()).data()).not.toHaveProperty('ticketBranding')
  }, T)

  it('only people who may edit this event: signed out, another organizer, gate staff, another workspace’s manager are refused', async () => {
    const { d, slug } = await event()
    const as = async (caller: string) => { h.caller = caller; return [(await get(d)).status, (await put(d, { pdf: false })).status] }
    const grant = (role: string, organizerUid: string) => db.doc(`teamMembers/${P}-tm`).set({ memberUid: MEMBER, organizerUid, email: 'm@rd.test', role, status: 'active', eventIds: [] })
    expect(await as('')).toEqual([401, 401])
    expect(await as(OTHER)).toEqual([404, 404])
    await grant('checkin_staff', UID); expect(await as(MEMBER)).toEqual([403, 403])
    await grant('manager', OTHER); expect(await as(MEMBER)).toEqual([404, 404])
    expect((await db.doc(`events/${slug}`).get()).data()).not.toHaveProperty('ticketBranding')
    await grant('manager', UID); expect(await as(MEMBER)).toEqual([200, 200])
  }, T)

  it('an unpublished draft keeps its choice; a live copy that is not provably this event’s is never written', async () => {
    const d = `${P}-draft${++n}`
    trees.add(`users/${UID}/eventDrafts/${d}`)
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, status: 'draft', publishedAt: null, eventDetails: { info: { name: 'New' }, organizer: { name: 'Sample Foundation', logoUrl: logo } } })
    expect((await put(d, { pdf: false })).body.surfaces).toEqual({ whatsapp: true, pdf: false })
    const taken = await event()
    await db.doc(`events/${taken.slug}`).update({ uid: OTHER })
    expect((await put(taken.d, { pdf: false })).status).toBe(409)
    expect((await db.doc(`users/${UID}/eventDrafts/${taken.d}`).get()).data()).not.toHaveProperty('ticketBranding')
  }, T)

  it('duplicating an event copies the choices, and leaves out what was never chosen', async () => {
    const run = async (surfaces?: Record<string, boolean>) => {
      const { d } = await event({ surfaces })
      const r = await (await duplicate.POST(request('POST', {}), { params: Promise.resolve({ eventId: d }) })).json() as { draftId: string }
      trees.add(`users/${UID}/eventDrafts/${r.draftId}`)
      return (await db.doc(`users/${UID}/eventDrafts/${r.draftId}`).get()).data()!
    }
    expect((await run({ whatsapp: false })).ticketBranding).toMatchObject({ version: 1, surfaces: { whatsapp: false }, updatedBy: UID })
    expect(await run()).not.toHaveProperty('ticketBranding')
  }, T)

  // ─── storage ───────────────────────────────────────────────────────────────────

  it('leaves nothing behind: no stored file, no document holding a picture, and PDF downloads write nothing at all', async () => {
    const { getStorage } = await import('firebase-admin/storage')
    const bucket = getStorage().bucket(process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET)
    // Both places this app can store a file: Firebase Storage and the app's own file store (R2 in production, a local folder here).
    const local = process.env.LOCAL_STORAGE_ROOT || '.local-storage'
    const files = async () => [...(await bucket.getFiles())[0].map(f => f.name).sort(), ...(existsSync(local) ? readdirSync(local, { recursive: true }).map(String).sort() : [])]
    const snapshot = async () => {
      const out: Record<string, string> = {}
      const walk = async (col: FirebaseFirestore.CollectionReference) => { for (const ref of await col.listDocuments()) { const s = await ref.get(); if (s.exists) out[ref.path] = JSON.stringify(s.data()); for (const c of await ref.listCollections()) await walk(c) } }
      for (const c of await db.listCollections()) await walk(c)
      return out
    }
    const { slug } = await event()
    const r = await registration(slug)
    const t = await team(slug, 1)
    const filesBefore = await files(), before = await snapshot()
    await download(r.id); await download(r.id); await downloadMember(t.id, t.members[1].memberId)
    expect(await snapshot()).toEqual(before)
    await confirm(r.id, slug)
    expect(h.uploads.map(design)).toEqual(['branded'])
    const after = await snapshot()
    const changed = Object.keys(after).filter(k => after[k] !== before[k])
    expect(changed.length).toBeGreaterThan(0)                            // the usual delivery records…
    for (const k of changed) {
      expect(after[k], k).not.toMatch(/data:image|iVBORw0KGgo|\.png|\.pdf|media-\d/)   // …none holding a picture, a link to one or its Meta id
      expect(after[k].length).toBeLessThan(20_000)
    }
    expect(await files()).toEqual(filesBefore)
  }, T)
})
