// P2.3 · WS4-E — CLOSED dispute outcomes: the provider mapping (Razorpay documents the dispute events created / under_review /
// action_required / won / lost / closed and NO withdrawn or cancelled event or status) and SOURCE guards proving the
// closure branch only records evidence + review: it never releases protection, reverses, debits, credits or sets won / lost.
// Real Firestore: tests/emulator/p23DisputeClosedOutcome.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { parseRazorpayDisputeEvent, isDisputeEvent } from '@/lib/disputes/disputePolicy'
import { RESUME_EVIDENCE_ONLY_REASONS, CONFIRM_RESOLVABLE_REASONS } from '@/lib/disputes/disputeLossResumeRules'
import { ACKNOWLEDGEABLE_REASONS } from '@/lib/disputes/disputeReviewRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const payload = (status: string, o: Record<string, unknown> = {}) => ({ dispute: { entity: { id: 'disp_1', entity: 'dispute', payment_id: 'pay_1', amount: 5_000, currency: 'INR', amount_deducted: 0, reason_code: 'fraud', status, phase: 'fraud', ...o } }, payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 5_000, currency: 'INR' } } })

describe('provider outcomes — only what Razorpay sends', () => {
  it('the six documented dispute events; no withdrawn / cancelled event exists or is invented', () => {
    for (const e of ['created', 'under_review', 'action_required', 'won', 'lost', 'closed']) expect(isDisputeEvent(`payment.dispute.${e}`), e).toBe(true)
    for (const e of ['withdrawn', 'cancelled', 'canceled', 'reversed', 'accepted', 'expired']) expect(isDisputeEvent(`payment.dispute.${e}`), e).toBe(false)
    expect(parseRazorpayDisputeEvent('payment.dispute.withdrawn', payload('closed'))).toMatchObject({ ok: false, reason: 'not_a_dispute_event' })
  })
  it('payment.dispute.closed parses to the non-outcome action "closed" — never won, never lost', () => {
    const r = parseRazorpayDisputeEvent('payment.dispute.closed', payload('closed'))
    expect(r).toMatchObject({ ok: true, event: { action: 'closed', entityStatus: 'closed', problems: [] } })
  })
  it('E-3: a closed event stating another status is flagged with the EXISTING contradiction code (still a closure, never an outcome)', () => {
    for (const st of ['lost', 'won', 'open', 'under_review']) {
      const r = parseRazorpayDisputeEvent('payment.dispute.closed', payload(st))
      expect(r, st).toMatchObject({ ok: true, event: { action: 'closed', entityStatus: st, problems: ['status_disagrees_with_event'] } })
    }
    const missing = parseRazorpayDisputeEvent('payment.dispute.closed', payload('closed', { status: undefined }))
    expect(missing).toMatchObject({ ok: true, event: { action: 'closed', problems: [] } })                    // no status stated: no contradiction
    for (const [ev, st] of [['won', 'lost'], ['lost', 'won']]) expect(parseRazorpayDisputeEvent(`payment.dispute.${ev}`, payload(st)), ev).toMatchObject({ ok: true, event: { problems: ['status_disagrees_with_event'] } })   // unchanged
    expect(parseRazorpayDisputeEvent('payment.dispute.created', payload('lost'))).toMatchObject({ ok: true, event: { problems: [] } })   // unchanged
  })
  it('a closure is evidence-only for the existing workflows (resume / confirm / acknowledgement) — it never blocks or resolves money', () => {
    expect(RESUME_EVIDENCE_ONLY_REASONS).toContain('closed_without_outcome')
    expect(CONFIRM_RESOLVABLE_REASONS).toContain('closed_without_outcome')
    expect(ACKNOWLEDGEABLE_REASONS).toEqual(['closed_without_outcome'])
  })
})

describe('SOURCE guards — the closure branch records evidence + review only', () => {
  const code = src('lib/disputes/paymentDisputes.ts')
  const branch = code.slice(code.indexOf("if (ev.action === 'open' || ev.action === 'closed') {"), code.indexOf("if (ev.action === 'won') {"))
  it('it names the closure (and a contradictory closure) as review reasons and protects a NEW record exactly like any first event', () => {
    expect(branch.length).toBeGreaterThan(200)
    expect(branch).toContain("review('closed_without_outcome')")
    expect(branch).toContain("if (ev.problems.includes('status_disagrees_with_event')) review('status_disagrees_with_event')")   // E-3
    expect(branch).toContain('const p = protect()')                                                          // a new record: the canonical protection
    expect(branch).toContain("fresh(problems.length || reasons.length ? 'review' : 'open', p)")              // a closure always has a reason → review
  })
  it('E-1: an existing record moves to review ONLY from open; a final outcome or a review is never changed; nothing else is written', () => {
    expect(branch).toContain("const toReview = ev.action === 'closed' && status === 'open'")
    expect(branch).toContain("tx.update(ref, { ...base, ...reviewFields(), ...(toReview ? { status: 'review' } : {}) })")
    expect(branch).toContain("return out(reasons.length ? 'review' : 'updated', toReview ? 'review' : status ?? 'open')")
    expect(branch.match(/tx\.(set|update|create|delete)\(/g)).toHaveLength(1)                                 // one write: the dispute record
  })
  it('it never releases protection, reverses, debits, credits, claws back or writes an outcome', () => {
    expect(branch).not.toMatch(/unprotect\(|disputeHolds\.\$\{ev\.disputeId\}`\]: FieldValue\.delete|holdActive: false/)
    expect(branch).not.toMatch(/status: 'won'|status: 'lost'|outcome: 'won'|outcome: 'lost'|lossApplied|resolvedAt/)
    expect(branch).not.toMatch(/'loss_applied'|reversePlatformTransactionAndDebit|applyDisputeLoss|clawback|wallet/i)
    expect(branch).not.toMatch(/out\('(protected|created|duplicate|review|updated)', [^)]*, [^)]+\)/)          // never returns a ledger row to reverse
  })
})
