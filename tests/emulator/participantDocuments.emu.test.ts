// RD-REG-DOCS-01 — participant registration documents, end to end on the Firestore emulator.
// REAL route handlers (Super Admin switches, organizer status, /uploads/prepare, /uploads/complete,
// /submit, /create-order, the organizer document route), the REAL createRegistration transaction
// and the REAL paid settlement. Object storage is stubbed (no byte moves): the stored size and the
// leading bytes are set per test. Payment provider, email and fees are stubbed exactly as in
// teamRegistration.emu — nothing here can create a real order, email or message.
//
//   S  Super Admin controls: Super Admin only, reason 5–500, audited, per-event isolation
//   P  effective permission at /prepare: every combination of the three controls
//   U  upload security: type / signature / size / event / field / token / completion re-checks
//   R  registration: free, paid + settlement, retries, approval, team, required / optional, legacy
//   A  organizer access: owner only, audited, still available after uploads are switched off

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `rdoc${process.pid}`
const OWNER = `${P}-owner`, OTHER = `${P}-other`, ADMIN = `${P}-admin`
const SIZE = 2048
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0, 0, 0, 0, 0, 0, 0, 0])
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0])

const h = vi.hoisted(() => ({
  seq: 0, orders: [] as string[], who: '', admin: '', head: null as Uint8Array | null,
  storedSize: 2048 as number | null, signed: [] as string[], missing: new Set<string>(),
}))

vi.mock('@/lib/platform/pricing/resolver', async orig => ({
  ...(await orig<typeof import('@/lib/platform/pricing/resolver')>()),
  resolvePlatformPricing: async () => ({ features: { pricingEngineEnabled: false } }),
}))
vi.mock('@/lib/billing/feeEngine', async orig => ({
  ...(await orig<typeof import('@/lib/billing/feeEngine')>()),
  getFeePlanForOrganizer: async () => ({ planTier: 'starter', feeConfigId: 'plan:starter' }),
}))
vi.mock('@/lib/rateLimit/redis', () => ({ checkDistributedRateLimit: async () => ({ allowed: true, resetAt: 0 }) }))
vi.mock('@/lib/rateLimit', async orig => ({
  ...(await orig<typeof import('@/lib/rateLimit')>()),
  checkRateLimit: () => ({ allowed: true, limited: false, remaining: 99, resetAt: 0 }),
}))
vi.mock('@/lib/registrations/gate', async orig => ({
  ...(await orig<typeof import('@/lib/registrations/gate')>()),
  checkRegistrationGate: async () => ({ allowed: true }),
}))
vi.mock('@/lib/registrations/sendConfirmationEmail', () => ({ sendConfirmationEmail: async () => undefined }))
vi.mock('@/lib/payments/providers', async orig => {
  const real = await orig<typeof import('@/lib/payments/providers')>()
  const adapter = {
    createOrder: async () => {
      const id = `order_${P}_${++h.seq}`
      h.orders.push(id)
      return { providerOrderId: id, checkout: { provider: 'razorpay', keyId: 'rzp_test_stub' } }
    },
    getCheckoutHandoff: async () => ({ provider: 'razorpay', keyId: 'rzp_test_stub' }),
    fetchOrderPayments: async () => [],
  }
  return { ...real, resolveActivePaymentProviderForNewOrder: async () => ({ ok: true, provider: 'razorpay' }), resolvePaymentProvider: () => adapter }
})
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_stub', RAZORPAY_KEY_SECRET: 'stub',
  razorpay: { orders: { fetchPayments: async () => ({ items: [] }) }, payments: { refund: async () => { throw new Error('no refunds in this suite') } } },
}))
vi.mock('@/lib/firebase/firestore/platformTransactions', () => ({
  recordPlatformTransactionAndCredit: async () => {}, reversePlatformTransactionAndDebit: async () => {},
}))
vi.mock('@/lib/monitoring/sentry', () => ({
  captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {},
}))
vi.mock('@/lib/admin/auth', () => ({
  resolveAdminUid:      async () => h.admin || null,
  resolveSuperAdminUid: async () => h.admin || null,
  legacyAdminClaimOnly: async () => false,
}))
vi.mock('@/lib/team/access', async orig => ({
  ...(await orig<typeof import('@/lib/team/access')>()),
  verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null),
}))
vi.mock('@/lib/team/workspace', async orig => {
  const ctx = () => ({ callerUid: h.who, workspaceUid: h.who, role: 'owner', permissions: [], isOwner: true, eventIds: [], isStaffCredential: false })
  return {
    ...(await orig<typeof import('@/lib/team/workspace')>()),
    resolveWorkspaceUid: async () => ctx(),
    authorizeWorkspace:  async () => (h.who ? { ...ctx(), ok: true, status: 200, error: '' } : { ok: false, status: 401, error: 'Unauthorized' }),
  }
})
vi.mock('@/lib/uploads/readObjectHead', () => ({ readObjectHead: async () => h.head }))
vi.mock('@/features/platform-storage', async orig => ({
  ...(await orig<typeof import('@/features/platform-storage')>()),
  storage: {
    isConfigured: () => true,
    getMetadata: async (k: string) => {
      if (h.missing.has(k) || h.storedSize === null) throw new Error('not found')
      return { path: k, size: h.storedSize, mimeType: 'application/octet-stream', updatedAt: null, checksum: null }
    },
    exists: async (k: string) => !h.missing.has(k),
    generateSignedUrl: async (p: { path: string; operation?: string }) => { h.signed.push(`${p.operation}:${p.path}`); return `https://signed.invalid/${p.operation ?? 'read'}` },
  },
}))

