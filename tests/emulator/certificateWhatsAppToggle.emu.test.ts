// The one-time "Send certificate WhatsApp notification" choice, end to end on the Firestore emulator: the REAL issue,
// job and process routes, the cron driver, the generation engine, the WhatsApp sender, the saved preferences and the
// message credits. Meta, email, PDF rendering and file storage are STUBBED: nothing leaves the machine.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { withWaOptIn } from '../helpers/whatsappConsentFixture'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const P = `cwt${process.pid}`
const UID = `${P}-org`

const h = vi.hoisted(() => { process.env.CRON_SECRET = 'emulator-only'; return { sends: [] as { to: string; templateName: string }[], emails: 0, uploads: [] as string[], platform: true, seq: 0, caller: '' } })

vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, whatsapp: { ...c.whatsapp, enabled: h.platform } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  getMetaProvider: async () => ({ sendTemplate: async (m: { to: string; templateName: string }) => { h.sends.push(m); return { success: true, messageId: `wamid.${P}.${++h.seq}` } } }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async () => { h.emails++; return { success: true, messageId: 'stub' } } },
}))
vi.mock('@/lib/certificates/render', () => ({ renderCertificatePdf: async () => new Uint8Array([37, 80, 68, 70]) }))
vi.mock('@/lib/certificates/templateAsset', async orig => ({ ...(await orig<object>()), loadTemplateBytes: async () => new Uint8Array([1]) }))
vi.mock('@/lib/certificates/artifact', () => ({
  uploadCertificateArtifact: async (slug: string, id: string) => { const fileKey = `events/${slug}/certificates/${id}.pdf`; h.uploads.push(fileKey); return { fileKey, fileSize: 4 } },
  deleteCertificateArtifact: async () => {},
}))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCertificate: () => {} }))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.caller ? { uid: h.caller, email: `${h.caller}@rd.test` } : null),
}))

const LAYOUT = { version: 1, canvas: { width: 800, height: 600 }, elements: [{ id: 't1', type: 'text', content: '{{participantName}}', zIndex: 1, x: 0.1, y: 0.4, fontFamily: 'helvetica', fontSizeFrac: 0.05, weight: 'normal', color: '#111', align: 'center' }] }
const INBOUND = (phone: string) => ({ wamid: `wamid.${P}.stop`, from: phone.replace('+', ''), type: 'text', text: 'STOP', metaTimestampMs: Date.now() })
type Action = 'all' | 'checked_in' | 'selected' | 'single'
const ACTIONS: Action[] = ['all', 'checked_in', 'selected', 'single']

