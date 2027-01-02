'use client'

// useHeroCountdown — the ticking countdown the Conference and Community heroes share (RD-CD-01).
//
// Replaces two identical local `useCountdown` copies that concatenated date + time into a Date string
// (see countdownTarget.ts for why that produced NaN). Behaviour kept from them: first tick from a
// timer callback, then once a second. Changed only where it was broken:
//   • the target comes from countdownTargetMs — an invalid / missing target is HIDDEN, never NaN;
//   • the initial state is HIDDEN (done) rather than 0·0·0·0 "running", so the strip no longer paints
//     zeros on the server and first client frame before the first real tick.

import { useEffect, useState } from 'react'
import { countdownState, countdownTargetMs, COUNTDOWN_HIDDEN, type HeroCountdown } from './countdownTarget'

export function useHeroCountdown(date: string | null | undefined, time?: string, fallbackTime = '23:59'): HeroCountdown {
  const [state, set] = useState<HeroCountdown>(COUNTDOWN_HIDDEN)
  useEffect(() => {
    const target = countdownTargetMs(date, time, fallbackTime)
    const tick = () => set(countdownState(target, Date.now()))
    // First tick from a timer callback (not synchronously in the effect), then every second.
    const first = setTimeout(tick, 0)
    const id    = target === null ? undefined : setInterval(tick, 1000)
    return () => { clearTimeout(first); if (id !== undefined) clearInterval(id) }
  }, [date, time, fallbackTime])
  return state
}
