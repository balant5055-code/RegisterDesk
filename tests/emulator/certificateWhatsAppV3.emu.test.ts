// RD-CERT-WA-V4 (file name kept from v3: the flag is still `whatsappCertificateV3`) — the corrected certificate WhatsApp,
// end to end on the Firestore emulator: the REAL delivery route, delivery job, certificate WhatsApp sender, its claim, the
// message allowance and the template registry. Meta is STUBBED (every payload is captured, nothing leaves the machine);
// the flag is set per test. {{5}} is the WORKSPACE's organisation name (users/{uid}.organizationName): the event's
// "Organizer Name" box is set to a PERSON here on purpose and must never appear. No organisation name → the no-org
// template (four variables, no sign-off). {{4}} "Registration ID" is the registration's TICKET ID (ticketCode,
// "RD-XXXXXXXX"): registration documents here have uuid ids, as in production, and the uuid must never be sent.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { NextRequest } from 'next/server'
import { withWaOptIn } from '../helpers/whatsappConsentFixture'
import { PNG, layoutOf, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `cwv3${process.pid}`
const UID = `${P}-org`
/** A unique, real-shaped RegisterDesk ticket code per (event, person) for this run: "RD-" + 8 of the generator's characters. */
const CH = 'ACDEFGHJKLMNPQRTUVWXYZ2346789'
const ticketCodeFor = (k: number, i: number) => 'RD-' + [process.pid, k, i, k * 7 + i, process.pid >> 5, k + 3, i + 5, process.pid >> 10].map(n => CH[Math.abs(n) % CH.length]).join('')

type Sent = { to: string; templateName: string; languageCode: string; bodyParameters: { type: string; text: string }[]; callbackData?: string }
const h = vi.hoisted(() => ({
  wa: [] as Sent[], mail: 0, seq: 0,
  v3: true as boolean | 'throw',
  waResult: (() => ({})) as (m: { to: string }) => Record<string, unknown>,
  objects: new Map<string, Uint8Array>(),
}))

vi.mock('@/lib/config/resolveFeatureFlags', async orig => {
  const real = await orig<typeof import('@/lib/config/resolveFeatureFlags')>()
  return { ...real, getFeatureFlags: async () => {
    if (h.v3 === 'throw') throw new Error('configuration unreadable')
    return { ...(await real.getFeatureFlags()), whatsappCertificateV3: h.v3 }
  } }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, email: { ...c.email, enabled: true }, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  isMetaConfigured: () => true,
  getMetaProvider: async () => ({ sendTemplate: async (m: Sent) => { h.wa.push(m); return { success: true, messageId: `wamid.${P}.${++h.seq}`, ...h.waResult(m) } } }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async () => { h.mail++; return { success: true, messageId: `ses-${P}-${++h.seq}` } } },
}))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return { ...actual, storage: {
    upload: async (i: { type: never; eventSlug: string; id: string; body: Uint8Array }) => {
      const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id } as never)
      h.objects.set(path, i.body); return { metadata: { path, size: i.body.byteLength } }
    },
    download: async (k: string) => { const b = h.objects.get(k); if (!b) throw new Error('missing object'); return { body: b, mimeType: 'application/pdf', size: b.byteLength } },
    exists: async (k: string) => h.objects.has(k),
    delete: async (k: string) => { h.objects.delete(k) },
    generateSignedUrl: async (i: { path: string }) => `https://signed.test/${i.path}`,
  } }
})
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: UID, callerUid: UID, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({ ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null, isModerated: async () => false }))
vi.mock('@/lib/rateLimit', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit/policies')>()), rateLimitedResponse: () => null }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

describeEmu('certificate_ready_v4 · certificate WhatsApp delivery (real Firestore, stubbed Meta)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let delivery: { POST: Handler }
  let processRoute: Handler
  let jobsRoute: Handler
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let phoneKey: typeof import('@/lib/whatsapp/broadcastConsent').whatsappPhoneKey
  let appUrl: string
  const trees = new Set<string>()
  let n = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: unknown) => {
    const res = await handler(new NextRequest('http://localhost/x', {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }

  const ORG = 'Chennai Runners Foundation'
  const PERSON = 'Ravi Organiser'              // the event's free-text "Organizer Name" box: a person — never sent
  /** The workspace's organisation name (users/{UID}.organizationName); null = the field is absent. */
  const workspace = async (organizationName: string | null) =>
    db.doc(`users/${UID}`).set({ uid: UID, name: 'Ravi Kumar', role: 'organizer', ...(organizationName === null ? {} : { organizationName }) })
  /** An event with one issued certificate per person. `organizer` is the event's public "Organizer Name" box. */
  async function event(people: { name?: string; phone?: string; code?: string | null }[], o: { organizer?: string | null } = {}) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    const organizer = o.organizer === null ? {} : { organizer: { name: o.organizer ?? PERSON } }
    const shared = { eventDetails: { info: { name: 'Bay Marathon 2026' }, seo: { urlSlug: slug }, ...organizer }, pricing: { whatsappEnabled: true }, lifecycleStatus: 'published', status: 'published' }
    for (const t of [`events/${slug}`, `users/${UID}/eventDrafts/${d}`, `eventServiceAllowances/${d}`, `certificateSettings/${d}`, `certificateDeliveryLocks/${d}`]) trees.add(t)
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, ...shared })
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: 50, consumed: 0, onExhausted: 'block' }, certificates: { purchased: 50, consumed: people.length, onExhausted: 'block' } })
    const certs: string[] = [], regs: string[] = [], phones: string[] = [], codes: string[] = []
    for (const [i, p] of people.entries()) {
      const r = randomUUID(), c = `CERT-${P}-${k}-${i}`, phone = p.phone ?? `+9196${String(k * 100 + i).padStart(8, '0')}`
      const code = p.code === undefined ? ticketCodeFor(k, i) : p.code          // a real-shaped RD-XXXXXXXX code
      regs.push(r); certs.push(c); phones.push(phone); codes.push(code ?? '')
      trees.add(`registrations/${r}`); trees.add(`certificates/${c}`)
      const name = p.name ?? `Person ${i}`
      await db.doc(`registrations/${r}`).set(withWaOptIn({
        id: r, organizerUid: UID, eventSlug: slug, eventName: 'Bay Marathon 2026', status: 'confirmed', paymentStatus: 'paid', checkedIn: true, ...(code === null ? {} : { ticketCode: code }),
        attendee: { name, email: `p${k}-${i}@rd.test`, phone },
      }))
      await db.doc(`certificates/${c}`).set({
        certificateId: c, eventId: d, eventSlug: slug, eventName: 'Bay Marathon 2026', organizerUid: UID, registrationId: r, memberId: null,
        attendeeName: name, attendeeEmail: `p${k}-${i}@rd.test`, certificateType: 'participation', status: 'generated',
        verificationToken: 'b'.repeat(64), fileKey: `events/${slug}/certificates/${c}.pdf`, generatedAt: Timestamp.fromMillis(Date.now() - (100 - i) * 1000),
        emailStatus: null, whatsappStatus: null, data: { ticketCode: code ?? '' }, downloadCount: 0, schemaVersion: 1,
      })
    }
    return { d, slug, certs, regs, phones, codes }
  }
  /** Every value sent, joined: must never contain a registration's document id. */
  const noDocIds = (e: { regs: string[] }) => { for (const m of h.wa) for (const r of e.regs) expect(texts(m).join(' | ')).not.toContain(r) }
  const scopeAll = { scope: { kind: 'all' }, channels: { email: false, whatsapp: true } }
  let keyN = 0
  const deliver = async (d: string, body: Body = scopeAll) => {
    const plan = (await call(delivery.POST, { eventId: d }, body)).body.plan as { email: { toSend: number }; whatsapp: { toSend: number; retries?: number } }
    const r = await call(delivery.POST, { eventId: d }, { ...body, confirm: { email: plan.email.toSend, whatsapp: plan.whatsapp.toSend }, requestKey: `${P}-key-${++keyN}-padding` })
    expect(r.status, JSON.stringify(r.body)).toBe(202)
    const jobId = (r.body.job as { jobId: string }).jobId
    for (let i = 0; i < 30; i++) {
      const p = await call(processRoute, { eventId: d, jobId }, {})
      if ((p.body.result as { done?: boolean }).done) return { plan, job: p.body.job as Body & { results: Record<string, number> } }
    }
    throw new Error('delivery did not finish')
  }
  const cert = async (id: string) => (await db.doc(`certificates/${id}`).get()).data() as Body
  const texts = (m: Sent) => m.bodyParameters.map(p => p.text)
  const centerUrl = (slug: string) => `${appUrl}/events/${slug}/certificates`

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    const E = '@/app/api/organizer/events/[eventId]/certificates'
    delivery     = await import(`${E}/delivery/route`) as never
    processRoute = (await import(`${E}/email-jobs/[jobId]/process/route`)).POST as never
    jobsRoute    = (await import(`${E}/jobs/route`)).POST as never
    jobsLib      = await import('@/lib/certificates/jobs')
    phoneKey     = (await import('@/lib/whatsapp/broadcastConsent')).whatsappPhoneKey
    appUrl       = (await import('@/lib/email/appUrl')).getEmailAppUrl()
  }, T)
  beforeEach(async () => { h.wa = []; h.mail = 0; h.v3 = true; h.waResult = () => ({}); await workspace(ORG) })
  afterAll(async () => {
    const extra = await Promise.all(['certificateEmailJobs', 'certificateDeliveryTargets', 'teamAuditLogs', 'certificateJobs', 'certificateTemplates',
      'certificateTemplateVersions', 'certificateHistory', 'certificateClaims', 'certificateGenerationLocks', 'certificates', 'registrations']
      .map(c => db.collection(c).where('organizerUid', '==', UID).get()))
    await Promise.all([...[...trees].map(t => db.recursiveDelete(db.doc(t))), ...extra.flatMap(s => s.docs).map(x => db.recursiveDelete(x.ref))])
    for (const x of (await db.collection('events').where('uid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    await db.recursiveDelete(db.doc(`users/${UID}`))
  }, T)

  it('1–5 · bulk delivery: one certificate_ready_v4 message each, en, five variables in order, signed with the ORGANISATION', async () => {
    const e = await event([{ name: 'Asha Raman' }, { name: 'Vikram Iyer' }, { name: 'Meena K' }])
    const { job } = await deliver(e.d)
    expect(job.results).toMatchObject({ whatsapp_sent: 3 })
    expect(h.wa).toHaveLength(3)
    for (const [i, code] of e.codes.entries()) {
      const m = h.wa.find(x => x.to === e.phones[i].replace(/^\+/, '') || x.to === e.phones[i] || x.to.endsWith(e.phones[i].slice(-10)))!
      expect(m, `message for person ${i}`).toBeDefined()
      expect([m.templateName, m.languageCode]).toEqual(['certificate_ready_v4', 'en'])
      expect(m.bodyParameters.every(p => p.type === 'text')).toBe(true)
      expect(texts(m)).toEqual([['Asha Raman', 'Vikram Iyer', 'Meena K'][i], 'Bay Marathon 2026', centerUrl(e.slug), code, ORG])
      expect(code).toMatch(/^RD-[A-Z0-9]{8}$/)
      expect(texts(m).join(' ')).not.toContain('b'.repeat(64))                 // never the permanent download key
      expect(texts(m).join(' ')).not.toMatch(/Ravi/)                           // neither the event's organiser box nor the account holder
      expect((await cert(e.certs[i])).whatsappStatus).toBe('sent')
    }
    noDocIds(e)
    expect(h.mail).toBe(0)
  }, T)

  it('4 · single delivery: exactly that certificate, with its own registration ID', async () => {
    const e = await event([{ name: 'One' }, { name: 'Two' }])
    await deliver(e.d, { scope: { kind: 'ids', ids: [e.certs[1]] }, channels: { email: false, whatsapp: true } })
    expect(h.wa).toHaveLength(1)
    expect(texts(h.wa[0])).toEqual(['Two', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[1], ORG])   // THAT certificate's own registration
    expect(texts(h.wa[0])).not.toContain(e.codes[0])
    noDocIds(e)
    expect([(await cert(e.certs[0])).whatsappStatus ?? null, (await cert(e.certs[1])).whatsappStatus]).toEqual([null, 'sent'])
  }, T)

  it('6 · delivering again sends nothing more: no duplicate messages', async () => {
    const e = await event([{}, {}])
    await deliver(e.d)
    expect(h.wa).toHaveLength(2)
    const again = (await call(delivery.POST, { eventId: e.d }, scopeAll)).body.plan as { whatsapp: { toSend: number; alreadySent?: number } }
    expect(again.whatsapp.toSend).toBe(0)
    expect(h.wa).toHaveLength(2)
  }, T)

  it('7 · a definite Meta refusal is recorded as failed, nothing charged twice; the retry sends v4 exactly once', async () => {
    const e = await event([{ name: 'Ok' }, { name: 'Refused' }])
    const refused = e.phones[1].slice(-10)
    h.waResult = m => (m.to.endsWith(refused) ? { success: false, error: 'Invalid parameter', httpStatus: 400, code: 132000 } : {})
    const first = await deliver(e.d)
    expect(first.job.results).toMatchObject({ whatsapp_sent: 1, whatsapp_failed: 1 })
    expect((await cert(e.certs[1])).whatsappStatus).toBe('failed')
    const usedAfterFailure = (await db.doc(`eventServiceAllowances/${e.d}`).get()).get('whatsapp.consumed')
    expect(usedAfterFailure).toBe(1)                                             // the refused one handed its unit back

    h.waResult = () => ({}); h.wa = []
    const retry = await deliver(e.d)
    expect(retry.plan.whatsapp.toSend).toBe(1)
    expect(h.wa).toHaveLength(1)
    expect([h.wa[0].templateName, ...texts(h.wa[0])]).toEqual(['certificate_ready_v4', 'Refused', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[1], ORG])
    noDocIds(e)
    expect((await cert(e.certs[1])).whatsappStatus).toBe('sent')
    expect((await db.doc(`eventServiceAllowances/${e.d}`).get()).get('whatsapp.consumed')).toBe(2)
  }, T)

  it('8 · a number that replied STOP gets no certificate WhatsApp (v4 on)', async () => {
    const e = await event([{}, {}])
    const key = phoneKey(e.phones[0])!
    trees.add(`whatsappBroadcastOptOuts/${key}`)
    await db.doc(`whatsappBroadcastOptOuts/${key}`).set({ state: 'opted_out', changedAtMs: Date.now(), keyword: 'STOP', source: 'inbound_keyword' })
    await deliver(e.d)
    expect(h.wa).toHaveLength(1)
    expect(h.wa[0].to.endsWith(e.phones[1].slice(-10))).toBe(true)
    expect((await cert(e.certs[0])).whatsappStatus ?? null).not.toBe('sent')
  }, T)

  it('no organisation name → certificate_ready_v4_no_org: four variables, no sign-off, never the person (absent, blank or spaces)', async () => {
    for (const org of [null, '', '   \n ']) {
      await workspace(org); h.wa = []
      const e = await event([{ name: 'Asha Raman' }])                         // the event's organiser box still says PERSON
      await deliver(e.d)
      expect(h.wa).toHaveLength(1)
      expect([h.wa[0].templateName, h.wa[0].languageCode]).toEqual(['certificate_ready_v4_no_org', 'en'])
      expect(texts(h.wa[0])).toEqual(['Asha Raman', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[0]])
      noDocIds(e)
      expect(texts(h.wa[0]).join(' ')).not.toMatch(/Ravi|organiser|organizer/i)
      expect((await cert(e.certs[0])).whatsappStatus).toBe('sent')
    }
  }, T)

  it('a missing attendee name falls back safely; line breaks and runs of spaces are tidied (organisation too)', async () => {
    await workspace('  Chennai\n Runners    Foundation ')
    const e = await event([{ name: '   ' }, { name: 'Ravi\n\tKumar     S' }], { organizer: null })
    await deliver(e.d)
    expect(h.wa).toHaveLength(2)
    const byName = new Map(h.wa.map(m => [texts(m)[0], texts(m)]))
    expect(byName.get('Participant')).toEqual(['Participant', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[0], ORG])
    expect(byName.get('Ravi Kumar S')).toEqual(['Ravi Kumar S', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[1], ORG])
    noDocIds(e)
    for (const m of h.wa) for (const t of texts(m)) expect(t).not.toMatch(/[\n\t]| {2,}/)
  }, T)

  it('{{4}} · a registration with no RD ticket code (missing, or a uuid stored as the code): nothing sent, unit back, retryable', async () => {
    const e = await event([{ name: 'Has code' }, { name: 'No code', code: null }, { name: 'Uuid code', code: randomUUID() }])
    const { job } = await deliver(e.d)
    expect(h.wa).toHaveLength(1)                                              // only the registration with a real ticket ID
    expect(texts(h.wa[0])).toEqual(['Has code', 'Bay Marathon 2026', centerUrl(e.slug), e.codes[0], ORG])
    noDocIds(e)
    expect(job.results).toMatchObject({ whatsapp_sent: 1, whatsapp_failed: 2 })
    expect([(await cert(e.certs[1])).whatsappStatus, (await cert(e.certs[2])).whatsappStatus]).toEqual(['failed', 'failed'])
    expect((await db.doc(`eventServiceAllowances/${e.d}`).get()).get('whatsapp.consumed')).toBe(1)   // the refused ones were not charged
  }, T)

  it('fallback · flag off, or the configuration unreadable: certificate_ready_v2 with its three variables, exactly as before', async () => {
    for (const v3 of [false, 'throw'] as const) {
      h.v3 = v3; h.wa = []
      const e = await event([{ name: 'Fallback' }])
      await deliver(e.d)
      expect(h.wa).toHaveLength(1)
      expect([h.wa[0].templateName, h.wa[0].languageCode, ...texts(h.wa[0])]).toEqual(['certificate_ready_v2', 'en', 'Fallback', 'Bay Marathon 2026', centerUrl(e.slug)])
    }
  }, T)

  it('9 · generating certificates (v4 on) sends no WhatsApp and no email', async () => {
    const e = await event([])
    const tpl = `${P}-tpl`, tplKey = `events/${e.d}/certificates/templates/${tpl}.png`
    h.objects.set(tplKey, PNG)
    trees.add(`certificateTemplates/${tpl}`)
    await db.doc(`certificateTemplates/${tpl}`).set({
      templateId: tpl, eventId: e.d, organizerUid: UID, createdBy: UID, isActive: true, name: 'Main', templateType: 'png', fileKey: tplKey,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, layout: layoutOf(textEl('name', '{{participantName}}')), schemaVersion: 1,
    })
    for (let i = 0; i < 3; i++) {
      const r = `${P}-gen-${i}`
      trees.add(`registrations/${r}`)
      await db.doc(`registrations/${r}`).set(withWaOptIn({
        id: r, organizerUid: UID, eventSlug: e.slug, eventName: 'Bay Marathon 2026', status: 'confirmed', paymentStatus: 'paid', checkedIn: true, ticketCode: `G${i}`,
        attendee: { name: `Gen ${i}`, email: `g${i}@rd.test`, phone: `+91955500000${i}` },
      }))
    }
    await db.doc(`eventServiceAllowances/${e.d}`).set({ certificates: { purchased: 3, consumed: 0 } }, { merge: true })
    const job = await call(jobsRoute, { eventId: e.d }, { scope: 'all', certificateType: 'participation' })
    expect(job.status, JSON.stringify(job.body)).toBe(201)
    const ctx = await jobsLib.loadEventContext(UID, e.d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 20; i++) if ((await jobsLib.processJobChunk((job.body.job as { jobId: string }).jobId, ctx.ctx)).done) break
    const made = await db.collection('certificates').where('eventId', '==', e.d).get()
    expect(made.size).toBe(3)
    expect([h.wa.length, h.mail]).toEqual([0, 0])
  }, T)
})
