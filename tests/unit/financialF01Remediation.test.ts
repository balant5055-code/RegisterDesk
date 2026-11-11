// F-01 final remediation — the PURE rules behind P1-1 (refund in progress blocks deletion), P1-2 (the durable
// stranded-capture marker), P2-4 (a refused credit's terminal state) and P2-7 (restore vs an unstarted deletion
// gate), plus the source contracts that wire them. Behaviour on real Firestore:
// tests/emulator/financialF01Remediation.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: { collection: (c: string) => ({ doc: (id: string) => ({ path: `${c}/${id}`, id }) }) } }))

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const G = await import('@/lib/events/eventDeletionGate')
const C = await import('@/lib/payments/reconciliationCases')
const R = await import('@/lib/payments/registrationReconciliation')

const paid = (o: Record<string, unknown> = {}) => ({ status: 'confirmed', paymentStatus: 'paid', amount: 50_000, paymentOrderId: 'order_1', paymentId: 'pay_1', ...o })
const released = { exists: true, status: 'completed', releaseStatus: 'released' }

describe('P1-1 · a refund in progress blocks deletion, whatever the registration status', () => {
  it('refund_pending / a refund claim on a CONFIRMED registration whose settlement was already released', () => {
    expect(G.registrationDeletionBlock(paid(), released)).toBeNull()                                         // control: deletable
    expect(G.registrationDeletionBlock(paid({ paymentStatus: 'refund_pending' }), released)).toBe('REFUND_IN_PROGRESS')
    expect(G.registrationDeletionBlock(paid({ refundClaim: { kind: 'manual', manualRefundId: 'm1' } }), released)).toBe('REFUND_IN_PROGRESS')
    expect(G.registrationDeletionBlock(paid({ refundClaim: { paymentId: 'pay_1', amountPaise: 50_000 } }), released)).toBe('REFUND_IN_PROGRESS')
    // the gateway path keeps the claim as history once refunded: no longer in flight
    expect(G.registrationDeletionBlock(paid({ paymentStatus: 'refunded', refundClaim: { paymentId: 'pay_1', amountPaise: 50_000 } }), released)).toBeNull()
  })
  it('a processed refund whose ledger reversal is still queued (pending or escalated), even on a refunded registration', () => {
    const refunded = paid({ paymentStatus: 'refunded' })
    expect(G.registrationDeletionBlock(refunded, released, { exists: true, status: 'pending' })).toBe('REFUND_IN_PROGRESS')
    expect(G.registrationDeletionBlock(refunded, released, { exists: true, status: 'needs_review' })).toBe('REFUND_IN_PROGRESS')
    expect(G.registrationDeletionBlock(refunded, released, { exists: true, status: 'resolved' })).toBeNull()   // reversal done
    expect(G.registrationDeletionBlock(refunded, released, { exists: false })).toBeNull()
  })
  it('the existing blockers keep their precedence and meaning', () => {
    expect(G.registrationDeletionBlock(paid({ status: 'pending', paymentStatus: 'refund_pending' }), null)).toBe('PAID_REGISTRATIONS_AWAITING_APPROVAL')
    expect(G.registrationDeletionBlock(paid(), { exists: true, status: 'completed', releaseStatus: 'pending' })).toBe('UNRELEASED_REGISTRATION_SETTLEMENTS')
    expect(G.registrationDeletionBlock(paid(), { exists: false })).toBe('PENDING_REGISTRATION_CREDITS')
  })
  it('wiring: the pre-check queries refunds in flight; the verified page reads each queued reversal in its transaction', () => {
    const guard = code('lib/events/eventDeletionFinancialGuard.ts')
    expect(guard).toContain(".where('eventSlug', '==', slug).where('organizerUid', '==', uid).where('paymentStatus', '==', 'refund_pending')")
    expect(guard).toContain("out.push(blocker('REFUND_IN_PROGRESS'")
    const page = code('lib/events/eventDeletionGate.ts')
    const fn = page.slice(page.indexOf('export async function deleteVerifiedRegistrationPage('))
    expect(fn.indexOf('adminDb.collection(REFUND_REVERSAL_QUEUE).doc(s.id)')).toBeGreaterThan(-1)
    expect(fn.indexOf('adminDb.collection(REFUND_REVERSAL_QUEUE).doc(s.id)')).toBeLessThan(fn.indexOf('for (const s of present) tx.delete(s.ref)'))
  })
  it('the pre-check mirrors the queued-reversal rule (one shared definition), so a deletion is refused before destruction starts', () => {
    const guard = code('lib/events/eventDeletionFinancialGuard.ts')
    expect(guard).toContain("export const UNFINISHED_REVERSAL = new Set(['pending', 'needs_review'])")
    expect(guard).toContain(".where('eventSlug', '==', slug).where('organizerUid', '==', uid).where('paymentStatus', '==', 'refunded')")
    expect(guard).toContain('adminDb.collection(REFUND_REVERSAL_QUEUE).doc(d.id)')
    expect(code('lib/events/eventDeletionGate.ts')).toContain("import { REFUND_REVERSAL_QUEUE, UNFINISHED_REVERSAL } from '@/lib/events/eventDeletionFinancialGuard'")
  })
  it('a processed refund for a MISSING registration is escalated for review, never silently skipped', () => {
    const wh = code('app/api/webhooks/razorpay/route.ts')
    const branch = wh.slice(wh.indexOf('if (!regSnap.exists) {'), wh.indexOf("const regData = regSnap.data()"))
    expect(branch).toContain('await escalateRefundReversalForMissingRegistration({')
    const fn = code('lib/payments/registrationReconciliation.ts')
    const esc = fn.slice(fn.indexOf('export async function escalateRefundReversalForMissingRegistration('), fn.indexOf('export async function recordRefundLedgerReconciliation('))
    expect(esc).toContain("status: 'needs_review', escalationReason: 'registration_missing'")
    expect(esc).not.toContain('reversePlatformTransactionAndDebit')            // never reversed automatically
    // EVERY refund kept: a per-refund history keyed by refund id (deep-merged), idempotent per refund id
    expect(esc).toContain("if (history[input.refundId]) return 'already' as const")
    expect(esc).toContain('missingRegistrationRefunds: { [input.refundId]: { amountPaise: input.amountPaise, kind: input.kind, recordedAt: FieldValue.serverTimestamp() } },')
    expect(esc).toContain('missingRegistrationRefundIds: FieldValue.arrayUnion(input.refundId),')
    expect(esc).toContain('missingRegistrationRefundedPaise: prior + input.amountPaise,')
    // …and only when a reversal is owed (a completed ledger row) or a history already exists
    expect(esc).toContain("if (!owed && (!snap.exists || !Object.keys(history).length)) return 'nothing_owed' as const")
    // a partial refund of a missing registration joins the history too
    expect(code('app/api/webhooks/razorpay/route.ts')).toMatch(/await alertRefundAttention\('review', razorpayRefundId, acc\.kind[\s\S]{0,600}await escalateRefundReversalForMissingRegistration\(\{\n\s*registrationId, refundId: razorpayRefundId, orderId, kind: acc\.kind,/)
  })
})

describe('P2-7 · restore vs the deletion gate — every state explicit', () => {
  const t = { eventSlug: 'e1', eventId: 'd1', organizerUid: 'o1' }
  const own = { eventSlug: 'e1', eventId: 'd1', organizerUid: 'o1' }
  it.each([
    ['no gate', undefined, 'allow'],
    ['aborted', { ...own, state: 'aborted' }, 'allow'],
    ['completed, another event (slug reused)', { eventSlug: 'e1', eventId: 'd-old', organizerUid: 'o1', state: 'completed' }, 'allow'],
    ['completed, this event', { ...own, state: 'completed', destructionStartedAt: 1 }, 'refuse_completed'],
    ['in progress, destruction NOT started', { ...own, state: 'in_progress' }, 'abort_unstarted'],
    ['in progress, destruction started', { ...own, state: 'in_progress', destructionStartedAt: 1 }, 'refuse_started'],
    ['in progress, another event', { eventSlug: 'e1', eventId: 'd2', organizerUid: 'o1', state: 'in_progress' }, 'refuse_foreign'],
    ['unknown state', { ...own, state: 'weird' }, 'refuse_unreadable'],
    ['no state', { ...own }, 'refuse_unreadable'],
    ['unreadable', null, 'refuse_unreadable'],
  ] as const)('%s → %s', (_n, data, want) => {
    expect(G.restoreGateDecision(data as Record<string, unknown> | undefined | null, t)).toBe(want)
  })
  it('wiring: the restore transaction aborts only after every read, with the other writes', () => {
    const s = code('lib/events/lifecycle.ts')
    const txn = s.slice(s.indexOf('const txnFailure = await adminDb.runTransaction('))
    expect(txn).toContain("abortRestoreGate = decision === 'abort_unstarted'")
    const write = txn.indexOf("txn.update(restoreGate, { state: 'aborted'")
    expect(write).toBeGreaterThan(txn.indexOf('txn.update(draftRef, draftUpdate)'))
    expect(txn.slice(write).indexOf('await txn.get(')).toBe(-1)              // no read after the write
  })
})

describe('P1-2 · the stranded-capture marker — opened once, closed only by a resolution', () => {
  const f = C.strandedFieldsFor
  const keys = (o: Record<string, unknown>) => Object.keys(o).sort()
  it('opened by the first possibly-captured, unresolved verdict (any observer)', () => {
    expect(keys(f({ paymentState: 'captured', status: 'actionable' }, null))).toEqual(['strandedAt', 'strandedEvidence', 'strandedNextCheckAt', 'strandedState'])
    expect(f({ paymentState: 'captured', status: 'actionable' }, null)).toMatchObject({ strandedState: 'open', strandedEvidence: 'captured' })
    expect(f({ paymentState: 'unverified', status: 'requires_review' }, null)).toMatchObject({ strandedState: 'open', strandedEvidence: 'unverified' })
    expect(f({ paymentState: 'not_captured', status: 'requires_review' }, null)).toEqual({})
  })
  it('a later requires_review / unverified verdict (the sweep, the organizer recover route) NEVER closes or reschedules it', () => {
    const open = { strandedAt: 1, strandedState: 'open', strandedEvidence: 'captured' }
    expect(f({ paymentState: 'unverified', status: 'requires_review' }, open)).toEqual({})     // evidence stays 'captured'
    expect(f({ paymentState: 'captured', status: 'requires_review' }, open)).toEqual({})
    expect(f({ paymentState: 'not_captured', status: 'requires_review' }, open)).toEqual({})
    expect(f({ paymentState: 'captured', status: 'actionable' }, { ...open, strandedEvidence: 'unverified' })).toEqual({ strandedEvidence: 'captured' })
  })
  it('closed only by a resolution (a registration exists)', () => {
    expect(keys(f({ paymentState: 'captured', status: 'resolved' }, { strandedAt: 1, strandedState: 'open' }))).toEqual(['strandedNextCheckAt', 'strandedState'])
    expect(f({ paymentState: 'captured', status: 'resolved' }, { strandedAt: 1, strandedState: 'open' })).toMatchObject({ strandedState: 'resolved' })
    expect(f({ paymentState: 'captured', status: 'resolved' }, null)).toEqual({})
  })
  it('a capture verified after the pass closed it as never captured re-opens it (an order accepts further attempts)', () => {
    expect(f({ paymentState: 'captured', status: 'actionable' }, { strandedAt: 1, strandedState: 'not_captured', strandedEvidence: 'unverified' }))
      .toMatchObject({ strandedState: 'open', strandedEvidence: 'captured' })
    // …but never a case the pass handed to a person, or one already held
    expect(f({ paymentState: 'captured', status: 'actionable' }, { strandedAt: 1, strandedState: 'review', strandedEvidence: 'captured' })).toEqual({})
    expect(f({ paymentState: 'captured', status: 'actionable' }, { strandedAt: 1, strandedState: 'held', strandedEvidence: 'captured' })).toEqual({})
  })
})

describe('P2-4 · a refused credit is resolved only on CONCLUSIVE full-refund evidence', () => {
  const rec = (status: string | null, o: Record<string, unknown> = {}) => ({ status, paymentMatches: true, registrationMatches: true, amountPaise: 50_000, ...o })
  const full = (o: Record<string, unknown> = {}) => ({
    chargedPaise: 50_000, paymentMatches: true, manualRefunds: false, fullBy: 'rfnd_1', complete: true,
    refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: rec('processed') }], ...o,
  }) as Parameters<typeof R.refusedCreditRefundedInFull>[0]
  it("conclusive: every counted refund is a PROCESSED record of this payment and registration, totalling the charge", () => {
    expect(R.REFUND_RECORD_SUCCESS).toBe('processed')
    expect(R.refusedCreditRefundedInFull(full())).toBe(true)
    expect(R.refusedCreditRefundedInFull(full({ refunds: [
      { id: 'rfnd_a', countedPaise: 20_000, record: rec('processed', { amountPaise: 20_000 }) },
      { id: 'rfnd_1', countedPaise: 30_000, record: rec('processed', { amountPaise: 30_000 }) },
    ] }))).toBe(true)
  })
  it.each(['recorded', 'linked', 'unlinked', 'failed', 'pending', 'processing', 'weird', '', null] as const)('a refund record in status %s → review', status => {
    expect(R.refusedCreditRefundedInFull(full({ refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: rec(status) }] }))).toBe(false)
  })
  it.each([
    ['the refund record is missing', { refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: null }] }],
    ['the record names another payment', { refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: rec('processed', { paymentMatches: false }) }] }],
    ['the record names another registration', { refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: rec('processed', { registrationMatches: false }) }] }],
    ['the record amount differs from the counted amount', { refunds: [{ id: 'rfnd_1', countedPaise: 50_000, record: rec('processed', { amountPaise: 49_999 }) }] }],
    ['one of two refunds is not processed', { refunds: [
      { id: 'rfnd_a', countedPaise: 20_000, record: rec('linked', { amountPaise: 20_000 }) },
      { id: 'rfnd_1', countedPaise: 30_000, record: rec('processed', { amountPaise: 30_000 }) }] }],
    ['partial: the counted total is below the charge', { refunds: [{ id: 'rfnd_1', countedPaise: 20_000, record: rec('processed', { amountPaise: 20_000 }) }] }],
    ['the total exceeds the charge', { refunds: [{ id: 'rfnd_1', countedPaise: 60_000, record: rec('processed', { amountPaise: 60_000 }) }] }],
    ['no full-refund marker', { fullBy: null }],
    ['the marker is not among the counted refunds', { fullBy: 'rfnd_other' }],
    ['the intent names another payment', { paymentMatches: false }],
    ['a manual refund is involved', { manualRefunds: true }],
    ['charge unknown', { chargedPaise: null }],
    ['the refund set is incomplete (capped read)', { complete: false }],
    ['no refunds at all', { refunds: [] }],
  ] as const)('%s → review', (_n, o) => {
    expect(R.refusedCreditRefundedInFull(full(o as Record<string, unknown>))).toBe(false)
  })
  it('wiring: the deletion guard counts only PENDING credits, so a review-only record never blocks a deletion', () => {
    expect(code('lib/events/eventDeletionFinancialGuard.ts')).toContain(".where('status', '==', 'pending').where('organizerUid', '==', uid).where('ledger.entityId', '==', slug)")
  })
  it('wiring: the drain walks the WHOLE queue round-robin with a persistent cursor (behaviour: financialF01DrainFairness.test.ts)', () => {
    const s = code('lib/payments/registrationReconciliation.ts')
    expect(s).toContain('const due = await nextCreditDrainWindow(limitN)')
    expect(s).toContain("export const CREDIT_DRAIN_CURSOR_KEY = 'recon:registration-credit-drain'")
    expect(s).toContain('const after = await readCursor(CREDIT_DRAIN_CURSOR_KEY)')       // the project's durable reconciler cursor
    // the window is CLAIMED by an atomic compare-and-set before it is processed (behaviour: financialF01DrainFairness.test.ts)
    expect(s).toContain('if (await compareAndSetCursor(CREDIT_DRAIN_CURSOR_KEY, after, next)) return window')
    expect(s).not.toContain('writeCursor(CREDIT_DRAIN_CURSOR_KEY')
    expect(s).not.toContain('CREDIT_DRAIN_SCAN_CAP')
  })
})
