// EMAIL-REL-5 — branding and email configuration: RegisterDesk-only footers (legal exception opt-in), the platform
// reply-to (configured / absent / invalid), the sender check, the organizer confirmation preference, suppression and
// unsubscribe boundaries, canonical URLs and the verification reminder's recipient.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => ({ suppressed: new Set<string>(), calls: [] as Array<[string, string | undefined]> }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: (id: string) => ({ id }) }), doc: () => ({}) }, adminAuth: {} }))
vi.mock('@/lib/firebase/firestore/emailSuppressionList', async orig => ({
  ...(await orig<typeof import('@/lib/firebase/firestore/emailSuppressionList')>()),
  isSuppressed: async (email: string, organizerUid?: string) => { h.calls.push([email, organizerUid]); return h.suppressed.has(email.toLowerCase()) },
}))

import { emailShell } from '@/lib/email/templates/base'
import { OWNERSHIP_SHORT, LEGAL_ENTITY } from '@/lib/marketing/ownership'
import { settlementApprovedTemplate, settlementPaidTemplate, settlementRejectedTemplate } from '@/lib/email/templates/settlement'
import { payoutProfileVerifiedTemplate } from '@/lib/email/templates/payout-profile'
import { welcomeTemplate } from '@/lib/email/templates/welcome'
import { renderWalletRechargedEmail, renderServicePurchasedEmail } from '@/lib/notifications/templates/organizer'
import { renderPendingApprovalEmail } from '@/lib/notifications/templates/pendingApproval'
import { renderOnboardingEmail } from '@/lib/organizers/onboardingReminders'
import { normalizeReplyTo, resolvePlatformReplyTo, senderAddressProblem } from '@/lib/email/replyTo'
import { confirmationPreferenceSkip } from '@/lib/registrations/confirmationEligibility'
import { SESProvider } from '@/lib/email/ses'
import { ResendProvider } from '@/lib/email/resend'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const ENTITY = /VARDHINI|Owned (&amp;|&) operated/i

describe('branding — ordinary product email is RegisterDesk only', () => {
  const rendered: Array<[string, string]> = [
    ['emailShell', emailShell('Hello', '<p>x</p>')],
    ['settlement approved', settlementApprovedTemplate({ to: 'a@b.co', organizerName: 'A', amountPaise: 100, requestedAt: '2026-11-01T00:00:00Z' }).html],
    ['settlement paid', settlementPaidTemplate({ to: 'a@b.co', organizerName: 'A', amountPaise: 100, utrNumber: 'UTR1', paidAt: '2026-11-01T00:00:00Z' }).html],
    ['settlement rejected', settlementRejectedTemplate({ to: 'a@b.co', organizerName: 'A', amountPaise: 100 }).html],
    ['payout verified', payoutProfileVerifiedTemplate({ to: 'a@b.co', organizerName: 'A', accountHolderName: 'A', payoutMethod: 'upi' }).html],
    ['welcome', welcomeTemplate({ to: 'a@b.co', name: 'Asha', orgName: '' }).html],
    ['wallet', renderWalletRechargedEmail({ to: 'a@b.co', organizerName: 'A', amountPaise: 1, newBalancePaise: 2 }).html],
    ['purchase', renderServicePurchasedEmail({ to: 'a@b.co', organizerName: 'A', eventName: 'E', lines: [], amountPaise: 1, gstPaise: null, discountPaise: null, orderId: 'o', paymentId: null, purchasedAt: 'now', balances: [], walletUrl: '/w' }).html],
    ['pending approval', renderPendingApprovalEmail({ to: 'a@b.co', attendeeName: 'A', eventName: 'E', passName: 'P', amountPaid: '₹1.00' }).html],
    ['onboarding', renderOnboardingEmail('verify', 'https://x.co/verify-email').html],
  ]
  it.each(rendered)('%s carries no parent-company line and keeps the RegisterDesk mark', (_n, html) => {
    expect(html).not.toMatch(ENTITY)
    expect(html).toContain('RegisterDesk')
  })
  it('the legal-entity line is OPT-IN (for a legally required notice) and renders exactly as before when asked', () => {
    expect(emailShell('Invoice', '<p>x</p>', undefined, undefined, { showOwnershipLine: true })).toContain(OWNERSHIP_SHORT)
    expect(emailShell('Invoice', '<p>x</p>', undefined, undefined, { showOwnershipLine: true, hideOwnershipLine: true })).not.toContain(OWNERSHIP_SHORT)
  })
  it('no email source opts in today, and nothing but the shell references the entity', () => {
    for (const f of ['lib/email/templates/settlement.ts', 'lib/email/templates/registration.ts', 'lib/email/templates/ticket.ts', 'lib/email/templates/otp.ts',
      'lib/email/templates/welcome.ts', 'lib/notifications/templates/organizer.ts', 'lib/notifications/outbox.ts', 'lib/reminders/templates.ts']) {
      const s = src(f)
      expect(s, f).not.toMatch(/showOwnershipLine: true|OWNERSHIP_SHORT|LEGAL_ENTITY|VARDHINI/)
    }
  })
  it('legal exceptions are untouched: the website legal pages still state the operator', () => {
    for (const p of ['app/terms/page.tsx', 'app/privacy/page.tsx', 'app/refund-policy/page.tsx']) expect(src(p)).toContain('OWNERSHIP_SENTENCE')
    expect(LEGAL_ENTITY.length).toBeGreaterThan(0)
  })
  it('organizer HTML is sanitized on the test send as well as on create', () => {
    const t = src('app/api/organizer/broadcasts/test/route.ts')
    expect(t).toContain('if (sanitizeBroadcastHtml(html.trim()).stripped) {')
    expect(t.indexOf('sanitizeBroadcastHtml(html.trim())')).toBeLessThan(t.indexOf('renderBroadcastBody('))
  })
})

