// EMAIL-DELIV-1 — email delivery audit: failure classification, the read-only SES suppression lookup, the SES send
// outcomes that matter for suppression, and the source-level guarantees of the fix.
//
//   • every failure reason the transports / engine / webhook store maps to exactly one category and group (A–E), with the
//     provider's own code / diagnostic kept (masked) and nothing invented; only definite, temporary non-sends are ever
//     retryable — suppressed, bounced, complained, malformed and "may have been delivered" never are;
//   • the SES account suppression lookup is READ-ONLY (only GetSuppressedDestination), and "SES could not answer" is never
//     read as "not suppressed";
//   • SES ACCEPTS a send to an account-suppressed address (200 + MessageId): the application cannot see it at send time,
//     which is why the webhook (and the message id on every log) is what corrects the record;
//   • a throttled send (429) is a definite rejection: retried in-process, bounded; a suppressed one is never retried;
//   • the senders now store the SES MessageId, the webhook keeps `error: 'bounce'` (analytics) and records why.
// The webhook state transitions and the resend workflow run on the emulator (sesDeliveryLifecycle / emailRecovery).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'

const h = vi.hoisted(() => ({ suppressed: false, results: [] as Array<Record<string, unknown>>, calls: 0 }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/firebase/firestore/emailSuppressionList', () => ({ isSuppressed: async () => h.suppressed }))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({
  getCommunicationConfig: async () => ({ email: { enabled: true }, whatsapp: { enabled: false } }),
}))
vi.mock('@/lib/notifications/providerResolver', () => ({
  resolveProvider: () => new Proxy({}, { get: () => async () => { h.calls++; return h.results.shift() ?? { success: true } } }),
}))

const read = (f: string) => readFileSync(f, 'utf8').replace(/\r\n/g, '\n')
const { diagnoseEmailFailure, parseProviderError, maskAddresses, maskEmail, emailTypeLabel, providerLabel, CATEGORY_LABEL, FAILURE_GROUP_LABEL, DIAGNOSTIC_UNAVAILABLE, RESENDABLE_TEMPLATE_KEYS, SUPPRESSED_ERROR } = await import('@/lib/email-recovery/classify')
const { interpretSuppressionLookup, lookupSesAccountSuppression } = await import('@/lib/email/sesSuppression')
const { SESProvider } = await import('@/lib/email/ses')
const { notificationEngine, NotificationType } = await import('@/lib/notifications')
const { SERVICE_RESTRICTED_MESSAGE } = await import('@/lib/events/serviceRestrictions')

const awsError = (name: string, httpStatusCode?: number) => Object.assign(new Error(name), { name, ...(httpStatusCode ? { $metadata: { httpStatusCode } } : {}) })
const ses = (send: () => Promise<unknown>) => new SESProvider({ send } as never, 'no-reply@registerdesk.test', 'RegisterDesk')
beforeEach(() => { h.suppressed = false; h.results = []; h.calls = 0 })

