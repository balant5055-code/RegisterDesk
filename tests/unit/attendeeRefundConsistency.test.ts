// M2-5 — the ONE cross-check of the counted refund total (M2-3) against the refund records (M2-4), the shared refund
// line both views show, and the server-side logging of a failed refund read (no sensitive value is ever logged).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({ fail: null as null | Error, docs: {} as Record<string, Array<Record<string, unknown>>> }))
vi.mock('@/lib/firebase/admin', () => ({
  adminAuth: {},
  adminDb: {
    collection: (c: string) => ({
      where: (_f: string, op: string, value: unknown) => ({ limit: () => ({ get: async () => {
        if (h.fail) throw h.fail
        const ids = op === 'in' ? value as string[] : [value as string]
        const docs = (h.docs[c] ?? []).filter(d => ids.includes(d.registrationId as string))
        return { size: docs.length, docs: docs.map(d => ({ id: String(d.id), data: () => d, get: (k: string) => d[k] })) }
      } }) }),
    }),
  },
}))

import { refundTotalsState, attendeeRefundLine, netIsStatable, REFUND_TOTAL_UNAVAILABLE } from '@/lib/attendee/refundConsistency'
import { readAttendeeRefundHistory, readAttendeeRefundHistories } from '@/lib/attendee/refundRecords'
import type { AttendeeRefundEntry } from '@/lib/attendee/refundHistory'

const e = (state: AttendeeRefundEntry['state'], amountPaise: number | null, type: AttendeeRefundEntry['type'] = 'gateway'): AttendeeRefundEntry =>
  ({ type, state, amountPaise, currency: amountPaise === null ? null : 'INR', date: null, dateKind: null })

describe('M2-5 · refundTotalsState — two authorities cross-checked, never added together', () => {
  it('consistent: no refunds at all, or completed refunds summing EXACTLY to the counted total', () => {
    expect(refundTotalsState(0, [])).toBe('consistent')
    expect(refundTotalsState(20_000, [e('completed', 20_000)])).toBe('consistent')
    expect(refundTotalsState(25_000, [e('completed', 20_000), e('completed', 5_000, 'manual')])).toBe('consistent')
  })
  it('failed / pending / requested refunds never count toward the completed side', () => {
    expect(refundTotalsState(20_000, [e('completed', 20_000), e('failed', 30_000), e('processing', 5_000), e('requested', 1_000, 'manual')])).toBe('consistent')
    expect(refundTotalsState(0, [e('failed', 30_000), e('processing', 5_000)])).toBe('consistent')
  })
  it('legacy: a counted total with no refund record at all — the total stands', () => {
    expect(refundTotalsState(50_000, [])).toBe('legacy')
  })
  it('unverified: the records could not be read', () => {
    expect(refundTotalsState(20_000, null)).toBe('unverified')
  })
  it('mismatch: the figures disagree (a completed refund the total does not count), a refund UNDER REVIEW, or an unreadable completed amount', () => {
    expect(refundTotalsState(0, [e('completed', 20_000)])).toBe('mismatch')                        // partial refund not counted (this branch)
    expect(refundTotalsState(5_000, [e('completed', 10_000), e('completed', 5_000, 'manual')])).toBe('mismatch')
    expect(refundTotalsState(20_000, [e('under_review', 20_000)])).toBe('mismatch')                // never presented as successful
    // even when the completed refunds DO match the total, an open review elsewhere withholds the totals (and the net)
    expect(refundTotalsState(20_000, [e('completed', 20_000), e('under_review', 10_000)])).toBe('mismatch')
    expect(refundTotalsState(20_000, [e('completed', null)])).toBe('mismatch')
  })
})

