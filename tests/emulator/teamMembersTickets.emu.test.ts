// Team Registration 2.0 · Phase 7 — individual member tickets, notifications and certificates on REAL Firestore.
//
// Real: the member ticket PDF route, the public ticket lookup route, the attendee portal data layer, the member
// "email me my ticket" route, the attendee outbox + its delivery, the certificate engine (claims, units, records).
// Stubbed: WHO the attendee session is (cookie), the email provider (records what would be sent), certificate
// render / upload / WhatsApp (as the certificate suites do). Members come from the real Phase 1 creation. Own project.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR    = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const OWN_PROJECT = 'demo-registerdesk-team-tickets'
const T = 180_000
const P = process.pid
const OWNER = `tmt-owner-${P}`
const D = `tmt-d-${P}`, EV = `tmt-ev-${P}`, EVB = `tmt-evb-${P}`
const LEAD_EMAIL = `lead.${P}@test.dev`, M2_EMAIL = `bala.${P}@test.dev`, M2_PHONE = '+91 98765 4' + String(P).padStart(4, '0').slice(-4)

type Sent = { type: string; params: Record<string, unknown> }
const h = vi.hoisted(() => ({ flag: true, session: null as null | { sessionId: string; email: string; normalizedEmail: string }, sent: [] as Sent[], waCerts: [] as string[] }))
vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => ({ ...(await real.getFeatureFlags()), teamMembersV2: h.flag }) }
})
vi.mock('@/lib/attendee/auth', async orig => ({ ...(await orig<typeof import('@/lib/attendee/auth')>()), requireAttendee: async () => h.session }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return { ...real, notificationEngine: {
    isAvailable: () => true,
    send: async (type: string, params: Record<string, unknown>) => { h.sent.push({ type, params }); return { success: true } },
  } }
})
vi.mock('@/lib/certificates/render', () => ({ renderCertificatePdf: async () => new Uint8Array([37, 80, 68, 70]) }))
vi.mock('@/lib/certificates/artifact', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/artifact')>()),
  uploadCertificateArtifact: async (slug: string, id: string) => ({ fileKey: `events/${slug}/certificates/${id}.pdf`, fileSize: 4 }),
  deleteCertificateArtifact: async () => {},
}))
vi.mock('@/lib/certificates/whatsapp', () => ({ sendCertificateWhatsApp: async (a: { certificateId: string }) => { h.waCerts.push(a.certificateId) } }))
vi.mock('@/lib/server/afterResponse', () => ({ runAfterResponse: async (_l: string, fn: () => Promise<void>) => { try { await fn() } catch { /* */ } } }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCertificate: () => {}, crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

const DESIGNED = { version: 1, canvas: { width: 800, height: 600 }, elements: [{ id: 't1', type: 'text', content: '{{participantName}}', zIndex: 1, x: 0.1, y: 0.4, fontFamily: 'helvetica', fontSizeFrac: 0.05, weight: 'normal', color: '#111', align: 'center' }] }
type Json = Record<string, unknown>

describeEmu('Team Registration 2.0 · Phase 7 — member tickets, notifications and certificates', () => {
  let db: import('firebase-admin/firestore').Firestore
  let createRegistration: typeof import('@/lib/firebase/firestore/registrations').createRegistration
  let pdfGET: (r: NextRequest, c: { params: Promise<{ registrationId: string; memberId: string }> }) => Promise<Response>
  let lookupPOST: (r: NextRequest, c: { params: Promise<{ slug: string }> }) => Promise<Response>
  let emailPOST: (r: Request, c: { params: Promise<{ memberId: string }> }) => Promise<Response>
  let MT: typeof import('@/lib/tickets/memberTickets')
  let AD: typeof import('@/lib/attendee/data')
  let ID: typeof import('@/lib/attendee/identity')
  let G: typeof import('@/lib/certificates/generate')
  let C: typeof import('@/lib/certificates/firestore')
  let MC: typeof import('@/lib/certificates/memberCertificates')
  let signTicketToken: typeof import('@/lib/tickets/generate').signTicketToken
  const R: Record<string, string> = {}
  let n = 0

  const as = (email: string | null) => { h.session = email ? { sessionId: 's', email, normalizedEmail: email } : null }
  const pdf = (rid: string, mid: string, token?: string) => pdfGET(new NextRequest(`http://x/api/tickets/${rid}/members/${mid}/pdf${token ? `?token=${token}` : ''}`), { params: Promise.resolve({ registrationId: rid, memberId: mid }) })
  const lookup = async (slug: string, body: Json) => {
    const r = await lookupPOST(new NextRequest(`http://x/api/events/${slug}/tickets/lookup`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.${P % 250}.${++n % 250}.1` }, body: JSON.stringify(body) }), { params: Promise.resolve({ slug }) })
    return { status: r.status, body: await r.json() as Json }
  }
  const emailMe = async (mid: string) => { const r = await emailPOST(new Request('http://x', { method: 'POST' }), { params: Promise.resolve({ memberId: mid }) }); return { status: r.status, body: await r.json().catch(() => null) as Json } }
  const reg = async (id: string) => (await db.doc(`registrations/${id}`).get()).data() as Json
  const mem = async (id: string, k: number) => (await db.doc(`registrationMembers/${id}_m${k}`).get()).data() as Json
  const team = async (ev: string, lead: { name: string; email: string }, members: { name: string; email?: string; phone?: string }[], over: Json = {}) => {
    h.flag = true
    const r = await createRegistration({ eventSlug: ev, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: `Event ${ev}`, organizerUid: OWNER,
      attendee: lead, approvalMode: 'auto', team: { name: 'Rockets', members, size: members.length + 1 } })
    if (Object.keys(over).length) await db.doc(`registrations/${r.registrationId}`).update(over)
    return r.registrationId
  }
  const certInput = (registrationId: string) => ({
    eventId: D, eventSlug: EV, organizerUid: OWNER, eventName: 'TMT', eventDate: '1 Nov 2026', eventLocation: 'Kochi', organizerName: 'Org',
    registrationId, attendeeName: 'Lead', attendeeEmail: LEAD_EMAIL, ticketCode: 'RD-LEAD', passName: 'Team pass',
    bibNumber: '', distance: '', finishTime: '', position: '', category: '',
  })
  const issueCert = (input: import('@/lib/certificates/generate').GenerateContextInput) => G.generateCertificate({
    input, certificateType: 'participation' as never, source: 'bulk' as never, sendWhatsApp: true,
    template: { templateId: 'tpl-tmt', templateType: 'image', dimensions: { width: 800, height: 600 }, layout: DESIGNED } as never,
    prefetched: { templateBytes: new Uint8Array([1]), assets: {} } as never,
  })
  const certsOf = async (rid: string) => (await db.collection('certificates').where('eventId', '==', D).where('registrationId', '==', rid).get()).docs.map(d => d.data() as Json)

  beforeAll(async () => {
    vi.stubEnv('GCLOUD_PROJECT', OWN_PROJECT)
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ createRegistration } = await import('@/lib/firebase/firestore/registrations'))
    ;({ GET: pdfGET } = await import('@/app/api/tickets/[registrationId]/members/[memberId]/pdf/route'))
    ;({ POST: lookupPOST } = await import('@/app/api/events/[slug]/tickets/lookup/route'))
    ;({ POST: emailPOST } = await import('@/app/api/attendee/member-tickets/[memberId]/email/route'))
    ;({ signTicketToken } = await import('@/lib/tickets/generate'))
    MT = await import('@/lib/tickets/memberTickets'); AD = await import('@/lib/attendee/data'); ID = await import('@/lib/attendee/identity')
    G = await import('@/lib/certificates/generate'); C = await import('@/lib/certificates/firestore'); MC = await import('@/lib/certificates/memberCertificates')

    for (const [ev, d] of [[EV, D], [EVB, `${D}-b`]] as const) {
      const shape = { eventDetails: { seo: { urlSlug: ev }, info: { name: `Event ${ev}` }, schedule: { startDate: '2026-12-01', startTime: '07:00' } },
        registrationForm: { registrationRules: {} }, pricing: { passes: [{ id: 'p-team', name: 'Team pass', price: 0, unlimited: true, status: 'active' }] } }
      await db.doc(`users/${OWNER}/eventDrafts/${d}`).set({ status: 'published', ...shape })
      await db.doc(`events/${ev}`).set({ uid: OWNER, draftId: d, lifecycleStatus: 'published', ...shape })
    }
    await db.doc(`eventServiceAllowances/${D}`).set({ draftId: D, organizerUid: OWNER, certificates: { purchased: 50, consumed: 0, onExhausted: 'block' } })

    R.team = await team(EV, { name: 'Asha Lead', email: LEAD_EMAIL }, [{ name: 'Bala Member', email: M2_EMAIL, phone: M2_PHONE }, { name: 'Chen NoEmail' }])
    R.refunded = await team(EV, { name: 'Rhea Lead', email: `rhea.${P}@test.dev` }, [{ name: 'Ravi', email: `ravi.${P}@test.dev` }], { paymentStatus: 'refunded' })
    R.bTeam = await team(EVB, { name: 'Bina Lead', email: `bina.${P}@test.dev` }, [{ name: 'Boris', email: `boris.${P}@test.dev` }])
    R.solo = (await createRegistration({ eventSlug: EV, passId: 'p-team', passName: 'Team pass', passCapacity: null, eventName: `Event ${EV}`, organizerUid: OWNER,
      attendee: { name: 'Sofia Solo', email: `solo.${P}@test.dev` }, approvalMode: 'auto' })).registrationId
  }, T)
  afterAll(() => { vi.unstubAllEnvs(); h.flag = true })

  // ── Tickets ────────────────────────────────────────────────────────────────
  it('TICKET GENERATION · every member has an own ticket: own code, own QR, name, team, position — the leader’s is the booking’s', async () => {
    const t = await MT.loadTeamTickets(R.team)
    expect(t!.map(m => [m.memberIndex, m.role, m.name])).toEqual([[1, 'leader', 'Asha Lead'], [2, 'member', 'Bala Member'], [3, 'member', 'Chen NoEmail']])
    expect(t![0].ticketCode).toBe((await reg(R.team)).ticketCode)
    expect(new Set(t!.map(m => m.ticketCode)).size).toBe(3)
    for (const m of t!) expect(m.qrValue).toBe(`RD:${EV}:${R.team}:${m.ticketCode}`)
    expect(t!.every(m => m.validity.valid && m.teamName === 'Rockets' && m.teamSize === 3)).toBe(true)
  }, T)

  it('PDF · the leader (booking token) gets every member’s ticket; a member token opens that member only', async () => {
    const bt = signTicketToken(R.team)
    for (const k of [1, 2, 3]) {
      const r = await pdf(R.team, `${R.team}_m${k}`, bt)
      expect(r.status).toBe(200)
      expect(r.headers.get('content-type')).toBe('application/pdf')
    }
    const m2t = MT.signMemberTicketToken(`${R.team}_m2`)
    expect((await pdf(R.team, `${R.team}_m2`, m2t)).status).toBe(200)
    expect((await pdf(R.team, `${R.team}_m3`, m2t)).status).toBe(403)          // member → another member
    expect((await pdf(R.team, `${R.team}_m2`)).status).toBe(403)               // no capability
    expect((await pdf(R.team, `${R.team}_m2`, signTicketToken(R.bTeam))).status).toBe(403)   // another booking's token
    expect((await pdf(R.bTeam, `${R.team}_m2`, signTicketToken(R.bTeam))).status).toBe(404) // member of another booking
    expect((await pdf(R.solo, `${R.solo}_m1`, signTicketToken(R.solo))).status).toBe(404)   // individual: no members
  }, T)

  it('CANCELLED / REFUNDED · the member ticket is served but voided (the gate’s rule); the portal lists none', async () => {
    const t = await MT.loadMemberTicket(R.refunded, `${R.refunded}_m2`)
    expect(t.ok && t.view.validity).toMatchObject({ valid: false, voided: true, label: 'Refunded' })
    as(`ravi.${P}@test.dev`)
    expect((await AD.listAttendeeTickets(`ravi.${P}@test.dev`)).items).toEqual([])
  }, T)

  // ── Attendee access ─────────────────────────────────────────────────────────
  it('LEADER · the portal shows the booking with every member’s own ticket — names and codes, no contacts', async () => {
    const items = (await AD.listAttendeeTickets(LEAD_EMAIL)).items
    expect(items).toHaveLength(1)
    expect(items[0].team!.map(m => m.name)).toEqual(['Asha Lead', 'Bala Member', 'Chen NoEmail'])
    expect(items[0].team![1].ticketPageUrl).toContain(`/tickets/${R.team}/members/${R.team}_m2?token=${MT.signMemberTicketToken(`${R.team}_m2`)}`)
    expect(JSON.stringify(items)).not.toContain(M2_EMAIL)
    expect(JSON.stringify(items)).not.toMatch(/98765/)
  }, T)

  it('MEMBER · a verified member sees ONLY their own ticket; another member’s email sees nothing of this team', async () => {
    expect(await ID.attendeeEmailExists(M2_EMAIL)).toBe(true)
    const own = (await AD.listAttendeeTickets(M2_EMAIL)).items
    expect(own).toHaveLength(1)
    expect(own[0]).toMatchObject({ kind: 'member', ticketCode: (await mem(R.team, 2)).ticketCode, member: { memberIndex: 2, teamSize: 3, name: 'Bala Member', emailTicket: 'available' } })
    expect(own[0]).not.toHaveProperty('team')
    expect((await AD.listAttendeeTickets(`nobody.${P}@test.dev`)).items).toEqual([])
    expect((await AD.listAttendeeTickets(`boris.${P}@test.dev`)).items.map(i => i.registrationId)).toEqual([R.bTeam])
  }, T)

  it('GUEST · an individual booking is listed exactly as before (no team, no member fields)', async () => {
    const s = (await AD.listAttendeeTickets(`solo.${P}@test.dev`)).items
    expect(s).toHaveLength(1)
    expect(s[0]).not.toHaveProperty('team')
    expect(s[0]).not.toHaveProperty('member')
    expect(s[0].downloadUrl).toContain(`/api/tickets/${R.solo}/pdf?token=`)
  }, T)

  // Final-audit B2 — the leader's code now returns member 1's OWN ticket (scoped capability), never the booking token,
  // which opens the whole team set.
  it('GUEST LOOKUP · a member’s own code returns that member only; the leader’s code returns the leader’s own ticket; a wrong mobile or event is a miss', async () => {
    const c2 = (await mem(R.team, 2)).ticketCode as string
    const r = await lookup(EV, { ticketId: c2 })
    expect(r.status).toBe(200)
    expect(r.body.tickets).toEqual([expect.objectContaining({ attendeeName: 'Bala Member', ticketCode: c2 })])
    expect(((r.body.tickets as Json[])[0].downloadUrl as string)).toContain(`/members/${R.team}_m2/pdf?token=`)
    expect((await lookup(EV, { ticketId: c2, mobile: M2_PHONE })).status).toBe(200)
    expect(await lookup(EV, { ticketId: c2, mobile: '+91 90000 00000' })).toMatchObject({ status: 404, body: { found: false } })
    expect((await lookup(EVB, { ticketId: c2 })).status).toBe(404)
    const lead = await lookup(EV, { ticketId: (await reg(R.team)).ticketCode as string })
    expect(((lead.body.tickets as Json[])[0].downloadUrl as string)).toContain(`/members/${R.team}_m1/pdf?token=`)
    expect(JSON.stringify(lead.body)).not.toContain(signTicketToken(R.team))
    // A phone alone is never a member's ticket (not unique, typed by the leader).
    const byPhone = await lookup(EV, { mobile: M2_PHONE })
    expect(byPhone.status).toBe(404)
    // Refunded team member: identity proved by the code, told why.
    expect((await lookup(EV, { ticketId: (await mem(R.refunded, 2)).ticketCode as string })).status).toBe(409)
  }, T)

  // ── Notifications ──────────────────────────────────────────────────────────
  it('LEADER EMAIL · the confirmation carries every member’s own ticket link (member-model only)', async () => {
    const base = 'https://app.test'
    const t = await MT.teamTicketsForEmail(R.team, base)
    expect(t!.members.map(m => [m.name, m.memberIndex])).toEqual([['Asha Lead', 1], ['Bala Member', 2], ['Chen NoEmail', 3]])
    expect(t!.members[2].ticketPageUrl).toBe(`${base}/tickets/${R.team}/members/${R.team}_m3?token=${MT.signMemberTicketToken(`${R.team}_m3`)}`)
    expect(JSON.stringify(t)).not.toContain(M2_EMAIL)
    expect(await MT.teamTicketsForEmail(R.solo, base)).toBeUndefined()
  }, T)

  it('UNVERIFIED IDENTITY · no session 401; the leader cannot consent for a member; a member cannot ask for another’s', async () => {
    as(null); expect((await emailMe(`${R.team}_m2`)).status).toBe(401)
    as(LEAD_EMAIL); expect((await emailMe(`${R.team}_m2`)).status).toBe(404)
    as(M2_EMAIL); expect((await emailMe(`${R.team}_m3`)).status).toBe(404)
    expect((await mem(R.team, 2)).contactConsent).toBeUndefined()
  }, T)

  it('MEMBER EMAIL · a verified member’s request records consent and stages ONE message; repeats stage nothing', async () => {
    as(M2_EMAIL)
    expect((await emailMe(`${R.team}_m2`)).body).toEqual({ status: 'queued' })
    expect((await emailMe(`${R.team}_m2`)).body).toEqual({ status: 'already_requested' })
    expect((await emailMe(`${R.team}_m2`)).body).toEqual({ status: 'already_requested' })
    expect((await mem(R.team, 2)).contactConsent).toMatchObject({ email: { address: M2_EMAIL, state: 'opted_in', verifiedVia: 'attendee_email_otp' } })
    const ob = await db.doc(`notificationOutbox/member_ticket_${R.team}_m2`).get()
    expect(ob.data()).toMatchObject({ attendeeMessage: true, audience: { notification: 'member_ticket', memberId: `${R.team}_m2` } })
    expect(JSON.stringify(ob.data())).not.toContain(M2_EMAIL)   // the outbox stores references, never the address
  }, T)

  it('DELIVERY · sent ONCE to the member’s verified address, with the member’s own links — retries never resend', async () => {
    // The request route schedules delivery at once (after the response); wait for it to settle, then redeliver.
    const ref = db.doc(`notificationOutbox/member_ticket_${R.team}_m2`)
    for (let i = 0; i < 40 && (await ref.get()).data()?.status !== 'sent'; i++) await new Promise(r => setTimeout(r, 250))
    const { deliverOutboxMessage } = await import('@/lib/notifications/outbox')
    await deliverOutboxMessage(`member_ticket_${R.team}_m2`)
    await deliverOutboxMessage(`member_ticket_${R.team}_m2`)
    await deliverOutboxMessage(`member_ticket_${R.team}_m2`)
    const ticketMails = h.sent.filter(s => s.type === 'TICKET_RESENT' && s.params.to === M2_EMAIL)
    expect(ticketMails).toHaveLength(1)
    expect(ticketMails[0].params).toMatchObject({ to: M2_EMAIL, attendeeName: 'Bala Member', ticketCode: (await mem(R.team, 2)).ticketCode })
    expect(ticketMails[0].params.ticketPageUrl).toContain(`/members/${R.team}_m2?token=${MT.signMemberTicketToken(`${R.team}_m2`)}`)
    expect(String(ticketMails[0].params.ticketPageUrl)).not.toContain(signTicketToken(R.team))   // never the leader's capability
    expect((await ref.get()).data()).toMatchObject({ status: 'sent', delivered: { attendee: true } })
    expect((await mem(R.team, 2)).ticketEmailSentAt).toBeTruthy()
  }, T)

  it('DELIVERY RULES · no consent / no email / refunded booking ⇒ skipped; WhatsApp never sent to a member', async () => {
    const { deliverAttendeeNotification } = await import('@/lib/notifications/attendeeDelivery')
    h.sent.length = 0
    expect(await deliverAttendeeNotification({ kind: 'attendee', notification: 'member_ticket', registrationId: R.team, memberId: `${R.team}_m3` }))
      .toEqual({ kind: 'skip', reason: 'no_email' })
    expect(await deliverAttendeeNotification({ kind: 'attendee', notification: 'member_ticket', registrationId: R.bTeam, memberId: `${R.bTeam}_m2` }))
      .toEqual({ kind: 'skip', reason: 'not_verified_or_no_consent' })
    expect(await deliverAttendeeNotification({ kind: 'attendee', notification: 'member_ticket', registrationId: R.refunded, memberId: `${R.refunded}_m2` }))
      .toMatchObject({ kind: 'skip' })
    expect(h.sent).toHaveLength(0)
    expect(h.sent.some(s => /WHATSAPP/i.test(s.type))).toBe(false)
  }, T)

  // ── Certificates ───────────────────────────────────────────────────────────
  it('CERTIFICATES · one per member, with the member’s own name; re-issue and concurrent issue never duplicate', async () => {
    const targets = await MC.memberCertificateTargets(R.team, await reg(R.team) as never, { requireAttendance: false })
    expect(targets!.map(t => t.name)).toEqual(['Asha Lead', 'Bala Member', 'Chen NoEmail'])
    for (const t of targets!) expect((await issueCert(MC.memberCertificateInput(certInput(R.team), t))).created).toBe(true)
    let certs = await certsOf(R.team)
    expect(certs.map(c => [c.memberId, c.attendeeName]).sort()).toEqual([[`${R.team}_m1`, 'Asha Lead'], [`${R.team}_m2`, 'Bala Member'], [`${R.team}_m3`, 'Chen NoEmail']])
    // Re-issue (a job re-run) and two concurrent issues of one member: still one each.
    for (const t of targets!) expect((await issueCert(MC.memberCertificateInput(certInput(R.team), t))).created).toBe(false)
    await Promise.allSettled([issueCert(MC.memberCertificateInput(certInput(R.team), targets![1])), issueCert(MC.memberCertificateInput(certInput(R.team), targets![1]))])
    certs = await certsOf(R.team)
    expect(certs).toHaveLength(3)
    expect(((await db.doc(`eventServiceAllowances/${D}`).get()).data()!.certificates as Json).consumed).toBe(3)
    // The automatic WhatsApp never fires for a member certificate (no verified phone) — except member 1's own: the
    // lead IS the booking holder and the booking's phone is theirs (final-audit H3).
    expect(h.waCerts.filter(id => certs.some(c => c.certificateId === id)))
      .toEqual(certs.filter(c => c.memberId === `${R.team}_m1`).map(c => c.certificateId))
  }, T)

  it('CERTIFICATE ELIGIBILITY · attendance is the member’s own; a refunded booking gets none', async () => {
    await db.doc(`registrationMembers/${R.bTeam}_m2`).update({ checkin: { state: 'checked_in', at: new Date(), by: OWNER } })
    const attended = await MC.memberCertificateTargets(R.bTeam, await reg(R.bTeam) as never, { requireAttendance: true })
    expect(attended!.map(t => t.memberId)).toEqual([`${R.bTeam}_m2`])
    const refunded = await MC.memberCertificateTargets(R.refunded, await reg(R.refunded) as never, { requireAttendance: false })
    await expect(issueCert(MC.memberCertificateInput(certInput(R.refunded), refunded![0]))).rejects.toBeInstanceOf(C.CertificateIneligibleError)
    expect(await certsOf(R.refunded)).toHaveLength(0)
  }, T)

  it('INDIVIDUAL CERTIFICATES unchanged · booking-level claim id and lookup; member certificates never answer a booking lookup', async () => {
    const r = await issueCert(certInput(R.solo))
    expect(r.created).toBe(true)
    expect(r.certificate).not.toHaveProperty('memberId')
    expect((await C.findCertificate(D, R.solo, 'participation'))!.certificateId).toBe(r.certificate.certificateId)
    expect(h.waCerts).toContain(r.certificate.certificateId)   // the individual WhatsApp path is unchanged
    expect(await C.findCertificate(D, R.team, 'participation')).toBeNull()
    expect((await C.findCertificate(D, R.team, 'participation', `${R.team}_m2`))!.attendeeName).toBe('Bala Member')
  }, T)

  it('CERTIFICATE EMAIL · a member’s certificate goes only to a verified + consented address', async () => {
    const { emailCertificate } = await import('@/lib/certificates/email')
    // No email at all (Chen): nothing to send.
    const m3 = (await C.findCertificate(D, R.team, 'participation', `${R.team}_m3`))!
    expect(await emailCertificate(m3)).toMatchObject({ success: false, error: 'No recipient email' })
    // An email the leader typed, never verified or consented (Boris): withheld, certificate untouched.
    const targets = await MC.memberCertificateTargets(R.bTeam, await reg(R.bTeam) as never, { requireAttendance: false })
    const bIn = { ...certInput(R.bTeam), eventSlug: EV }
    const boris = (await issueCert(MC.memberCertificateInput(bIn, targets!.find(t => t.memberId === `${R.bTeam}_m2`)!))).certificate
    h.sent.length = 0
    expect(await emailCertificate(boris)).toMatchObject({ skipped: true, reason: 'member_contact_unverified' })
    expect(h.sent).toHaveLength(0)
    expect((await db.doc(`certificates/${boris.certificateId}`).get()).data()).toMatchObject({ emailStatus: null })
    // Bala verified + consented (earlier in this suite): not withheld.
    const m2 = (await C.findCertificate(D, R.team, 'participation', `${R.team}_m2`))!
    expect((await emailCertificate(m2)).reason).not.toBe('member_contact_unverified')
    // The member's email changes: the consent no longer applies — withheld again.
    await db.doc(`registrationMembers/${R.team}_m2`).update({ email: `changed.${P}@test.dev` })
    expect(await emailCertificate(m2, { force: true })).toMatchObject({ skipped: true, reason: 'member_contact_unverified' })
  }, T)

  // ── Flag off ───────────────────────────────────────────────────────────────
  it('FLAG OFF · no member tickets anywhere: PDF 404, portal lists bookings only, lookup by a member code is a miss, certificates booking-level', async () => {
    h.flag = false
    expect((await pdf(R.team, `${R.team}_m2`, signTicketToken(R.team))).status).toBe(404)
    expect(await MT.loadTeamTickets(R.team)).toBeNull()
    const lead = (await AD.listAttendeeTickets(LEAD_EMAIL)).items
    expect(lead[0]).not.toHaveProperty('team')
    expect(await ID.attendeeEmailExists(`boris.${P}@test.dev`)).toBe(false)
    expect((await lookup(EV, { ticketId: (await mem(R.team, 3)).ticketCode as string })).status).toBe(404)
    expect(await MC.memberCertificateTargets(R.team, await reg(R.team) as never, { requireAttendance: false })).toBeNull()
    as(`boris.${P}@test.dev`)
    expect((await emailMe(`${R.bTeam}_m2`)).status).toBe(404)
    h.flag = true
  }, T)
})
