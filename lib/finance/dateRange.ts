// P2.1B · India-time (IST, UTC+05:30, no daylight saving) calendar-day ranges for the Financial Operations movement
// metrics. PURE. A range is HALF-OPEN: [from 00:00 IST, to-day + 1 00:00 IST) — an event at exactly 00:00:00 IST on the
// day after `to` is OUTSIDE, one at 23:59:59.999 IST on `to` is INSIDE. 'all' has no bounds.

export type RangePreset = 'all' | 'today' | '7d' | '30d' | 'month' | 'custom'
export const RANGE_PRESETS: readonly RangePreset[] = ['all', 'today', '7d', '30d', 'month', 'custom']

export const IST_OFFSET_MS = 330 * 60 * 1000
const DAY = 86_400_000
/** a custom range may span at most this many IST days (bounds query cost) */
export const MAX_RANGE_DAYS = 366

export interface ResolvedRange {
  preset: RangePreset
  /** inclusive start (epoch ms) — null for 'all' */
  fromMs: number | null
  /** exclusive end (epoch ms) — null for 'all' */
  toMs: number | null
  /** the IST calendar days covered, YYYY-MM-DD (inclusive) — null for 'all' */
  fromDay: string | null
  toDay: string | null
}

export type RangeResult = { ok: true; range: ResolvedRange } | { ok: false; error: string }

/** IST midnight (epoch ms) of the IST day containing `ms`. */
export function istDayStart(ms: number): number {
  return Math.floor((ms + IST_OFFSET_MS) / DAY) * DAY - IST_OFFSET_MS
}
/** YYYY-MM-DD of the IST day containing `ms`. */
export function istDay(ms: number): string {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10)
}
/** IST midnight of a YYYY-MM-DD day, or null when it is not a real date. */
export function istMidnight(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null
  const utc = Date.parse(`${day}T00:00:00.000Z`)
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) return null
  return utc - IST_OFFSET_MS
}

export function resolveRange(input: { preset: string | null | undefined; from?: string | null; to?: string | null; nowMs?: number }): RangeResult {
  const preset = (input.preset ?? 'all') as RangePreset
  if (!RANGE_PRESETS.includes(preset)) return { ok: false, error: `range must be one of ${RANGE_PRESETS.join(', ')}` }
  const nowMs = input.nowMs ?? Date.now()
  const today = istDayStart(nowMs)
  const mk = (fromMs: number, toMs: number): RangeResult => ({ ok: true, range: { preset, fromMs, toMs, fromDay: istDay(fromMs), toDay: istDay(toMs - 1) } })
  switch (preset) {
    case 'all': return { ok: true, range: { preset, fromMs: null, toMs: null, fromDay: null, toDay: null } }
    case 'today': return mk(today, today + DAY)
    case '7d': return mk(today - 6 * DAY, today + DAY)
    case '30d': return mk(today - 29 * DAY, today + DAY)
    case 'month': {
      const d = new Date(nowMs + IST_OFFSET_MS)
      const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - IST_OFFSET_MS
      const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - IST_OFFSET_MS
      return mk(start, end)
    }
    case 'custom': {
      const from = istMidnight(input.from ?? ''), to = istMidnight(input.to ?? '')
      if (from === null || to === null) return { ok: false, error: 'A custom range needs from and to dates (YYYY-MM-DD).' }
      if (from > to) return { ok: false, error: 'The range starts after it ends.' }
      if (to > today) return { ok: false, error: 'The range cannot end after today (IST).' }
      if ((to - from) / DAY + 1 > MAX_RANGE_DAYS) return { ok: false, error: `A custom range can cover at most ${MAX_RANGE_DAYS} days.` }
      return mk(from, to + DAY)
    }
  }
}
