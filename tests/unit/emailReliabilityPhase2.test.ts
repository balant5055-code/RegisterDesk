// EMAIL-REL-2 — complete attendee notifications. Pure rules, templates, catalog wiring and source contracts.
// Behaviour on real Firestore through the real outbox: tests/emulator/emailReliabilityPhase2.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }) }, adminAuth: {} }))

import {
  preferenceAllows, eventCancelNoticeSkip, eventUpdateNoticeSkip, eventChangeLines, eventUpdateNoticeId,
} from '@/lib/notifications/attendeeEventNotices'
import { pendingApprovalSkip, eightyGDetails, donationReceiptSkip } from '@/lib/notifications/attendeeNoticeDelivery'
import {
  readAttendeeAudience, eventCancelledOutboxId, eventUpdatedOutboxId, pendingApprovalOutboxId, donationReceiptOutboxId,
} from '@/lib/notifications/attendeeOutbox'
import { renderPendingApprovalEmail } from '@/lib/notifications/templates/pendingApproval'
import { eventCancelledTemplate } from '@/lib/email/templates/cancelled'
import { NOTIFICATION_META, NotificationType } from '@/lib/notifications/catalog'

const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const reg = (o: Record<string, unknown> = {}) => ({ eventSlug: 'run', status: 'confirmed', paymentStatus: 'paid', amount: 500, organizerUid: 'org', attendee: { email: 'a@example.test', name: 'Asha' }, ...o })

describe('organizer preferences (existing settings, default ON)', () => {
  it('absent or true ⇒ allowed; only an explicit false disables', () => {
    expect(preferenceAllows(undefined, 'sendEventCancellation')).toBe(true)
    expect(preferenceAllows({}, 'sendEventUpdates')).toBe(true)
    expect(preferenceAllows({ sendEventUpdates: true }, 'sendEventUpdates')).toBe(true)
    expect(preferenceAllows({ sendEventUpdates: false }, 'sendEventUpdates')).toBe(false)
    expect(preferenceAllows({ sendEventUpdates: false }, 'sendEventCancellation')).toBe(true)   // independent switches
  })
})

describe('event-cancelled notice — who is told', () => {
  it.each([
    ['confirmed', {}, null],
    ['pending approval (still holds a place)', { status: 'pending' }, null],
    ['already cancelled on its own', { status: 'cancelled' }, 'registration_cancelled'],
    ['rejected', { status: 'rejected' }, 'registration_rejected'],
    ['refunded', { paymentStatus: 'refunded' }, 'payment_refunded'],
    ['another event', { eventSlug: 'other' }, 'other_event'],
    ['no address', { attendee: { email: '' } }, 'no_email'],
  ])('%s', (_n, patch, expected) => expect(eventCancelNoticeSkip(reg(patch), 'run')).toBe(expected))
  it('the template no longer promises a refund', () => {
    const { html, subject } = eventCancelledTemplate({ to: 'a@example.test', attendeeName: 'Asha', eventName: 'City Run', eventDate: '1 Jan 2099', cancelReason: 'Heavy rain' })
    expect(subject).toBe('Cancelled: City Run')
    expect(html).toMatch(/does not\s+mean a refund has been issued/)
    expect(html).not.toMatch(/allow 5.{0,10}10 business days for the refund/)
    expect(html).toContain('Heavy rain')
  })
})

