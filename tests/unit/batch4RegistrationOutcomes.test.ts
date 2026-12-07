// RD-B4 · Task 6 — redirect after registration, manual approval on the paid path, zero-value coupon
// checkout, and an email failure after the registration committed. Real handlers against the
// emulator are in tests/emulator/registrationOutcomes.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  safeRedirectUrl, registrationRedirectFor, shouldRedirectAfterRegistration, REDIRECT_URL_MAX, REDIRECT_COUNTDOWN_SECONDS,
} from '@/lib/registrations/redirectUrl'
import { resolveApprovalMode } from '@/lib/registrations/approvalMode'
import { paidRejectionBlock, PAID_REJECTION_MESSAGE } from '@/lib/registrations/paidRejection'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

// ═══ A · redirect ════════════════════════════════════════════════════════════════

describe('A · safeRedirectUrl', () => {
  it('accepts absolute https / http URLs with a host', () => {
    expect(safeRedirectUrl('https://example.org/thank-you?x=1#y')).toBe('https://example.org/thank-you?x=1#y')
    expect(safeRedirectUrl('  http://example.org  ')).toBe('http://example.org/')
    expect(safeRedirectUrl('HTTPS://Example.ORG/Path')).toBe('https://example.org/Path')
  })
  it('refuses unsafe schemes, relative and protocol-relative values, credentials, junk and oversize', () => {
    for (const bad of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x',
      'file:///etc/passwd', 'ftp://example.org', 'mailto:a@b.co',
      '/thank-you', 'thank-you', '//evil.example/x', '\\\\evil.example', 'https:evil.example', 'https://',
      'https://user:pass@example.org', 'https://user@example.org',
      '', '   ', `https://example.org/${'a'.repeat(REDIRECT_URL_MAX)}`,
    ]) expect(safeRedirectUrl(bad), bad).toBeNull()
    for (const nonString of [undefined, null, 42, {}, ['https://x.org']]) expect(safeRedirectUrl(nonString)).toBeNull()
  })
  it('is read only when "Redirect to URL" is chosen', () => {
    expect(registrationRedirectFor({ afterRegistration: 'redirect_url', redirectUrl: 'https://x.org' })).toBe('https://x.org/')
    expect(registrationRedirectFor({ afterRegistration: 'success_page', redirectUrl: 'https://x.org' })).toBeNull()
    expect(registrationRedirectFor({ afterRegistration: 'redirect_url', redirectUrl: 'javascript:1' })).toBeNull()
    expect(registrationRedirectFor(null)).toBeNull()
    expect(registrationRedirectFor({})).toBeNull()
  })
  it('redirects only a CONFIRMED registration on its FIRST arrival', () => {
    const url = 'https://x.org/'
    expect(shouldRedirectAfterRegistration({ status: 'confirmed', fresh: true, redirectUrl: url })).toBe(true)
    for (const status of ['pending', 'waitlisted', 'rejected', 'cancelled', undefined]) {
      expect(shouldRedirectAfterRegistration({ status, fresh: true, redirectUrl: url }), String(status)).toBe(false)
    }
    expect(shouldRedirectAfterRegistration({ status: 'confirmed', fresh: false, redirectUrl: url })).toBe(false)
    expect(shouldRedirectAfterRegistration({ status: 'confirmed', fresh: true, redirectUrl: null })).toBe(false)
    expect(REDIRECT_COUNTDOWN_SECONDS).toBeGreaterThanOrEqual(3)
  })
  it('the success page reads the destination from the EVENT, never the query string', () => {
    const page = code('app/events/[slug]/register/success/page.tsx')
    // `token` (Team Registration 2.0 · B2) is the booking token for a member-model booking's access — never a destination.
    expect(page).toContain('searchParams: Promise<{ id?: string; fresh?: string; token?: string }>')
    expect(page).toContain('redirectTarget = registrationRedirectFor(')
    expect(page).toContain("redirectUrl={shouldRedirectAfterRegistration({ status, fresh: fresh === '1', redirectUrl: redirectTarget }) ? redirectTarget : null}")
    expect(page).not.toMatch(/searchParams[^\n]*redirect/i)
  })
  it('the countdown is visible, cancellable, has a manual link, and the ticket stays on the page', () => {
    const cd = code('app/events/[slug]/register/success/RedirectCountdown.tsx')
    expect(cd).toContain('Stay on this page')
    expect(cd).toContain('data-testid="registration-redirect-link"')
    expect(cd).toContain('aria-live="polite"')
    expect(cd).toMatch(/if \(stayed\) return/)
    const client = code('app/events/[slug]/register/success/SuccessClient.tsx')
    // Rendered beside the confirmation, not instead of it.
    expect(client.indexOf('{redirectUrl && <RedirectCountdown url={redirectUrl} />}')).toBeGreaterThan(client.indexOf('</motion.header>'))
    expect(client).toContain('aria-labelledby="rd-ticket-h"')
  })
})

