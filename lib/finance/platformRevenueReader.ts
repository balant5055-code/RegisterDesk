// PL-A7 closure — the platform-wide READER for lib/finance/platformRevenue (SERVER-ONLY, read-only: it writes nothing).
//
//   recorded = Σ platformFeeBasePaise over every platformTransactions row            (aggregate; reversal rows carry 0)
//   full     = Σ platformFeeBasePaise over rows with status 'refunded' / 'disputed'  (aggregate; reversal rows carry 0,
//              so only in-place-reversed SALE rows contribute — exactly feeBaseGivenUp's 'full' kind)
//   partial  = Σ feeBaseGivenUp over the still-standing parents of every reversal row (bounded read + getAll)
//   revenue  = recorded − full − partial
// ONE sum per aggregate query (a multi-sum aggregate silently drops docs lacking any one field). Every read failure,
// an over-budget reversal set, a missing parent, an unknown charge or ANY attendee-pays row ⇒ { ok: false } — the
// figure is never guessed.

import { AggregateField } from 'firebase-admin/firestore'
import { adminDb } from '@/lib/firebase/admin'
import { feeBaseGivenUp, type PlatformRevenue } from '@/lib/finance/platformRevenue'

/** reversal rows read in full; above it the figure is refused rather than truncated */
export const PLATFORM_REVENUE_REVERSAL_CAP = 5000

const ptx = () => adminDb.collection('platformTransactions')
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0)

async function sum(q: FirebaseFirestore.Query, field: string): Promise<number> {
  return int((await q.aggregate({ s: AggregateField.sum(field) }).get()).data().s)
}

export async function readPlatformRevenue(cap = PLATFORM_REVENUE_REVERSAL_CAP): Promise<PlatformRevenue> {
  try {
    const [attendeePays, recorded, gst, gw, fullRefunded, fullDisputed, revSnap] = await Promise.all([
      ptx().where('feeModel', '==', 'customer_pays').count().get().then(s => s.data().count),
      sum(ptx(), 'platformFeeBasePaise'),
      sum(ptx(), 'platformFeeGstPaise'),
      sum(ptx(), 'gatewayFeeEstimatePaise'),
      sum(ptx().where('status', '==', 'refunded'), 'platformFeeBasePaise'),
      sum(ptx().where('status', '==', 'disputed'), 'platformFeeBasePaise'),
      ptx().where('parentTransactionId', '>', '')
        .select('parentTransactionId', 'grossAmountPaise', 'refundGrossPaise', 'lossGrossPaise', 'refundMethod', 'reversalMethod', 'status')
        .limit(cap + 1).get(),
    ])
    // ⛔ attendee-pays: the approved retention policy is not implemented — never state a figure over such rows
    if (attendeePays > 0) return { ok: false, reason: 'attendee_pays_policy_not_implemented', detail: `${attendeePays} attendee-pays ledger rows` }
    if (revSnap.size > cap) return { ok: false, reason: 'out_of_budget', detail: `more than ${cap} reversal rows` }

    const reversals = revSnap.docs.map(d => ({ id: d.id, ...d.data() }) as { id: string; parentTransactionId: string } & Record<string, unknown>)
    const byParent = new Map<string, typeof reversals>()
    for (const r of reversals) {
      const p = r.parentTransactionId
      byParent.set(p, [...(byParent.get(p) ?? []), r])
    }
    const parentIds = [...byParent.keys()]
    let partial = 0, partials = 0
    for (let i = 0; i < parentIds.length; i += 100) {
      const refs = parentIds.slice(i, i + 100).map(id => ptx().doc(id))
      const snaps = await adminDb.getAll(...refs)
      for (const s of snaps) {
        if (!s.exists) return { ok: false, reason: 'parent_missing', detail: s.id }
        const sale = { id: s.id, ...s.data() } as { id: string } & Record<string, unknown>
        const g = feeBaseGivenUp(sale, byParent.get(s.id) ?? [])
        if (g === null) return { ok: false, reason: 'charge_unknown', detail: s.id }
        if (g.kind === 'partial') { partial += g.paise; partials++ }   // 'full' parents are already in the aggregates
      }
    }
    const full = fullRefunded + fullDisputed
    return {
      ok: true, platformRevenuePaise: recorded - full - partial, feeBaseRecordedPaise: recorded,
      fullReversalsPaise: full, partialReversalsPaise: partial, excluded: { platformFeeGstPaise: gst, gatewayFeeEstimatePaise: gw },
      partiallyReversedSales: partials,
    }
  } catch (e) {
    return { ok: false, reason: 'query_failed', detail: e instanceof Error ? e.message.slice(0, 200) : undefined }
  }
}
