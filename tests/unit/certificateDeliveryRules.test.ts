// CERT-P4 · the pure delivery rules (lib/certificates/delivery): one state per channel, what a confirmed delivery
// sends to whom, and the recipient filters that the server applies over the whole event. The server path itself is
// tested against real Firestore in tests/emulator/certificateDelivery.emu.test.ts.

import { describe, it, expect } from 'vitest'
import {
  DELIVERY_STATES, OVERALL_DELIVERY_LABEL, addToDeliverySummary, channelOutcome, emptyDeliverySummary, overallDelivery,
  MAX_DELIVERY_ATTEMPTS, deliveryIntent, emailState, emptyPlan, matchesRecipient, matchesSearch, parseRecipientFilter,
  planCertificate, recipientFilterParams, whatsappState, type DeliveryOptions, type DeliveryState, type RecipientDelivery,
} from '@/lib/certificates/delivery'

const NOW = Date.parse('2026-12-21T10:00:00Z')
const BOTH: DeliveryOptions = { channels: { email: true, whatsapp: true }, includeUnknown: false, includeSent: false }

function recipient(o: { email?: DeliveryState; whatsapp?: DeliveryState; mail?: boolean; phone?: boolean; excluded?: string; attempts?: number } = {}): RecipientDelivery {
  const ch = (state: DeliveryState) => ({ state, at: null, problem: null, attempts: o.attempts ?? 0 })
  return {
    contact: {
      excluded: o.excluded ?? null,
      email:    o.mail === false ? { ok: false, missing: true, problem: 'No email address.' } : { ok: true },
      whatsapp: o.phone === false ? { ok: false, missing: true, problem: 'No phone number.' } : { ok: true },
    },
    email: ch(o.email ?? 'not_sent'), whatsapp: ch(o.whatsapp ?? 'not_sent'),
  }
}

describe('one state per channel', () => {
  it('a send still inside its lease is sending; one that never reported back is unknown, never "sent"', () => {
    const lease = (ms: number) => ({ toMillis: () => NOW + ms })
    expect(emailState({ emailStatus: 'processing', emailLeaseExpiresAt: lease(60_000) } as never, NOW)).toBe('sending')
    expect(emailState({ emailStatus: 'processing', emailLeaseExpiresAt: lease(-1) } as never, NOW)).toBe('unknown')
    expect(whatsappState({ whatsappStatus: 'processing', whatsappLeaseExpiresAt: lease(-1) } as never, NOW)).toBe('unknown')
    expect(emailState({ emailStatus: null } as never, NOW)).toBe('not_sent')
    expect(whatsappState({ whatsappStatus: 'delivered' } as never, NOW)).toBe('delivered')
    expect(emailState({ emailStatus: 'weird' } as never, NOW)).toBe('not_sent')
  })
  it('email and WhatsApp are read independently', () => {
    const c = { emailStatus: 'failed', whatsappStatus: 'sent' } as never
    expect([emailState(c, NOW), whatsappState(c, NOW)]).toEqual(['failed', 'sent'])
  })
})

