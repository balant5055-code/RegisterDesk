// WhatsApp event ticket QR — end to end on the Firestore emulator: the REAL approval, sender, retry, funding and
// acceptance code. The Meta provider and the email engine are STUBBED; no message, email or money leaves the machine.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 120_000
const P = `waqr${process.pid}`
const UID = `${P}-org`

interface Sent { bodyParameters?: { text: string }[]; to: string; templateName: string; headerParameters?: unknown[]; callbackData?: string }
const h = vi.hoisted(() => ({
  sends: [] as unknown[], uploads: 0, flag: true, teams: true, media: [] as Uint8Array[], seq: 0, emails: 0,
  upload: null as null | (() => Promise<unknown>), send: null as null | (() => Promise<unknown>), onUpload: null as null | (() => Promise<unknown>),
}))
const sends = () => h.sends as Sent[]

vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...await real.getFeatureFlags(), whatsappTicketQr: h.flag, teamMembersV2: h.teams }) }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  getMetaProvider: async () => ({
    uploadMedia: async (m: { bytes: Uint8Array }) => { h.uploads++; h.media.push(m.bytes); await h.onUpload?.(); return h.upload ? h.upload() : { ok: true, mediaId: `media-${h.uploads}` } },
    sendTemplate: async (m: unknown) => { h.sends.push(m); return h.send ? h.send() : { success: true, messageId: `wamid.${P}.${++h.seq}` } },
  }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async () => { h.emails++; return { success: true, messageId: 'email-stub' } } },
}))
vi.mock('@/lib/email/resolveEventProvider', () => ({ resolveEventEmailProvider: async () => 'ses' }))
vi.mock('@/lib/registrations/meetingAccess', async orig => ({ ...(await orig<object>()), meetingAccessForRegistration: async () => null }))

