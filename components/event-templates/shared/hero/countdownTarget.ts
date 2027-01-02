// countdownTarget — the ONE way an event hero turns a stored date (+ time) into a countdown target.
//
// PURE + isomorphic: no React, no Intl, no Firebase — safe from client heroes, the shared clock and
// bootless unit tests alike.
//
// WHY THIS EXISTS (RD-CD-01). The Conference and Community heroes each built their target as
//   new Date(`${date}T${time ?? '23:59:00'}`)
// Pass sales windows come from <input type="datetime-local"> and are stored as 'YYYY-MM-DDTHH:mm'
// (see components/event-templates/shared/utils/format.ts), so a sales end of "2026-08-14T23:00"
// became "2026-08-14T23:00T23:59:00" — an Invalid Date. An empty start time (startTime is optional,
// stored as '') became "2026-08-14T" — also invalid. The heroes' only guard was `diff <= 0`, which
// NaN never satisfies, so the page printed "Closes in NaN d · NaN h · NaN m · NaN s".
//
// THE RULE
//   • the date is 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' (optionally ':ss');
//   • a time inside the date wins; otherwise the separate `time` ('HH:mm' / 'HH:mm:ss'); an empty or
//     malformed `time` counts as missing; otherwise the caller's `fallbackTime` (the context default —
//     end of day for a close, start of day for a start);
//   • anything invalid, impossible (2026-02-30, 25:00) or malformed → null. Never NaN, never ±Infinity.
//
// TIMEZONE — unchanged on purpose: the value is read as the VIEWER's local wall-clock time, exactly as
// `new Date('YYYY-MM-DDTHH:mm')` always read it in these heroes and in useEventClock.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/

type Clock = { h: number; m: number; s: number }

function parseTime(value: unknown): Clock | null {
  if (typeof value !== 'string') return null
  const t = TIME_RE.exec(value.trim())
  if (!t) return null
  const h = Number(t[1]), m = Number(t[2]), s = Number(t[3] ?? 0)
  return h <= 23 && m <= 59 && s <= 59 ? { h, m, s } : null
}

/**
 * The countdown target in epoch ms, or null when there is no valid target.
 *
 * @param date         'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm[:ss]'
 * @param time         optional separate 'HH:mm[:ss]'; ignored when `date` carries its own time
 * @param fallbackTime the context default when no time is given ('23:59' for a close, '00:00' for a start)
 */
export function countdownTargetMs(date: unknown, time?: unknown, fallbackTime = '23:59'): number | null {
  if (typeof date !== 'string') return null
  const d = DATE_RE.exec(date.trim())
  if (!d) return null
  const y = Number(d[1]), mo = Number(d[2]), day = Number(d[3])

  let clock: Clock | null
  if (d[4] !== undefined) {
    clock = parseTime(`${d[4]}:${d[5]}${d[6] !== undefined ? `:${d[6]}` : ''}`)
    if (!clock) return null                       // an impossible time inside the date is not "missing"
  } else {
    clock = parseTime(time) ?? parseTime(fallbackTime)
    if (!clock) return null
  }

  const at = new Date(y, mo - 1, day, clock.h, clock.m, clock.s)
  const ms = at.getTime()
  if (!Number.isFinite(ms)) return null
  // Rejects calendar roll-over (2026-02-30 → 2 Mar, month 13 → next year) instead of accepting it.
  if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== day) return null
  return ms
}

export interface HeroCountdown { d: number; h: number; m: number; s: number; done: boolean }

/** No countdown to show: no target, an invalid one, or one that has passed. */
export const COUNTDOWN_HIDDEN: HeroCountdown = Object.freeze({ d: 0, h: 0, m: 0, s: 0, done: true }) as HeroCountdown

/** PURE — the countdown at `nowMs` for a target from countdownTargetMs. Every field is a finite integer. */
export function countdownState(targetMs: number | null, nowMs: number): HeroCountdown {
  if (targetMs === null || !Number.isFinite(targetMs) || !Number.isFinite(nowMs)) return COUNTDOWN_HIDDEN
  const diff = targetMs - nowMs
  if (!(diff > 0)) return COUNTDOWN_HIDDEN
  const ts = Math.floor(diff / 1000)
  return { d: Math.floor(ts / 86400), h: Math.floor((ts % 86400) / 3600), m: Math.floor((ts % 3600) / 60), s: ts % 60, done: false }
}