describe('what a confirmed delivery sends', () => {
  it('not sent / skipped ⇒ send; failed ⇒ retry; unknown and sent only when the organizer includes them; in progress never', () => {
    const o = { includeUnknown: false, includeSent: false }
    expect(['not_sent', 'skipped', 'failed', 'unknown', 'sent', 'delivered', 'queued', 'sending'].map(s => deliveryIntent(s as DeliveryState, o)))
      .toEqual(['send', 'send', 'retry_failed', null, null, null, null, null])
    expect(deliveryIntent('unknown', { includeUnknown: true, includeSent: false })).toBe('resend_after_review')
    expect(deliveryIntent('sent', { includeUnknown: false, includeSent: true })).toBe('resend')
    expect(deliveryIntent('sending', { includeUnknown: true, includeSent: true })).toBeNull()
  })

  it('counts recipients, contacts, missing details and messages exactly', () => {
    const plan = emptyPlan()
    const valid = { status: 'generated' } as never
    planCertificate(plan, valid, recipient(), BOTH)                                   // 2 messages
    planCertificate(plan, valid, recipient({ phone: false }), BOTH)                   // email only
    planCertificate(plan, valid, recipient({ mail: false, phone: false }), BOTH)      // nothing to send
    planCertificate(plan, valid, recipient({ email: 'failed', whatsapp: 'unknown' }), BOTH)   // email retry; WhatsApp waits for review
    planCertificate(plan, valid, recipient({ excluded: 'Cancelled.' }), BOTH)
    planCertificate(plan, { status: 'revoked' } as never, recipient(), BOTH)
    expect(plan).toMatchObject({ selected: 6, notValid: 1, ineligible: 1, eligible: 4, recipients: 3, messages: 4 })
    expect(plan.email).toMatchObject({ reachable: 3, missing: 1, toSend: 3, retries: 1 })
    expect(plan.whatsapp).toMatchObject({ reachable: 2, missing: 2, toSend: 1, unknown: 1 })
  })

  it('a channel that is off sends nothing on it, and never moves its messages to the other one', () => {
    const plan = emptyPlan()
    const intents = planCertificate(plan, { status: 'generated' } as never, recipient(), { ...BOTH, channels: { email: false, whatsapp: true } })
    expect(intents).toEqual({ whatsapp: 'send' })
    expect([plan.email.toSend, plan.whatsapp.toSend]).toEqual([0, 1])
  })

  it('a recipient who reached the attempt limit is counted, not sent', () => {
    const plan = emptyPlan()
    expect(planCertificate(plan, { status: 'generated' } as never, recipient({ email: 'failed', attempts: MAX_DELIVERY_ATTEMPTS }), { ...BOTH, channels: { email: true, whatsapp: false } })).toBeNull()
    expect(plan.email.tooMany).toBe(1)
  })
})

describe('recipient filters (applied by the server over the whole event)', () => {
  const cert = (o: Record<string, unknown> = {}) => ({ attendeeName: 'Asha Kumar', attendeeEmail: 'asha@example.test', certificateId: 'RDC-2026-ABC123', data: { ticketCode: 'RD-T1' }, status: 'generated', ...o }) as never
  const states = { email: 'failed', whatsapp: 'not_sent' } as const

  it('search matches every word in the name, email, certificate number or ticket code, case and width folded', () => {
    expect(matchesSearch(cert(), 'asha')).toBe(true)
    expect(matchesSearch(cert(), 'KUMAR asha')).toBe(true)
    expect(matchesSearch(cert(), 'rdc-2026-abc')).toBe(true)
    expect(matchesSearch(cert(), 'rd-t1')).toBe(true)
    expect(matchesSearch(cert(), 'asha nobody')).toBe(false)
  })
  it('state, record and missing-contact filters combine; revoked certificates have no delivery state', () => {
    expect(matchesRecipient(cert(), states, { email: 'failed' })).toBe(true)
    expect(matchesRecipient(cert(), states, { email: 'failed', whatsapp: 'sent' })).toBe(false)
    expect(matchesRecipient(cert({ status: 'revoked' }), states, { email: 'failed' })).toBe(false)
    expect(matchesRecipient(cert({ status: 'revoked' }), states, { record: 'revoked' })).toBe(true)
    const contact = recipient({ phone: false }).contact
    expect(matchesRecipient(cert(), states, { missing: 'whatsapp' }, contact)).toBe(true)
    expect(matchesRecipient(cert(), states, { missing: 'email' }, contact)).toBe(false)
    expect(matchesRecipient(cert(), states, { missing: 'whatsapp' })).toBe(false)    // no contact read ⇒ never assumed missing
  })
  it('the query string round-trips, and unknown values are dropped rather than trusted', () => {
    const f = parseRecipientFilter(new URLSearchParams('q=%20asha%20&email=failed&whatsapp=bogus&record=revoked&missing=email'))
    expect(f).toEqual({ q: 'asha', email: 'failed', whatsapp: undefined, record: 'revoked', missing: 'email' })
    expect(parseRecipientFilter(recipientFilterParams(f))).toEqual(f)
    expect(parseRecipientFilter(new URLSearchParams(`q=${'x'.repeat(500)}`)).q).toHaveLength(100)
  })
})

