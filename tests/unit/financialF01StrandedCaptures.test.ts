// F-01 follow-up — (1) captured payments that could neither settle nor park are found after the capture sweep's
// 24 h window (the case index + the late pass, lib/payments/registrationReconciliation.ts recoverStrandedCaptures);
// (2) settlement holds are classified apart from ordinary open failed refunds in EVERY operational count: the
// Recovery dead-letter queue, the Support summary and Operations health. Behaviour of the late pass on real
// Firestore: tests/emulator/financialF01SettlementHold.emu.test.ts (L1–L6).

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
type Doc = Record<string, unknown>
const h = vi.hoisted(() => ({ data: {} as Record<string, Doc[]> }))

// The same in-memory double as tests/unit/walletOpsMetrics.test.ts (equality / 'in' filters, count, select).
vi.mock('@/lib/firebase/admin', () => {
  type Filter = [string, string, unknown]
  const query = (col: string, filters: Filter[] = []): Record<string, unknown> => {
    const match = (d: Doc) => filters.every(([f, op, v]) => op === '==' ? d[f] === v : op === 'in' ? (v as unknown[]).includes(d[f]) : true)
    const rows = () => (h.data[col] ?? []).filter(match)
    const q: Record<string, unknown> = {
      where: (f: string, op: string, v: unknown) => query(col, [...filters, [f, op, v]]),
      orderBy: () => q, limit: () => q, select: () => q,
      count: () => ({ get: async () => ({ data: () => ({ count: rows().length }) }) }),
      get: async () => {
        const docs = rows().map((d, i) => ({ id: `${col}_${i}`, data: () => d, get: (k: string) => d[k] }))
        return { docs, empty: docs.length === 0, size: docs.length }
      },
    }
    return q
  }
  return { adminAuth: {}, adminDb: { collection: (c: string) => query(c), doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) } }
})
vi.mock('@/lib/operations/incidents', () => ({ countOpenIncidents: async () => 0 }))

const { getRecoveryHealth } = await import('@/lib/operations/recovery')
const { getSupportOverview } = await import('@/lib/admin/supportService')
const { getOperationsHealth } = await import('@/lib/operations/healthMetrics')

const fr = (status: string, kind?: string, i = 0) => ({ status, ...(kind ? { kind } : {}), orderId: `o_${status}_${kind}_${i}`, paymentId: `p_${status}_${kind}_${i}`, createdAt: null })
beforeEach(() => {
  h.data = {
    failedRefunds: [
      fr('open'), fr('open', undefined, 1),                                   // 2 ordinary failed refunds
      fr('open', 'duplicate_hold'),                                           // an approved duplicate hold: a failed refund, as before
      fr('open', 'settlement_hold'), fr('retrying', 'settlement_hold'),       // 2 settlement holds approved for refund
      fr('review', 'settlement_hold'), fr('review', 'settlement_hold', 1), fr('review', 'settlement_hold', 2),   // 3 awaiting review
      fr('review', 'duplicate_hold'),                                         // a duplicate hold awaiting review
      fr('retried', 'settlement_hold'), fr('resolved', 'settlement_hold'),    // decided: nothing outstanding
    ],
  }
})

describe('2 · settlement holds are never ordinary open failed refunds — in every operational count', () => {
  it('Recovery dead-letter queue: failed refunds exclude settlement holds; both hold states have their own queue', async () => {
    const { deadLetter } = await getRecoveryHealth()
    expect(deadLetter.refunds).toMatchObject({ key: 'refunds', count: 3 })                 // 2 ordinary + the approved duplicate
    expect(deadLetter.settlementHoldsReview).toMatchObject({ key: 'settlement_holds_review', label: 'Payments awaiting settlement review', count: 3 })
    expect(deadLetter.settlementHoldsApproved).toMatchObject({ key: 'settlement_holds_approved', label: 'Settlement holds approved for refund', count: 2 })
    expect(deadLetter.settlementHoldsReview?.retry).toMatch(/Super Admin review/)
  })

  it('Support summary: payment issues exclude settlement holds; both hold states are reported separately', async () => {
    const { health } = await getSupportOverview()
    expect(health.paymentIssues).toBe(3)
    expect(health.settlementHoldsAwaitingReview).toBe(3)
    expect(health.settlementHoldsApprovedForRefund).toBe(2)
  })

  it('Operations health: the same classification, each payment once', async () => {
    const { financial } = await getOperationsHealth()
    expect(financial).toMatchObject({
      failedRefunds: 3, settlementHoldsAwaitingReview: 3, settlementHoldsApprovedForRefund: 2, duplicatePaymentHoldsAwaitingReview: 1, capturedHoldsCapped: false,
    })
  })

  it('the three readers and the admin list agree on the rule (source)', () => {
    expect(code('lib/operations/recovery.ts')).toContain("value: 'open', minus: { field: 'kind', value: 'settlement_hold' }")
    expect(code('lib/admin/supportService.ts')).toContain('const paymentIssues = Math.max(0, openFailedRefunds - settlementHoldsOpen)')
    expect(code('app/(admin)/admin/operations/PageClient.tsx')).toContain('recovery.deadLetter.settlementHoldsReview, recovery.deadLetter.settlementHoldsApproved')
    expect(code('app/(admin)/admin/support/PageClient.tsx')).toContain("label: 'Held for settlement review'")
  })
})

