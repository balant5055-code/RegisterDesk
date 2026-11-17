// R-B — the capture sweep under a time budget, against the REAL Firestore emulator (Razorpay mocked):
//   • a stalled gateway read TIMES OUT (bounded by the deadline): inconclusive — the intent untouched, the case
//     'razorpay_unreachable' — and it is retried on the very next run;
//   • the deadline stops new reads: the rest is deferred (no case written, nothing failed) and the next run takes them;
//   • fairness: an abandoned checkout checked once waits CAPTURE_RECHECK_MS, so successive runs cover every candidate
//     instead of re-reading the oldest ones — except within 2 h of leaving the window (always due);
//   • money possibly in flight (authorized) is never backed off.
// This suite reads the WHOLE capture window, so it requires — and wipes — a PRIVATE emulator namespace only.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

const EMULATOR = process.env.FIRESTORE_EMULATOR_HOST
const describeEmu = EMULATOR ? describe : describe.skip
const T = 180_000
const PROJECT = process.env.GCLOUD_PROJECT ?? ''

const gw = vi.hoisted(() => ({
  payments: new Map<string, Array<{ id: string; status: string; amount: number; currency: string }>>(),
  hang: new Set<string>(),
  delayMs: 0,
  calls: new Map<string, number>(),
}))
vi.mock('@/lib/razorpay/client', () => ({
  RAZORPAY_KEY_ID: 'rzp_test_rb', RAZORPAY_KEY_SECRET: 'rb_secret',
  razorpay: {
    orders: {
      fetchPayments: async (orderId: string) => {
        gw.calls.set(orderId, (gw.calls.get(orderId) ?? 0) + 1)
        if (gw.hang.has(orderId)) return new Promise(() => {})            // a stalled gateway read
        if (gw.delayMs) await new Promise(r => setTimeout(r, gw.delayMs))
        return { items: gw.payments.get(orderId) ?? [] }
      },
    },
    payments: { refund: async () => { throw new Error('the sweep never refunds (test)') } },
  },
}))
vi.mock('@/lib/monitoring/sentry', () => ({ captureFinancialError: () => {}, captureError: () => {}, captureWebhookError: () => {}, flushMonitoring: async () => {} }))