// CERT-P4 correction — one status for both channels.
describe('what email and WhatsApp add up to', () => {
  const o = overallDelivery
  it('a channel that reached them makes it Sent — or Partly sent when the other failed or is unconfirmed; never Not sent', () => {
    for (const ok of ['sent', 'delivered'] as const) {
      for (const other of ['not_sent', 'skipped', 'queued'] as const) { expect(o(ok, other)).toBe('sent'); expect(o(other, ok)).toBe('sent') }
      expect([o(ok, 'sent'), o(ok, 'delivered')]).toEqual(['sent', 'sent'])
      for (const other of ['failed', 'unknown', 'sending'] as const) { expect(o(ok, other)).toBe('partly_sent'); expect(o(other, ok)).toBe('partly_sent') }
    }
    for (const e of DELIVERY_STATES) for (const w of DELIVERY_STATES) {
      if (['sent', 'delivered'].includes(e) || ['sent', 'delivered'].includes(w)) expect(o(e, w), `${e}/${w}`).not.toBe('not_sent')
    }
  })
  it('nothing reached them: Not confirmed beats Failed, Failed beats Not sent; a skipped message is not sent', () => {
    expect([o('unknown', 'failed'), o('failed', 'sending'), o('failed', 'not_sent'), o('not_sent', 'failed'), o('failed', 'failed')]).toEqual(['unconfirmed', 'unconfirmed', 'failed', 'failed', 'failed'])
    expect([o('not_sent', 'not_sent'), o('skipped', 'not_sent'), o('queued', 'skipped')]).toEqual(['not_sent', 'not_sent', 'not_sent'])
    expect(OVERALL_DELIVERY_LABEL).toEqual({ sent: 'Sent', partly_sent: 'Partly sent', not_sent: 'Not sent', failed: 'Failed', unconfirmed: 'Not confirmed' })
  })
  it('each channel is counted on its own, and the event summary adds up to the people in it', () => {
    expect(['sent', 'delivered', 'failed', 'unknown', 'sending', 'not_sent', 'skipped', 'queued'].map(s => channelOutcome(s as DeliveryState)))
      .toEqual(['sent', 'sent', 'failed', 'unconfirmed', 'unconfirmed', 'not_sent', 'not_sent', 'not_sent'])
    const s = emptyDeliverySummary()
    const people: [DeliveryState, DeliveryState][] = [['sent', 'not_sent'], ['not_sent', 'delivered'], ['sent', 'failed'], ['unknown', 'not_sent'], ['failed', 'not_sent'], ['not_sent', 'not_sent']]
    for (const [e, w] of people) addToDeliverySummary(s, e, w)
    expect(s).toEqual({
      certificates: 6,
      overall: { sent: 2, partly_sent: 1, not_sent: 1, failed: 1, unconfirmed: 1 },
      email: { sent: 2, failed: 1, unconfirmed: 1, not_sent: 2 }, whatsapp: { sent: 1, failed: 1, unconfirmed: 0, not_sent: 4 },
    })
    expect(Object.values(s.overall).reduce((a, b) => a + b)).toBe(s.certificates)
  })
  it('the overall filter uses the same rule, over valid certificates only', () => {
    const c = (status = 'generated') => ({ attendeeName: 'A', attendeeEmail: 'a@x.test', certificateId: 'C1', data: {}, status }) as never
    expect(matchesRecipient(c(), { email: 'not_sent', whatsapp: 'sent' }, { overall: 'sent' })).toBe(true)
    expect(matchesRecipient(c(), { email: 'not_sent', whatsapp: 'sent' }, { overall: 'not_sent' })).toBe(false)
    expect(matchesRecipient(c(), { email: 'failed', whatsapp: 'sent' }, { overall: 'partly_sent' })).toBe(true)
    expect(matchesRecipient(c('revoked'), { email: 'not_sent', whatsapp: 'not_sent' }, { overall: 'not_sent' })).toBe(false)
    expect(parseRecipientFilter(new URLSearchParams('overall=partly_sent')).overall).toBe('partly_sent')
    expect(parseRecipientFilter(new URLSearchParams('overall=everything')).overall).toBeUndefined()
  })
})
