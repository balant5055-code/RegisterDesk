// Attendee Auth · Batch E — G1 (require-sign-in events route to ATTENDEE sign-in, with a safe return path) and
// G2 (an approved contact of a live, open event may receive an attendee email code). Pure rules + the eligibility
// module with its two data dependencies mocked; real-Firestore behaviour is in
// tests/emulator/attendeeOtpEligibilityBatchE.emu.test.ts and tests/emulator/requireLoginBatchE.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const h = vi.hoisted(() => ({
  event: null as null | Record<string, unknown>,
  eventThrows: false,
  gate: {} as Record<string, { allowed: boolean; reason?: string } | 'throw'>,
  gateCalls: [] as string[],
}))
vi.mock('@/lib/firebase/firestore/events', () => ({
  getEventBySlug: async () => { if (h.eventThrows) throw new Error('firestore unavailable'); return h.event },
}))
vi.mock('@/lib/registrations/gate', () => ({
  checkRegistrationGate: async (_slug: string, passId: string) => {
    h.gateCalls.push(passId)
    const g = h.gate[passId] ?? { allowed: false, reason: 'PASS_NOT_FOUND' }
    if (g === 'throw') throw new Error('gate failed')
    return g
  },
}))
vi.mock('@/lib/attendee/auth', () => ({ requireAttendee: async () => null, verifyAttendeeSession: async () => null }))
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  safeAttendeePath, attendeeLoginHref, attendeeNextFromSearch, registerEventSlug, ATTENDEE_HOME, ATTENDEE_LOGIN,
} from '@/lib/attendee/nextPath'
import { approvedContactOtpEligible, isWellFormedEventSlug, MAX_PASSES_CHECKED } from '@/lib/attendee/approvedContactEligibility'
import { buildRegisterHref } from '@/lib/events/registerHref'

const src = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

