// F-07 — the pure decisions of the paid-cancellation liability (lib/registrations/cancellationLiability,
// lib/settlements/cancellationLiabilityReview, lib/registrations/eventCancellationProtection) and the source contracts
// that keep the release job, the credit path and the hold-lifting paths honouring the cancellation hold.
import { readFileSync } from 'fs'
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

const { isPaidForLiability, settlementStateOf, buildLiabilityFields, cancellationHoldAtCredit, refundedSoFarPaise } = await import('@/lib/registrations/cancellationLiability')
const { refundEvidenceFor, otherHoldsOn } = await import('@/lib/settlements/cancellationLiabilityReview')
const { eventProtectionPending } = await import('@/lib/registrations/eventCancellationProtection')
const { releaseStateOnApproval, releaseStatusAfterRefundHoldLift } = await import('@/lib/settlements/approvalHold')

const read = (p: string) => readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
const ts = (ms: number) => ({ toMillis: () => ms })
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-only: deep document fields asserted with toEqual / toMatchObject
type Doc = Record<string, any>

describe('which cancellations owe a liability', () => {
  it('paid, captured or refund in flight — never free, refunded or zero-amount', () => {
    expect(isPaidForLiability({ paymentStatus: 'paid', amount: 50_000 })).toBe(true)
    expect(isPaidForLiability({ paymentStatus: 'captured', amount: 50_000 })).toBe(true)
    expect(isPaidForLiability({ paymentStatus: 'refund_pending', amount: 50_000 })).toBe(true)
    expect(isPaidForLiability({ paymentStatus: 'refunded', amount: 50_000 })).toBe(false)
    expect(isPaidForLiability({ paymentStatus: 'not_required', amount: 0 })).toBe(false)
    expect(isPaidForLiability({ paymentStatus: 'paid', amount: 0 })).toBe(false)
    expect(isPaidForLiability({})).toBe(false)
  })
})

describe('settlement state at cancellation', () => {
  it('held / already released / reversed / no ledger row / unknown', () => {
    expect(settlementStateOf(null)).toBe('no_ledger_row')
    expect(settlementStateOf({ status: 'completed', releaseStatus: 'pending' })).toBe('held')
    expect(settlementStateOf({ status: 'completed', releaseStatus: 'held' })).toBe('held')
    expect(settlementStateOf({ status: 'completed', releaseStatus: 'released' })).toBe('already_released')
    expect(settlementStateOf({ status: 'refunded', releaseStatus: 'pending' })).toBe('reversed')
    expect(settlementStateOf({ status: 'disputed', releaseStatus: 'released' })).toBe('reversed')
    expect(settlementStateOf({ status: 'completed', releaseStatus: 'weird' })).toBe('unknown')
  })
})

describe('liability amounts are kept apart', () => {
  const actor = { source: 'organizer' as const, actorUid: 'u', actorRole: 'organizer' as const, workspaceUid: 'w', reason: 'r' }
  it('charge, refunds so far, outstanding refund, organizer net and platform exposure are distinct', () => {
    const f = buildLiabilityFields({
      registrationId: 'reg1', reg: { eventSlug: 'e', organizerUid: 'w', paymentId: 'pay', paymentOrderId: 'ord', amount: 50_000, status: 'confirmed', paymentStatus: 'paid', manualRefunds: { refundedPaise: 5_000 } },
      intent: { amount: 50_000, currency: 'INR', gatewayRefundsPaise: { rf1: 10_000 } },
      ptx: { status: 'completed', releaseStatus: 'released', netSettlementPaise: 47_230, feesTotalPaise: 2_770 },
      settlement: 'already_released', wallet: { pendingPaise: 0, availablePaise: 100, inTransitPaise: 0 }, actor,
    }) as Doc
    expect(f.amounts).toEqual({ chargedPaise: 50_000, refundedAtCancellationPaise: 15_000, outstandingRefundPaise: 35_000, organizerNetPaise: 47_230, platformExposurePaise: 47_230 })
    expect(f.payment).toMatchObject({ paymentId: 'pay', orderId: 'ord', currency: 'INR', chargedPaise: 50_000 })
    expect(f.ledger).toMatchObject({ txId: 'ptx_reg1', exists: true, netSettlementPaise: 47_230, feesTotalPaise: 2_770 })
    expect(f.fundsAtCancellation.netBucket).toBe('available')
  })
  it('a held net is no platform exposure', () => {
    const f = buildLiabilityFields({ registrationId: 'r', reg: { amount: 50_000 }, intent: null, ptx: { status: 'completed', releaseStatus: 'pending', netSettlementPaise: 47_230 }, settlement: 'held', wallet: null, actor }) as Doc
    expect(f.amounts.platformExposurePaise).toBe(0)
    expect(f.fundsAtCancellation.netBucket).toBe('pending')
  })
  it('refunds so far: counted gateway refunds + completed manual refunds; invalid values ignored', () => {
    expect(refundedSoFarPaise({ gatewayRefundsPaise: { a: 100, b: -5, c: 'x' } }, { manualRefunds: { refundedPaise: 50 } })).toBe(150)
  })
})

