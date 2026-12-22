// CERT-P2 — design versions, safe generation and exact results, on REAL Firestore (emulator). Object storage is in memory;
// nothing is emailed or messaged (generation never emails, and no run here asks for WhatsApp).

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, hexOf, imageEl, layoutOf, pageContent, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const UID = `cts-org-${process.pid}`

const h = vi.hoisted(() => ({ reserveFails: 0, objects: new Map<string, Uint8Array>(), urls: new Map<string, Uint8Array>(), onUpload: null as null | ((n: number) => Promise<void>), uploads: 0 }))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload: async (i: { type: never; eventSlug: string; id: string; scopeId?: string; body: Uint8Array }) => {
        await h.onUpload?.(++h.uploads)
        const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id, ...(i.scopeId ? { scopeId: i.scopeId } : {}) } as never)
        h.objects.set(path, i.body)
        return { metadata: { path, size: i.body.byteLength } }
      },
      download: async (k: string) => { const b = h.objects.get(k); if (!b) throw new Error('missing object'); return { body: b, mimeType: 'application/pdf', size: b.byteLength } },
      exists: async (k: string) => h.objects.has(k),
      delete: async (k: string) => { h.objects.delete(k) },
      generateSignedUrl: async (i: { path: string }) => `https://signed.test/${i.path}`,
    },
  }
})
vi.mock('@/lib/certificates/urlGuard', async orig => ({
  ...(await orig<typeof import('@/lib/certificates/urlGuard')>()),
  safeFetchBytes: async (u: string) => { const b = h.urls.get(u); if (!b) throw new Error('missing url'); return b },
}))
vi.mock('@/lib/licensing/serviceAllowanceLedger', async orig => {
  const real = await orig<typeof import('@/lib/licensing/serviceAllowanceLedger')>()
  return { ...real, reserveServiceUnits: async (a: Parameters<typeof real.reserveServiceUnits>[0]) => {
    if (h.reserveFails > 0) { h.reserveFails--; throw new Error('10 ABORTED: too much contention') }
    return real.reserveServiceUnits(a)
  } }
})
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: UID, callerUid: UID, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({
  ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null,
}))
vi.mock('@/lib/rateLimit', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }),
}))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