describe('diagnoseEmailFailure — every category, the provider code kept, nothing invented', () => {
  type Log = Parameters<typeof diagnoseEmailFailure>[0]
  // [name, log, category, group, permanent, retryable, errorCode, diagnosticAvailable]
  const cases: Array<[string, Log, string, string, boolean | null, boolean, string | null, boolean]> = [
    // SES suppression vs a NEW bounce (webhook-confirmed)
    ['SES account suppression (not a new bounce)', { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'OnAccountSuppressionList', diagnostic: 'Amazon SES did not send the message to this address because it is on the suppression list for your account.' } }, 'ses_suppression', 'E', true, false, 'OnAccountSuppressionList', true],
    ['SES global suppression',               { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'Suppressed' } }, 'ses_suppression', 'E', true, false, 'Suppressed', false],
    // RD-NOTIFY-ADMIN-02 — "user unknown" is now named for what it is (was hard_bounce); still permanent, never retried
    ['invalid recipient — 550 5.1.1 user unknown', { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'General', diagnostic: 'smtp; 550 5.1.1 user unknown' } }, 'invalid_recipient', 'B', true, false, 'General', true],
    ['invalid recipient — NoEmail sub-type', { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'NoEmail' } }, 'invalid_recipient', 'B', true, false, 'NoEmail', false],
    ['hard bounce — other permanent rejection', { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'General', diagnostic: 'smtp; 554 5.7.1 message rejected by policy' } }, 'hard_bounce', 'B', true, false, 'General', true],
    // RD-NOTIFY-ADMIN-02 — the receiving DOMAIN, only from SES diagnostics
    ['null MX domain',                       { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'General', diagnostic: 'smtp; 556 5.1.10 Recipient address has null MX' } }, 'null_mx', 'B', true, false, 'General', true],
    ['DNS lookup failed, SES gave up (29-Dec)', { status: 'sent', providerEvent: { kind: 'transient_bounce', bounceType: 'Transient', bounceSubType: 'General', diagnostic: 'smtp; 421 4.4.0 Unable to lookup DNS · 4.4.7 Message expired' } }, 'dns_failure', 'B', false, false, 'General', true],
    ['DNS — domain not found (permanent)',  { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'General', diagnostic: 'smtp; 550 5.1.2 Host or domain name not found' } }, 'dns_failure', 'B', true, false, 'General', true],
    ['temporary recipient mail-server failure', { status: 'sent', providerEvent: { kind: 'transient_bounce', bounceType: 'Transient', bounceSubType: 'General', diagnostic: 'smtp; 451 4.3.0 Temporary server error' } }, 'recipient_server_temporary', 'D', false, true, 'General', true],
    // RD-NOTIFY-ADMIN-02 — a full mailbox is named (was soft_bounce); a transient bounce with no specific reason stays soft
    ['soft bounce — no specific reason',     { error: 'bounce', providerEvent: { kind: 'transient_bounce', bounceType: 'Transient', bounceSubType: 'General' } }, 'soft_bounce', 'D', false, true, 'General', false],
    ['mailbox full',              { error: 'bounce', providerEvent: { kind: 'transient_bounce', bounceType: 'Transient', bounceSubType: 'MailboxFull', diagnostic: 'smtp; 452 4.2.2 mailbox full' } }, 'mailbox_full', 'D', false, true, 'MailboxFull', true],
    ['complaint (webhook)',                  { status: 'sent', providerEvent: { kind: 'complaint', complaintType: 'abuse' } }, 'complaint', 'E', true, false, 'abuse', false],
    ['complaint (lastProviderEvent only)',   { status: 'sent', lastProviderEvent: 'complaint' }, 'complaint', 'E', true, false, null, false],
    ['legacy complaint error',               { error: 'complaint' }, 'complaint', 'E', true, false, null, false],
    // a generic "bounce" with no type, sub-type or diagnostic is NOT a confirmed hard bounce
    ['historical generic bounce (SES era)',  { error: 'bounce' }, 'bounce_unknown', 'U', null, false, null, false],
    ['historical generic bounce (Resend)',   { error: 'bounce', provider: 'resend' } as Log, 'bounce_unknown', 'U', null, false, null, false],
    ['generic bounce + lastProviderEvent',   { error: 'bounce', lastProviderEvent: 'bounce' }, 'bounce_unknown', 'U', null, false, null, false],
    ['bounce event with no type / sub-type', { error: 'bounce', providerEvent: { kind: 'bounce' } }, 'bounce_unknown', 'U', null, false, null, false],
    ['hard bounce on bounce TYPE alone',     { error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent' } }, 'hard_bounce', 'B', true, false, null, false],
    // RegisterDesk's own decisions / ambiguous
    ['RegisterDesk suppression gate',        { error: SUPPRESSED_ERROR }, 'platform_suppression', 'E', true, false, null, false],
    ['ambiguous (deliveryUnknown)',          { error: 'Email delivery failed (InternalFailure)', deliveryUnknown: true }, 'delivery_unknown', 'U', null, false, 'InternalFailure', false],
    ['timeout',                              { error: 'Email send timed out' }, 'delivery_unknown', 'U', null, false, null, false],
    ['restricted event',                     { error: SERVICE_RESTRICTED_MESSAGE.email }, 'event_restricted', 'C', false, true, null, false],
    ['email disabled',                       { error: 'email_disabled' }, 'configuration_error', 'C', false, true, null, false],
    ['provider not configured',              { error: 'provider_unavailable' }, 'configuration_error', 'C', false, true, null, false],
    ['unreachable (provably not sent)',      { error: 'Email service unreachable (not sent)' }, 'temporary_failure', 'D', false, true, null, false],
    // rate limit / throttling
    ['raw Resend rate limit',                { error: 'rate_limit_exceeded · Too many requests. You can only make 10 requests per second' }, 'rate_limit', 'D', false, true, 'rate_limit_exceeded', true],
    ['raw SES throttling',                   { error: 'name=ThrottlingException · message=Maximum sending rate exceeded · httpStatusCode=400' }, 'rate_limit', 'D', false, true, 'ThrottlingException', true],
    ['normalised SES rate label',            { error: 'SES rate limit exceeded' }, 'rate_limit', 'D', false, true, null, false],
    ['SES quota',                            { error: 'SES sending quota exceeded' }, 'rate_limit', 'D', false, true, null, false],
    // credentials
    ['raw invalid security token',           { error: 'name=UnrecognizedClientException · message=The security token included in the request is invalid · httpStatusCode=403' }, 'invalid_credentials', 'A', false, true, 'UnrecognizedClientException', true],
    ['normalised invalid security token',    { error: 'Email delivery failed (UnrecognizedClientException)' }, 'invalid_credentials', 'A', false, true, 'UnrecognizedClientException', false],
    ['Resend credentials',                   { error: 'Email provider rejected the credentials' }, 'invalid_credentials', 'A', false, true, null, false],
    // sandbox / unverified identity
    ['SES sandbox (recipient not verified)', { error: 'name=MessageRejected · message=Email address is not verified. The following identities failed the check in region AP-SOUTH-1: x@y.com' }, 'sandbox_unverified', 'A', false, true, 'MessageRejected', true],
    ['sender identity not verified',         { error: 'Sender identity not verified in SES' }, 'sandbox_unverified', 'A', false, true, null, false],
    ['SES sending paused',                   { error: 'SES sending is paused' }, 'configuration_error', 'C', false, true, null, false],
    // malformed address vs provider rejection
    ['raw dot-dot domain',                   { error: 'name=BadRequestException · message=Domain contains dot-dot · requestId=x' }, 'invalid_address', 'B', true, false, 'BadRequestException', true],
    ['Resend invalid `to`',                  { error: 'validation_error · Invalid `to` field. The email address needs to follow the `email@example.com` format' }, 'invalid_address', 'B', true, false, 'validation_error', true],
    ['raw MessageRejected (other)',          { error: 'name=MessageRejected · message=Message rejected' }, 'provider_rejection', 'A', true, false, 'MessageRejected', true],
    ['normalised invalid request (reason lost)', { error: 'Invalid email request' }, 'provider_rejection', 'A', true, false, null, false],
    ['Resend rejected label',                { error: 'Email rejected by Resend' }, 'provider_rejection', 'A', true, false, null, false],
    // not guessed
    ['unrecognised error',                   { error: 'Email delivery failed (Weird)' }, 'unknown', 'U', null, false, 'Weird', false],
    ['no reason at all',                     { status: 'failed' }, 'unknown', 'U', null, false, null, false],
  ]
  for (const [name, log, category, group, permanent, retryable, errorCode, diagnosticAvailable] of cases) {
    it(name, () => {
      const d = diagnoseEmailFailure({ status: 'failed', ...log })
      expect({ category: d.category, group: d.group, permanent: d.permanent, retryable: d.retryable, errorCode: d.errorCode, diagnosticAvailable: d.diagnosticAvailable })
        .toEqual({ category, group, permanent, retryable, errorCode, diagnosticAvailable })
      expect(d.categoryLabel).toBe(CATEGORY_LABEL[d.category])
      expect(d.explanation.length).toBeGreaterThan(20)
      if (!diagnosticAvailable) expect(d.diagnostic).toBe(DIAGNOSTIC_UNAVAILABLE)
      expect(JSON.stringify(d)).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}/)   // never a full address
    })
  }
  it('covers every category the page offers (except none)', () => {
    const seen = new Set(cases.map(c => c[2]))
    expect(Object.keys(CATEGORY_LABEL).filter(c => !seen.has(c))).toEqual([])
  })
  it('never retries a hard bounce, invalid address, complaint, suppression, provider rejection or ambiguous outcome', () => {
    for (const [, log, category] of cases) {
      if (['hard_bounce', 'bounce_unknown', 'invalid_address', 'invalid_recipient', 'null_mx', 'dns_failure', 'complaint', 'ses_suppression', 'platform_suppression', 'provider_rejection', 'delivery_unknown', 'unknown'].includes(category)) {
        expect(diagnoseEmailFailure(log).retryable, category).toBe(false)
      }
    }
  })
  it('keeps the provider\'s own code, HTTP status and diagnostic', () => {
    const d = diagnoseEmailFailure({ status: 'failed', error: 'name=ThrottlingException · message=Maximum sending rate exceeded · httpStatusCode=400' })
    expect([d.errorCode, d.httpStatus, d.diagnostic]).toEqual(['ThrottlingException', 400, 'Maximum sending rate exceeded'])
    const b = diagnoseEmailFailure({ status: 'failed', error: 'bounce', providerEvent: { kind: 'bounce', bounceType: 'Permanent', bounceSubType: 'NoEmail', diagnostic: 'smtp; 550 5.1.1', at: '2026-12-20T10:00:00.000Z' } })
    expect([b.bounceType, b.bounceSubType, b.diagnostic, b.providerEventAt]).toEqual(['Permanent', 'NoEmail', 'smtp; 550 5.1.1', '2026-12-20T10:00:00.000Z'])
  })
  it('historical generic bounce: "Bounce – type unknown", "Provider diagnostic not received", blocked, nothing guessed', () => {
    for (const log of [{ error: 'bounce' }, { error: 'bounce', provider: 'resend' }, { error: 'bounce', providerEvent: { kind: 'bounce' as const } }]) {
      const d = diagnoseEmailFailure({ status: 'failed', ...log } as Parameters<typeof diagnoseEmailFailure>[0])
      expect(d).toMatchObject({
        category: 'bounce_unknown', categoryLabel: 'Bounce – type unknown', explanation: 'Provider diagnostic not received',
        permanent: null, retryable: false, group: 'U', errorCode: null, bounceType: null, bounceSubType: null,
        diagnostic: DIAGNOSTIC_UNAVAILABLE, diagnosticAvailable: false,
      })
      expect(FAILURE_GROUP_LABEL[d.group]).toMatch(/no provider evidence/)
    }
  })
  it('hard bounce, SES suppression and soft bounce are given ONLY on the provider\'s own bounce type / sub-type', () => {
    const at = (pe: Record<string, string>) => diagnoseEmailFailure({ status: 'failed', error: 'bounce', providerEvent: { kind: 'bounce', ...pe } }).category
    expect(at({ bounceType: 'Permanent', bounceSubType: 'General' })).toBe('hard_bounce')
    expect(at({ bounceType: 'Permanent', bounceSubType: 'OnAccountSuppressionList' })).toBe('ses_suppression')
    expect(at({})).toBe('bounce_unknown')
    expect(diagnoseEmailFailure({ status: 'failed', error: 'bounce', providerEvent: { kind: 'transient_bounce' } }).category).toBe('soft_bounce')   // SES said Transient
  })
  it('no category is guessed without evidence: where the record cannot establish permanence, it says so', () => {
    for (const [name, log, category] of cases) {
      const d = diagnoseEmailFailure({ status: 'failed', ...log })
      if (['bounce_unknown', 'delivery_unknown', 'unknown'].includes(category)) expect([d.permanent, d.group, d.retryable], name).toEqual([null, 'U', false])
      else expect(typeof d.permanent, name).toBe('boolean')
    }
    // labels that lost the provider's reason never become the specific reason
    expect(diagnoseEmailFailure({ status: 'failed', error: 'Invalid email request' }).category).toBe('provider_rejection')   // not "invalid address"
    expect(diagnoseEmailFailure({ status: 'failed', error: 'Email rejected by SES' }).category).toBe('provider_rejection')
    expect(diagnoseEmailFailure({ status: 'failed', error: 'name=BadRequestException · message=Something else' }).category).toBe('provider_rejection')
    expect(diagnoseEmailFailure({ status: 'failed', error: 'mailbox not found' }).category).toBe('unknown')                   // free text is not parsed into a bounce
  })
  it('a missing diagnostic says so, verbatim', () => {
    expect(DIAGNOSTIC_UNAVAILABLE).toBe('Failure reason unavailable – provider diagnostic not received')
    expect(diagnoseEmailFailure({ status: 'failed', error: 'bounce' }).diagnostic).toBe(DIAGNOSTIC_UNAVAILABLE)
  })
  it('a provider event wins over the send error (a sent-then-suppressed message is suppression, not a rate limit)', () => {
    expect(diagnoseEmailFailure({ status: 'failed', error: 'SES rate limit exceeded', providerEvent: { kind: 'bounce', bounceSubType: 'OnAccountSuppressionList' } }).category).toBe('ses_suppression')
  })
  it('parses only what the log holds', () => {
    expect(parseProviderError('name=X · message=m · httpStatusCode=429')).toEqual({ code: 'X', httpStatus: 429, message: 'm', raw: true })
    expect(parseProviderError('validation_error · bad')).toEqual({ code: 'validation_error', httpStatus: null, message: 'bad', raw: true })
    expect(parseProviderError('Email delivery failed (Foo)')).toEqual({ code: 'Foo', httpStatus: null, message: null, raw: false })
    expect(parseProviderError('something else')).toEqual({ code: null, httpStatus: null, message: null, raw: false })
  })
  it('masks addresses inside provider diagnostics and stored reasons', () => {
    expect(maskAddresses('failed for asha.kumar@gmail.com and b@x.in')).toBe('failed for as•••@gmail.com and b•••@x.in')
    const d = diagnoseEmailFailure({ status: 'failed', error: 'name=MessageRejected · message=Email address is not verified: asha.kumar@gmail.com' })
    expect(d.diagnostic).toContain('as•••@gmail.com'); expect(d.storedReason).not.toContain('asha.kumar@')
  })
  it('the stored error strings are the transports\' own (a renamed string would silently stop classifying)', () => {
    const sesSrc = read('lib/email/ses.ts')
    for (const s of [SUPPRESSED_ERROR, 'SES rate limit exceeded', 'Email service unreachable (not sent)', 'Sender identity not verified in SES',
      'SES account suspended', 'SES sending is paused', 'SES sending quota exceeded', 'Email rejected by SES', 'Invalid email request', 'Email send timed out']) {
      expect(sesSrc, s).toContain(`'${s}'`)
    }
    expect(read('lib/notifications/engine.ts')).toContain("error: 'email_disabled'")
    expect(read('lib/notifications/engine.ts')).toContain("error: 'provider_unavailable'")
  })
  it('only the confirmation / approval emails are resendable — through their one outbox message', () => {
    expect([...RESENDABLE_TEMPLATE_KEYS].sort()).toEqual(['registration_approved', 'registration_submitted'])
  })
  it('labels types and providers', () => {
    expect(providerLabel('ses')).toBe('Amazon SES'); expect(providerLabel('resend')).toBe('Resend')
    expect(emailTypeLabel('registration_submitted').length).toBeGreaterThan(3)
  })
  it('masks addresses for the list', () => {
    expect(maskEmail('asha.kumar@gmail.com')).toBe('as•••@gmail.com')
    expect(maskEmail('a@x.in')).toBe('a•••@x.in')
    expect(maskEmail('nonsense')).toBe('•••')
  })
})