describeEmu('certificate WhatsApp toggle: real routes, stubbed Meta', () => {
  let db: import('firebase-admin/firestore').Firestore
  let issue: typeof import('@/app/api/organizer/events/[eventId]/certificates/issue/route')
  let jobs: typeof import('@/app/api/organizer/events/[eventId]/certificates/jobs/route')
  let step: typeof import('@/app/api/organizer/events/[eventId]/certificates/jobs/[jobId]/process/route')
  let cron: { GET: (r: NextRequest) => Promise<Response> }
  const trees = new Set<string>(), drafts = new Set<string>()
  let n = 0

  async function event(o: { off?: string[]; eventWhatsApp?: boolean; credits?: number } = {}) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    drafts.add(d)
    for (const t of [`events/${slug}`, `eventServiceAllowances/${d}`, `users/${UID}/eventDrafts/${d}`, `certificateTemplates/${P}-t${k}`]) trees.add(t)
    const shared = {
      eventDetails: { info: { name: 'Sample Event' }, seo: { urlSlug: slug }, schedule: { startDate: '2099-12-31' } },
      pricing: { whatsappEnabled: o.eventWhatsApp ?? true, passes: [{ id: 'p1', name: 'Entry', price: 0, unlimited: true, status: 'active' }] },
      ...(o.off ? { whatsappNotifications: { version: 1, categories: Object.fromEntries(o.off.map(c => [c, false])) } } : {}),
      lifecycleStatus: 'published', status: 'published',
    }
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, totalCapacity: 500, ...shared })
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, eventType: 'sports', publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, whatsapp: { purchased: o.credits ?? 20, consumed: 0, onExhausted: 'block' }, certificates: { purchased: 50, consumed: 0, onExhausted: 'block' } })
    await db.doc(`certificateTemplates/${P}-t${k}`).set({ templateId: `${P}-t${k}`, eventId: d, organizerUid: UID, isActive: true, name: 'T', templateType: 'image', dimensions: { width: 800, height: 600 }, layout: LAYOUT })
    const ids: string[] = []
    for (let i = 0; i < 2; i++) ids.push(await attendee(slug))
    return { d, slug, ids }
  }
  async function attendee(slug: string, phone?: string) {
    const id = `${P}-r${++n}`
    trees.add(`registrations/${id}`)
    await db.doc(`registrations/${id}`).set(withWaOptIn({
      id, eventSlug: slug, passId: 'p1', passName: 'Entry', eventName: 'Sample Event', organizerUid: UID, status: 'confirmed', checkedIn: true,
      paymentStatus: 'not_required', amount: 0, ticketCode: `RD${n}`, attendee: { name: 'Test Attendee', email: `a${n}@rd.test`, phone: phone ?? `+9198${String(n).padStart(8, '0')}` },
    }))
    return id
  }
  const request = (body?: unknown, headers: Record<string, string> = {}) =>
    new NextRequest('http://localhost/api/x', { method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const runJob = async (d: string, jobId: string) => {
    for (let i = 0; i < 20; i++) {
      const r = await (await step.POST(request({}), { params: Promise.resolve({ eventId: d, jobId }) })).json() as { result: { done: boolean } }
      if (r.result.done) return
    }
    throw new Error('job did not finish')
  }
  const enqueue = async (d: string, body: unknown) => {
    const r = await jobs.POST(request(body), { params: Promise.resolve({ eventId: d }) })
    expect(r.status).toBe(201)
    return (await r.json() as { job: { jobId: string } }).job.jobId
  }
  /** Exactly what the popup sends for each action. `send` undefined ⇒ the field is left out. */
  async function generate(action: Action, e: { d: string; ids: string[] }, send?: unknown) {
    const choice = send === undefined ? {} : { sendWhatsApp: send }
    if (action === 'single') {
      const r = await issue.POST(request({ registrationId: e.ids[0], certificateType: 'participation', ...choice }), { params: Promise.resolve({ eventId: e.d }) })
      expect([200, 201]).toContain(r.status)
      return
    }
    await runJob(e.d, await enqueue(e.d, { scope: action, certificateType: 'participation', registrationIds: action === 'selected' ? e.ids : null, ...choice }))
  }
  const certs = async (d: string) => (await db.collection('certificates').where('eventId', '==', d).get()).size
  const used = async (d: string) => { const a = (await db.doc(`eventServiceAllowances/${d}`).get()).data()!; return { whatsapp: a.whatsapp.consumed as number, certificates: a.certificates.consumed as number } }
  const prefsDocs = async (e: { d: string; slug: string }) => JSON.stringify([(await db.doc(`events/${e.slug}`).get()).data(), (await db.doc(`users/${UID}/eventDrafts/${e.d}`).get()).data(), (await db.doc(`users/${UID}`).get()).data()])
  const expected = (a: Action) => (a === 'single' ? 1 : 2)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    issue = await import('@/app/api/organizer/events/[eventId]/certificates/issue/route')
    jobs = await import('@/app/api/organizer/events/[eventId]/certificates/jobs/route')
    step = await import('@/app/api/organizer/events/[eventId]/certificates/jobs/[jobId]/process/route')
    cron = await import('@/app/api/cron/certificate-jobs/route') as unknown as typeof cron
    await db.doc(`users/${UID}`).set({ uid: UID, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { Object.assign(h, { sends: [], emails: 0, uploads: [], platform: true, caller: UID }) })
  afterAll(async () => {
    for (const d of drafts) for (const col of ['certificates', 'certificateClaims', 'certificateJobs']) for (const x of (await db.collection(col).where('eventId', '==', d).get()).docs) await x.ref.delete()
    for (const col of ['communicationUsage', 'emailLogs', 'whatsappHolds', 'walletTransactions']) for (const x of (await db.collection(col).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    for (const p of [...trees, `users/${UID}`]) await db.recursiveDelete(db.doc(p)).catch(() => null)
  }, T)

  describe.each(ACTIONS)('%s', action => {
    it.each([['OFF', false], ['left out', undefined], ['not a real true', 'true']] as const)('%s ⇒ certificates are made and stored, no message, no credit, no email', async (_name, send) => {
      const e = await event()
      await generate(action, e, send)
      expect([await certs(e.d), h.uploads.length]).toEqual([expected(action), expected(action)])
      expect([h.sends.length, h.emails, await used(e.d)]).toEqual([0, 0, { whatsapp: 0, certificates: expected(action) }])
    }, T)
    it('ON ⇒ one message per new certificate; generating again, either way, sends nothing more', async () => {
      const e = await event()
      const before = await prefsDocs(e)
      await generate(action, e, true)
      expect([await certs(e.d), h.sends.length, h.emails]).toEqual([expected(action), expected(action), 0])
      expect(h.sends.every(m => m.templateName === 'certificate_ready_v2')).toBe(true)
      expect(new Set(h.sends.map(m => m.to)).size).toBe(expected(action))
      await generate(action, e, true); await generate(action, e, false)
      expect([h.sends.length, await used(e.d)]).toEqual([expected(action), { whatsapp: expected(action), certificates: expected(action) }])
      expect(await prefsDocs(e)).toBe(before)                                   // no event, draft or account setting written
    }, T)
    it.each([
      ['the event’s certificate messages are off', { off: ['certificateReady'] }, true],
      ['the event’s WhatsApp is off',              { eventWhatsApp: false },      true],
      ['the platform’s WhatsApp is off',           {},                            false],
      ['no message balance is left',               { credits: 0 },                true],
    ] as const)('ON, but %s ⇒ no message; the certificates are still made', async (_name, o, platform) => {
      h.platform = platform
      const e = await event({ ...o, off: 'off' in o ? [...o.off] : undefined })
      await generate(action, e, true)
      expect([await certs(e.d), h.sends.length, (await used(e.d)).whatsapp]).toEqual([expected(action), 0, 0])
    }, T)
  })

  it('ON ⇒ an attendee who sent STOP gets a certificate and no message', async () => {
    const e = await event()
    const { applyInboundOptCommands, whatsappPhoneKey, WHATSAPP_OPT_OUTS } = await import('@/lib/whatsapp/broadcastConsent')
    const phone = (await db.doc(`registrations/${e.ids[0]}`).get()).data()!.attendee.phone as string
    trees.add(`${WHATSAPP_OPT_OUTS}/${whatsappPhoneKey(phone)}`)
    expect((await applyInboundOptCommands([INBOUND(phone)])).applied).toBe(1)
    await generate('all', e, true)
    expect([await certs(e.d), h.sends.length]).toEqual([2, 1])
  }, T)

  it('repeated and concurrent confirmations: one certificate and one message each', async () => {
    const e = await event()
    await Promise.allSettled([1, 2, 3].map(() => issue.POST(request({ registrationId: e.ids[0], sendWhatsApp: true }), { params: Promise.resolve({ eventId: e.d }) })))
    const [a, b] = [await enqueue(e.d, { scope: 'all', sendWhatsApp: true }), await enqueue(e.d, { scope: 'all', sendWhatsApp: true })]
    await Promise.all([runJob(e.d, a), runJob(e.d, b)])
    expect([await certs(e.d), h.sends.length, await used(e.d)]).toEqual([2, 2, { whatsapp: 2, certificates: 2 }])
  }, T)

  it.each([[true, 2], [false, 0]] as const)('the tab is closed: the cron finishes the job with the choice made (%s)', async (send, messages) => {
    const e = await event()
    const jobId = await enqueue(e.d, { scope: 'all', sendWhatsApp: send })
    expect((await cron.GET(request(undefined, { authorization: 'Bearer emulator-only' }))).status).toBe(200)
    expect([(await db.doc(`certificateJobs/${jobId}`).get()).data()?.status, await certs(e.d), h.sends.length]).toEqual(['completed', 2, messages])
  }, T)

  it('the choice belongs to one run: the next run starts off again', async () => {
    const e = await event()
    await generate('all', e, true)
    await attendee(e.slug)
    await generate('all', e)                                                    // a new attendee, nothing chosen
    expect([await certs(e.d), h.sends.length]).toEqual([3, 2])
  }, T)

  it('a job created before this choice existed sends nothing', async () => {
    const e = await event()
    const jobId = await enqueue(e.d, { scope: 'all', sendWhatsApp: true })
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`certificateJobs/${jobId}`).update({ sendWhatsApp: FieldValue.delete() })
    await runJob(e.d, jobId)
    expect([await certs(e.d), h.sends.length]).toEqual([2, 0])
  }, T)
})
