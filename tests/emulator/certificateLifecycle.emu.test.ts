// CERT-P3 — reissue, replacement, revocation, deletion, history, eligibility and programs, on REAL Firestore (emulator).
// Object storage is in memory. Email and WhatsApp senders are stubs that count: no lifecycle action may ever call one.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, hexOf, layoutOf, pageContent, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 180_000
const UID = `clc-org-${process.pid}`
const STAFF = `clc-staff-${process.pid}`
const OTHER = `clc-other-${process.pid}`

const h = vi.hoisted(() => ({ objects: new Map<string, Uint8Array>(), as: { owner: '', caller: '' }, teams: false, sent: 0, uploadFails: false }))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload: async (i: { type: never; eventSlug: string; id: string; scopeId?: string; body: Uint8Array }) => {
        if (h.uploadFails) throw new Error('storage is down')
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
vi.mock('@/lib/certificates/whatsapp', async orig => ({ ...(await orig<typeof import('@/lib/certificates/whatsapp')>()), sendCertificateWhatsApp: async () => { h.sent++ } }))
vi.mock('@/lib/certificates/email', async orig => ({ ...(await orig<typeof import('@/lib/certificates/email')>()), emailCertificate: async () => { h.sent++; return { success: true } } }))
vi.mock('@/lib/registrations/teamMembers', async orig => ({ ...(await orig<typeof import('@/lib/registrations/teamMembers')>()), isTeamMembersV2Enabled: async () => h.teams }))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: h.as.owner, callerUid: h.as.caller, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({ ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null }))
vi.mock('@/lib/rateLimit', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }) }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