type Json = Record<string, unknown>
const field = (id: string, label: string, type: string, required: boolean, validation: Json = {}) => ({
  id, label, type, required, visible: true, placeholder: '', helperText: '', options: [], validation,
  section: 'basic', conditionalLogic: null, passVisibility: 'all',
})
const DOC_FORM = [{
  id: 's1', title: 'Details', description: '', fields: [
    field('f_name', 'Full Name', 'text', true),
    field('f_doc', 'ID Proof', 'file', true, { fileTypes: ['pdf', 'jpg'], maxSizeMb: 2 }),
    field('f_opt', 'Medical Certificate', 'file', false),
  ],
}]

describeEmu('participant registration documents — real handlers on the emulator', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  const r: Record<string, (q: NextRequest, c?: never) => Promise<Response>> = {}
  let settleCapturedRegistration: typeof import('@/lib/payments/settleCapturedRegistration')['settleCapturedRegistration']
  const slugs: string[] = []
  let keySeq = 0
  const GLOBAL = 'platformSettings/participantUploads'

  const req = (url: string, method: string, body?: unknown) => new NextRequest(`http://x${url}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const guest = (url: string, body: unknown) => new NextRequest(`http://x${url}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  const json = async (res: Response) => ({ status: res.status, body: await res.json().catch(() => ({})) as Json })
  const params = <T,>(p: T) => ({ params: Promise.resolve(p) }) as never

  async function seedEvent(key: string, o: { paid?: boolean; allow?: boolean; eventEnabled?: boolean | null; manual?: boolean; sections?: unknown[]; rules?: Json } = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    const paid = o.paid === true
    const pass = { id: 'p1', name: 'Entry', type: paid ? 'paid' : 'free', price: paid ? 500 : 0, earlyBirdEnabled: false,
      unlimited: false, quantity: 500, visibility: 'public', status: 'active' }
    await adminDb.doc(`events/${slug}`).set({
      uid: OWNER, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 500,
      eventType: 'conference', eventSubtype: null,
      pricing: { eventType: paid ? 'paid' : 'free', passes: [pass] },
      eventDetails: { info: { name: `Docs ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      registrationForm: { sections: o.sections ?? DOC_FORM, conditionalRules: [], registrationRules: { allowFileUpload: o.allow ?? true, ...(o.rules ?? {}) } },
      accessControl: { type: 'open', confirmationMode: o.manual ? 'manual' : 'auto' },
    })
    if (o.eventEnabled !== null) await adminDb.doc(`eventAdminControls/${slug}`).set({ eventSlug: slug, participantUploadsEnabled: o.eventEnabled ?? true })
    return slug
  }
  const setGlobal = async (data: Json | null) => { if (data) await adminDb.doc(GLOBAL).set(data); else await adminDb.doc(GLOBAL).delete() }
  const setAllow = (slug: string, allow: boolean) => adminDb.doc(`events/${slug}`).update({ 'registrationForm.registrationRules.allowFileUpload': allow })
  const setEvent = (slug: string, enabled: boolean) => adminDb.doc(`eventAdminControls/${slug}`).set({ participantUploadsEnabled: enabled }, { merge: true })

  const prepare = async (slug: string, o: Json = {}) =>
    json(await r.prepare(guest('/api/registrations/uploads/prepare', { slug, fieldId: 'f_doc', fileName: 'id-proof.pdf', mimeType: 'application/pdf', size: SIZE, ...o })))
  const complete = async (slug: string, prep: Json) =>
    json(await r.complete(guest('/api/registrations/uploads/complete', { slug, uploadId: prep.uploadId, uploadToken: prep.uploadToken })))
  async function uploaded(slug: string, fieldId = 'f_doc'): Promise<string> {
    const p = await prepare(slug, { fieldId })
    expect(p.status, JSON.stringify(p.body)).toBe(200)
    const c = await complete(slug, p.body)
    expect(c.status, JSON.stringify(c.body)).toBe(200)
    return String(c.body.reference)
  }
  const register = async (route: 'submit' | 'createOrder', slug: string, formResponses: Json, extra: Json = {}) => {
    const n = ++keySeq
    return json(await r[route](guest(`/api/registrations/${route}`, {
      slug, passId: 'p1', attendee: { name: 'Lead', email: `lead${n}@rd.test`, phone: `+9180000${String(n).padStart(5, '0')}` },
      formResponses: { f_name: 'Lead Person', ...formResponses }, idempotencyKey: `${P}key${String(n).padStart(12, '0')}`, termsAccepted: true, ...extra,
    })))
  }
  const reg = async (id: unknown) => ((await adminDb.doc(`registrations/${String(id)}`).get()).data() ?? {}) as Json
  const upload = async (ref: string) => ((await adminDb.doc(`registrationUploads/${ref.split('.')[0]}`).get()).data() ?? {}) as Json

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    const g = await import('@/app/api/admin/settings/participant-uploads/route')
    r.globalGet = g.GET as never; r.globalPut = g.PUT as never
    const e = await import('@/app/api/admin/events/[slug]/participant-uploads/route')
    r.eventGet = e.GET as never; r.eventPost = e.POST as never
    r.orgStatus = (await import('@/app/api/organizer/events/[eventId]/participant-uploads/route')).GET as never
    r.prepare = (await import('@/app/api/registrations/uploads/prepare/route')).POST as never
    r.complete = (await import('@/app/api/registrations/uploads/complete/route')).POST as never
    r.status = (await import('@/app/api/registrations/uploads/status/route')).GET as never
    r.submit = (await import('@/app/api/registrations/submit/route')).POST as never
    r.createOrder = (await import('@/app/api/registrations/create-order/route')).POST as never
    r.doc = (await import('@/app/api/organizer/registrations/[registrationId]/documents/[documentId]/route')).GET as never
    ;({ settleCapturedRegistration } = await import('@/lib/payments/settleCapturedRegistration'))
  }, T)

  beforeEach(async () => { h.who = ''; h.admin = ''; h.head = PDF; h.storedSize = SIZE; h.missing.clear(); await setGlobal(null) })

  afterAll(async () => {
    await setGlobal(null)   // leave the shared emulator at the default (no document ⇒ ON)
    for (const slug of slugs) {
      for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const d of (await adminDb.collection('registrationUploads').where('eventSlug', '==', slug).get()).docs) await d.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('ticketCodeClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      for (const c of (await adminDb.collection('paymentIntentClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`eventAdminControls/${slug}`).delete().catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
      await adminDb.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).delete().catch(() => null)
    }
    for (const o of h.orders) await adminDb.doc(`paymentIntents/${o}`).delete().catch(() => null)
    for (const a of (await adminDb.collection('adminAuditLogs').where('adminUid', '==', ADMIN).get()).docs) await a.ref.delete()
  }, T)

  // ─── S · Super Admin controls ────────────────────────────────────────────────

  it('S1 (36, 38, 39) · the platform switch: Super Admin only, reason 5–500, audited with before / after / reason', async () => {
    const off = { enabled: false, reason: 'Pausing participant documents' }
    expect((await json(await r.globalPut(req('/x', 'PUT', off)))).status).not.toBe(200)          // no Super Admin
    h.admin = ADMIN
    expect((await json(await r.globalPut(req('/x', 'PUT', { enabled: false, reason: 'no' })))).status).toBe(400)
    expect((await json(await r.globalPut(req('/x', 'PUT', { enabled: false, reason: 'x'.repeat(501) })))).status).toBe(400)
    expect((await json(await r.globalPut(req('/x', 'PUT', off)))).body).toMatchObject({ ok: true, enabled: false })
    expect((await json(await r.globalGet(req('/x', 'GET')))).body).toEqual({ enabled: false, status: 'disabled' })
    const audit = (await adminDb.collection('adminAuditLogs').where('adminUid', '==', ADMIN)
      .where('action', '==', 'platform.participant_uploads_switch_changed').get()).docs.map(d => d.data())
    expect(audit.length).toBeGreaterThanOrEqual(1)
    expect(audit[audit.length - 1]).toMatchObject({ reason: off.reason, before: { enabled: true }, after: { enabled: false } })
    // The general File Uploads switch is a different document and is untouched.
    expect((await adminDb.doc('platformSettings/uploads').get()).get('enabled')).not.toBe(false)
  }, T)

  it('S2 (37, 38, 39, 10, 40) · the event switch: Super Admin only, reason required, audited, and isolated per event', async () => {
    const a = await seedEvent('s2a', { eventEnabled: null }), b = await seedEvent('s2b', { eventEnabled: null })
    const body = { enabled: true, reason: 'Race needs medical certificates' }
    expect((await json(await r.eventPost(req('/x', 'POST', body), params({ slug: a })))).status).not.toBe(200)   // organizer / anyone else
    h.admin = ADMIN
    expect((await json(await r.eventPost(req('/x', 'POST', { enabled: true, reason: 'ok' }), params({ slug: a })))).status).toBe(400)
    const on = await json(await r.eventPost(req('/x', 'POST', body), params({ slug: a })))
    expect(on.body).toMatchObject({ enabled: true, changed: true, organizerAllows: true })
    // Same organizer, other event: untouched by A's change.
    expect((await json(await r.eventGet(req('/x', 'GET'), params({ slug: b })))).body).toMatchObject({ enabled: false })
    expect((await adminDb.doc(`eventAdminControls/${b}`).get()).exists).toBe(false)
    // Turning B off later does not move A.
    await r.eventPost(req('/x', 'POST', { enabled: true, reason: 'Allow B for now' }), params({ slug: b }))
    await r.eventPost(req('/x', 'POST', { enabled: false, reason: 'Stop B uploads' }), params({ slug: b }))
    expect((await json(await r.eventGet(req('/x', 'GET'), params({ slug: a })))).body).toMatchObject({ enabled: true })
    const audit = (await adminDb.collection('adminAuditLogs').where('adminUid', '==', ADMIN).where('entityId', '==', a).get()).docs.map(d => d.data())
    expect(audit).toEqual([expect.objectContaining({ action: 'event.participant_uploads_enabled', reason: body.reason, before: { participantUploadsEnabled: false }, after: { participantUploadsEnabled: true } })])
    // The organizer's preference was never changed by the Super Admin.
    expect((await adminDb.doc(`events/${a}`).get()).get('registrationForm.registrationRules.allowFileUpload')).toBe(true)
  }, T)

  it('S3 (11) · the organizer sees the permission but has no way to change it', async () => {
    const slug = await seedEvent('s3', { eventEnabled: false })
    await adminDb.doc(`users/${OWNER}/eventDrafts/${slug}-draft`).set({ status: 'published', eventDetails: { seo: { urlSlug: slug } } })
    h.who = OWNER
    expect((await json(await r.orgStatus(req('/x', 'GET'), params({ eventId: `${slug}-draft` })))).body).toEqual({ adminAllowed: false, blockedBy: 'event_disabled' })
    // An organizer is not a Super Admin: the event switch refuses them.
    expect((await json(await r.eventPost(req('/x', 'POST', { enabled: true, reason: 'I want uploads' }), params({ slug })))).status).not.toBe(200)
    expect((await adminDb.doc(`eventAdminControls/${slug}`).get()).get('participantUploadsEnabled')).toBe(false)
    await setEvent(slug, true)
    expect((await json(await r.orgStatus(req('/x', 'GET'), params({ eventId: `${slug}-draft` })))).body).toEqual({ adminAllowed: true, blockedBy: null })
  }, T)

  // ─── P · effective permission ────────────────────────────────────────────────

  it('P1 (1–8) · every combination: only global ON + event ON + organizer ON prepares an upload', async () => {
    const slug = await seedEvent('p1')
    expect((await prepare(slug)).status).toBe(200)                                   // 1 · all on (6 · global document missing ⇒ ON)
    await setAllow(slug, false); expect((await prepare(slug)).status).toBe(423)        // 2 · organizer off
    await setAllow(slug, true); await setEvent(slug, false)
    expect((await prepare(slug)).status).toBe(423)                                     // 3 · event off
    await setEvent(slug, true); await setGlobal({ enabled: false })
    expect((await prepare(slug)).status).toBe(423)                                     // 4 · global off
    await setEvent(slug, false); await setAllow(slug, false)
    expect((await prepare(slug)).status).toBe(423)                                     // 5 · all off
    const missing = await seedEvent('p1m', { eventEnabled: null }); await setGlobal(null)
    expect((await prepare(missing)).status).toBe(423)                                  // 7 · no event permission ⇒ not granted
    await setGlobal({ enabled: 'yes' })
    expect((await prepare(await seedEvent('p1u'))).status).toBe(503)                   // 8 · malformed global ⇒ fails closed
    await setGlobal(null)
    expect((await json(await r.status(new NextRequest(`http://x/api/registrations/uploads/status?slug=${slug}`))))).toMatchObject({ body: { enabled: false } })
  }, T)

  it('P2 (9) · same organizer, two events, different Super Admin permissions', async () => {
    const on = await seedEvent('p2on'), off = await seedEvent('p2off', { eventEnabled: false })
    expect((await prepare(on)).status).toBe(200)
    expect((await prepare(off)).status).toBe(423)
  }, T)

  it('P3 (12) · a temporary Super Admin restriction keeps the organizer preference, which works again afterwards', async () => {
    const slug = await seedEvent('p3')
    await setEvent(slug, false)
    expect((await prepare(slug)).status).toBe(423)
    expect((await adminDb.doc(`events/${slug}`).get()).get('registrationForm.registrationRules.allowFileUpload')).toBe(true)
    await setEvent(slug, true)
    expect((await prepare(slug)).status).toBe(200)
  }, T)

  // ─── U · upload security ─────────────────────────────────────────────────────

  it('U1 (13, 25) · a guest uploads a valid file: private key, short signed PUT, verified, then ready', async () => {
    const slug = await seedEvent('u1')
    const p = await prepare(slug)
    expect(p.status).toBe(200)
    expect(p.body).toMatchObject({ mimeType: 'application/pdf', expiresIn: 300 })
    const up = (await adminDb.doc(`registrationUploads/${p.body.uploadId}`).get()).data() as Json
    expect(up.storageKey).toMatch(new RegExp(`^events/${slug}/registration-documents/[0-9a-f-]{36}\\.pdf$`))
    expect(up).toMatchObject({ status: 'pending', uid: null, fieldId: 'f_doc', originalFilename: 'id-proof.pdf' })
    expect(up.tokenHash).not.toBe(p.body.uploadToken)
    expect(JSON.stringify(up)).not.toContain(String(p.body.uploadToken))
    const c = await complete(slug, p.body)
    expect(c.status).toBe(200)
    expect(String(c.body.reference)).toBe(`${p.body.uploadId}.${p.body.uploadToken}`)
    expect((await adminDb.doc(`registrationUploads/${p.body.uploadId}`).get()).get('status')).toBe('ready')
  }, T)

  it('U2 (14, 15, 17, 19) · wrong extension, wrong type, too large, or not a File Upload field ⇒ no upload URL', async () => {
    const slug = await seedEvent('u2')
    expect((await prepare(slug, { fileName: 'id.exe' })).status).toBe(415)
    expect((await prepare(slug, { fileName: 'id.png', mimeType: 'image/png' })).status).toBe(415)      // PNG not allowed on this field
    expect((await prepare(slug, { fileName: 'id.pdf', mimeType: 'image/jpeg' })).status).toBe(415)    // claimed type ≠ extension
    expect((await prepare(slug, { size: 3 * 1024 * 1024 })).status).toBe(413)                           // field max 2 MB
    expect((await prepare(slug, { fieldId: 'f_name' })).status).toBe(400)
    expect((await prepare(slug, { fieldId: 'nope' })).status).toBe(400)
    expect((await prepare(`${P}-missing-event`)).status).toBe(404)
  }, T)

  it('U3 (16, 17) · completion checks the REAL object: spoofed signature or a different size is rejected', async () => {
    const slug = await seedEvent('u3')
    h.head = PNG
    const spoof = await prepare(slug)
    expect((await complete(slug, spoof.body)).status).toBe(422)
    expect((await adminDb.doc(`registrationUploads/${spoof.body.uploadId}`).get()).get('status')).toBe('rejected')
    h.head = PDF; h.storedSize = 9 * 1024 * 1024
    const big = await prepare(slug)
    expect((await complete(slug, big.body)).status).toBe(422)
    h.storedSize = null
    const absent = await prepare(slug)
    expect((await complete(slug, absent.body)).status).toBe(409)                // not uploaded yet: kept pending for a retry
  }, T)

  it('U4 (18) · another event, or a wrong token, cannot complete an upload', async () => {
    const slug = await seedEvent('u4'), other = await seedEvent('u4b')
    const p = await prepare(slug)
    expect((await complete(other, p.body)).status).toBe(404)
    expect((await complete(slug, { ...p.body, uploadToken: 'A'.repeat(43) })).status).toBe(404)
  }, T)

  it('U5 (21, 22, 23) · an upload URL issued before a switch went off is never accepted at completion', async () => {
    const slug = await seedEvent('u5')
    const a = await prepare(slug), b = await prepare(slug), c = await prepare(slug)
    await setGlobal({ enabled: false });  expect((await complete(slug, a.body)).status).toBe(423)
    await setGlobal(null); await setEvent(slug, false); expect((await complete(slug, b.body)).status).toBe(423)
    await setEvent(slug, true); await setAllow(slug, false); expect((await complete(slug, c.body)).status).toBe(423)
    for (const x of [a, b, c]) expect((await adminDb.doc(`registrationUploads/${x.body.uploadId}`).get()).get('status')).toBe('pending')
  }, T)

  // ─── R · registration ────────────────────────────────────────────────────────

  it('R1 (27, 32) · free registration: the document is attached once; the optional one may be left empty', async () => {
    const slug = await seedEvent('r1')
    const ref = await uploaded(slug)
    const res = await register('submit', slug, { f_doc: ref })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const doc = await reg(res.body.registrationId)
    expect(doc.documents).toEqual([expect.objectContaining({ uploadId: ref.split('.')[0], fieldId: 'f_doc', fieldLabel: 'ID Proof', originalFilename: 'id-proof.pdf', mimeType: 'application/pdf', size: SIZE })])
    expect((doc.attendee as Json).formResponses).toMatchObject({ f_doc: 'id-proof.pdf' })
    expect(JSON.stringify(doc)).not.toContain(ref.split('.')[1])                 // the token is never stored
    expect(JSON.stringify(doc)).not.toContain('registration-documents/')         // nor the storage key
    expect(await upload(ref)).toMatchObject({ status: 'attached', registrationId: res.body.registrationId })
  }, T)

  it('R2 (34) · a missing required document is refused; nothing is written', async () => {
    const slug = await seedEvent('r2')
    const res = await register('submit', slug, {})
    expect(res.status).toBe(400)
    expect(String(res.body.error)).toContain('ID Proof')
    expect((await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).size).toBe(0)
  }, T)

  it('R3 (24) · a document cannot be attached to another event, with a forged token, or by another account', async () => {
    const slug = await seedEvent('r3'), other = await seedEvent('r3b')
    const ref = await uploaded(slug)
    expect((await register('submit', other, { f_doc: ref })).status).toBe(400)
    expect((await register('submit', slug, { f_doc: `${ref.split('.')[0]}.${'B'.repeat(43)}` })).status).toBe(400)
    expect((await register('submit', slug, { f_doc: 'my-id.pdf' })).status).toBe(400)                    // typed text is not a document
    const mine = await uploaded(slug)
    await adminDb.doc(`registrationUploads/${mine.split('.')[0]}`).update({ uid: `${P}-signed-in-user` })   // prepared while signed in
    expect((await register('submit', slug, { f_doc: mine })).status).toBe(400)                           // presented by a guest
    expect((await upload(ref)).status).toBe('ready')
  }, T)

  it('R4 (35) · a duplicate submission never duplicates a document reference', async () => {
    const slug = await seedEvent('r4')
    const ref = await uploaded(slug)
    const key = `${P}dupkey000000001`
    const first = await register('submit', slug, { f_doc: ref }, { idempotencyKey: key })
    const retry = await register('submit', slug, { f_doc: ref }, { idempotencyKey: key })
    expect(retry.body.registrationId).toBe(first.body.registrationId)
    const second = await register('submit', slug, { f_doc: ref })               // a new attempt re-using the same file
    expect(second.status).toBe(409)
    expect(second.body.reason).toBe('DOCUMENT_ALREADY_USED')
    const all = (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs
    expect(all).toHaveLength(1)
    expect((all[0].data().documents as unknown[]).length).toBe(1)
  }, T)

  it('R5 · uploads switched off after the upload: the document is never attached, and the form still works without it', async () => {
    const slug = await seedEvent('r5')
    const ref = await uploaded(slug)
    await setEvent(slug, false)
    const res = await register('submit', slug, { f_doc: ref })
    expect(res.status, JSON.stringify(res.body)).toBe(200)                        // file fields are left out entirely
    const doc = await reg(res.body.registrationId)
    expect(doc).not.toHaveProperty('documents')
    expect((doc.attendee as Json).formResponses).not.toHaveProperty('f_doc')
    expect((await upload(ref)).status).toBe('ready')                             // never attached
  }, T)

  it('R6 (28, 29) · paid: documents ride on the intent and attach ONLY at settlement, exactly once', async () => {
    const slug = await seedEvent('r6', { paid: true })
    const ref = await uploaded(slug)
    const key = `${P}paidkey00000001`
    const order = await register('createOrder', slug, { f_doc: ref }, { idempotencyKey: key })
    expect(order.status, JSON.stringify(order.body)).toBe(200)
    const orderId = String(order.body.orderId)
    const intent = (await adminDb.doc(`paymentIntents/${orderId}`).get()).data() as Json
    expect(intent.documents).toEqual([expect.objectContaining({ uploadId: ref.split('.')[0], fieldId: 'f_doc' })])
    expect((await upload(ref)).status).toBe('ready')                             // no registration before payment
    expect((await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).size).toBe(0)
    // A retry of the same checkout with the same document reuses the order.
    expect((await register('createOrder', slug, { f_doc: ref }, { idempotencyKey: key, attendee: { name: 'Lead', email: (intent.attendee as Json).email, phone: (intent.attendee as Json).phone } })).body.orderId).toBe(orderId)
    const one = await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_r6`, intent: { ...intent, provider: 'razorpay' } as never, source: 'webhook' })
    const two = await settleCapturedRegistration({ orderId, paymentId: `pay_${P}_r6`, intent: { ...intent, provider: 'razorpay' } as never, source: 'sweep' })
    const regId = (one as { registrationId?: string }).registrationId
    expect((two as { registrationId?: string }).registrationId).toBe(regId)
    const doc = await reg(regId)
    expect(doc).toMatchObject({ paymentStatus: 'paid' })
    expect(doc.documents).toHaveLength(1)
    expect(await upload(ref)).toMatchObject({ status: 'attached', registrationId: regId })
  }, T)

  it('R7 (29) · a payment retry with a REPLACED document supersedes the order; an attached file never attaches twice', async () => {
    const slug = await seedEvent('r7', { paid: true })
    const ref = await uploaded(slug), ref2 = await uploaded(slug)
    const key = `${P}paidkey00000002`
    const first = await register('createOrder', slug, { f_doc: ref }, { idempotencyKey: key })
    const firstIntent = (await adminDb.doc(`paymentIntents/${first.body.orderId}`).get()).data() as Json
    const again = await register('createOrder', slug, { f_doc: ref2 }, { idempotencyKey: key, attendee: firstIntent.attendee })
    expect(again.status, JSON.stringify(again.body)).toBe(200)
    expect(again.body.orderId).not.toBe(first.body.orderId)
    // Both orders somehow captured: the second settlement records no document already attached elsewhere.
    const secondIntent = (await adminDb.doc(`paymentIntents/${again.body.orderId}`).get()).data() as Json
    await adminDb.doc(`paymentIntents/${again.body.orderId}`).update({ documents: firstIntent.documents })
    const a = await settleCapturedRegistration({ orderId: String(first.body.orderId), paymentId: `pay_${P}_r7a`, intent: { ...firstIntent, provider: 'razorpay' } as never, source: 'webhook' })
    const b = await settleCapturedRegistration({ orderId: String(again.body.orderId), paymentId: `pay_${P}_r7b`, intent: { ...secondIntent, documents: firstIntent.documents, provider: 'razorpay' } as never, source: 'webhook' })
    expect((await reg((a as { registrationId?: string }).registrationId)).documents).toHaveLength(1)
    expect(await reg((b as { registrationId?: string }).registrationId)).not.toHaveProperty('documents')
  }, T)

  it('R8 (30, 31) · manual approval and team entries keep their documents on the one registration', async () => {
    const manual = await seedEvent('r8m', { manual: true })
    const m = await register('submit', manual, { f_doc: await uploaded(manual) })
    expect(m.status, JSON.stringify(m.body)).toBe(200)
    expect(await reg(m.body.registrationId)).toMatchObject({ status: 'pending', documents: [expect.objectContaining({ fieldId: 'f_doc' })] })
    const team = await seedEvent('r8t', { rules: { registrationMode: 'team', teamSettings: { minTeamSize: 2, maxTeamSize: 4, captainRequired: false, teamNameRequired: true } } })
    const t = await register('submit', team, { f_doc: await uploaded(team) }, { registrationType: 'team', team: { name: 'Rockets', members: [{ name: 'Asha' }] } })
    expect(t.status, JSON.stringify(t.body)).toBe(200)
    expect(await reg(t.body.registrationId)).toMatchObject({ registrationType: 'team', documents: [expect.objectContaining({ fieldId: 'f_doc' })] })
  }, T)

  it('R9 (33) · a form with no File Upload fields is unchanged (no documents field, no extra reads needed)', async () => {
    const slug = await seedEvent('r9', { sections: [{ id: 's1', title: 'Details', description: '', fields: [field('f_name', 'Full Name', 'text', true)] }], eventEnabled: null })
    const res = await register('submit', slug, {})
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await reg(res.body.registrationId)).not.toHaveProperty('documents')
  }, T)

  // ─── A · organizer access ────────────────────────────────────────────────────

  it('A1 (20, 26) · only the owning organizer gets a short signed link; access is audited and survives uploads being switched off', async () => {
    const slug = await seedEvent('a1')
    const ref = await uploaded(slug)
    const regId = String((await register('submit', slug, { f_doc: ref })).body.registrationId)
    const id = ref.split('.')[0]
    const get = async () => json(await r.doc(req('/x', 'GET'), params({ registrationId: regId, documentId: id })))
    expect((await get()).status).toBe(401)                                      // signed out
    h.who = OTHER; expect((await get()).status).toBe(404)                       // another workspace
    h.who = OWNER
    const ok = await get()
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ fileName: 'id-proof.pdf', expiresIn: 120 })
    expect(h.signed.at(-1)).toMatch(/^read:events\/.*\/registration-documents\//)
    const audit = (await adminDb.collection(`registrations/${regId}/auditLog`).where('action', '==', 'document_viewed').get()).docs
    expect(audit.length).toBe(1)
    // A document id that is not on THIS registration is refused, even for the owner.
    const other = await uploaded(slug)
    expect((await json(await r.doc(req('/x', 'GET'), params({ registrationId: regId, documentId: other.split('.')[0] })))).status).toBe(404)
    // Uploads switched off everywhere: existing documents stay available to their organizer.
    await setGlobal({ enabled: false }); await setEvent(slug, false); await setAllow(slug, false)
    expect((await get()).status).toBe(200)
    // A deleted object is reported, not thrown.
    h.missing.add(String((await upload(ref)).storageKey))
    expect((await get()).status).toBe(404)
  }, T)
})
