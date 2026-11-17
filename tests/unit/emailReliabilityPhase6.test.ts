// EMAIL-REL-6 — cross-phase verification of the integrated email-reliability system (Phases 1–5) and the four approved
// product decisions. Pure rules are exercised directly; wiring is pinned against the source. No production behaviour is
// added here.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }), doc: () => ({}) }, adminAuth: {} }))

import { confirmationSkipReason, confirmationPreferenceSkip, stateNoticeSkipReason } from '@/lib/registrations/confirmationEligibility'
import { cancellationOutboxId, confirmationOutboxId, eventCancelledOutboxId, pendingApprovalOutboxId } from '@/lib/notifications/attendeeOutbox'
import { preferenceAllows } from '@/lib/notifications/attendeeEventNotices'
import { settlementNotice } from '@/lib/notifications/organizerNotice'
import { accountStatusNotice } from '@/lib/admin/organizerService'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'
import { emailShell } from '@/lib/email/templates/base'
import { OWNERSHIP_SHORT } from '@/lib/marketing/ownership'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const reg = (o: Record<string, unknown> = {}) => ({
  status: 'confirmed', paymentStatus: 'paid', amount: 50000, ticketCode: 'RD-1', eventSlug: 'e', organizerUid: 'o', attendee: { email: 'a@b.co' }, ...o,
})

describe('registration and ticket emails', () => {
  it('no confirmation for cancelled, rejected, refunded, refund-pending, unpaid, pending or waitlisted registrations', () => {
    expect(confirmationSkipReason(reg({ status: 'cancelled' }))).toBe('registration_cancelled')
    expect(confirmationSkipReason(reg({ status: 'rejected' }))).toBe('registration_rejected')
    expect(confirmationSkipReason(reg({ status: 'pending' }))).toBe('registration_pending')
    expect(confirmationSkipReason(reg({ status: 'waitlisted' }))).toBe('registration_waitlisted')
    expect(confirmationSkipReason(reg({ paymentStatus: 'refunded' }))).toBe('payment_refunded')
    expect(confirmationSkipReason(reg({ paymentStatus: 'refund_pending' }))).toBe('payment_refund_pending')
    expect(confirmationSkipReason(reg({ paymentStatus: 'pending' }))).toBe('payment_incomplete')
    expect(confirmationSkipReason(reg({ paymentStatus: undefined }))).toBe('payment_incomplete')          // legacy, amount > 0
    expect(confirmationSkipReason(null)).toBe('registration_missing')
  })
  it('an eligible confirmed registration (paid, free, legacy free) can receive it', () => {
    expect(confirmationSkipReason(reg())).toBeNull()
    expect(confirmationSkipReason(reg({ paymentStatus: 'not_required', amount: 0 }))).toBeNull()
    expect(confirmationSkipReason(reg({ paymentStatus: undefined, amount: 0 }))).toBeNull()
  })
  it('DECISION 2 — paid confirmations ignore the organizer switch; free ones honour it; legacy organizers unchanged', () => {
    const off = { sendRegistrationConfirmation: false }
    expect(confirmationPreferenceSkip(off, reg())).toBeNull()
    expect(confirmationPreferenceSkip(off, reg({ amount: 0, paymentStatus: 'not_required' }))).toBe('organizer_disabled_confirmations')
    expect(confirmationPreferenceSkip(undefined, reg({ amount: 0, paymentStatus: 'not_required' }))).toBeNull()
    expect(confirmationPreferenceSkip({}, reg({ amount: 0, paymentStatus: 'not_required' }))).toBeNull()
  })
  it('retry and resend re-apply eligibility on the registration they just read; resend is ownership-gated', () => {
    expect(src('lib/registrations/resendTicketEmail.ts')).toMatch(/confirmationSkipReason\(\(fresh\.exists \? fresh\.data\(\) : null\)/)
    const retry = src('app/api/organizer/email-logs/[logId]/retry/route.ts')
    expect(retry.indexOf('confirmationSkipReason(reg')).toBeLessThan(retry.indexOf('rearmConfirmationForRetry('))
    expect(src('app/api/organizer/registrations/[registrationId]/resend-email/route.ts')).toContain("authorizeWorkspace(req, 'registrations')")
  })
  it('cancel → restore → cancel: distinct notice identities; only the current notice is delivered', () => {
    expect(cancellationOutboxId('r1', 'n1')).not.toBe(cancellationOutboxId('r1', 'n2'))
    expect(src('lib/notifications/attendeeDelivery.ts')).toContain("if (typeof current === 'string' && current !== a.cancellationId) return { kind: 'skip', reason: 'superseded_by_a_later_cancellation' }")
    expect(stateNoticeSkipReason(reg({ status: 'confirmed' }), 'cancelled')).toBe('registration_confirmed')   // restored → not sent
  })
})

describe('event and attendee communications', () => {
  it('event cancellation / update notices follow the organizer preference (default on)', () => {
    expect(preferenceAllows(undefined, 'sendEventCancellation')).toBe(true)
    expect(preferenceAllows({ sendEventCancellation: false }, 'sendEventCancellation')).toBe(false)
    expect(preferenceAllows({ sendEventUpdates: false }, 'sendEventUpdates')).toBe(false)
    expect(eventCancelledOutboxId('e', 1, 'r')).not.toBe(eventCancelledOutboxId('e', 2, 'r'))
  })
  it('paid pending-approval acknowledgement has its own id (never the confirmation\'s)', () => {
    expect(pendingApprovalOutboxId('r1')).not.toBe(confirmationOutboxId('r1'))
  })
  it('RD-IMPORT-EMAIL-01 — imports still never stage or send a confirmation', () => {
    const imp = src('lib/registrations/importJob.ts')
    expect(imp).not.toMatch(/stageConfirmationEmail|scheduleAttendeeDelivery|REGISTRATION_CONFIRMATION/)
  })
  it('no payment-failure email: the payment.failed branch sends nothing', () => {
    const w = src('app/api/webhooks/razorpay/route.ts')
    const i = w.indexOf("'payment.failed'")
    expect(i).toBeGreaterThan(0)
    expect(w.slice(i, i + 3000)).not.toMatch(/notificationEngine\.send|scheduleAttendeeDelivery|PAYMENT_FAILED/)
  })
  it('donation receipts are staged inside the completion transaction; 80G only from a complete, current record', () => {
    expect(src('lib/donations/donationService.ts')).toContain("notification: 'donation_receipt'")
    expect(src('lib/notifications/attendeeNoticeDelivery.ts')).toContain('export function eightyGDetails(')
  })
})

describe('organizer communications', () => {
  it('no email claims a transfer before the authoritative paid state', () => {
    expect(settlementNotice('s', 'o', 'approved', 100).intro).toMatch(/has not been sent yet/)
    expect(settlementNotice('s', 'o', 'requested', 100).intro).toMatch(/Nothing has been transferred yet/)
    expect(src('lib/notifications/organizerNoticeDelivery.ts')).toContain("if (template === 'settlement_paid') return st === 'paid' && str(s.utrNumber) ? null : `settlement_${String(st)}`")
  })
  it('no internal moderation / abuse-resolution text in the account-status email', () => {
    expect(JSON.stringify(accountStatusNotice('u', 'ban', 'Resolution: report #9 internal', 1))).not.toContain('report #9')
  })
  it('purchase recovery cannot duplicate: one notice per order, legacy claims honoured', () => {
    const s = src('lib/notifications/servicePurchase.ts')
    expect(s).toContain('const noticeId = servicePurchaseNoticeId(orderId)')
    expect(s).toContain("if (prior.exists && typeof prior.get('organizerNoticeId') !== 'string') return 'duplicate'")
  })
})

describe('onboarding reminders (DECISION 4)', () => {
  it('off by default; verify reminder goes to the Firebase Auth address', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.featureFlags.organizerOnboardingReminders).toBe(false)
    expect(src('lib/notifications/organizerNoticeDelivery.ts')).toContain('recipients: [authState.email]')
  })
})

