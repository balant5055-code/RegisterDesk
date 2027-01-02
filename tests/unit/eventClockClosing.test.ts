// RD-CD-01 · useEventClock's closing-soon phase with a DATETIME sales end (unit).
//
// The shared clock (General / Sports heroes) built its close as `${salesCloseDate}T23:59:59`. For a datetime
// sales end ('YYYY-MM-DDTHH:mm') that is NaN, so "Registration closes in" could never appear. The clock is
// pinned with a fixed `now` (React's useSyncExternalStore is stubbed only in this file).

import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const h = vi.hoisted(() => ({ now: 0 }))
vi.mock('react', async orig => ({ ...(await orig<typeof import('react')>()), useSyncExternalStore: () => h.now }))

const { useEventClock } = await import('@/components/event-templates/shared/hero/useEventClock')
type Clock = ReturnType<typeof useEventClock>

const at = (y: number, mo: number, d: number, hh = 0, mm = 0) => new Date(y, mo - 1, d, hh, mm).getTime()
function clock(now: number, salesCloseDate: string | undefined, x: { startDate?: string; startTime?: string } = {}): Clock {
  h.now = now
  let out: Clock | null = null
  const Probe = () => { out = useEventClock({ startDate: x.startDate ?? '2098-07-01', startTime: x.startTime ?? '09:00', registrationOpen: true, salesCloseDate }); return null }
  renderToStaticMarkup(createElement(Probe))
  return out!
}

describe('useEventClock — closing soon', () => {
  const now = at(2098, 6, 7, 12)

  it('a datetime sales end within 3 days is "closing", counting to ITS time', () => {
    const c = clock(now, '2098-06-09T18:00')
    expect(c.phase).toBe('closing')
    expect(c.heading).toBe('Registration closes in')
    expect(c.cd).toEqual({ d: 2, h: 6, m: 0, s: 0 })
  })

  it('a date-only sales end is unchanged: closing, counting to 23:59:59 that day', () => {
    const c = clock(now, '2098-06-09')
    expect(c.phase).toBe('closing')
    expect(c.cd).toEqual({ d: 2, h: 11, m: 59, s: 59 })
  })

  it('a sales end more than 3 days away is "upcoming", counting to the start', () => {
    const c = clock(now, '2098-06-20T18:00')
    expect(c.phase).toBe('upcoming')
    expect(c.cd).toEqual({ d: 23, h: 21, m: 0, s: 0 })
  })

  it('a datetime close that already passed TODAY is not "closing 00:00:00" — it counts to the start', () => {
    const c = clock(at(2098, 6, 9, 20), '2098-06-09T18:00')
    expect(c.phase).toBe('upcoming')
    expect(c.cd!.d).toBe(21)
  })

  it('an invalid close or start never yields NaN digits', () => {
    for (const c of [clock(now, '2026-08-14T23:00T23:59:00'), clock(now, undefined, { startDate: 'bad' }), clock(now, undefined, { startTime: '' })]) {
      if (c.cd) for (const v of Object.values(c.cd)) expect(Number.isFinite(v)).toBe(true)
      expect(c.srLabel).not.toContain('NaN')
    }
    expect(clock(now, undefined, { startTime: '' }).cd).toEqual({ d: 23, h: 12, m: 0, s: 0 })   // empty start time → 00:00
  })
})