describe('M2-5 · attendeeRefundLine — the SAME line on the list and the detail page', () => {
  const line = (paymentStatus: string, refundLabel: string | null, refundedPaise: number, totals: Parameters<typeof attendeeRefundLine>[0]['totals']) => attendeeRefundLine({ paymentStatus, refundLabel, refundedPaise, totals })
  it('is the M1-5 list wording whenever the total can be trusted', () => {
    expect(line('paid', 'Partially refunded', 20_000, 'consistent')).toBe('Partially refunded · ₹200')
    expect(line('refunded', 'Refunded', 50_000, 'legacy')).toBe('₹500 refunded')
    expect(line('refund_pending', 'Refund pending', 0, 'consistent')).toBeNull()                    // the status already says it
    expect(line('paid', null, 0, 'consistent')).toBeNull()
  })
  it('"Refund total unavailable" when the authorities disagree — never either figure guessed', () => {
    expect(line('paid', null, 0, 'mismatch')).toBe(REFUND_TOTAL_UNAVAILABLE)
    expect(line('paid', 'Partially refunded', 20_000, 'mismatch')).toBe(REFUND_TOTAL_UNAVAILABLE)
  })
  it('a net amount is stated only for a trustworthy total', () => {
    expect([netIsStatable('consistent'), netIsStatable('legacy'), netIsStatable('unverified'), netIsStatable('mismatch')]).toEqual([true, true, false, false])
  })
})

describe('M2-5 · failed refund reads: unavailable to the attendee, logged safely on the server', () => {
  let spy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { h.fail = null; h.docs = {}; spy = vi.spyOn(console, 'error').mockImplementation(() => undefined) })
  afterEach(() => spy.mockRestore())
  const SENSITIVE = ['asha@example.test', 'rfnd_SECRET', 'pay_SECRET', 'order_SECRET', 'UTR_SECRET', 'ACCT_SECRET', 'payload']

  it('detail: a failed read → null (shown as unavailable) and ONE log line: area, reason, registration id, error NAME', async () => {
    h.fail = Object.assign(new Error('permission denied reading rfnd_SECRET for asha@example.test (UTR_SECRET)'), { name: 'FirestoreError' })
    expect(await readAttendeeRefundHistory('reg_1')).toBeNull()
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['[attendee/refund-history] unavailable', { scope: 'detail', reason: 'read_failed', registrationId: 'reg_1', error: 'FirestoreError' }])
    const logged = JSON.stringify(spy.mock.calls)
    for (const s of SENSITIVE) expect(logged, s).not.toContain(s)
  })
  it('detail: a capped read → null and a "capped" log line (no error object)', async () => {
    h.docs.registrationRefunds = Array.from({ length: 51 }, (_, i) => ({ id: `rfnd_SECRET_${i}`, registrationId: 'reg_1', status: 'processed', amountPaise: 1 }))
    expect(await readAttendeeRefundHistory('reg_1')).toBeNull()
    expect(spy.mock.calls[0]).toEqual(['[attendee/refund-history] unavailable', { scope: 'detail', reason: 'capped', registrationId: 'reg_1' }])
  })
  it('list: a failed batched read → every id null, logged ONCE, no registration ids or sensitive values', async () => {
    h.fail = Object.assign(new Error('boom asha@example.test'), { name: 'FirestoreError' })
    const m = await readAttendeeRefundHistories(['reg_1', 'reg_2'])
    expect([...m.entries()]).toEqual([['reg_1', null], ['reg_2', null]])
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]).toEqual(['[attendee/refund-history] unavailable', { scope: 'list', reason: 'read_failed', error: 'FirestoreError' }])
    for (const s of SENSITIVE) expect(JSON.stringify(spy.mock.calls), s).not.toContain(s)
  })
  it('list: batches by `in` and maps each registration to ITS OWN records only (no cross-registration mixing)', async () => {
    h.docs.registrationRefunds = [
      { id: 'g1', registrationId: 'reg_1', status: 'processed', origin: 'webhook', amountPaise: 1_000 },
      { id: 'g2', registrationId: 'reg_2', status: 'failed', origin: 'webhook', amountPaise: 2_000 },
    ]
    h.docs.manualRegistrationRefunds = [{ id: 'm1', registrationId: 'reg_2', status: 'completed', amountPaise: 500 }]
    const ids = Array.from({ length: 35 }, (_, i) => `reg_${i}`)                     // > 30: two `in` chunks
    const m = await readAttendeeRefundHistories(ids)
    expect(m.size).toBe(35)
    expect(m.get('reg_1')!.map(x => [x.type, x.state, x.amountPaise])).toEqual([['gateway', 'completed', 1_000]])
    expect(m.get('reg_2')!.map(x => [x.type, x.state]).sort()).toEqual([['gateway', 'failed'], ['manual', 'completed']])
    expect(m.get('reg_3')).toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })
})
