// Phase 7.6 — closing the policy decisions and M-8, unit level:
//   L-2     refund-window changes require `wallet`; reading stays on `events`
//   INFO-4  the cancellation WhatsApp is TRANSACTIONAL (no broadcast opt-in), every other gate + STOP preserved
//   M-8     one canonical phone identity (lookup + rate key), adaptive event cap, platform-controlled IP headers only
// Real Firestore behaviour: tests/emulator/phase76Remediation.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { NextRequest } from 'next/server'

const h = vi.hoisted(() => ({ shared: [] as Array<{ scope: string; key: string; limit: number }> }))
vi.mock('@/lib/rateLimit/shared', () => ({
  consumeSharedLimit: async (o: { scope: string; key: string; limit: number }) => { h.shared.push({ scope: o.scope, key: o.key, limit: o.limit }); return { allowed: true, remaining: 1, resetAt: Date.now() + 60_000 } },
}))
vi.mock('@/lib/rateLimit/policies', () => ({
  RATE_POLICY: { ticketLookup: { route: 'ticket-lookup', limit: 10, windowMs: 60_000 } },
  checkPolicy: () => ({ limited: false, retryAfter: 1 }),
}))
vi.mock('@/lib/firebase/admin', () => {
  const q = { where: () => q, limit: () => q, get: async () => ({ empty: true, docs: [] }) }
  return { adminAuth: {}, adminDb: { collection: () => ({ ...q, doc: () => ({ get: async () => ({ exists: false, get: () => undefined }) }) }), doc: () => ({ get: async () => ({ exists: false, get: () => undefined }) }) } }
})
vi.mock('@/lib/config/resolveSecurityConfig', () => ({ getSecurityConfig: async () => ({ ticketLookupEventPhoneBasePerHour: 300, ticketLookupEventPhonePerRegistration: 0.1 }) }))
vi.mock('@/lib/tickets/generate', () => ({ signTicketToken: () => 'tok' }))

import { canonicalPhone, phoneLookupVariants, samePhone, phoneRateLimitKey, PHONE_VARIANT_CAP } from '@/lib/tickets/phoneIdentity'
import { clientKeyOf, eventPhoneCap, EVENT_PHONE_CAP_CEILING, consumeTargetLookupLimits } from '@/lib/tickets/lookupRateLimit'
import { ROLE_PERMISSIONS } from '@/lib/team/types'
import {
  DEFAULT_EVENT_CANCELLATION_WHATSAPP, parseEventCancellationWhatsApp, platformGateProblem, eventGateProblem, cancellationWhatsAppSkip,
} from '@/lib/whatsapp/eventCancellationPolicy'
import { BUSINESS_CONFIG_DEFAULTS } from '@/lib/config/businessConfig'

const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const hdrs = (o: Record<string, string>) => ({ headers: { get: (k: string) => o[k.toLowerCase()] ?? null } })

beforeEach(() => { h.shared.length = 0 })

// ═══ L-2 ═════════════════════════════════════════════════════════════════════════════════════════════════════════

