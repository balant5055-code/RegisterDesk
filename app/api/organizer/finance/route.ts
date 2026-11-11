// GET /api/organizer/finance
// Returns the organizer's revenue wallet balances and lifetime totals.
// Used by /dashboard/finance to populate KPI cards.
//
// PL-A6 · P2-11 / P2-12 — also the SERVER's own answers the screens must show instead of re-deriving them:
//   balance        — pending / available / in transit / held back / WITHDRAWABLE / paid out (lib/finance/organizerBalance),
//                    withdrawable computed with the same readPayoutExposure + withdrawableAfterExposure the payout
//                    request transaction uses;
//   payoutProfile  — the readiness state (missing / pending_verification / rejected / verified) by the same rule the
//                    request's isPayoutProfileVerified gate applies.
// The wallet's lifetime* counters are returned unchanged for compatibility; they only ever increase (refunds and
// disputes never reduce them) and are NOT shown as revenue — the authoritative lifetime figures are the ledger
// aggregates (lib/finance/financeAnalytics getLedgerTotals → /api/organizer/finance/analytics).

import { NextRequest, NextResponse } from 'next/server'
import { authorizeWorkspace }        from '@/lib/team/workspace'
import { adminDb }                   from '@/lib/firebase/admin'
import type { OrganizerRevenueWallet } from '@/lib/fees/types'
import { readPayoutExposure } from '@/lib/settlements/payoutExposure'
import { organizerBalance, payoutProfileReadiness, type OrganizerBalance, type PayoutProfileReadiness } from '@/lib/finance/organizerBalance'

export interface FinanceOverview {
  wallet: {
    pendingPaise:       number
    availablePaise:     number
    inTransitPaise:     number
    settledPaise:       number
    lifetimeGrossPaise: number
    lifetimeFeesPaise:  number
    lifetimeNetPaise:   number
    currency:   'INR'
    planTier:   string
    updatedAt:  string | null
  }
  /** PL-A6 — the server's balance breakdown (what a payout request may take is `withdrawablePaise`) */
  balance:       OrganizerBalance
  /** PL-A6 — the payout profile's readiness (only `verified` is accepted by a payout request) */
  payoutProfile: PayoutProfileReadiness
}

function tsToISO(ts: unknown): string | null {
  if (!ts) return null
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return null
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  const authz = await authorizeWorkspace(req, 'transactions')
  if (!authz.ok) return NextResponse.json({ error: authz.error }, { status: authz.status })
  const uid = authz.workspaceUid

  const [walletSnap, profileSnap, exposureRead] = await Promise.all([
    adminDb.doc(`organizerRevenueWallets/${uid}`).get(),
    adminDb.doc(`organizerPayoutProfiles/${uid}`).get(),
    readPayoutExposure(uid),
  ])
  const w = walletSnap.exists ? (walletSnap.data() as OrganizerRevenueWallet) : null

  const wallet: FinanceOverview['wallet'] = {
    pendingPaise:       w?.pendingPaise       ?? 0,
    availablePaise:     w?.availablePaise     ?? 0,
    inTransitPaise:     w?.inTransitPaise     ?? 0,
    settledPaise:       w?.settledPaise       ?? 0,
    lifetimeGrossPaise: w?.lifetimeGrossPaise ?? 0,
    lifetimeFeesPaise:  w?.lifetimeFeesPaise  ?? 0,
    lifetimeNetPaise:   w?.lifetimeNetPaise   ?? 0,
    currency:  'INR',
    planTier:  w?.planTier ?? 'starter',
    updatedAt: w ? tsToISO(w.updatedAt) : null,
  }

  const data: FinanceOverview = {
    wallet,
    balance: organizerBalance(w, exposureRead.ok ? exposureRead.exposure : null),
    // state only — never a bank / UPI identifier
    payoutProfile: payoutProfileReadiness(profileSnap.exists ? profileSnap.data() as { isVerified?: unknown; rejectionNote?: unknown } : null),
  }
  return NextResponse.json(data)
}
