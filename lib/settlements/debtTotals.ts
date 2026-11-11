// F-09 · platform-wide organizer debt and reserved exposure, for Super Admin visibility. READ-ONLY, server-only.
//
// Every figure is a server-side aggregate over an equality-filtered query (no document scan, no unbounded read) —
// ONE sum per query (a multi-sum aggregation silently drops documents lacking any of the fields). A figure whose read
// fails is -1 (unknown), never 0. Counts and amounts are kept apart.
//   clawbacks — walletClawbacks open / partially_recovered: count and Σ outstandingAmountPaise (waived = forgiven, excluded)
//   F-07      — registrationCancellationLiabilities open / partially_refunded with settlementAtCancellation
//               'already_released': count and Σ amounts.platformExposurePaise (the organizer net released before the
//               cancellation; 0 on every other liability, so the sum needs no second filter)
//   disputes  — paymentDisputes with an active hold / reservation: count and Σ exposurePaise; plus those in review

import { AggregateField, type Query } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { PAYMENT_DISPUTES } from '@/lib/disputes/disputePolicy'

export interface DebtTotals {
  clawbackOutstandingCount: number
  clawbackOutstandingPaise: number
  cancellationExposureCount: number
  cancellationExposurePaise: number
  disputesProtectedCount: number
  disputeExposurePaise: number
  disputesNeedingReview: number
}

const count = (q: Query) => q.count().get().then(s => s.data().count, () => -1)
const sum = (q: Query, field: string) => q.aggregate({ s: AggregateField.sum(field) }).get().then(s => Number(s.data().s ?? 0), () => -1)
const add = (...v: number[]) => (v.some(x => x < 0) ? -1 : v.reduce((t, x) => t + x, 0))

/** Totals across ALL records (optionally one organizer). */
export async function readDebtTotals(organizerUid?: string): Promise<DebtTotals> {
  const base = (col: string): Query => (organizerUid ? adminDb.collection(col).where('organizerUid', '==', organizerUid) : adminDb.collection(col))
  const claw = (st: string) => base('walletClawbacks').where('status', '==', st)
  const liab = (st: string) => base('registrationCancellationLiabilities').where('status', '==', st)
  const released = (st: string) => liab(st).where('settlementAtCancellation', '==', 'already_released')
  const disputes = base(PAYMENT_DISPUTES).where('holdActive', '==', true)
  const [c1, c2, p1, p2, l1, l2, e1, e2, dc, dp, dr] = await Promise.all([
    count(claw('open')), count(claw('partially_recovered')),
    sum(claw('open'), 'outstandingAmountPaise'), sum(claw('partially_recovered'), 'outstandingAmountPaise'),
    count(released('open')), count(released('partially_refunded')),
    sum(liab('open'), 'amounts.platformExposurePaise'), sum(liab('partially_refunded'), 'amounts.platformExposurePaise'),
    count(disputes), sum(disputes, 'exposurePaise'),
    count(base(PAYMENT_DISPUTES).where('reviewOpen', '==', true)),
  ])
  return {
    clawbackOutstandingCount: add(c1, c2), clawbackOutstandingPaise: add(p1, p2),
    cancellationExposureCount: add(l1, l2), cancellationExposurePaise: add(e1, e2),
    disputesProtectedCount: dc, disputeExposurePaise: dp, disputesNeedingReview: dr,
  }
}
