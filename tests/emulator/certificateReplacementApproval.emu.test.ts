// The design replacement allowance on REAL Firestore (emulator): 2 free in-place design replacements per certificate, a 3rd
// only after a Super Admin approves the organizer's request, nothing agreed after that. Object storage is an in-memory
// bucket with the provider's semantics. Outbox DELIVERY is stubbed (the message and the in-app item are really staged;
// nothing is sent); the email service and Meta are stubbed and counted. Super Admin identity is stubbed per request.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, layoutOf, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 240_000
const P = `crpa${process.pid}`
const UID = `${P}-org`
const OTHER = `${P}-other`
const ADMIN = `${P}-admin`

const h = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(), puts: 0, scheduled: [] as string[],
  mail: 0, wa: 0, workspace: '',
}))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload: async (i: { type: never; eventSlug: string; id: string; scopeId?: string; body: Uint8Array }) => {
        const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id, ...(i.scopeId ? { scopeId: i.scopeId } : {}) } as never)
        h.puts++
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
vi.mock('@/lib/notifications/outbox', async orig => ({
  ...(await orig<typeof import('@/lib/notifications/outbox')>()),
  scheduleOutboxDelivery: (...ids: string[]) => { h.scheduled.push(...ids) },
}))
vi.mock('@/lib/whatsapp', async orig => ({
  ...(await orig<typeof import('@/lib/whatsapp')>()),
  isMetaConfigured: () => true,
  getMetaProvider: async () => ({ sendTemplate: async () => { h.wa++; return { success: true, messageId: `wamid.${P}.${h.wa}` } } }),
}))
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async () => { h.mail++; return { success: true, messageId: `ses-${P}-${h.mail}` } } },
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: h.workspace, callerUid: h.workspace, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/financialGuard', async orig => {
  const real = await orig<typeof import('@/lib/admin/financialGuard')>()
  const { NextResponse } = await import('next/server')
  return {
    ...real,
    requireSuperAdmin: async (req: Request) => {
      const uid = req.headers.get('x-test-super-admin')
      return uid ? { uid } : { response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
    },
  }
})
vi.mock('@/lib/admin/organizerStatus', async orig => ({
  ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null, isModerated: async () => false,
}))
vi.mock('@/lib/rateLimit', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit/policies')>()), rateLimitedResponse: () => null }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>

describeEmu('Design replacement allowance + Super Admin approval (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let store: typeof import('@/lib/certificates/firestore')
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let verify: typeof import('@/lib/certificates/verify').verifyCertificate
  const post: Record<string, Handler> = {}
  const admin: { list?: Handler; get?: Handler; decide?: Handler } = {}
  const requestIds = new Set<string>()
  let n = 0
  let design = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: Body, superAdmin?: string) => {
    const headers: Record<string, string> = { authorization: 'Bearer t', 'content-type': 'application/json', ...(superAdmin ? { 'x-test-super-admin': superAdmin } : {}) }
    const res = await handler(new NextRequest('http://localhost/x', body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }

  async function event(count: number, owner = UID) {
    h.workspace = owner
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    const shared = { eventDetails: { info: { name: `Approval Run ${k}` }, seo: { urlSlug: slug } }, lifecycleStatus: 'published', status: 'published' }
    await db.doc(`users/${owner}`).set({ name: 'QA Organizer', email: `${owner}@rd.test` }, { merge: true })
    await db.doc(`users/${owner}/eventDrafts/${d}`).set({ id: d, uid: owner, publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`events/${slug}`).set({ uid: owner, draftId: d, slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: owner, certificates: { purchased: count, consumed: 0, onExhausted: 'block' } })
    const tpl = `${P}-tpl-${k}`, tplKey = `events/${d}/certificates/templates/${tpl}.png`
    h.objects.set(tplKey, PNG)
    await db.doc(`certificateTemplates/${tpl}`).set({
      templateId: tpl, eventId: d, organizerUid: owner, createdBy: owner, isActive: true, name: 'Main design', templateType: 'png', fileKey: tplKey,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' },
      layout: layoutOf(textEl('label', 'DESIGN 0', { y: 0.1 }), textEl('name', '{{participantName}}')), schemaVersion: 1,
    })
    await Promise.all(Array.from({ length: count }, (_, i) => db.doc(`registrations/${P}-r${k}-${i}`).set({
      id: `${P}-r${k}-${i}`, organizerUid: owner, eventSlug: slug, eventName: `Approval Run ${k}`, status: 'confirmed', paymentStatus: 'paid',
      checkedIn: true, ticketCode: `T${k}${i}`, attendee: { name: `Person ${i}`, email: `p${k}-${i}@rd.test` },
    })))
    const job = await call(post.jobs, { eventId: d }, { scope: 'all', certificateType: 'participation' })
    expect(job.status, JSON.stringify(job.body)).toBe(201)
    const ctx = await jobsLib.loadEventContext(owner, d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 20; i++) if ((await jobsLib.processJobChunk((job.body.job as { jobId: string }).jobId, ctx.ctx)).done) break
    const certs = (await db.collection('certificates').where('eventId', '==', d).get()).docs.map(x => x.data())
    expect(certs).toHaveLength(count)
    return { d, slug, tpl, owner, ids: certs.map(c => c.certificateId as string).sort() }
  }
  type Ev = Awaited<ReturnType<typeof event>>
  const cert = async (id: string) => (await db.doc(`certificates/${id}`).get()).data()!
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).get('certificates.consumed') as number
  const historyOf = async (d: string, id?: string) => (await db.collection('certificateHistory').where('eventId', '==', d).get()).docs.map(x => x.data())
    .filter(e => !id || e.certificateId === id)
  /** A new design for the event, previewed and approved: returns the version ids to send. */
  async function newDesign(ev: Ev, ids: string[]) {
    h.workspace = ev.owner
    await store.saveTemplateLayout(ev.d, ev.tpl, ev.owner, layoutOf(textEl('label', `DESIGN ${++design}`, { y: 0.1 }), textEl('name', '{{participantName}}')))
    const p = await call(post.regenerate, { eventId: ev.d }, { certificateIds: ids, design: 'current', preview: true })
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    return (p.body.designs as Body[]).map(x => x.versionId as string)
  }
  const replaceOne = (ev: Ev, id: string, approvedVersionIds: string[]) => {
    h.workspace = ev.owner
    return call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'design', approvedVersionIds })
  }
  async function replaceTimes(ev: Ev, id: string, times: number) {
    for (let i = 0; i < times; i++) {
      const r = await replaceOne(ev, id, await newDesign(ev, [id]))
      expect(r.status, JSON.stringify(r.body)).toBe(200)
    }
  }
  const ask = async (ev: Ev, id: string, reason = 'The sponsor logo changed after the event.') => {
    h.workspace = ev.owner
    const r = await call(post.request, { eventId: ev.d }, { certificateId: id, reason })
    if (r.status < 300) requestIds.add((r.body.request as Body).requestId as string)
    return r
  }
  const decide = (id: string, action: 'approve' | 'reject', reason: string, by = ADMIN) => call(admin.decide!, { id }, { action, reason }, by)

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    store   = await import('@/lib/certificates/firestore')
    jobsLib = await import('@/lib/certificates/jobs')
    verify  = (await import('@/lib/certificates/verify')).verifyCertificate
    const E = '@/app/api/organizer/events/[eventId]/certificates'
    post.jobs       = (await import(`${E}/jobs/route`)).POST as never
    post.regenerate = (await import(`${E}/regenerate/route`)).POST as never
    post.reissue    = (await import(`${E}/reissue/route`)).POST as never
    post.request    = (await import(`${E}/replacement-requests/route`)).POST as never
    admin.list   = (await import('@/app/api/admin/certificate-replacements/route')).GET as never
    const one = await import('@/app/api/admin/certificate-replacements/[id]/route')
    admin.get = one.GET as never
    admin.decide = one.POST as never
  }, T)
  beforeEach(() => { h.mail = 0; h.wa = 0; h.puts = 0; h.scheduled = []; h.workspace = UID })
  afterAll(async () => {
    for (const owner of [UID, OTHER]) {
      for (const c of ['certificates', 'certificateJobs', 'certificateTemplates', 'certificateTemplateVersions', 'certificateHistory', 'certificateSettings',
        'eventServiceAllowances', 'registrations', 'certificateClaims', 'certificateReplacementRequests']) {
        for (const x of (await db.collection(c).where('organizerUid', '==', owner).get()).docs) await db.recursiveDelete(x.ref)
      }
      for (const x of (await db.collection('events').where('uid', '==', owner).get()).docs) await db.recursiveDelete(x.ref)
      await db.recursiveDelete(db.doc(`users/${owner}`))
    }
    for (const x of (await db.collection('certificateGenerationLocks').get()).docs) if (x.id.startsWith(P)) await x.ref.delete()
    for (const x of (await db.collection('notificationOutbox').get()).docs) if (x.id.startsWith('cert-replace_')) await db.recursiveDelete(x.ref)
    for (const x of (await db.collection('adminNotifications').get()).docs) if (x.id.startsWith('cert-replace_')) await x.ref.delete()
    for (const id of requestIds) for (const x of (await db.collection('adminAuditLogs').where('entityId', '==', id).get()).docs) await x.ref.delete()
  }, T)

  it('1–2 free, 3rd blocked → request (email + in-app) → pending blocks → approved → exactly one more, same ID/QR/key, no credit, nothing sent', async () => {
    const ev = await event(2)
    const [id, other] = ev.ids
    const was = await cert(id)
    const objectsBefore = [...h.objects.keys()].filter(k => k.endsWith('.pdf')).sort()

    await replaceTimes(ev, id, 2)                                                        // 1st and 2nd: free, no approval
    expect((await cert(id)).designReplacements).toBe(2)

    const v3 = await newDesign(ev, [id])
    const blocked = await replaceOne(ev, id, v3)                                         // 3rd: blocked
    expect(blocked.status).toBe(409)
    expect(blocked.body).toMatchObject({ code: 'DESIGN_REPLACEMENT_LIMIT' })
    expect(blocked.body.error).toMatch(/used its 2 free design replacements/)

    expect((await ask(ev, id, 'no')).status).toBe(400)                                   // a reason is required
    expect((await ask(ev, other)).status).toBe(409)                                      // can still be replaced freely: nothing to ask
    const asked = await ask(ev, id)
    expect(asked.status, JSON.stringify(asked.body)).toBe(201)
    const requestId = (asked.body.request as Body).requestId as string
    expect(asked.body.allowance).toMatchObject({ state: 'pending', canReplace: false })
    // The Super Admins: one email message and one in-app item, staged with the request; delivery scheduled once.
    const outboxId = `cert-replace_${id}_3_1`
    expect(h.scheduled).toEqual([outboxId])
    const msg = (await db.doc(`notificationOutbox/${outboxId}`).get()).data()!
    expect(msg).toMatchObject({ audience: { kind: 'super_admins' }, path: `/admin/certificate-replacements?id=${encodeURIComponent(requestId)}` })
    expect(JSON.stringify(msg)).not.toContain(was.attendeeName as string)                               // no participant data in the email
    expect((await db.doc(`adminNotifications/${outboxId}`).get()).data()).toMatchObject({ kind: 'certificate_replacement' })

    const pending = await replaceOne(ev, id, v3)                                         // pending: still blocked
    expect(pending.status).toBe(409)
    expect(pending.body.error).toMatch(/waiting for approval/)

    // Only a Super Admin reads or decides; never the organizer's own account.
    expect((await call(admin.list!, {}, undefined)).status).toBe(403)
    expect((await call(admin.decide!, { id: requestId }, { action: 'approve', reason: 'ok fine' })).status).toBe(403)
    expect((await decide(requestId, 'approve', 'ok fine', UID)).body).toMatchObject({ code: 'OWN_REQUEST' })
    expect((await decide(requestId, 'approve', '')).status).toBe(400)                    // a reason is required
    const list = await call(admin.list!, {}, undefined, ADMIN)
    expect((list.body.rows as Body[]).find(r => r.requestId === requestId)).toMatchObject({ status: 'pending', certificateId: id, participantName: was.attendeeName })
    const detail = await call(admin.get!, { id: requestId }, undefined, ADMIN)
    expect(detail.body.request).toMatchObject({
      eventName: was.eventName, reason: 'The sponsor logo changed after the event.',
      organizer: { uid: UID, email: `${UID}@rd.test` }, certificate: { replacementsUsed: 2, freeReplacements: 2, approvedExtra: 0 },
    })
    expect(((detail.body.request as Body).history as Body[]).filter(e => e.action === 'design_replaced')).toHaveLength(2)

    const ok = await decide(requestId, 'approve', 'Sponsor change confirmed.')
    expect(ok.body).toMatchObject({ status: 'approved', changed: true })
    expect((await decide(requestId, 'approve', 'again')).body).toMatchObject({ changed: false })   // once
    expect((await decide(requestId, 'reject', 'too late')).status).toBe(409)

    expect((await replaceOne(ev, other, await newDesign(ev, [other]))).status).toBe(200)  // the approval is for `id` only
    const third = await replaceOne(ev, id, await newDesign(ev, [id]))                    // the approved 3rd
    expect(third.status, JSON.stringify(third.body)).toBe(200)
    const fourth = await replaceOne(ev, id, await newDesign(ev, [id]))                   // and no more: a 4th has no policy
    expect(fourth.status).toBe(409)
    expect(fourth.body.error).toMatch(/all the design replacements available/)
    expect((await ask(ev, id)).status).toBe(409)                                         // nor can it be asked for

    const now = await cert(id)
    expect(now).toMatchObject({
      certificateId: id, verificationToken: was.verificationToken, fileKey: was.fileKey, status: 'generated',
      designReplacements: 3, designReplacementGrants: 1, designReplacementRequest: { requestId, status: 'used', decisionReason: 'Sponsor change confirmed.' },
    })
    expect((now.generatedAt as { toMillis(): number }).toMillis()).toBe((was.generatedAt as { toMillis(): number }).toMillis())
    expect((await verify(id)).state).toBe('valid')
    expect([...h.objects.keys()].filter(k => k.endsWith('.pdf')).sort()).toEqual(objectsBefore)   // same keys, no new object
    expect(await consumed(ev.d)).toBe(2)                                                 // no credit
    expect([h.mail, h.wa]).toEqual([0, 0])                                               // nothing to the participant
    expect((await db.collection('certificates').where('eventId', '==', ev.d).get()).size).toBe(2)   // no new record

    const r = (await db.doc(`certificateReplacementRequests/${requestId}`).get()).data()!
    expect(r).toMatchObject({ status: 'used', decidedBy: ADMIN, decisionReason: 'Sponsor change confirmed.', usedBy: UID, reason: 'The sponsor logo changed after the event.' })
    expect(r.decidedAt).toBeTruthy()
    const history = await historyOf(ev.d, id)
    expect(history.filter(e => e.action === 'issued')).toHaveLength(1)
    const designs = history.filter(e => e.action === 'design_replaced')
    expect(designs).toHaveLength(3)
    expect(designs.filter(e => e.requestId === requestId)).toHaveLength(1)
    expect(history.filter(e => e.action === 'design_replacement_requested')).toHaveLength(1)
    expect(history.filter(e => e.action === 'design_replacement_approved')).toMatchObject([{ actorUid: ADMIN, reason: 'Sponsor change confirmed.', requestId }])
    const audit = (await db.collection('adminAuditLogs').where('entityId', '==', requestId).get()).docs.map(x => x.data())
    expect(audit).toMatchObject([{ adminUid: ADMIN, action: 'certificate_replacement.approved', reason: 'Sponsor change confirmed.', entityType: 'certificate_replacement_request' }])
  }, T)

  it('rejected: the reason is kept, replacement stays blocked, and a new request can be made', async () => {
    const ev = await event(1)
    const [id] = ev.ids
    await replaceTimes(ev, id, 2)
    const requestId = ((await ask(ev, id)).body.request as Body).requestId as string
    expect((await decide(requestId, 'reject', 'Use a corrected reissue instead.')).body).toMatchObject({ status: 'rejected', changed: true })
    expect((await decide(requestId, 'approve', 'changed my mind')).status).toBe(409)     // decided once

    const refused = await replaceOne(ev, id, await newDesign(ev, [id]))
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatch(/was not approved: Use a corrected reissue instead\./)
    expect(await cert(id)).toMatchObject({ designReplacements: 2, designReplacementRequest: { status: 'rejected', decisionReason: 'Use a corrected reissue instead.' } })
    expect((await cert(id)).designReplacementGrants ?? 0).toBe(0)

    const again = await ask(ev, id, 'The venue name was wrong on the design.')
    expect(again.status).toBe(201)
    expect(again.body.request).toMatchObject({ requestId: `${id}~3~2`, status: 'pending', attempt: 2 })
    const detail = await call(admin.get!, { id: `${id}~3~2` }, undefined, ADMIN)
    expect((detail.body.request as Body).earlierRequests).toMatchObject([{ requestId, status: 'rejected', decisionReason: 'Use a corrected reissue instead.' }])
    const audit = (await db.collection('adminAuditLogs').where('entityId', '==', requestId).get()).docs.map(x => x.data())
    expect(audit).toMatchObject([{ action: 'certificate_replacement.rejected', reason: 'Use a corrected reissue instead.' }])
  }, T)

  it('concurrent: 5 requests make one; 3 approvals + 2 rejections decide once; 3 replacements use the approval once', async () => {
    const ev = await event(1)
    const [id] = ev.ids
    await replaceTimes(ev, id, 2)
    const asked = await Promise.all(Array.from({ length: 5 }, () => ask(ev, id)))
    expect(asked.map(a => a.status).sort()).toEqual([200, 200, 200, 200, 201])
    expect(new Set(asked.map(a => (a.body.request as Body).requestId))).toEqual(new Set([`${id}~3~1`]))
    expect((await db.collection('certificateReplacementRequests').where('certificateId', '==', id).get()).size).toBe(1)
    expect(h.scheduled).toEqual([`cert-replace_${id}_3_1`])
    expect((await historyOf(ev.d, id)).filter(e => e.action === 'design_replacement_requested')).toHaveLength(1)

    const decisions = await Promise.all([
      decide(`${id}~3~1`, 'approve', 'yes a'), decide(`${id}~3~1`, 'approve', 'yes b'), decide(`${id}~3~1`, 'approve', 'yes c'),
      decide(`${id}~3~1`, 'reject', 'no a'), decide(`${id}~3~1`, 'reject', 'no b'),
    ])
    const changed = decisions.filter(d => d.body.changed === true)
    expect(changed).toHaveLength(1)
    const final = (await db.doc(`certificateReplacementRequests/${id}~3~1`).get()).data()!
    expect((await db.collection('adminAuditLogs').where('entityId', '==', `${id}~3~1`).get()).size).toBe(1)
    if (final.status === 'rejected') {                                                   // a rejection won: no grant, no replacement
      expect((await cert(id)).designReplacementGrants ?? 0).toBe(0)
      return
    }
    expect((await cert(id)).designReplacementGrants).toBe(1)
    const v = await newDesign(ev, [id])
    const runs = await Promise.all([replaceOne(ev, id, v), replaceOne(ev, id, v), replaceOne(ev, id, v)])
    expect(runs.filter(r => r.status === 200).length).toBeGreaterThanOrEqual(1)
    expect((await cert(id)).designReplacements).toBe(3)                                  // the approval was used once
    expect((await historyOf(ev.d, id)).filter(e => e.action === 'design_replaced')).toHaveLength(3)
    expect((await replaceOne(ev, id, await newDesign(ev, [id]))).status).toBe(409)
  }, T)

  it('bulk replacement skips a certificate with no replacement left; cross-event and cross-organizer access is refused', async () => {
    const ev = await event(3)
    const [a, b, c] = ev.ids
    await replaceTimes(ev, a, 2)
    const v = await newDesign(ev, ev.ids)
    h.workspace = UID
    const bulk = await call(post.regenerate, { eventId: ev.d }, { certificateIds: ev.ids, design: 'current', approvedVersionIds: v })
    expect(bulk.body).toMatchObject({ succeeded: 2, failed: 1 })
    expect((bulk.body.results as Body[]).find(r => r.certificateId === a)).toMatchObject({ ok: false })
    expect([(await cert(a)).designReplacements, (await cert(b)).designReplacements, (await cert(c)).designReplacements]).toEqual([2, 1, 1])

    const ev2 = await event(1)                                                            // same organizer, another event
    h.workspace = UID
    expect((await call(post.request, { eventId: ev2.d }, { certificateId: a, reason: 'Wrong event id used here.' })).status).toBe(404)
    const ev3 = await event(1, OTHER)                                                     // another organizer
    h.workspace = OTHER
    expect((await call(post.request, { eventId: ev.d }, { certificateId: a, reason: 'Not my certificate at all.' })).status).toBe(404)
    expect((await call(post.request, { eventId: ev3.d }, { certificateId: a, reason: 'Not my certificate at all.' })).status).toBe(404)
    expect((await call(post.reissue, { eventId: ev3.d }, { certificateId: a, kind: 'design', approvedVersionIds: v })).status).toBe(404)
    expect((await db.collection('certificateReplacementRequests').where('certificateId', '==', a).get()).size).toBe(0)
    // A request of another certificate can't be approved into this one: the grant lives on the requested certificate.
    await replaceTimes(ev, b, 1)
    const rb = ((await ask(ev, b)).body.request as Body).requestId as string
    expect((await decide(rb, 'approve', 'approved for b')).body).toMatchObject({ status: 'approved' })
    expect((await cert(a)).designReplacementGrants ?? 0).toBe(0)
    expect((await replaceOne(ev, a, await newDesign(ev, [a]))).status).toBe(409)
  }, T)

  it('an old pending request stays on the Pending list behind 205 newer decided ones', async () => {
    const { Timestamp } = await import('firebase-admin/firestore')
    const base = Date.now()
    const doc = (id: string, status: string, at: number) => db.doc(`certificateReplacementRequests/${id}`).set({
      certificateId: id.split('~')[0], eventId: `${P}-bulk`, organizerUid: UID, requestedBy: UID, participantName: 'Bulk', certificateType: 'participation',
      attempt: 1, reason: 'bulk seed', status, createdAt: Timestamp.fromMillis(at),
    })
    await doc(`${P}-OLD~3~1`, 'pending', base - 86_400_000)
    for (let i = 0; i < 205; i += 50) {
      const batch = db.batch()
      for (let j = i; j < Math.min(i + 50, 205); j++) {
        batch.set(db.doc(`certificateReplacementRequests/${P}-N${j}~3~1`), {
          certificateId: `${P}-N${j}`, eventId: `${P}-bulk`, organizerUid: UID, requestedBy: UID, participantName: 'Bulk', certificateType: 'participation',
          attempt: 1, reason: 'bulk seed', status: j % 2 ? 'rejected' : 'used', createdAt: Timestamp.fromMillis(base - j),
        })
      }
      await batch.commit()
    }
    const res = await admin.list!(new NextRequest('http://localhost/x?status=pending', { headers: { authorization: 'Bearer t', 'x-test-super-admin': ADMIN } }), { params: Promise.resolve({}) })
    const rows = (await res.json() as { rows: Body[] }).rows
    expect(rows.map(r => r.requestId)).toContain(`${P}-OLD~3~1`)
    expect(rows.every(r => r.status === 'pending')).toBe(true)
  }, T)

  it('corrected-name reissue still makes a new certificate and is not counted as a design replacement', async () => {
    const ev = await event(1)
    const [id] = ev.ids
    await replaceTimes(ev, id, 2)
    await db.doc(`registrations/${(await cert(id)).registrationId}`).update({ 'attendee.name': 'Person Zero Corrected' })
    const r = await call(post.reissue, { eventId: ev.d }, { certificateId: id, kind: 'correction' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    const made = (r.body.certificate as Body).certificateId as string
    expect(made).not.toBe(id)
    expect(await cert(id)).toMatchObject({ status: 'replaced', replacedBy: made, designReplacements: 2 })
    expect((await cert(made)).designReplacements ?? 0).toBe(0)
    expect(await consumed(ev.d)).toBe(1)
  }, T)
})
