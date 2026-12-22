// Design replacement IN PLACE, on REAL Firestore (emulator): 10 issued certificates get a date label added to their design,
// are previewed, approved and replaced without any delivery, and keep their ID, link, QR code, issue date and storage object.
// Object storage is an in-memory bucket with the provider's semantics (a PUT to a key replaces the object whole); it is what
// the counts and sizes below measure. The email service and Meta are STUBBED: nothing leaves the machine.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, hexOf, layoutOf, pageContent, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 240_000
const P = `cdip${process.pid}`
const UID = `${P}-org`

const h = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(), puts: 0,
  /** Runs before a PDF upload lands; may throw (a failed upload) or change things meanwhile. */
  beforePut: null as null | ((key: string) => Promise<void>),
  mail: [] as { to: string; certificateId: string }[], wa: 0,
}))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload: async (i: { type: never; eventSlug: string; id: string; scopeId?: string; body: Uint8Array }) => {
        const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id, ...(i.scopeId ? { scopeId: i.scopeId } : {}) } as never)
        if (path.endsWith('.pdf')) await h.beforePut?.(path)
        h.puts++
        h.objects.set(path, i.body)                      // replaces the object whole, as R2 does
        return { metadata: { path, size: i.body.byteLength } }
      },
      download: async (k: string) => { const b = h.objects.get(k); if (!b) throw new Error('missing object'); return { body: b, mimeType: 'application/pdf', size: b.byteLength } },
      exists: async (k: string) => h.objects.has(k),
      delete: async (k: string) => { h.objects.delete(k) },
      generateSignedUrl: async (i: { path: string }) => `https://signed.test/${i.path}`,
    },
  }
})
vi.mock('@/lib/communications/resolveCommunicationConfig', async orig => {
  const real = await orig<typeof import('@/lib/communications/resolveCommunicationConfig')>()
  return { ...real, getCommunicationConfig: async () => { const c = await real.getCommunicationConfig(); return { ...c, email: { ...c.email, enabled: true }, whatsapp: { ...c.whatsapp, enabled: true } } } }
})
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  isMetaConfigured: () => true,
  getMetaProvider: async () => ({ sendTemplate: async () => { h.wa++; return { success: true, messageId: `wamid.${P}.${h.wa}` } } }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async (_t: unknown, p: { to: string; certificateId: string }) => {
    h.mail.push({ to: p.to, certificateId: p.certificateId }); return { success: true, messageId: `ses-${P}-${h.mail.length}` }
  } },
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: UID, callerUid: UID, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({
  ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null, isModerated: async () => false,
}))
vi.mock('@/lib/rateLimit', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit/policies')>()), rateLimitedResponse: () => null }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

describeEmu('Design replacement in place · optional delivery · storage (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let store: typeof import('@/lib/certificates/firestore')
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let verify: typeof import('@/lib/certificates/verify').verifyCertificate
  let file: Handler
  const post: Record<string, Handler> = {}
  let n = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: Body) => {
    const res = await handler(new NextRequest('http://localhost/x', body
      ? { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }
  const DESIGN_A = () => layoutOf(textEl('label', 'DESIGN A', { y: 0.1 }), textEl('name', '{{participantName}}'))
  /** The edit under test: the same design with a date label added. */
  const DESIGN_A_DATED = () => layoutOf(textEl('label', 'DESIGN A', { y: 0.1 }), textEl('name', '{{participantName}}'), textEl('date', 'Date: {{issueDate}}', { y: 0.8 }))

  async function event(count: number) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    const shared = { eventDetails: { info: { name: 'In Place Run' }, seo: { urlSlug: slug } }, pricing: { whatsappEnabled: true }, lifecycleStatus: 'published', status: 'published' }
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, certificates: { purchased: count, consumed: 0, onExhausted: 'block' }, whatsapp: { purchased: 50, consumed: 0, onExhausted: 'block' } })
    const tpl = `${P}-tpl-${k}`, tplKey = `events/${d}/certificates/templates/${tpl}.png`
    h.objects.set(tplKey, PNG)
    await db.doc(`certificateTemplates/${tpl}`).set({
      templateId: tpl, eventId: d, organizerUid: UID, createdBy: UID, isActive: true, name: 'Main design', templateType: 'png', fileKey: tplKey,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, layout: DESIGN_A(), schemaVersion: 1,
    })
    await Promise.all(Array.from({ length: count }, (_, i) => db.doc(`registrations/${P}-r${k}-${String(i).padStart(2, '0')}`).set({
      id: `${P}-r${k}-${String(i).padStart(2, '0')}`, organizerUid: UID, eventSlug: slug, eventName: 'In Place Run', status: 'confirmed', paymentStatus: 'paid',
      checkedIn: true, ticketCode: `T${k}${i}`, attendee: { name: `Person ${i}`, email: `p${k}-${i}@rd.test` },
    })))
    const job = await call(post.jobs, { eventId: d }, { scope: 'all', certificateType: 'participation' })
    expect(job.status, JSON.stringify(job.body)).toBe(201)
    const ctx = await jobsLib.loadEventContext(UID, d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 20; i++) if ((await jobsLib.processJobChunk((job.body.job as { jobId: string }).jobId, ctx.ctx)).done) break
    const certs = await certsOf(d)
    expect(certs).toHaveLength(count)
    return { d, slug, tpl, ids: certs.map(c => c.certificateId as string).sort() }
  }
  const certsOf = async (d: string) => (await db.collection('certificates').where('eventId', '==', d).get()).docs.map(x => x.data())
  const byId = async (d: string) => new Map((await certsOf(d)).map(c => [c.certificateId as string, c]))
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).get('certificates.consumed') as number
  const historyOf = async (d: string) => (await db.collection('certificateHistory').where('eventId', '==', d).get()).docs.map(x => x.data())
  /** Every certificate PDF of the event in the bucket: key → size. Template images are not certificates. */
  const pdfObjects = (slug: string) => new Map([...h.objects].filter(([k]) => k.startsWith(`events/${slug}/certificates/`) && k.endsWith('.pdf')).map(([k, v]) => [k, v.byteLength]))
  const approve = async (d: string, ids: string[]) => {
    const p = await call(post.regenerate, { eventId: d }, { certificateIds: ids, design: 'current', preview: true })
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return (p.body.designs as Body[]).map(x => x.versionId as string)
  }
  const replaceAll = (d: string, ids: string[], approvedVersionIds: string[]) => call(post.regenerate, { eventId: d }, { certificateIds: ids, design: 'current', approvedVersionIds })
  const downloaded = async (c: Body) => {
    const res = await file(new NextRequest(`http://localhost/x?token=${c.verificationToken}`), { params: Promise.resolve({ certificateId: c.certificateId as string }) })
    return { status: res.status, location: res.headers.get('location') ?? '' }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    store   = await import('@/lib/certificates/firestore')
    jobsLib = await import('@/lib/certificates/jobs')
    verify  = (await import('@/lib/certificates/verify')).verifyCertificate
    file    = (await import('@/app/api/certificates/[certificateId]/file/route')).GET as never
    const E = '@/app/api/organizer/events/[eventId]/certificates'
    post.jobs       = (await import(`${E}/jobs/route`)).POST as never
    post.regenerate = (await import(`${E}/regenerate/route`)).POST as never
    post.reissue    = (await import(`${E}/reissue/route`)).POST as never
    post.delivery   = (await import(`${E}/delivery/route`)).POST as never
    post.process    = (await import(`${E}/email-jobs/[jobId]/process/route`)).POST as never
  }, T)
  beforeEach(() => { h.beforePut = null; h.mail = []; h.wa = 0; h.puts = 0 })
  afterAll(async () => {
    for (const c of ['certificates', 'certificateJobs', 'certificateTemplates', 'certificateTemplateVersions', 'certificateHistory', 'certificateSettings',
      'eventServiceAllowances', 'registrations', 'certificateEmailJobs', 'certificateDeliveryTargets', 'teamAuditLogs', 'certificateClaims']) {
      for (const x of (await db.collection(c).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    }
    for (const x of (await db.collection('events').where('uid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    for (const x of (await db.collection('certificateDeliveryLocks').get()).docs) if (x.id.startsWith(P)) await db.recursiveDelete(x.ref)
    await db.recursiveDelete(db.doc(`users/${UID}`))
  }, T)

  it('10 certificates: a date label added, previewed, approved and replaced in place — no delivery, no credit, no new file', async () => {
    const ev = await event(10)
    const before = await byId(ev.d)
    const objectsBefore = pdfObjects(ev.slug)
    const bytesBefore = new Map([...objectsBefore.keys()].map(k => [k, h.objects.get(k)!]))
    const historyBefore = await historyOf(ev.d)
    expect([objectsBefore.size, await consumed(ev.d), historyBefore.length]).toEqual([10, 10, 10])

    await store.saveTemplateLayout(ev.d, ev.tpl, UID, DESIGN_A_DATED())                 // 1 · edit: add a date label
    const approved = await approve(ev.d, ev.ids)                                          // 2 · preview & approve
    expect(approved).toHaveLength(1)
    h.puts = 0                                                                            // the 10 issuing uploads are not counted
    const r = await replaceAll(ev.d, ev.ids, approved)                                    // 3 · replace all 10, no channel chosen
    expect(r.body).toMatchObject({ succeeded: 10, failed: 0 })                            // 4

    const after = await byId(ev.d)
    const objectsAfter = pdfObjects(ev.slug)
    for (const id of ev.ids) {
      const was = before.get(id)!, now = after.get(id)!
      // Identity, issue date, delivery state and status are the certificate's own; only the design changed.
      expect(now).toMatchObject({
        certificateId: id, verificationToken: was.verificationToken, registrationId: was.registrationId, certificateType: was.certificateType,
        status: 'generated', fileKey: was.fileKey, templateVersionId: approved[0], emailStatus: was.emailStatus ?? null,
      })
      expect((now.generatedAt as { toMillis(): number }).toMillis()).toBe((was.generatedAt as { toMillis(): number }).toMillis())
      expect((now.data as Body).issueDate).toBe((was.data as Body).issueDate)
      expect(now.designUpdateLock ?? null).toBeNull()
      expect(now).not.toHaveProperty('replacedBy')
      const pdf = await pageContent(h.objects.get(now.fileKey as string)!)                // 9 · the new label, with the ORIGINAL date
      expect(pdf).toContain(hexOf(`Date: ${(was.data as Body).issueDate}`))
      expect(pdf).toContain(hexOf('DESIGN A'))
      expect(await downloaded(now)).toEqual({ status: 302, location: `https://signed.test/${was.fileKey}` })   // 10 · download
      expect((await verify(id)).state).toBe('valid')                                     // 10 · QR / verification
    }
    expect(await consumed(ev.d)).toBe(10)                                                 // 5 · no credit
    expect([h.mail.length, h.wa]).toEqual([0, 0])                                         // 6 · nothing sent
    expect([...objectsAfter.keys()].sort()).toEqual([...objectsBefore.keys()].sort())     // 7 · the same keys, overwritten
    expect(objectsAfter.size).toBe(10)                                                    // 8 · still 10 objects
    expect(h.puts).toBe(10)                                                               //     one write each, no temporary object
    for (const [k, b] of bytesBefore) expect(Buffer.compare(Buffer.from(h.objects.get(k)!), Buffer.from(b))).not.toBe(0)

    const history = await historyOf(ev.d)                                                 // 11 · the original history stays
    expect(history.filter(e => e.action === 'issued')).toHaveLength(10)
    const updates = history.filter(e => e.action === 'design_replaced')
    expect(updates).toHaveLength(10)
    for (const e of updates) {
      expect(e).toMatchObject({ templateVersionId: approved[0], previousTemplateVersionId: before.get(e.certificateId as string)!.templateVersionId })
      expect(e).not.toHaveProperty('previousCertificateId')
    }
    console.log('[R2-MEASURE]', JSON.stringify({
      objectsBefore: objectsBefore.size, objectsAfter: objectsAfter.size, sameKeys: true, writes: h.puts,
      bytesBefore: [...objectsBefore.values()].reduce((a, b) => a + b, 0), bytesAfter: [...objectsAfter.values()].reduce((a, b) => a + b, 0),
      example: { key: [...objectsBefore.keys()][0], sizeBefore: [...objectsBefore.values()][0], sizeAfter: objectsAfter.get([...objectsBefore.keys()][0]) },
    }))

    // 12 · later, by email: one message each, for the SAME certificate, whose file now has the label. Nothing is sent twice by itself.
    const body = { scope: { kind: 'all' }, channels: { email: true, whatsapp: false } }
    const plan = (await call(post.delivery, { eventId: ev.d }, body)).body.plan as { email: { toSend: number } }
    expect(plan.email.toSend).toBe(10)
    const started = await call(post.delivery, { eventId: ev.d }, { ...body, confirm: { email: 10, whatsapp: 0 }, requestKey: `${P}-deliver-later-key` })
    expect(started.status, JSON.stringify(started.body)).toBe(202)
    const jobId = (started.body.job as { jobId: string }).jobId
    for (let i = 0; i < 30; i++) if (((await call(post.process, { eventId: ev.d, jobId }, {})).body.result as { done?: boolean }).done) break
    expect(h.mail.map(m => m.certificateId).sort()).toEqual(ev.ids)
    for (const id of ev.ids) expect(await pageContent(h.objects.get(after.get(id)!.fileKey as string)!)).toContain(hexOf('Date: '))
    const again = (await call(post.delivery, { eventId: ev.d }, body)).body.plan as { email: { toSend: number; alreadySent: number } }
    expect(again.email).toMatchObject({ toSend: 0, alreadySent: 10 })
    expect([h.wa, await consumed(ev.d), pdfObjects(ev.slug).size]).toEqual([0, 10, 10])
  }, T)

  it('a failed upload leaves that certificate exactly as it was, with its file; the rest are replaced; a retry completes it', async () => {
    const ev = await event(10)
    const before = await byId(ev.d)
    const failing = before.get(ev.ids[3])!.fileKey as string
    const original = h.objects.get(failing)!
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, DESIGN_A_DATED())
    const approved = await approve(ev.d, ev.ids)
    h.beforePut = async key => { if (key === failing) throw new Error('storage is down') }
    expect((await replaceAll(ev.d, ev.ids, approved)).body).toMatchObject({ succeeded: 9, failed: 1 })
    expect(h.objects.get(failing)).toBe(original)                                         // still the valid, downloadable file
    const kept = await store.getCertificate(ev.ids[3])
    expect(kept).toMatchObject({ templateVersionId: before.get(ev.ids[3])!.templateVersionId, status: 'generated' })
    expect(kept?.designUpdateLock ?? null).toBeNull()                                     // the claim was released
    expect(await downloaded(kept as unknown as Body)).toMatchObject({ status: 302 })

    h.beforePut = null
    expect((await replaceAll(ev.d, ev.ids, approved)).body).toMatchObject({ succeeded: 10, failed: 0 })   // the 9 done ones are "already"
    expect((await store.getCertificate(ev.ids[3]))?.templateVersionId).toBe(approved[0])
    expect((await historyOf(ev.d)).filter(e => e.action === 'design_replaced')).toHaveLength(10)
    expect([await consumed(ev.d), pdfObjects(ev.slug).size, h.mail.length]).toEqual([10, 10, 0])
  }, T)

  it('revoked while its file was being written: the save is refused and the original file is put back', async () => {
    const ev = await event(2)
    const [id] = ev.ids
    const was = (await byId(ev.d)).get(id)!
    const original = h.objects.get(was.fileKey as string)!
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, DESIGN_A_DATED())
    const approved = await approve(ev.d, [id])
    h.beforePut = async key => { if (key === was.fileKey) await db.doc(`certificates/${id}`).update({ status: 'revoked' }) }
    const r = await call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'design', approvedVersionIds: approved })
    expect(r.status).toBe(409)
    expect(Buffer.compare(Buffer.from(h.objects.get(was.fileKey as string)!), Buffer.from(original))).toBe(0)
    const now = await store.getCertificate(id)
    expect(now).toMatchObject({ status: 'revoked', templateVersionId: was.templateVersionId })
    expect(now?.designUpdateLock ?? null).toBeNull()
    expect([(await historyOf(ev.d)).filter(e => e.action === 'design_replaced').length, pdfObjects(ev.slug).size, await consumed(ev.d)]).toEqual([0, 2, 2])
  }, T)

  it('replacements at the same time — two bulk runs and three single ones — update each certificate once, with no charge', async () => {
    const ev = await event(10)
    const keys = [...pdfObjects(ev.slug).keys()].sort()
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, DESIGN_A_DATED())
    const approved = await approve(ev.d, ev.ids)
    const answers = await Promise.all([
      replaceAll(ev.d, ev.ids, approved), replaceAll(ev.d, ev.ids, approved),
      ...ev.ids.slice(0, 3).map(id => call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'design', approvedVersionIds: approved })),
    ])
    for (const a of answers.slice(2)) expect([200, 409]).toContain(a.status)            // done, or "being updated right now"
    const after = await certsOf(ev.d)
    expect(after.map(c => [c.status, c.templateVersionId, c.designUpdateLock ?? null])).toEqual(after.map(() => ['generated', approved[0], null]))
    expect((await historyOf(ev.d)).filter(e => e.action === 'design_replaced')).toHaveLength(10)   // once each
    expect([...pdfObjects(ev.slug).keys()].sort()).toEqual(keys)
    for (const c of after) expect(await pageContent(h.objects.get(c.fileKey as string)!)).toContain(hexOf('Date: '))
    expect([await consumed(ev.d), h.mail.length, h.wa]).toEqual([10, 0, 0])
  }, T)

  it('while an update holds a certificate, making its file again waits; an expired hold blocks nothing', async () => {
    const ev = await event(1)
    const [id] = ev.ids
    await db.doc(`certificates/${id}`).update({ designUpdateLock: { owner: 'someone-else', untilMs: Date.now() + 60_000 } })
    expect((await call(post.regenerate, { eventId: ev.d }, { certificateIds: [id] })).body).toMatchObject({ succeeded: 0, results: [{ ok: false, error: 'busy' }] })
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, DESIGN_A_DATED())
    const approved = await approve(ev.d, [id])
    expect((await call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'design', approvedVersionIds: approved })).body)
      .toMatchObject({ error: expect.stringMatching(/being updated right now/) })
    await db.doc(`certificates/${id}`).update({ designUpdateLock: { owner: 'someone-else', untilMs: Date.now() - 1 } })
    expect((await call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'design', approvedVersionIds: approved })).status).toBe(200)
    expect((await store.getCertificate(id))?.templateVersionId).toBe(approved[0])
  }, T)
})
