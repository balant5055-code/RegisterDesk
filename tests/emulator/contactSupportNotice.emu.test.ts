// Phase 5D — the contact form's support alert is a durable outbox message, on REAL Firestore (emulator).
//
// Real: the /api/contact route (rate limit, honeypot, validation, the ONE atomic batch), the outbox (stage, lease,
// retry, settle) and its support delivery branch, which reads the enquiry at delivery. Stubbed: the email transport
// (scripted), Next's after() (recorded, so this test drives delivery exactly as the ops-alerts cron drain does).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = process.pid

const h = vi.hoisted(() => ({
  emails: [] as Array<{ type: string; to: string; subject: string; html: string }>,
  failSends: 0,
  scheduled: 0,
  poison: false,
}))

vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return {
    ...real,
    notificationEngine: {
      ...real.notificationEngine,
      isAvailable: () => true,
      send: async (type: string, p: { to: string; subject: string; html: string }) => {
        if (h.failSends > 0) { h.failSends--; return { success: false, error: `SMTP 451 temporary failure for ${p.to}` } }
        h.emails.push({ type, to: p.to, subject: p.subject, html: p.html })
        return { success: true, messageId: `m_${h.emails.length}` }
      },
    },
  }
})
// The REAL staging helper; `poison` adds a write that must fail, to prove the batch is all-or-nothing on real Firestore.
vi.mock('@/lib/notifications/outbox', async orig => {
  const real = await orig<typeof import('@/lib/notifications/outbox')>()
  const { adminDb } = await import('@/lib/firebase/admin')
  return {
    ...real,
    stageOutboxMessage: (w: Parameters<typeof real.stageOutboxMessage>[0], m: Parameters<typeof real.stageOutboxMessage>[1]) => {
      real.stageOutboxMessage(w, m)
      // already exists ⇒ the whole commit fails
      if (h.poison) (w as FirebaseFirestore.WriteBatch).create(adminDb.doc(`contactPoison/${process.pid}`), { x: 1 })
    },
  }
})
vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: () => { h.scheduled++ } }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureError: () => undefined, flushMonitoring: async () => undefined }))