// ═══ B · manual approval on the paid path ═══════════════════════════════════════

describe('B · approval policy', () => {
  it('confirmationMode is canonical; registrationRules.approvalMode is the fallback; default auto', () => {
    expect(resolveApprovalMode({ accessControl: { confirmationMode: 'manual' } })).toBe('manual')
    expect(resolveApprovalMode({ accessControl: { confirmationMode: 'auto' }, registrationForm: { registrationRules: { approvalMode: 'manual' } } })).toBe('auto')
    expect(resolveApprovalMode({ accessControl: {}, registrationForm: { registrationRules: { approvalMode: 'manual' } } })).toBe('manual')
    expect(resolveApprovalMode({ accessControl: { confirmationMode: 'weird' } })).toBe('auto')
    expect(resolveApprovalMode(null)).toBe('auto')
  })
  it('create-order snapshots it on the intent; settlement honours the snapshot, else the live event', () => {
    expect(code('app/api/registrations/create-order/route.ts')).toContain('approvalMode: resolveApprovalMode(event),')
    const settle = code('lib/payments/settleCapturedRegistration.ts')
    expect(settle).toMatch(/intent\.approvalMode === 'manual' \|\| intent\.approvalMode === 'auto'\n\s+\? intent\.approvalMode\n\s+: resolveApprovalMode\(eventData\)/)
    expect(settle).toContain('status:          settledStatus,')
    expect(settle).not.toMatch(/status:\s+'confirmed',\n\s+paymentStatus:\s+'paid'/)
  })
  it('a pending paid registration is counted as pending, gets no confirmation email, and is refused at check-in', () => {
    const settle = code('lib/payments/settleCapturedRegistration.ts')
    // RD-B11 R1 — the pending branch also RESERVES the seat (see batch11HardeningPhase2).
    expect(settle).toMatch(/if \(settledStatus === 'pending'\) \{\n[\s\S]{0,400}pendingCount: FieldValue\.increment\(1\)/)
    // SUPERSEDED BY PL-A8B (durable confirmation): the email is no longer sent inline — it is STAGED in the settlement
    // transaction and delivered through the outbox. The invariant this guarded is unchanged and still pinned: ONLY a
    // confirmed settlement stages / delivers a confirmation; a pending (approval-required) one gets none.
    expect(settle).toMatch(/if \(settledStatus === 'confirmed'\) \{\n\s+stageAttendeeNotification\(txn, confirmationOutboxId\(registrationId\)/)
    expect(settle).toMatch(/if \(settledStatus === 'confirmed'\) \{\n\s+const delivery = await deliverAttendeeNow\(confirmationOutboxId\(registrationId\)\)/)
    expect(settle).not.toMatch(/sendConfirmationEmail\(/)
    expect(code('lib/registrations/checkinEligibility.ts')).toContain("if (reg.status === 'pending')         return 'PENDING'")
  })
})

describe('B · rejecting a paid registration (option b)', () => {
  it('nothing paid / fully refunded ⇒ may be rejected', () => {
    for (const r of [{}, { paymentStatus: 'not_required' }, { paymentStatus: null }, { paymentStatus: 'refunded', amount: 50_000 }, { paymentStatus: 'paid', amount: 0 }]) {
      expect(paidRejectionBlock(r), JSON.stringify(r)).toBeNull()
    }
  })
  it('paid, captured or a failed refund ⇒ REFUND_REQUIRED; a refund in flight ⇒ REFUND_IN_PROGRESS', () => {
    expect(paidRejectionBlock({ paymentStatus: 'paid', amount: 50_000 })).toBe('REFUND_REQUIRED')
    expect(paidRejectionBlock({ paymentStatus: 'captured', amount: 50_000 })).toBe('REFUND_REQUIRED')
    expect(paidRejectionBlock({ paymentStatus: 'paid' })).toBe('REFUND_REQUIRED')   // amount unknown ⇒ treat as paid
    expect(paidRejectionBlock({ paymentStatus: 'refund_pending', amount: 50_000 })).toBe('REFUND_IN_PROGRESS')
    expect(PAID_REJECTION_MESSAGE.REFUND_REQUIRED).toMatch(/Refund the payment first/)
  })
  it('enforced inside the reject transaction; both routes answer 409; rejection never refunds', () => {
    const regs = code('lib/firebase/firestore/registrations.ts')
    const fn = regs.slice(regs.indexOf('export async function rejectRegistration('), regs.indexOf('// ─── Reads'))
    expect(fn).toContain('const paidBlock = paidRejectionBlock(reg)')
    expect(fn.indexOf('paidRejectionBlock(reg)')).toBeLessThan(fn.indexOf("status:    'rejected'"))
    expect(fn).not.toMatch(/refund\(|createRefund|issueRefund/i)
    expect(code('app/api/organizer/registrations/[registrationId]/reject/route.ts')).toContain('{ success: false, error: PAID_REJECTION_MESSAGE[err.reason] }, { status: 409 }')
    expect(code('app/api/organizer/registrations/bulk-reject/route.ts')).toContain('err instanceof PaymentNotRefundedError')
  })
})

// ═══ C · zero-value coupon ═══════════════════════════════════════════════════════

describe('C · a coupon that makes the order free', () => {
  const client = code('app/events/[slug]/register/RegisterClient.tsx')
  it('is completed through the free path BEFORE the "no orderId ⇒ outcome unknown" guard', () => {
    const free  = client.indexOf('if (orderRes?.ok && orderJson?.isCouponFree === true) {')
    const guard = client.indexOf('if (!orderRes || !orderRes.ok || !orderJson?.orderId) {')
    expect(free).toBeGreaterThan(-1)
    expect(free).toBeLessThan(guard)
    expect(client.slice(free, free + 120)).toContain('await submitFree()')
  })
  it('the free path is ONE function with the same body and idempotency key', () => {
    expect(client.match(/fetch\('\/api\/registrations\/submit'/g)).toHaveLength(1)
    expect(client).toContain("method: 'POST', headers, body: JSON.stringify(requestBody),")
  })
  it('a retry of an attempt that already registered returns it BEFORE any re-validation (coupon cap, limits, gate)', () => {
    const submit = code('app/api/registrations/submit/route.ts')
    const lookup = submit.indexOf('const priorAttempt = await findIdempotentRegistration(slug, idempotencyKey)')
    expect(lookup).toBeGreaterThan(-1)
    for (const later of ['validateTermsConsent(body)', 'await checkRegistrationGate(slug, passId)', 'await checkDuplicateRegistration({', 'await validateCoupon(']) {
      expect(lookup, later).toBeLessThan(submit.indexOf(later))
    }
    expect(code('lib/firebase/firestore/registrations.ts')).toContain("adminDb.collection('freeRegIdempotencyKeys').doc(`${eventSlug}_${idempotencyKey.trim()}`).get()")
  })
  it('the server still opens no order for it', () => {
    const order = code('app/api/registrations/create-order/route.ts')
    const at = order.indexOf('isCouponFree: true,')
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(order.indexOf('.createOrder({'))
  })
})

// ═══ D · email failure after commit ═══════════════════════════════════════════════

describe('D · notification failure is not a registration failure', () => {
  it('/submit guards the email exactly as settlement does', () => {
    const submit = code('app/api/registrations/submit/route.ts')
    // SUPERSEDED BY PL-A8C (durable free confirmation): the email is STAGED in the registration transaction and delivered
    // through the outbox (deliverAttendeeNow never throws). The invariant is unchanged and still pinned: only a
    // non-manual registration gets it, a failed delivery is only reported (never turned into "Registration failed"),
    // and the guard sits before the success response.
    expect(submit).toMatch(/if \(approvalMode !== 'manual'\) \{\n\s+const delivery = await deliverAttendeeNow\(confirmationOutboxId\(result\.registrationId\)\)/)
    expect(submit).toContain("captureError(new Error(`confirmation email ${delivery}`), { scope: 'submit.email_deferred'")
    expect(submit).not.toMatch(/sendConfirmationEmail\(/)
    const guard = submit.indexOf("scope: 'submit.email_deferred'")
    expect(guard).toBeLessThan(submit.indexOf('return NextResponse.json({\n      success:        true,'))
  })
})
