// RD-CD-01 · the hero countdown target — "Closes in NaN d · NaN h · NaN m · NaN s" (unit).
//
// The Conference and Community heroes concatenated a stored date with a time into a Date string. A datetime
// pass sales end ('YYYY-MM-DDTHH:mm', how the pass editor stores it) or an empty start time made that an
// Invalid Date, and the countdown printed NaN. These tests pin the shared parser, the pure countdown state,
// the REAL hook's first paint (no zero flash) and a source guard against the concatenation coming back.
// Template rendering at a fixed clock is in heroCountdownRender.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { countdownTargetMs, countdownState, COUNTDOWN_HIDDEN } from '@/components/event-templates/shared/hero/countdownTarget'
import { useHeroCountdown } from '@/components/event-templates/shared/hero/useHeroCountdown'
import { ConferenceHero } from '@/components/event-templates/conference/ConferenceHero'
import { CommunityHero } from '@/components/event-templates/community/CommunityHero'

const local = (y: number, mo: number, d: number, h = 0, m = 0, s = 0) => new Date(y, mo - 1, d, h, m, s).getTime()
const finiteOrNull = (v: number | null) => v === null || Number.isFinite(v)

describe('countdownTargetMs — a stored date (+ time) → a target instant, or null', () => {
  it('date-only uses the separate time, else the context default', () => {
    expect(countdownTargetMs('2099-03-01', '09:30')).toBe(local(2099, 3, 1, 9, 30))
    expect(countdownTargetMs('2099-03-01', '09:30:15')).toBe(local(2099, 3, 1, 9, 30, 15))
    expect(countdownTargetMs('2099-03-01')).toBe(local(2099, 3, 1, 23, 59))                 // default: end of day
    expect(countdownTargetMs('2099-03-01', undefined, '00:00')).toBe(local(2099, 3, 1))     // a start's default
    expect(countdownTargetMs('2099-03-01', undefined, '23:59:59')).toBe(local(2099, 3, 1, 23, 59, 59))
  })

  it('a datetime value keeps ITS OWN time — the separate time is ignored (the live NaN case)', () => {
    expect(countdownTargetMs('2026-08-14T23:00')).toBe(local(2026, 8, 14, 23))
    expect(countdownTargetMs('2026-08-14T23:00', '09:00')).toBe(local(2026, 8, 14, 23))
    expect(countdownTargetMs('2026-08-14T23:00:30')).toBe(local(2026, 8, 14, 23, 0, 30))
    expect(countdownTargetMs('  2026-08-14T23:00  ')).toBe(local(2026, 8, 14, 23))
  })

  it('an empty or malformed separate time counts as missing (the empty-startTime NaN case)', () => {
    expect(countdownTargetMs('2099-03-01', '', '00:00')).toBe(local(2099, 3, 1))
    expect(countdownTargetMs('2099-03-01', '   ')).toBe(local(2099, 3, 1, 23, 59))
    expect(countdownTargetMs('2099-03-01', '9am', '00:00')).toBe(local(2099, 3, 1))
    expect(countdownTargetMs('2099-03-01', '25:00', '00:00')).toBe(local(2099, 3, 1))
  })

  it('null, undefined, non-strings and malformed dates → null', () => {
    for (const v of [null, undefined, '', '   ', 42, {}, [], 'tomorrow', '2099/03/01', '01-03-2099', '2099-3-1',
      '2026-08-14T23:00T23:59:00', '2026-08-14T', '2026-08-14 23:00', '2026-08-14T23', '2026-08-14T23:00Z', '2026-08-14T23:00+05:30']) {
      expect(countdownTargetMs(v as never), String(v)).toBeNull()
    }
  })

  it('impossible calendar values → null, never rolled over', () => {
    for (const v of ['2026-02-30', '2027-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-08-14T24:00', '2026-08-14T23:60', '2026-08-14T23:00:60']) {
      expect(countdownTargetMs(v), v).toBeNull()
    }
    expect(countdownTargetMs('2028-02-29')).toBe(local(2028, 2, 29, 23, 59))                 // a real leap day
    expect(countdownTargetMs('2099-03-01', undefined, 'bogus')).toBeNull()                  // no usable time at all
  })

  it('past dates are still valid targets (the STATE hides them)', () => {
    expect(countdownTargetMs('2020-01-01T10:00')).toBe(local(2020, 1, 1, 10))
  })

  it('is always a finite number or null — never NaN or ±Infinity', () => {
    const dates = [undefined, null, '', 'x', '2026-08-14', '2026-08-14T23:00', '2026-02-30', '9999-12-31', '0000-01-01', '2026-08-14T23:00T23:59:00']
    const times = [undefined, '', '09:00', '99:99', 'x']
    for (const d of dates) for (const t of times) for (const f of ['23:59', '00:00', 'bad']) {
      expect(finiteOrNull(countdownTargetMs(d as never, t, f)), `${d} ${t} ${f}`).toBe(true)
    }
  })
})

