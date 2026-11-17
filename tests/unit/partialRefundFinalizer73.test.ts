// Batch 7.3 — the partial finalizer's discovery cursor rule (PURE) and the source contracts of M-2 / L-1 / L-3
// (behaviour on real Firestore: tests/emulator/partialRefundFinalizer73.emu.test.ts).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/lib/razorpay/client', () => ({ razorpay: {}, RAZORPAY_KEY_ID: 'x', RAZORPAY_KEY_SECRET: 'x' }))
const { nextPartialDiscoveryCursor, PARTIAL_DISCOVERY_CURSOR_KEY } = await import('@/lib/refunds/pendingRefundFinalizer')

const code = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

describe('M-2 · nextPartialDiscoveryCursor', () => {
  const ids = ['a', 'b', 'c', 'd']
  it('nothing deferred: past the whole page; a short page (end reached) wraps to the start', () => {
    expect(nextPartialDiscoveryCursor(null, ids, true, null)).toBe('d')
    expect(nextPartialDiscoveryCursor('x', ids, true, null)).toBe('d')
    expect(nextPartialDiscoveryCursor('x', ids, false, null)).toBeNull()
    expect(nextPartialDiscoveryCursor('x', [], false, null)).toBeNull()
  })
  it('something deferred: just before the first intent still holding deferred work — never past it', () => {
    expect(nextPartialDiscoveryCursor('x', ids, true, 2)).toBe('b')
    expect(nextPartialDiscoveryCursor('x', ids, false, 3)).toBe('c')
    expect(nextPartialDiscoveryCursor('x', ids, true, 0)).toBe('x')                // the page's first intent: unchanged
    expect(nextPartialDiscoveryCursor(null, ids, true, 0)).toBeNull()
  })
})

describe('M-2 · source contracts', () => {
  const f = code('lib/refunds/pendingRefundFinalizer.ts')
  const partial = f.slice(f.indexOf('export async function finalizeStalledPartialRefunds'))
  it('discovery is ONE bounded page in document-id order after the persisted cursor (no unordered limit(200))', () => {
    expect(PARTIAL_DISCOVERY_CURSOR_KEY).toBe('recon:partial-refund-finalizer')
    expect(partial).toContain(".where('refundOpsInFlight', '==', true).orderBy(FieldPath.documentId()).limit(limit)")
    expect(partial).toContain('if (after) q = q.startAfter(after)')
    expect(partial).not.toMatch(/where\('refundOpsInFlight', '==', true\)\.limit\(/)
  })
  it('the cursor moves by compare-and-set from the value read (an overlapping run never moves it backwards)', () => {
    expect(partial).toContain('await compareAndSetCursor(PARTIAL_DISCOVERY_CURSOR_KEY, storedCursor, next)')
    expect(partial).toContain('const deferred = due.slice(reached)')
  })
  it('due operations are checked in discovery order; the claim, gateway read, decision and replay are unchanged', () => {
    expect(partial).toContain('due.sort((a, b) => (pageIndex.get(a.orderId)! - pageIndex.get(b.orderId)!) || a.checkId.localeCompare(b.checkId))')
    expect(partial).toContain('if (!(await claimPartialCheck(c, runId, now))) { out.skippedBusy++; continue }')
    expect(partial).toContain('decidePartialRecovery({ evidence, items, payment: payment.ok ? payment.value : null, orderId: c.orderId, paymentId: c.paymentId, currency: c.currency, op: c.op })')
    expect(partial).toContain('replayGatewayOutcome(decision.refund, payment.ok ? payment.value : {}, decision.status, now)')
    expect(partial).not.toMatch(/payments\.refund\(/)                                  // never creates a refund
  })
})

describe('L-1 / L-3 · source contracts', () => {
  it('L-1 · the accumulator never lowers a higher mirror (the planFinalizeMirror rule)', () => {
    const r = code('lib/refunds/registrationRefunds.ts')
    const acc = r.slice(r.indexOf('export async function accumulatePaymentRefund'))
    expect(acc).toContain("const existingMirror = mirrorExists ? mirrorSnap!.get('gatewayRefundedPaise') : undefined")
    expect(acc).toContain("if (typeof existingMirror === 'number' && existingMirror > total) return")
  })
  it('L-3 · the sweep validates the registration id and isolates its lookup', () => {
    const m = code('lib/refunds/refundMirrorReconciliation.ts')
    expect(m).toContain('const registrationId = usableDocId(rec.registrationId)')
    expect(m).not.toContain("doc(rec.registrationId as string)")
    expect(m).toContain("captureFinancialError(err, { scope: 'refundMirror.registration_read_failed', refundId: d.id })")
  })
})