describe('credit-time hold (deferred credits)', () => {
  const paid = { paymentStatus: 'paid', amount: 50_000, status: 'confirmed' }
  it('an open liability, a cancelled registration or a cancelled event ⇒ held', () => {
    expect(cancellationHoldAtCredit({ registration: paid, liability: { status: 'open', cancellation: { source: 'organizer' } }, event: null })).toMatchObject({ hold: true, why: 'open_liability', source: 'organizer' })
    expect(cancellationHoldAtCredit({ registration: { ...paid, status: 'cancelled' }, liability: null, event: null })).toMatchObject({ hold: true, why: 'registration_cancelled' })
    expect(cancellationHoldAtCredit({ registration: paid, liability: null, event: { lifecycleStatus: 'cancelled' } })).toMatchObject({ hold: true, why: 'event_cancelled' })
  })
  it('a RESOLVED liability is final (a Super Admin decided) — never reopened by a credit', () => {
    expect(cancellationHoldAtCredit({ registration: { ...paid, status: 'cancelled' }, liability: { status: 'resolved_no_refund' }, event: { lifecycleStatus: 'cancelled' } })).toEqual({ hold: false })
  })
  it('free / refunded registrations and live events ⇒ no hold', () => {
    expect(cancellationHoldAtCredit({ registration: { status: 'cancelled', paymentStatus: 'refunded', amount: 50_000 }, liability: null, event: null })).toEqual({ hold: false })
    expect(cancellationHoldAtCredit({ registration: paid, liability: null, event: { lifecycleStatus: 'published' } })).toEqual({ hold: false })
    expect(cancellationHoldAtCredit({ registration: null, liability: null, event: null })).toEqual({ hold: false })
  })
})

describe('refund evidence (authoritative only)', () => {
  it('counted gateway refunds, processed records of THIS payment and completed manual refunds — deduplicated; failed / other payments / pending excluded', () => {
    const ev = refundEvidenceFor({
      paymentId: 'pay',
      intent: { gatewayRefundsPaise: { rf1: 10_000, rfFailed: 5_000 } },
      refundRecords: [
        { id: 'rf1', status: 'processed', amountPaise: 10_000, gatewayPaymentId: 'pay' },          // counted once
        { id: 'rfFailed', status: 'failed', amountPaise: 5_000, gatewayPaymentId: 'pay' },         // uncounted
        { id: 'rf2', status: 'processed', amountPaise: 7_000, gatewayPaymentId: 'pay' },           // record only
        { id: 'rf3', status: 'processed', amountPaise: 9_000, gatewayPaymentId: 'other' },         // another payment
        { id: 'rf4', status: 'linked', amountPaise: 1_000, gatewayPaymentId: 'pay' },              // not processed
      ],
      manualRefunds: [{ id: 'mr1', status: 'completed', amountPaise: 3_000 }, { id: 'mr2', status: 'requested', amountPaise: 9_999 }],
    })
    expect(ev.refundedPaise).toBe(20_000)
    expect(Object.keys(ev.refunds).sort()).toEqual(['mr1', 'rf1', 'rf2'])
  })
})

