// lib/attendee/eventTiming — upcoming / ongoing / past / unscheduled in the EVENT's timezone.
import { describe, it, expect } from 'vitest'
import { classifyEventTiming, eventWindowKeys } from '@/lib/attendee/eventTiming'

const at = (iso: string) => new Date(iso)

describe('event timing — Asia/Kolkata (UTC+5:30)', () => {
  const day = { timezone: 'Asia/Kolkata', startDate: '2026-11-08', endDate: '2026-11-08' }

  it('a date-only event is ongoing through 23:59 local and past from 00:00 the next day', () => {
    expect(classifyEventTiming(day, at('2026-11-07T18:29:00Z'))).toBe('upcoming')   // 23:59 on the 7th
    expect(classifyEventTiming(day, at('2026-11-07T18:30:00Z'))).toBe('ongoing')    // 00:00 on the 8th
    expect(classifyEventTiming(day, at('2026-11-08T18:29:00Z'))).toBe('ongoing')    // 23:59 on the 8th
    expect(classifyEventTiming(day, at('2026-11-08T18:30:00Z'))).toBe('past')       // 00:00 on the 9th
  })

  it('honours start and end times to the minute', () => {
    const s = { timezone: 'Asia/Kolkata', startDate: '2026-11-10', startTime: '09:00', endDate: '2026-11-10', endTime: '17:00' }
    expect(classifyEventTiming(s, at('2026-11-10T03:29:00Z'))).toBe('upcoming')     // 08:59
    expect(classifyEventTiming(s, at('2026-11-10T03:30:00Z'))).toBe('ongoing')      // 09:00
    expect(classifyEventTiming(s, at('2026-11-10T11:30:59Z'))).toBe('ongoing')      // 17:00 (inclusive minute)
    expect(classifyEventTiming(s, at('2026-11-10T11:31:00Z'))).toBe('past')         // 17:01
  })
})

describe('event timing — America/New_York', () => {
  const day = { timezone: 'America/New_York', startDate: '2026-11-08', endDate: '2026-11-08' }

  it('uses the local day in New York (EST, UTC-5)', () => {
    expect(classifyEventTiming(day, at('2026-11-08T04:59:00Z'))).toBe('upcoming')   // 23:59 on the 7th
    expect(classifyEventTiming(day, at('2026-11-08T05:00:00Z'))).toBe('ongoing')    // 00:00 on the 8th
    expect(classifyEventTiming(day, at('2026-11-09T04:59:00Z'))).toBe('ongoing')    // 23:59 on the 8th
    expect(classifyEventTiming(day, at('2026-11-09T05:00:00Z'))).toBe('past')
  })

  it('crosses the DST change correctly (EDT, UTC-4, on 2026-03-08)', () => {
    const dst = { timezone: 'America/New_York', startDate: '2026-03-08', endDate: '2026-03-08' }
    expect(classifyEventTiming(dst, at('2026-03-09T03:59:00Z'))).toBe('ongoing')    // 23:59 EDT
    expect(classifyEventTiming(dst, at('2026-03-09T04:00:00Z'))).toBe('past')
  })

  it('the SAME instant classifies differently by event timezone', () => {
    const now = at('2026-11-08T20:00:00Z')   // 01:30 on the 9th in Kolkata; 15:00 on the 8th in New York
    expect(classifyEventTiming({ timezone: 'Asia/Kolkata',     startDate: '2026-11-08' }, now)).toBe('past')
    expect(classifyEventTiming({ timezone: 'America/New_York', startDate: '2026-11-08' }, now)).toBe('ongoing')
  })
})

describe('event timing — schedule shapes', () => {
  it('multi-day: ongoing until the end date is over', () => {
    const s = { timezone: 'UTC', startDate: '2026-12-01', endDate: '2026-12-03' }
    expect(classifyEventTiming(s, at('2026-12-02T12:00:00Z'))).toBe('ongoing')
    expect(classifyEventTiming(s, at('2026-12-03T23:59:00Z'))).toBe('ongoing')
    expect(classifyEventTiming(s, at('2026-12-04T00:00:00Z'))).toBe('past')
  })

  it('no end date: runs through the end of the start day', () => {
    const s = { timezone: 'UTC', startDate: '2026-12-01', startTime: '18:00' }
    expect(classifyEventTiming(s, at('2026-12-01T17:59:00Z'))).toBe('upcoming')
    expect(classifyEventTiming(s, at('2026-12-01T23:59:00Z'))).toBe('ongoing')
    expect(classifyEventTiming(s, at('2026-12-02T00:00:00Z'))).toBe('past')
  })

  it('only an end date: that whole day', () => {
    expect(eventWindowKeys({ endDate: '2026-12-05' })).toEqual({ start: '2026-12-05T00:00', end: '2026-12-05T23:59' })
  })

  it('an end before the start never makes an event past before it began', () => {
    const s = { timezone: 'UTC', startDate: '2026-12-10', endDate: '2026-12-01' }
    expect(classifyEventTiming(s, at('2026-12-10T10:00:00Z'))).toBe('ongoing')
  })

  it.each([
    ['null', null],
    ['empty', {}],
    ['invalid month', { startDate: '2026-13-01' }],
    ['wrong format', { startDate: '08/11/2026' }],
    ['non-string', { startDate: 20261108 }],
  ])('is unscheduled without a usable date (%s)', (_l, s) => {
    expect(classifyEventTiming(s as never, at('2026-11-08T00:00:00Z'))).toBe('unscheduled')
  })

  it('ignores a malformed time rather than guessing', () => {
    expect(eventWindowKeys({ startDate: '2026-12-01', startTime: '25:00' })).toEqual({ start: '2026-12-01T00:00', end: '2026-12-01T23:59' })
  })

  it('falls back to UTC for an empty or unknown timezone (the gate\'s own fallback)', () => {
    const s = { startDate: '2026-11-08', endDate: '2026-11-08' }
    expect(classifyEventTiming({ ...s, timezone: '' },              at('2026-11-08T23:59:00Z'))).toBe('ongoing')
    expect(classifyEventTiming({ ...s, timezone: 'Not/AZone' },     at('2026-11-09T00:00:00Z'))).toBe('past')
  })
})
