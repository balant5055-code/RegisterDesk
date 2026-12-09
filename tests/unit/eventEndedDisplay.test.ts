// F3 · Ended events — the organizer UI asks the booking gate's question.
//
// Production: "Lorem" (15 Aug 2026) and a certificate test event (ended 19 Nov 2026) are still
// lifecycle `published` — nothing auto-completes an event — so the organizer UI read "Live",
// their passes "On sale" and Settings "Live · registrations open", while the public page said
// "Event concluded" and the gate (lib/registrations/gate.ts §3) refused every booking.
//
// The fix is DISPLAY-ONLY: one pure helper (lib/events/eventTiming) with the gate's rule. The
// stored lifecycle, the listing tabs, the gate and the public page are untouched.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { eventHasEnded, isEndedAwaitingCompletion, ENDED_AWAITING_COMPLETION } from '@/lib/events/eventTiming'
import { presentEventStatus, rankEventsForDefault, type EventSummary } from '@/lib/events/eventContext'
import { passAvailability, passesSummary, type PassLike } from '@/lib/passes/passView'

const read  = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '')

// Instants, as the gate would see them. IST = UTC+5:30.
const at = (iso: string) => new Date(iso).getTime()

describe('eventHasEnded — the gate\'s rule', () => {
  it('no end date never ends (the gate has no start-date fallback)', () => {
    expect(eventHasEnded({ endDate: null }, at('2030-01-01T00:00:00Z'))).toBe(false)
    expect(eventHasEnded({}, at('2030-01-01T00:00:00Z'))).toBe(false)
    expect(eventHasEnded({ endDate: 'not-a-date' }, at('2030-01-01T00:00:00Z'))).toBe(false)
  })

  it('a date-only end runs to the end of that day, in the event timezone', () => {
    const e = { endDate: '2026-08-15', timezone: 'Asia/Kolkata' }
    expect(eventHasEnded(e, at('2026-08-15T18:00:00Z'))).toBe(false)   // 23:30 IST on the 15th
    expect(eventHasEnded(e, at('2026-08-15T18:31:00Z'))).toBe(true)    // 00:01 IST on the 16th
  })

  it('date-only ends are NOT "ended" for their whole last day (the old UTC-midnight bug)', () => {
    const e = { endDate: '2026-08-15', timezone: 'Asia/Kolkata' }
    expect(eventHasEnded(e, at('2026-08-15T03:30:00Z'))).toBe(false)   // 09:00 IST, last day
  })

  it('with an end time, the event ends at that time on the last day', () => {
    const e = { endDate: '2026-11-19', endTime: '18:00', timezone: 'Asia/Kolkata' }
    expect(eventHasEnded(e, at('2026-11-19T12:29:00Z'))).toBe(false)   // 17:59 IST
    expect(eventHasEnded(e, at('2026-11-19T12:30:00Z'))).toBe(true)    // 18:00 IST
    expect(eventHasEnded(e, at('2026-11-18T23:00:00Z'))).toBe(false)   // day before
  })

  it('an absent or unknown timezone falls back to UTC, like the gate', () => {
    expect(eventHasEnded({ endDate: '2026-08-15' }, at('2026-08-15T23:59:00Z'))).toBe(false)
    expect(eventHasEnded({ endDate: '2026-08-15' }, at('2026-08-16T00:00:00Z'))).toBe(true)
    expect(eventHasEnded({ endDate: '2026-08-15', timezone: 'Not/AZone' }, at('2026-08-16T00:00:00Z'))).toBe(true)
  })

  it('only running lifecycles can be "ended, awaiting completion"', () => {
    const e = { endDate: '2026-08-15', timezone: 'Asia/Kolkata' }
    const later = at('2026-12-09T06:00:00Z')
    expect(isEndedAwaitingCompletion('published', e, later)).toBe(true)
    expect(isEndedAwaitingCompletion('registration_closed', e, later)).toBe(true)
    for (const ls of ['completed', 'cancelled', 'archived', 'draft', 'unpublished', null]) {
      expect(isEndedAwaitingCompletion(ls, e, later)).toBe(false)
    }
  })

  it('uses the same timezone primitives as the gate, and the gate itself is untouched', () => {
    const helper = strip(read('lib/events/eventTiming.ts'))
    expect(helper).toMatch(/from '@\/lib\/registrations\/salesWindow'/)
    const gate = read('lib/registrations/gate.ts')
    expect(gate).toMatch(/if \(schedule\?\.endDate && today > schedule\.endDate\)/)
    expect(gate).not.toContain('eventTiming')
  })
})