// ─── G1 · the return path ───────────────────────────────────────────────────────────────────────────────
describe('G1 · a require-sign-in registration page is the one allowed destination outside the portal', () => {
  it.each([
    ['/events/city-run/register',                     '/events/city-run/register'],
    ['/events/city-run/register?passId=pass_ab12cd34', '/events/city-run/register?passId=pass_ab12cd34'],
    ['/events/City_Run-2027/register?passId=p1',       '/events/City_Run-2027/register?passId=p1'],
    ['/events/a/./register',                           '/events/a/register'],             // resolved, still the shape
  ])('2 · %s → %s (rebuilt from parsed parts)', (raw, expected) => {
    expect(safeAttendeePath(raw)).toBe(expected)
  })

  it.each([
    ['external absolute',            'https://evil.example/events/x/register'],
    ['protocol-relative',            '//evil.example/events/x/register'],
    ['backslash',                    '/events/x\\register'],
    ['encoded slash',                '/events/x%2Fregister'],
    ['dot-dot out of scope',         '/events/x/../../admin'],
    ['event page itself',            '/events/x'],
    ['other event sub-page',         '/events/x/download-ticket'],
    ['extra path segment',           '/events/x/register/extra'],
    ['lookalike',                    '/events/x/registerX'],
    ['bad slug characters',          '/events/x.y/register'],
    ['slug starting with dash',      '/events/-x/register'],
    ['unknown query parameter',      '/events/x/register?next=https://evil.example'],
    ['passId plus another param',    '/events/x/register?passId=p1&redirect=//evil'],
    ['duplicate passId',             '/events/x/register?passId=p1&passId=p2'],
    ['bad passId characters',        '/events/x/register?passId=p1%22onload'],
    ['fragment',                     '/events/x/register#x'],
    ['organizer login',              '/login?redirect=/events/x/register'],
    ['organizer dashboard',          '/dashboard'],
  ])('4/5 · rejected: %s', (_label, raw) => {
    expect(safeAttendeePath(raw)).toBeNull()
    expect(attendeeNextFromSearch(`?next=${encodeURIComponent(raw)}`)).toBe(ATTENDEE_HOME)
  })

  it('1/2/3 · the register page builds /attendee/login?next=<this page>, and the login page reads it back exactly', () => {
    const href = attendeeLoginHref(buildRegisterHref('city-run', 'pass_ab12cd34'))
    expect(href).toBe(`${ATTENDEE_LOGIN}?next=${encodeURIComponent('/events/city-run/register?passId=pass_ab12cd34')}`)
    const search = new URL(href, 'https://app.test').search
    expect(attendeeNextFromSearch(search)).toBe('/events/city-run/register?passId=pass_ab12cd34')
    expect(registerEventSlug(attendeeNextFromSearch(search))).toBe('city-run')
    expect(attendeeLoginHref(buildRegisterHref('city-run'))).toBe(`${ATTENDEE_LOGIN}?next=${encodeURIComponent('/events/city-run/register')}`)
  })

  it('registerEventSlug only ever answers for an allow-listed registration destination', () => {
    expect(registerEventSlug('/attendee/tickets')).toBeNull()
    expect(registerEventSlug('/events/x')).toBeNull()
    expect(registerEventSlug('https://evil.example/events/x/register')).toBeNull()
    expect(registerEventSlug(null)).toBeNull()
  })

  it('the attendee portal rules are unchanged (portal paths in, login page out)', () => {
    expect(safeAttendeePath('/attendee/tickets')).toBe('/attendee/tickets')
    expect(safeAttendeePath('/attendee/login')).toBeNull()
    expect(safeAttendeePath('/attendee/../admin')).toBeNull()
  })

  // PRODUCT RULE (2026-11-16) — supersedes the Batch E G1 gate: the register page NEVER asks anyone to sign in, and
  // neither registration route enforces a sign-in. The optional attendee login page keeps its safe return path.
  it('the register page has NO sign-in gate: no require-login prop, no session probe, no attendee/organizer login link', () => {
    const c = src('app/events/[slug]/register/RegisterClient.tsx')
    expect(c).not.toMatch(/requireLogin/)
    expect(c).not.toMatch(/attendeeSignedIn|attendeeLoginHref|isAuthenticatedSession/)
    expect(c).not.toContain("fetch('/api/attendee/me'")
    expect(c).not.toContain('/login?redirect=')
    expect(src('app/events/[slug]/register/page.tsx')).not.toMatch(/requireLogin=/)
    const login = src('app/attendee/login/page.tsx')                                   // optional sign-in still returns safely
    expect(login).toContain('const eventSlug = registerEventSlug(next)')
    expect(login).toContain('router.replace(next)')
  })

  it('neither registration route enforces sign-in or the approved-contact list (guests always allowed)', () => {
    for (const p of ['app/api/registrations/submit/route.ts', 'app/api/registrations/create-order/route.ts']) {
      const c = src(p)
      expect(c, p).not.toMatch(/requireAttendee|LOGIN_REQUIRED|regRules\?\.requireLogin/)
      expect(c, p).not.toMatch(/checkApprovedContactAccess|verifiedRegistrationEmails/)
    }
  })
})

// ─── G2 · approved-contact eligibility ──────────────────────────────────────────────────────────────────
const LISTED = 'listed.person@rd.test'
const liveEvent = (over: Record<string, unknown> = {}) => ({
  slug: 'ac-event',
  accessControl: { type: 'approved_contacts', approvedContacts: [{ email: 'Listed.Person@RD.test' }, { email: '' }] },
  pricing: { passes: [{ id: 'p1' }, { id: 'p2' }] },
  ...over,
})

