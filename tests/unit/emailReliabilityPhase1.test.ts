// EMAIL-REL-1 — Email reliability Phase 1: delivery safety, retry integrity and duplicate prevention.
// Pure rules + source contracts. Behaviour on real Firestore through the real outbox: tests/emulator/emailReliabilityPhase1.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }) }, adminAuth: {} }))

import { confirmationSkipReason, stateNoticeSkipReason, confirmationRefusalMessage } from '@/lib/registrations/confirmationEligibility'
import {
  confirmationOutboxId, rejectionOutboxId, cancellationOutboxId, readAttendeeAudience,
} from '@/lib/notifications/attendeeOutbox'
import { NOTIFICATION_META, NotificationType } from '@/lib/notifications/catalog'
import { accountStatusNotice } from '@/lib/admin/organizerService'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const reg = (o: Record<string, unknown> = {}) => ({
  status: 'confirmed', paymentStatus: 'paid', amount: 50_000, ticketCode: 'RD-ABC12345', eventSlug: 'city-run', organizerUid: 'org1',
  attendee: { email: 'a@example.test', name: 'Asha' }, ...o,
})

// ═══ 1 · registration retry safety — THE eligibility rule ════════════════════════════════════════════
describe('confirmation eligibility (every confirmation path: outbox, email-log retry, ticket resend)', () => {
  it('a confirmed paid or free registration may be confirmed', () => {
    expect(confirmationSkipReason(reg())).toBeNull()
    expect(confirmationSkipReason(reg({ paymentStatus: 'not_required', amount: 0 }))).toBeNull()
  })
  it.each([
    ['cancelled', { status: 'cancelled' }, 'registration_cancelled'],
    ['rejected', { status: 'rejected' }, 'registration_rejected'],
    ['pending approval', { status: 'pending' }, 'registration_pending'],
    ['waitlisted', { status: 'waitlisted' }, 'registration_waitlisted'],
    ['fully refunded', { paymentStatus: 'refunded' }, 'payment_refunded'],
    ['refund in progress', { paymentStatus: 'refund_pending' }, 'payment_refund_pending'],
    ['payment incomplete', { paymentStatus: 'pending' }, 'payment_incomplete'],
    ['an unknown payment state', { paymentStatus: 'authorized' }, 'payment_incomplete'],
    ['a paid amount with no recorded payment', { paymentStatus: undefined, amount: 1500 }, 'payment_incomplete'],
    ['no address', { attendee: { email: '' } }, 'registration_incomplete'],
    ['no ticket code', { ticketCode: '' }, 'registration_incomplete'],
  ])('%s → refused', (_n, patch, reason) => {
    expect(confirmationSkipReason(reg(patch))).toBe(reason)
  })
  it('a legacy FREE record with no payment status still confirms (no amount)', () => {
    expect(confirmationSkipReason(reg({ paymentStatus: undefined, amount: 0 }))).toBeNull()
    expect(confirmationSkipReason(reg({ paymentStatus: undefined, amount: undefined }))).toBeNull()
  })
  it('a missing registration is refused, never assumed', () => {
    expect(confirmationSkipReason(null)).toBe('registration_missing')
  })
  it('every refusal has an organizer-facing sentence that names the state, never a payment reference', () => {
    for (const r of ['registration_cancelled', 'registration_rejected', 'registration_pending', 'payment_refunded', 'payment_refund_pending', 'payment_incomplete', 'registration_missing', 'registration_incomplete', 'registration_unknown']) {
      const m = confirmationRefusalMessage(r)
      expect(m.length, r).toBeGreaterThan(10)
      expect(m).not.toMatch(/pay_|rfnd_|order_/)
    }
  })
})

describe('rejection / cancellation notice eligibility (checked again at delivery)', () => {
  it('sent only while the registration is STILL in that state', () => {
    expect(stateNoticeSkipReason(reg({ status: 'rejected' }), 'rejected')).toBeNull()
    expect(stateNoticeSkipReason(reg({ status: 'cancelled' }), 'cancelled')).toBeNull()
    expect(stateNoticeSkipReason(reg({ status: 'confirmed' }), 'cancelled')).toBe('registration_confirmed')   // restored before delivery
    expect(stateNoticeSkipReason(reg({ status: 'cancelled', attendee: {} }), 'cancelled')).toBe('registration_incomplete')
    expect(stateNoticeSkipReason(null, 'rejected')).toBe('registration_missing')
  })
})

