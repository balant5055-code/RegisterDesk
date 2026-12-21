// Organizer WhatsApp notification preferences, end to end on the Firestore emulator: the REAL senders, broadcast job,
// manual retry, preference and settings routes, funding and authorization. Meta and the email engine are STUBBED:
// no message, email or money leaves the machine.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withWaOptIn } from '../helpers/whatsappConsentFixture'
import { ORGANIZER_ALERTS, STORED_WHATSAPP_CATEGORIES, WHATSAPP_PREFERENCE_SKIP_REASON, type WhatsAppCategory } from '@/lib/whatsapp/notificationPreferences'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `wapref${process.pid}`
const UID = `${P}-org`, OTHER = `${P}-other`, MEMBER = `${P}-member`

interface Sent { templateName: string; to: string; headerParameters?: unknown[]; bodyParameters?: { text: string }[]; callbackData?: string }
const h = vi.hoisted(() => ({
  sends: [] as unknown[], uploads: 0, emails: [] as string[], seq: 0,
  platform: true, flag: true, teams: true, caller: '',
  upload: null as null | (() => Promise<unknown>), send: null as null | (() => Promise<unknown>),
  onUpload: null as null | (() => Promise<unknown>), onSend: null as null | (() => Promise<unknown>),
}))
const sends = () => h.sends as Sent[]

vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: h.platform } } } }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...await real.getFeatureFlags(), broadcast: true, whatsappTicketQr: h.flag, teamMembersV2: h.teams }) }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  getMetaProvider: async () => ({
    uploadMedia: async () => { h.uploads++; await h.onUpload?.(); return h.upload ? h.upload() : { ok: true, mediaId: `media-${h.uploads}` } },
    sendTemplate: async (m: unknown) => { h.sends.push(m); await h.onSend?.(); return h.send ? h.send() : { success: true, messageId: `wamid.${P}.${++h.seq}` } },
  }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async (type: string) => { h.emails.push(type); return { success: true, messageId: 'email-stub' } } },
}))
vi.mock('@/lib/email/resolveEventProvider', () => ({ resolveEventEmailProvider: async () => 'ses' }))
vi.mock('@/lib/registrations/meetingAccess', async orig => ({ ...(await orig<object>()), meetingAccessForRegistration: async () => null }))
vi.mock('@/lib/organizer/recipients', () => ({ resolveOrganizerRecipients: async () => ({ mobileE164: '+919876500001', email: 'org@rd.test', name: 'Org' }) }))
// Only WHO is calling is scripted; workspace, role, permission and event scope are resolved for real.
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.caller ? { uid: h.caller, email: `${h.caller}@rd.test` } : null),
}))