describeEmu('WhatsApp QR ticket — real code, stubbed Meta', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let regsLib: typeof import('@/lib/firebase/firestore/registrations')
  let approval: typeof import('@/lib/registrations/approvalWhatsApp')
  let sender: typeof import('@/lib/registrations/sendWhatsAppConfirmation')
  let email: typeof import('@/lib/registrations/sendConfirmationEmail')
  let retry: typeof import('@/lib/email-logs/whatsappRetry')
  let entry: { metaStatus: string }
  const trees = new Set<string>()
  let n = 0

  async function event(purchased: number, whatsappEnabled = true) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    for (const t of [`events/${slug}`, `eventServiceAllowances/${d}`, `registrationCounters/${slug}`]) trees.add(t)
    await adminDb.doc(`events/${slug}`).set({
      uid: UID, draftId: d, slug, lifecycleStatus: 'published', status: 'published', totalCapacity: 500,
      pricing: { whatsappEnabled, passes: [{ id: 'p1', name: 'Entry', price: 0, unlimited: true, status: 'active' }] },
      eventDetails: { info: { name: 'Sample Event' }, schedule: { startDate: '2099-12-31' } },
    })
    await adminDb.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased, consumed: 0, onExhausted: 'block' } })
    return { d, slug }
  }
  async function registration(slug: string, o: { status?: string; phone?: string | null } = {}) {
    const id = `${P}-r${++n}`, ticketCode = `RD-TEST${n}`
    trees.add(`registrations/${id}`)
    await adminDb.doc(`registrations/${id}`).set({
      id, eventSlug: slug, passId: 'p1', passName: 'Entry', eventName: 'Sample Event', organizerUid: UID, status: o.status ?? 'confirmed',
      paymentStatus: 'not_required', amount: 0, ticketCode, ticket: { qrValue: `RD:${slug}:${id}:${ticketCode}` },
      attendee: { name: 'Test Attendee', email: `a${n}@rd.test`, ...(o.phone === null ? {} : { phone: o.phone ?? `+9198${String(process.pid % 1000).padStart(3, '0')}${String(n).padStart(5, '0')}` }) },   // per run: opt-in and STOP are per number
    })
    return id
  }
  const reg = async (id: string) => (await adminDb.doc(`registrations/${id}`).get()).data() as Record<string, unknown>
  const status = async (id: string) => { for (let i = 0; i < 100; i++) { const s = (await reg(id)).whatsappStatus; if (s) return s; await new Promise(r => setTimeout(r, 50)) } return undefined }
  const consumed = async (d: string) => (await adminDb.doc(`eventServiceAllowances/${d}`).get()).data()?.whatsapp.consumed as number
  const send = (id: string, slug: string) => sender.sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event', ticketCode: 'TK' })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    regsLib  = await import('@/lib/firebase/firestore/registrations')
    approval = await import('@/lib/registrations/approvalWhatsApp')
    sender   = await import('@/lib/registrations/sendWhatsAppConfirmation')
    email    = await import('@/lib/registrations/sendConfirmationEmail')
    retry    = await import('@/lib/email-logs/whatsappRetry')
    entry    = (await import('@/lib/whatsapp/registry')).WHATSAPP_TEMPLATE_REGISTRY.EVENT_TICKET_QR as { metaStatus: string }
  }, T)
  beforeEach(() => { h.sends = []; h.uploads = 0; h.media = []; h.teams = true; h.flag = true; h.upload = null; h.send = null; h.onUpload = null; h.emails = 0; entry.metaStatus = 'active' })
  afterAll(async () => {
    for (const p of trees) await adminDb.recursiveDelete(adminDb.doc(p)).catch(() => null)
    for (const col of ['communicationUsage', 'emailLogs', 'whatsappHolds', 'walletTransactions']) {
      for (const d of (await adminDb.collection(col).where('organizerUid', '==', UID).get()).docs) await d.ref.delete()
    }
  }, T)

  const isQr = (m: Sent) => m.templateName === 'registerdesk_event_ticket' && !!m.headerParameters?.length

  it('manual approval ⇒ nothing while pending, then ONE QR ticket and one unit; repeats send nothing', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug, { status: 'pending' })
    await approval.sendApprovalWhatsApp(id)
    expect([h.sends.length, h.uploads]).toEqual([0, 0])
    await regsLib.approveRegistration(id, UID)
    await Promise.all([1, 2, 3].map(() => approval.sendApprovalWhatsApp(id)))
    await approval.sendApprovalWhatsApp(id)
    expect(sends()).toHaveLength(1)
    expect(isQr(sends()[0])).toBe(true)
    expect(h.uploads).toBe(1)
    expect(await consumed(d)).toBe(1)
    expect(await reg(id)).toMatchObject({ whatsappStatus: 'sent', whatsappTicketQr: { format: 'qr' } })
  }, T)

  it('automatic confirmation ⇒ the email as before plus one QR ticket; concurrent duplicates and replays add nothing', async () => {
    const { d, slug } = await event(3)
    const id = await registration(slug)
    await email.sendConfirmationEmail({ registrationId: id, ticketCode: 'TK', attendeeName: 'Test Attendee', attendeeEmail: 'a@rd.test', eventName: 'Sample Event', passName: 'Entry', rawDetails: {}, organizerUid: UID, eventSlug: slug } as never)
    await Promise.all([send(id, slug), send(id, slug)])
    expect(h.emails).toBe(1)
    expect(sends()).toHaveLength(1)
    expect(isQr(sends()[0])).toBe(true)
    expect(await consumed(d)).toBe(1)
  }, T)

  it.each([['the flag is off', false, 'active'], ['the template is in review', true, 'in_review']])('%s ⇒ the text confirmation exactly as before', async (_n, flag, meta) => {
    h.flag = flag; entry.metaStatus = meta
    const { d, slug } = await event(1)
    const id = await registration(slug)
    await send(id, slug)
    expect(sends()).toHaveLength(1)
    expect(sends()[0].templateName).toBe('registration_confirmation')
    expect(sends()[0].headerParameters).toBeUndefined()
    expect(h.uploads).toBe(0)
    expect(await consumed(d)).toBe(1)
    expect(await reg(id)).not.toHaveProperty('whatsappTicketQr')
  }, T)

  it('media upload fails ⇒ the text confirmation is sent, one unit, reason recorded', async () => {
    h.upload = async () => ({ ok: false, error: 'x', httpStatus: 500 })
    const { d, slug } = await event(2)
    const id = await registration(slug)
    await send(id, slug)
    expect(sends().map(s => s.templateName)).toEqual(['registration_confirmation'])
    expect(await consumed(d)).toBe(1)
    expect(await reg(id)).toMatchObject({ whatsappStatus: 'sent', whatsappTicketQr: { format: 'text', reason: expect.stringContaining('HTTP 500') } })
  }, T)

  it('Meta refuses the message ⇒ failed, unit returned; the organizer’s retry sends the QR and uses one unit', async () => {
    h.send = async () => ({ success: false, httpStatus: 400, code: 132001, error: 'refused' })
    const { d, slug } = await event(2)
    const id = await registration(slug)
    await send(id, slug)
    expect(await status(id)).toBe('failed')
    expect(await consumed(d)).toBe(0)
    h.send = null
    const r = await retry.retryWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, eventName: 'Sample Event' }, { attemptNonce: 'n1' })
    expect(r.ok).toBe(true)
    expect(isQr(sends()[1])).toBe(true)
    expect(await consumed(d)).toBe(1)
    expect(await retry.retryWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, eventName: 'Sample Event' }, { attemptNonce: 'n2' })).toMatchObject({ ok: false, reason: 'already_sent' })
  }, T)

  it('Meta times out ⇒ unknown, the unit stays held, never re-sent automatically', async () => {
    h.send = async () => ({ success: false, error: 'timed out' })
    const { d, slug } = await event(2)
    const id = await registration(slug)
    await send(id, slug); await send(id, slug)
    expect(sends()).toHaveLength(1)
    expect(await status(id)).toBe('unknown')
    expect(await consumed(d)).toBe(1)
  }, T)

  it.each([
    ['no phone', 2, true, { phone: null }, 'skipped_no_phone'], ['an invalid phone', 2, true, { phone: '12' }, 'skipped_no_phone'],
    ['no allowance left', 0, true, {}, 'skipped_allowance_exhausted'],
  ] as const)('%s ⇒ no render, upload, message or charge', async (_n, units, on, o, expected) => {
    const { d, slug } = await event(units, on)
    const id = await registration(slug, o)
    await send(id, slug)
    expect(await status(id)).toBe(expected)
    expect([h.sends.length, h.uploads, await consumed(d)]).toEqual([0, 0, 0])
  }, T)

  it('WhatsApp switched off for the event ⇒ nothing at all', async () => {
    const { d, slug } = await event(2, false)
    await send(await registration(slug), slug)
    expect([h.sends.length, h.uploads, await consumed(d)]).toEqual([0, 0, 0])
  }, T)

  it('a STOP that lands during the upload still suppresses the message and returns the unit', async () => {
    const { d, slug } = await event(2)
    const phone = `+9196${String(process.pid % 1000).padStart(3, '0')}${String(++n).padStart(5, '0')}`   // this run's own number
    const id = await registration(slug, { phone })
    const { WHATSAPP_OPT_OUTS, whatsappPhoneKey } = await import('@/lib/whatsapp/broadcastConsent')
    const stop = `${WHATSAPP_OPT_OUTS}/${whatsappPhoneKey(phone)}`
    trees.add(stop)
    h.onUpload = async () => { await adminDb.doc(stop).set({ state: 'opted_out' }) }
    await send(id, slug)
    expect(h.uploads).toBe(1)
    expect(h.sends).toHaveLength(0)
    expect(await status(id)).toBe('skipped_opted_out')
    expect(await consumed(d)).toBe(0)
  }, T)

  // ─── switching the feature off ─────────────────────────────────────────────────

  it('ON then OFF: the next confirmation is the original text message, field for field, for an individual and for a team', async () => {
    const { d, slug } = await event(9)
    await send(await registration(slug), slug)
    expect(isQr(sends()[0])).toBe(true)
    h.flag = false; h.sends = []; h.uploads = 0
    const one = await registration(slug), team = (await teamBooking(slug, [{}, {}])).id
    await send(one, slug); await send(team, slug)
    const { resolveWhatsAppTemplate } = await import('@/lib/whatsapp/registry')
    for (const [i, id] of [one, team].entries()) {
      const { callbackData, ...message } = sends()[i]
      const original = resolveWhatsAppTemplate('REGISTRATION_CONFIRMATION', message.to, { attendeeName: 'Test Attendee', eventName: 'Sample Event', ticketCode: 'TK' })
      expect(original.ok && original.message).toEqual(message)
      expect(callbackData).toBe(`rd1:reg:${id}:wa_reg_${id}`)
    }
    expect([h.sends.length, h.uploads, await consumed(d)]).toEqual([2, 0, 3])
    expect((await outbox(team)).length).toBe(0)
  }, T)

  it('switched off while member tickets are queued ⇒ they are dropped, unsent and uncharged', async () => {
    const { d, slug } = await event(9)
    const { id } = await teamBooking(slug, [{}, {}])
    const m = await import('@/lib/whatsapp/memberTicketQr')
    const ids = await m.stageTeamMemberTicketQrs(id)
    expect(ids).toHaveLength(2)
    h.flag = false
    await m.deliverTeamMemberTicketQrs(ids, Date.now() + 30_000)
    expect((await outbox(id)).map(o => [o.status, o.skipReason])).toEqual([['skipped', 'qr_ticket_disabled'], ['skipped', 'qr_ticket_disabled']])
    expect([h.sends.length, await consumed(d)]).toEqual([0, 0])
  }, T)

  // ─── teams ─────────────────────────────────────────────────────────────────────

  const outbox = async (id: string) => (await adminDb.collection('notificationOutbox').where('audience.registrationId', '==', id).get()).docs
    .map(x => { trees.add(x.ref.path); return x.data() }).filter(x => x.audience.notification === 'member_ticket_whatsapp')
  const member = async (id: string, k: number) => (await adminDb.doc(`registrationMembers/${id}_m${k}`).get()).data() as Record<string, unknown>

  /** A confirmed (or pending) team booking with REAL member documents, planned by the production planner. */
  async function teamBooking(slug: string, others: { phone?: string }[], o: { status?: string; leadPhone?: string | null } = {}) {
    const id = await registration(slug, { status: o.status, phone: o.leadPhone })
    const r = await reg(id) as { ticketCode: string; attendee: { name: string; phone?: string } }
    const { planTeamMembers, memberModelBookingFields } = await import('@/lib/registrations/teamMembers')
    let c = 0
    const plan = planTeamMembers({
      registrationId: id, eventSlug: slug, organizerUid: UID, passId: 'p1', passName: 'Entry', leaderTicketCode: r.ticketCode, attendee: r.attendee,
      team: { name: 'Sample Team', size: others.length + 1, members: others.map((m, i) => ({ name: `Member ${i + 2}`, ...m })) } as never,
      generateCode: () => `${r.ticketCode}-${++c}`,
    })
    for (const m of plan.members) { trees.add(`registrationMembers/${m.memberId}`); await adminDb.doc(`registrationMembers/${m.memberId}`).set(m) }
    await adminDb.doc(`registrations/${id}`).update({ ...memberModelBookingFields(plan) })
    return { id, members: plan.members }
  }
  let phones = 0
  const phone = () => `97${String(process.pid % 1000).padStart(3, '0')}${String(++phones).padStart(5, '0')}`

  it('every team member gets their OWN QR on their own number: N people, N messages, N units; repeats add nothing', async () => {
    // The QR values contain the process id: read the symbol itself, not through zxing's detector (see the helper).
    const { readTicketQrSymbol: decodeTicketQr } = await import('./helpers/decodeTicketQr')
    const { d, slug } = await event(9)
    const [p2, p3] = [phone(), phone()]
    const { id, members } = await teamBooking(slug, [{ phone: p2 }, { phone: p3 }], { status: 'pending' })
    await approval.sendApprovalWhatsApp(id)
    expect([h.sends.length, (await outbox(id)).length]).toEqual([0, 0])                       // nothing before approval
    await regsLib.approveRegistration(id, UID)
    await Promise.all([1, 2, 3].map(() => approval.sendApprovalWhatsApp(id)))
    await approval.sendApprovalWhatsApp(id); await send(id, slug)

    expect(sends()).toHaveLength(3)
    expect(sends().every(isQr)).toBe(true)
    // each uploaded image carries exactly one member's QR; all three are different
    expect(h.media.map(b => decodeTicketQr(b)).sort()).toEqual(members.map(m => m.qrValue).sort())
    // …and it went to that member, by name
    for (const m of members) {
      const s = sends().find(x => x.bodyParameters?.[0].text === (m.memberIndex === 1 ? 'Test Attendee' : m.name))!
      const mediaId = (s.headerParameters as { image: { id: string } }[])[0].image.id
      expect(decodeTicketQr(h.media[Number(mediaId.split('-')[1]) - 1])).toBe(m.qrValue)
      if (m.memberIndex > 1) expect(s.to).toBe(`91${[p2, p3][m.memberIndex - 2]}`)
    }
    expect(await consumed(d)).toBe(3)
    expect((await adminDb.collection(`eventServiceAllowances/${d}/usage`).get()).size).toBe(3)
    expect(await member(id, 2)).toMatchObject({ whatsappTicket: { status: 'sent', via: 'member' } })
  }, T)

  it('a member without a number: their QR goes to the team lead, under the member’s name', async () => {
    const { d, slug } = await event(9)
    const { id } = await teamBooking(slug, [{}])
    await send(id, slug)
    const [lead, m2] = [sends().find(s => s.bodyParameters?.[0].text === 'Test Attendee')!, sends().find(s => s.bodyParameters?.[0].text === 'Member 2')!]
    expect(m2.to).toBe(lead.to)
    expect(await member(id, 2)).toMatchObject({ whatsappTicket: { status: 'sent', via: 'lead' } })
    expect(await consumed(d)).toBe(2)
  }, T)

  it('a lead without a number does not stop the members', async () => {
    const { slug } = await event(9)
    const { id } = await teamBooking(slug, [{ phone: phone() }, {}], { leadPhone: null })
    await send(id, slug)
    expect(sends()).toHaveLength(1)
    expect(await member(id, 2)).toMatchObject({ whatsappTicket: { status: 'sent' } })
    expect(await member(id, 3)).toMatchObject({ whatsappTicket: { status: 'skipped' } })
  }, T)

  it('STOP on one member’s number: only that member is skipped, and their ticket is not diverted to the lead', async () => {
    const { WHATSAPP_OPT_OUTS, whatsappPhoneKey } = await import('@/lib/whatsapp/broadcastConsent')
    const { d, slug } = await event(9)
    const p2 = phone(), stop = `${WHATSAPP_OPT_OUTS}/${whatsappPhoneKey(p2)}`
    trees.add(stop); await adminDb.doc(stop).set({ state: 'opted_out' })
    const { id } = await teamBooking(slug, [{ phone: p2 }, { phone: phone() }])
    await send(id, slug)
    expect(sends().map(s => s.bodyParameters?.[0].text).sort()).toEqual(['Member 3', 'Test Attendee'])
    expect(await consumed(d)).toBe(2)
  }, T)

  it('too few messages left ⇒ never over the allowance; the rest go out after a top-up, each once', async () => {
    const { d, slug } = await event(2)
    const { id } = await teamBooking(slug, [{ phone: phone() }, { phone: phone() }, { phone: phone() }])
    await send(id, slug)
    expect(sends()).toHaveLength(2)
    expect(await consumed(d)).toBe(2)
    await adminDb.doc(`eventServiceAllowances/${d}`).update({ 'whatsapp.purchased': 9 })
    const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
    for (const k of [2, 3, 4, 2, 3, 4]) await deliverOutboxMessage(`member_wa_ticket_${id}_m${k}`, Date.now() + 6 * 60_000)
    expect(sends()).toHaveLength(4)
    expect(new Set(sends().map(s => s.bodyParameters?.[0].text)).size).toBe(4)
    expect(await consumed(d)).toBe(4)
  }, T)

  it('a member send Meta refuses is retried later; one Meta never answered is not, and its webhook settles the same unit', async () => {
    const { d, slug } = await event(9)
    const { id } = await teamBooking(slug, [{ phone: phone() }])
    const m = await import('@/lib/whatsapp/memberTicketQr')
    const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
    const [box] = await m.stageTeamMemberTicketQrs(id)
    h.send = async () => ({ success: false, httpStatus: 400, code: 132001, error: 'refused' })
    expect(await deliverOutboxMessage(box)).toBe('retry')
    expect(await consumed(d)).toBe(0)
    h.send = async () => ({ success: false, error: 'timed out' })
    expect(await deliverOutboxMessage(box, Date.now() + 2 * 60_000)).toBe('unconfirmed')
    expect(await consumed(d)).toBe(1)
    await deliverOutboxMessage(box, Date.now() + 3 * 60 * 60_000)
    expect(sends()).toHaveLength(2)
    const { reconcileWhatsAppAcceptance } = await import('@/lib/whatsapp/acceptanceRecovery')
    const event2 = { wamid: `wamid.${P}.late`, status: 'delivered', callbackData: sends()[1].callbackData } as never
    expect(await reconcileWhatsAppAcceptance(event2)).toBe('recovered')
    expect(await reconcileWhatsAppAcceptance(event2)).toBe('already')
    expect(await consumed(d)).toBe(1)
    expect(await member(id, 2)).toMatchObject({ whatsappTicket: { status: 'sent' } })
    expect(await reg(id)).not.toHaveProperty('whatsappStatus')                                // the lead's own status is untouched
  }, T)

  it('a cancelled member gets nothing; the person who replaces them gets a new QR', async () => {
    const { slug } = await event(9)
    const { id } = await teamBooking(slug, [{ phone: phone() }])
    const m = await import('@/lib/whatsapp/memberTicketQr')
    const ids = await m.stageTeamMemberTicketQrs(id)
    await adminDb.doc(`registrationMembers/${id}_m2`).update({ status: 'cancelled' })
    await m.deliverTeamMemberTicketQrs(ids, Date.now() + 30_000)
    expect(h.sends).toHaveLength(0)
    const old = await member(id, 2), p3 = phone()
    trees.add(`registrationMembers/${id}_m3`)
    await adminDb.doc(`registrationMembers/${id}_m3`).set({ ...old, memberId: `${id}_m3`, name: 'New Person', phoneNormalized: p3, status: 'active', ticketCode: 'RD-NEWCODE', qrValue: `RD:${slug}:${id}:RD-NEWCODE` })
    await adminDb.doc(`registrations/${id}`).update({ memberIds: [`${id}_m1`, `${id}_m2`, `${id}_m3`] })
    await m.sendReplacementMemberTicketQr(`${id}_m3`); await m.sendReplacementMemberTicketQr(`${id}_m3`)
    expect(sends().map(s => [s.to, s.bodyParameters?.[0].text])).toEqual([[`91${p3}`, 'New Person']])
    await outbox(id)
  }, T)

  it('a team whose WhatsApp was already attempted is never swept up later; a team without member tickets messages only the lead', async () => {
    const { slug } = await event(9)
    const old = (await teamBooking(slug, [{ phone: phone() }])).id
    await adminDb.doc(`registrations/${old}`).update({ whatsappStatus: 'sent' })
    await send(old, slug)
    expect([h.sends.length, (await outbox(old)).length]).toEqual([0, 0])
    const legacy = await registration(slug)
    await adminDb.doc(`registrations/${legacy}`).update({ team: { name: 'T', size: 3, members: [{ name: 'B', phone: phone() }, { name: 'C' }] } })
    await send(legacy, slug)
    expect(sends()).toHaveLength(1)
  }, T)

  it('more members than fit in the time budget stay queued', async () => {
    const { slug } = await event(9)
    const { id } = await teamBooking(slug, [{ phone: phone() }, { phone: phone() }])
    await sender.sendWhatsAppConfirmation({ registrationId: id, organizerUid: UID, eventSlug: slug, attendeeName: 'Test Attendee', eventName: 'Sample Event', ticketCode: 'TK' }, { teamDeadlineMs: Date.now() - 1 })
    expect(sends()).toHaveLength(1)
    expect((await outbox(id)).map(o => o.status)).toEqual(['pending', 'pending'])
  }, T)
})