describeEmu('Phase 5D · contact enquiry → durable support alert (real Firestore)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let outbox: typeof import('@/lib/notifications/outbox')
  let support: typeof import('@/lib/notifications/supportEnquiry')
  let POST: typeof import('@/app/api/contact/route')['POST']
  let n = 0
  const created: string[] = []
  const envBefore = process.env.SUPPORT_EMAIL

  const person = () => ({ fullName: `Asha Synthetic ${P}-${++n}`, workEmail: `asha.${P}.${n}@example.test`, phone: '+91 90000 0' + String(10000 + n).slice(-5), message: `We run a 10k road race and need registrations for 2,000 runners (${n}).` })
  const submit = async (body: Record<string, unknown>, ip = `10.5.${P % 250}.${n % 250}`) => {
    const res = await POST(new NextRequest('http://x/api/contact', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) }))
    return { status: res.status, body: await res.json() as { success: boolean; error?: string } }
  }
  const enquiriesFor = async (workEmail: string) => (await db.collection('enquiries').where('workEmail', '==', workEmail).get()).docs
  const box = async (id: string) => (await db.collection('notificationOutbox').doc(id).get()).data() as Record<string, unknown> | undefined
  /** Submits one enquiry and returns its id and alert id. */
  const accepted = async () => {
    const p = person()
    expect(await submit(p)).toEqual({ status: 200, body: { success: true } })
    const docs = await enquiriesFor(p.workEmail)
    expect(docs).toHaveLength(1)
    created.push(docs[0].id)
    return { p, id: docs[0].id, alert: support.supportEnquiryNoticeId(docs[0].id) }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    outbox = await import('@/lib/notifications/outbox')
    support = await import('@/lib/notifications/supportEnquiry')
    ;({ POST } = await import('@/app/api/contact/route'))
    await db.doc(`contactPoison/${P}`).set({ x: 0 })
  }, T)
  beforeEach(() => { h.emails = []; h.failSends = 0; h.scheduled = 0; h.poison = false; delete process.env.SUPPORT_EMAIL })
  afterAll(async () => {
    if (envBefore === undefined) delete process.env.SUPPORT_EMAIL; else process.env.SUPPORT_EMAIL = envBefore
    for (const id of created) {
      await db.doc(`enquiries/${id}`).delete().catch(() => null)
      await db.doc(`notificationOutbox/${support.supportEnquiryNoticeId(id)}`).delete().catch(() => null)
    }
    await db.doc(`contactPoison/${P}`).delete().catch(() => null)
  }, T)

  it('an accepted enquiry commits the record AND exactly one reference-only alert; delivery is scheduled; nothing is emailed directly', async () => {
    const { p, id, alert } = await accepted()
    const enquiry = (await db.doc(`enquiries/${id}`).get()).data()!
    expect(enquiry).toMatchObject({ fullName: p.fullName, workEmail: p.workEmail, message: p.message, status: 'new' })
    expect(enquiry.createdAt).toBeTruthy()
    const m = await box(alert)
    expect(m).toMatchObject({ audience: { kind: 'support', enquiryId: id }, status: 'pending', attempts: 0, facts: [{ label: 'Enquiry ID', value: id }] })
    // No personal data in the outbox document
    const stored = JSON.stringify(m)
    for (const v of [p.fullName, p.workEmail, p.phone, p.message, 'Asha']) expect(stored).not.toContain(v)
    expect((await db.collection('notificationOutbox').where('audience.enquiryId', '==', id).get()).size).toBe(1)
    expect(h.scheduled).toBe(1)
    expect(h.emails).toEqual([])                                                // the route itself sends nothing
  }, T)

  it('the batch is ATOMIC: when it cannot commit, neither the enquiry nor the alert exists, and the visitor is told', async () => {
    h.poison = true
    const p = person()
    const r = await submit(p)
    expect(r).toEqual({ status: 500, body: { success: false, error: 'We could not submit your enquiry just now. Please try again, or email us directly.' } })
    expect(await enquiriesFor(p.workEmail)).toHaveLength(0)
    expect((await db.collection('notificationOutbox').where('audience.kind', '==', 'support').get()).docs.filter(d => !created.some(id => d.id.endsWith(id)))).toHaveLength(0)
    expect(h.scheduled).toBe(0)
  }, T)

  it('delivery reads the enquiry and sends the SAME email as before (+ its reference) to the default support mailbox — once', async () => {
    const { p, id, alert } = await accepted()
    expect(await outbox.deliverOutboxMessage(alert)).toBe('sent')
    expect(h.emails).toHaveLength(1)
    const e = h.emails[0]
    expect(e).toMatchObject({ type: 'CUSTOM_EMAIL', to: 'support@registerdesk.in', subject: `New Contact Enquiry — ${p.fullName}` })
    expect(e.html).toContain('New Contact Enquiry')
    expect(e.html).toContain(p.workEmail)
    expect(e.html).toContain(`Enquiry reference: ${id}`)
    expect(await outbox.deliverOutboxMessage(alert)).toBe('done')               // never twice
    expect(h.emails).toHaveLength(1)
    expect(await box(alert)).toMatchObject({ status: 'sent' })
  }, T)

  it('SUPPORT_EMAIL overrides the recipient, resolved at delivery', async () => {
    const { alert } = await accepted()
    process.env.SUPPORT_EMAIL = 'helpdesk@example.test'
    expect(await outbox.deliverOutboxMessage(alert)).toBe('sent')
    expect(h.emails[0].to).toBe('helpdesk@example.test')
  }, T)

  it('a delivery FAILURE follows the outbox retry (backoff, attempt count, address-free error) and never touches the enquiry', async () => {
    const { id, alert } = await accepted()
    const enquiryBefore = JSON.stringify((await db.doc(`enquiries/${id}`).get()).data())
    h.failSends = 1
    expect(await outbox.deliverOutboxMessage(alert)).toBe('retry')
    const m = await box(alert)
    expect(m).toMatchObject({ status: 'pending', attempts: 1 })
    expect(String(m?.lastError)).toContain('SMTP 451')
    expect(String(m?.lastError)).not.toMatch(/@/)                                // scrubbed
    expect(JSON.stringify((await db.doc(`enquiries/${id}`).get()).data())).toBe(enquiryBefore)
    expect(await outbox.deliverOutboxMessage(alert)).toBe('sent')
    expect(h.emails).toHaveLength(1)
    expect(JSON.stringify((await db.doc(`enquiries/${id}`).get()).data())).toBe(enquiryBefore)
  }, T)

  it('a MISCONFIGURED recipient fails safely: retried, never sent anywhere else, the enquiry intact', async () => {
    const { id, alert } = await accepted()
    process.env.SUPPORT_EMAIL = 'not-an-email'
    expect(await outbox.deliverOutboxMessage(alert)).toBe('retry')
    expect(String((await box(alert))?.lastError)).toContain('support recipient is not configured')
    expect(h.emails).toEqual([])
    expect((await db.doc(`enquiries/${id}`).get()).exists).toBe(true)
  }, T)

  it('repeated processing of the same enquiry creates NO second alert, and an existing alert is never reset', async () => {
    const { id, alert } = await accepted()
    h.failSends = 1
    await outbox.deliverOutboxMessage(alert)                                    // now pending with attempts 1
    const snap = JSON.stringify(await box(alert))
    expect(await outbox.enqueueOutboxMessage(support.supportEnquiryNotice(id))).toBe('duplicate')
    const batch = db.batch(); outbox.stageOutboxMessage(batch, support.supportEnquiryNotice(id))
    await expect(batch.commit()).rejects.toThrow()                              // create-only: a second stage cannot land
    expect(JSON.stringify(await box(alert))).toBe(snap)
    expect((await db.collection('notificationOutbox').where('audience.enquiryId', '==', id).get()).size).toBe(1)
  }, T)

  it('an enquiry removed before delivery settles the alert as skipped (nothing sent)', async () => {
    const { id, alert } = await accepted()
    await db.doc(`enquiries/${id}`).delete()
    expect(await outbox.deliverOutboxMessage(alert)).toBe('skipped')
    expect(await box(alert)).toMatchObject({ status: 'skipped', skipReason: 'enquiry_missing' })
    expect(h.emails).toEqual([])
  }, T)

  it('validation, honeypot and rate limiting are unchanged — and none of them stores or schedules anything', async () => {
    const before = (await db.collection('notificationOutbox').where('audience.kind', '==', 'support').get()).size
    expect(await submit({ fullName: '', workEmail: 'x', message: '' })).toMatchObject({ status: 400, body: { success: false, error: 'Please check the highlighted fields.' } })
    expect(await submit({ ...person(), website: 'http://spam.example' })).toEqual({ status: 200, body: { success: true } })
    const ip = `10.99.${P % 250}.1`
    for (let i = 0; i < 5; i++) expect((await submit(person(), ip)).status).toBe(200)
    expect((await submit(person(), ip)).status).toBe(429)
    const after = (await db.collection('notificationOutbox').where('audience.kind', '==', 'support').get()).docs
    expect(after.length - before).toBe(5)                                        // only the 5 accepted ones
    for (const d of after) { const id = (d.data().audience as { enquiryId: string }).enquiryId; if (!created.includes(id)) created.push(id) }
    expect(h.emails).toEqual([])
  }, T)
})