describe('L-2 · refund-window changes require `wallet`', () => {
  const route = src('app/api/organizer/events/[eventId]/refund-window/route.ts')
  it('PUT authorizes with `wallet`; GET keeps `events`; the response says whether THIS caller may edit', () => {
    const get = route.slice(route.indexOf('export async function GET('), route.indexOf('export async function PUT('))
    const put = route.slice(route.indexOf('export async function PUT('))
    expect(get).toContain("authorizeEvent(req, 'events', eventId)")
    expect(get).toContain("authz.permissions.includes('wallet')")
    expect(route).toContain("const EDIT_PERMISSION = 'wallet' as const")
    expect(put).toContain('authorizeEvent(req, EDIT_PERMISSION, eventId)')
    expect(put).not.toContain("'events'")
    // calculations, limits, locking and the audit trail are untouched
    expect(put).toContain('everManuallyClosed(rec.live) || isClosedLifecycle(lifecycle)')
    expect(put).toContain("action: 'event.refund_window_set'")
    expect(put).toContain('isValidRefundWindowHours(hours)')
  })
  it('the permission architecture: owner + finance hold `wallet`; admin, manager and gate roles do not', () => {
    for (const r of ['owner', 'finance'] as const) expect(ROLE_PERMISSIONS[r], r).toContain('wallet')
    for (const r of ['admin', 'manager', 'checkin_staff', 'checkin_lead'] as const) expect(ROLE_PERMISSIONS[r], r).not.toContain('wallet')
    for (const r of ['admin', 'manager'] as const) expect(ROLE_PERMISSIONS[r], r).toContain('events')   // they can still READ
  })
  it('the settings card is read-only (with who-can-change copy) when the caller cannot edit', () => {
    const ui = src('components/dashboard/EventRefundWindowSettings.tsx')
    expect(ui).toContain('data.locked || data.canEdit === false ?')
    expect(ui).toContain("data-testid={data.locked ? 'refund-window-locked' : 'refund-window-readonly'}")
    expect(ui).toContain('Only the workspace owner or a finance team member (Event Wallet access) can change this window.')
  })
  it('the Super Admin override is unchanged: requireSuperAdmin, POST only, reason required, audit in the same transaction', () => {
    const admin = src('app/api/admin/events/[slug]/refund-window/route.ts')
    expect(admin).toContain('await requireSuperAdmin(req)')
    expect(admin).toMatch(/stageAdminAudit\(tx,/)
    expect(admin).not.toMatch(/export async function (GET|PUT|PATCH|DELETE)\(/)
  })
})

// ═══ INFO-4 ══════════════════════════════════════════════════════════════════════════════════════════════════════

describe('INFO-4 · the cancellation WhatsApp is TRANSACTIONAL', () => {
  const sender = src('lib/whatsapp/eventCancellation.ts')
  const protection = src('lib/registrations/eventCancellationProtection.ts')
  it('the decision is recorded in the policy module', () => {
    expect(src('lib/whatsapp/eventCancellationPolicy.ts')).toContain('POLICY DECISION (Phase 7.6 · INFO-4, confirmed by the product owner)')
  })
  it('a confirmed registration WITHOUT any broadcast opt-in is eligible (opt-in is not consulted)', () => {
    const reg = { eventSlug: 'ev', status: 'confirmed', paymentStatus: 'paid', attendee: { phone: '9000000002' } }
    expect(cancellationWhatsAppSkip(reg, 'ev')).toBeNull()
    expect(cancellationWhatsAppSkip({ ...reg, whatsappBroadcastConsent: { state: 'opted_out' } }, 'ev')).toBeNull()   // broadcast consent irrelevant
    expect(sender).not.toMatch(/whatsappConsentStatus|whatsappBroadcastConsent|isBroadcastRecipient|hasBroadcastConsent/)
  })
  it('STOP is enforced TWICE (before funding, immediately before the send); funding is the prepaid unit', () => {
    expect(sender.match(/await isWhatsAppNumberOptedOut\(phone\)/g)?.length).toBe(2)
    expect(sender.indexOf('isWhatsAppNumberOptedOut(phone)')).toBeLessThan(sender.indexOf('reserveWhatsAppFunding('))
    expect(sender).toContain('reserveWhatsAppFunding(')
  })
  it('every other gate is preserved: platform OFF by default, Meta approval, event + general WhatsApp switches, eligibility', () => {
    expect(DEFAULT_EVENT_CANCELLATION_WHATSAPP.enabled).toBe(false)
    expect(platformGateProblem(parseEventCancellationWhatsApp(undefined))).not.toBeNull()
    expect(platformGateProblem(parseEventCancellationWhatsApp({ enabled: true, approvalStatus: 'pending' }))).not.toBeNull()
    expect(eventGateProblem({})).toBe('event_disabled')
    expect(eventGateProblem({ whatsappCancellationEnabled: true })).toBe('event_whatsapp_disabled')
    expect(eventGateProblem({ whatsappCancellationEnabled: true, whatsappEnabled: true })).toBeNull()
    for (const [reg, why] of [
      [{ eventSlug: 'other', status: 'confirmed', attendee: { phone: '9' } }, 'other_event'],
      [{ eventSlug: 'ev', status: 'cancelled', attendee: { phone: '9' } }, 'registration_cancelled'],
      [{ eventSlug: 'ev', status: 'confirmed', paymentStatus: 'refunded', attendee: { phone: '9' } }, 'payment_refunded'],
      [{ eventSlug: 'ev', status: 'confirmed', attendee: { phone: '' } }, 'no_phone'],
    ] as const) expect(cancellationWhatsAppSkip(reg as never, 'ev')).toBe(why)
  })
  it('the cancellation EMAIL is mandatory and independent: staged first, its own write; a WhatsApp failure stages nothing', () => {
    const at = protection.indexOf('await stageEventCancelledNotice(')
    expect(at).toBeGreaterThan(0)
    expect(protection.indexOf('await stageWhatsApp(')).toBeGreaterThan(at)
    expect(protection).toMatch(/loadCancellationWhatsAppStager[\s\S]*catch \(err\)[\s\S]*return async \(\) => null/)
    expect(src('lib/notifications/attendeeEventNotices.ts')).not.toMatch(/whatsapp/i)
  })
})

// ═══ M-8 · phone identity ════════════════════════════════════════════════════════════════════════════════════════

describe('M-8 · one canonical phone identity', () => {
  it('Indian spellings resolve to ONE number', () => {
    for (const s of ['+91 90000 00002', '+919000000002', '9000000002', '919000000002', '09000000002', '+91-90000-00002', '(+91) 9000000002', '0091 90000 00002']) {
      expect(canonicalPhone(s), s).toBe('919000000002')
    }
  })
  it('different countries are NEVER merged (US vs the same 10 digits read as Indian)', () => {
    expect(canonicalPhone('+1 650 555 1234')).toBe('16505551234')
    expect(canonicalPhone('6505551234')).toBe('916505551234')
    expect(samePhone('+1 650 555 1234', '6505551234')).toBe(false)
    expect(phoneRateLimitKey('+1 650 555 1234')).not.toBe(phoneRateLimitKey('6505551234'))
    const us = phoneLookupVariants('+16505551234')
    expect(us).toEqual(expect.arrayContaining(['16505551234', '+16505551234', '+1 650 555 1234', '+1-650-555-1234', '+1 (650) 555-1234']))
    expect(us).not.toContain('6505551234')                                                // never a bare (Indian-readable) form
    for (const x of us) expect(canonicalPhone(x), x).toBe('16505551234')
    // any other country: only its exact and E.164 spellings
    expect(phoneLookupVariants('+971 50 123 4567')).toEqual(['+971 50 123 4567', '971501234567', '+971501234567'])
  })
  it('invalid / ambiguous input: no identity, no lookup variants; junk is still counted under a raw key', () => {
    for (const bad of ['', '   ', '12345', 'abc9000000002', '+91 123', '9'.repeat(20)]) {
      expect(canonicalPhone(bad), bad).toBeNull()
      expect(phoneLookupVariants(bad), bad).toEqual([])
    }
    expect(phoneRateLimitKey('12-345')).toBe('raw:12345')
    expect(samePhone('12345', '12345')).toBe(true)              // exact raw only
    expect(samePhone('12345', '1 2345')).toBe(false)
  })
  it('lookup variants cover the realistic stored formats of THIS number, within Firestore\'s 30-value `in` limit', () => {
    const v = phoneLookupVariants('9000000002')
    expect(v.length).toBeLessThanOrEqual(PHONE_VARIANT_CAP)
    for (const stored of ['+91 90000 00002', '90000 00002', '09000000002', '9000000002', '+919000000002', '919000000002', '+91-90000-00002', '900 000 0002', '+91 9000000002']) {
      expect(v, stored).toContain(stored)
      expect(samePhone(stored, '9000000002'), stored).toBe(true)
    }
    for (const x of v) expect(canonicalPhone(x), x).toBe('919000000002')       // every variant IS the same number
  })
  it('the rate-limit key is the canonical number: every spelling shares one counter', () => {
    const k = phoneRateLimitKey('9000000002')
    expect(k).toBe('e164:919000000002')
    for (const s of ['+91 90000 00002', '+919000000002', '09000000002']) expect(phoneRateLimitKey(s), s).toBe(k)
  })
})

// ═══ M-8 · adaptive event cap ════════════════════════════════════════════════════════════════════════════════════

describe('M-8 · event-wide phone-only cap', () => {
  it('defaults: base 300, 0.1 per registration, hard ceiling 5,000; junk config never means "unlimited"', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.security).toMatchObject({ ticketLookupEventPhoneBasePerHour: 300, ticketLookupEventPhonePerRegistration: 0.1 })
    expect(eventPhoneCap(300, 0.1, 0)).toBe(300)
    expect(eventPhoneCap(300, 0.1, 2_000)).toBe(300)
    expect(eventPhoneCap(300, 0.1, 20_000)).toBe(2_000)
    expect(eventPhoneCap(300, 0.1, 1_000_000)).toBe(EVENT_PHONE_CAP_CEILING)
    expect(eventPhoneCap(9_999, 1, 0)).toBe(EVENT_PHONE_CAP_CEILING)
    for (const [b, r, n] of [[undefined, undefined, undefined], ['x', -1, 'y'], [0, 5, -3], [Infinity, NaN, NaN]] as const) {
      const cap = eventPhoneCap(b, r, n)
      expect(cap).toBeGreaterThanOrEqual(10); expect(cap).toBeLessThanOrEqual(EVENT_PHONE_CAP_CEILING)
    }
  })
  it('the per-number and per-client limits are unaffected by the adaptive cap', async () => {
    await consumeTargetLookupLimits({ slug: 'ev', ticketId: '', mobile: '9000000002' }, undefined, 2_000)
    expect(h.shared).toEqual([
      { scope: 'ticket-lookup-phone-hour', key: 'ev\u0000e164:919000000002', limit: 5 },
      { scope: 'ticket-lookup-event-phone-hour', key: 'ev', limit: 2_000 },
    ])
    h.shared.length = 0
    await consumeTargetLookupLimits({ slug: 'ev', ticketId: '', mobile: '9000000002' }, undefined, 1e9)
    expect(h.shared[1].limit).toBe(EVENT_PHONE_CAP_CEILING)
  })
  it('the configuration knobs are validated and editable by the Super Admin', () => {
    const cfg = src('lib/config/businessConfig.ts')
    expect(cfg).toContain("'security.ticketLookupEventPhoneBasePerHour must be an integer in 10..5000'")
    expect(cfg).toContain("'security.ticketLookupEventPhonePerRegistration must be a number in 0..1'")
    expect(src('app/(admin)/admin/business-configuration/fields.ts')).toContain("key: 'ticketLookupEventPhoneBasePerHour'")
  })
})

