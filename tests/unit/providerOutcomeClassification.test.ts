// RD-SRCH-NTF WP2 · CP3 — the engine deadline, and the provider-outcome rules it must not change.
//
// A stub provider stands in for SES / Resend (no request ever leaves the machine). Pinned:
//   • no deadline → exactly the previous behaviour (definite rejections retried up to 3 attempts; ambiguous never)
//   • a deadline is checked BEFORE each attempt: attempt 1 that cannot fit is `deferred` and the provider is NOT called
//     (no hook fires); a retry that cannot fit returns the previous definite rejection flagged `retriesDeferred`
//   • a deferral is never a success, and an ambiguous result is never retried, with or without a deadline
//   • the provider adapters return a result for anything after a request starts, and hooks swallow their own errors

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const h = vi.hoisted(() => ({
  script: [] as Array<Record<string, unknown> | 'throw'>,
  calls: 0, hooks: [] as string[], provider: 'ses' as 'ses' | 'resend',
}))
// RD-E360-P5 — no service of these events is restricted (the restriction itself: serviceRestrictions.test.ts and the emulator suites).
vi.mock('@/lib/events/serviceRestrictionGate', () => ({
  isServiceRestricted: async () => false,
  isEmailRestrictedForBulk: async () => false,
  ServiceRestrictedError: class ServiceRestrictedError extends Error {},
}))
vi.mock('@/lib/notifications/providerResolver', () => ({
  resolveProvider: () => ({
    sendCustomEmail: async () => {
      h.calls++
      const step = h.script.shift() ?? { success: true, messageId: 'm' }
      if (step === 'throw') throw new Error('render failed before the request')
      return step
    },
  }),
}))
vi.mock('@/lib/email/platformProvider', () => ({ resolvePlatformEmailProvider: async () => h.provider, platformEmailProviderSnapshot: () => h.provider }))
vi.mock('@/lib/communications/resolveCommunicationConfig', () => ({ getCommunicationConfig: async () => ({ email: { enabled: true, replyTo: null } }) }))
vi.mock('@/lib/config/resolveBrandingConfig', () => ({ getBrandingConfig: async () => null }))
vi.mock('@/lib/notifications/hooks', () => ({
  getNotificationHooks: () => ({
    afterSend: () => { h.hooks.push('afterSend') },
    onError: () => { h.hooks.push('onError') },
  }),
}))

const { notificationEngine, NotificationType } = await import('@/lib/notifications')
const { PROVIDER_ATTEMPT_WORST_MS, ATTEMPT_DEADLINE_MARGIN_MS } = await import('@/lib/notifications/engine')
type Flags = { deferred?: true; retriesDeferred?: true; success: boolean; deliveryUnknown?: boolean; suppressed?: boolean; error?: string }

const definite = { success: false, error: 'rejected 400' }
const ambiguous = { success: false, error: 'timeout', deliveryUnknown: true }
const sendTx = (opts?: { deadlineAt?: number }) =>
  notificationEngine.send(NotificationType.SERVICE_PURCHASE_ADMIN, {
    to: 'a@example.test', organizerName: 'O', organizerEmail: 'o@example.test', organizerUid: 'u', eventName: 'E',
    lines: [], amountPaise: 0, orderId: 'o1', paymentId: null, purchasedAt: '',
  } as never, undefined, opts) as Promise<Flags>
const sendOnce = (opts?: { deadlineAt?: number }) =>
  notificationEngine.send(NotificationType.CUSTOM_EMAIL, { to: 'a@example.test', subject: 's', html: '<p>x</p>' }, undefined, opts) as Promise<Flags>

beforeEach(() => { h.script = []; h.calls = 0; h.hooks = []; h.provider = 'ses' })

describe('no deadline — unchanged behaviour', () => {
  it('a definite rejection is retried (3 attempts for a transactional type)', async () => {
    h.script = [definite, definite, definite]
    const r = await sendTx()
    expect(h.calls).toBe(3)
    expect(r).toMatchObject({ success: false })
    expect(r.deferred).toBeUndefined()
    expect(r.retriesDeferred).toBeUndefined()
  })
  it('an ambiguous result is never retried', async () => {
    h.script = [ambiguous]
    expect(await sendTx()).toMatchObject({ success: false, deliveryUnknown: true })
    expect(h.calls).toBe(1)
  })
  it('a suppressed recipient is final', async () => {
    h.script = [{ success: false, suppressed: true }]
    expect(await sendTx()).toMatchObject({ suppressed: true })
    expect(h.calls).toBe(1)
  })
  it('success after one definite rejection', async () => {
    h.script = [definite, { success: true, messageId: 'm2' }]
    expect(await sendTx()).toMatchObject({ success: true })
    expect(h.calls).toBe(2)
  })
  it('CUSTOM_EMAIL is single-attempt', async () => {
    h.script = [definite]
    await sendOnce()
    expect(h.calls).toBe(1)
  })
})

