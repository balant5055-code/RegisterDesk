// F10 · Net revenue — the calculation is right; the caption described a different one.
//
// Production (noyyal marathon): Confirmed ₹3,44,737 · Completed refunds ₹1,821 · Net ₹3,44,476.
// ₹3,44,737 − ₹1,821 would be ₹3,42,916. Net is correct: it subtracts only the ₹261 refunded on
// registrations that are STILL confirmed (RD-FIN-02). The other ₹1,560 belonged to registrations
// that were refunded/cancelled and so had already left confirmed revenue — subtracting it again
// would count the same money twice. The old caption "Confirmed revenue less completed refunds"
// invited exactly that wrong arithmetic.

import { describe, it, expect, vi } from 'vitest'

// A minimal registrations collection for refundsAgainstConfirmedPaise's getAll.
const REGS: Record<string, Record<string, unknown>> = {
  still_confirmed: { status: 'confirmed', amount: 50_000 },
  fully_refunded:  { status: 'refunded',  amount: 50_000 },
  cancelled:       { status: 'cancelled', amount: 25_000 },
  fee_heavy:       { status: 'confirmed', amount: 10_000, attendeeFeePaise: 400 },
}

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({ doc: (id: string) => ({ id }) }),
    getAll: async (...refs: { id: string }[]) => refs.map(r => ({
      id: r.id, exists: r.id in REGS, data: () => REGS[r.id],
    })),
  },
}))

const { refundsAgainstConfirmedPaise } = await import('@/lib/finance/financeAnalytics')
const { revenueHeadlines } = await import('@/lib/analytics/revenueModel')

type RefundRec = { registrationId?: string | null; amountPaise: number }
const read = (records: RefundRec[]) => ({
  records: records as never, recovered: 0, ownedCount: records.length, complete: true,
})

describe('net revenue nets each refund exactly once', () => {
  it('refunds on registrations that left confirmed revenue are NOT subtracted again', async () => {
    const r = await refundsAgainstConfirmedPaise(read([
      { registrationId: 'still_confirmed', amountPaise: 26_100 }, // partial refund, still confirmed → netted
      { registrationId: 'fully_refunded',  amountPaise: 50_000 }, // already outside confirmed → skipped
      { registrationId: 'cancelled',       amountPaise: 25_000 }, // already outside confirmed → skipped
    ]))
    expect(r).toEqual({ ok: true, paise: 26_100 })
  })

  it('a refund on a confirmed registration is capped at its ticket basis (attendee fee excluded)', async () => {
    const r = await refundsAgainstConfirmedPaise(read([{ registrationId: 'fee_heavy', amountPaise: 10_000 }]))
    expect(r).toEqual({ ok: true, paise: 9_600 })
  })

  it('an unlinked refund is real money out and is kept', async () => {
    const r = await refundsAgainstConfirmedPaise(read([{ registrationId: null, amountPaise: 1_000 }]))
    expect(r).toEqual({ ok: true, paise: 1_000 })
  })

  it('an incomplete refund read is never presented as a total', async () => {
    const r = await refundsAgainstConfirmedPaise({ ...read([]), complete: false })
    expect(r.ok).toBe(false)
  })
})

describe('the captions describe the calculation that is actually performed', () => {
  const m = (paise: number) => ({ ok: true as const, paise })
  // The production figures, in paise.
  const rows = revenueHeadlines({
    confirmedRevenue: m(34_473_700), refunds: m(182_100), netRevenue: m(34_447_600),
  } as never)
  const row = (key: string) => rows.find(r => r.key === key)!

  it('net revenue is passed through untouched (no re-derivation in the view)', () => {
    expect(row('net').money).toEqual(m(34_447_600))
    expect(row('confirmed').money).toEqual(m(34_473_700))
    expect(row('refunds').money).toEqual(m(182_100))
  })

  it('the net caption says refunds on STILL-CONFIRMED registrations, not all completed refunds', () => {
    expect(row('net').definition).toMatch(/still confirmed/i)
    expect(row('net').definition).not.toBe('Confirmed revenue less completed refunds')
  })

  it('the refunds caption makes clear it includes refunds outside confirmed revenue', () => {
    expect(row('refunds').definition).toMatch(/all money returned/i)
    expect(row('refunds').definition).toMatch(/no longer confirmed/i)
  })
})