describe('event-updated notice — material changes only', () => {
  const before = { startDate: '2099-01-01', startTime: '06:00', venueName: 'Marina', venueCity: 'Chennai', onlineMeetingUrl: 'https://meet.example/a', name: 'Run' }
  it('one line per REALLY changed attendee-relevant field, in a fixed order', () => {
    const after = { ...before, startDate: '2099-01-08', venueName: 'Besant Nagar' }
    expect(eventChangeLines(['venueName', 'startDate'], before, after)).toEqual(['Date: 2099-01-01 → 2099-01-08', 'Venue: Marina → Besant Nagar'])
  })
  it('cosmetic / internal / unchanged edits produce no lines (and so no email)', () => {
    expect(eventChangeLines([], before, { ...before, name: 'City Run 2099' })).toEqual([])
    expect(eventChangeLines(['startTime'], before, { ...before })).toEqual([])   // listed but not actually changed
    expect(eventChangeLines(['name', 'description'], before, { ...before, name: 'X' })).toEqual([])   // not attendee-relevant
  })
  it('the joining link itself never goes into the email', () => {
    const lines = eventChangeLines(['onlineMeetingUrl'], before, { ...before, onlineMeetingUrl: 'https://meet.example/SECRET' })
    expect(lines).toEqual(['Online joining details: updated — open your ticket page for the new details'])
    expect(lines.join(' ')).not.toContain('SECRET')
  })
  it('the notice id is the same for a re-save of the same change and differs for a further change', () => {
    const a = eventUpdateNoticeId('run', ['startDate'], { startDate: '2099-01-08' })
    expect(eventUpdateNoticeId('run', ['startDate'], { startDate: '2099-01-08', other: 1 })).toBe(a)
    expect(eventUpdateNoticeId('run', ['startDate'], { startDate: '2099-01-09' })).not.toBe(a)
    expect(eventUpdateNoticeId('run2', ['startDate'], { startDate: '2099-01-08' })).not.toBe(a)
  })
  it.each([
    ['confirmed', {}, null], ['pending', { status: 'pending' }, 'registration_pending'], ['cancelled', { status: 'cancelled' }, 'registration_cancelled'],
    ['refund in progress', { paymentStatus: 'refund_pending' }, 'payment_refund_pending'], ['another event', { eventSlug: 'x' }, 'other_event'],
  ])('who is told: %s', (_n, patch, expected) => expect(eventUpdateNoticeSkip(reg(patch), 'run')).toBe(expected))
})

