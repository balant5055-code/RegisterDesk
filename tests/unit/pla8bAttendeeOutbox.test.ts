// PL-A8B — durable attendee notifications: pure helpers + source contracts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'

// the Admin SDK is never reached by the pure helpers under test (no credentials in the unit environment)
vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) }, adminAuth: {} }))
import { join } from 'node:path'
import {
  confirmationOutboxId, refundEmailOutboxId, scrubPersonalData, readAttendeeAudience, attendeeOutboxDoc, ATTENDEE_RECIPIENT_KEY,
} from '@/lib/notifications/attendeeOutbox'
import { confirmationSkipReason } from '@/lib/notifications/attendeeDelivery'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const ID = /^[A-Za-z0-9_:.-]{1,200}$/

describe('ids — deterministic, one per occurrence, always outbox-safe', () => {
  it('the approved keys', () => {
    expect(confirmationOutboxId('AbC123')).toBe('reg_confirm_AbC123')
    expect(refundEmailOutboxId('rfnd_ABC')).toBe('refund_email_rfnd_ABC')
    expect(refundEmailOutboxId('mrr_reg1_key-00000001')).toBe('refund_email_mrr_reg1_key-00000001')
  })
  it('an id with other characters or over 200 chars is hashed — deterministically, never truncated into a collision', () => {
    const long = 'x'.repeat(250)
    expect(refundEmailOutboxId(long)).toMatch(/^refund_email_h_[0-9a-f]{40}$/)
    expect(refundEmailOutboxId(long)).toBe(refundEmailOutboxId(long))
    expect(refundEmailOutboxId(long)).not.toBe(refundEmailOutboxId('x'.repeat(251)))
    expect(refundEmailOutboxId('a/b c')).toMatch(ID)
    expect(confirmationOutboxId('a/b')).not.toBe(confirmationOutboxId('a_b'))
  })
})

describe('🔒 personal data', () => {
  it('the outbox document carries references and delivery state only', () => {
    const d = attendeeOutboxDoc({ kind: 'attendee', notification: 'refund_completed', registrationId: 'r1', refundId: 'rf1', refundAmountPaise: 2500, refundSource: 'gateway_partial' })
    expect(Object.keys(d).sort()).toEqual(['attempts', 'attendeeMessage', 'audience', 'createdAt', 'delivered', 'lastError', 'nextAttemptAt', 'skipped', 'status'])
    expect(ATTENDEE_RECIPIENT_KEY).toBe('attendee')
  })
  it('scrubPersonalData removes addresses and bearer tokens from provider errors', () => {
    expect(scrubPersonalData('550 Mailbox priya.s+tag@example.co.in unavailable')).toBe('550 Mailbox [address] unavailable')
    expect(scrubPersonalData('<a.b@c.d>, "x@y.z"')).not.toMatch(/@/)
    expect(scrubPersonalData('auth Bearer eyJhbGciOi.abc.def failed')).toBe('auth Bearer [token] failed')
    expect(scrubPersonalData('x'.repeat(500)).length).toBe(300)
  })
})

describe('readAttendeeAudience — only a complete reference set is deliverable', () => {
  it.each([
    [{ kind: 'attendee', notification: 'registration_confirmation', registrationId: 'r' }, true],
    [{ kind: 'attendee', notification: 'refund_completed', registrationId: 'r', refundId: 'f', refundAmountPaise: 1, refundSource: 'manual' }, true],
    [{ kind: 'attendee', notification: 'refund_completed', registrationId: 'r', refundId: 'f', refundAmountPaise: 0, refundSource: 'manual' }, false],
    [{ kind: 'attendee', notification: 'refund_completed', registrationId: 'r', refundId: 'f', refundAmountPaise: 1.5, refundSource: 'manual' }, false],
    [{ kind: 'attendee', notification: 'refund_completed', registrationId: 'r', refundAmountPaise: 1, refundSource: 'manual' }, false],
    [{ kind: 'attendee', notification: 'refund_completed', registrationId: 'r', refundId: 'f', refundAmountPaise: 1, refundSource: 'other' }, false],
    [{ kind: 'organizer', organizerUid: 'o' }, false],
    [{ kind: 'attendee', notification: 'other', registrationId: 'r' }, false],
    [null, false],
  ])('%j → %s', (a, ok) => expect(readAttendeeAudience(a) !== null).toBe(ok))
})