describe('countdownState — the digits at a moment', () => {
  const now = local(2098, 6, 7, 12)

  it('counts down to a future target in whole d / h / m / s', () => {
    expect(countdownState(local(2098, 6, 10, 18, 5, 9), now)).toEqual({ d: 3, h: 6, m: 5, s: 9, done: false })
    expect(countdownState(now + 1500, now)).toEqual({ d: 0, h: 0, m: 0, s: 1, done: false })
  })

  it('a missing, invalid, reached or passed target is HIDDEN', () => {
    expect(countdownState(null, now)).toEqual(COUNTDOWN_HIDDEN)
    expect(countdownState(NaN, now)).toEqual(COUNTDOWN_HIDDEN)
    expect(countdownState(Infinity, now)).toEqual(COUNTDOWN_HIDDEN)
    expect(countdownState(now, now)).toEqual(COUNTDOWN_HIDDEN)
    expect(countdownState(local(2098, 6, 1), now)).toEqual(COUNTDOWN_HIDDEN)
    expect(countdownState(local(2099, 1, 1), NaN)).toEqual(COUNTDOWN_HIDDEN)
    expect(COUNTDOWN_HIDDEN.done).toBe(true)
  })

  it('every field is always a finite integer', () => {
    for (const t of [null, NaN, -Infinity, Infinity, 0, now - 1, now + 1, now + 987_654_321_000]) {
      const s = countdownState(t, now)
      for (const v of [s.d, s.h, s.m, s.s]) expect(Number.isInteger(v), `${t}`).toBe(true)
    }
  })
})

describe('the REAL hook: hidden until its first tick — no zeros, no NaN on first paint', () => {
  it('useHeroCountdown starts hidden, whatever the target', () => {
    const seen: unknown[] = []
    const Probe = ({ date, time }: { date: string; time?: string }) => { seen.push(useHeroCountdown(date, time)); return null }
    for (const date of ['2099-03-01', '2099-03-01T10:00', '2026-08-14T23:00T23:59:00', '']) renderToStaticMarkup(createElement(Probe, { date }))
    expect(seen).toEqual([COUNTDOWN_HIDDEN, COUNTDOWN_HIDDEN, COUNTDOWN_HIDDEN, COUNTDOWN_HIDDEN])
  })

  it('the Conference and Community heroes paint no countdown strip before the first tick', () => {
    const passes = [{ id: 'p', name: 'Delegate', description: '', price: 0, quantity: 10, unlimited: false, salesEndDate: '2099-02-20T18:00' }]
    const conf = renderToStaticMarkup(createElement(ConferenceHero, {
      title: 'Summit', tagline: '', bannerUrl: '', startDate: '2099-03-01', startTime: '', endDate: '2099-03-01', slug: 's',
      venueName: 'Hall', venueType: 'physical', registrationOpen: true, isFreeEvent: true,
      passes, speakers: [], agenda: [], tracks: [], totalAttendees: 0, showAttendeeCount: false,
    }))
    const comm = renderToStaticMarkup(createElement(CommunityHero, {
      title: 'Meet', tagline: '', bannerUrl: '', startDate: '2099-03-01', startTime: '', venueName: 'Hall', venueType: 'physical',
      registrationOpen: true, isFreeEvent: true, passes, totalAttendees: 0, showAttendeeCount: false,
    }))
    for (const html of [conf, comm]) {
      expect(html).not.toMatch(/Closes in|Starts in/)
      expect(html).not.toContain('NaN')
    }
  })
})

describe('source guard — no template builds a countdown Date by concatenating date and time', () => {
  const ROOT = 'components/event-templates'
  const walk = (d: string, out: string[] = []): string[] => {
    for (const n of readdirSync(join(process.cwd(), d))) {
      const p = `${d}/${n}`
      if (statSync(join(process.cwd(), p)).isDirectory()) walk(p, out)
      else if (/\.(ts|tsx)$/.test(n)) out.push(p)
    }
    return out
  }
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

  it('no `new Date(`${date}T${…}`)` anywhere in the event templates', () => {
    const hits = walk(ROOT).filter(f => /new Date\(\s*`[^`]*\$\{[^}]+\}T/.test(code(readFileSync(f, 'utf8'))))
    expect(hits).toEqual([])
  })

  it('both heroes use the shared hook; neither keeps a local countdown', () => {
    for (const f of [`${ROOT}/conference/ConferenceHero.tsx`, `${ROOT}/community/CommunityHero.tsx`]) {
      const s = code(readFileSync(f, 'utf8'))
      expect(s, f).toContain("import { useHeroCountdown } from '@/components/event-templates/shared/hero/useHeroCountdown'")
      expect(s, f).not.toMatch(/function useCountdown/)
    }
    const clock = code(readFileSync(`${ROOT}/shared/hero/useEventClock.ts`, 'utf8'))
    expect(clock).toContain("import { countdownTargetMs } from './countdownTarget'")
  })
})