describe('G2 · approvedContactOtpEligible — every condition must hold, fail closed', () => {
  beforeEach(() => { h.event = liveEvent(); h.eventThrows = false; h.gate = { p1: { allowed: true } }; h.gateCalls = [] })

  it('1/2 · a LISTED contact of an open approved-contacts event is eligible (no history needed)', async () => {
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(true)
  })

  it('3 · an UNLISTED email is not eligible — and the gate is never consulted', async () => {
    expect(await approvedContactOtpEligible('ac-event', 'stranger@rd.test')).toBe(false)
    expect(h.gateCalls).toEqual([])
  })

  it('4 · a contact REMOVED from the list (revoked) is no longer eligible', async () => {
    h.event = liveEvent({ accessControl: { type: 'approved_contacts', approvedContacts: [{ email: 'someone.else@rd.test' }] } })
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
  })

  it('an event that is NOT approved-contacts (open / invite code) never grants a code by listing', async () => {
    for (const type of ['public', 'invite_code', undefined]) {
      h.event = liveEvent({ accessControl: { type, approvedContacts: [{ email: LISTED }] } })
      expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
    }
  })

  it('5/6 · a closed / cancelled / unpublished / sold-out event (every pass refused by the gate) is not eligible', async () => {
    for (const reason of ['EVENT_CANCELLED', 'REGISTRATION_CLOSED', 'EVENT_NOT_PUBLISHED', 'PASS_SOLD_OUT', 'LICENCE_INACTIVE', 'EVENT_UNAVAILABLE']) {
      h.gate = { p1: { allowed: false, reason }, p2: { allowed: false, reason } }
      expect(await approvedContactOtpEligible('ac-event', LISTED), reason).toBe(false)
    }
  })

  it('6 · one open pass is enough (the first pass sold out, the second open)', async () => {
    h.gate = { p1: { allowed: false, reason: 'PASS_SOLD_OUT' }, p2: { allowed: true } }
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(true)
    expect(h.gateCalls).toEqual(['p1', 'p2'])
  })

  it('6 · gate reads are bounded for an event with very many passes', async () => {
    h.event = liveEvent({ pricing: { passes: Array.from({ length: 50 }, (_, i) => ({ id: `p${i}` })) } })
    h.gate = { p49: { allowed: true } }
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
    expect(h.gateCalls).toHaveLength(MAX_PASSES_CHECKED)
  })

  it('7 · a lookup failure (event read or gate) FAILS CLOSED; a missing event is not eligible', async () => {
    h.eventThrows = true
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
    h.eventThrows = false; h.gate = { p1: 'throw' }
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
    h.event = null
    expect(await approvedContactOtpEligible('ac-event', LISTED)).toBe(false)
  })

  it('a malformed slug or empty email is refused before any read', async () => {
    for (const bad of ['', '../x', 'a/b', '-x', 'a'.repeat(201), null, 42]) {
      expect(isWellFormedEventSlug(bad)).toBe(false)
      expect(await approvedContactOtpEligible(bad, LISTED)).toBe(false)
    }
    expect(await approvedContactOtpEligible('ac-event', '')).toBe(false)
    expect(h.gateCalls).toEqual([])
  })

  it('8/9 · request-otp stays generic (a malformed eventSlug is ignored, never refused) and the rule writes nothing', () => {
    const r = src('app/api/attendee/auth/request-otp/route.ts')
    expect(r).toContain('if (isWellFormedEventSlug(body.eventSlug)) eventSlug = body.eventSlug')
    expect(r).toContain('after(() => issueOtpIfEligible(normalized, ip, eventSlug))\n  return NextResponse.json({ success: true })')
    const m = src('lib/attendee/approvedContactEligibility.ts')
    expect(m).not.toMatch(/\.set\(|\.update\(|\.create\(|\.add\(|runTransaction|createUser/)
  })

  it('10 · history first: the approved-contact path is consulted only when registration / paid donation history is absent', () => {
    const i = src('lib/attendee/otpIssuance.ts')
    // (Attendee Auth Batch B nested this sign-in eligibility under `purpose === 'login'`; the rule itself is unchanged.)
    expect(i).toContain("if (purpose === 'login') {\n    const eligible = (await attendeeEmailExists(normalizedEmail))\n      || (opts.eventSlug ? await approvedContactOtpEligible(opts.eventSlug, normalizedEmail) : false)")
  })

  it('D3 · approved-contact registration counts ONLY the attendee session — a Firebase token never does', () => {
    const a = src('lib/registrations/approvedContactAccess.ts')
    const fn = a.slice(a.indexOf('export async function verifiedRegistrationEmails'))
    expect(fn).toContain('const session = await requireAttendee()')
    expect(fn).not.toMatch(/email_verified|decodedToken\?\.email/)
  })
})
