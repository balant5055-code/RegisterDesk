// RD-E360-P5 · Event 360 Governance on REAL Firestore (emulator), through the real routes.
//
//   • Super Admin only: every governance read and change refuses a plain admin, an organizer and an anonymous caller
//   • five independent service restrictions: reason required, atomic append-only audit, no change when the audit fails,
//     the organizer's settings / allowances / other controls untouched, another event untouched
//   • registrations: the gate, createRegistration (every source) and the waitlist invitation refuse while restricted
//   • moderation and email provider: change + audit commit together or not at all
//   • history: paged through ties without loss or repeats, scoped to the event and its owner, no contact details
//
// Nothing leaves the process: the email engine is stubbed, no WhatsApp or payment code runs.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const describeEmu = process.env.FIRESTORE_EMULATOR_HOST ? describe : describe.skip
const T = 120_000
const P = `e360g${process.pid}`
const SUPER = `${P}-super`, ADMIN = `${P}-admin`, ORG = `${P}-org`, OTHER = `${P}-other`
const EMAIL = `priya.${P}@example.org`, PHONE = '+91 98765 43210'

const h = vi.hoisted(() => ({ who: '', failAudit: false, emails: 0 }))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => (h.who.endsWith('-super') ? h.who : null),
  resolveSuperAdminUid: async () => (h.who.endsWith('-super') ? h.who : null),
  legacyAdminClaimOnly: async () => h.who.endsWith('-admin'),
}))
vi.mock('@/lib/admin/audit', async orig => {
  const real = await orig<typeof import('@/lib/admin/audit')>()
  return { ...real, stageAdminAudit: (...a: Parameters<typeof real.stageAdminAudit>) => { if (h.failAudit) throw new Error('audit unavailable'); return real.stageAdminAudit(...a) } }
})
vi.mock('@/lib/notifications', async orig => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  notificationEngine: { isAvailable: () => true, send: async () => { h.emails++; return { success: true } } },
}))
vi.mock('@/lib/team/workspace', async orig => ({
  ...(await orig<typeof import('@/lib/team/workspace')>()),
  authorizeWorkspace: async () => ({ ok: true, status: 200, error: '', workspaceUid: h.who, callerUid: h.who, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false }),
}))
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => undefined }))
vi.mock('@/lib/integrations/webhooks', () => ({ enqueueWebhook: async () => {} }))
vi.mock('@/lib/crm/service', () => ({ crmRecordCheckIn: () => {}, crmRecordRegistration: () => {} }))

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Handler = (r: NextRequest, c: never) => Promise<Response>