describe('SES account suppression lookup — read-only, fail closed', () => {
  it('a record ⇒ suppressed, with the reason', () => {
    expect(interpretSuppressionLookup({ ok: true, value: { SuppressedDestination: { Reason: 'BOUNCE', LastUpdateTime: new Date('2026-12-01T00:00:00Z') } } }))
      .toEqual({ state: 'suppressed', reason: 'BOUNCE', lastUpdated: '2026-12-01T00:00:00.000Z' })
  })
  it('NotFoundException ⇒ not suppressed; access denied / throttled / anything else ⇒ unknown (never "clean")', () => {
    expect(interpretSuppressionLookup({ ok: false, error: awsError('NotFoundException', 404) })).toEqual({ state: 'not_suppressed' })
    for (const n of ['AccessDeniedException', 'TooManyRequestsException', 'TimeoutError', 'BadRequestException']) {
      expect(interpretSuppressionLookup({ ok: false, error: awsError(n, 400) }).state, n).toBe('unknown')
    }
    expect(interpretSuppressionLookup({ ok: true, value: {} }).state).toBe('unknown')
  })
  it('sends exactly ONE GetSuppressedDestination — no other SES command — and SES not configured ⇒ unknown', async () => {
    const sent: string[] = []
    const client = { send: async (cmd: { constructor: { name: string }; input: unknown }) => { sent.push(cmd.constructor.name); throw awsError('NotFoundException', 404) } }
    expect(await lookupSesAccountSuppression(client as never, ' a@x.test ')).toEqual({ state: 'not_suppressed' })
    expect(sent).toEqual(['GetSuppressedDestinationCommand'])
    expect(await lookupSesAccountSuppression(null, 'a@x.test')).toMatchObject({ state: 'unknown' })
    const src = read('lib/email/sesSuppression.ts')
    expect(src).not.toMatch(/import[^\n]*(Delete|Put)SuppressedDestination/)
    expect(src).not.toMatch(/PutAccountSuppressionAttributes|PutConfigurationSet/)
  })
})