describeEmu('R-B · capture sweep: timeouts, deadline, fairness (private emulator)', () => {
  let db: import('firebase-admin/firestore').Firestore
  let Timestamp: typeof import('firebase-admin/firestore').Timestamp
  let recon: typeof import('@/lib/payments/registrationReconciliation')
  let seq = 0

  beforeAll(async () => {
    if (!PROJECT.startsWith('demo-registerdesk-private')) throw new Error('reads the whole capture window: private demo namespace only')
    ;({ adminDb: db } = await import('@/lib/firebase/admin'))
    ;({ Timestamp } = await import('firebase-admin/firestore'))
    recon = await import('@/lib/payments/registrationReconciliation')
  }, T)

  /** wipe ONLY this private namespace's intents + cases (the sweep scans the whole window) */
  beforeEach(async () => {
    for (const col of ['paymentIntents', 'paymentReconciliationCases']) {
      const snap = await db.collection(col).get()
      await Promise.all(snap.docs.map(d => d.ref.delete()))
    }
    gw.payments.clear(); gw.hang.clear(); gw.delayMs = 0; gw.calls.clear()
  }, T)

  async function seed(ageMinutes: number): Promise<string> {
    const orderId = `order_rb_${process.pid}_${++seq}`
    await db.doc(`paymentIntents/${orderId}`).set({
      orderId, eventSlug: 'rb-ev', passId: 'p', passName: 'P', eventName: 'RB', organizerUid: 'rb-org', amount: 10_000, currency: 'INR',
      attendee: { name: 'A', email: `a${seq}@rd.test`, formResponses: {} }, status: 'created',
      createdAt: Timestamp.fromMillis(Date.now() - ageMinutes * 60_000), updatedAt: Timestamp.fromMillis(Date.now()),
    })
    return orderId
  }
  const caseOf = async (orderId: string) => (await db.doc(`paymentReconciliationCases/${orderId}`).get()).data()
  const intentStatus = async (orderId: string) => (await db.doc(`paymentIntents/${orderId}`).get()).get('status')

  it('a STALLED gateway read times out within the deadline: inconclusive, intent untouched, retried on the next run', async () => {
    const stalled = await seed(60)
    gw.hang.add(stalled)
    const t0 = Date.now()
    const res = await recon.recoverCapturedPaymentIntents(200, { deadlineAtMs: Date.now() + 1_500 })
    expect(Date.now() - t0).toBeLessThan(5_000)                              // bounded — never the full platform limit
    expect(res.timeouts).toBe(1)
    expect(res.uncertain).toBe(1)
    expect(await intentStatus(stalled)).toBe('created')                     // never failed, never "unpaid"
    expect(await caseOf(stalled)).toMatchObject({ paymentState: 'unverified', reason: 'razorpay_unreachable' })
    gw.hang.clear()
    await recon.recoverCapturedPaymentIntents(200, { deadlineAtMs: Date.now() + 5_000 })
    expect(gw.calls.get(stalled)).toBe(2)                                   // due again at once (inconclusive)
    expect(await caseOf(stalled)).toMatchObject({ paymentState: 'not_captured', reason: 'no_matching_payment' })
  }, T)

  it('the DEADLINE stops new reads: the rest is deferred (no case, not failed) and the NEXT run takes exactly those', async () => {
    const ids: string[] = []
    for (let i = 0; i < 6; i++) ids.push(await seed(300 - i))              // oldest first: ids[0]
    gw.delayMs = 300
    const first = await recon.recoverCapturedPaymentIntents(200, { deadlineAtMs: Date.now() + 700 })
    expect(first.stoppedByDeadline).toBe(true)
    const checked1 = ids.filter(id => gw.calls.has(id))
    expect(checked1.length).toBeGreaterThan(0)
    expect(checked1.length).toBeLessThan(6)
    expect(first.deferredForNextRun).toBe(6 - checked1.length)
    expect(checked1).toEqual(ids.slice(0, checked1.length))                // oldest first
    for (const id of ids.filter(i => !checked1.includes(i))) {
      expect(await caseOf(id)).toBeUndefined()                              // nothing written for a deferred one
      expect(await intentStatus(id)).toBe('created')
    }
    // a read started just before the deadline gets only what is left (≥ 250 ms) and may TIME OUT: inconclusive, so it is
    // retried at once; every conclusive one waits its turn
    const timedOut: string[] = []
    for (const id of checked1) if ((await caseOf(id))?.reason === 'razorpay_unreachable') timedOut.push(id)
    expect(timedOut.length).toBe(first.timeouts)
    gw.delayMs = 0
    const second = await recon.recoverCapturedPaymentIntents(200, { deadlineAtMs: Date.now() + 10_000 })
    expect(second.deferredRecheck).toBe(checked1.length - timedOut.length)   // the conclusively checked ones wait their turn
    for (const id of ids) expect(gw.calls.get(id), id).toBe(timedOut.includes(id) ? 2 : 1)   // nobody skipped, nobody re-read needlessly
    for (const id of ids) expect(await caseOf(id), id).toMatchObject({ paymentState: 'not_captured' })
  }, T)

  it('FAIRNESS: with 2 calls a run, three runs cover all 6 candidates (oldest first), none twice; a 4th run reads none', async () => {
    const ids: string[] = []
    for (let i = 0; i < 6; i++) ids.push(await seed(300 - i))
    const seen: string[][] = []
    for (let run = 0; run < 3; run++) {
      const before = new Set([...gw.calls.keys()])
      await recon.recoverCapturedPaymentIntents(2)
      seen.push(ids.filter(id => gw.calls.has(id) && !before.has(id)))
    }
    expect(seen).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4, 6)])
    const fourth = await recon.recoverCapturedPaymentIntents(2)
    expect(fourth.deferredRecheck).toBe(6)
    for (const id of ids) expect(gw.calls.get(id)).toBe(1)
  }, T)

  it('a candidate within 2 h of leaving the window is ALWAYS due — the back-off never lets it age out unchecked', async () => {
    const old = await seed(23 * 60)
    await recon.recoverCapturedPaymentIntents(200)
    await recon.recoverCapturedPaymentIntents(200)
    expect(gw.calls.get(old)).toBe(2)
  }, T)

  it('money possibly in flight (AUTHORIZED) is never backed off: re-read every run, settled-or-held logic unchanged', async () => {
    const auth = await seed(60)
    gw.payments.set(auth, [{ id: 'pay_rb_auth', status: 'authorized', amount: 10_000, currency: 'INR' }])
    await recon.recoverCapturedPaymentIntents(200)
    await recon.recoverCapturedPaymentIntents(200)
    expect(gw.calls.get(auth)).toBe(2)
    expect(await caseOf(auth)).toMatchObject({ paymentState: 'unverified', reason: 'authorized_not_captured' })
    expect(await intentStatus(auth)).toBe('created')
  }, T)

  it('repeated runs are idempotent: no case or intent changes beyond the recorded check', async () => {
    const a = await seed(60), b = await seed(61)
    await recon.recoverCapturedPaymentIntents(200)
    const ca = await caseOf(a), cb = await caseOf(b)
    await recon.recoverCapturedPaymentIntents(200)                          // both in back-off: nothing read, nothing written
    expect(await caseOf(a)).toEqual(ca)
    expect(await caseOf(b)).toEqual(cb)
    expect(await intentStatus(a)).toBe('created')
  }, T)
})
