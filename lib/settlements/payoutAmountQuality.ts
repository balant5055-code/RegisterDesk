// P2.1F correction · payout AMOUNT completeness, shared by the P2.1A totals (readPayoutTotals) and the P2.1F status
// tiles so both dashboards judge the same records the same way. READ-ONLY.
//
//   numericAmounts(q) — q restricted to records whose amountPaise is a NUMBER (a range filter: missing, null and text
//                       amounts are excluded — unlike orderBy, which keeps null and text values). count(q) vs
//                       count(numericAmounts(q)) is the "every amount usable" check; sum() skips the others silently.
//   scanWholePaise(q) — Firestore cannot filter on "whole number", so the numeric amounts are read as a projection
//                       (amountPaise only), bounded by WHOLE_PAISE_SCAN_CAP. A fractional / non-finite amount, or a
//                       scan that hit the cap (the check did not cover every record), means the total is NOT exact.

import type { Query } from 'firebase-admin/firestore'

export const WHOLE_PAISE_SCAN_CAP = 5_000

export const numericAmounts = (q: Query): Query => q.where('amountPaise', '>=', -Number.MAX_VALUE)

export interface WholePaiseScan {
  /** numeric amounts read */
  scanned: number
  /** more numeric amounts exist than were read — records past the cap are unchecked */
  capped: boolean
  /** numeric amounts that are not a whole number of paise (fractional, ±Infinity) */
  notWhole: number
}

/** READ — throws on a failed read (callers report it as failed, never as "no defect"). */
export async function scanWholePaise(q: Query, cap = WHOLE_PAISE_SCAN_CAP): Promise<WholePaiseScan> {
  const snap = await numericAmounts(q).select('amountPaise').limit(cap + 1).get()
  const docs = snap.docs.slice(0, cap)
  return { scanned: docs.length, capped: snap.size > cap, notWhole: docs.filter(d => !Number.isSafeInteger(d.get('amountPaise'))).length }
}

/** PURE — why a total is not exact, from the whole-paise scan (empty = no defect found and every record checked). */
export function wholePaiseIssues(scan: WholePaiseScan, label: string): string[] {
  const out: string[] = []
  if (scan.notWhole > 0) out.push(`${label}: ${scan.notWhole} request(s) have an amountPaise that is not a whole number of paise`)
  if (scan.capped) out.push(`${label}: the whole-paise check covered only the first ${scan.scanned} request(s) — the rest are unchecked`)
  return out
}