describe('reply-to — validated server-side, absent by default', () => {
  it('normalizes a single address; rejects lists, display names, CR/LF, junk and reserved test domains', () => {
    expect(normalizeReplyTo('  Support@RegisterDesk.IN ')).toBe('Support@registerdesk.in')
    for (const bad of ['', 'nope', 'a@b', 'a@b.co\r\nBcc: x@y.co', 'a@b.co, c@d.co', 'Name <a@b.co>', 'a b@c.co', 'x@y.test', 'x@localhost', 42, null]) {
      expect(normalizeReplyTo(bad), String(bad)).toBeNull()
    }
  })
  it('the channel setting wins; branding is the fallback; nothing configured → no Reply-To', () => {
    expect(resolvePlatformReplyTo('help@registerdesk.in', 'other@registerdesk.in')).toEqual({ address: 'help@registerdesk.in', source: 'communication.email.replyTo' })
    expect(resolvePlatformReplyTo('', 'other@registerdesk.in')).toEqual({ address: 'other@registerdesk.in', source: 'branding.defaultReplyTo' })
    expect(resolvePlatformReplyTo('', '')).toEqual({ address: null, source: 'none' })
    expect(resolvePlatformReplyTo('bad\r\nBcc: x@y.co', 'ok@registerdesk.in')).toEqual({ address: null, source: 'invalid', invalidField: 'communication.email.replyTo' })
  })
  it('the engine resolves it from Business Configuration — never from a request — and hands it to the provider', () => {
    const e = src('lib/notifications/engine.ts')
    expect(e).toContain('const r = resolvePlatformReplyTo(comm.email.replyTo, brand?.defaultReplyTo)')
    expect(e).toContain('setDefaultReplyTo?.(replyTo)')
  })
})

