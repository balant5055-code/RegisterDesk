// Phase 5D — contact enquiry support alert: the delivery module and the route, without Firestore.
// Real Firestore, the real route, the atomic batch and the outbox worker: tests/emulator/contactSupportNotice.emu.test.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'

type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({
  enquiry: null as Record<string, unknown> | null,
  send: { success: true } as Record<string, unknown>,
  sends: [] as Array<{ type: string; p: Record<string, unknown> }>,
  available: true,
  batches: [] as Array<{ creates: Array<[string, Record<string, unknown>]>; committed: boolean }>,
  commitFails: false,
  scheduled: [] as string[],
}))

vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return { ...real, notificationEngine: { ...real.notificationEngine, isAvailable: () => h.available, send: async (type: string, p: Doc) => { h.sends.push({ type, p }); return h.send } } }
})
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (name: string) => ({
      doc: (id?: string) => ({ id: id ?? 'ENQ123abc', path: `${name}/${id ?? 'ENQ123abc'}`, get: async () => ({ exists: !!h.enquiry, data: () => h.enquiry }) }),
    }),
    batch: () => {
      const b = { creates: [] as Array<[string, Doc]>, committed: false }
      h.batches.push(b)
      return {
        create: (ref: { path: string }, data: Doc) => { b.creates.push([ref.path, data]) },
        set: (ref: { path: string }, data: Doc) => { b.creates.push([ref.path, data]) },
        commit: async () => { if (h.commitFails) throw new Error('UNAVAILABLE: backend down'); b.committed = true },
      }
    },
  },
}))
vi.mock('@/lib/notifications/outbox', async orig => {
  const real = await orig<typeof import('@/lib/notifications/outbox')>()
  return { ...real, scheduleOutboxDelivery: (...ids: string[]) => { h.scheduled.push(...ids) } }
})

const support = await import('@/lib/notifications/supportEnquiry')
const { buildEnquiryEmailHtml } = await import('@/lib/marketing/enquiry')
const { POST } = await import('@/app/api/contact/route')
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')

const ENQ = { fullName: 'Asha Rao', workEmail: 'asha@example.com', phone: '+91 90000 00000', organization: 'Acme', message: 'We run a 10k.', status: 'new', createdAt: { toDate: () => new Date('2026-11-14T06:30:00Z') } }
const envBefore = process.env.SUPPORT_EMAIL
beforeEach(() => {
  h.enquiry = { ...ENQ }; h.send = { success: true }; h.sends.length = 0; h.available = true
  h.batches.length = 0; h.commitFails = false; h.scheduled.length = 0
  delete process.env.SUPPORT_EMAIL
})
afterEach(() => { if (envBefore === undefined) delete process.env.SUPPORT_EMAIL; else process.env.SUPPORT_EMAIL = envBefore })

describe('the reference-only alert message', () => {
  it('stable id per enquiry; support audience; no personal data; existing outbox schema', () => {
    const m = support.supportEnquiryNotice('ENQ123abc')
    expect(m.id).toBe('contact_enquiry_ENQ123abc')
    expect(m.audience).toEqual({ kind: 'support', enquiryId: 'ENQ123abc' })
    expect(m.facts).toEqual([{ label: 'Enquiry ID', value: 'ENQ123abc' }])
    expect(JSON.stringify(m)).not.toMatch(/Asha|example\.com|90000|10k/)
  })
})

describe('deliverSupportEnquiry — reads the enquiry at delivery and sends the same email', () => {
  it('the same subject and body as before (plus the reference), to the default mailbox, via the engine', async () => {
    expect(await support.deliverSupportEnquiry('ENQ123abc')).toEqual({ kind: 'sent' })
    expect(h.sends).toHaveLength(1)
    const { type, p } = h.sends[0]
    expect(type).toBe('CUSTOM_EMAIL')
    expect(p.to).toBe('support@registerdesk.in')
    expect(p.subject).toBe('New Contact Enquiry — Asha Rao')
    const received = new Date('2026-11-14T06:30:00Z').toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })
    expect(p.html).toBe(buildEnquiryEmailHtml(support.enquiryFromRecord(ENQ), received, 'ENQ123abc'))
    expect(String(p.html)).toContain('Enquiry reference: ENQ123abc')
  })

  it('without a reference the email body is byte-identical to the former one', () => {
    const e = support.enquiryFromRecord(ENQ)
    expect(buildEnquiryEmailHtml(e, 'now', undefined)).toBe(buildEnquiryEmailHtml(e, 'now'))
    expect(buildEnquiryEmailHtml(e, 'now')).not.toContain('Enquiry reference')
  })

  it('SUPPORT_EMAIL overrides the recipient (resolved now); a non-address fails safely — nothing sent anywhere', async () => {
    process.env.SUPPORT_EMAIL = '  helpdesk@example.org  '
    await support.deliverSupportEnquiry('ENQ123abc')
    expect(h.sends[0].p.to).toBe('helpdesk@example.org')
    process.env.SUPPORT_EMAIL = 'not-an-email'
    expect(await support.deliverSupportEnquiry('ENQ123abc')).toMatchObject({ kind: 'failed', error: expect.stringContaining('SUPPORT_EMAIL') })
    expect(h.sends).toHaveLength(1)
    process.env.SUPPORT_EMAIL = '   '
    expect(support.resolveSupportEmail()).toBe('support@registerdesk.in')        // empty ⇒ the existing default
  })

  it.each([
    [{ success: false, suppressed: true }, { kind: 'suppressed' }],
    [{ success: false, deliveryUnknown: true }, { kind: 'unknown' }],
    [{ success: false, error: 'SMTP 451' }, { kind: 'failed', error: 'SMTP 451' }],
    [{ success: true }, { kind: 'sent' }],
  ])('engine result %j ⇒ %j (the outbox maps these exactly as for attendees)', async (res, outcome) => {
    h.send = res
    expect(await support.deliverSupportEnquiry('ENQ123abc')).toEqual(outcome)
  })

  it('a missing enquiry is skipped; a disabled email channel is a (retried) failure', async () => {
    h.enquiry = null
    expect(await support.deliverSupportEnquiry('gone')).toEqual({ kind: 'skip', reason: 'enquiry_missing' })
    h.enquiry = { ...ENQ }; h.available = false
    expect(await support.deliverSupportEnquiry('ENQ123abc')).toMatchObject({ kind: 'failed', error: 'email channel disabled' })
    expect(h.sends).toEqual([])
  })
})