describe('1 · a stranded capture is durable, re-verified, isolated per case — and found after the 24 h sweep window', () => {
  const settle = code('lib/payments/settleCapturedRegistration.ts')
  const recon = code('lib/payments/registrationReconciliation.ts')
  const cases = code('lib/payments/reconciliationCases.ts')
  const lateFn = recon.slice(recon.indexOf('export async function recoverStrandedCaptures('), recon.indexOf('// ─── F-01 follow-up · a deferred credit REFUSED'))
  const oneFn = recon.slice(recon.indexOf('async function recoverOneStrand('), recon.indexOf('// ─── F-01 follow-up · a deferred credit REFUSED'))

  it('every "captured, nothing written" outcome records its durable case first (verify / webhook / sweep alike)', () => {
    for (const reason of ['hold_not_recorded', 'transaction_error', 'retries_exhausted']) {
      expect(settle, reason).toMatch(new RegExp(`await recordStrandedCapture\\((ctx\\.)?intent, orderId, paymentId, '${reason}'\\)\\n\\s+return \\{ kind: 'deferred', reason: '${reason}' \\}`))
    }
    const rec = settle.slice(settle.indexOf('async function recordStrandedCapture('))
    expect(rec).toMatch(/paymentState: 'captured', paymentId, status: 'actionable', reason: `deferred:\$\{reason\}`/)
  })

  it('the stranded marker is written by EVERY case upsert (sweep, recover route, settlement) and closed only by a resolution', () => {
    expect(cases).toContain('...strandedFieldsFor(c, existing),')
    const fn = cases.slice(cases.indexOf('export function strandedFieldsFor('))
    expect(fn).toContain("if (c.status === 'resolved') {")
    expect(fn).toContain("strandedState: 'resolved', strandedNextCheckAt: FieldValue.delete()")
    expect(fn.match(/FieldValue\.delete\(\)/g)).toHaveLength(1)                    // the ONLY place that closes it
  })

  it('the late pass selects by the marker (due strands, oldest first), never by the mutable verdict', () => {
    expect(lateFn).toContain(".where('strandedNextCheckAt', '<=', Timestamp.fromMillis(nowMs))")
    expect(lateFn).toContain(".orderBy('strandedNextCheckAt', 'asc').limit(STRANDED_DUE_PAGE + 1)")
    expect(lateFn).not.toContain("where('paymentState'")
  })

  it('each case is isolated: a throw is recorded on that case and re-scheduled, and the run continues', () => {
    // R-B — the loop also stops STARTING strands past the cron's deadline (they stay due); each started case keeps its own try
    expect(lateFn).toMatch(/for \(const \[idx, doc\] of due\.entries\(\)\) \{[\s\S]{0,400}?try \{[\s\S]{0,300}\} catch \(err\) \{\n\s*out\.failures\+\+/)
    expect(lateFn).toContain('strandedAttempts: FieldValue.increment(1), strandedChecks: FieldValue.increment(1), strandedLastError: message,')
    expect(lateFn).toContain(': { strandedNextCheckAt: at(nowMs + STRANDED_RECHECK_MS) }),')
  })

  it('no gateway call when the local record already answers; then re-verification with the sweep\'s exact predicate, within a budget', () => {
    const paid = oneFn.indexOf("if (intent.status === 'paid' && intent.registrationId) {")
    const hold = oneFn.indexOf('const hold = holdSnaps.find(s => s.exists)')
    const budget = oneFn.indexOf('if (out.gatewayCalls >= limitN) { out.deferredForNextRun++; return null }')
    const call = oneFn.indexOf('resolvePaymentProvider(intent.provider).fetchOrderPayments(intent.orderId)')
    expect(paid).toBeGreaterThan(-1)
    expect(hold).toBeGreaterThan(paid)
    expect(budget).toBeGreaterThan(hold)
    expect(call).toBeGreaterThan(budget)
    expect(oneFn).toContain("(p.status === 'captured' || p.status === 'authorized') &&")
    expect(oneFn).toContain("p.currency === 'INR' && p.amountPaise === intent.amount")
  })

  it('an inconclusive gateway answer never settles: unreachable and authorized are re-scheduled, nothing else runs', () => {
    const unreachable = oneFn.slice(oneFn.indexOf('} catch (err) {'), oneFn.indexOf('if (!payment?.id) {'))
    expect(unreachable).toContain("return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: 'gateway_unreachable' }")
    expect(unreachable).not.toContain('settleCapturedRegistration')
    expect(oneFn).toContain("return { retryAtMs: nowMs + STRANDED_RECHECK_MS, note: 'authorized_not_captured' }")
    expect(oneFn.indexOf("note: 'authorized_not_captured'")).toBeLessThan(oneFn.indexOf('await settleCapturedRegistration({'))
  })

  it('OWNER DECISION — a gate-blocked recovery goes to Super Admin review and stops (no hold, no settlement, no more calls)', () => {
    const gate = oneFn.slice(oneFn.indexOf("if (outcome.reason.startsWith('recovery_blocked:')) {"))
    expect(gate).toContain("return { close: 'review', reviewReason: `gate_blocked:${gateReason}` }")
    const branch = gate.slice(0, gate.indexOf('return {')).split('\n').filter(l => !l.trim().startsWith('//')).join('\n')   // code, not its comment
    expect(branch).not.toMatch(/parkCapturedPayment|holdForReview|settleCapturedRegistration|refund/i)
  })

  it('it settles only through settleCapturedRegistration and never refunds, releases or marks an intent failed', () => {
    expect(oneFn).toContain("orderId: intent.orderId, paymentId: payment.id, intent, source: 'sweep',")
    expect(oneFn).toContain('...(isTerminalRecovery ? { recovery: { verifiedCapturedPaymentId: payment.id } } : {}),')
    for (const forbidden of ['markPaymentIntentFailed', 'payments.refund', '.refund(', 'releaseEligibleFunds', 'recoverOrphanedCapture']) {
      expect(lateFn + oneFn, forbidden).not.toContain(forbidden)
    }
  })

  it('no strand is retried for ever: re-checks are capped, then it goes to Super Admin review (with why)', () => {
    expect(recon).toContain('export const STRANDED_MAX_CHECKS = 12')
    expect(lateFn).toContain("? { close: 'review', reviewReason: `retry_exhausted:${v0.note}` } : v0")
    expect(lateFn).toContain("strandedReviewReason: 'retry_exhausted:case_failed'")
    expect(oneFn).toContain("return { close: 'review', reviewReason: 'intent_paid_without_registration' }")
  })
  it('legacy adoption pages by document id (adopted cases never hide later legacy ones), bounded', () => {
    expect(lateFn).toContain("cases.where('status', '==', 'actionable').orderBy(FieldPath.documentId()).limit(STRANDED_ADOPT_PAGE)")
    expect(lateFn).toContain('for (let scanned = 0; scanned < STRANDED_ADOPT_SCAN_CAP;) {')
  })
  it('the cron runs it LATE and isolated, after every drain', () => {
    const cron = code('app/api/cron/registration-reconciliation/route.ts')
    // Batch 7.1 (M-5) — the drains now receive the cron's deadline
    const ledger = cron.indexOf('({ deadlineAtMs }) => recoverUncreditedRegistrations(500, { deadlineAtMs })')
    const lateAt = cron.indexOf('recoverStrandedCaptures(25, Date.now(), { deadlineAtMs })')
    expect(lateAt).toBeGreaterThan(0)
    for (const drain of ['retryPendingRegistrationFinancials(100, { deadlineAtMs })', 'retryPendingRefundLedgerReversals(100, { deadlineAtMs })', 'retryPendingRefundHoldClosures(100, { deadlineAtMs })']) {
      expect(cron.indexOf(drain), drain).toBeGreaterThan(0)
      expect(cron.indexOf(drain), drain).toBeLessThan(lateAt)
    }
    expect(ledger).toBeGreaterThan(0)
    expect(ledger).toBeLessThan(lateAt)
    // R-B — isolated by its OWN step (runStep's failure boundary — financialF01CronIsolation proves a throw stops nothing)
    expect(cron.slice(lateAt - 200, lateAt)).toMatch(/runStep\(steps, budget, 'strandedCaptures'/)
  })
})
