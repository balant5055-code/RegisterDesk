// GET /api/admin/finance/release-preview
//
// Returns the count and total paise of platform transactions eligible for the
// T+2 release engine, and the timestamp of the most recent release run.
// No writes are performed — read-only preview.
//
// F-01 follow-up — of the rows the query matches, those the job would hold for approval or integrity review
// (same evidence, same rule: lib/settlements/releaseEligibilityRead.ts) are reported as `withheld`, not eligible.
//
// F-10 — rows held by an open payment dispute (F-09 disputeHolds — their releaseStatus stays 'pending', so the query
// matches them) are NOT eligible: the release job refuses them. They are reported as `withheld.disputeHeld`.
// `scheduledRun` is the last HOURLY release run (operationsMetrics/release-funds.releaseHealth); `latestReleaseAt`
// keeps its meaning (the latest MANUAL release audit entry).
//
// Eligibility criteria (identical to POST /api/admin/finance/release-funds and the hourly cron):
//   status == 'completed'
//   releaseStatus == 'pending'
//   paidAt <= now − settlements.holdHours (default 48; exact elapsed hours)
//
// Composite index required:
//   platformTransactions (status ASC, releaseStatus ASC, paidAt ASC)
//   (same index as release-funds — no additional index needed)
//
// P2.1A — BOUNDED. It read every eligible row and every past finance.release_funds audit row. Now:
//   • the eligible rows are read in the job's own order (paidAt ascending) up to PREVIEW_SCAN_CAP (+1 probe), and an
//     exact count() of every matching row is read alongside — eligibleState 'exact' when every match was evaluated,
//     'incomplete' (figures are LOWER BOUNDS of what was scanned) when more exist, never presented as complete;
//   • the amount is what the job releases per row (releasableAmountPaise: net − manual − partial reversals), not the
//     gross net — a partially refunded row no longer overstates it;
//   • the latest MANUAL run is ONE audit row (orderBy createdAt desc, limit 1 — the (action, createdAt) index); its
//     read failing is latestReleaseState 'failed' (never "never run"). Paged history: ./release-history.

import { NextRequest, NextResponse }  from 'next/server'
import { requireSuperAdmin }           from '@/lib/admin/financialGuard'
// P2.1B — the computation lives in lib/settlements/releasePreview.ts (shared with the Financial Operations overview);
// this route's response is unchanged.
import { computeReleasePreview, type ReleasePreviewResponse } from '@/lib/settlements/releasePreview'

export { PREVIEW_SCAN_CAP } from '@/lib/settlements/releasePreview'
export type { ReleasePreviewResponse } from '@/lib/settlements/releasePreview'

export async function GET(req: NextRequest): Promise<NextResponse> {
  // P2.2 · G9 — the financial guard: ADMIN_UIDS only, exactly as before (resolveAdminUid was ADMIN_UIDS-only too); a
  // non-admin still gets 403 Forbidden, a legacy-claim-only caller the clearer 403 SUPER_ADMIN_REQUIRED.
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response
  return NextResponse.json(await computeReleasePreview() satisfies ReleasePreviewResponse)
}