describeEmu('RD-E360-P5 · Event 360 governance on the emulator', () => {
  let db: import('firebase-admin/firestore').Firestore
  let FS: typeof import('firebase-admin/firestore')
  let restrictions: { GET: Handler; POST: Handler }, governance: { GET: Handler }, timeline: { GET: Handler }
  let eventRoute: { PATCH: Handler }, provider: { PATCH: Handler }, promote: { POST: Handler }
  let regs: typeof import('@/lib/firebase/firestore/registrations')
  let gate: typeof import('@/lib/registrations/gate')
  const trees = new Set<string>()
  let n = 0

  const put = async (p: string, d: Json) => { trees.add(p); await db.doc(p).set(d) }
  const call = async (fn: Handler, slug: string, o: { as?: string; body?: unknown; qs?: string; method?: string; params?: Json } = {}) => {
    h.who = o.as ?? SUPER
    const r = await fn(new NextRequest(`http://x/api/t${o.qs ? `?${o.qs}` : ''}`, {
      method: o.method ?? (o.body === undefined ? 'GET' : 'POST'), headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    }), { params: Promise.resolve(o.params ?? { slug }) } as never)
    return { status: r.status, body: await r.json() as Json }
  }
  const audits = async (slug: string) => (await db.collection('adminAuditLogs').where('entityId', '==', slug).get()).docs.map(d => { trees.add(d.ref.path); return { id: d.id, ...d.data() } as Json })
  const restrict = (slug: string, service: string, restricted = true, reason = 'Policy review in progress') => call(restrictions.POST, slug, { body: { service, restricted, reason } })
  const controls = async (slug: string) => (await db.doc(`eventAdminControls/${slug}`).get()).data()

  async function event(o: Json = {}) {
    const slug = `${P}-ev${++n}`, draftId = `${P}-d${n}`
    trees.add(`eventAdminControls/${slug}`); trees.add(`registrationCounters/${slug}`); trees.add(`waitlistCounters/${slug}`)
    const doc = {
      uid: ORG, draftId, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: null,
      pricing: { whatsappEnabled: true, passes: [{ id: 'p1', name: 'General', price: 0, unlimited: true, quantity: null, status: 'active', visibility: 'public' }] },
      eventDetails: { info: { name: 'Governed' }, schedule: { startDate: '2099-12-31', startTime: '09:00', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: [] }, accessControl: { type: 'open', confirmationMode: 'auto' }, ...o,
    }
    await put(`events/${slug}`, doc)
    await put(`users/${ORG}/eventDrafts/${draftId}`, { ...doc, id: draftId })
    await put(`eventServiceAllowances/${draftId}`, { draftId, organizerUid: ORG, whatsapp: { purchased: 10, consumed: 3 } })
    return { slug, draftId }
  }
  const register = (slug: string, source: string, key?: string) => regs.createRegistration({
    eventSlug: slug, passId: 'p1', passName: 'General', passCapacity: null, eventName: 'Governed', organizerUid: ORG,
    attendee: { name: 'Asha Synthetic', email: `a${++n}.${P}@example.test` }, approvalMode: 'auto', registrationSource: source,
    paymentStatusOverride: 'not_required', amountPaise: 0, ...(key ? { idempotencyKey: key } : {}),
  } as never).then(r => { trees.add(`registrations/${r.registrationId}`); return r })

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    FS = await import('firebase-admin/firestore')
    restrictions = await import('@/app/api/admin/events/[slug]/service-restrictions/route') as never
    governance = await import('@/app/api/admin/events/[slug]/governance/route') as never
    timeline = await import('@/app/api/admin/events/[slug]/timeline/route') as never
    eventRoute = await import('@/app/api/admin/events/[slug]/route') as never
    provider = await import('@/app/api/admin/events/[slug]/email-provider/route') as never
    promote = await import('@/app/api/organizer/events/[eventId]/waitlist/[waitlistId]/promote/route') as never
    regs = await import('@/lib/firebase/firestore/registrations')
    gate = await import('@/lib/registrations/gate')
    await put(`users/${SUPER}`, { uid: SUPER, name: 'Super Person', email: EMAIL })
    for (const u of [ORG, OTHER]) await put(`users/${u}`, { uid: u, role: 'organizer', accountStatus: 'active', emailVerified: true })
  }, T)
  beforeEach(() => { h.failAudit = false })
  afterAll(async () => {
    for (const d of (await db.collection('registrations').where('organizerUid', '==', ORG).get()).docs) await db.recursiveDelete(d.ref)
    for (const d of (await db.collection('notificationOutbox').where('audience.organizerUid', '==', ORG).get()).docs) await d.ref.delete()
    for (const p of trees) await db.recursiveDelete(db.doc(p)).catch(() => null)
  }, T)

  it('permissions: a plain admin, an organizer and an anonymous caller are refused everywhere; nothing is written', async () => {
    const { slug } = await event()
    for (const as of [ADMIN, ORG, OTHER, '']) {
      for (const [fn, o] of [
        [restrictions.GET, {}], [restrictions.POST, { body: { service: 'whatsapp', restricted: true, reason: 'because' } }],
        [governance.GET, {}], [timeline.GET, {}],
        [eventRoute.PATCH, { method: 'PATCH', body: { action: 'take_down', reason: 'because' } }],
        [provider.PATCH, { method: 'PATCH', body: { emailProvider: 'resend', reason: 'because' } }],
      ] as [Handler, Json][]) expect((await call(fn, slug, { as, ...o })).status).toBe(403)
    }
    expect([await controls(slug), await audits(slug)]).toEqual([undefined, []])
    expect((await db.doc(`events/${slug}`).get()).data()).not.toHaveProperty('moderationStatus')
  }, T)

  it('each restriction is independent, audited with who / what / why, and touches nothing else', async () => {
    const { slug, draftId } = await event(), other = await event()
    await db.doc(`eventAdminControls/${slug}`).set({ couponsDisabled: true, participantUploadsEnabled: true })
    const before = [(await db.doc(`events/${slug}`).get()).updateTime!.toMillis(), (await db.doc(`eventServiceAllowances/${draftId}`).get()).updateTime!.toMillis()]
    for (const service of ['registrations', 'whatsapp', 'email', 'certificates', 'media']) {
      const r = await restrict(slug, service)
      expect(r).toMatchObject({ status: 200, body: { changed: true } })
      expect(r.body.restrictions.filter((x: Json) => x.restricted).map((x: Json) => x.service)).toEqual([service])
      expect((await restrict(slug, service, false, 'Cleared after review')).body.restrictions.some((x: Json) => x.restricted)).toBe(false)
    }
    expect((await restrict(slug, 'email', false)).body.changed).toBe(false)          // already allowed ⇒ no write, no row
    const rows = await audits(slug)
    expect(rows).toHaveLength(10)
    expect(rows.find(r => r.action === 'event.service_restricted' && r.metadata.service === 'whatsapp')).toMatchObject({
      adminUid: SUPER, actorRole: 'super_admin', entityType: 'event', entityId: slug, reason: 'Policy review in progress',
      before: { restricted: false }, after: { restricted: true }, metadata: { service: 'whatsapp', organizerUid: ORG }, createdAt: expect.any(FS.Timestamp),
    })
    expect(await controls(slug)).toMatchObject({ couponsDisabled: true, participantUploadsEnabled: true })
    expect([(await db.doc(`events/${slug}`).get()).updateTime!.toMillis(), (await db.doc(`eventServiceAllowances/${draftId}`).get()).updateTime!.toMillis()]).toEqual(before)
    expect([await controls(other.slug), await audits(other.slug)]).toEqual([undefined, []])
  }, T)

  it('refuses bad input and an unknown or ownerless event; client-supplied identity, owner and time are ignored', async () => {
    const { slug } = await event()
    for (const body of [{}, { service: 'payments', restricted: true, reason: 'because' }, { service: 'email', restricted: 'true', reason: 'because' }, { service: 'email', restricted: true }, { service: 'email', restricted: true, reason: '  x ' }, { service: 'email', restricted: true, reason: 'x'.repeat(501) }, { service: ['email'], restricted: true, reason: 'because' }]) {
      expect((await call(restrictions.POST, slug, { body })).status).toBe(400)
    }
    expect((await restrict(`${P}-nope`, 'email')).status).toBe(404)
    expect((await restrict('../x', 'email')).status).toBe(400)
    const orphan = await event({ uid: null })
    expect((await restrict(orphan.slug, 'email')).status).toBe(409)
    expect([await controls(slug), await audits(slug)]).toEqual([undefined, []])
    await call(restrictions.POST, slug, { body: { service: 'email', restricted: true, reason: 'because', adminUid: 'evil', organizerUid: OTHER, updatedAt: '1999-01-01', slug: 'another' } })
    expect((await audits(slug))[0]).toMatchObject({ adminUid: SUPER, metadata: { organizerUid: ORG } })
    expect((await controls(slug))!.serviceRestrictions.email).toMatchObject({ updatedBy: SUPER, updatedAt: expect.any(FS.Timestamp) })
  }, T)

  it('a failed audit write changes nothing: restriction, moderation and email provider', async () => {
    const { slug } = await event()
    const before = (await db.doc(`events/${slug}`).get()).data()
    h.failAudit = true
    for (const r of [
      await restrict(slug, 'media'),
      await call(eventRoute.PATCH, slug, { method: 'PATCH', body: { action: 'take_down', reason: 'because' } }),
      await call(provider.PATCH, slug, { method: 'PATCH', body: { emailProvider: 'resend', reason: 'because' } }),
    ]) expect(r).toMatchObject({ status: 500, body: { error: expect.stringContaining('Nothing was changed') } })
    expect(await controls(slug)).toBeUndefined()
    expect((await db.doc(`events/${slug}`).get()).data()).toEqual(before)
    expect(await audits(slug)).toEqual([])
  }, T)

  it('registrations restricted: the gate, every registration source and the waitlist invitation refuse; a replay still returns the original', async () => {
    const { slug, draftId } = await event(), open = await event()
    const wid = `${P}-w${++n}`
    await put(`waitlists/${wid}`, { id: wid, eventSlug: slug, status: 'waiting', organizerUid: ORG, name: 'W', email: `w.${P}@example.test`, passId: 'p1', position: 1 })
    expect(await gate.checkRegistrationGate(slug, 'p1')).toMatchObject({ allowed: true })
    const first = await register(slug, 'online', `${P}-idem`)
    await restrict(slug, 'registrations')
    expect(await gate.checkRegistrationGate(slug, 'p1')).toEqual({ allowed: false, reason: 'REGISTRATIONS_RESTRICTED' })
    for (const source of ['online', 'walk-in', 'import', 'manual']) await expect(register(slug, source)).rejects.toMatchObject({ name: 'CapacityExceededError', reason: 'REGISTRATIONS_RESTRICTED' })
    await expect(register(slug, 'online', `${P}-idem`)).rejects.toMatchObject({ name: 'IdempotencyHitError', registrationId: first.registrationId })
    const invite = () => call(promote.POST, slug, { as: ORG, body: {}, params: { eventId: draftId, waitlistId: wid } })
    expect(await invite()).toMatchObject({ status: 409, body: { error: 'New registrations for this event have been paused by RegisterDesk.' } })
    expect((await db.doc(`waitlists/${wid}`).get()).data()!.status).toBe('waiting')
    expect((await db.doc(`registrationCounters/${slug}`).get()).data()!.totalCount).toBe(1)
    await register(open.slug, 'online')                                              // another event is untouched
    await restrict(slug, 'registrations', false)
    for (const s of ['whatsapp', 'email', 'certificates', 'media']) await restrict(slug, s)
    await register(slug, 'online')                                                   // the other four do not stop a registration
    expect((await invite()).status).toBe(200)
  }, T)

  it('governance view: review cycle and decisions, moderation, compliance and restrictions, with names', async () => {
    const { slug } = await event({ lifecycleStatus: 'pending_review', reviewStatus: 'pending_review', reviewCycleId: 'cycle-7', resubmissionCount: 1, publishAgreement: { version: '2026-10-30', items: { accurateInformation: true, settlementFeePolicy: true, termsOfService: true, privacyPolicy: true }, acceptedAt: FS.Timestamp.now() } })
    await put(`events/${slug}/reviewHistory/r1`, { action: 'request_changes', actorUid: SUPER, actorRole: 'admin', comment: 'Add the venue map', at: FS.Timestamp.now() })
    await call(eventRoute.PATCH, slug, { method: 'PATCH', body: { action: 'under_review', reason: 'Reported twice' } })
    await restrict(slug, 'email')
    const { status, body } = await call(governance.GET, slug)
    expect(status).toBe(200)
    expect(body.review).toMatchObject({ lifecycleStatus: 'pending_review', reviewCycleId: 'cycle-7', resubmissionCount: 1, decisions: [{ action: 'request_changes', actorName: 'Super Person', text: 'Add the venue map' }] })
    expect(body.moderation).toMatchObject({ status: 'under_review', reason: 'Reported twice', by: SUPER, byName: 'Super Person', at: expect.any(String) })
    expect(body.compliance).toMatchObject({ agreementAccepted: true, agreementVersion: '2026-10-30', organizerAccount: 'active', payoutProfile: 'missing' })
    expect(body.restrictions).toHaveLength(5)
    expect(body.restrictions.find((r: Json) => r.service === 'email')).toMatchObject({ restricted: true, reason: 'Policy review in progress', updatedByName: 'Super Person' })
    expect([body.license, body.licenseUnavailable]).toEqual([null, false])
    expect(JSON.stringify(body)).not.toContain(EMAIL)
    expect((await call(governance.GET, `${P}-nope`)).status).toBe(404)
  }, T)

  it('moderation and email provider keep their behaviour; both are on the history with old → new and the reason', async () => {
    const { slug } = await event()
    expect((await call(eventRoute.PATCH, slug, { method: 'PATCH', body: { action: 'take_down', reason: 'Prohibited content' } })).body).toEqual({ slug, moderationStatus: 'taken_down' })
    expect((await call(eventRoute.PATCH, slug, { method: 'PATCH', body: { action: 'restore', reason: '' } })).body.moderationStatus).toBe('active')
    expect((await call(provider.PATCH, slug, { method: 'PATCH', body: { emailProvider: 'resend', reason: 'SES throttled' } })).body).toEqual({ slug, emailProvider: 'resend' })
    await restrict(slug, 'certificates')
    expect((await call(eventRoute.PATCH, `${P}-nope`, { method: 'PATCH', body: { action: 'restore' } })).status).toBe(404)
    await audits(slug)
    const { entries } = (await call(timeline.GET, slug)).body
    const of = (a: string) => entries.find((e: Json) => e.action === a)
    expect(of('event.taken_down')).toMatchObject({ source: 'moderation', detail: 'active → taken down — Prohibited content', actorName: 'Super Person' })
    expect(of('event.restored').detail).toBe('taken down → active')
    expect(of('event.email_provider_changed').detail).toBe('ses → resend — SES throttled')
    expect(of('event.service_restricted').detail).toBe('Certificates: allowed → restricted — Policy review in progress')
  }, T)

  it('moderation keeps its optional reason (empty, blank or missing); the five restrictions never do, either way round', async () => {
    const { slug } = await event()
    // alternating, so that every call is a real change of state (a repeated decision records nothing — see event360AuditCorrections)
    for (const reason of [{}, { reason: '' }, { reason: '   ' }]) {
      for (const [action, status] of [['take_down', 'taken_down'], ['restore', 'active']]) {
        expect(await call(eventRoute.PATCH, slug, { method: 'PATCH', body: { action, ...reason } })).toEqual({ status: 200, body: { slug, moderationStatus: status } })
      }
    }
    expect((await audits(slug)).map(r => r.action).sort()).toEqual([...Array(3).fill('event.restored'), ...Array(3).fill('event.taken_down')])
    for (const service of ['registrations', 'whatsapp', 'email', 'certificates', 'media']) {
      for (const restricted of [true, false]) {
        for (const reason of [{}, { reason: '' }, { reason: '   ' }, { reason: 'no' }, { reason: null }, { reason: ['because'] }]) {
          expect((await call(restrictions.POST, slug, { body: { service, restricted, ...reason } })).status).toBe(400)
        }
      }
    }
    expect(await controls(slug)).toBeUndefined()
  }, T)

  it('history: paged through ties with no loss or repeats, only this event and owner, no contact details, read-only', async () => {
    const same = FS.Timestamp.fromMillis(Date.UTC(2026, 10, 5)), at = (m: number) => FS.Timestamp.fromMillis(Date.UTC(2026, 10, 1) + m * 60_000)
    const { slug, draftId } = await event({ createdAt: at(0), publishedAt: at(1), approvedAt: same })
    const row = (id: string, o: Json) => put(`adminAuditLogs/${P}-${id}`, { adminUid: SUPER, action: 'event.coupons_disabled', entityType: 'event', entityId: slug, createdAt: same, ...o })
    for (let i = 0; i < 30; i++) await row(`a${String(i).padStart(2, '0')}`, { reason: `note ${i}` })
    await row('pii', { createdAt: at(50), reason: `asked by ${EMAIL} on ${PHONE}`, metadata: { attendeeEmail: EMAIL, attendee: { phone: PHONE } } })
    await row('campaign', { entityType: 'campaign', action: 'campaign.taken_down' })
    await row('owner', { metadata: { organizerUid: OTHER } })
    await row('licopy', { action: 'license.suspended', entityType: 'license', metadata: { licenseHistoryId: 'x' } })
    await row('approved', { action: 'event.approved', createdAt: same })
    await put(`adminAuditLogs/${P}-elsewhere`, { adminUid: SUPER, action: 'event.restored', entityType: 'event', entityId: `${slug}x`, createdAt: same })
    for (let i = 0; i < 12; i++) await put(`events/${slug}/reviewHistory/h${i}`, { action: i % 2 ? 'resubmit' : 'request_changes', actorUid: i % 2 ? ORG : SUPER, actorRole: i % 2 ? 'organizer' : 'admin', comment: i % 2 ? null : 'Fix it', at: i < 6 ? same : at(60 + i) })
    for (let i = 0; i < 5; i++) await put(`licenseHistory/${P}-l${i}`, { eventId: slug, organizerUid: ORG, action: 'suspend', fromTier: 'growth', toTier: 'growth', source: 'admin', actorUid: SUPER, note: '', reason: `licence ${i}`, createdAt: i < 3 ? same : at(80 + i) })
    await put(`licenseHistory/${P}-lx`, { eventId: slug, organizerUid: OTHER, action: 'grant', toTier: 'growth', createdAt: same })
    await put(`publishBaselines/${draftId}`, { eventId: draftId, publishCount: 2, firstPublishedAt: at(2) })

    const walk = async (limit: number) => {
      const out: Json[] = []; let cursor: string | null = null, pages = 0
      do {
        const r: { status: number; body: Json } = await call(timeline.GET, slug, { qs: `limit=${limit}${cursor ? `&cursor=${cursor}` : ''}` })
        expect(r.status).toBe(200)
        expect(r.body.entries.length).toBeLessThanOrEqual(limit)
        out.push(...r.body.entries); cursor = r.body.nextCursor; pages++
      } while (cursor && pages < 100)
      return out
    }
    const whole = await walk(50)
    // 30 + 1 pii audits, 12 reviews, 5 licence rows, created + submitted, first publish. The approval repeats the review period.
    expect(whole).toHaveLength(51)
    for (const limit of [1, 7, 25]) expect((await walk(limit)).map(e => e.id)).toEqual(whole.map(e => e.id))
    expect(new Set(whole.map(e => e.id)).size).toBe(whole.length)
    const times = whole.map(e => Date.parse(e.at)); expect(times).toEqual([...times].sort((a, b) => b - a))
    const text = JSON.stringify(whole)
    for (const secret of [EMAIL, PHONE, '98765']) expect(text).not.toContain(secret)
    expect(whole.find(e => e.id === `audit:${P}-pii`)!.detail).toBe('asked by [address] on [number]')
    expect(whole.find(e => e.source === 'license')).toMatchObject({ actorName: 'Super Person', detail: expect.stringContaining('licence') })

    const cursor = (await call(timeline.GET, slug, { qs: 'limit=5' })).body.nextCursor as string
    const other = await event()
    expect(await call(timeline.GET, other.slug, { qs: `cursor=${cursor}` })).toMatchObject({ status: 400, body: { code: 'INVALID_CURSOR' } })
    for (const qs of ['cursor=zzz', 'limit=0', 'limit=51', 'limit=2.5', 'limit=x']) expect((await call(timeline.GET, slug, { qs })).status).toBe(400)
    expect((await call(timeline.GET, other.slug)).body).toMatchObject({ entries: [], nextCursor: null })
  }, T)

  it('read cost: one page asks each paged source for at most limit + 1 documents', async () => {
    const { slug } = await event()
    for (let i = 0; i < 40; i++) await put(`adminAuditLogs/${P}-c${i}`, { adminUid: SUPER, action: 'event.coupons_enabled', entityType: 'event', entityId: slug, createdAt: FS.Timestamp.fromMillis(Date.UTC(2026, 9, 1) + i) })
    const limits: number[] = []
    const real = FS.Query.prototype.limit
    const spy = vi.spyOn(FS.Query.prototype, 'limit').mockImplementation(function (this: never, v: number) { limits.push(v); return real.call(this, v) })
    try { expect((await call(timeline.GET, slug, { qs: 'limit=10' })).body.entries).toHaveLength(10) } finally { spy.mockRestore() }
    expect(limits.sort((a, b) => a - b)).toEqual([11, 11, 200])
  }, T)
})