describe('paid registration awaiting approval', () => {
  it('only a PAID registration still awaiting approval is acknowledged', () => {
    expect(pendingApprovalSkip(reg({ status: 'pending' }))).toBeNull()
    expect(pendingApprovalSkip(reg({ status: 'confirmed' }))).toBe('registration_confirmed')        // approved meanwhile
    expect(pendingApprovalSkip(reg({ status: 'rejected' }))).toBe('registration_rejected')
    expect(pendingApprovalSkip(reg({ status: 'pending', paymentStatus: 'not_required', amount: 0 }))).toBe('payment_not_required')
    expect(pendingApprovalSkip(reg({ status: 'pending', paymentStatus: 'refunded' }))).toBe('payment_refunded')
  })
  it('says payment received, awaiting approval, NOT confirmed — and carries no ticket', () => {
    const m = renderPendingApprovalEmail({ to: 'a@example.test', attendeeName: 'Asha', eventName: 'City Run', passName: '10K', amountPaid: '₹1,500.00' })
    expect(m.subject).toBe('Payment received — registration awaiting approval: City Run')
    expect(m.html).toContain('not confirmed yet')
    expect(m.html).toContain('waiting for the organiser&rsquo;s approval')
    expect(m.html).toMatch(/do not use\s+this email as a ticket/)
    expect(m.html).not.toMatch(/\/tickets\/|ticketCode|RD-[A-Z0-9]{8}|You&#39;re registered|You're registered/)
  })
  it('is a real, registered notification type (catalog, dispatcher, registry), transactional', () => {
    expect(NotificationType.REGISTRATION_PENDING_APPROVAL).toBe('REGISTRATION_PENDING_APPROVAL')
    expect(NOTIFICATION_META[NotificationType.REGISTRATION_PENDING_APPROVAL].group).toBe('attendee')
    expect(read('lib/notifications/dispatchers.ts')).toContain('REGISTRATION_PENDING_APPROVAL: (p, x) => p.sendCustomEmail(renderPendingApprovalEmail(x)),')
    expect(read('lib/communications/registry/catalog.ts')).toContain('id: T.REGISTRATION_PENDING_APPROVAL')
  })
})

describe('donation receipts — standard vs 80G', () => {
  const tax = { enabled: true, organizationPan: 'AAATR1234F', registrationNumber: 'AAATR1234FE20214', certificateExpiry: '2099-03-31' }
  const paid = Date.parse('2026-11-01T10:00:00Z')
  it('80G only for a generated 80G receipt with a complete, current 80G record', () => {
    expect(eightyGDetails({ is80G: true }, tax, paid)).toMatchObject({ organizerPan: 'AAATR1234F', reg80GNumber: 'AAATR1234FE20214' })
    expect(eightyGDetails({ is80G: false }, tax, paid)).toBeNull()
    expect(eightyGDetails({ is80G: true }, { ...tax, enabled: false }, paid)).toBeNull()
    expect(eightyGDetails({ is80G: true }, { ...tax, organizationPan: '' }, paid)).toBeNull()
    expect(eightyGDetails({ is80G: true }, { ...tax, registrationNumber: '' }, paid)).toBeNull()
    expect(eightyGDetails({ is80G: true }, { ...tax, certificateExpiry: '2020-01-01' }, paid)).toBeNull()   // expired before payment
    expect(eightyGDetails({ is80G: true }, { ...tax, certificateExpiry: 'not a date' }, paid)).toBeNull()
  })
  it('a receipt is sent only for a COMPLETED donation with THIS generated receipt', () => {
    const d = { status: 'successful', receiptId: 'rc1', receiptNumber: 'RD-DON-202611-000001', donorEmail: 'd@example.test' }
    expect(donationReceiptSkip(d, 'rc1', { id: 'rc1' })).toBeNull()
    expect(donationReceiptSkip({ ...d, status: 'failed' }, 'rc1', { id: 'rc1' })).toBe('donation_failed')
    expect(donationReceiptSkip({ ...d, status: 'pending' }, 'rc1', { id: 'rc1' })).toBe('donation_pending')
    expect(donationReceiptSkip(d, 'rc2', { id: 'rc2' })).toBe('receipt_mismatch')
    expect(donationReceiptSkip(d, 'rc1', null)).toBe('receipt_missing')
    expect(donationReceiptSkip({ ...d, donorEmail: '' }, 'rc1', { id: 'rc1' })).toBe('no_email')
  })
})

describe('stable identities', () => {
  it('one id per registration per cancellation / update, per registration, per receipt', () => {
    expect(eventCancelledOutboxId('run', 1000, 'r1')).toBe(eventCancelledOutboxId('run', 1000, 'r1'))
    expect(eventCancelledOutboxId('run', 1000, 'r1')).not.toBe(eventCancelledOutboxId('run', 2000, 'r1'))   // a later cancellation
    expect(eventUpdatedOutboxId('evu_a', 'r1')).not.toBe(eventUpdatedOutboxId('evu_b', 'r1'))
    expect(pendingApprovalOutboxId('r1')).toBe('reg_pending_r1')
    expect(donationReceiptOutboxId('rc1')).toBe('don_receipt_rc1')
  })
  it('the new kinds round-trip through the stored audience; malformed ones are refused', () => {
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'event_cancelled', registrationId: 'r1', eventSlug: 'run', cancelledAtMs: 5 })).toMatchObject({ notification: 'event_cancelled', cancelledAtMs: 5 })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'event_cancelled', registrationId: 'r1', eventSlug: 'run' })).toBeNull()
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'event_updated', registrationId: 'r1', eventSlug: 'run', noticeId: 'evu_a' })).toMatchObject({ noticeId: 'evu_a' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'registration_pending_approval', registrationId: 'r1' })).toMatchObject({ registrationId: 'r1' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'donation_receipt', donationId: 'd1', receiptId: 'rc1' })).toEqual({ kind: 'attendee', notification: 'donation_receipt', donationId: 'd1', receiptId: 'rc1' })
    expect(readAttendeeAudience({ kind: 'attendee', notification: 'donation_receipt', donationId: 'd1' })).toBeNull()
  })
})