describeEmu('WhatsApp notification preferences: real code, stubbed Meta', () => {
  let db: import('firebase-admin/firestore').Firestore
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  let approval: typeof import('@/lib/registrations/approvalWhatsApp')
  let sender: typeof import('@/lib/registrations/sendWhatsAppConfirmation')
  let email: typeof import('@/lib/registrations/sendConfirmationEmail')
  let member: typeof import('@/lib/whatsapp/memberTicketQr')
  let outbox: typeof import('@/lib/notifications/outbox')
  let certs: typeof import('@/lib/certificates/whatsapp')
  let prefs: typeof import('@/app/api/organizer/events/[eventId]/whatsapp-preferences/route')
  let retryRoute: typeof import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
  let settings: typeof import('@/app/api/organizer/settings/route')
  let duplicate: typeof import('@/app/api/organizer/events/[eventId]/duplicate/route')
  let broadcasts: { POST: (r: NextRequest) => Promise<Response> }
  let campaigns: typeof import('@/lib/broadcasts/send')
  let organizerWa: typeof import('@/lib/notifications/organizerWhatsApp')
  const trees = new Set<string>()
  let n = 0

  interface EventOptions { off?: string[]; purchased?: number; live?: Record<string, unknown>; pricing?: Record<string, unknown> }
  async function event(o: EventOptions = {}) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    for (const t of [`events/${slug}`, `eventServiceAllowances/${d}`, `registrationCounters/${slug}`, `users/${UID}/eventDrafts/${d}`]) trees.add(t)
    const shared = {
      eventDetails: { info: { name: 'Sample Event' }, seo: { urlSlug: slug }, schedule: { startDate: '2099-12-31' } },
      pricing: { whatsappEnabled: true, passes: [{ id: 'p1', name: 'Entry', price: 0, unlimited: true, status: 'active' }], ...o.pricing },
      ...(o.off ? { whatsappNotifications: { version: 1, categories: Object.fromEntries(o.off.map(c => [c, false])) } } : {}),
      lifecycleStatus: 'published', status: 'published', ...o.live,
    }
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, totalCapacity: 500, ...shared })
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, eventType: 'sports', publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: o.purchased ?? 20, consumed: 0, onExhausted: 'block' } })
    return { d, slug }
  }
  async function registration(slug: string, o: Record<string, unknown> = {}) {
    const id = `${P}-r${++n}`, ticketCode = `RD-TEST${n}`
    trees.add(`registrations/${id}`)
    await db.doc(`registrations/${id}`).set(withWaOptIn({
      id, eventSlug: slug, passId: 'p1', passName: 'Entry', eventName: 'Sample Event', organizerUid: UID, status: 'confirmed',
      paymentStatus: 'not_required', amount: 0, ticketCode, ticket: { qrValue: `RD:${slug}:${id}:${ticketCode}` },
      attendee: { name: 'Test Attendee', email: `a${n}@rd.test`, phone: `+9198${String(n).padStart(8, '0')}` }, ...o,
    }))
    return id
  }
  const PAID = { amount: 50_000, paymentStatus: 'paid' }
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).data()?.whatsapp.consumed as number
  const logs = async (id: string) => (await db.collection('emailLogs').where('registrationId', '==', id).get()).docs.map(x => ({ id: x.id, ...x.data() }) as Record<string, unknown> & { id: string })
  const eventually = async <V>(read: () => Promise<V>, ok: (v: V) => boolean) => { for (let i = 0; i < 100; i++) { const v = await read(); if (ok(v)) return v; await new Promise(r => setTimeout(r, 50)) } return read() }
  const confirm = (id: string, slug: string) => sender.sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event', ticketCode: 'TK' })
  const setOnLive = (slug: string, c: string, v: boolean) => db.doc(`events/${slug}`).set({ whatsappNotifications: { categories: { [c]: v } } }, { merge: true })
  const isQr = (m: Sent) => m.templateName === 'registerdesk_event_ticket' && !!m.headerParameters?.length
  const kinds = () => sends().map(m => (isQr(m) ? 'qr' : m.templateName === 'registration_confirmation' ? 'text' : m.templateName))

  const request = (method: string, body?: unknown) => new NextRequest('http://localhost/api/x', { method, headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const answer = async (r: Response) => ({ status: r.status, body: await r.json() as { categories: Record<string, boolean>; code?: string; error?: string } })
  const getPrefs = async (d: string) => answer(await prefs.GET(request('GET'), { params: Promise.resolve({ eventId: d }) }))
  const put = async (d: string, categories: unknown) => answer(await prefs.PUT(request('PUT', { categories }), { params: Promise.resolve({ eventId: d }) }))
  const audit = async (entityId: string) => (await db.collection('teamAuditLogs').where('entityId', '==', entityId).get()).docs.map(x => x.data())

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    regsLib = await import('@/lib/firebase/firestore/registrations')
    approval = await import('@/lib/registrations/approvalWhatsApp')
    sender = await import('@/lib/registrations/sendWhatsAppConfirmation')
    email = await import('@/lib/registrations/sendConfirmationEmail')
    member = await import('@/lib/whatsapp/memberTicketQr')
    outbox = await import('@/lib/notifications/outbox')
    certs = await import('@/lib/certificates/whatsapp')
    prefs = await import('@/app/api/organizer/events/[eventId]/whatsapp-preferences/route')
    retryRoute = await import('@/app/api/organizer/whatsapp-logs/[logId]/retry/route')
    settings = await import('@/app/api/organizer/settings/route')
    duplicate = await import('@/app/api/organizer/events/[eventId]/duplicate/route')
    broadcasts = await import('@/app/api/organizer/broadcasts/route') as unknown as typeof broadcasts
    campaigns = await import('@/lib/broadcasts/send')
    organizerWa = await import('@/lib/notifications/organizerWhatsApp')
    ;((await import('@/lib/whatsapp/registry')).WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR as { metaStatus: string }).metaStatus = 'active'
    for (const uid of [UID, OTHER]) await db.doc(`users/${uid}`).set({ uid, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
    await db.doc(`users/${MEMBER}`).set({ uid: MEMBER, role: 'organizer', accountStatus: 'active', workspaceOwner: false })
  }, T)
  beforeEach(() => { Object.assign(h, { sends: [], uploads: 0, emails: [], platform: true, flag: true, teams: true, caller: UID, upload: null, send: null, onUpload: null, onSend: null }) })
  afterAll(async () => {
    for (const p of [...trees, `users/${UID}`, `users/${OTHER}`, `users/${MEMBER}`, `teamMembers/${P}-tm`]) await db.recursiveDelete(db.doc(p)).catch(() => null)
    for (const col of ['certificates', 'communicationUsage', 'emailLogs', 'whatsappHolds', 'walletTransactions', 'broadcastCampaigns', 'whatsappBroadcastJobs', 'teamAuditLogs']) {
      for (const d of (await db.collection(col).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(d.ref)
    }
  }, T)

  // ─── confirmations and the QR ticket ───────────────────────────────────────────

  describe.each([['freeConfirmation', {}], ['paidConfirmation', PAID]] as const)('%s', (category, fields) => {
    it.each([
      ['nothing saved',                         [],                     false, ['qr'],   1],
      ['confirmation ON, QR ON, upload fails',  [],                     true,  ['text'], 1],
      ['confirmation ON, QR OFF',               ['qrTicket'],           false, ['text'], 1],
      ['confirmation OFF, QR ON',               [category],             false, ['qr'],   1],
      ['confirmation OFF, QR ON, upload fails', [category],             true,  [],       0],
      ['both OFF',                              [category, 'qrTicket'], false, [],       0],
    ] as const)('%s', async (_name, off, uploadFails, expected, units) => {
      if (uploadFails) h.upload = async () => ({ ok: false, error: 'x', httpStatus: 500 })
      const { d, slug } = await event({ off: [...off] })
      const id = await registration(slug, fields)
      await confirm(id, slug); await confirm(id, slug)                 // a replay adds nothing
      expect(kinds()).toEqual(expected)
      expect(await consumed(d)).toBe(units)
      if (off.length === 2) expect([h.uploads, (await reg(id)).whatsappStatus]).toEqual([0, 'skipped_by_organizer'])
    }, T)

    it('turning the OTHER kinds of confirmation off does not touch this one', async () => {
      const { slug } = await event({ off: ['freeConfirmation', 'paidConfirmation', 'approvalConfirmation', 'qrTicket'].filter(c => c !== category) })
      await confirm(await registration(slug, fields), slug)
      expect(kinds()).toEqual(['text'])
    }, T)
  })

  it('approval confirmation has its own switch, not the free one', async () => {
    const run = async (off: string[]) => {
      h.sends = []
      const { d, slug } = await event({ off })
      const id = await registration(slug, { status: 'pending' })
      await regsLib.approveRegistration(id, UID)
      await approval.sendApprovalWhatsApp(id); await approval.sendApprovalWhatsApp(id)
      return [kinds(), await consumed(d)]
    }
    expect(await run(['freeConfirmation', 'qrTicket'])).toEqual([['text'], 1])
    expect(await run(['approvalConfirmation', 'qrTicket'])).toEqual([[], 0])
    expect(await run(['approvalConfirmation'])).toEqual([['qr'], 1])
  }, T)

  it('OFF: the email is still sent, the skip is recorded once, and turning it back ON never sends the old message', async () => {
    const { d, slug } = await event({ off: ['freeConfirmation', 'qrTicket'] })
    const id = await registration(slug)
    await email.sendConfirmationEmail({ registrationId: id, ticketCode: 'TK', attendeeName: 'Test Attendee', attendeeEmail: 'a@rd.test', eventName: 'Sample Event', passName: 'Entry', rawDetails: {}, organizerUid: UID, eventSlug: slug } as never)
    await eventually(() => reg(id), r => !!r.whatsappStatus)
    expect(h.emails).toHaveLength(1)
    const rows = (await eventually(() => logs(id), l => l.some(x => x.channel === 'whatsapp'))).filter(x => x.channel === 'whatsapp')
    expect(rows).toEqual([expect.objectContaining({ status: 'skipped', error: WHATSAPP_PREFERENCE_SKIP_REASON, costPaise: 0 })])
    expect((await put(d, { freeConfirmation: true, qrTicket: true })).status).toBe(200)
    await Promise.all([confirm(id, slug), confirm(id, slug), approval.sendApprovalWhatsApp(id)])
    expect([h.sends.length, await consumed(d)]).toEqual([0, 0])
    // …and the log row offers no way round it either.
    expect((await answer(await retryRoute.POST(request('POST', {}), { params: Promise.resolve({ logId: rows[0].id }) }))).status).toBe(409)
    expect(h.sends).toHaveLength(0)
    // A NEW booking is messaged as usual.
    await confirm(await registration(slug), slug)
    expect(kinds()).toEqual(['qr'])
  }, T)

  it('a switch changed while the QR is being prepared is respected: QR off ⇒ text; all off ⇒ nothing, credit returned', async () => {
    const one = await event()
    h.onUpload = async () => { await setOnLive(one.slug, 'qrTicket', false) }
    await confirm(await registration(one.slug), one.slug)
    expect([kinds(), await consumed(one.d)]).toEqual([['text'], 1])
    h.sends = []
    const two = await event()
    h.onUpload = async () => { await setOnLive(two.slug, 'qrTicket', false); await setOnLive(two.slug, 'freeConfirmation', false) }
    const id = await registration(two.slug)
    await confirm(id, two.slug)
    expect([kinds(), await consumed(two.d), (await reg(id)).whatsappStatus]).toEqual([[], 0, 'skipped_by_organizer'])
  }, T)

  it('a preference never enables anything: platform off, event switch off, STOP and the QR platform switch all win', async () => {
    const on = { whatsappNotifications: { version: 1, categories: Object.fromEntries(STORED_WHATSAPP_CATEGORIES.map(c => [c, true])) } }
    const a = await event({ live: on })
    h.platform = false
    await confirm(await registration(a.slug), a.slug)
    h.platform = true
    const b = await event({ live: on, pricing: { whatsappEnabled: false } })
    await confirm(await registration(b.slug), b.slug)
    const { WHATSAPP_OPT_OUTS, whatsappPhoneKey } = await import('@/lib/whatsapp/broadcastConsent')
    const stopped = await registration(a.slug)
    const stop = `${WHATSAPP_OPT_OUTS}/${whatsappPhoneKey((await reg(stopped) as { attendee: { phone: string } }).attendee.phone)}`
    trees.add(stop); await db.doc(stop).set({ state: 'opted_out' })
    await confirm(stopped, a.slug)
    expect([h.sends.length, await consumed(a.d), await consumed(b.d)]).toEqual([0, 0, 0])
    h.flag = false
    await confirm(await registration(a.slug), a.slug)
    expect(kinds()).toEqual(['text'])
    // QR only, while RegisterDesk's QR switch is off ⇒ there is no QR message, and no text in its place.
    const c = await event({ off: ['freeConfirmation'] })
    h.sends = []
    await confirm(await registration(c.slug), c.slug)
    expect([h.sends.length, await consumed(c.d)]).toEqual([0, 0])
  }, T)

  it('a malformed preference is treated as never set', async () => {
    for (const bad of [null, 'off', { categories: null }, { categories: { freeConfirmation: 'false', qrTicket: 0 } }, { categories: ['freeConfirmation'] }]) {
      h.sends = []
      const { slug } = await event({ live: { whatsappNotifications: bad } })
      await confirm(await registration(slug), slug)
      expect(kinds()).toEqual(['qr'])
    }
  }, T)

  // ─── manual retry ──────────────────────────────────────────────────────────────

  it('manual retry respects the switch, charges nothing, and works again once it is back on; duplicates stay blocked', async () => {
    h.flag = false
    h.send = async () => ({ success: false, httpStatus: 400, code: 132001, error: 'refused' })
    const { d, slug } = await event()
    const id = await registration(slug)
    await confirm(id, slug)
    const [row] = (await eventually(() => logs(id), l => l.some(x => x.status === 'failed'))).filter(x => x.status === 'failed')
    expect(await consumed(d)).toBe(0)
    h.send = null; h.sends = []
    const press = async () => answer(await retryRoute.POST(request('POST', {}), { params: Promise.resolve({ logId: row.id }) }))
    await put(d, { freeConfirmation: false })
    expect(await press()).toMatchObject({ status: 409, body: { error: expect.stringContaining('turned off for this event') } })
    expect([h.sends.length, await consumed(d)]).toEqual([0, 0])
    await put(d, { freeConfirmation: true })
    expect((await press()).status).toBe(200)
    expect([kinds(), await consumed(d)]).toEqual([['text'], 1])
    expect((await press()).status).toBe(409)
    expect([h.sends.length, await consumed(d)]).toEqual([1, 1])
  }, T)

  // ─── team members ──────────────────────────────────────────────────────────────

  async function team(slug: string, others: number) {
    const id = await registration(slug)
    const r = await reg(id) as { ticketCode: string; attendee: { name: string; phone?: string } }
    const { planTeamMembers, memberModelBookingFields } = await import('@/lib/registrations/teamMembers')
    let c = 0
    const plan = planTeamMembers({
      registrationId: id, eventSlug: slug, organizerUid: UID, passId: 'p1', passName: 'Entry', leaderTicketCode: r.ticketCode, attendee: r.attendee,
      team: { name: 'Sample Team', size: others + 1, members: Array.from({ length: others }, (_, i) => ({ name: `Member ${i + 2}`, phone: `96${String(++n).padStart(8, '0')}` })) } as never,
      generateCode: () => `${r.ticketCode}-${++c}`,
    })
    for (const m of plan.members) { trees.add(`registrationMembers/${m.memberId}`); await db.doc(`registrationMembers/${m.memberId}`).set(m) }
    await db.doc(`registrations/${id}`).update({ ...memberModelBookingFields(plan) })
    return id
  }
  const boxes = async (id: string) => (await db.collection('notificationOutbox').where('audience.registrationId', '==', id).get()).docs
    .map(x => { trees.add(x.ref.path); return { id: x.id, ...x.data() } as Record<string, unknown> & { id: string } })

  it('team member QR off ⇒ the lead’s message only; the lead’s own switches do not decide for members', async () => {
    const a = await event({ off: ['teamMemberQr'] })
    const first = await team(a.slug, 2)
    await confirm(first, a.slug)
    expect([kinds(), await consumed(a.d)]).toEqual([['qr'], 1])
    await boxes(first)
    h.sends = []
    const b = await event({ off: ['freeConfirmation', 'qrTicket'] })
    const id = await team(b.slug, 2)
    await confirm(id, b.slug)
    expect([kinds(), await consumed(b.d)]).toEqual([['qr', 'qr'], 2])
    await boxes(id)
  }, T)

  it('turned off while member tickets are queued ⇒ dropped, uncharged, and not sent when turned back on', async () => {
    const { d, slug } = await event()
    const id = await team(slug, 2)
    const queued = await member.stageTeamMemberTicketQrs(id)
    expect(queued).toHaveLength(2)
    await put(d, { teamMemberQr: false })
    await member.deliverTeamMemberTicketQrs(queued, Date.now() + 30_000)
    expect((await boxes(id)).map(b => [b.status, b.skipReason])).toEqual([['skipped', 'organizer_disabled'], ['skipped', 'organizer_disabled']])
    await put(d, { teamMemberQr: true })
    for (const q of queued) await outbox.deliverOutboxMessage(q, Date.now() + 60 * 60_000)
    await member.deliverTeamMemberTicketQrs(await member.stageTeamMemberTicketQrs(id), Date.now() + 30_000)
    expect([h.sends.length, await consumed(d)]).toEqual([0, 0])
  }, T)

  it.each([['off', ['teamMemberQr'], 0], ['on', [], 1]] as const)('a replacement member’s ticket when the switch is %s', async (_n, off, expected) => {
    const { d, slug } = await event({ off: [...off] })
    const id = await team(slug, 1)
    const old = (await db.doc(`registrationMembers/${id}_m2`).get()).data()!
    await db.doc(`registrationMembers/${id}_m2`).update({ status: 'cancelled' })
    trees.add(`registrationMembers/${id}_m3`)
    await db.doc(`registrationMembers/${id}_m3`).set({ ...old, memberId: `${id}_m3`, name: 'New Person', phoneNormalized: `95${String(++n).padStart(8, '0')}`, ticketCode: 'RD-NEW', qrValue: `RD:${slug}:${id}:RD-NEW` })
    await db.doc(`registrations/${id}`).update({ memberIds: [`${id}_m1`, `${id}_m2`, `${id}_m3`] })
    await member.sendReplacementMemberTicketQr(`${id}_m3`)
    expect([h.sends.length, await consumed(d)]).toEqual([expected, expected])
    await boxes(id)
  }, T)

  // ─── certificates ──────────────────────────────────────────────────────────────

  it('certificate ready: ON sends one, OFF sends none, records one row and uses no credit', async () => {
    const run = async (off: string[]) => {
      h.sends = []
      const { d, slug } = await event({ off })
      const id = await registration(slug), certificateId = `${P}-c${++n}`
      // CERT-P4 — the sender messages only about a certificate that exists and stands.
      await db.doc(`certificates/${certificateId}`).set({ certificateId, registrationId: id, organizerUid: UID, eventSlug: slug, status: 'generated', attendeeName: 'Test Attendee', eventName: 'Sample Event' })
      const go = () => certs.sendCertificateWhatsApp({ certificateId, registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event' })
      await go()
      await eventually(() => logs(id), l => l.length > 0)
      if (off.includes('certificateReady')) { await go(); await new Promise(r => setTimeout(r, 200)) }
      return { sent: h.sends.length, used: await consumed(d), rows: await logs(id) }
    }
    expect(await run(['broadcastCertificate'])).toMatchObject({ sent: 1, used: 1 })       // the broadcast switch is a different one
    const off = await run(['certificateReady'])
    expect(off).toMatchObject({ sent: 0, used: 0 })
    expect(off.rows).toEqual([expect.objectContaining({ status: 'skipped', error: WHATSAPP_PREFERENCE_SKIP_REASON })])
  }, T)

  // ─── broadcasts ────────────────────────────────────────────────────────────────

  const TYPES = [['broadcastEventUpdate', 'EVENT_UPDATED'], ['broadcastKitCollection', 'KIT_COLLECTION'], ['broadcastEventLocation', 'EVENT_LOCATION'], ['broadcastCertificate', 'CERTIFICATE_READY']] as const
  const create = async (slug: string, templateType: string) => answer(await broadcasts.POST(request('POST', { channel: 'whatsapp', audience: 'all', eventSlug: slug, templateType, variables: { collectionDate: '1 Jan', collectionTime: '10 AM', collectionLocation: 'Hall', eventDate: '2 Jan', eventTime: '6 AM', venue: 'Hall', mapsUrl: 'https://maps.google.com/?q=1,1' } })))
  const campaignsOf = async (slug: string) => (await db.collection('broadcastCampaigns').where('eventSlug', '==', slug).get()).docs

  it.each(TYPES)('%s off ⇒ refused before anything is created or counted; another type still sends', async (category, type) => {
    const { d, slug } = await event({ off: [category] })
    await registration(slug)
    expect(await create(slug, type)).toMatchObject({ status: 403, body: { error: 'WHATSAPP_TYPE_DISABLED' } })
    expect([(await campaignsOf(slug)).length, h.sends.length, await consumed(d)]).toEqual([0, 0, 0])
    expect((await create(slug, type === 'EVENT_UPDATED' ? 'CERTIFICATE_READY' : 'EVENT_UPDATED')).status).toBe(200)
    expect([h.sends.length, await consumed(d)]).toEqual([1, 1])
  }, T)

  it.each([
    ['a ready-made template', { templateType: 'EVENT_UPDATED' }, 'broadcastEventUpdate'],
    ['the organizer’s own template', { customTemplate: { templateId: 't1', version: 1 } }, 'broadcastCustom'],
  ] as const)('a scheduled broadcast with %s, turned off before its time, fails uncharged and stays failed', async (_n, content, category) => {
    const { d, slug } = await event()
    await registration(slug)
    const id = `${P}-camp${++n}`
    await db.doc(`broadcastCampaigns/${id}`).set({ organizerUid: UID, eventId: d, eventSlug: slug, eventName: 'Sample Event', status: 'scheduled', channel: 'whatsapp', audience: { type: 'all' }, recipientCount: 1, subject: 'x', variables: {}, ...content })
    await put(d, { [category]: false })
    const start = () => campaigns.startBroadcastCampaign({ campaignId: id, organizerUid: UID, actorUid: UID, channel: 'whatsapp', recipientCount: 1 })
    expect(await start()).toEqual({ ok: false, reason: 'blocked', block: 'whatsapp_type_disabled' })
    expect((await db.doc(`broadcastCampaigns/${id}`).get()).data()).toMatchObject({ status: 'failed', failReason: 'whatsapp_type_disabled', actualCostPaise: 0 })
    await put(d, { [category]: true })
    expect(await start()).toMatchObject({ ok: false, reason: 'bad_state' })
    expect([h.sends.length, await consumed(d)]).toEqual([0, 0])
  }, T)

  it('a broadcast turned off while it is sending stops; the unsent messages are returned', async () => {
    const { d, slug } = await event()
    for (let i = 0; i < 9; i++) await registration(slug)
    h.onSend = async () => { await setOnLive(slug, 'broadcastEventUpdate', false) }
    expect((await create(slug, 'EVENT_UPDATED')).status).toBe(200)
    expect(h.sends.length).toBeGreaterThan(0)
    expect(h.sends.length).toBeLessThan(9)
    expect(await eventually(() => consumed(d), v => v === h.sends.length)).toBe(h.sends.length)
  }, T)

  // ─── the preferences API ───────────────────────────────────────────────────────

  it('GET shows every category with its default; PUT writes the draft and the live event together, with one audit row', async () => {
    const { d, slug } = await event()
    const before = await getPrefs(d)
    expect(before.status).toBe(200)
    expect(before.body.categories).toEqual({ ...Object.fromEntries(STORED_WHATSAPP_CATEGORIES.map(c => [c, true])), eventCancellation: false })
    expect((await put(d, { certificateReady: false, eventCancellation: true })).body.categories).toMatchObject({ certificateReady: false, eventCancellation: true, freeConfirmation: true })
    for (const path of [`events/${slug}`, `users/${UID}/eventDrafts/${d}`]) {
      const data = (await db.doc(path).get()).data()!
      expect(data.whatsappNotifications).toMatchObject({ version: 1, categories: { certificateReady: false }, updatedBy: UID })
      expect(data.pricing).toMatchObject({ whatsappEnabled: true, whatsappCancellationEnabled: true, passes: [{ id: 'p1' }] })
    }
    await put(d, { certificateReady: false })                          // no change, no row
    const rows = await audit(d)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ action: 'event.whatsapp_preferences_set', organizerUid: UID, actorUid: UID, metadata: { slug, before: { certificateReady: true, eventCancellation: false }, after: { certificateReady: false, eventCancellation: true } } })
    await Promise.all([put(d, { qrTicket: false }), put(d, { paidConfirmation: false })])          // two tabs: neither is lost
    expect((await getPrefs(d)).body.categories).toMatchObject({ certificateReady: false, qrTicket: false, paidConfirmation: false })
  }, T)

  it('a body that is not a set of known on/off choices is refused and changes nothing', async () => {
    const { d, slug } = await event()
    for (const bad of [{}, null, { freeConfirmation: 'off' }, { nope: false }, { whatsappEnabled: true }, ['freeConfirmation']]) expect((await put(d, bad)).status).toBe(400)
    expect((await db.doc(`events/${slug}`).get()).data()).not.toHaveProperty('whatsappNotifications')
  }, T)

  it('stays editable after the event ended or was cancelled, except turning the cancellation notice on once cancelled', async () => {
    const ended = await event({ live: { lifecycleStatus: 'completed', completedAt: new Date() } })
    expect((await put(ended.d, { certificateReady: false })).body.categories.certificateReady).toBe(false)
    const cancelled = await event({ live: { lifecycleStatus: 'cancelled' } })
    expect(await put(cancelled.d, { eventCancellation: true })).toMatchObject({ status: 409, body: { code: 'EVENT_CANCELLED' } })
    expect((await put(cancelled.d, { certificateReady: false })).status).toBe(200)
    const on = await event({ live: { lifecycleStatus: 'cancelled' }, pricing: { whatsappCancellationEnabled: true } })
    expect((await put(on.d, { eventCancellation: false })).body.categories.eventCancellation).toBe(false)
  }, T)

  it('a draft that was never published keeps its choices on the draft', async () => {
    const d = `${P}-draft${++n}`
    trees.add(`users/${UID}/eventDrafts/${d}`)
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, status: 'draft', publishedAt: null, eventDetails: { info: { name: 'New' } } })
    expect((await put(d, { qrTicket: false })).body.categories.qrTicket).toBe(false)
    expect(await put(d, { eventCancellation: true })).toMatchObject({ status: 409, body: { code: 'SETUP_INCOMPLETE' } })
  }, T)

  it('a published event whose live copy cannot be proven is refused, never half saved', async () => {
    const { d, slug } = await event()
    await db.doc(`events/${slug}`).update({ uid: OTHER })
    expect((await put(d, { qrTicket: false })).status).toBe(409)
    expect((await db.doc(`users/${UID}/eventDrafts/${d}`).get()).data()).not.toHaveProperty('whatsappNotifications')
  }, T)

  it('authorization: signed out, another organizer, gate staff, and another workspace’s manager are refused; this workspace’s manager may', async () => {
    const { d, slug } = await event()
    const as = async (caller: string) => { h.caller = caller; return [(await getPrefs(d)).status, (await put(d, { qrTicket: false })).status] }
    const grant = (role: string, organizerUid: string) => db.doc(`teamMembers/${P}-tm`).set({ memberUid: MEMBER, organizerUid, email: 'm@rd.test', role, status: 'active', eventIds: [] })
    expect(await as('')).toEqual([401, 401])
    expect(await as(OTHER)).toEqual([404, 404])
    await grant('checkin_staff', UID); expect(await as(MEMBER)).toEqual([403, 403])
    await grant('manager', OTHER); expect(await as(MEMBER)).toEqual([404, 404])
    expect((await db.doc(`events/${slug}`).get()).data()).not.toHaveProperty('whatsappNotifications')
    await grant('manager', UID); expect(await as(MEMBER)).toEqual([200, 200])
    expect((await audit(d))[0]).toMatchObject({ organizerUid: UID, actorUid: MEMBER })
  }, T)

  it('duplicating an event copies the choices, and leaves out what was never chosen', async () => {
    const run = async (off?: string[]) => {
      const { d } = await event({ off, pricing: { whatsappCancellationEnabled: true } })
      const r = await (await duplicate.POST(request('POST', {}), { params: Promise.resolve({ eventId: d }) })).json() as { draftId: string }
      trees.add(`users/${UID}/eventDrafts/${r.draftId}`)
      return (await db.doc(`users/${UID}/eventDrafts/${r.draftId}`).get()).data()!
    }
    const copy = await run(['certificateReady', 'qrTicket'])
    expect(copy.whatsappNotifications).toMatchObject({ version: 1, categories: { certificateReady: false, qrTicket: false }, updatedBy: UID })
    expect(copy.pricing.whatsappCancellationEnabled).toBe(true)
    expect(await run()).not.toHaveProperty('whatsappNotifications')
  }, T)

  // ─── account alerts ────────────────────────────────────────────────────────────

  it('account alerts: on by default, each off on its own, logged, and a team member can never change the owner’s', async () => {
    const TYPE = { eventReview: 'EVENT_APPROVED', settlements: 'SETTLEMENT_APPROVED', licencePurchases: 'LICENSE_PURCHASED', walletRecharges: 'WALLET_RECHARGED', capacityAlerts: 'CAPACITY_THRESHOLD' } as const
    const { WHATSAPP_TEMPLATE_REGISTRY } = await import('@/lib/whatsapp/registry')
    const patchAlerts = async (data: unknown) => answer(await settings.PATCH(request('PATCH', { section: 'whatsappAlerts', data })))
    const alert = async (type: string) => {
      h.sends = []
      const t = (WHATSAPP_TEMPLATE_REGISTRY as unknown as Record<string, { requiredVariables: readonly string[] }>)[type]
      await organizerWa.sendOrganizerWhatsApp({ type: type as never, organizerUid: UID, variables: Object.fromEntries(t.requiredVariables.map(v => [v, 'x'])) })
      return h.sends.length
    }
    const shown = async () => ((await (await settings.GET(request('GET'))).json()) as { settings: { whatsappAlerts: Record<string, boolean> } }).settings.whatsappAlerts
    expect(await shown()).toEqual(Object.fromEntries(ORGANIZER_ALERTS.map(a => [a, true])))
    for (const [key, type] of Object.entries(TYPE)) {
      expect([type, await alert(type)]).toEqual([type, 1])
      expect((await patchAlerts({ [key]: false })).status).toBe(200)
      expect(await shown()).toEqual(Object.fromEntries(ORGANIZER_ALERTS.map(a => [a, a !== key])))
      expect([type, await alert(type)]).toEqual([type, 0])
      for (const other of Object.values(TYPE)) if (other !== type) expect(await alert(other)).toBe(1)
      expect((await patchAlerts({ [key]: true })).status).toBe(200)
      expect(await alert(type)).toBe(1)
    }
    expect(await audit(UID)).toHaveLength(10)
    for (const bad of [{}, { settlements: 'no' }, { qrTicket: false }]) expect((await patchAlerts(bad)).status).toBe(400)
    await db.doc(`teamMembers/${P}-tm`).set({ memberUid: MEMBER, organizerUid: UID, email: 'm@rd.test', role: 'manager', status: 'active', eventIds: [] })
    h.caller = MEMBER
    await patchAlerts({ settlements: false })                          // Settings are always the caller's OWN account
    expect((await db.doc(`users/${UID}`).get()).data()?.whatsappAlerts.settlements).toBe(true)
    h.caller = ''
    expect((await patchAlerts({ settlements: false })).status).toBe(401)
  }, T)

  it('every category is exercised above (the cancellation notice’s sends: eventCancellationWhatsApp.emu)', () => {
    const covered: WhatsAppCategory[] = ['freeConfirmation', 'paidConfirmation', 'approvalConfirmation', 'qrTicket', 'teamMemberQr', 'certificateReady', 'eventCancellation', ...TYPES.map(t => t[0]), 'broadcastCustom']
    expect([...covered].sort()).toEqual([...STORED_WHATSAPP_CATEGORIES, 'eventCancellation'].sort())
  })

  // ─── RD-E360-P5 · a Super Admin's WhatsApp restriction ─────────────────────────────

  const RESTRICTED = 'Not sent — WhatsApp has been restricted for this event by RegisterDesk'
  const restrict = async (slug: string, services: Record<string, boolean>) => {
    trees.add(`eventAdminControls/${slug}`)
    await db.doc(`eventAdminControls/${slug}`).set({ serviceRestrictions: Object.fromEntries(Object.entries(services).map(([s, restricted]) => [s, { restricted }])) })
  }

  it('restricted ⇒ no confirmation, certificate, member ticket or broadcast; nothing charged; the email goes; other services do not matter', async () => {
    const { d, slug } = await event()
    await restrict(slug, { whatsapp: true })
    const id = await registration(slug)
    await email.sendConfirmationEmail({ registrationId: id, ticketCode: 'TK', attendeeName: 'Test Attendee', attendeeEmail: 'a@rd.test', eventName: 'Sample Event', passName: 'Entry', rawDetails: {}, organizerUid: UID, eventSlug: slug } as never)
    expect(await eventually(() => reg(id), r => !!r.whatsappStatus)).toMatchObject({ whatsappStatus: 'skipped_by_admin', whatsappFailureReason: RESTRICTED })
    expect(h.emails).toHaveLength(1)
    const rows = (await eventually(() => logs(id), l => l.some(x => x.channel === 'whatsapp'))).filter(x => x.channel === 'whatsapp')
    expect(rows).toEqual([expect.objectContaining({ status: 'skipped', error: RESTRICTED, costPaise: 0 })])
    await certs.sendCertificateWhatsApp({ certificateId: `${P}-cr`, registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event' })
    const members = await team(slug, 1)
    await member.deliverTeamMemberTicketQrs(await member.stageTeamMemberTicketQrs(members), Date.now() + 30_000)
    for (const b of await boxes(members)) expect(b).toMatchObject({ status: 'skipped', skipReason: 'whatsapp_restricted_by_admin' })
    expect((await create(slug, 'EVENT_UPDATED')).status).toBeGreaterThanOrEqual(400)
    expect([h.sends.length, h.uploads, await consumed(d)]).toEqual([0, 0, 0])

    // only WhatsApp is decided by the WhatsApp switch
    await restrict(slug, { whatsapp: false, email: true, certificates: true, media: true, registrations: true })
    await confirm(await registration(slug), slug)
    expect([kinds(), await consumed(d)]).toEqual([['qr'], 1])
  }, T)

  it('restricted while a message is being prepared ⇒ not sent, the credit returned; a manual retry is refused too', async () => {
    const one = await event()
    h.onUpload = async () => { await restrict(one.slug, { whatsapp: true }) }
    const id = await registration(one.slug)
    await confirm(id, one.slug)
    expect([h.sends.length, await consumed(one.d), (await reg(id)).whatsappStatus]).toEqual([0, 0, 'skipped_by_admin'])

    h.onUpload = null; h.flag = false
    h.send = async () => ({ success: false, httpStatus: 400, code: 132001, error: 'refused' })
    const two = await event()
    const failed = await registration(two.slug)
    await confirm(failed, two.slug)
    const [row] = (await eventually(() => logs(failed), l => l.some(x => x.status === 'failed'))).filter(x => x.status === 'failed')
    h.send = null; h.sends = []
    const press = async () => answer(await retryRoute.POST(request('POST', {}), { params: Promise.resolve({ logId: row.id }) }))
    await restrict(two.slug, { whatsapp: true })
    expect(await press()).toMatchObject({ status: 409, body: { error: expect.stringContaining('restricted for this event by RegisterDesk') } })
    expect([h.sends.length, await consumed(two.d)]).toEqual([0, 0])
    await restrict(two.slug, { whatsapp: false })
    expect((await press()).status).toBe(200)                             // the refusal did not use up the retry
    expect([h.sends.length, await consumed(two.d)]).toEqual([1, 1])
  }, T)

  it('a broadcast restricted while it is sending stops; the unsent messages are returned', async () => {
    const { d, slug } = await event()
    for (let i = 0; i < 9; i++) await registration(slug)
    h.onSend = async () => { await restrict(slug, { whatsapp: true }) }
    expect((await create(slug, 'EVENT_UPDATED')).status).toBe(200)
    expect(h.sends.length).toBeGreaterThan(0)
    expect(h.sends.length).toBeLessThan(9)
    expect(await eventually(() => consumed(d), v => v === h.sends.length)).toBe(h.sends.length)
  }, T)
})