describe('holds and release state', () => {
  it('approval and the refund-hold lift never return a cancellation-held row to pending', () => {
    expect(releaseStateOnApproval({ approvalHold: {}, status: 'completed', releaseStatus: 'held', cancellationHold: { liabilityId: 'r' } })).toEqual({ removeApprovalHold: true, releaseStatus: null })
    expect(releaseStatusAfterRefundHoldLift({ cancellationHold: { liabilityId: 'r' } })).toBe('held')
    expect(releaseStatusAfterRefundHoldLift({})).toBe('pending')
  })
  it('otherHoldsOn sees every other hold kind', () => {
    for (const k of ['releaseHold', 'approvalHold', 'integrityHold', 'manualRefundHold']) expect(otherHoldsOn({ [k]: {} })).toBe(true)
    expect(otherHoldsOn({ cancellationHold: {} })).toBe(false)
  })
  it('a cancelled event blocks its releases until ITS protection pass completed', () => {
    expect(eventProtectionPending({ lifecycleStatus: 'published' }, undefined)).toBe(false)
    expect(eventProtectionPending({ lifecycleStatus: 'cancelled', cancelledAt: ts(10) }, undefined)).toBe(true)
    expect(eventProtectionPending({ lifecycleStatus: 'cancelled', cancelledAt: ts(10) }, { status: 'running', cancelledAtMs: 10 })).toBe(true)
    expect(eventProtectionPending({ lifecycleStatus: 'cancelled', cancelledAt: ts(10) }, { status: 'completed', cancelledAtMs: 10 })).toBe(false)
    expect(eventProtectionPending({ lifecycleStatus: 'cancelled', cancelledAt: ts(20) }, { status: 'completed', cancelledAtMs: 10 })).toBe(true)   // re-cancelled
    expect(eventProtectionPending(undefined, undefined)).toBe(false)
  })
})

describe('source contracts', () => {
  it('the release transaction refuses a cancellation-held row and a cancelled event with an unfinished pass, before moving money', () => {
    const src = read('lib/settlements/releaseFunds.ts')
    const guard = src.indexOf("if ((fresh as { cancellationHold?: unknown }).cancellationHold) throw new Error('REFUND_HOLD')")
    const event = src.indexOf('if (eventProtectionPending(eventSnap.data(), protection.data())) throw new Error(\'REFUND_HOLD\')')
    const move = src.indexOf('pendingPaise:   wallet.pendingPaise   - amt')
    expect(guard).toBeGreaterThan(-1)
    expect(event).toBeGreaterThan(guard)
    expect(move).toBeGreaterThan(event)
  })
  it('cancelRegistration reads the liability context before its first write and stages the liability in the same transaction', () => {
    const src = read('lib/firebase/firestore/registrations.ts')
    const fn = src.slice(src.indexOf('export async function cancelRegistration('), src.indexOf('// ─── Restoration'))
    const readAt = fn.indexOf('await readLiabilityContext(txn, registrationId, regData)')
    const firstWrite = fn.indexOf('txn.update(regRef, {')
    expect(readAt).toBeGreaterThan(-1)
    expect(readAt).toBeLessThan(firstWrite)
    expect(fn).toContain('if (liabilityReads) stageCancellationLiability(txn, liabilityReads, { registrationId, reg: regData, actor })')
    // the pending-approval rule is unchanged
    expect(fn).toContain('if (paidBlock) throw new PaymentNotRefundedError(paidBlock)')
  })
  it('every cancel entry point passes its source and reason; the legacy route now writes the audit entry', () => {
    // EMAIL-REL-1 — the single cancel also asks for the attendee's notice to be staged in the same transaction
    expect(read('app/api/organizer/registrations/[registrationId]/cancel/route.ts')).toContain("cancelRegistration(registrationId, uid, { source: 'organizer', actorUid: callerUid, reason: reason ?? null, notifyAttendee: true })")
    // EMAIL-REL-2 — the bulk cancel also asks for the attendee's notice (staged in the same cancellation transaction)
    expect(read('app/api/organizer/events/[eventId]/registrations/bulk/route.ts')).toContain("cancelRegistration(id, uid, { source: 'organizer_bulk', actorUid: callerUid, reason: cancelReason, notifyAttendee: true })")
    const legacy = read('app/api/organizer/registrations/cancel/route.ts')
    expect(legacy).toContain("source: 'organizer_legacy'")
    expect(legacy).toContain("writeAuditEntry(registrationId, 'cancelled', authz.callerUid, 'organizer', uid)")
  })
  it('the event lifecycle stays free of money and registration code; protection runs from the cancel route and the cron', () => {
    expect(read('lib/events/lifecycle.ts')).not.toMatch(/eventCancellationProtection|cancellationLiability/)
    expect(read('app/api/organizer/events/[eventId]/cancel/route.ts')).toContain('await protectCancelledEvent(slug, { budgetMs: 8_000 })')
    // R-B — loaded inside its own isolated step (a module-load failure is contained by the step's failure boundary)
    expect(read('app/api/cron/registration-reconciliation/route.ts')).toContain("import('@/lib/registrations/eventCancellationProtection').then(m => m.drainEventCancellationProtections({ budgetMs }))")
  })
  it('the liability route is Super Admin only', () => {
    const src = read('app/api/admin/finance/cancellation-liabilities/route.ts')
    expect(src.match(/const guard = await requireSuperAdmin\(req\)/g)).toHaveLength(2)
  })
})
