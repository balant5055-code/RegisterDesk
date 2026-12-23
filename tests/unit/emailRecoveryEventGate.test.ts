// EMAIL-DELIV-1 — the Super Admin recovery workflow never resends a ticket for an event that is over.
// lib/email-recovery/eventGate eventResendRefusal, at a FIXED clock: 2026-12-23 12:00 in India (06:30 UTC).
//   upcoming / ongoing → allowed; ended (date, or the end time today), completed, cancelled, archived, not live, missing,
//   no date → refused. The rule is used ONLY by the recovery workflow — the normal send path never imports it.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { eventResendRefusal } from '@/lib/email-recovery/eventGate'

const NOW = Date.parse('2026-12-23T06:30:00.000Z')           // 12:00 IST
const IST = 'Asia/Kolkata'
const ev = (schedule: Record<string, string>, over: Record<string, unknown> = {}) =>
  ({ lifecycleStatus: 'published', eventDetails: { schedule: { timezone: IST, ...schedule } }, ...over })
const reason = (e: Record<string, unknown> | null) => eventResendRefusal(e, NOW)?.reason ?? null

describe('allowed: upcoming and ongoing', () => {
  it('upcoming (starts tomorrow)', () => expect(reason(ev({ startDate: '2026-12-24', endDate: '2026-12-24' }))).toBeNull())
  it('upcoming, start date only', () => expect(reason(ev({ startDate: '2027-01-10' }))).toBeNull())
  it('ongoing multi-day event (started yesterday, ends tomorrow)', () => expect(reason(ev({ startDate: '2026-12-22', endDate: '2026-12-24' }))).toBeNull())
  it('ongoing today, before its end time', () => expect(reason(ev({ startDate: '2026-12-23', endDate: '2026-12-23', endTime: '18:00' }))).toBeNull())
  it('ongoing today, date-only end (runs the whole day)', () => expect(reason(ev({ startDate: '2026-12-23', endDate: '2026-12-23' }))).toBeNull())
  it('single-day event today with only a start date', () => expect(reason(ev({ startDate: '2026-12-23', startTime: '09:00' }))).toBeNull())
  it('registration closed but the event is still ahead', () => expect(reason(ev({ endDate: '2026-12-30' }, { lifecycleStatus: 'registration_closed' }))).toBeNull())
  it('a legacy event with no lifecycle but status published', () => expect(reason({ status: 'published', eventDetails: { schedule: { endDate: '2027-02-01' } } })).toBeNull())
})

describe('refused: the event is over or not live', () => {
  it('ended — end date in the past', () => expect(reason(ev({ startDate: '2026-12-20', endDate: '2026-12-21' }))).toBe('event_ended'))
  it('ended — today, after its end time', () => expect(reason(ev({ startDate: '2026-12-23', endDate: '2026-12-23', endTime: '11:00' }))).toBe('event_ended'))
  it('ended — single-day event yesterday, start date only', () => expect(reason(ev({ startDate: '2026-12-22' }))).toBe('event_ended'))
  it("ended in the EVENT's timezone (still 22 Dec in Los Angeles is NOT ended; 22 Dec in Tokyo is)", () => {
    expect(reason(ev({ endDate: '2026-12-22', timezone: 'America/Los_Angeles' }))).toBeNull()          // 22:30 on 22 Dec there
    expect(reason(ev({ endDate: '2026-12-22', timezone: 'Asia/Tokyo' }))).toBe('event_ended')
  })
  it('completed, even with a future date', () => expect(reason(ev({ endDate: '2027-01-01' }, { lifecycleStatus: 'completed' }))).toBe('event_completed'))
  it('cancelled (lifecycle), even with a future date', () => expect(reason(ev({ endDate: '2027-01-01' }, { lifecycleStatus: 'cancelled' }))).toBe('event_cancelled'))
  it('cancelled (cancelledAt on a published record)', () => expect(reason(ev({ endDate: '2027-01-01' }, { cancelledAt: new Date() }))).toBe('event_cancelled'))
  it('archived', () => expect(reason(ev({ endDate: '2027-01-01' }, { lifecycleStatus: 'archived' }))).toBe('event_archived'))
  for (const l of ['draft', 'pending_review', 'changes_requested', 'unpublished', '']) {
    it(`not live: "${l || 'no lifecycle'}"`, () => expect(reason(ev({ endDate: '2027-01-01' }, { lifecycleStatus: l, status: 'draft' }))).toBe('event_not_live'))
  }
  it('the event no longer exists', () => expect(reason(null)).toBe('event_missing'))
  it('no date at all — cannot be shown to be upcoming', () => expect(reason(ev({}))).toBe('event_dates_unknown'))
  it('every refusal carries a message', () => {
    expect(eventResendRefusal(ev({ endDate: '2026-12-01' }), NOW)?.message).toMatch(/ended/)
  })
})

describe('scope: the normal email path is untouched', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap(n => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === 'node_modules' ? [] : files(p)) : /\.tsx?$/.test(n) ? [p.replace(/\\/g, '/')] : []
  })
  it('only the recovery service imports the event gate', () => {
    const users = ['lib', 'app'].flatMap(files).filter(f => f !== 'lib/email-recovery/eventGate.ts' && (readFileSync(f, 'utf8').includes('email-recovery/eventGate') || (f.startsWith('lib/email-recovery/') && readFileSync(f, 'utf8').includes("from './eventGate'"))))
    expect(users).toEqual(['lib/email-recovery/server.ts'])
  })
  it('the recovery service checks the event BEFORE the SES lookup, the claim and any send — dry runs included', () => {
    const s = readFileSync('lib/email-recovery/server.ts', 'utf8').replace(/\r\n/g, '\n')
    const at = (x: string) => { const i = s.indexOf(x); expect(i, x).toBeGreaterThan(0); return i }
    const gate = at("if (closed) return finish(res('event_closed', closed.message), null)")
    expect(gate).toBeLessThan(at('const ses = await sesLookup(email)'))
    expect(gate).toBeLessThan(at("if (dryRun) return res('eligible'"))
    expect(gate).toBeLessThan(at('claimed = await adminDb.runTransaction'))
    expect(gate).toBeLessThan(at('await deliverAttendeeNow(rearm.id)'))
    // SES verification stays mandatory: an unknown answer is refused
    expect(s).toContain("if (ses.state === 'unknown') return finish(res('ses_unverified'")
  })
})