describe('providers — Reply-To header, sender identity unchanged, suppression gate', () => {
  beforeEach(() => { h.suppressed.clear(); h.calls.length = 0 })
  const sesWith = () => {
    const sent: string[] = []
    const client = { send: async (cmd: { input: { Content: { Raw: { Data: Uint8Array } } } }) => { sent.push(Buffer.from(cmd.input.Content.Raw.Data).toString('utf8')); return { MessageId: 'm1' } } }
    return { p: new SESProvider(client as never, 'noreply@registerdesk.in', 'RegisterDesk'), sent }
  }
  it('SES: a configured reply-to becomes a Reply-To header; From stays the verified RegisterDesk sender', async () => {
    const { p, sent } = sesWith()
    p.setDefaultReplyTo('help@registerdesk.in')
    expect(await p.sendCustomEmail({ to: 'att@example.co', subject: 'S', html: '<p>x</p>' })).toMatchObject({ success: true })
    expect(sent[0]).toMatch(/\r\nReply-To: help@registerdesk\.in\r\n/)
    expect(sent[0]).toMatch(/^From: .*noreply@registerdesk\.in/m)
    p.setDefaultReplyTo(null)
    await p.sendCustomEmail({ to: 'att@example.co', subject: 'S', html: '<p>x</p>' })
    expect(sent[1]).not.toMatch(/Reply-To:/)
  })
  it('Resend: replyTo is set only when configured', async () => {
    const payloads: Record<string, unknown>[] = []
    const p = new ResendProvider({ emails: { send: async (x: Record<string, unknown>) => { payloads.push(x); return { data: { id: 'r1' }, error: null } } } } as never, 'noreply@registerdesk.in', 'RegisterDesk')
    await p.sendCustomEmail({ to: 'att@example.co', subject: 'S', html: '<p>x</p>' })
    p.setDefaultReplyTo('help@registerdesk.in')
    await p.sendCustomEmail({ to: 'att@example.co', subject: 'S', html: '<p>x</p>' })
    expect(payloads[0].replyTo).toBeUndefined()
    expect(payloads[1].replyTo).toBe('help@registerdesk.in')
  })
  it('a platform-suppressed (hard bounce / complaint) address is not emailed — checked in PLATFORM scope only', async () => {
    const { p, sent } = sesWith()
    h.suppressed.add('bounced@example.co')
    expect(await p.sendCustomEmail({ to: 'bounced@example.co', subject: 'S', html: 'x' })).toMatchObject({ success: false, suppressed: true })
    expect(sent).toHaveLength(0)
    // the gate never passes an organizer scope: a MARKETING unsubscribe (organizer scope) cannot block transactional mail
    expect(h.calls.every(([, scope]) => scope === undefined)).toBe(true)
  })
  it('sender address check reports the problem kind only', () => {
    expect(senderAddressProblem('')).toBe('missing')
    expect(senderAddressProblem('not-an-address')).toBe('not_a_valid_address')
    expect(senderAddressProblem('noreply@registerdesk.in')).toBeNull()
    expect(src('lib/email/index.ts')).toMatch(/reportSenderProblem\('ses', SES_FROM_EMAIL\)[\s\S]*reportSenderProblem\('resend', RESEND_FROM_EMAIL\)/)
  })
  it('transactional senders never consult the marketing opt-out; broadcasts and reminders do', () => {
    for (const f of ['lib/registrations/sendConfirmationEmail.ts', 'lib/notifications/outbox.ts', 'lib/notifications/attendeeDelivery.ts']) {
      expect(src(f), f).not.toMatch(/suppressionStatus|optOutOfOrganizer|getOrganiserSuppressionSet/)
    }
    expect(src('lib/broadcasts/emailJob.ts')).toContain('suppressionStatus')
  })
  it('Resend: only a PERMANENT bounce suppresses (parity with SES); a transient one is recorded only', () => {
    const w = src('app/api/webhooks/resend/route.ts')
    expect(w).toMatch(/if \(type === 'email\.bounced' && typeof bounceClass === 'string' && bounceClass\.toLowerCase\(\) !== 'permanent'\) \{/)
    expect(w.indexOf("bounceClass.toLowerCase() !== 'permanent'")).toBeLessThan(w.indexOf('suppressEmailPlatformWide(address'))
  })
})

describe('organizer "Registration Confirmations" preference', () => {
  it('absent (legacy) or on → sent; off → a FREE confirmation email is not sent; a PAID one always is', () => {
    expect(confirmationPreferenceSkip(undefined, { amount: 0 })).toBeNull()
    expect(confirmationPreferenceSkip({}, { amount: 0 })).toBeNull()
    expect(confirmationPreferenceSkip({ sendRegistrationConfirmation: true }, { amount: 0 })).toBeNull()
    expect(confirmationPreferenceSkip({ sendRegistrationConfirmation: false }, { amount: 0, paymentStatus: 'not_required' })).toBe('organizer_disabled_confirmations')
    expect(confirmationPreferenceSkip({ sendRegistrationConfirmation: false }, { amount: 50000 })).toBeNull()
    expect(confirmationPreferenceSkip({ sendRegistrationConfirmation: false }, { amount: 0, paymentStatus: 'paid' })).toBeNull()
  })
  it('enforced at delivery for every confirmation path; the WhatsApp confirmation is still attempted', () => {
    const d = src('lib/notifications/attendeeDelivery.ts')
    expect(d).toContain("outcome = emailPrefSkip ? { kind: 'skip', reason: emailPrefSkip } : await sendConfirmationEmailOutcome(args)")
    expect(d.indexOf('emailPrefSkip ?')).toBeLessThan(d.indexOf('await sendConfirmationWhatsApp(args)'))
    // approvals are decision notices, not governed by it
    expect(d.indexOf("if (a.notification === 'registration_approved') return sendApprovalEmailOutcome")).toBeLessThan(d.indexOf('const emailPrefSkip'))
  })
})

describe('canonical URLs and the verification reminder recipient', () => {
  it('welcome links use the configured app origin (the literal is only a fallback)', () => {
    const w = welcomeTemplate({ to: 'a@b.co', name: 'A', orgName: '', appUrl: 'https://app.example.co/' })
    expect(w.html).toContain('https://app.example.co/dashboard')
    expect(w.html).not.toContain('https://registerdesk.in/dashboard')
    expect(src('lib/notifications/organizerNoticeDelivery.ts')).toContain('payload: { name: who.name, orgName: who.orgName, ...appOrigin() }')
  })
  it('application emails build event links with the canonical email origin', () => {
    for (const f of ['app/api/events/[slug]/apply/speaker/route.ts', 'app/api/events/[slug]/apply/sponsor/route.ts',
      'app/api/organizer/events/[eventId]/speaker-applications/route.ts', 'app/api/organizer/events/[eventId]/sponsor-applications/route.ts']) {
      const s = src(f)
      expect(s, f).not.toContain('NEXT_PUBLIC_BASE_URL')
      expect(s, f).toContain('emailUrl(`/events/${slug}`)')
    }
  })
  it('the verify reminder goes to the Firebase Auth (unverified) address, never a different profile address', () => {
    const d = src('lib/notifications/organizerNoticeDelivery.ts')
    expect(d).toContain("if (!authState?.email) return { kind: 'skip', reason: 'no_auth_email' }")
    expect(d).toContain('recipients: [authState.email]')
    expect(src('lib/notifications/outbox.ts')).toContain('to = uniqueMailboxes(p.recipients)')
  })
  it('LICENSE_PURCHASED stays unused as an email (no production trigger)', () => {
    expect(src('app/api/licensing/checkout/confirm/route.ts')).not.toContain('notificationEngine.send(NotificationType.LICENSE_PURCHASED')
  })
})
