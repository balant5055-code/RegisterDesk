// GET /api/admin/settlements?scope=open|all&cursor=&limit=
// Payout requests across all organizers, enriched with organizer name/email, plus platform-wide totals.
//
// P2.1A — the totals and the list are SEPARATE reads:
//   stats  — server-side aggregates over EVERY request (lib/settlements/payoutTotals.ts), never summed from a page;
//            statsState 'exact' | 'incomplete' (some requests carry no usable amount) | 'failed' (stats null — never 0)
//   list   — scope=open (default): every pending / approved request (the actionable queue), whole up to
//            OPEN_QUEUE_CAP (truncated flag beyond it) · scope=all: the full history, newest first, cursor-paged.
// Before, one read of the newest 500 requests fed both — the totals were wrong past 500 requests.
//
// Indexes: settlementRequests (requestedAt) single-field · (status, amountPaise) for the sums (declared).

import { NextRequest, NextResponse } from 'next/server'
import { adminDb }                   from '@/lib/firebase/admin'
import { requireSuperAdmin }         from '@/lib/admin/financialGuard'
import type { SettlementRequestDoc, SettlementStatus } from '@/lib/settlements/types'
import { readPayoutExposure } from '@/lib/settlements/payoutExposure'
import { readPayoutTotals, readPayoutListPage, type FigureState, type PayoutListScope, type PayoutTotalsStats } from '@/lib/settlements/payoutTotals'

/** F-09 — the organizers with an open request whose debt / reservations are read for the review screen (bounded). */
const EXPOSURE_ORGANIZER_CAP = 50

// ─── Response types (exported for the admin page to import) ───────────────────

export interface AdminSettlement {
  id:               string
  organizerUid:     string
  organizerName:    string
  organizerEmail:   string
  organizationName: string
  amountPaise:      number
  status:           SettlementStatus
  requestedAt:      string
  approvedAt:       string | null
  paidAt:           string | null
  adminNote:        string
  /** D2 — the approving Super Admin's uid (RD-SETTLE-PAY-02: that admin may also record the payout; the audit row says so) */
  approvedBy?:      string
  utrNumber?:       string
  bankReference?:   string
  paidBy?:          string
  paymentNotes?:    string
  /** M1 — present while the request is held for payout review (a refund reduced the balance backing it) */
  review?:          { trigger: string; availableAtReviewPaise: number; keptAheadPaise: number; openedAt: string | null }
  /** M1.2 — the destination this request was made against (masked; no identifiers) */
  destination?:     { verifiedVersion: number; label: string | null }
  /** M1.2 — a changed-destination transfer exception awaiting Super Admin approval */
  transferException?: { status: 'pending_approval'; amountPaise: number; utrNumber: string; reason: string; initiatedBy: string; fingerprint: string; evidenceSource: string; evidenceReference: string }
  /** F-09 — open requests only: what the organizer owes (clawbacks) and what is reserved (cancellation liabilities, disputes);
   *  mark-paid refuses a payout that would leave less than totalPaise in the wallet. `unavailable` = not read / capped. */
  organizerExposure?: { clawbackOutstandingPaise: number; liabilityReservedPaise: number; disputeReservedPaise: number; totalPaise: number } | { unavailable: true }
}

/** platform-wide payout totals (lib/settlements/payoutTotals.ts) — over every request, not one list page */
export type AdminSettlementsStats = PayoutTotalsStats