describe('with a deadline', () => {
  const worstSes = PROVIDER_ATTEMPT_WORST_MS.ses + ATTEMPT_DEADLINE_MARGIN_MS
  it('the worst case is the provider\'s own request timeout + margin (SES 20 s, Resend 15 s)', () => {
    expect(PROVIDER_ATTEMPT_WORST_MS).toEqual({ ses: 20_000, resend: 15_000 })
    expect(ATTEMPT_DEADLINE_MARGIN_MS).toBe(2_000)
  })
  it('attempt 1 that cannot fit is DEFERRED: the provider is not called and no hook fires', async () => {
    const r = await sendTx({ deadlineAt: Date.now() + worstSes - 1_000 })
    expect(r).toEqual({ success: false, error: 'deferred_deadline', deferred: true })
    expect(h.calls).toBe(0)
    expect(h.hooks).toEqual([])
  })
  it('the provider-specific worst case is used (Resend fits where SES does not)', async () => {
    h.provider = 'resend'
    const r = await sendTx({ deadlineAt: Date.now() + PROVIDER_ATTEMPT_WORST_MS.resend + ATTEMPT_DEADLINE_MARGIN_MS + 500 })
    expect(r.success).toBe(true)
    expect(h.calls).toBe(1)
  })
  it('a retry that cannot fit returns the previous DEFINITE rejection, flagged retriesDeferred — never success', async () => {
    h.script = [definite]
    let t = Date.now()
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => t)
    const deadlineAt = t + worstSes + 100            // attempt 1 fits …
    const p = sendTx({ deadlineAt })
    await vi.waitFor(() => expect(h.calls).toBe(1))
    t += 5_000                                        // … time passes; attempt 2 no longer fits
    const r = await p
    spy.mockRestore()
    expect(r).toMatchObject({ success: false, error: 'rejected 400', retriesDeferred: true })
    expect(r.deferred).toBeUndefined()
    expect(h.calls).toBe(1)
    expect(h.hooks).toEqual(['afterSend'])            // the final (definite) outcome is reported once
  })
  it('an ambiguous result is still never retried under a deadline', async () => {
    h.script = [ambiguous]
    expect(await sendTx({ deadlineAt: Date.now() + 10 * worstSes })).toMatchObject({ deliveryUnknown: true })
    expect(h.calls).toBe(1)
  })
  it('a generous deadline changes nothing (3 definite rejections → 3 calls)', async () => {
    h.script = [definite, definite, definite]
    const r = await sendTx({ deadlineAt: Date.now() + 10 * worstSes })
    expect(h.calls).toBe(3)
    expect(r.retriesDeferred).toBeUndefined()
  })
})

describe('provider adapter invariants (the classification the engine relies on)', () => {
  const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
  it('SES: a status < 500, or a network error that provably never left the machine, is DEFINITE; everything else is ambiguous', () => {
    const s = src('lib/email/ses.ts')
    expect(s).toMatch(/const definite = \(typeof fields\.httpStatusCode === 'number' && fields\.httpStatusCode < 500\) \|\| unsent/)
    expect(s).toMatch(/\.\.\.\(definite \? \{\} : \{ deliveryUnknown: true \}\)/)
    expect(s).toContain('abortSignal: AbortSignal.timeout(SES_TIMEOUT_MS)')
    expect(s).toMatch(/connect:\s+\['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL'\]/)
  })
  it('Resend: a status < 500 is definite; a 5xx, a missing status, or ANY throw (incl. the race timeout) is ambiguous', () => {
    const s = src('lib/email/resend.ts')
    expect(s).toMatch(/const definite = typeof status === 'number' && status < 500/)
    expect(s).toMatch(/console\.error\('\[resend\] send threw'[\s\S]{0,600}deliveryUnknown: true,/)
    expect(s).toContain("setTimeout(() => reject(new Error('Resend request timeout')), RESEND_TIMEOUT_MS)")
  })
  it('SES client never retries internally; hooks swallow their own errors', () => {
    expect(src('lib/email/index.ts')).toMatch(/maxAttempts: 1/)
    expect(src('lib/notifications/engine.ts')).toMatch(/console\.error\(`\[notifications\] hook "\$\{String\(name\)\}" threw \(ignored\):`/)
  })
})
