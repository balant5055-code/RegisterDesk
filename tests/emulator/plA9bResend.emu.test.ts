// PL-A9B · P2-2 — the ticket-email resend over real Firestore (private namespace): one resend per window under
// concurrency, a definite failure releases the claim, an ambiguous outcome keeps it, and the organizer's status read
// returns the confirmation's ACTUAL outbox state behind the existing authorization. Email engine stubbed (no email leaves).

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p9b${process.pid}`

const h = vi.hoisted(() => ({ sends: 0, next: [] as Array<{ success: boolean; deliveryUnknown?: boolean; error?: string }>, who: '' }))
vi.mock('@/lib/notifications', async orig => {
  const real = await orig<typeof import('@/lib/notifications')>()
  return { ...real, notificationEngine: { ...real.notificationEngine, isAvailable: () => true,
    send: async () => { h.sends++; await new Promise(r => setTimeout(r, 150)); return h.next.shift() ?? { success: true } } } }
})
vi.mock('@/lib/team/access', async orig => ({ ...(await orig<typeof import('@/lib/team/access')>()), verifyCaller: async () => (h.who ? { uid: h.who, email: null } : null) }))
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureError: () => undefined, captureFinancialError: () => undefined }))

describeEmu('PL-A9B · ticket-email resend + delivery status', () => {
  let db: import('firebase-admin/firestore').Firestore
  let resend: typeof import('@/lib/registrations/resendTicketEmail')
  let route: typeof import('@/app/api/organizer/registrations/[registrationId]/resend-email/route')
  const ORG = `${P}-org`, OTHER = `${P}-other`
  let n = 0

  async function reg(extra: Record<string, unknown> = {}) {
    const id = `${P}-r-${++n}`, slug = `${P}-ev`
    await db.doc(`events/${slug}`).set({ uid: ORG, slug, eventDetails: { info: { name: 'Ev' }, schedule: { startDate: '2099-01-01' } } })
    await db.doc(`registrations/${id}`).set({ id, organizerUid: ORG, eventSlug: slug, eventName: 'Ev', passName: 'P', ticketCode: `T${n}`, status: 'confirmed', paymentStatus: 'not_required', attendee: { name: 'A', email: `a${n}@p9b.invalid` }, ...extra })
    return id
  }
  const get = async (id: string, who: string) => {
    h.who = who
    try { const r = await route.GET(new NextRequest(`http://x/api/organizer/registrations/${id}/resend-email`, { headers: { authorization: 'Bearer t' } }), { params: Promise.resolve({ registrationId: id }) }); return { status: r.status, body: await r.json() as Record<string, unknown> } }
    finally { h.who = '' }
  }

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    resend = await import('@/lib/registrations/resendTicketEmail')
    route = await import('@/app/api/organizer/registrations/[registrationId]/resend-email/route')
    for (const u of [ORG, OTHER]) await db.doc(`users/${u}`).set({ uid: u, role: 'organizer', accountStatus: 'active', workspaceOwner: true })
  }, T)
  beforeEach(() => { h.sends = 0; h.next.length = 0 })

  it('three concurrent resends → ONE email; the others are refused (429) while the window lasts', async () => {
    const id = await reg()
    const out = await Promise.all([1, 2, 3].map(() => resend.resendRegistrationTicketEmail(id)))
    expect(out.filter(o => o.ok).length).toBe(1)
    expect(out.filter(o => !o.ok && o.status === 429).length).toBe(2)
    expect(h.sends).toBe(1)
    expect(await resend.resendRegistrationTicketEmail(id)).toMatchObject({ ok: false, status: 429 })
    expect(h.sends).toBe(1)
  }, T)

  it('a DEFINITE failure releases the claim — an immediate retry is allowed', async () => {
    const id = await reg()
    h.next.push({ success: false, error: 'Email service unreachable (not sent)' })
    expect(await resend.resendRegistrationTicketEmail(id)).toMatchObject({ ok: false, status: 502 })
    expect((await db.doc(`registrations/${id}`).get()).get('ticketResendClaimedAt')).toBeUndefined()
    expect(await resend.resendRegistrationTicketEmail(id)).toEqual({ ok: true })
    expect(h.sends).toBe(2)
  }, T)

  it('an AMBIGUOUS outcome keeps the claim — no blind second send', async () => {
    const id = await reg()
    h.next.push({ success: false, deliveryUnknown: true, error: 'timed out' })
    expect(await resend.resendRegistrationTicketEmail(id)).toMatchObject({ ok: false })
    expect(await resend.resendRegistrationTicketEmail(id)).toMatchObject({ ok: false, status: 429 })
    expect(h.sends).toBe(1)
  }, T)

  it('an expired claim no longer blocks', async () => {
    const id = await reg()
    const { Timestamp } = await import('firebase-admin/firestore')
    await db.doc(`registrations/${id}`).update({ ticketResendClaimedAt: Timestamp.fromMillis(Date.now() - resend.RESEND_WINDOW_MS - 1000) })
    expect(await resend.resendRegistrationTicketEmail(id)).toEqual({ ok: true })
  }, T)

  it('status read: the confirmation outbox state, status only, behind ownership', async () => {
    const id = await reg({ emailStatus: 'failed' })
    expect(await get(id, ORG)).toMatchObject({ status: 200, body: { success: true, delivery: 'none', emailStatus: 'failed', resendCoolingDown: false } })
    await db.doc(`notificationOutbox/reg_confirm_${id}`).set({ audience: { kind: 'attendee', notification: 'registration_confirmation', registrationId: id }, status: 'unconfirmed', lastError: 'attendee: no definite answer' })
    const r = await get(id, ORG)
    expect(r.body).toMatchObject({ delivery: 'unconfirmed' })
    expect(JSON.stringify(r.body)).not.toContain('lastError')
    expect(JSON.stringify(r.body)).not.toContain('@p9b.invalid')
    // another organizer cannot read it
    expect((await get(id, OTHER)).status).toBeGreaterThanOrEqual(403)
    // after a resend the cooldown is reported
    await resend.resendRegistrationTicketEmail(id)
    expect((await get(id, ORG)).body).toMatchObject({ resendCoolingDown: true })
  }, T)
})
