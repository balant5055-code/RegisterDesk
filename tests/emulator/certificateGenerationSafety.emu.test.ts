// Certificate generation safety on REAL Firestore (emulator): the confirmation's server count, one generation at a time per
// event (two tabs, two devices, repeated clicks), refresh-safe status, credit use and return, insufficient credits, the four
// selection options, a new attendee after a run, certificates switched off, and design replacement kept apart.
// Object storage is an in-memory bucket; email and Meta are STUBBED: nothing leaves the machine.

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { PNG, layoutOf, textEl } from '../helpers/certificateDesign'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 240_000
const P = `cgs${process.pid}`
const UID = `${P}-org`

const h = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(),
  /** Runs before a PDF upload lands; may throw (a failed upload). */
  beforePut: null as null | ((key: string) => Promise<void>),
  mail: 0, wa: 0,
}))
vi.mock('@/features/platform-storage', async orig => {
  const actual = await orig<typeof import('@/features/platform-storage')>()
  return {
    ...actual,
    storage: {
      upload: async (i: { type: never; eventSlug: string; id: string; scopeId?: string; body: Uint8Array }) => {
        const path = actual.buildObjectKey({ type: i.type, eventSlug: i.eventSlug, objectId: i.id, ...(i.scopeId ? { scopeId: i.scopeId } : {}) } as never)
        if (path.endsWith('.pdf')) await h.beforePut?.(path)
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
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: UID, callerUid: UID, role: 'owner', permissions: ['certificates'], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('@/lib/admin/organizerStatus', async orig => ({
  ...(await orig<typeof import('@/lib/admin/organizerStatus')>()), organizerStatusGuard: async () => null, isModerated: async () => false,
}))
vi.mock('@/lib/rateLimit', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit')>()), checkRateLimit: () => ({ limited: false, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit/policies', async orig => ({ ...(await orig<typeof import('@/lib/rateLimit/policies')>()), rateLimitedResponse: () => null }))

type Body = Record<string, unknown>
type Handler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
const IN_PROGRESS = 'Certificate generation is already in progress for this event. Please wait until the current process is complete before starting another generation.'

describeEmu('Certificate generation safety · credit confirmation · one run at a time (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let jobsLib: typeof import('@/lib/certificates/jobs')
  let outcome: typeof import('@/lib/certificates/jobOutcome').certificateJobOutcome
  const post: Record<string, Handler> = {}
  let n = 0

  const call = async (handler: Handler, params: Record<string, string>, body?: Body) => {
    const res = await handler(new NextRequest('http://localhost/x', body
      ? { method: 'POST', headers: { authorization: 'Bearer t', 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve(params) })
    return { status: res.status, body: await res.json() as Body }
  }

  /** A published event with `count` confirmed registrations (the first `checkedIn` checked in) and `credits` certificate credits. */
  async function event(o: { count: number; credits: number; checkedIn?: number }) {
    const k = ++n, d = `${P}-d${k}`, slug = `${P}-ev${k}`
    const shared = { eventDetails: { info: { name: 'Safety Run' }, seo: { urlSlug: slug } }, lifecycleStatus: 'published', status: 'published' }
    await db.doc(`users/${UID}/eventDrafts/${d}`).set({ id: d, uid: UID, publishedAt: new Date(), publishedSlug: slug, ...shared })
    await db.doc(`events/${slug}`).set({ uid: UID, draftId: d, slug, ...shared })
    await db.doc(`eventServiceAllowances/${d}`).set({ draftId: d, organizerUid: UID, certificates: { purchased: o.credits, consumed: 0, onExhausted: 'block' } })
    const tpl = `${P}-tpl-${k}`, tplKey = `events/${d}/certificates/templates/${tpl}.png`
    h.objects.set(tplKey, PNG)
    await db.doc(`certificateTemplates/${tpl}`).set({
      templateId: tpl, eventId: d, organizerUid: UID, createdBy: UID, isActive: true, name: 'Main design', templateType: 'png', fileKey: tplKey,
      fileName: 'a.png', fileSize: 10, dimensions: { width: 800, height: 600, unit: 'px' }, layout: layoutOf(textEl('name', '{{participantName}}')), schemaVersion: 1,
    })
    const ids: string[] = []
    for (let i = 0; i < o.count; i++) ids.push(await person(k, slug, i, i < (o.checkedIn ?? o.count)))
    return { d, slug, k, ids }
  }
  async function person(k: number, slug: string, i: number, checkedIn = true) {
    const id = `${P}-r${k}-${String(i).padStart(2, '0')}`
    await db.doc(`registrations/${id}`).set({
      id, organizerUid: UID, eventSlug: slug, eventName: 'Safety Run', status: 'confirmed', paymentStatus: 'paid',
      checkedIn, ticketCode: `T${k}${i}`, attendee: { name: `Person ${i}`, email: `p${k}-${i}@rd.test` },
    })
    return id
  }
  const quote = async (d: string, body: Body) => call(post.jobs, { eventId: d }, { certificateType: 'participation', ...body, dryRun: true })
  const start = (d: string, body: Body) => call(post.jobs, { eventId: d }, { certificateType: 'participation', ...body })
  async function drive(d: string, jobId: string) {
    const ctx = await jobsLib.loadEventContext(UID, d)
    if (!ctx.ok) throw new Error('no event')
    for (let i = 0; i < 40; i++) if ((await jobsLib.processJobChunk(jobId, ctx.ctx)).done) break
    return (await db.doc(`certificateJobs/${jobId}`).get()).data() as Body & { results: Body; status: string; counts: Body }
  }
  const certsOf = async (d: string) => (await db.collection('certificates').where('eventId', '==', d).get()).docs.map(x => x.data())
  const jobsOf = async (d: string) => (await db.collection('certificateJobs').where('eventId', '==', d).get()).docs.map(x => x.data())
  const consumed = async (d: string) => (await db.doc(`eventServiceAllowances/${d}`).get()).get('certificates.consumed') as number
  const jobIdOf = (r: { body: Body }) => (r.body.job as { jobId: string }).jobId

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    jobsLib = await import('@/lib/certificates/jobs')
    outcome = (await import('@/lib/certificates/jobOutcome')).certificateJobOutcome
    const E = '@/app/api/organizer/events/[eventId]/certificates'
    post.jobs       = (await import(`${E}/jobs/route`)).POST as never
    post.issue      = (await import(`${E}/issue/route`)).POST as never
    post.cancel     = (await import(`${E}/jobs/[jobId]/cancel/route`)).POST as never
    post.regenerate = (await import(`${E}/regenerate/route`)).POST as never
  }, T)
  beforeEach(() => { h.beforePut = null; h.mail = 0; h.wa = 0 })
  afterAll(async () => {
    for (const c of ['certificates', 'certificateJobs', 'certificateTemplates', 'certificateTemplateVersions', 'certificateHistory', 'certificateSettings',
      'eventServiceAllowances', 'registrations', 'certificateClaims', 'certificateGenerationLocks', 'teamAuditLogs']) {
      for (const x of (await db.collection(c).where('organizerUid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    }
    for (const x of (await db.collection('events').where('uid', '==', UID).get()).docs) await db.recursiveDelete(x.ref)
    await db.recursiveDelete(db.doc(`users/${UID}`))
  }, T)

  it('10 credits, 10 attendees: the count, one run, a second attempt answered with it, then options available again', async () => {
    const ev = await event({ count: 10, credits: 10 })
    // 2 · the confirmation's numbers come from the server, and counting creates, reserves and locks nothing
    const q = await quote(ev.d, { scope: 'all' })
    expect(q.status, JSON.stringify(q.body)).toBe(200)
    expect(q.body.quote).toEqual({ available: 10, selected: 10, alreadyIssued: 0, toGenerate: 10, exact: true })
    expect([(await jobsOf(ev.d)).length, await consumed(ev.d), (await db.doc(`certificateGenerationLocks/${ev.d}`).get()).exists]).toEqual([0, 0, false])

    // 1 · the run starts
    const first = await start(ev.d, { scope: 'all' })
    expect(first.status, JSON.stringify(first.body)).toBe(201)
    // 3/6 · while it is pending, any other attempt — the same option, another option, a single issue, a count — gets it back
    for (const again of [await start(ev.d, { scope: 'all' }), await start(ev.d, { scope: 'checked_in' }), await start(ev.d, { scope: 'selected', registrationIds: ev.ids.slice(0, 2) }),
      await call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[0], certificateType: 'participation' }), await quote(ev.d, { scope: 'all' })]) {
      expect(again.status).toBe(409)
      expect(again.body).toMatchObject({ code: 'GENERATION_IN_PROGRESS', error: IN_PROGRESS, job: { jobId: jobIdOf(first), status: 'pending' } })
    }
    expect(await jobsOf(ev.d)).toHaveLength(1)
    expect(await certsOf(ev.d)).toHaveLength(0)                                         // the single issue made nothing either

    // 5 · a reload reads the run back from the server (the list the panel loads), still running
    const listed = await call((await import('@/app/api/organizer/events/[eventId]/certificates/jobs/route')).GET as never, { eventId: ev.d })
    expect((listed.body.jobs as Body[]).filter(j => j.status === 'pending' || j.status === 'processing').map(j => j.jobId)).toEqual([jobIdOf(first)])

    const done = await drive(ev.d, jobIdOf(first))
    expect(done.status).toBe('completed')
    expect(done.results).toMatchObject({ created: 10, creditsRemaining: 0 })
    expect(outcome(done as never).label).toBe('Completed')
    expect([(await certsOf(ev.d)).length, await consumed(ev.d), h.mail, h.wa]).toEqual([10, 10, 0, 0])

    // 13 · after it ends the options work again; everyone already has one, so nothing new and no credit
    const after = await quote(ev.d, { scope: 'all' })
    expect(after.body.quote).toEqual({ available: 0, selected: 10, alreadyIssued: 10, toGenerate: 0, exact: true })
    const rerun = await start(ev.d, { scope: 'all' })
    expect(rerun.status, JSON.stringify(rerun.body)).toBe(201)
    const nothing = await drive(ev.d, jobIdOf(rerun))
    expect(nothing.results).toMatchObject({ alreadyIssued: 10 })
    expect(nothing.results.created ?? 0).toBe(0)
    expect(outcome(nothing as never).label).toBe('Nothing new to generate')
    expect([(await certsOf(ev.d)).length, await consumed(ev.d)]).toEqual([10, 10])     // 15 · no duplicates, no second charge

    // 14 · a new attendee registers: only they are new, and they get one if a credit is there
    await db.doc(`eventServiceAllowances/${ev.d}`).update({ 'certificates.purchased': 11 })
    await person(ev.k, ev.slug, 10)
    expect((await quote(ev.d, { scope: 'all' })).body.quote).toEqual({ available: 1, selected: 11, alreadyIssued: 10, toGenerate: 1, exact: true })
    const late = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'all' })))
    expect(late.results).toMatchObject({ created: 1, alreadyIssued: 10 })
    expect([(await certsOf(ev.d)).length, await consumed(ev.d)]).toEqual([11, 11])
  }, T)

  it('4 · two tabs / devices / repeated clicks at the same moment: exactly one run, every other answer names it', async () => {
    const ev = await event({ count: 6, credits: 6 })
    const answers = await Promise.all([
      ...Array.from({ length: 4 }, () => start(ev.d, { scope: 'all' })),
      start(ev.d, { scope: 'checked_in' }), start(ev.d, { scope: 'selected', registrationIds: ev.ids }),
    ])
    const made = answers.filter(a => a.status === 201)
    expect(made).toHaveLength(1)
    const refused = answers.filter(a => a.status === 409)
    expect(refused).toHaveLength(5)
    for (const r of refused) expect(r.body).toMatchObject({ code: 'GENERATION_IN_PROGRESS', job: { jobId: jobIdOf(made[0]) } })
    expect(await jobsOf(ev.d)).toHaveLength(1)
    // two workers driving the one job at once still make each certificate once and charge once
    await Promise.all([drive(ev.d, jobIdOf(made[0])), drive(ev.d, jobIdOf(made[0]))])
    const certs = await certsOf(ev.d)
    expect(new Set(certs.map(c => c.registrationId)).size).toBe(6)
    expect([certs.length, await consumed(ev.d)]).toEqual([6, 6])
  }, T)

  // ── Release gate: one job per event under heavier and mixed concurrency ─────────────────────────────────────────────
  const holding = async (d: string) => {
    const { holdsEvent } = await import('@/lib/certificates/generationLock')
    return (await jobsOf(d)).filter(j => holdsEvent(j as never))
  }

  it('20 starts at the same moment: one run, 19 answers naming it, none failing under transaction contention', async () => {
    const ev = await event({ count: 3, credits: 3 })
    const scopes: Body[] = [{ scope: 'all' }, { scope: 'checked_in' }, { scope: 'selected', registrationIds: ev.ids }]
    const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => start(ev.d, scopes[i % 3])))
    expect(answers.map(a => a.status).sort()).toEqual([201, ...Array(19).fill(409)])
    const id = jobIdOf(answers.find(a => a.status === 201)!)
    for (const r of answers.filter(a => a.status === 409)) expect(r.body).toMatchObject({ code: 'GENERATION_IN_PROGRESS', job: { jobId: id } })
    expect(await jobsOf(ev.d)).toHaveLength(1)
    expect((await db.doc(`certificateGenerationLocks/${ev.d}`).get()).get('jobId')).toBe(id)
  }, T)

  it('starts racing the cancel of a queued run: never two runs holding the event, at most one new run', async () => {
    const ev = await event({ count: 2, credits: 2 })
    const first = jobIdOf(await start(ev.d, { scope: 'all' }))
    const [cancelled, ...answers] = await Promise.all([
      call(post.cancel, { eventId: ev.d, jobId: first }, {}),
      ...Array.from({ length: 6 }, () => start(ev.d, { scope: 'all' })),
    ])
    expect(cancelled.status).toBeLessThan(300)
    const made = answers.filter(a => a.status === 201)
    expect(made.length).toBeLessThanOrEqual(1)
    expect(answers.every(a => a.status === 201 || a.status === 409)).toBe(true)
    const held = await holding(ev.d)
    expect(held.length).toBe(made.length)
    if (made.length) expect(held[0].jobId).toBe(jobIdOf(made[0]))
    // whatever the interleaving, the event is free or held by exactly one run afterwards — and one more start is decided by it
    const next = await start(ev.d, { scope: 'all' })
    expect(next.status).toBe(made.length ? 409 : 201)
    expect((await holding(ev.d)).length).toBe(1)
  }, T)

  it('starts racing the end of a run: at most one new run, and it starts only once the first no longer holds the event', async () => {
    const ev = await event({ count: 4, credits: 8 })
    const first = jobIdOf(await start(ev.d, { scope: 'all' }))
    const [done, ...answers] = await Promise.all([drive(ev.d, first), ...Array.from({ length: 5 }, () => start(ev.d, { scope: 'all' }))])
    expect(done.status).toBe('completed')
    expect(answers.filter(a => a.status === 201).length).toBeLessThanOrEqual(1)
    expect(answers.every(a => a.status === 201 || a.status === 409)).toBe(true)
    expect((await holding(ev.d)).length).toBeLessThanOrEqual(1)
    // the first run made each certificate once and charged once; a second run (if any) finds nothing new to make
    const certs = await certsOf(ev.d)
    expect([new Set(certs.map(c => c.registrationId)).size, certs.length, await consumed(ev.d)]).toEqual([4, 4, 4])
  }, T)

  it('single issues racing bulk starts: one run, each certificate made once, credits charged exactly once each', async () => {
    const ev = await event({ count: 4, credits: 4 })
    const answers = await Promise.all([
      ...Array.from({ length: 3 }, () => start(ev.d, { scope: 'all' })),
      call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[0] }),
      call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[0] }),
      call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[1] }),
    ])
    const starts = answers.slice(0, 3), issues = answers.slice(3)
    expect(starts.filter(a => a.status === 201)).toHaveLength(1)
    expect(issues.every(a => [200, 201, 409].includes(a.status))).toBe(true)
    expect(await jobsOf(ev.d)).toHaveLength(1)
    await drive(ev.d, jobIdOf(starts.find(a => a.status === 201)!))
    const certs = await certsOf(ev.d)
    expect([new Set(certs.map(c => c.registrationId)).size, certs.length, await consumed(ev.d)]).toEqual([4, 4, 4])
  }, T)

  it('9–12 · All confirmed, Checked-in, Selected and Single are counted as the run would treat them', async () => {
    // 6 attendees, 3 checked in; two already have a certificate (one of them checked in)
    const ev = await event({ count: 6, credits: 20, checkedIn: 3 })
    const pre = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'selected', registrationIds: [ev.ids[0], ev.ids[4]] })))
    expect(pre.results).toMatchObject({ created: 2 })
    expect((await quote(ev.d, { scope: 'all' })).body.quote).toEqual({ available: 18, selected: 6, alreadyIssued: 2, toGenerate: 4, exact: true })
    expect((await quote(ev.d, { scope: 'checked_in' })).body.quote).toEqual({ available: 18, selected: 3, alreadyIssued: 1, toGenerate: 2, exact: true })
    // a foreign id is not counted at all
    expect((await quote(ev.d, { scope: 'selected', registrationIds: [ev.ids[0], ev.ids[1], ev.ids[5], 'not-a-registration'] })).body.quote)
      .toEqual({ available: 18, selected: 3, alreadyIssued: 1, toGenerate: 2, exact: true })
    expect((await quote(ev.d, { scope: 'single', registrationIds: [ev.ids[4]] })).body.quote).toEqual({ available: 18, selected: 1, alreadyIssued: 1, toGenerate: 0, exact: true })
    expect((await quote(ev.d, { scope: 'single', registrationIds: [ev.ids[3]] })).body.quote).toEqual({ available: 18, selected: 1, alreadyIssued: 0, toGenerate: 1, exact: true })

    const checkedIn = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'checked_in' })))
    expect(checkedIn.results).toMatchObject({ created: 2, alreadyIssued: 1 })
    const single = await call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[3], certificateType: 'participation' })
    expect(single.status, JSON.stringify(single.body)).toBeLessThan(300)
    expect(single.body.created).toBe(true)
    const all = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'all' })))
    expect(all.results).toMatchObject({ created: 1, alreadyIssued: 5 })
    expect([(await certsOf(ev.d)).length, await consumed(ev.d), h.mail, h.wa]).toEqual([6, 6, 0, 0])
  }, T)

  it('8 · more attendees than credits: the shortage is counted and refused; "Generate X now" makes exactly X', async () => {
    const ev = await event({ count: 5, credits: 3 })
    expect((await quote(ev.d, { scope: 'all' })).body.quote).toEqual({ available: 3, selected: 5, alreadyIssued: 0, toGenerate: 5, exact: true })
    const refused = await start(ev.d, { scope: 'all' })
    expect(refused).toMatchObject({ status: 402, body: { code: 'CERTIFICATE_CAPACITY_REQUIRED', capacity: { available: 3, required: 5, shortfall: 2 } } })
    expect([(await jobsOf(ev.d)).length, (await db.doc(`certificateGenerationLocks/${ev.d}`).get()).exists]).toEqual([0, false])   // no silent partial run
    const limited = await start(ev.d, { scope: 'all', limitToCredits: true })
    expect(limited.status).toBe(201)
    const job = await drive(ev.d, jobIdOf(limited))
    expect(job.results).toMatchObject({ created: 3, noCredits: 2, creditsRemaining: 0 })
    expect(outcome(job as never).label).toBe('Generated as many as credits allowed')   // never a plain "Completed"
    expect([(await certsOf(ev.d)).length, await consumed(ev.d)]).toEqual([3, 3])
  }, T)

  it('7 · a certificate that fails returns its credit; the run says "Partly completed"; running again finishes it', async () => {
    const ev = await event({ count: 5, credits: 5 })
    let failed = ''
    h.beforePut = async key => { if (!failed) { failed = key; throw new Error('upload failed') } }
    const job = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'all' })))
    expect(job.results).toMatchObject({ created: 4, failed: 1, creditsReturned: 1 })
    expect(outcome(job as never).label).toBe('Partly completed')
    expect(await consumed(ev.d)).toBe(4)                                                 // the failed one used no credit
    h.beforePut = null
    const again = await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'all' })))
    expect(again.results).toMatchObject({ created: 1, alreadyIssued: 4 })
    expect([(await certsOf(ev.d)).filter(c => c.status === 'generated').length, await consumed(ev.d)]).toEqual([5, 5])
  }, T)

  it('a cancelled run frees the event at once; a run on another event is never in the way', async () => {
    const a = await event({ count: 2, credits: 2 }), b = await event({ count: 2, credits: 2 })
    const ja = await start(a.d, { scope: 'all' })
    expect((await start(b.d, { scope: 'all' })).status).toBe(201)                     // per event
    expect((await call(post.cancel, { eventId: a.d, jobId: jobIdOf(ja) }, {})).status).toBeLessThan(300)
    expect((await start(a.d, { scope: 'all' })).status).toBe(201)
  }, T)

  it('16 · certificates switched off in Settings: the existing refusal, for the count and the run; nothing is locked', async () => {
    const ev = await event({ count: 2, credits: 2 })
    await db.doc(`certificateSettings/${ev.d}`).set({ eventId: ev.d, organizerUid: UID, enabled: false, enabledSetByOrganizer: true })
    for (const r of [await quote(ev.d, { scope: 'all' }), await start(ev.d, { scope: 'all' }), await call(post.issue, { eventId: ev.d }, { registrationId: ev.ids[0] })]) {
      expect(r).toMatchObject({ status: 409, body: { code: 'CERTIFICATES_SWITCHED_OFF' } })
    }
    expect([(await jobsOf(ev.d)).length, (await db.doc(`certificateGenerationLocks/${ev.d}`).get()).exists]).toEqual([0, false])
  }, T)

  it('17 · design replacement stays separate: no credit, no generation job, and it does not hold the generation lock', async () => {
    const ev = await event({ count: 3, credits: 3 })
    await drive(ev.d, jobIdOf(await start(ev.d, { scope: 'all' })))
    const ids = (await certsOf(ev.d)).map(c => c.certificateId as string)
    await (await import('@/lib/certificates/firestore')).saveTemplateLayout(ev.d, `${P}-tpl-${ev.k}`, UID, layoutOf(textEl('name', '{{participantName}}'), textEl('l', 'NEW', { y: 0.1 })))
    const preview = await call(post.regenerate, { eventId: ev.d }, { certificateIds: ids, design: 'current', preview: true })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const replaced = await call(post.regenerate, { eventId: ev.d }, { certificateIds: ids, design: 'current', approvedVersionIds: (preview.body.designs as Body[]).map(x => x.versionId) })
    expect(replaced.body, JSON.stringify(replaced.body)).toMatchObject({ succeeded: 3, failed: 0 })
    expect([await consumed(ev.d), (await jobsOf(ev.d)).length, (await certsOf(ev.d)).length]).toEqual([3, 1, 3])
    expect((await start(ev.d, { scope: 'all' })).status).toBe(201)                    // generation is free to start afterwards
  }, T)

  // ─── Stale-job recovery (the job kernel's lease decides who is processing) ───────────────────────────────────────
  const kernel = () => import('@/lib/jobs/kernel')
  const lockOf = (r: { body: Body }) => jobIdOf(r)
  const jobDoc = async (id: string) => (await db.doc(`certificateJobs/${id}`).get()).data() as Body & { recoveries?: Record<string, Body>; stalled?: boolean; status: string; lockedUntil: unknown }
  /** A worker takes the lease and stops without committing (a crash): its lease is then in the past. */
  async function crashedWorker(jobId: string, agoMs = 1000) {
    const lease = await (await kernel()).leaseJob('certificateJobs', jobId, 120_000)
    expect(lease.proceed).toBe(true)
    const { Timestamp } = await import('firebase-admin/firestore')
    const expiredAt = Date.now() - agoMs
    await db.doc(`certificateJobs/${jobId}`).update({ lockedUntil: Timestamp.fromMillis(expiredAt) })
    return { tag: (lease as { leaseTag: number }).leaseTag, expiredAt }
  }

  it('5 · a queued job nobody started: any driver starts it, nothing to recover, and the event is free when it ends', async () => {
    const ev = await event({ count: 3, credits: 3 })
    const queued = await start(ev.d, { scope: 'all' })
    expect((await jobDoc(lockOf(queued))).status).toBe('pending')
    expect((await start(ev.d, { scope: 'all' })).status).toBe(409)                   // still holds the event
    const done = await drive(ev.d, lockOf(queued))                                     // the cron / an opened Certificate Centre
    expect(done).toMatchObject({ status: 'completed', results: { created: 3 } })
    expect((await jobDoc(lockOf(queued))).recoveries).toBeUndefined()                  // starting a queued job is not a recovery
    expect((await start(ev.d, { scope: 'all' })).status).toBe(201)
  }, T)

  it('6 · a worker that crashed mid-run: the next driver takes over from the last commit, records it, and nothing is made or charged twice', async () => {
    const ev = await event({ count: 6, credits: 6 })
    for (const id of ev.ids.slice(0, 3)) expect((await call(post.issue, { eventId: ev.d }, { registrationId: id, certificateType: 'participation' })).body.created).toBe(true)
    const run = await start(ev.d, { scope: 'all' })
    const crash = await crashedWorker(lockOf(run))
    const done = await drive(ev.d, lockOf(run))
    expect(done).toMatchObject({ status: 'completed', results: { created: 3, alreadyIssued: 3 } })
    const history = Object.values((await jobDoc(lockOf(run))).recoveries ?? {})
    expect(history).toEqual([{ at: expect.any(Number), leaseExpiredAt: crash.expiredAt, processed: 0, cursor: null, action: 'resumed' }])
    // the crashed worker coming back can never commit: its lease was taken over (fencing)
    const late = await (await kernel()).commitChunk('certificateJobs', lockOf(run), { deltaProcessed: 6, deltaSucceeded: 6, deltaFailed: 0, cursor: null, lastError: null, finished: true, leaseMs: 1000, expectedLeaseTag: crash.tag })
    expect(late.fenced).toBe(true)
    const certs = await certsOf(ev.d)
    expect([certs.length, new Set(certs.map(c => c.registrationId)).size, await consumed(ev.d)]).toEqual([6, 6, 6])   // 9 · credits exact
    expect((await start(ev.d, { scope: 'all' })).status).toBe(201)
  }, T)

  it('7 · a worker that is processing is never displaced: no takeover, the event stays locked, cancel waits for its page', async () => {
    const ev = await event({ count: 4, credits: 4 })
    const run = await start(ev.d, { scope: 'all' })
    const lease = await (await kernel()).leaseJob('certificateJobs', lockOf(run), 120_000)   // a live worker
    expect(lease.proceed).toBe(true)
    const tag = (lease as { leaseTag: number }).leaseTag
    const ctx = await jobsLib.loadEventContext(UID, ev.d)
    if (!ctx.ok) throw new Error('no event')
    expect(await jobsLib.processJobChunk(lockOf(run), ctx.ctx)).toMatchObject({ done: false, reason: 'busy', processed: 0 })
    expect((await jobDoc(lockOf(run))).recoveries).toBeUndefined()
    expect((await start(ev.d, { scope: 'all' })).status).toBe(409)
    // cancelled while it works: it keeps its lease and the event stays locked until it has committed its page
    expect((await call(post.cancel, { eventId: ev.d, jobId: lockOf(run) }, {})).body).toEqual({ status: 'cancelled' })
    const after = await jobDoc(lockOf(run))
    expect([after.status, (after.lockedUntil as { toMillis(): number }).toMillis()]).toEqual(['cancelled', tag])
    expect(await start(ev.d, { scope: 'all' })).toMatchObject({ status: 409, body: { code: 'GENERATION_IN_PROGRESS', error: expect.stringContaining('finishing the certificates') } })
    const page = await (await kernel()).commitChunk('certificateJobs', lockOf(run), { deltaProcessed: 0, deltaSucceeded: 0, deltaFailed: 0, cursor: null, lastError: null, finished: false, leaseMs: 120_000, expectedLeaseTag: tag })
    expect(page).toMatchObject({ fenced: false, status: 'cancelled' })                 // its page commits; the job ends there
    expect((await jobDoc(lockOf(run))).lockedUntil).toBeNull()
    expect((await start(ev.d, { scope: 'all' })).status).toBe(201)
    expect(await consumed(ev.d)).toBe(0)
  }, T)

  it('8 · concurrent recoverers of one crashed run: one takeover recorded, one worker processes, no second job, credits exact', async () => {
    const ev = await event({ count: 8, credits: 8 })
    const run = await start(ev.d, { scope: 'all' })
    await crashedWorker(lockOf(run))
    const ctx = await jobsLib.loadEventContext(UID, ev.d)
    if (!ctx.ok) throw new Error('no event')
    const [answers, posts] = await Promise.all([
      Promise.all(Array.from({ length: 4 }, () => jobsLib.processJobChunk(lockOf(run), ctx.ctx))),
      Promise.all(Array.from({ length: 3 }, () => start(ev.d, { scope: 'all' }))),
    ])
    expect(posts.map(p => p.status)).toEqual([409, 409, 409])
    expect(answers.filter(a => a.processed > 0)).toHaveLength(1)
    expect(Object.values((await jobDoc(lockOf(run))).recoveries ?? {})).toHaveLength(1)
    await drive(ev.d, lockOf(run))
    expect(await jobsOf(ev.d)).toHaveLength(1)
    const certs = await certsOf(ev.d)
    expect([certs.length, new Set(certs.map(c => c.registrationId)).size, await consumed(ev.d)]).toEqual([8, 8, 8])
  }, T)

  it('a run that keeps stopping at the same point is held, not resumed: the event stays locked with a clear message until it is cancelled', async () => {
    const ev = await event({ count: 3, credits: 3 })
    const run = await start(ev.d, { scope: 'all' })
    const { claimTakeover, MAX_TAKEOVERS_WITHOUT_PROGRESS } = await import('@/lib/certificates/generationLock')
    const answers: string[] = []
    for (let i = 0; i <= MAX_TAKEOVERS_WITHOUT_PROGRESS; i++) { await crashedWorker(lockOf(run), 1000 + i); answers.push(await claimTakeover(lockOf(run))) }
    expect(answers).toEqual(['proceed', 'proceed', 'proceed', 'stalled'])
    const held = await jobDoc(lockOf(run))
    expect([held.status, held.stalled]).toEqual(['processing', true])
    expect(Object.values(held.recoveries ?? {}).map(r => r.action).sort()).toEqual(['held', 'resumed', 'resumed', 'resumed'])
    const ctx = await jobsLib.loadEventContext(UID, ev.d)
    if (!ctx.ok) throw new Error('no event')
    expect(await jobsLib.processJobChunk(lockOf(run), ctx.ctx)).toEqual({ done: false, status: 'processing', processed: 0, reason: 'stalled' })
    expect([(await certsOf(ev.d)).length, await consumed(ev.d)]).toEqual([0, 0])
    expect(await start(ev.d, { scope: 'all' })).toMatchObject({ status: 409, body: { error: expect.stringContaining('could not be resumed safely') } })
    expect((await call(post.cancel, { eventId: ev.d, jobId: lockOf(run) }, {})).body).toEqual({ status: 'cancelled' })   // no live worker: freed at once
    const fresh = await drive(ev.d, lockOf(await start(ev.d, { scope: 'all' })))
    expect(fresh.results).toMatchObject({ created: 3 })
    expect(await consumed(ev.d)).toBe(3)
  }, T)
})
