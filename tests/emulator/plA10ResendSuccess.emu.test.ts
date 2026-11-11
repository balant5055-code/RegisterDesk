// PL-A10 · the SUCCESSFUL ticket-email resend, end to end through the REAL email stack: resendTicketEmail →
// notificationEngine → SES provider (lib/email/ses.ts) → SendEmailCommand. Only the AWS client is replaced (an in-memory
// SESv2Client answering with a MessageId), so nothing leaves the process. Asserts: one SendEmail to the attendee,
// emailStatus 'sent' + emailSentAt persisted, the resend claim held, and an immediate second resend refused (429)
// without a second SendEmail.

import { describe, it, expect, beforeAll, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const P = `p10r${process.pid}`

const h = vi.hoisted(() => {
  // Read by lib/env at import time: SES becomes the configured provider (static fake credentials, explicit region).
  process.env.SES_FROM_EMAIL = 'tickets@pla10.invalid'
  process.env.AWS_REGION = 'ap-south-1'
  return { sent: [] as Array<Record<string, unknown>> }
})
vi.mock('@aws-sdk/client-sesv2', () => {
  class SendEmailCommand { input: Record<string, unknown>; constructor(input: Record<string, unknown>) { this.input = input } }
  class SESv2Client {
    async send(cmd: SendEmailCommand) { h.sent.push(cmd.input); return { MessageId: `sim-${h.sent.length}`, $metadata: { httpStatusCode: 200 } } }
  }
  return { SESv2Client, SendEmailCommand }
})
vi.mock('@/lib/monitoring/sentry', async orig => ({ ...(await orig<typeof import('@/lib/monitoring/sentry')>()), captureError: () => undefined, captureFinancialError: () => undefined }))

describeEmu('PL-A10 · successful ticket-email resend through the real provider', () => {
  let db: import('firebase-admin/firestore').Firestore
  let resend: typeof import('@/lib/registrations/resendTicketEmail')

  beforeAll(async () => {
    if (!(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) throw new Error('demo project only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    resend = await import('@/lib/registrations/resendTicketEmail')
  }, T)

  it('sends exactly one email to the attendee, records "sent", and refuses an immediate second resend', async () => {
    const id = `${P}-r1`, slug = `${P}-ev`, email = `${P}.attendee@pla10.invalid`
    await db.doc(`events/${slug}`).set({ uid: `${P}-org`, slug, eventDetails: { info: { name: 'Resend Event' }, schedule: { startDate: '2099-01-01', startTime: '09:00' }, venue: { type: 'physical', physical: { name: 'Hall', city: 'Pune' } } } })
    await db.doc(`registrations/${id}`).set({ id, organizerUid: `${P}-org`, eventSlug: slug, eventName: 'Resend Event', passName: 'General', ticketCode: 'RD-PLA10RS', status: 'confirmed', paymentStatus: 'not_required', emailStatus: 'failed', attendee: { name: 'Resend Attendee', email } })

    expect(await resend.resendRegistrationTicketEmail(id)).toEqual({ ok: true })
    expect(h.sent).toHaveLength(1)
    const input = h.sent[0] as { Destination?: { ToAddresses?: string[] }; Content?: { Raw?: { Data?: Uint8Array | string } } }
    expect(input.Destination?.ToAddresses).toEqual([email])
    // raw MIME carries the From / To headers (the body is transfer-encoded)
    const raw = Buffer.from(input.Content?.Raw?.Data ?? '').toString('utf8')
    expect(raw).toMatch(/^From: .*tickets@pla10\.invalid/m)
    expect(raw).toMatch(new RegExp(`^To: .*${email.replace(/\./g, '\\.')}`, 'm'))

    const after = (await db.doc(`registrations/${id}`).get()).data() ?? {}
    expect(after.emailStatus).toBe('sent')
    expect(after.emailSentAt).toBeDefined()
    expect(after.ticketResendClaimedAt).toBeDefined()
    expect(after.emailFailureReason).toBeUndefined()

    // the claim window holds: no second SendEmail
    expect(await resend.resendRegistrationTicketEmail(id)).toMatchObject({ ok: false, status: 429 })
    expect(h.sent).toHaveLength(1)

    await Promise.all([db.doc(`registrations/${id}`).delete(), db.doc(`events/${slug}`).delete()])
  }, T)
})