describe('the route: one atomic batch, then scheduling — no direct email', () => {
  const post = (body: Doc, ip = '10.0.0.' + Math.floor(Math.random() * 250)) =>
    POST(new NextRequest('http://x/api/contact', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) }))
  const valid = { fullName: 'Asha Rao', workEmail: 'asha@example.com', message: 'We run a 10k road race and need registrations for 2,000 runners.' }

  it('the enquiry and its alert are created in ONE batch; delivery is scheduled only after the commit', async () => {
    const res = await post(valid)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(h.batches).toHaveLength(1)
    const [b] = h.batches
    expect(b.committed).toBe(true)
    expect(b.creates.map(c => c[0])).toEqual(['enquiries/ENQ123abc', 'notificationOutbox/contact_enquiry_ENQ123abc'])
    expect(b.creates[0][1]).toMatchObject({ ...valid, status: 'new' })
    expect(b.creates[1][1]).toMatchObject({ audience: { kind: 'support', enquiryId: 'ENQ123abc' }, status: 'pending', attempts: 0 })
    expect(JSON.stringify(b.creates[1][1])).not.toMatch(/Asha|example\.com|10k/)
    expect(h.scheduled).toEqual(['contact_enquiry_ENQ123abc'])
    expect(h.sends).toEqual([])                                                 // nothing emailed by the route
  })

  it('a failed commit: the same 500 answer, nothing scheduled, and the log carries no personal data', async () => {
    h.commitFails = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const res = await post(valid)
    const logged = spy.mock.calls.flat().map(String).join(' ')
    spy.mockRestore()
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ success: false, error: 'We could not submit your enquiry just now. Please try again, or email us directly.' })
    expect(h.scheduled).toEqual([])
    expect(logged).not.toMatch(/Asha|example\.com|10k/)
  })

  it('validation (400), honeypot (200, nothing stored) and rate limiting (429 after 5) are unchanged', async () => {
    const bad = await post({ fullName: '', workEmail: 'x', message: '' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ success: false, error: 'Please check the highlighted fields.' })
    const trap = await post({ ...valid, website: 'http://spam' })
    expect(await trap.json()).toEqual({ success: true })
    expect(h.batches).toHaveLength(0)
    for (let i = 0; i < 5; i++) expect((await post(valid, '10.9.9.9')).status).toBe(200)
    const limited = await post(valid, '10.9.9.9')
    expect(limited.status).toBe(429)
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('5')
  })

  it('no direct-email path remains in the route', () => {
    const src = read('app/api/contact/route.ts').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n')
    expect(src).not.toMatch(/sendCustomEmail|getEmailProvider|resolvePlatformEmailProvider|notificationEngine/)
    expect(src).toContain('stageOutboxMessage(batch, supportEnquiryNotice(enquiryId))')
    expect(src.indexOf('await batch.commit()')).toBeLessThan(src.indexOf('scheduleOutboxDelivery('))
  })

  it('the outbox support branch reuses the attendee semantics (lease claim, scrubbed errors, attempt cap)', () => {
    const o = read('lib/notifications/outbox.ts')
    const fn = o.slice(o.indexOf('async function deliverSupportMessage'), o.indexOf('/** Cron: delivers every message that is due'))
    for (const s of ["if (s.leaseId !== leaseId) return 'lost' as const", 'scrubPersonalData(', 'attempts >= OUTBOX_MAX_ATTEMPTS', "['inflight.' + key]: leaseId", "terminal('unconfirmed'"]) expect(fn, s).toContain(s)
    expect(o).toContain("if (d.audience?.kind === 'support') return await deliverSupportMessage(r, d.audience, leaseId, now)")
  })
})