describe('source contracts — every trigger is connected to production code', () => {
  it('event cancel: staged by the cancellation pass, after each registration\'s financial step, never inside it', () => {
    const p = code(read('lib/registrations/eventCancellationProtection.ts'))
    expect(p).toMatch(/const r = await protectRegistrationForEventCancellation\(d\.id, ctxBase\)[\s\S]{0,200}stageEventCancelledNotice\(d\.id, d\.data\(\), slug, cancelledAtMs\)/)
    // Phase 5F.1 (documented correction) — the cancellation notice is MANDATORY: the legacy organizer setting is not read
    expect(p).not.toMatch(/sendEventCancellation|noticesAllowed/)
    // the money transaction itself (protectRegistrationForEventCancellation) does not touch notifications
    const fn = p.slice(p.indexOf('export async function protectRegistrationForEventCancellation'), p.indexOf('export async function runEventCancellationProtection'))
    expect(fn).not.toMatch(/Notice|attendeeOutbox/)
  })
  it('event update: only from the two edit routes, only for a published event, through the notice job', () => {
    const edit = code(read('app/api/organizer/events/[eventId]/edit/route.ts'))
    expect(edit).toMatch(/if \(isPublished && slug && impactfulFields\.length > 0\) \{[\s\S]{0,700}queueEventUpdateNotice\(/)
    const save = code(read('app/api/organizer/events/[eventId]/save-changes/route.ts'))
    expect(save).toMatch(/if \(change && change\.impactfulFields\.length > 0\) \{[\s\S]{0,400}queueEventUpdateNotice\(/)
    // PHASE 1 (payment remediation R-B) — the drain is now a budgeted runStep of the bounded cron, still capped at 10 s
    const cron = code(read('app/api/cron/registration-reconciliation/route.ts'))
    expect(cron).toContain("import('@/lib/notifications/attendeeEventNotices').then(m => m.drainEventUpdateNotices({ budgetMs }))")
    expect(cron).toContain('const EVENT_UPDATE_NOTICES_MAX_MS = 10_000')
  })
  it('paid pending approval: staged in the settlement transaction for a PENDING settlement only', () => {
    const s = code(read('lib/payments/settleCapturedRegistration.ts'))
    expect(s).toMatch(/if \(settledStatus === 'pending'\) \{\s*stageAttendeeNotification\(txn, pendingApprovalOutboxId\(registrationId\), pendingAckSnap,/)
    expect(s).toContain('const pendingAckSnap = await txn.get(attendeeOutboxRef(pendingApprovalOutboxId(registrationId)))')
  })
  it('donation receipt: staged INSIDE the completing transaction (the winner only), keyed by the generated receipt', () => {
    const s = code(read('lib/donations/donationService.ts'))
    const txn = s.slice(s.indexOf('const outcome = await adminDb.runTransaction<{ completed: boolean'), s.indexOf('if (!outcome.completed) {'))
    expect(txn).toContain("txn.create(attendeeOutboxRef(donationReceiptOutboxId(receiptId)), attendeeOutboxDoc({")
    expect(txn.indexOf('donationReceiptOutboxId')).toBeGreaterThan(txn.indexOf('txn.create(donationReceiptRef(receiptId)'))
  })
  it('payment failure: a payment.failed webhook sends NOTHING to the attendee (the same order can still be captured)', () => {
    const w = code(read('app/api/webhooks/razorpay/route.ts'))
    const branch = w.slice(w.indexOf("if (eventType === 'payment.failed') {"), w.indexOf("return NextResponse.json({ received: true })", w.indexOf("if (eventType === 'payment.failed') {")))
    expect(branch).toContain('markPaymentIntentFailed(')
    expect(branch).not.toMatch(/notificationEngine|stageAttendeeNotification|createAttendeeNotification|sendEmail|Outbox/)
  })
})