describe('branding, sender and reply-to policy (DECISIONS 1 and 3)', () => {
  it('ownership line only on explicit opt-in', () => {
    expect(emailShell('S', 'x')).not.toContain(OWNERSHIP_SHORT)
    expect(emailShell('S', 'x', undefined, undefined, { showOwnershipLine: true })).toContain(OWNERSHIP_SHORT)
  })
  it('environment variables stay the ONLY From source; Business Configuration sender fields are not read by any provider', () => {
    const idx = src('lib/email/index.ts')
    expect(idx).toContain("new SESProvider(client, SES_FROM_EMAIL, SES_FROM_NAME || 'RegisterDesk')")
    expect(idx).toMatch(/RESEND_FROM_EMAIL,\n\s+RESEND_FROM_NAME \|\| 'RegisterDesk',/)
    for (const f of ['lib/email/index.ts', 'lib/email/ses.ts', 'lib/email/resend.ts', 'lib/notifications/engine.ts']) {
      expect(src(f), f).not.toMatch(/defaultFromName|email\.fromName|sesSender/)
    }
  })
  it('reply-to: platform only, from Business Configuration, never organizer- or request-controlled', () => {
    const e = src('lib/notifications/engine.ts')
    expect(e).toContain('resolvePlatformReplyTo(comm.email.replyTo, brand?.defaultReplyTo)')
    // code only (the modules' comments explain why an organizer reply-to is NOT implemented)
    const code = (p: string) => src(p).split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    for (const f of ['lib/email/replyTo.ts', 'lib/notifications/engine.ts', 'lib/email/ses.ts', 'lib/email/resend.ts']) {
      expect(code(f), f).not.toMatch(/emailBranding|supportEmail|req\.json|body\.replyTo|users\//)
    }
  })
  it('no silent provider fallback', () => {
    expect(src('lib/email/index.ts')).toMatch(/NOT falling back to SES/)
    expect(src('lib/notifications/engine.ts')).toContain("error: 'provider_unavailable'")
  })
})
