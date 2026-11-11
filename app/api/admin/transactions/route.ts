// GET /api/admin/transactions
// Returns recent platform transactions across all organizers.
// Query params:
//   limit  = 1–100  (default: 50)
//   cursor = platformTransactions document ID (for next-page)

import { NextRequest, NextResponse }        from 'next/server'
import { requireSuperAdmin } from '@/lib/admin/financialGuard'
import { adminDb }                          from '@/lib/firebase/admin'
import { readFinanceFromLedger }            from '@/lib/platform/pricing'
import type { PlatformTransactionDocument } from '@/lib/fees/types'

export interface AdminTransaction {
  id:                      string
  organizerUid:            string
  entityId:                string
  entityType:              string
  payerName:               string
  grossAmountPaise:        number
  platformFeeTotalPaise:   number
  gatewayFeeEstimatePaise: number
  netSettlementPaise:      number
  type:                    string
  category:                string
  feeModel:                string
  status:                  string
  paidAt:                  string | null
  /** PL-A7 · P2-17 — a reversal row points at its sale row; these say what it is (lib/finance/ledgerRowKind) */
  parentTransactionId:     string | null
  refundMethod:            string | null
  reversalMethod:          string | null
  refundGrossPaise:        number | null
  lossGrossPaise:          number | null
}

export interface AdminTransactionsResponse {
  transactions: AdminTransaction[]
  hasMore:      boolean
  nextCursor:   string | null
}

function tsToISO(ts: unknown): string | null {
  if (!ts) return null
  if (typeof (ts as { toDate?: () => Date }).toDate === 'function')
    return (ts as { toDate: () => Date }).toDate().toISOString()
  return null
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  // RD-CLOSE — a financial read: Super Admin only (ADMIN_UIDS). A legacy `admin: true` claim
  // alone gets 403 SUPER_ADMIN_REQUIRED (lib/admin/financialGuard.ts).
  const superGate = await requireSuperAdmin(req)
  if (superGate.response) return superGate.response

  const { searchParams } = req.nextUrl
  const limit  = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') ?? '50', 10)))
  const cursor = searchParams.get('cursor') ?? ''

  let q = adminDb
    .collection('platformTransactions')
    .orderBy('paidAt', 'desc')
    .limit(limit + 1)

  if (cursor) {
    const cursorSnap = await adminDb.doc(`platformTransactions/${cursor}`).get()
    if (cursorSnap.exists) q = q.startAfter(cursorSnap)
  }

  const snap      = await q.get()
  const hasMore   = snap.docs.length > limit
  const pageDocs  = hasMore ? snap.docs.slice(0, limit) : snap.docs
  const nextCursor = hasMore ? (pageDocs[pageDocs.length - 1]?.id ?? null) : null

  const transactions: AdminTransaction[] = pageDocs.map(doc => {
    const d = doc.data() as PlatformTransactionDocument
    // RD-PRICING-02E: source finance figures from the immutable snapshot (ledger
    // fallback). Read-only; values are guaranteed byte-identical to the stored ledger.
    const fig = readFinanceFromLedger(d)
    return {
      id:                      doc.id,
      organizerUid:            d.organizerUid,
      entityId:                d.entityId,
      entityType:              d.entityType,
      payerName:               d.payerName,
      grossAmountPaise:        fig.grossAmountPaise,
      platformFeeTotalPaise:   fig.platformFeeTotalPaise,
      gatewayFeeEstimatePaise: fig.gatewayFeeEstimatePaise,
      netSettlementPaise:      fig.netSettlementPaise,
      type:                    d.type,
      category:                d.category,
      feeModel:                d.feeModel,
      status:                  d.status,
      paidAt:                  tsToISO(d.paidAt),
      ...(() => {
        const x = d as unknown as Record<string, unknown>
        const s = (v: unknown) => (typeof v === 'string' && v ? v : null)
        const n = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null)
        return { parentTransactionId: s(x.parentTransactionId), refundMethod: s(x.refundMethod), reversalMethod: s(x.reversalMethod),
          refundGrossPaise: n(x.refundGrossPaise), lossGrossPaise: n(x.lossGrossPaise) }
      })(),
    }
  })

  return NextResponse.json({ transactions, hasMore, nextCursor } satisfies AdminTransactionsResponse)
}