describe('a confirmation is only sent to a registration that is still confirmed', () => {
  const ok = { status: 'confirmed', paymentStatus: 'paid', ticketCode: 'T', eventSlug: 'e', organizerUid: 'o', attendee: { email: 'a@b.c' } }
  it.each([
    [ok, null],
    [null, 'registration_missing'],
    [{ ...ok, status: 'pending' }, 'registration_pending'],
    [{ ...ok, status: 'cancelled' }, 'registration_cancelled'],
    [{ ...ok, paymentStatus: 'refunded' }, 'payment_refunded'],
    [{ ...ok, paymentStatus: 'refund_pending' }, 'payment_refund_pending'],
    [{ ...ok, attendee: {} }, 'registration_incomplete'],
  ])('%j → %s', (reg, why) => expect(confirmationSkipReason(reg as never)).toBe(why))
})

describe('source contracts', () => {
  const settle = src('lib/payments/settleCapturedRegistration.ts')
  const refunds = src('lib/refunds/registrationRefunds.ts')
  const manual = src('lib/refunds/manualRefunds.ts')
  it('settlement READS the message before any write and stages it only for a confirmed registration', () => {
    expect(settle).toMatch(/const intentSnap = await txn\.get\(intentRef\)\s*\n[\s\S]{0,200}const confirmOutboxSnap = await txn\.get\(attendeeOutboxRef\(confirmationOutboxId\(registrationId\)\)\)/)
    expect(settle).toMatch(/if \(settledStatus === 'confirmed'\) \{\n\s+stageAttendeeNotification\(txn, confirmationOutboxId\(registrationId\), confirmOutboxSnap/)
    expect(settle).not.toMatch(/sendConfirmationEmail\(/)
  })
  it('every refund completion stages the email in its own transaction (read in the read phase)', () => {
    expect(refunds.match(/tx\.get\(attendeeOutboxRef\(emailId\)\)/g)?.length).toBe(3)
    expect(refunds).toMatch(/refundSource: 'gateway_full' \}\)\n\s+return 'won' as const/)
    expect(refunds).toMatch(/refundSource: 'gateway_full' \}\)\n\s+\}\n\s+return \{ claimed: true, record \}/)
    expect(refunds.match(/stagePartialEmail\(String\(intent\.registrationId\)\)/g)?.length).toBe(2)
    expect(manual).toMatch(/tx\.get\(emailRef\)/)
    expect(manual).toMatch(/refundSource: 'manual'/)
  })
  it('the fire-and-forget refund emails are gone (no second send)', () => {
    expect(src('app/api/organizer/registrations/[registrationId]/refund/route.ts')).not.toMatch(/sendRefundEmail\(/)
    expect(src('app/api/webhooks/razorpay/route.ts')).not.toMatch(/sendRefundEmail\(/)
  })
  it('the outbox refuses to stage an attendee message through the content-carrying path, and keeps its content rule', () => {
    const o = src('lib/notifications/outbox.ts')
    expect(o).toContain("if (m.audience.kind === 'attendee') throw new Error('attendee messages are staged through attendeeOutbox')")
    expect(o).toMatch(/Never bank\/account numbers, PAN, IFSC,\s*\n\/\/ credentials or attendee personal data\./)
    expect(o).toContain("d.status === 'skipped') return 'done' as const")
  })
  it('no financial module was given a write it did not have: the staging helper only creates the outbox document', () => {
    const a = src('lib/notifications/attendeeOutbox.ts')
    // EMAIL-REL-1 — plus the manual-retry re-arm (rearmConfirmationForRetry), which writes ONLY the outbox document too
    expect(a.match(/tx\.(create|set|update|delete)\(/g)).toEqual(['tx.create(', 'tx.create(', 'tx.update('])
    const rearm = a.slice(a.indexOf('export async function rearmConfirmationForRetry('))
    expect(rearm.match(/tx\.(create|update)\(\w+/g)).toEqual(['tx.create(ref', 'tx.update(ref'])
    expect(rearm).toContain('const ref = attendeeOutboxRef(id)')
  })
})
