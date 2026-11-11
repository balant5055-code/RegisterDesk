// F-10 · the payout-request calendar. Pure.
//
// settlements.allowWeekendSettlement (Business Configuration, default TRUE) governs whether an organizer may SUBMIT a
// payout request on a Saturday or Sunday. It never affects the settlement RELEASE (pending → available), which is the
// exact elapsed-hours rule in lib/settlements/releaseFunds.ts and runs every hour, weekends included.
//
// The weekend is the INDIA weekend (IST, UTC+05:30, no daylight saving) — the server clock is UTC (Vercel), and
// `new Date().getDay()` there called Saturday 00:00–05:29 IST a Friday and Monday 00:00–05:29 IST a Sunday.

export const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000

/** 0 = Sunday … 6 = Saturday, in IST. */
export function istWeekday(nowMs: number): number {
  return new Date(nowMs + IST_OFFSET_MS).getUTCDay()
}

export function isIstWeekend(nowMs: number): boolean {
  const d = istWeekday(nowMs)
  return d === 0 || d === 6
}