describe('SES send outcomes that matter for suppression', () => {
  it('SES ACCEPTS a send to an account-suppressed address (200 + MessageId) — the bounce comes later, via SNS', async () => {
    expect(await ses(async () => ({ MessageId: 'ses-accepted-1' })).send('on-ses-list@x.test', 'S', 'x')).toEqual({ success: true, messageId: 'ses-accepted-1' })
  })
  it('a throttled send (429) is a DEFINITE rejection, labelled as rate limiting', async () => {
    const r = await ses(async () => { throw awsError('TooManyRequestsException', 429) }).send('a@x.test', 'S', 'x')
    expect(r).toMatchObject({ success: false, error: 'SES rate limit exceeded' })
    expect(r.deliveryUnknown).toBeUndefined()
  })
  it('the engine retries a temporary (definite) failure at most 3 times, and stops at the first success', async () => {
    h.results = [{ success: false, error: 'SES rate limit exceeded' }, { success: true, messageId: 'm2' }]
    const r = await notificationEngine.send(NotificationType.REGISTRATION_CONFIRMATION, { to: 'a@x.test' } as never, 'ses')
    expect(r).toMatchObject({ success: true, messageId: 'm2' })
    expect(h.calls).toBe(2)
    h.calls = 0
    h.results = [1, 2, 3, 4].map(() => ({ success: false, error: 'SES rate limit exceeded' }))
    expect((await notificationEngine.send(NotificationType.REGISTRATION_CONFIRMATION, { to: 'a@x.test' } as never, 'ses')).success).toBe(false)
    expect(h.calls).toBe(3)
  })
  it('a suppressed result is never retried', async () => {
    h.results = [{ success: false, error: SUPPRESSED_ERROR, suppressed: true }]
    await notificationEngine.send(NotificationType.REGISTRATION_CONFIRMATION, { to: 'a@x.test' } as never, 'ses')
    expect(h.calls).toBe(1)
  })
})