describeEmu('CERT-P3 · certificate lifecycle (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let store: typeof import('@/lib/certificates/firestore')
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let verify: typeof import('@/lib/certificates/verify').verifyCertificate
  let file: Handler
  const post: Record<string, Handler> = {}
  const get: Record<string, Handler> = {}
  let n = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: Body, query = '') => {
    const res = await handler(new NextRequest(`http://localhost/x${query}`, body
      ? { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }
  const design = (label: string, ...more: object[]) => layoutOf(textEl('label', label, { y: 0.1 }), textEl('name', '{{participantName}}'), ...more)

  async function template(d: string, over: Body = {}) {
    const id = `clc-tpl-${++n}-${process.pid}`
    const key = `events/${d}/certificates/templates/${id}.png`
    h.objects.set(key, PNG)
    await db.doc(`certificateTemplates/${id}`).set({
      templateId: id, eventId: d, organizerUid: UID, createdBy: UID, isActive: true, name: `Design ${n}`, templateType: 'png', fileKey: key,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, layout: design('DESIGN A'), schemaVersion: 1, ...over,
    })
    return id
  }
  async function event(regs: Body[], credits: number, eventOver: Body = {}) {
    const k = ++n, d = `clc-d${k}-${process.pid}`, slug = `clc-ev${k}-${process.pid}`
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ status: 'published', eventDetails: { seo: { urlSlug: slug }, info: { name: 'Lifecycle Run' } } })
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, lifecycleStatus: 'published', ...eventOver })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, certificates: { purchased: credits, consumed: 0, onExhausted: 'block' } })
    const tpl = await template(d)
    const ids = regs.map((_, i) => `clc-r-${d}-${String(i).padStart(3, '0')}`)
    await Promise.all(regs.map((r, i) => db.doc(`registrations/${ids[i]}`).set({
      organizerUid: UID, eventSlug: slug, status: 'confirmed', paymentStatus: 'paid', checkedIn: true, ticketCode: `T${i}`, ...r,
      attendee: { name: `Person ${i}`, email: `clc${i}@rd.test`, ...(r.attendee as Body ?? {}) },
    })))
    return { d, slug, tpl, ids }
  }
  const named = (name: string): Body => ({ attendee: { name } })
  const certsOf = async (d: string) => (await db.collection('certificates').where('eventId', '==', d).get()).docs.map(x => x.data())
  const cert = async (id: string) => (await db.doc(`certificates/${id}`).get()).data() as Body
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).get('certificates.consumed') as number
  const historyOf = async (d: string) => (await db.collection('certificateHistory').where('eventId', '==', d).get()).docs.map(x => x.data())
  const drawn = async (fileKey: unknown) => pageContent(h.objects.get(fileKey as string)!)
  const rename = (id: string, name: string) => db.doc(`registrations/${id}`).update({ 'attendee.name': name })

  const issue = (d: string, registrationId: string, body: Body = {}) => call(post.issue, { eventId: d }, { registrationId, certificateType: 'participation', ...body })
  const issued = async (d: string, registrationId: string, body: Body = {}) => {
    const r = await issue(d, registrationId, body)
    expect([200, 201], JSON.stringify(r.body)).toContain(r.status)
    return r.body.certificate as Body & { certificateId: string }
  }
  const reissue = (d: string, certificateId: unknown, body: Body = {}) => call(post.reissue, { eventId: d }, { certificateId, kind: 'correction', ...body })
  /** What the dialog does: read the design that would be used, approve that version, then confirm. */
  const dialog = async (d: string, certificateId: unknown) => {
    const p = await reissue(d, certificateId, { kind: 'design', preview: true })
    return { preview: p, approvedVersionIds: ((p.body.designs ?? []) as Body[]).map(x => x.versionId as string) }
  }
  const redesign = async (d: string, certificateId: unknown) => {
    const { preview, approvedVersionIds } = await dialog(d, certificateId)
    return preview.status === 200 ? reissue(d, certificateId, { kind: 'design', approvedVersionIds }) : preview
  }
  const bulkDialog = async (d: string, certificateIds: unknown[]) => {
    const p = await call(post.regenerate, { eventId: d }, { certificateIds, design: 'current', preview: true })
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return p.body.designs as Body[]
  }
  const bulkReplace = (d: string, certificateIds: unknown[], approvedVersionIds?: unknown) => call(post.regenerate, { eventId: d }, { certificateIds, design: 'current', approvedVersionIds })
  async function generate(d: string, body: Body = {}) {
    const r = await call(post.jobs, { eventId: d }, { scope: 'all', certificateType: 'participation', ...body })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const { jobId } = r.body.job as { jobId: string }
    const ctx = await jobsLib.loadEventContext(UID, d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 20; i++) if ((await jobsLib.processJobChunk(jobId, ctx.ctx)).done) break
    return (await db.doc(`certificateJobs/${jobId}`).get()).data() as Body & { results: Body }
  }
  const review = async (d: string, query = '') => {
    const r = await call(get.eligibility, { eventId: d }, undefined, `?scope=all&type=participation${query}`)
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    return r.body as { blocked: string | null; summary: { groups: Body; exact: boolean; holdOtherType: number }; designs: Body[]; rows: Body[]; nextCursor: string | null }
  }
  const rules = (d: string, assignmentRules: Body[]) => db.doc(`certificateSettings/${d}`).set({ eventId: d, organizerUid: UID, enabled: true, enabledSetByOrganizer: true, defaultType: 'participation', assignmentRules }, { merge: true })
  const publicFile = async (c: Body) => (await file(new NextRequest(`http://localhost/x?token=${c.verificationToken}`), { params: Promise.resolve({ certificateId: c.certificateId as string }) })).status

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    store   = await import('@/lib/certificates/firestore')
    jobsLib = await import('@/lib/certificates/jobs')
    verify  = (await import('@/lib/certificates/verify')).verifyCertificate
    file    = (await import('@/app/api/certificates/[certificateId]/file/route')).GET as never
    post.jobs       = (await import('@/app/api/organizer/events/[eventId]/certificates/jobs/route')).POST as never
    post.issue      = (await import('@/app/api/organizer/events/[eventId]/certificates/issue/route')).POST as never
    post.reissue    = (await import('@/app/api/organizer/events/[eventId]/certificates/reissue/route')).POST as never
    post.regenerate = (await import('@/app/api/organizer/events/[eventId]/certificates/regenerate/route')).POST as never
    post.preview    = (await import('@/app/api/organizer/events/[eventId]/certificates/templates/[templateId]/preview/route')).POST as never
    post.revoke     = (await import('@/app/api/organizer/events/[eventId]/certificates/revoke/route')).POST as never
    post.restore    = (await import('@/app/api/organizer/events/[eventId]/certificates/restore/route')).POST as never
    post.delete     = (await import('@/app/api/organizer/events/[eventId]/certificates/delete/route')).POST as never
    get.eligibility = (await import('@/app/api/organizer/events/[eventId]/certificates/eligibility/route')).GET as never
    get.history     = (await import('@/app/api/organizer/events/[eventId]/certificates/history/route')).GET as never
    get.stats       = (await import('@/app/api/organizer/events/[eventId]/certificates/stats/route')).GET as never
    await db.doc(`users/${STAFF}`).set({ name: 'Meena Staff' })
  }, T)
  beforeEach(() => { h.as = { owner: UID, caller: STAFF }; h.teams = false; h.sent = 0; h.uploadFails = false })
  afterAll(async () => {
    for (const c of ['certificates', 'certificateJobs', 'certificateTemplates', 'certificateTemplateVersions', 'certificateHistory', 'certificateSettings', 'eventServiceAllowances', 'registrations', 'registrationMembers']) {
      for (const x of (await db.collection(c).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    }
    for (const x of (await db.collection('events').where('uid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    for (const u of [UID, STAFF]) await db.recursiveDelete(db.doc(`users/${u}`))
  }, T)

  // ─── Reissue ─────────────────────────────────────────────────────────────────────────────────

  it('corrected name: a new linked certificate in the original design, free; the old one, its file and its history stay', async () => {
    const ev = await event([named('Asha Roa')], 1)                                     // ONE credit: a second charge would be refused
    const { certificateId } = await issued(ev.d, ev.ids[0])
    const before = await cert(certificateId)
    const pdf = h.objects.get(before.fileKey as string)!
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))               // edited since: a correction keeps the original
    await rename(ev.ids[0], 'Asha Rao')

    const preview = await reissue(ev.d, certificateId, { preview: true })
    expect(preview.body).toMatchObject({ kind: 'correction', changes: [{ label: 'Participant Name', from: 'Asha Roa', to: 'Asha Rao' }] })
    expect(await certsOf(ev.d)).toHaveLength(1)                                         // looking makes nothing

    const r = await reissue(ev.d, certificateId, { reason: 'Spelling' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const now = await cert((r.body.certificate as Body).certificateId as string)
    expect(now).toMatchObject({ status: 'generated', attendeeName: 'Asha Rao', replaces: certificateId, replacementKind: 'correction', rootCertificateId: certificateId, templateVersionId: before.templateVersionId, certificateType: 'participation' })
    expect(now.certificateId).not.toBe(certificateId)
    expect(now.verificationToken).not.toBe(before.verificationToken)
    const page = await drawn(now.fileKey)
    expect(page).toContain(hexOf('DESIGN A'))
    expect(page).toContain(hexOf('Rao'))

    const old = await cert(certificateId)
    expect(old).toMatchObject({ status: 'replaced', replacedBy: now.certificateId, attendeeName: 'Asha Roa', fileKey: before.fileKey, verificationToken: before.verificationToken })
    expect(h.objects.get(before.fileKey as string)).toBe(pdf)                           // the original file, byte for byte
    expect(await consumed(ev.d)).toBe(1)
    expect(h.sent).toBe(0)

    const rows = await historyOf(ev.d)
    expect(rows.map(x => x.action).sort()).toEqual(['issued', 'reissued'])
    expect(rows.find(x => x.action === 'reissued')).toMatchObject({
      certificateId: now.certificateId, previousCertificateId: certificateId, rootCertificateId: certificateId, actorUid: STAFF,
      reason: 'Spelling', registrationId: ev.ids[0], certificateType: 'participation', changes: [{ label: 'Participant Name', from: 'Asha Roa', to: 'Asha Rao' }],
    })
    expect(rows.every(x => typeof x.at?.toMillis === 'function')).toBe(true)
  }, T)

  it('the old link says replaced — no name, no new ID — and its file is closed to the public; the new one is valid', async () => {
    const ev = await event([named('Ravi Kumra')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    const old = await cert(certificateId)
    expect(await publicFile(old)).toBe(302)
    await rename(ev.ids[0], 'Ravi Kumar')
    const now = await cert(((await reissue(ev.d, certificateId)).body.certificate as Body).certificateId as string)

    const seen = await verify(certificateId)
    expect(seen.state).toBe('replaced')
    expect(seen.certificate?.participantName).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain(now.certificateId)
    expect(JSON.stringify(seen)).not.toMatch(/Spelling|clc-staff|Ravi/)
    expect(await verify(now.certificateId as string)).toMatchObject({ state: 'valid', certificate: { participantName: 'Ravi Kumar' } })
    expect([await publicFile(old), await publicFile(now)]).toEqual([410, 302])
  }, T)

  it('a free reissue is only a correction: nothing changed, or only something the design does not print, is refused', async () => {
    const ev = await event([named('Asha Rao')], 5)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    expect(await reissue(ev.d, certificateId)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/Nothing printed on this certificate has changed/) } })
    await db.doc(`registrations/${ev.ids[0]}`).update({ passName: 'Another pass' })     // this design prints the name only
    expect((await reissue(ev.d, certificateId)).status).toBe(409)
    expect(await certsOf(ev.d)).toHaveLength(1)
  }, T)

  it('two clicks at once, and a repeat later, give one new certificate', async () => {
    const ev = await event([named('Asha Roa')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await rename(ev.ids[0], 'Asha Rao')
    const both = await Promise.all([reissue(ev.d, certificateId), reissue(ev.d, certificateId)])
    const again = await reissue(ev.d, certificateId)
    const ids = [...both, again].map(r => (r.body.certificate as Body)?.certificateId)
    expect(new Set(ids).size, JSON.stringify([...both, again])).toBe(1)
    expect(both.map(r => r.body.created).sort()).toEqual([false, true])
    expect(again.body.created).toBe(false)
    expect(await certsOf(ev.d)).toHaveLength(2)
    expect([...h.objects.keys()].filter(k => k.includes(ev.slug) && k.endsWith('.pdf'))).toHaveLength(2)   // the loser's file is gone
    expect(await consumed(ev.d)).toBe(1)
  }, T)

  it('a failure leaves the current certificate valid', async () => {
    const ev = await event([named('Asha Roa')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await rename(ev.ids[0], 'Asha Rao')
    h.uploadFails = true
    expect((await reissue(ev.d, certificateId)).status).toBe(500)
    expect((await cert(certificateId)).status).toBe('generated')
    expect(await certsOf(ev.d)).toHaveLength(1)
    h.uploadFails = false
    expect((await reissue(ev.d, certificateId)).status).toBe(200)                       // and it can simply be tried again
  }, T)

  it.each([
    ['payment pending', { paymentStatus: 'pending' }, 422], ['refunded', { paymentStatus: 'refunded' }, 422], ['cancelled', { status: 'cancelled' }, 422],
  ] as const)('a registration that is now %s cannot be reissued', async (_l, patch, status) => {
    const ev = await event([named('Asha Roa')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await db.doc(`registrations/${ev.ids[0]}`).update({ 'attendee.name': 'Asha Rao', ...patch })
    expect((await reissue(ev.d, certificateId)).status).toBe(status)
    expect((await cert(certificateId)).status).toBe('generated')
  }, T)

  it('another organizer can neither look at nor replace it', async () => {
    const ev = await event([named('Asha Roa')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await rename(ev.ids[0], 'Asha Rao')
    h.as = { owner: OTHER, caller: OTHER }
    for (const body of [{ preview: true }, {}]) expect((await reissue(ev.d, certificateId, body)).status).toBe(404)
    for (const r of [get.history, get.eligibility]) expect((await call(r, { eventId: ev.d })).status).toBe(404)
  }, T)

  // ─── Another design ──────────────────────────────────────────────────────────────────────────

  it('another design is a linked replacement of the same type, never a way to another type', async () => {
    const ev = await event([named('Asha Rao')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    expect(await redesign(ev.d, certificateId)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/already has the current design/) } })
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    const one = (await redesign(ev.d, certificateId)).body.certificate as Body
    expect(one.certificateId).toBe(certificateId)                                       // in place: the same certificate
    expect(await drawn((await cert(certificateId)).fileKey)).toContain(hexOf('DESIGN B'))
    expect(await cert(certificateId)).toMatchObject({ status: 'generated' })

    await db.doc(`certificateTemplates/${ev.tpl}`).update({ certificateType: 'winner', layout: design('WINNER') })
    expect(await redesign(ev.d, one.certificateId)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/cannot be replaced with another type/) } })
    expect(await consumed(ev.d)).toBe(1)
    expect((await historyOf(ev.d)).map(x => x.action).sort()).toEqual(['design_replaced', 'issued'])
  }, T)

  // ─── The approved design version ─────────────────────────────────────────────────────────────

  /** Everything a refused replacement must leave exactly as it was. */
  const everything = async (d: string) => {
    // Less the download counter, which checking the public file below raises by itself.
    const certs = (await certsOf(d)).map((c): FirebaseFirestore.DocumentData => ({ ...c, downloadCount: 0, lastDownloadedAt: null })).sort((a, b) => (a.certificateId < b.certificateId ? -1 : 1))
    const history = (await db.collection('certificateHistory').where('eventId', '==', d).get()).docs.map(x => ({ id: x.id, ...x.data() }))
    const claims = (await db.collection('certificateClaims').where('eventId', '==', d).get()).docs.map(x => ({ id: x.id, ...x.data() }))
    const slug = certs[0].eventSlug as string
    const files = [...h.objects].filter(([k]) => k.includes(slug)).map(([k, v]) => [k, Buffer.from(v).toString('base64')])
    const verified = await Promise.all(certs.map(async c => [(await verify(c.certificateId as string)).state, await publicFile(c)]))
    return { certs, history, claims, files, verified, consumed: await consumed(d) }
  }
  const CHANGED = { status: 409, body: { code: 'DESIGN_NOT_APPROVED', error: expect.stringMatching(/changed after you opened it.*nothing was replaced.*approve the new version/) } }

  it('one certificate: edited between the dialog and the confirmation ⇒ refused, nothing touched; approving the new version works', async () => {
    const ev = await event([named('Asha Rao')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    const seen = await dialog(ev.d, certificateId)
    expect(seen.preview.body.designs).toEqual([expect.objectContaining({ templateId: ev.tpl, version: 2, certificateType: 'participation', issues: [] })])
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN C'))
    const before = await everything(ev.d)

    const { approvedVersionIds } = seen
    expect(await reissue(ev.d, certificateId, { kind: 'design', approvedVersionIds })).toMatchObject(CHANGED)
    for (const none of [{}, { approvedVersionIds: [] }, { approvedVersionIds: 'all' }]) {          // the preview cannot be skipped
      expect(await reissue(ev.d, certificateId, { kind: 'design', ...none })).toMatchObject({ status: 409, body: { code: 'DESIGN_NOT_APPROVED', error: expect.stringMatching(/Preview and approve the design before/) } })
    }
    expect(await everything(ev.d)).toEqual(before)

    const again = await redesign(ev.d, certificateId)
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect((again.body.certificate as Body).certificateId).toBe(certificateId)
    expect(await drawn((await cert(certificateId)).fileKey)).toContain(hexOf('DESIGN C'))
    expect([(await cert(certificateId)).status, await consumed(ev.d), h.sent]).toEqual(['generated', 1, 0])
  }, T)

  it('the preview shows the listed version or refuses: a design edited meanwhile is never shown as the one to approve', async () => {
    const ev = await event([named('Asha Rao')], 1)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    const { approvedVersionIds: [versionId] } = await dialog(ev.d, certificateId)
    const show = (body: Body) => post.preview(new NextRequest('http://localhost/x', { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'A', ...body }) }), { params: Promise.resolve({ eventId: ev.d, templateId: ev.tpl }) })
    expect((await show({ versionId })).status).toBe(200)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN C'))
    const refused = await show({ versionId })
    expect([refused.status, (await refused.json() as Body).code]).toEqual([409, 'DESIGN_NOT_APPROVED'])
    expect((await show({})).status).toBe(200)                                            // the builder and the guided flow are as before
  }, T)

  it('many: the approved version replaces all; an edited one replaces NONE; approving again works', async () => {
    const ev = await event([named('A One'), named('A Two'), named('A Three')], 3)
    const ids: string[] = []
    for (const r of ev.ids) ids.push((await issued(ev.d, r)).certificateId)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    const v2 = (await bulkDialog(ev.d, ids)).map(x => x.versionId)
    const ok = await bulkReplace(ev.d, ids, v2)
    expect(ok).toMatchObject({ status: 200, body: { succeeded: 3, failed: 0 } })
    const now = (ok.body.results as Body[]).map(x => x.replacedBy as string)
    for (const id of now) expect(await drawn((await cert(id)).fileKey)).toContain(hexOf('DESIGN B'))

    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN C'))
    const v3 = await bulkDialog(ev.d, now)
    expect(v3).toEqual([expect.objectContaining({ version: 3, count: 3 })])
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN D'))
    const before = await everything(ev.d)
    expect(await bulkReplace(ev.d, now, v3.map(x => x.versionId))).toMatchObject(CHANGED)
    expect(await bulkReplace(ev.d, now)).toMatchObject({ status: 409, body: { code: 'DESIGN_NOT_APPROVED' } })
    expect((await bulkReplace(ev.d, Array.from({ length: 101 }, (_, i) => `RDC-2026-X${i}`), v3.map(x => x.versionId))).status).toBe(422)   // never cut short
    expect(await everything(ev.d)).toEqual(before)

    const last = await bulkReplace(ev.d, now, (await bulkDialog(ev.d, now)).map(x => x.versionId))
    expect(last.body).toMatchObject({ succeeded: 3, failed: 0 })
    expect((await certsOf(ev.d)).filter(c => c.status === 'generated')).toHaveLength(3)
    expect([await consumed(ev.d), h.sent]).toEqual([3, 0])
  }, T)

  it('many, two designs: one changed ⇒ not even the certificates of the unchanged one are replaced', async () => {
    const ev = await event([{ passName: 'Elite' }, { passName: 'Fun' }], 2)
    const elite = await template(ev.d, { isActive: false, layout: design('ELITE 1') })
    await rules(ev.d, [{ id: 'r1', field: 'passType', op: 'eq', value: 'Elite', templateId: elite, certificateType: 'participation', label: 'Elite' }])
    const ids: string[] = []
    for (const r of ev.ids) ids.push((await issued(ev.d, r)).certificateId)
    await store.saveTemplateLayout(ev.d, elite, UID, design('ELITE 2'))
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('MAIN 2'))
    const designs = await bulkDialog(ev.d, ids)
    expect(designs.map(x => x.templateId).sort()).toEqual([elite, ev.tpl].sort())
    await store.saveTemplateLayout(ev.d, elite, UID, design('ELITE 3'))
    const before = await everything(ev.d)
    expect(await bulkReplace(ev.d, ids, designs.map(x => x.versionId))).toMatchObject(CHANGED)
    expect(await everything(ev.d)).toEqual(before)
  }, T)

  it('many: an edit WHILE the batch runs does not split it — every new certificate has the approved version', async () => {
    const ev = await event(Array.from({ length: 14 }, (_, i) => named(`Runner ${i}`)), 14)
    const ids: string[] = []
    for (const r of ev.ids) ids.push((await issued(ev.d, r)).certificateId)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('APPROVED'))
    const approved = (await bulkDialog(ev.d, ids)).map(x => x.versionId)
    const running = bulkReplace(ev.d, ids, approved)
    while (!(await certsOf(ev.d)).some(c => c.templateVersionId === approved[0])) await new Promise(r => setTimeout(r, 2))   // the first is updated
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('EDITED DURING'))
    const left = (await certsOf(ev.d)).filter(c => c.templateVersionId !== approved[0] && ids.includes(c.certificateId)).length
    expect(left).toBeGreaterThan(0)                                                       // it really was mid-batch
    expect((await running).body).toMatchObject({ succeeded: 14, failed: 0 })
    const now = (await certsOf(ev.d)).filter(c => c.status === 'generated')
    expect(now).toHaveLength(14)
    for (const c of now) expect([c.templateVersionId, (await drawn(c.fileKey)).includes(hexOf('EDITED DURING'))]).toEqual([approved[0], false])
  }, T)

  it('several replacements at once, single and bulk, leave one valid certificate each', async () => {
    const ev = await event([named('A One'), named('A Two')], 2)
    const ids = [(await issued(ev.d, ev.ids[0])).certificateId, (await issued(ev.d, ev.ids[1])).certificateId]
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('DESIGN B'))
    const { approvedVersionIds } = await dialog(ev.d, ids[0])
    await Promise.all([
      bulkReplace(ev.d, ids, approvedVersionIds), bulkReplace(ev.d, ids, approvedVersionIds),
      ...ids.map(id => reissue(ev.d, id, { kind: 'design', approvedVersionIds })), reissue(ev.d, ids[0], { kind: 'design', approvedVersionIds }),
    ])
    const certs = await certsOf(ev.d)
    expect(certs.map(c => [c.status, c.templateVersionId])).toEqual(certs.map(() => ['generated', approvedVersionIds[0]]))
    expect(new Set(certs.map(c => c.registrationId)).size).toBe(2)
    expect((await historyOf(ev.d)).map(x => x.action).sort()).toEqual(['design_replaced', 'design_replaced', 'issued', 'issued'])
    expect(await consumed(ev.d)).toBe(2)
    const repeat = await reissue(ev.d, ids[0], { kind: 'design', approvedVersionIds })      // a repeat returns the same one
    expect(repeat.body).toMatchObject({ created: false, certificate: { certificateId: ids[0] } })
  }, T)

  it('a chain keeps one history, and only its last certificate is valid', async () => {
    const ev = await event([named('A One')], 1)
    let id = (await issued(ev.d, ev.ids[0])).certificateId
    const first = id
    for (const name of ['A Two', 'A Three']) { await rename(ev.ids[0], name); id = ((await reissue(ev.d, id)).body.certificate as Body).certificateId as string }
    expect((await certsOf(ev.d)).map(c => c.status).sort()).toEqual(['generated', 'replaced', 'replaced'])
    const h1 = (await call(get.history, { eventId: ev.d }, undefined, `?certificateId=${id}`)).body.entries as Body[]
    expect(h1.map(e => e.action)).toEqual(['reissued', 'reissued', 'issued'])           // newest first
    expect(h1.every(e => e.by === 'Meena Staff')).toBe(true)
    expect(h1[2].certificateId).toBe(first)
    const stats = (await call(get.stats, { eventId: ev.d })).body.current as Body
    expect(stats).toMatchObject({ total: 3, replaced: 2, generated: 1 })
    expect(await consumed(ev.d)).toBe(1)
  }, T)

  // ─── Types and duplicates ────────────────────────────────────────────────────────────────────

  it('same type: one certificate, also after a reissue; another type: only after confirmation, with its own credit', async () => {
    const ev = await event([named('Asha Roa')], 5)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    expect((await issue(ev.d, ev.ids[0])).body).toMatchObject({ created: false, certificate: { certificateId } })
    await rename(ev.ids[0], 'Asha Rao')
    const now = ((await reissue(ev.d, certificateId)).body.certificate as Body).certificateId
    expect((await issue(ev.d, ev.ids[0])).body).toMatchObject({ created: false, certificate: { certificateId: now } })
    expect((await generate(ev.d)).results).toMatchObject({ alreadyIssued: 1 })
    expect(await consumed(ev.d)).toBe(1)                                                // detecting one costs nothing

    const asked = await issue(ev.d, ev.ids[0], { certificateType: 'winner' })
    expect(asked).toMatchObject({ status: 409, body: { code: 'DIFFERENT_CERTIFICATE_TYPE' } })
    expect((await issue(ev.d, ev.ids[0], { certificateType: 'winner', confirmDifferentType: true })).body.created).toBe(true)
    expect(await consumed(ev.d)).toBe(2)
  }, T)

  // ─── Revoke, restore, delete ─────────────────────────────────────────────────────────────────

  it('revoke closes it, restore brings the original back; a replaced one can be neither', async () => {
    const ev = await event([named('Asha Roa')], 5)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    const c = await cert(certificateId)
    expect((await call(post.revoke, { eventId: ev.d }, { certificateId, reason: 'duplicate' })).status).toBe(200)
    expect([(await verify(certificateId)).state, await publicFile(c)]).toEqual(['revoked', 410])
    expect((await generate(ev.d)).results).toMatchObject({ alreadyRevoked: 1 })         // not a success, not a new certificate
    expect((await reissue(ev.d, certificateId)).status).toBe(409)
    expect((await call(post.restore, { eventId: ev.d }, { certificateId })).status).toBe(200)
    expect([(await verify(certificateId)).state, await publicFile(c)]).toEqual(['valid', 302])
    expect(await consumed(ev.d)).toBe(1)

    await rename(ev.ids[0], 'Asha Rao')
    await reissue(ev.d, certificateId)
    for (const r of [post.revoke, post.restore]) expect((await call(r, { eventId: ev.d }, { certificateId, reason: 'duplicate' })).status).toBe(409)
    const rows = await historyOf(ev.d)
    expect(rows.map(x => x.action).sort()).toEqual(['issued', 'reissued', 'restored', 'revoked'])
    expect(rows.find(x => x.action === 'revoked')).toMatchObject({ actorUid: STAFF, reason: expect.any(String) })
  }, T)

  it('deleting returns no credit and keeps the history; deleting the old one of a pair leaves the new one protected', async () => {
    const ev = await event([named('Asha Roa')], 5)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await rename(ev.ids[0], 'Asha Rao')
    const now = ((await reissue(ev.d, certificateId)).body.certificate as Body).certificateId as string
    expect((await call(post.delete, { eventId: ev.d }, { certificateIds: [certificateId] })).body).toMatchObject({ succeeded: 1 })
    expect(await consumed(ev.d)).toBe(1)
    expect((await verify(now)).state).toBe('valid')
    expect((await issue(ev.d, ev.ids[0])).body).toMatchObject({ created: false, certificate: { certificateId: now } })

    expect((await call(post.delete, { eventId: ev.d }, { certificateIds: [now] })).body).toMatchObject({ succeeded: 1 })
    expect([await consumed(ev.d), (await certsOf(ev.d)).length]).toEqual([1, 0])
    const all = (await call(get.history, { eventId: ev.d })).body.entries as Body[]
    expect(all.map(e => e.action)).toEqual(['deleted', 'deleted', 'reissued', 'issued'])
    expect(all[2]).toMatchObject({ previousCertificateId: certificateId, changes: [{ from: 'Asha Roa', to: 'Asha Rao' }] })
    expect(await issued(ev.d, ev.ids[0])).toMatchObject({ attendeeName: 'Asha Rao' })   // a new one is a new purchase
    expect(await consumed(ev.d)).toBe(2)
  }, T)

  // ─── Eligibility ─────────────────────────────────────────────────────────────────────────────

  const POPULATION: Body[] = [
    {}, {}, { paymentStatus: 'pending' }, { paymentStatus: 'refunded' }, { status: 'cancelled' }, { status: 'rejected' },
    { status: 'waitlisted' }, { status: 'pending' }, { checkedIn: false },
  ]

  it('the review names everyone’s reason, makes nothing, and the run does exactly what it said', async () => {
    const ev = await event(POPULATION, 10)
    await issued(ev.d, ev.ids[0])
    const r = await review(ev.d)
    expect(r).toMatchObject({ blocked: null, summary: { exact: true, groups: {
      eligible: 2, already_issued: 1, payment_pending: 1, refunded: 1, cancelled: 1, rejected: 1, waitlisted: 1, awaiting_approval: 1 } } })
    expect((await review(ev.d, '&scope=checked_in')).summary.groups).toBeTruthy()
    const arrived = await call(get.eligibility, { eventId: ev.d }, undefined, '?scope=checked_in&type=participation')
    expect((arrived.body.summary as { groups: Body }).groups).toMatchObject({ eligible: 1, not_checked_in: 1 })
    expect((await review(ev.d, '&list=1&group=payment_pending')).rows).toEqual([expect.objectContaining({ registrationId: ev.ids[2], name: 'Person 2' })])
    expect(JSON.stringify((await review(ev.d, '&list=1')).rows)).not.toContain('@rd.test')   // no contact details
    expect([await certsOf(ev.d).then(c => c.length), await consumed(ev.d)]).toEqual([1, 1])

    expect((await generate(ev.d)).results).toMatchObject({ created: 2, alreadyIssued: 1, notEligible: 2 })   // refunded and payment pending
    expect((await review(ev.d)).summary.groups).toMatchObject({ already_issued: 3 })
    expect(h.sent).toBe(0)
  }, T)

  it('payment pending is refused for one person too, with the reason', async () => {
    const ev = await event([{ paymentStatus: 'pending' }], 5)
    expect(await issue(ev.d, ev.ids[0])).toMatchObject({ status: 422, body: { error: expect.stringContaining('payment is still pending') } })
    await db.doc(`registrations/${ev.ids[0]}`).update({ paymentStatus: 'paid' })        // cash taken at the gate is recorded as paid
    expect((await issue(ev.d, ev.ids[0])).status).toBe(201)
  }, T)

  it('a cancelled event generates nothing, by any path, and says so in the review', async () => {
    const ev = await event([named('Asha Roa'), {}], 5)
    const { certificateId } = await issued(ev.d, ev.ids[0])
    await rename(ev.ids[0], 'Asha Rao')
    await db.doc(`events/${ev.slug}`).update({ lifecycleStatus: 'cancelled' })
    expect((await review(ev.d)).blocked).toMatch(/cancelled/)
    for (const r of [await issue(ev.d, ev.ids[1]), await reissue(ev.d, certificateId), await call(post.jobs, { eventId: ev.d }, { scope: 'all' })]) {
      expect(r).toMatchObject({ status: 409, body: { code: 'EVENT_CANCELLED' } })
    }
    expect([await consumed(ev.d), (await verify(certificateId)).state]).toEqual([1, 'valid'])   // what was issued stands
  }, T)

  it('the list is paged, and a filtered page continues where it stopped', async () => {
    const ev = await event(Array.from({ length: 70 }, (_, i) => ({ status: i % 35 === 34 ? 'cancelled' : 'confirmed' })), 0)
    const one = await review(ev.d, '&list=1')
    expect([one.rows.length, !!one.nextCursor]).toEqual([50, true])
    const two = await review(ev.d, `&list=1&cursor=${one.nextCursor}`)
    expect([two.rows.length, two.nextCursor]).toEqual([20, null])
    expect(new Set([...one.rows, ...two.rows].map(r => r.registrationId)).size).toBe(70)
    expect((await review(ev.d, '&list=1&group=cancelled')).rows).toHaveLength(2)
  }, T)

  // ─── Programs ────────────────────────────────────────────────────────────────────────────────

  it('programs: the review, one person and a bulk run agree on design and type', async () => {
    const ev = await event([{ passName: 'Elite' }, { passName: 'Elite' }, { passName: 'Fun' }], 10)
    const elite = await template(ev.d, { isActive: false, layout: design('ELITE') })
    const gone = { id: 'r0', field: 'passType', op: 'eq', value: 'Fun', templateId: 'no-such-template', certificateType: 'volunteer', label: 'Gone' }
    await rules(ev.d, [{ id: 'r1', field: 'passType', op: 'eq', value: 'Elite', templateId: elite, certificateType: 'winner', label: 'Elite' }, gone])

    const r = await review(ev.d)
    expect(r.designs.map(d => [d.templateId, d.certificateType, d.count]).sort()).toEqual([[elite, 'winner', 2], [ev.tpl, 'participation', 1]].sort())
    expect(await issued(ev.d, ev.ids[0])).toMatchObject({ certificateType: 'winner', templateId: elite })
    expect((await generate(ev.d)).results).toMatchObject({ created: 2, alreadyIssued: 1 })
    const certs = await certsOf(ev.d)
    expect(certs.map(c => [c.registrationId, c.certificateType, c.templateId]).sort()).toEqual([
      [ev.ids[0], 'winner', elite], [ev.ids[1], 'winner', elite], [ev.ids[2], 'participation', ev.tpl]])
    expect(await drawn(certs.find(c => c.registrationId === ev.ids[1])!.fileKey)).toContain(hexOf('ELITE'))
    expect(await consumed(ev.d)).toBe(3)

    // "One type for everyone" is an explicit choice, and a second type still has to be confirmed.
    const all = await call(post.jobs, { eventId: ev.d }, { scope: 'all', certificateType: 'participation', applyPrograms: false })
    expect(all).toMatchObject({ status: 409, body: { code: 'DIFFERENT_CERTIFICATE_TYPE' } })
  }, T)

  it('a design that was not approved is never used', async () => {
    const ev = await event([{}], 5)
    const approvedVersionIds = (await review(ev.d)).designs.map(d => d.versionId)
    await store.saveTemplateLayout(ev.d, ev.tpl, UID, design('CHANGED AFTER APPROVAL'))
    for (const r of [await issue(ev.d, ev.ids[0], { approvedVersionIds }), await call(post.jobs, { eventId: ev.d }, { scope: 'all', approvedVersionIds })]) {
      expect(r).toMatchObject({ status: 409, body: { code: 'DESIGN_NOT_APPROVED' } })
    }
    const now = (await review(ev.d)).designs.map(d => d.versionId)
    expect((await generate(ev.d, { approvedVersionIds: now })).results).toMatchObject({ created: 1 })
  }, T)

  // ─── Teams ───────────────────────────────────────────────────────────────────────────────────

  it('a team: active members only, one each, and one member is corrected without touching the others', async () => {
    h.teams = true
    const ev = await event([{ memberModel: 'v2', headcount: 2 }], 5)
    const reg = ev.ids[0]
    const member = (i: number, name: string, status = 'active') => db.doc(`registrationMembers/${reg}_m${i}`).set({
      memberId: `${reg}_m${i}`, registrationId: reg, organizerUid: UID, eventSlug: ev.slug, memberIndex: i, name, email: null, status, ticketCode: `TM${i}`, checkin: { state: 'checked_in' },
    })
    await Promise.all([member(1, 'Lead One'), member(2, 'Second Twoo'), member(3, 'Left Team', 'removed')])
    await db.doc(`registrations/${reg}`).update({ memberIds: [1, 2, 3].map(i => `${reg}_m${i}`) })

    expect((await review(ev.d)).summary.groups).toEqual({ eligible: 2 })
    expect((await generate(ev.d)).results).toMatchObject({ created: 2 })
    const certs = await certsOf(ev.d)
    expect(certs.map(c => c.attendeeName).sort()).toEqual(['Lead One', 'Second Twoo'])
    const second = certs.find(c => c.memberId === `${reg}_m2`)!
    await db.doc(`registrationMembers/${reg}_m2`).update({ name: 'Second Two' })
    const now = (await reissue(ev.d, second.certificateId)).body.certificate as Body
    expect(now).toMatchObject({ attendeeName: 'Second Two', memberId: `${reg}_m2` })
    expect((await certsOf(ev.d)).filter(c => c.status === 'generated').map(c => c.attendeeName).sort()).toEqual(['Lead One', 'Second Two'])
    expect((await review(ev.d)).summary.groups).toEqual({ already_issued: 2 })
    expect(await consumed(ev.d)).toBe(2)

    await db.doc(`registrationMembers/${reg}_m2`).update({ name: 'Third', status: 'removed' })   // has left the team
    expect((await reissue(ev.d, now.certificateId)).status).toBe(409)
  }, T)
})