// ═══ 2 · stable notification identities ══════════════════════════════════════════════════════════════
describe('notification identities (duplicate prevention without blocking a genuinely new notice)', () => {
  it('ONE confirmation per registration — the inline, cron and manual-retry paths all name the same message', () => {
    expect(confirmationOutboxId('r1')).toBe('reg_confirm_r1')
    expect(confirmationOutboxId('r1')).toBe(confirmationOutboxId('r1'))
  })
  it('ONE rejection per registration (rejected is terminal)', () => {
    expect(rejectionOutboxId('r1')).toBe('reg_reject_r1')
  })
  it('a cancellation per CANCELLATION: cancel → restore → cancel is two notices, a retried transaction is one', () => {
    expect(cancellationOutboxId('r1', '1700000000000')).toBe(cancellationOutboxId('r1', '1700000000000'))
    expect(cancellationOutboxId('r1', '1700000000000')).not.toBe(cancellationOutboxId('r1', '1700000009999'))
    expect(cancellationOutboxId('r1', 'x')).toMatch(/^reg_cancel_/)
  })
  it('the new attendee kinds round-trip through the stored audience; a malformed one is refused', () => {
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_rejected', registrationId: 'r1' }))
      .toEqual({ kind: 'attendee', notification: 'registration_rejected', registrationId: 'r1' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_cancelled', registrationId: 'r1', cancellationId: 'c1' }))
      .toEqual({ kind: 'attendee', notification: 'registration_cancelled', registrationId: 'r1', cancellationId: 'c1' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_cancelled', registrationId: 'r1' })).toBeNull()
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_rejected' })).toBeNull()
  })
  it('an account-status notice is one message per status change (never collapsed, never duplicated by a retry)', () => {
    const a = accountStatusNotice('u1', 'suspend', 'spam', 1000)
    expect(a.id).toBe(accountStatusNotice('u1', 'suspend', 'spam', 1000).id)
    expect(a.id).not.toBe(accountStatusNotice('u1', 'suspend', 'spam', 2000).id)
    expect(a.id).not.toBe(accountStatusNotice('u1', 'reactivate', '', 1000).id)
    // EMAIL-REL-3 — the admin's free-text reason is internal and is no longer emailed (facts empty); the notice is gated
    // at delivery on the account still being in the announced state
    expect(a).toMatchObject({ audience: { kind: 'organizer', organizerUid: 'u1' }, subject: 'Your RegisterDesk account has been suspended', facts: [], template: 'account_status', templateRef: { status: 'suspended' } })
    // the reactivation notice no longer promises publishing (the account's email may still be unverified)
    const r = accountStatusNotice('u1', 'reactivate', '', 1000)
    expect(`${r.subject} ${r.intro}`).not.toMatch(/publish/i)
  })
})

// ═══ 3 · source contracts — every corrected delivery path ════════════════════════════════════════════
describe('the email-log retry: authoritative registration, ONE outbox message', () => {
  const r = code(read('app/api/organizer/email-logs/[logId]/retry/route.ts'))
  it('re-reads the registration on the server, checks ownership and eligibility BEFORE anything is sent', () => {
    const iRead = r.indexOf("collection('registrations').doc(log.registrationId).get()")
    const iOwn = r.indexOf('if (reg.organizerUid !== uid)')
    const iElig = r.indexOf('confirmationSkipReason(')
    const iRearm = r.indexOf('rearmConfirmationForRetry(')
    expect(iRead).toBeGreaterThan(0)
    expect(iOwn).toBeGreaterThan(iRead)
    expect(iElig).toBeGreaterThan(iOwn)
    expect(iRearm).toBeGreaterThan(iElig)
  })
  it('never sends a confirmation of its own — it delivers the registration\'s outbox message', () => {
    expect(r).not.toMatch(/NotificationType\.REGISTRATION_CONFIRMATION|notificationEngine\.send\(/)
    expect(r).toContain('const outcome = await deliverAttendeeNow(rearm.id)')
  })
  it('already delivered / unknown / in flight are refused, and every attempt is recorded in the log history', () => {
    expect(r).toContain("if (rearm.kind === 'already_delivered')")
    expect(r).toContain("if (rearm.kind === 'not_resendable')")
    expect(r).toContain("if (rearm.kind === 'in_progress')")
    expect(r).toMatch(/retry: \{ by: callerUid, via: 'outbox', outcome/)
  })
})

describe('the outbox re-arm (rearmConfirmationForRetry)', () => {
  const a = code(read('lib/notifications/attendeeOutbox.ts'))
  const fn = a.slice(a.indexOf('export async function rearmConfirmationForRetry('))
  it('is transactional and refuses a delivered, an unconfirmed / suppressed, or a leased message', () => {
    expect(fn).toContain('return adminDb.runTransaction(async tx => {')
    expect(fn).toMatch(/if \(d\.delivered\?\.\[ATTENDEE_RECIPIENT_KEY\] === true\) return \{ kind: 'already_delivered'/)
    expect(fn).toMatch(/if \(skipped === 'unconfirmed' \|\| skipped === 'suppressed'\) return \{ kind: 'not_resendable'/)
    expect(fn).toMatch(/d\.status === 'sending' && d\.leaseUntil && d\.leaseUntil\.toMillis\(\) > now\) return \{ kind: 'in_progress'/)
  })
  it('keeps history (manualRetries; lastError is never cleared here)', () => {
    expect(fn).toContain('manualRetries: FieldValue.arrayUnion(')
    expect(fn).not.toMatch(/lastError:/)
  })
})

describe('the ticket resend', () => {
  const s = code(read('lib/registrations/resendTicketEmail.ts'))
  it('applies THE eligibility rule before and again INSIDE its claim transaction', () => {
    expect(s.match(/confirmationSkipReason\(/g)?.length).toBe(2)
    expect(s).toMatch(/const fresh = await tx\.get\(regRef\)\s*\n\s*const now = confirmationSkipReason\(/)
  })
})

describe('durable delivery of the notices that used to be fire-and-forget', () => {
  it('rejection: staged in the rejection transaction; the routes schedule the outbox, never send directly', () => {
    for (const f of ['app/api/organizer/registrations/[registrationId]/reject/route.ts', 'app/api/organizer/registrations/bulk-reject/route.ts']) {
      const r = code(read(f))
      expect(r, f).not.toMatch(/sendRejectionEmail/)
      expect(r, f).toContain('notifyAttendee: true')
      expect(r, f).toMatch(/scheduleAttendeeDelivery\(/)
    }
  })
  it('cancellation: staged in the cancellation transaction; the route schedules the outbox', () => {
    const r = code(read('app/api/organizer/registrations/[registrationId]/cancel/route.ts'))
    expect(r).not.toMatch(/sendCancellationEmail/)
    expect(r).toContain('notifyAttendee: true')
    expect(r).toContain('if (noticeId) scheduleAttendeeDelivery(noticeId)')
  })
  it('EMAIL-REL-2 — bulk and legacy cancellation now notify too, through the SAME Phase 1 cancellation notice', () => {
    const bulk = code(read('app/api/organizer/events/[eventId]/registrations/bulk/route.ts'))
    expect(bulk).toContain("cancelRegistration(id, uid, { source: 'organizer_bulk', actorUid: callerUid, reason: cancelReason, notifyAttendee: true })")
    expect(bulk).toContain('if (notificationOutboxId) noticeIds.push(notificationOutboxId)')
    expect(bulk).toContain('scheduleAttendeeDelivery(...noticeIds)')
    const legacy = code(read('app/api/organizer/registrations/cancel/route.ts'))
    expect(legacy).toContain('notifyAttendee: true,')
    expect(legacy).toContain('if (notificationOutboxId) scheduleAttendeeDelivery(notificationOutboxId)')
    for (const r of [bulk, legacy]) expect(r).not.toMatch(/sendCancellationEmail/)
  })
  it('the senders await their logs and record their OWN status (never the confirmation\'s emailStatus)', () => {
    for (const f of ['lib/registrations/sendRejectionEmail.ts', 'lib/registrations/sendCancellationEmail.ts']) {
      const s = code(read(f))
      expect(s, f).not.toMatch(/void writeEmailLog|emailStatus/)
    }
    expect(code(read('lib/registrations/sendRejectionEmail.ts'))).toMatch(/\[i\.field\]: \{ status, at: FieldValue\.serverTimestamp\(\)/)
  })
  it('organizer welcome: staged in the activation transaction, delivered with the existing template', () => {
    const v = code(read('app/api/auth/verify-otp/route.ts'))
    expect(v).not.toMatch(/void notificationEngine\.send\(NotificationType\.ACCOUNT_WELCOME/)
    expect(v).toContain('if (activated && !welcomeSnapT.exists) stageOutboxMessage(tx, welcomeMessage(uid))')
  })
  // INTEGRATION (EMAIL-REL × Combined Release) — the hardened attendee OTP route of the Combined Release is authoritative
  // and replaces EMAIL-REL-1's version of it. Its own suites (attendeeOtpAuth / attendeeOtpIssuance) test it. This case
  // keeps only the EMAIL-REL-1 intent that still holds: the code is never a detached send and never stored on the
  // outbox. The EMAIL-REL-1 cooldown release is deliberately NOT part of the integrated route (it would weaken the
  // atomic per-email limits).
  it('attendee login code: deferred with after() (never a detached send), never on the outbox, no cooldown release', () => {
    const o = code(read('app/api/attendee/auth/request-otp/route.ts'))
    expect(o).not.toMatch(/void notificationEngine\.send/)
    expect(o).toContain('after(() => issueOtpIfEligible(normalized, ip, eventSlug))')   // Batch E (G2): + optional event slug
    expect(o).not.toMatch(/stageOutboxMessage|enqueueOutboxMessage/)
    expect(o).not.toMatch(/lastSentAt: new Date\(0\)/)
  })
  it('organizer suspension / ban / reactivation: queued on the outbox and awaited before returning', () => {
    const s = code(read('lib/admin/organizerService.ts'))
    expect(s).not.toMatch(/void \(async/)
    expect(s).toContain('const queued = await enqueueOutboxMessage(notice)')
  })
  it('settlement approved / rejected / paid: no detached promise — EMAIL-REL-3: durable notices staged in the transition', () => {
    const s = code(read('app/api/admin/settlements/[id]/route.ts'))
    expect(s).not.toMatch(/void \(async \(\) => \{\s*try \{\s*const profile/)
    for (const k of ['approved', 'rejected', 'paid']) expect(s).toContain(`scheduleOrganizerNotice(settlementNoticeId(id, '${k}'))`)
  })
  it('waitlist: joined runs after the response; promote reports what actually happened', () => {
    expect(code(read('app/api/waitlist/join/route.ts'))).toContain("await runAfterResponse('waitlist-joined email'")
    expect(code(read('app/api/organizer/events/[eventId]/waitlist/[waitlistId]/promote/route.ts')))
      .toContain("notified = (await sendSpotAvailableEmail({ ...entry, status: 'invited', invitedBy: uid }, registerUrl)) === 'sent'")
    for (const f of ['lib/waitlist/sendSpotAvailableEmail.ts', 'lib/waitlist/sendWaitlistJoinedEmail.ts']) {
      expect(code(read(f)), f).not.toMatch(/void writeEmailLog/)
    }
  })
})

describe('delivery logs record what was actually sent', () => {
  it('the confirmation and approval logs carry the subject the template renders', () => {
    expect(read('lib/email/templates/registration.ts')).toContain("const subject = `You're registered: ${p.eventName}`")
    expect(read('lib/registrations/sendConfirmationEmail.ts')).toContain("subject:        `You're registered: ${eventName}`")
    expect(read('lib/registrations/sendApprovalEmail.ts')).toContain("subject:        `You're registered: ${reg.eventName}`")
  })
  it('the rejection / cancellation logs carry their templates\' subjects', () => {
    expect(read('lib/email/templates/rejected.ts')).toContain('const subject = `Registration update for ${p.eventName}`')
    expect(read('lib/registrations/sendRejectionEmail.ts')).toContain('export const rejectionSubject = (eventName: string) => `Registration update for ${eventName}`')
    expect(read('lib/email/templates/registration-cancelled.ts')).toContain('const subject = `Your registration for ${p.eventName} has been cancelled`')
    expect(read('lib/registrations/sendCancellationEmail.ts')).toContain('export const cancellationSubject = (eventName: string) => `Your registration for ${eventName} has been cancelled`')
  })
})

// ═══ 4 · suppression & consent are unchanged ══════════════════════════════════════════════════════════
describe('suppression and consent', () => {
  it('the notices moved to the outbox keep their transactional / platform classification (a marketing opt-out never stops them)', () => {
    for (const t of [NotificationType.REGISTRATION_CONFIRMATION, NotificationType.REGISTRATION_APPROVED, NotificationType.REGISTRATION_REJECTED, NotificationType.REGISTRATION_CANCELLED, NotificationType.ACCOUNT_WELCOME]) {
      expect(NOTIFICATION_META[t]?.group, t).not.toBe('marketing')
    }
  })
  it('bounce / complaint suppression still gates every provider send (unchanged)', () => {
    expect(read('lib/email/ses.ts')).toMatch(/isSuppressed\(/)
    expect(read('lib/email/resend.ts')).toMatch(/isSuppressed\(/)
  })
})