export interface AdminSettlementsResponse {
  settlements: AdminSettlement[]
  /** platform-wide totals over ALL requests; null when they could not be read (statsState 'failed') — never zeros */
  stats:       AdminSettlementsStats | null
  statsState:  FigureState
  statsIssues: string[]
  scope:       PayoutListScope
  /** scope=all: the cursor of the next page (null = last page) */
  nextCursor:  string | null
  /** scope=open: more open requests exist than this list holds */
  truncated:   boolean
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function tsToISO(ts: unknown): string | null {
  if (!ts) return null
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return null
}

function tsToISOFallback(ts: unknown): string {
  return tsToISO(ts) ?? new Date().toISOString()
}

// ─── GET ──────────────────────────────────────────────────────────────────────

export async function GET(req: NextRequest): Promise<NextResponse> {
  // P2.2 · G9 — the financial guard: ADMIN_UIDS only, exactly as before (resolveAdminUid was ADMIN_UIDS-only too); a
  // non-admin still gets 403 Forbidden, a legacy-claim-only caller the clearer 403 SUPER_ADMIN_REQUIRED.
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response

  const sp = req.nextUrl.searchParams
  const scope: PayoutListScope = sp.get('scope') === 'all' ? 'all' : 'open'
  const cursor = sp.get('cursor')
  if (cursor !== null && !/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) return NextResponse.json({ error: 'Invalid cursor.' }, { status: 400 })
  const limit = parseInt(sp.get('limit') ?? '', 10) || 100

  // the totals (aggregates over every request) and the list page are independent reads
  const [totals, page] = await Promise.all([
    readPayoutTotals(),
    readPayoutListPage({ scope, cursor, limit }).catch((err: unknown) => err instanceof Error ? err : new Error(String(err))),
  ])
  if (page instanceof Error) {
    if (page.message === 'INVALID_CURSOR') return NextResponse.json({ error: 'Unknown cursor.' }, { status: 400 })
    console.error('[admin/settlements] list read failed:', page)
    return NextResponse.json({ error: 'Payout requests could not be loaded.' }, { status: 503 })
  }
  const head = { stats: totals.stats, statsState: totals.state, statsIssues: totals.issues, scope, nextCursor: page.nextCursor, truncated: page.truncated }

  if (page.rows.length === 0) {
    return NextResponse.json({ settlements: [], ...head } satisfies AdminSettlementsResponse)
  }

  // Collect unique organizer UIDs
  const rawDocs = page.rows.map(d => ({ id: d.id, ...(d.data() as SettlementRequestDoc) }))
  const uniqueUids = [...new Set(rawDocs.map(d => d.organizerUid))]

  // Batch-fetch organizer profiles from users collection
  const profileSnaps = await Promise.all(
    uniqueUids.map(uid => adminDb.doc(`users/${uid}`).get()),
  )
  const profileMap = new Map<string, { name: string; email: string; organizationName: string }>()
  profileSnaps.forEach((snap, i) => {
    const d = snap.exists ? (snap.data() as Record<string, unknown>) : {}
    profileMap.set(uniqueUids[i], {
      name:             typeof d.name             === 'string' ? d.name             : '',
      email:            typeof d.email            === 'string' ? d.email            : '',
      organizationName: typeof d.organizationName === 'string' ? d.organizationName : '',
    })
  })

  // Build the enriched list (display only — the totals come from readPayoutTotals above, never from this page)
  // F-09 — debt and reservations of every organizer with an OPEN request (bounded; a failed / capped read is shown as unavailable)
  const isOpen = (s: SettlementStatus) => s === 'pending' || s === 'approved'
  const openUids = [...new Set(rawDocs.filter(d => isOpen(d.status)).map(d => d.organizerUid))].slice(0, EXPOSURE_ORGANIZER_CAP)
  const exposureMap = new Map(await Promise.all(openUids.map(async u => [u, await readPayoutExposure(u)] as const)))

  const settlements: AdminSettlement[] = rawDocs.map(d => {
    const profile = profileMap.get(d.organizerUid) ?? { name: '', email: '', organizationName: '' }

    return {
      id:               d.id,
      organizerUid:     d.organizerUid,
      organizerName:    profile.name,
      organizerEmail:   profile.email,
      organizationName: profile.organizationName,
      amountPaise:      d.amountPaise,
      status:           d.status,
      requestedAt:      tsToISOFallback(d.requestedAt),
      approvedAt:       tsToISO(d.approvedAt),
      paidAt:           tsToISO(d.paidAt),
      adminNote:        d.adminNote ?? '',
      ...(d.approvedBy   ? { approvedBy:   d.approvedBy   } : {}),
      ...(d.utrNumber    ? { utrNumber:    d.utrNumber    } : {}),
      ...(d.bankReference ? { bankReference: d.bankReference } : {}),
      ...(d.paidBy       ? { paidBy:       d.paidBy       } : {}),
      ...(d.paymentNotes ? { paymentNotes: d.paymentNotes } : {}),
      ...(d.payoutReview?.status === 'open' ? { review: {
        trigger: d.payoutReview.trigger?.kind ?? 'unknown', availableAtReviewPaise: d.payoutReview.availableAtReviewPaise,
        keptAheadPaise: d.payoutReview.keptAheadPaise, openedAt: tsToISO(d.payoutReview.openedAt),
      } } : {}),
      ...(d.payoutDestination && typeof d.payoutDestination.verifiedVersion === 'number' ? { destination: { verifiedVersion: d.payoutDestination.verifiedVersion, label: d.payoutDestination.label ?? null } } : {}),
      ...(isOpen(d.status) ? { organizerExposure: (() => {
        const r = exposureMap.get(d.organizerUid)
        if (!r || !r.ok) return { unavailable: true as const }
        const e = r.exposure
        return { clawbackOutstandingPaise: e.clawbackOutstandingPaise, liabilityReservedPaise: e.liabilityReservedPaise, disputeReservedPaise: e.disputeReservedPaise, totalPaise: e.totalPaise }
      })() } : {}),
      ...(d.transferException?.status === 'pending_approval' ? { transferException: {
        status: 'pending_approval' as const, amountPaise: d.transferException.amountPaise, utrNumber: d.transferException.utrNumber,
        reason: d.transferException.reason, initiatedBy: d.transferException.initiatedBy, fingerprint: d.transferException.fingerprint,
        evidenceSource: d.transferException.evidence.transfer.source, evidenceReference: d.transferException.evidence.transfer.reference,
      } } : {}),
    }
  })

  return NextResponse.json({ settlements, ...head } satisfies AdminSettlementsResponse)
}