function summary(over: Partial<EventSummary> = {}): EventSummary {
  return {
    draftId: 'd1', name: 'Lorem', slug: 'lorem', status: 'published', lifecycleStatus: 'published',
    startDate: '2026-08-15', endDate: '2026-08-15', endTime: null, timezone: 'Asia/Kolkata',
    totalRegistrations: 2, totalCapacity: 200, updatedAt: '2026-08-01T00:00:00Z',
    ...over,
  }
}
const DEC_9 = at('2026-12-09T06:00:00Z')

describe('organizer status labels', () => {
  it('a published event past its end reads "Ended · awaiting completion", not "Live"', () => {
    const s = presentEventStatus(summary(), DEC_9)
    expect(s.label).toBe(ENDED_AWAITING_COMPLETION)
    expect(s.label).not.toBe('Live')
  })

  it('a running event is still Live, an upcoming one still Upcoming', () => {
    expect(presentEventStatus(summary({ startDate: '2026-12-01', endDate: '2026-12-20' }), DEC_9).label).toBe('Live')
    expect(presentEventStatus(summary({ startDate: '2027-01-10', endDate: '2027-01-11' }), DEC_9).label).toBe('Upcoming')
  })

  it('registration_closed past its end also reads ended', () => {
    expect(presentEventStatus(summary({ lifecycleStatus: 'registration_closed' }), DEC_9).label).toBe(ENDED_AWAITING_COMPLETION)
  })

  it('callers that pass no end date (the live dashboard route) are unchanged', () => {
    expect(presentEventStatus(summary({ endDate: null }), DEC_9).label).toBe('Live')
  })

  it('completed / cancelled / archived keep their own words', () => {
    expect(presentEventStatus(summary({ lifecycleStatus: 'completed' }), DEC_9).label).toBe('Completed')
    expect(presentEventStatus(summary({ lifecycleStatus: 'cancelled' }), DEC_9).label).toBe('Cancelled')
  })
})

describe('default-event ranking', () => {
  it('an event on its last day still ranks as live now (not finished at UTC midnight)', () => {
    const today   = summary({ draftId: 'today', startDate: '2026-12-08', endDate: '2026-12-09' })
    const upcoming = summary({ draftId: 'next', startDate: '2026-12-20', endDate: '2026-12-21' })
    expect(rankEventsForDefault([upcoming, today], DEC_9)[0].draftId).toBe('today')
  })
  it('an ended event no longer outranks an upcoming one', () => {
    const ended    = summary({ draftId: 'ended' })
    const upcoming = summary({ draftId: 'next', startDate: '2026-12-20', endDate: '2026-12-21' })
    expect(rankEventsForDefault([ended, upcoming], DEC_9)[0].draftId).toBe('next')
  })
})

function pass(over: Partial<PassLike> = {}): PassLike {
  return { price: 500, unlimited: true, capacity: null, sold: 2, status: 'active',
    salesStartDate: null, salesEndDate: null, visibility: 'public', ...over }
}

describe('passes of an ended event', () => {
  it('are Not selling, with the reason stated', () => {
    const v = passAvailability(pass(), DEC_9, false, 'published', true)
    expect(v.kind).toBe('event-closed')
    expect(v.label).toBe('Not selling')
    expect(v.detail).toMatch(/has ended/)
  })
  it('are not counted as selling now', () => {
    expect(passesSummary([pass(), pass()], DEC_9, false, 'published', true).onSale).toBe(0)
    expect(passesSummary([pass(), pass()], DEC_9, false, 'published', false).onSale).toBe(2)
  })
  it('omitting the flag keeps the old behaviour (the public JSON-LD caller)', () => {
    expect(passAvailability(pass(), DEC_9, false, 'published').kind).toBe('on-sale')
  })
})

describe('surfaces use the helper', () => {
  it('Passes tab, Settings, the header resolver and check-in all ask eventTiming', () => {
    expect(strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/PassesTab.tsx'))).toMatch(/eventHasEnded\(event, now\)/)
    expect(strip(read('app/(dashboard)/dashboard/events/[eventId]/tabs/SettingsTab.tsx'))).toMatch(/isEndedAwaitingCompletion\(event\.lifecycleStatus, event, now\)/)
    expect(strip(read('lib/events/eventOverview.ts'))).toMatch(/isEndedAwaitingCompletion\(ls, event, now\)/)
    expect(strip(read('app/(dashboard)/dashboard/check-in/page.tsx'))).toMatch(/eventHasEnded\(event,/)
  })
  it('the events-list payload carries endTime and timezone', () => {
    const route = strip(read('app/api/organizer/events/route.ts'))
    expect(route).toMatch(/endTime:\s+typeof sched\.endTime/)
    expect(route).toMatch(/timezone:\s+typeof sched\.timezone/)
  })
  it('the stored lifecycle is never written by these surfaces', () => {
    const helper = strip(read('lib/events/eventTiming.ts'))
    expect(helper).not.toMatch(/firebase|adminDb|fetch\(/)
  })
})
