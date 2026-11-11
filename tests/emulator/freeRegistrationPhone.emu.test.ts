// RD-B3 follow-up — a free registration on a form with NO phone field, through the real
// POST /api/registrations/submit handler and createRegistration transaction on the emulator.
// Before the fix this returned 500 ("Cannot use undefined as a Firestore value … attendee.phone").
// Stubbed as sportsWaiver.emu: gate, rate limiters, confirmation email. No email or message is sent.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 120_000
const P = `nophone${process.pid}`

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

type Json = Record<string, unknown>

describeEmu('free registration — phone optional', () => {
  let adminDb: import('firebase-admin/firestore').Firestore
  let submit: (r: NextRequest) => Promise<Response>
  const slugs: string[] = []
  let n = 0

  async function seedEvent(key: string, rules: Json = {}) {
    const slug = `${P}-${key}`
    slugs.push(slug)
    await adminDb.doc(`events/${slug}`).set({
      uid: `${P}-owner`, draftId: `${slug}-draft`, slug, status: 'published', lifecycleStatus: 'published', totalCapacity: 100,
      eventType: 'workshop', eventSubtype: null,
      pricing: { eventType: 'free', passes: [{ id: 'p1', name: 'Entry', type: 'free', price: 0, unlimited: false, quantity: 100, visibility: 'public', status: 'active' }] },
      eventDetails: { info: { name: `No phone ${key}` }, schedule: { startDate: '2099-12-31', timezone: 'Asia/Kolkata' }, seo: { urlSlug: slug } },
      // A form with NO phone field — only name and email.
      registrationForm: { sections: [], registrationRules: rules },
      accessControl: { type: 'open', confirmationMode: 'auto' },
    })
    return slug
  }
  const post = async (slug: string, attendee: Json) => {
    const res = await submit(new NextRequest('http://x/api/registrations/submit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, passId: 'p1', attendee, formResponses: {}, idempotencyKey: `${P}key${String(++n).padStart(12, '0')}`, termsAccepted: true }),
    }))
    return { status: res.status, body: await res.json().catch(() => ({})) as Json }
  }
  const reg = async (id: unknown) => (await adminDb.doc(`registrations/${String(id)}`).get()).data() as Json

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb } = await import('@/lib/firebase/admin'))
    ;({ POST: submit } = await import('@/app/api/registrations/submit/route') as never)
  }, T)

  afterAll(async () => {
    for (const slug of slugs) {
      for (const d of (await adminDb.collection('registrations').where('eventSlug', '==', slug).get()).docs) await adminDb.recursiveDelete(d.ref).catch(() => null)
      for (const c of (await adminDb.collection('registrationClaims').where('eventSlug', '==', slug).get().catch(() => null))?.docs ?? []) await c.ref.delete().catch(() => null)
      await adminDb.recursiveDelete(adminDb.doc(`events/${slug}`)).catch(() => null)
      await adminDb.doc(`registrationCounters/${slug}`).delete().catch(() => null)
    }
  }, T)

  it('a form with no phone field registers (was a 500), with no phone stored', async () => {
    const slug = await seedEvent('none')
    for (const attendee of [{ name: 'Asha', email: 'asha@rd.test' }, { name: 'Ravi', email: 'ravi@rd.test', phone: '' }, { name: 'Mira', email: 'mira@rd.test', phone: '   ' }]) {
      const r = await post(slug, attendee)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      const doc = await reg(r.body.registrationId)
      expect(doc.attendee).not.toHaveProperty('phone')
      expect((doc.attendee as Json).email).toBe(attendee.email)
    }
  }, T)

  it('a supplied phone is still stored (trimmed, as before)', async () => {
    const slug = await seedEvent('with')
    const r = await post(slug, { name: 'Dev', email: 'dev@rd.test', phone: ' +919876543210 ' })
    expect(r.status, JSON.stringify(r.body)).toBe(200)
    expect(((await reg(r.body.registrationId)).attendee as Json).phone).toBe('+919876543210')
  }, T)

  it('phone validation is unchanged: Limit by Mobile still requires one, and refuses a repeat', async () => {
    const slug = await seedEvent('limit', { limitPerMobile: true })
    const missing = await post(slug, { name: 'A', email: 'a1@rd.test' })
    expect(missing.status).toBe(400)
    expect(missing.body.reason).toBe('PHONE_REQUIRED')
    expect((await post(slug, { name: 'A', email: 'a2@rd.test', phone: '+919000000001' })).status).toBe(200)
    const again = await post(slug, { name: 'B', email: 'b2@rd.test', phone: '+919000000001' })
    expect(again.status).toBe(409)
    expect(again.body.reason).toBe('DUPLICATE_MOBILE')
  }, T)
})