describe('source guarantees of the fix', () => {
  it('every attendee sender that logs now stores the SES MessageId', () => {
    for (const f of ['lib/registrations/sendConfirmationEmail.ts', 'lib/registrations/sendApprovalEmail.ts', 'lib/waitlist/sendSpotAvailableEmail.ts', 'lib/waitlist/sendWaitlistJoinedEmail.ts']) {
      const s = read(f)
      expect(s, f).toContain('providerMessageId = result.messageId || undefined')
      expect(s, f).toMatch(/provider:\s+emailProviderName,\n\s+providerMessageId,/)
    }
    const refund = read('lib/registrations/sendRefundEmail.ts')
    expect(refund.match(/providerMessageId = result\.messageId \|\| undefined/g)).toHaveLength(2)
  })
  it('the webhook keeps error "bounce" (analytics counts it) and records WHY on providerEvent', () => {
    const s = read('app/api/webhooks/ses/route.ts')
    expect(s).toContain("await updateEmailLog(logId, 'failed', { error: reason, providerEvent: pe })")
    expect(s).toContain('newestUnlinked(snap.docs.filter(x => (x.data() as { provider?: unknown }).provider !== \'resend\'), mailMs)')
    expect(read('lib/analytics/communicationsSources.ts')).toContain("where('error', '==', 'bounce')")
  })
  it('the recovery API is Super Admin only and a real resend needs a reason; dry run is the default', () => {
    for (const f of ['app/api/admin/email-recovery/route.ts', 'app/api/admin/email-recovery/events/route.ts', 'app/api/admin/email-recovery/resend/route.ts', 'app/api/admin/email-recovery/reveal/route.ts']) {
      expect(read(f), f).toContain('const gate = await requireSuperAdmin(req)')
    }
    const r = read('app/api/admin/email-recovery/resend/route.ts')
    expect(r).toContain('const dryRun = body.dryRun !== false')
    expect(r).toContain('if (!dryRun && (reason.length < REASON_MIN')
  })
  it('an event is required to list, retry or reveal — there is no cross-event listing or retry', () => {
    for (const f of ['app/api/admin/email-recovery/route.ts', 'app/api/admin/email-recovery/resend/route.ts', 'app/api/admin/email-recovery/reveal/route.ts']) {
      expect(read(f), f).toContain("code: 'EVENT_REQUIRED' }, { status: 400 }")
    }
    const s = read('lib/email-recovery/server.ts')
    expect(s).toContain("where('eventSlug', '==', eventSlug).where('status', '==', 'failed')")
    expect(s).toContain("if (str(log.eventSlug) !== selectedEvent) return finish(res('wrong_event'")
    expect(s.indexOf("res('wrong_event'")).toBeLessThan(s.indexOf("if (closed) return finish(res('event_closed'"))
    expect(s).not.toMatch(/export async function listFailedEmails/)
  })
  it('nothing in the recovery path removes a suppression', () => {
    for (const f of ['lib/email-recovery/server.ts', 'lib/email-recovery/classify.ts']) {   // sesSuppression.ts: imports checked above
      const s = read(f)
      expect(s, f).not.toMatch(/DeleteSuppressedDestination|resubscribeToOrganizer|emailSuppressionList'\)\.doc\([^)]*\)\.delete/)
    }
  })
})