// ═══ M-8 · IP trust ══════════════════════════════════════════════════════════════════════════════════════════════

describe('M-8 · only platform-controlled IP headers are trusted', () => {
  const all = { 'x-vercel-forwarded-for': '9.9.9.9', 'x-real-ip': '8.8.8.8', 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }
  it('on Vercel: x-vercel-forwarded-for, else x-forwarded-for (both written by Vercel\'s edge); x-real-ip never needed', () => {
    expect(clientKeyOf(hdrs(all), { VERCEL: '1' })).toBe('9.9.9.9')
    expect(clientKeyOf(hdrs({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2' }), { VERCEL: '1' })).toBe('1.1.1.1')
    expect(clientKeyOf(hdrs({}), { VERCEL: '1' })).toBeNull()
  })
  it('off Vercel: NO forwarding header is trusted unless the operator declares the one their proxy overwrites', () => {
    expect(clientKeyOf(hdrs(all), {})).toBeNull()                                         // all client-writable here
    expect(clientKeyOf(hdrs(all), { TRUSTED_CLIENT_IP_HEADER: 'X-Real-IP' })).toBe('8.8.8.8')
    expect(clientKeyOf(hdrs(all), { TRUSTED_CLIENT_IP_HEADER: 'bad header!' })).toBeNull()
  })
  it('route: with no trustworthy client identity the per-client layers are skipped — the per-number + event layers still apply', async () => {
    vi.stubEnv('VERCEL', '')
    vi.stubEnv('TRUSTED_CLIENT_IP_HEADER', '')
    try {
      const { POST } = await import('@/app/api/events/[slug]/tickets/lookup/route')
      const res = await POST(new NextRequest('http://x/api/events/ev/tickets/lookup', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '6.6.6.6', 'x-vercel-forwarded-for': '6.6.6.6' }, body: JSON.stringify({ mobile: '+91 90000 00002' }) }), { params: Promise.resolve({ slug: 'ev' }) })
      expect(res.status).toBe(404)
      expect(h.shared.map(s => s.scope)).toEqual(['ticket-lookup-phone-hour', 'ticket-lookup-event-phone-hour'])
      expect(h.shared.every(s => !s.key.includes('6.6.6.6'))).toBe(true)
      expect(h.shared[0].key).toBe('ev\u0000e164:919000000002')
    } finally { vi.unstubAllEnvs() }
  })
})