describeEmu('CERT-P2 · template and generation safety (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let store: typeof import('@/lib/certificates/firestore')
  let gen: typeof import('@/lib/certificates/generate')
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let routes: Record<'jobs' | 'issue' | 'regenerate' | 'settingsGet' | 'settingsPut' | 'templateDelete', Handler>
  let n = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: Body) => {
    const res = await handler(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }

  const design = (label: string, ...more: object[]) => layoutOf(textEl('label', label, { y: 0.1 }), textEl('name', '{{participantName}}'), ...more)

  async function template(d: string, over: Body = {}) {
    const id = `cts-tpl-${++n}-${process.pid}`
    const key = `events/${d}/certificates/templates/${id}.png`
    h.objects.set(key, PNG)
    await db.doc(`certificateTemplates/${id}`).set({
      templateId: id, eventId: d, organizerUid: UID, createdBy: UID, isActive: true, name: `Design ${n}`, templateType: 'png', fileKey: key,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, layout: design('DESIGN A'), schemaVersion: 1, ...over,
    })
    return id
  }
  async function event(names: string[], credits: number, tplOver: Body = {}) {
    const k = ++n, d = `cts-d${k}-${process.pid}`, slug = `cts-ev${k}-${process.pid}`
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ status: 'published', eventDetails: { seo: { urlSlug: slug }, info: { name: 'Safety Run' } } })
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, lifecycleStatus: 'published' })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, certificates: { purchased: credits, consumed: 0, onExhausted: 'block' } })
    const tpl = await template(d, tplOver)
    const ids = names.map((_, i) => `cts-r-${d}-${String(i).padStart(3, '0')}`)
    await Promise.all(names.map((name, i) => db.doc(`registrations/${ids[i]}`).set({ organizerUid: UID, eventSlug: slug, status: 'confirmed', paymentStatus: 'paid', checkedIn: true, attendee: { name, email: `a${i}@rd.test` } })))
    return { d, slug, tpl, ids }
  }
  const people = (count: number) => Array.from({ length: count }, (_, i) => `Asha ${i}`)
  const certsOf = async (d: string) => (await db.collection('certificates').where('eventId', '==', d).get()).docs.map(x => x.data())
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).get('certificates.consumed') as number
  const job = async (id: string) => (await db.doc(`certificateJobs/${id}`).get()).data() as Body & { results: Body; counts: Body; failures?: Body[] }

  async function run(jobId: string, d: string) {
    const ctx = await jobsLib.loadEventContext(UID, d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 20; i++) if ((await jobsLib.processJobChunk(jobId, ctx.ctx)).done) break
    return job(jobId)
  }
  const create = (d: string, body: Body = {}) => call(routes.jobs, { eventId: d }, { scope: 'all', certificateType: 'participation', ...body })
  const start = async (d: string, body: Body = {}) => {
    const r = await create(d, body)
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    return (r.body.job as { jobId: string }).jobId
  }
  const generate = async (d: string, body: Body = {}) => run(await start(d, body), d)
  /**
   * A second run BESIDE a running one, made by the engine directly. The route starts one at a time per event
   * (generationLock), but the engine must stay safe when runs coexist — a job queued before that rule, or the cron.
   */
  const beside = async (jobId: string, over: Body = {}) => {
    const { eventId, organizerUid, createdBy, templateId, templateVersionId, templateVersion, templateName, limitToCredits, certificateType, scope, registrationIds, autoEmail, assignmentFilter, programs, counts } = await job(jobId) as never as Record<string, never>
    const input = { eventId, organizerUid, createdBy, templateId, templateVersionId, templateVersion, templateName, limitToCredits: limitToCredits ?? false, certificateType, scope, registrationIds, autoEmail, assignmentFilter: assignmentFilter ?? null, ...(programs ? { programs } : {}), ...over }
    return (await store.createJob(input as never, (input.registrationIds as unknown as string[] | null)?.length ?? (counts as unknown as { total: number }).total)).jobId
  }
  const drawn = async (fileKey: unknown) => pageContent(h.objects.get(fileKey as string)!)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    store   = await import('@/lib/certificates/firestore')
    gen     = await import('@/lib/certificates/generate')
    jobsLib = await import('@/lib/certificates/jobs')
    routes = {
      jobs:           (await import('@/app/api/organizer/events/[eventId]/certificates/jobs/route')).POST as never,
      issue:          (await import('@/app/api/organizer/events/[eventId]/certificates/issue/route')).POST as never,
      regenerate:     (await import('@/app/api/organizer/events/[eventId]/certificates/regenerate/route')).POST as never,
      settingsGet:    (async (_r, c) => (await import('@/app/api/organizer/events/[eventId]/certificates/settings/route')).GET(new NextRequest('http://localhost/x'), c as never)) as Handler,
      settingsPut:    (await import('@/app/api/organizer/events/[eventId]/certificates/settings/route')).PUT as never,
      templateDelete: (await import('@/app/api/organizer/events/[eventId]/certificates/templates/[templateId]/route')).DELETE as never,
    }
  }, T)
  beforeEach(() => { h.reserveFails = 0; h.onUpload = null; h.uploads = 0 })
  afterAll(async () => {
    for (const c of ['certificates', 'certificateJobs', 'certificateTemplates', 'certificateTemplateVersions', 'eventServiceAllowances', 'registrations', 'certificateGenerationLocks']) {
      for (const x of (await db.collection(c).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    }
    for (const x of (await db.collection('events').where('uid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    await db.recursiveDelete(db.doc(`users/${UID}`))
  }, T)

  // ─── Versions ────────────────────────────────────────────────────────────────────────────────

  it('a job keeps one design: edits before it starts and while it runs change nothing in it', async () => {
    const ev = await event(people(30), 30)
    const jobId = await start(ev.d)
    const pinned = (await job(jobId)).templateVersionId
    expect(pinned).toBeTruthy()
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))                    // before the first chunk
    h.onUpload = async i => { if (i === 10) await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN C')) }   // in the middle
    const done = await run(jobId, ev.d)
    expect(done).toMatchObject({ status: 'completed', results: { created: 30, creditsRemaining: 0 } })
    const certs = await certsOf(ev.d)
    expect(new Set(certs.map(c => c.templateVersionId))).toEqual(new Set([pinned]))
    for (const c of certs) expect(await drawn(c.fileKey)).toContain(hexOf('DESIGN A'))
  }, T)

  it('editing changes no issued certificate; downloads and regeneration use its own design; replacing is explicit', async () => {
    const ev = await event(['Asha Rao'], 1)
    await generate(ev.d)
    const [before] = await certsOf(ev.d)
    const pdf = h.objects.get(before.fileKey)!
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    expect(h.objects.get(before.fileKey)).toBe(pdf)                                            // the stored PDF is untouched

    const rendered = await gen.renderCertificateOnDemand(before.certificateId)                 // personalised / missing-file downloads
    expect(rendered.ok && await pageContent(rendered.bytes)).toContain(hexOf('DESIGN A'))

    expect((await call(routes.regenerate, { eventId: ev.d }, { certificateIds: [before.certificateId] })).body).toMatchObject({ succeeded: 1 })
    const [kept] = await certsOf(ev.d)
    expect(kept.templateVersionId).toBe(before.templateVersionId)
    expect(await drawn(kept.fileKey)).toContain(hexOf('DESIGN A'))

    const replace = (more: Body) => call(routes.regenerate, { eventId: ev.d }, { certificateIds: [before.certificateId], design: 'current', ...more })
    const approvedVersionIds = ((await replace({ preview: true })).body.designs as Body[]).map(x => x.versionId)
    expect((await replace({ approvedVersionIds })).body).toMatchObject({ succeeded: 1 })
    // Another design updates the SAME certificate in place: its ID, token, file key and status stay; its file now has design B.
    const after = await certsOf(ev.d)
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ certificateId: before.certificateId, verificationToken: before.verificationToken, fileKey: before.fileKey, status: 'generated', registrationId: before.registrationId })
    expect(after[0].templateVersionId).not.toBe(before.templateVersionId)
    expect(await drawn(after[0].fileKey)).toContain(hexOf('DESIGN B'))
    expect(await consumed(ev.d)).toBe(1)
  }, T)

  it('every download gives the design the certificate was issued with, after the template has changed', async () => {
    const photo = { ...imageEl('p', ''), source: 'attendeePhoto' }
    const ev = await event(['Asha Rao'], 1, { layout: design('DESIGN A', photo) })
    const photoKey = `events/${ev.slug}/certificates/photos/me.png`
    h.objects.set(photoKey, PNG)
    await generate(ev.d)
    const [c] = await certsOf(ev.d)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B', photo) as never)
    const other = await template(ev.d, { isActive: false, layout: design('DESIGN Z') })
    expect((await put(ev.d, { activeTemplateId: other })).status).toBe(200)                        // another template altogether
    const id = { params: Promise.resolve({ certificateId: c.certificateId }) }
    const at = (token: string) => new NextRequest(`http://localhost/x?token=${token}`)
    const fromUrl = async (res: Response) => drawn(res.headers.get('location')!.replace('https://signed.test/', ''))
    const ok = async (page: Promise<string> | string) => { const p = await page; expect(p).toContain(hexOf('DESIGN A')); expect(p).not.toContain(hexOf('DESIGN B')); expect(p).not.toContain(hexOf('DESIGN Z')) }

    // Standard download: the stored PDF. The attendee portal and the email's certificate page use this address.
    const { GET: file } = await import('@/app/api/certificates/[certificateId]/file/route')
    await ok(fromUrl(await file(at(c.verificationToken), id)))
    const { listAttendeeCertificates } = await import('@/lib/attendee/data')
    const mine = (await listAttendeeCertificates(c.attendeeEmail)).items.find(x => x.certificateId === c.certificateId)!
    expect(mine.downloadUrl).toContain(`/api/certificates/${c.certificateId}/file?token=`)

    // Ticket page and check-in: sent on to that same address.
    await db.doc(`certificateTemplates/${ev.d}`).set({ eventId: ev.d, organizerUid: UID, enabled: true, type: 'participation', title: 'OLD' })
    const { GET: checkin } = await import('@/app/api/certificates/download/[registrationId]/route')
    const sent = await checkin(at(c.verificationToken), { params: Promise.resolve({ registrationId: ev.ids[0] }) })
    expect([sent.status, new URL(sent.headers.get('location') ?? 'http://none/').pathname]).toEqual([307, `/api/certificates/${c.certificateId}/file`])

    // With the attendee's photo: rendered on request.
    await db.doc(`certificates/${c.certificateId}`).update({ attendeePhotoKey: photoKey })
    const { GET: personalized } = await import('@/app/api/certificates/[certificateId]/file/personalized/route')
    const { signPhotoDownloadCapability } = await import('@/lib/certificates/downloadCapability')
    const withPhoto = await personalized(at(signPhotoDownloadCapability(c.certificateId, ev.slug)), id)
    expect(withPhoto.headers.get('location')).toContain('/personalized/')
    await ok(fromUrl(withPhoto))

    // ZIP: the stored file; rendered again if that file is gone — never an older file it replaced.
    const { buildZipShard } = await import('@/lib/certificates/zip')
    const { unzipSync } = await import('fflate')
    const zipped = async (over: Body = {}) => pageContent(Object.values(unzipSync((await buildZipShard([{ ...c, ...over } as never])).zip))[0])
    await ok(zipped())
    h.objects.delete(c.fileKey)
    await ok(zipped())
    const { validateGeneratedCertificateUrl } = await import('@/lib/certificates/urlGuard')
    const { CERT_GENERATED_STORAGE_ROOT } = await import('@/lib/certificates/constants')
    const { renderCertificatePdf } = await import('@/lib/certificates/render')
    const old = `https://firebasestorage.googleapis.com/v0/b/${process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET}/o/${encodeURIComponent(`${CERT_GENERATED_STORAGE_ROOT}/old.pdf`)}?alt=media`
    expect(validateGeneratedCertificateUrl(old).ok).toBe(true)
    h.urls.set(old, await renderCertificatePdf({ templateBytes: PNG, templateType: 'png', dimensions: { width: 800, height: 600, unit: 'px' }, context: { participantName: 'Asha Rao' } as never, verifyUrl: 'https://example.com/v', layout: design('DESIGN B'), assets: new Map() }))
    await ok(zipped({ fileUrl: old }))

    // Regenerated without choosing a new design: still its own.
    expect((await call(routes.regenerate, { eventId: ev.d }, { certificateIds: [c.certificateId] })).body).toMatchObject({ succeeded: 1 })
    await ok(drawn(c.fileKey))
  }, T)

  it('a certificate from before versioning keeps the design it was issued with when the template is first edited', async () => {
    const ev = await event(['Asha Rao'], 1)
    await generate(ev.d)
    const [c] = await certsOf(ev.d)
    const { FieldValue } = await import('firebase-admin/firestore')
    await db.doc(`certificates/${c.certificateId}`).update({ templateVersionId: FieldValue.delete() })
    await db.doc(`certificateTemplates/${ev.tpl}`).update({ baselineVersionId: FieldValue.delete(), versionCount: FieldValue.delete() })
    await db.doc(`certificateTemplateVersions/${c.templateVersionId}`).delete()

    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN C'))
    const r = await gen.renderCertificateOnDemand(c.certificateId)
    expect(r.ok && await pageContent(r.bytes)).toContain(hexOf('DESIGN A'))
    expect((await gen.regenerateCertificate(c.certificateId)).ok).toBe(true)
    expect((await certsOf(ev.d))[0].templateVersionId).toBeTruthy()
  }, T)

  it('an image an issued version uses survives its removal from the template', async () => {
    const url = `https://firebasestorage.googleapis.com/v0/b/b/o/${encodeURIComponent(`certificates/templates/${UID}/x/sig.png`)}?alt=media`
    h.urls.set(url, PNG)
    const ev = await event(['Asha Rao'], 1, { layout: design('DESIGN A', imageEl('s', url, 'signature')) })
    await generate(ev.d)
    const admin = await import('@/lib/firebase/storage/admin')
    const del = vi.spyOn(admin, 'deleteServerFile').mockResolvedValue(undefined as never)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    expect(del).not.toHaveBeenCalled()
    del.mockRestore()
    const r = await gen.renderCertificateOnDemand((await certsOf(ev.d))[0].certificateId)
    expect(r.ok && await pageContent(r.bytes)).toMatch(/\/Image[^\n]* Do/)
  }, T)

  it('a template in use cannot be deleted; an unused one can, with its versions', async () => {
    const ev = await event(['Asha Rao', 'Ravi K'], 5)
    const jobId = await start(ev.d)
    const del = () => call(routes.templateDelete, { eventId: ev.d, templateId: ev.tpl })
    expect(await del()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/being generated/) } })
    await run(jobId, ev.d)
    expect(await del()).toMatchObject({ status: 409, body: { error: expect.stringMatching(/were issued with it/) } })
    for (const c of await certsOf(ev.d)) await db.doc(`certificates/${c.certificateId}`).update({ status: 'revoked' })
    expect((await del()).status).toBe(409)                                                     // revoked ones can be restored

    const spare = await template(ev.d, { isActive: false })
    const { ensureTemplateVersion } = await import('@/lib/certificates/templateVersions')
    const v = await ensureTemplateVersion(spare)
    expect((await call(routes.templateDelete, { eventId: ev.d, templateId: spare })).status).toBe(200)
    expect((await db.doc(`certificateTemplateVersions/${v!.versionId}`).get()).exists).toBe(false)
  }, T)

  // ─── Validation ──────────────────────────────────────────────────────────────────────────────

  it.each<[string, () => Body, RegExp]>([
    ['an unknown variable',       () => ({ layout: layoutOf(textEl('n', '{{participantNmae}}')) }), /participantNmae/],
    ['a signature that is gone',  () => ({ layout: design('A', imageEl('s', 'https://firebasestorage.googleapis.com/v0/b/b/o/gone.png', 'signature')) }), /signature/],
    ['no design',                 () => ({ layout: layoutOf() }), /design/i],
    ['a stored file that is gone', () => ({ fileKey: 'events/x/certificates/templates/gone.png' }), /could not be loaded/],
  ])('%s is refused before any job exists', async (_name, over, message) => {
    const ev = await event(['Asha Rao'], 1, over())
    expect(await create(ev.d)).toMatchObject({ status: 422, body: { error: expect.stringMatching(message) } })
    expect((await db.collection('certificateJobs').where('eventId', '==', ev.d).get()).size).toBe(0)
    expect(await consumed(ev.d)).toBe(0)
  }, T)

  // ─── Results and credits ─────────────────────────────────────────────────────────────────────

  it('10 credits, 10 people: 5 selected, then all ⇒ 5 new, 5 already issued, 5 used, 0 left', async () => {
    const ev = await event(people(10), 10)
    expect((await generate(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(0, 5) })).results).toMatchObject({ created: 5, creditsRemaining: 5 })
    const second = await generate(ev.d)
    expect(second.results).toEqual({ created: 5, alreadyIssued: 5, creditsRemaining: 0 })
    expect(second.counts).toMatchObject({ processed: 10, succeeded: 5, failed: 0 })
    expect(await consumed(ev.d)).toBe(10)
  }, T)

  it('25 people, 10 credits: refused, then as many as the credits allow once confirmed', async () => {
    const ev = await event(people(25), 10)
    expect(await create(ev.d)).toMatchObject({ status: 402, body: { capacity: { available: 10, required: 25 } } })
    expect(await create(ev.d, { scope: 'selected', registrationIds: ev.ids })).toMatchObject({ status: 402 })
    const done = await generate(ev.d, { limitToCredits: true })
    expect(done.results).toEqual({ created: 10, noCredits: 15, creditsRemaining: 0 })
    const { certificateJobOutcome } = await import('@/lib/certificates/jobOutcome')
    expect(certificateJobOutcome(done as never).label).toBe('Generated as many as credits allowed')
    expect(await create(ev.d, { limitToCredits: true })).toMatchObject({ status: 402 })         // nothing left: no empty run
    expect(await certsOf(ev.d)).toHaveLength(10)
  }, T)

  it('Tamil, Hindi and accented names are issued; one that cannot be printed fails alone and its credit returns', async () => {
    const ev = await event(['தமிழ் Kumar', 'பிரியா சர்மா', 'प्रिया शर्मा', 'Łukasz Żak', 'D’Souza', '王小明 Rao'], 6)
    const done = await generate(ev.d)
    expect(done.results).toEqual({ created: 5, failed: 1, creditsReturned: 1, creditsRemaining: 1 })
    expect(done.failures).toEqual([{ registrationId: ev.ids[5], name: '王小明 Rao', reason: expect.stringMatching(/cannot be printed/) }])
    expect(await consumed(ev.d)).toBe(5)
    // Corrected and run again: only that one is made.
    await db.doc(`registrations/${ev.ids[5]}`).update({ 'attendee.name': 'Xiaoming Rao' })
    expect((await generate(ev.d)).results).toEqual({ created: 1, alreadyIssued: 5, creditsRemaining: 0 })
  }, T)

  it('names in every Indian language and Urdu are issued in one run', async () => {
    const names = ['వెంకటేశ్వర్లు Rao', 'ಕೃಷ್ಣಮೂರ್ತಿ', 'ഉണ്ണികൃഷ്ണൻ', 'চট্টোপাধ্যায়', 'ધર્મેન્દ્ર', 'ਗੁਰਪ੍ਰੀਤ ਸਿੰਘ', 'ଲକ୍ଷ୍ମୀପ୍ରିୟା', 'ज्ञानेश्वर कुळकर्णी', 'محمد عمران خان']
    const ev = await event(names, 9)
    expect((await generate(ev.d)).results).toEqual({ created: 9, creditsRemaining: 0 })
    for (const c of await certsOf(ev.d)) expect((await drawn(c.fileKey)).match(/ [cvyql]\n/g)!.length, c.attendeeName).toBeGreaterThan(40)
  }, T)

  it('a storage fault fails the affected certificates, returns their credits, and a rerun completes them', async () => {
    const ev = await event(people(4), 4)
    h.onUpload = async i => { if (i <= 2) throw new Error('storage down') }
    expect((await generate(ev.d)).results).toEqual({ created: 2, failed: 2, creditsReturned: 2, creditsRemaining: 2 })
    h.onUpload = null
    expect((await generate(ev.d)).results).toEqual({ created: 2, alreadyIssued: 2, creditsRemaining: 0 })
    expect(await consumed(ev.d)).toBe(4)
  }, T)

  it('a busy credit ledger: one fault is retried; a lasting one fails cleanly and the next run succeeds at once', async () => {
    const ev = await event(['Asha Rao'], 1)
    h.reserveFails = 2                                                                          // both attempts
    expect((await generate(ev.d)).results).toEqual({ failed: 1, creditsRemaining: 1 })
    h.reserveFails = 1                                                                          // the retry gets through
    expect((await generate(ev.d)).results).toEqual({ created: 1, creditsRemaining: 0 })
    expect(await consumed(ev.d)).toBe(1)
  }, T)

  it('revoked, cancelled, refunded and unknown registrations are counted apart and use no credit', async () => {
    const ev = await event(people(4), 10)
    await generate(ev.d, { scope: 'selected', registrationIds: [ev.ids[0]] })
    const [c] = await certsOf(ev.d)
    await store.revokeCertificate(ev.d, c.certificateId, UID, 'administrative_error' as never)
    await db.doc(`registrations/${ev.ids[1]}`).update({ status: 'cancelled' })
    await db.doc(`registrations/${ev.ids[2]}`).update({ paymentStatus: 'refunded' })
    const done = await generate(ev.d, { scope: 'selected', registrationIds: [...ev.ids, 'cts-nobody'] })
    expect(done.results).toEqual({ created: 1, alreadyRevoked: 1, notEligible: 3, creditsRemaining: 8 })
    expect((await certsOf(ev.d)).find(x => x.certificateId === c.certificateId)?.status).toBe('revoked')
  }, T)

  it('a name corrected after issue gives no second certificate and uses no credit', async () => {
    const ev = await event(['Asha Roa'], 5)
    await generate(ev.d)
    await db.doc(`registrations/${ev.ids[0]}`).update({ 'attendee.name': 'Asha Rao' })
    expect((await generate(ev.d)).results).toEqual({ alreadyIssued: 1, creditsRemaining: 4 })
    expect((await certsOf(ev.d)).map(c => c.attendeeName)).toEqual(['Asha Roa'])
  }, T)

  it('two runs at once, repeated calls and calls after the end: one certificate and one credit each', async () => {
    const ev = await event(people(12), 20)
    const a = await start(ev.d)
    expect(await create(ev.d)).toMatchObject({ status: 409, body: { code: 'GENERATION_IN_PROGRESS', job: { jobId: a } } })   // the route: one at a time
    const b = await beside(a)                                                                   // the engine, with two anyway
    const [ra, rb] = await Promise.all([run(a, ev.d), run(b, ev.d), run(a, ev.d)])
    const rows = await Promise.all([job(a), job(b)])
    void ra; void rb
    expect(rows.reduce((s, j) => s + Number(j.results.created ?? 0), 0), JSON.stringify(rows.map(j => [j.status, j.counts, j.results, j.failures]))).toBe(12)
    expect(new Set((await certsOf(ev.d)).map(c => c.registrationId)).size).toBe(12)
    expect(await certsOf(ev.d)).toHaveLength(12)
    expect(await consumed(ev.d)).toBe(12)
    await run(a, ev.d)                                                                          // a late call changes nothing
    expect((await job(a)).results).toEqual(rows[0].results)
  }, T)

  it('two runs over overlapping participants: nobody twice, issued certificates untouched, every result right', async () => {
    const ev = await event(people(40), 40)
    await generate(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(15, 20) })                // 5 issued before either run
    const before = new Map((await certsOf(ev.d)).map(c => [c.certificateId, c]))
    const pdfs = new Map([...before.values()].map(c => [c.fileKey, h.objects.get(c.fileKey)]))

    const a = await start(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(0, 30) })
    const b = await beside(a, { registrationIds: ev.ids.slice(10, 40) })                              // 10–29 are in both
    await Promise.all([run(a, ev.d), run(b, ev.d)])
    const [ra, rb] = await Promise.all([job(a), job(b)])
    const all = JSON.stringify([ra.results, rb.results, ra.failures, rb.failures])
    const sum = (j: typeof ra, ...ks: string[]) => ks.reduce((s, k) => s + Number(j.results[k] ?? 0), 0)
    expect([ra.status, rb.status]).toEqual(['completed', 'completed'])
    expect(sum(ra, 'created') + sum(rb, 'created'), all).toBe(35)                                     // 40 − 5, once each
    for (const j of [ra, rb]) {
      expect(sum(j, 'created', 'alreadyIssued', 'failed'), all).toBe(30)                             // everyone in the run is accounted for
      expect(sum(j, 'failed', 'noCredits'), all).toBe(0)
    }
    // What each run says it made is what carries its name.
    const certs = await certsOf(ev.d)
    expect(certs.filter(c => c.jobId === a)).toHaveLength(sum(ra, 'created'))
    expect(certs.filter(c => c.jobId === b)).toHaveLength(sum(rb, 'created'))
    expect(certs).toHaveLength(40)
    expect(new Set(certs.map(c => `${c.registrationId}|${c.certificateType}`)).size).toBe(40)
    expect(await consumed(ev.d)).toBe(40)
    for (const [id, c] of before) expect(certs.find(x => x.certificateId === id)).toEqual(c)
    for (const [k, pdf] of pdfs) expect(h.objects.get(k)).toBe(pdf)

    // Trying again uses nothing more: both at once start one run, then the other after it.
    const both = await Promise.all([create(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(0, 30) }), create(ev.d)])
    expect(both.map(r => r.status).sort()).toEqual([201, 409])
    const first = both.find(r => r.status === 201)!
    const firstRow = await run((first.body.job as { jobId: string }).jobId, ev.d)
    const second = await create(ev.d, both[0] === first ? {} : { scope: 'selected', registrationIds: ev.ids.slice(0, 30) })
    const rows = both[0] === first ? [firstRow, await run((second.body.job as { jobId: string }).jobId, ev.d)] : [await run((second.body.job as { jobId: string }).jobId, ev.d), firstRow]
    expect(rows.map(j => j.results)).toEqual([{ alreadyIssued: 30, creditsRemaining: 0 }, { alreadyIssued: 40, creditsRemaining: 0 }])
    expect(await consumed(ev.d)).toBe(40)
    expect(await certsOf(ev.d)).toHaveLength(40)
  }, T)

  // ─── Certificate type ────────────────────────────────────────────────────────────────────────

  it('another type for people who already have one needs a confirmation, in bulk and for one attendee', async () => {
    const ev = await event(people(3), 10)
    await generate(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(0, 2) })
    expect(await create(ev.d, { certificateType: 'winner' })).toMatchObject({ status: 409, body: { code: 'DIFFERENT_CERTIFICATE_TYPE', conflict: { participants: 2, types: ['participation'] } } })
    const other = await create(ev.d, { scope: 'selected', registrationIds: [ev.ids[2]], certificateType: 'winner' })
    expect(other).toMatchObject({ status: 201 })   // has none
    await store.cancelJob((other.body.job as { jobId: string }).jobId)              // not run: the rest asks about the type, not about a running job
    const single = (more: Body) => call(routes.issue, { eventId: ev.d }, { registrationId: ev.ids[0], certificateType: 'winner', ...more })
    expect(await single({})).toMatchObject({ status: 409, body: { code: 'DIFFERENT_CERTIFICATE_TYPE' } })
    expect(await consumed(ev.d)).toBe(2)
    expect(await single({ confirmDifferentType: true })).toMatchObject({ body: { created: true } })
    expect(await consumed(ev.d)).toBe(3)
    expect((await create(ev.d, { certificateType: 'winner', confirmDifferentType: true })).status).toBe(201)
  }, T)

  // ─── Settings ────────────────────────────────────────────────────────────────────────────────

  const settings = async (d: string) => (await call(routes.settingsGet, { eventId: d })).body as { settings: Body | null; defaults: Body }
  const put = async (d: string, over: Body) => {
    const s = await settings(d)
    const { createdAt: _c, updatedAt: _u, createdBy: _b, activeTemplateId: _a, ...rest } = (s.settings ?? s.defaults)
    void _c; void _u; void _b; void _a
    return call(routes.settingsPut, { eventId: d }, { ...rest, ...over })
  }

  it('Enable Certificates off blocks new generation everywhere, stops a running job, and keeps what exists', async () => {
    const ev = await event(people(3), 10)
    await generate(ev.d, { scope: 'selected', registrationIds: [ev.ids[0]] })
    const waiting = await start(ev.d)
    expect((await put(ev.d, { enabled: false })).status).toBe(200)
    const before = await consumed(ev.d)
    // The exact wording the organizer sees (Issue & Bulk, check-in bar, API): one constant.
    expect(await create(ev.d)).toMatchObject({ status: 409, body: { code: 'CERTIFICATES_SWITCHED_OFF', error: 'Certificates are currently disabled for this event. Please enable Certificates in Settings to generate new certificates.' } })
    expect((await call(routes.issue, { eventId: ev.d }, { registrationId: ev.ids[1] })).status).toBe(409)
    expect(await consumed(ev.d)).toBe(before)                                                      // a refusal uses no credit
    expect(await run(waiting, ev.d)).toMatchObject({ status: 'failed' })
    expect(await certsOf(ev.d)).toHaveLength(1)
    expect((await gen.renderCertificateOnDemand((await certsOf(ev.d))[0].certificateId)).ok).toBe(true)
    await put(ev.d, { enabled: true })
    expect((await generate(ev.d)).results).toMatchObject({ created: 2, alreadyIssued: 1 })
  }, T)

  it('switched off in the middle of a run: it stops after the page in hand, with exact results, and never starts again', async () => {
    const ev = await event(people(60), 60)
    const jobId = await start(ev.d)
    h.onUpload = async i => { if (i === 8) expect((await put(ev.d, { enabled: false })).status).toBe(200) }
    const stopped = await run(jobId, ev.d)
    h.onUpload = null
    expect(stopped).toMatchObject({ status: 'failed', error: expect.stringMatching(/currently disabled for this event/), counts: { total: 60, processed: 25, succeeded: 25, failed: 0 }, results: { created: 25 } })
    expect(stopped.failures ?? []).toEqual([])
    const made = await certsOf(ev.d)
    expect(made).toHaveLength(25)
    expect(await consumed(ev.d)).toBe(25)                                                           // nothing for the 35 who got none
    expect((await db.collection('certificateClaims').where('eventId', '==', ev.d).get()).docs.filter(c => !made.some(m => m.certificateId === c.get('certificateId')))).toEqual([])

    // What was issued still downloads and verifies while certificates are off.
    const { GET: file } = await import('@/app/api/certificates/[certificateId]/file/route')
    const { verifyCertificate } = await import('@/lib/certificates/verify')
    const c = made[0]
    const res = await file(new NextRequest(`http://localhost/x?token=${c.verificationToken}`), { params: Promise.resolve({ certificateId: c.certificateId }) })
    expect([res.status, res.headers.get('location')]).toEqual([302, `https://signed.test/${c.fileKey}`])
    expect((await verifyCertificate(c.certificateId)).state).toBe('valid')

    // On again: a tab still polling the old run, or the scheduled worker, changes nothing.
    await put(ev.d, { enabled: true })
    expect(await run(jobId, ev.d)).toEqual(stopped)
    expect((await store.listActiveJobs(1000)).some(j => j.jobId === jobId)).toBe(false)
    expect(await certsOf(ev.d)).toHaveLength(25)
    // Only a new run makes the rest, and only the rest.
    expect((await generate(ev.d)).results).toEqual({ created: 35, alreadyIssued: 25, creditsRemaining: 0 })
    expect(await consumed(ev.d)).toBe(60)
  }, T)

  it('the old stored default (off, never chosen) still generates, and the panel shows it as on', async () => {
    const ev = await event(['Asha Rao'], 1)
    await db.doc(`certificateSettings/${ev.d}`).set({ enabled: false, defaultType: 'participation' })
    expect((await settings(ev.d)).settings).toMatchObject({ enabled: true, activeTemplateId: ev.tpl })
    expect((await create(ev.d)).status).toBe(201)
    await db.doc(`certificateSettings/${ev.d}`).delete()
  }, T)

  it('the Active Template chosen in Settings is the one certificates use; an unchanged save keeps it', async () => {
    const ev = await event(['Asha Rao'], 1)
    const other = await template(ev.d, { isActive: false, layout: design('DESIGN Z') })
    expect((await put(ev.d, { activeTemplateId: other })).status).toBe(200)
    expect((await settings(ev.d)).settings).toMatchObject({ activeTemplateId: other })
    expect((await put(ev.d, { defaultType: 'achievement' })).status).toBe(200)                  // the field left out
    expect((await put(ev.d, { activeTemplateId: 'cts-not-mine' })).status).toBe(404)
    await generate(ev.d, { certificateType: undefined })
    const [c] = await certsOf(ev.d)
    expect(c).toMatchObject({ templateId: other, certificateType: 'achievement' })              // Default Certificate Type too
    expect(await drawn(c.fileKey)).toContain(hexOf('DESIGN Z'))
  }, T)
})
