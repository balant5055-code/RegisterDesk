// Team Registration 2.0 · final-audit B2 follow-up — the registration SUCCESS page and its "View full ticket" link.
//
// A member-model booking's success page shows the same full ticket set as /tickets/{id} (admitting QR, code, PDF,
// receipt), so it is gated by the same rule; the token reaches it from the registering browser's own registration
// answer. Pure rules and source contracts here; the real routes and pages are exercised on the emulator
// (tests/emulator/teamMembersFoundation.emu.test.ts, tests/emulator/teamCapacityPricing.emu.test.ts).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const rec = vi.hoisted(() => ({ doc: null as Record<string, unknown> | null, throws: false, reads: [] as string[] }))
vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: (c: string) => ({
      doc: (id: string) => ({
        get: async () => {
          rec.reads.push(`${c}/${id}`)
          if (rec.throws) throw new Error('read failed')
          return { exists: rec.doc !== null, data: () => rec.doc }
        },
      }),
    }),
  },
}))

import { bookingTokenForHolder, successTicketPageHref, bookingTokenForRegistration, bookingAccessAllowed } from '@/lib/tickets/bookingAccess'
import { signTicketToken, verifyTicketToken } from '@/lib/tickets/generate'
import { registrationSuccessHref } from '@/lib/registrations/successHref'
import { classifyVerifyOutcome } from '@/lib/registrations/paymentVerification'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const TEAM = { memberModel: 'v2' }

beforeEach(() => { rec.doc = null; rec.throws = false; rec.reads = [] })

describe('the holder token and the success-page link', () => {
  it('a member-model booking gets a token valid for THAT booking only; every other booking gets none', () => {
    const t = bookingTokenForHolder('r1', TEAM)!
    expect(verifyTicketToken('r1', t)).toBe(true)
    expect(verifyTicketToken('r2', t)).toBe(false)
    expect(bookingAccessAllowed('r1', TEAM, t)).toBe(true)
    for (const reg of [{}, { memberModel: undefined }, { memberModel: 'v1' }, null, undefined]) {
      expect(bookingTokenForHolder('r1', reg as never), JSON.stringify(reg)).toBeNull()
    }
  })
  it('"View full ticket": tokened for a team booking; byte-for-byte the old link for an individual', () => {
    expect(successTicketPageHref('r1', {})).toBe('/tickets/r1?success=1')
    expect(successTicketPageHref('r1', TEAM)).toBe(`/tickets/r1?token=${encodeURIComponent(signTicketToken('r1'))}&success=1`)
  })
  it('the server lookup returns the token only for a member-model booking, and fails CLOSED', async () => {
    rec.doc = TEAM
    expect(verifyTicketToken('r1', (await bookingTokenForRegistration('r1'))!)).toBe(true)
    expect(rec.reads).toEqual(['registrations/r1'])
    rec.doc = { status: 'confirmed' }
    expect(await bookingTokenForRegistration('r1')).toBeNull()
    rec.doc = null
    expect(await bookingTokenForRegistration('r1')).toBeNull()
    rec.doc = TEAM; rec.throws = true
    expect(await bookingTokenForRegistration('r1')).toBeNull()
    rec.reads = []
    for (const bad of ['', null, undefined]) expect(await bookingTokenForRegistration(bad)).toBeNull()
    expect(rec.reads).toEqual([])                                      // nothing read without an id
  })
})

describe('the browser side', () => {
  it('the success URL carries the token only when the server issued one; an individual URL is unchanged', () => {
    expect(registrationSuccessHref('ev', 'r1')).toBe('/events/ev/register/success?fresh=1&id=r1')
    expect(registrationSuccessHref('ev', 'r1', null)).toBe('/events/ev/register/success?fresh=1&id=r1')
    expect(registrationSuccessHref('ev', 'r1', '')).toBe('/events/ev/register/success?fresh=1&id=r1')
    expect(registrationSuccessHref('ev', 'r1', 'a+b/c=')).toBe('/events/ev/register/success?fresh=1&id=r1&token=a%2Bb%2Fc%3D')
  })
  it('verify-payment: a confirmed outcome passes the token through; without one it is exactly as before', () => {
    expect(classifyVerifyOutcome({ status: 200, body: { success: true, registrationId: 'r1' } })).toEqual({ kind: 'confirmed', registrationId: 'r1' })
    expect(classifyVerifyOutcome({ status: 200, body: { success: true, registrationId: 'r1', bookingToken: 'tok' } }))
      .toEqual({ kind: 'confirmed', registrationId: 'r1', bookingToken: 'tok' })
  })
  it('every success redirect goes through registrationSuccessHref with the server-issued token', () => {
    const rc = src('app/events/[slug]/register/RegisterClient.tsx')
    expect(rc).not.toContain('/register/success?fresh=1&id=')
    expect(rc.match(/router\.push\(registrationSuccessHref\(eventSlug, (outcome|json|orderJson)\.registrationId, \1\.bookingToken\)\)/g)).toHaveLength(5)
  })
})

describe('source contracts', () => {
  it('the success page gates a member-model booking BEFORE any QR, PDF token or receipt is built', () => {
    const page = src('app/events/[slug]/register/success/page.tsx')
    const gate = page.indexOf('if (!bookingAccessAllowed(id, registration as { memberModel?: unknown }, token)) {')
    expect(gate).toBeGreaterThan(0)
    for (const later of ['QRCode.toString(', 'signTicketToken(id)', 'signReceiptToken(id)']) expect(page.indexOf(later), later).toBeGreaterThan(gate)
    expect(page).toContain('return <LockedTeamSuccess ')
    expect(page).toContain('ticketPageUrl={successTicketPageHref(id, registration as { memberModel?: unknown })}')
    // The locked page names nobody and mints nothing: its ONLY input is the event name, the only value it renders.
    const locked = page.slice(page.indexOf('function LockedTeamSuccess'))
    expect(locked).toMatch(/^function LockedTeamSuccess\(\{ eventName \}: \{ eventName: string \}\)/)
    const rendered = [...locked.matchAll(/\{([A-Za-z_][\w.]*)\}/g)].map(m => m[1])
    expect(new Set(rendered)).toEqual(new Set(['eventName']))
    for (const leak of ['ticketCode', 'qrSvg', 'signTicketToken', 'signReceiptToken', 'registration.', 'attendee.']) expect(locked).not.toContain(leak)
    // …and the page passes it nothing else.
    expect(page).toMatch(/return <LockedTeamSuccess eventName=\{[^}]*registration\.eventName[^}]*\} \/>/)
    expect(src('app/events/[slug]/register/success/SuccessClient.tsx')).toContain('href={ticketPageUrl}')
  })
  it('each registration API returns bookingToken only alongside its own registration id, and only when one exists', () => {
    for (const [f, n] of [
      ['app/api/registrations/submit/route.ts', 3],
      ['app/api/registrations/verify-payment/route.ts', 1],
      ['app/api/registrations/payment-status/route.ts', 1],
      ['app/api/registrations/create-order/route.ts', 1],
    ] as const) {
      const s = src(f)
      expect(s, f).toContain("import { bookingTokenForRegistration } from '@/lib/tickets/bookingAccess'")
      expect(s.match(/await bookingTokenForRegistration\(/g), f).toHaveLength(n)
      expect(s.match(/\.\.\.\(bookingToken \? \{ bookingToken \} : \{\}\)/g), f).toHaveLength(n)
    }
  })
})
