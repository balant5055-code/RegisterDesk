// F-01 — a paid registration awaiting organizer approval is credited to PENDING but never released before it
// is approved: the pure rules (lib/settlements/approvalHold.ts) and the source contracts (every decision is
// made on reads inside the transaction that writes it). Behaviour on real Firestore:
// tests/emulator/financialF01ApprovalHold.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  isRegistrationSettlementRow, registrationAwaitsApproval, decideApprovalAtRelease,
  releaseStateOnApproval, releaseStatusAfterRefundHoldLift,
} from '@/lib/settlements/approvalHold'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const REG = 'reg_1'
const row = (o: Record<string, unknown> = {}) => ({ sourceType: 'registration', sourceId: REG, status: 'completed', releaseStatus: 'pending', ...o })
const HOLD = { registrationId: REG, heldAt: 1 }

describe('which ledger rows are a registration’s own settlement transaction', () => {
  it('ptx_{registrationId} with sourceType registration — and nothing else', () => {
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row())).toBe(true)
    // donations
    expect(isRegistrationSettlementRow('ptx_don_1', { sourceType: 'donation', sourceId: 'don_1' })).toBe(false)
    // manual-refund reversal rows share sourceType 'registration' but have their own id + parent link
    expect(isRegistrationSettlementRow(`ptx_mrefund_x`, row({ parentTransactionId: `ptx_${REG}` }))).toBe(false)
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row({ parentTransactionId: `ptx_${REG}` }))).toBe(false)
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row({ entryType: 'refund_reversal_compensation' }))).toBe(false)
    // an id that is not ptx_{sourceId}
    expect(isRegistrationSettlementRow('ptx_other', row())).toBe(false)
    // missing / malformed source
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row({ sourceId: '' }))).toBe(false)
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row({ sourceId: 7 }))).toBe(false)
    expect(isRegistrationSettlementRow(`ptx_${REG}`, row({ sourceType: undefined }))).toBe(false)
    expect(isRegistrationSettlementRow(`ptx_${REG}`, null)).toBe(false)
  })
})

describe('credit time — only a registration awaiting approval is approval-held', () => {
  it('pending ⇒ held; confirmed / any other status / missing registration ⇒ not', () => {
    expect(registrationAwaitsApproval({ exists: true, status: 'pending' })).toBe(true)
    for (const status of ['confirmed', 'cancelled', 'rejected', 'waitlisted', undefined, null, 'PENDING'])
      expect(registrationAwaitsApproval({ exists: true, status }), String(status)).toBe(false)
    expect(registrationAwaitsApproval({ exists: false, status: 'pending' })).toBe(false)
  })
})

describe('release time — the approval marker and the registration status are both checked', () => {
  const at = (r: Record<string, unknown>, registration: { exists: boolean; status?: unknown } | null, id = `ptx_${REG}`) =>
    decideApprovalAtRelease({ docId: id, row: r, registration })
  it('an approval marker is never released, whatever the registration says', () => {
    expect(at(row({ approvalHold: HOLD }), { exists: true, status: 'pending' })).toEqual({ action: 'hold', reason: 'approval_hold_present' })
    expect(at(row({ approvalHold: HOLD }), { exists: true, status: 'confirmed' })).toEqual({ action: 'hold', reason: 'approval_hold_present' })
    expect(at(row({ approvalHold: HOLD }), null)).toEqual({ action: 'hold', reason: 'approval_hold_present' })
  })
  it('a legacy row (no marker) whose registration still awaits approval is converted, not released', () => {
    expect(at(row(), { exists: true, status: 'pending' })).toEqual({ action: 'hold', reason: 'legacy_awaiting_approval' })
  })
  it('an approved registration, and every non-registration row, release exactly as before', () => {
    expect(at(row(), { exists: true, status: 'confirmed' })).toEqual({ action: 'release' })
    // F-01 follow-up (owner decision) — a MISSING registration no longer releases by default: see the integrity suite
    expect(at(row(), { exists: false })).toMatchObject({ action: 'integrity_hold', reason: 'registration_missing' })
    expect(at({ sourceType: 'donation', sourceId: 'd1', status: 'completed', releaseStatus: 'pending' }, null, 'ptx_d1')).toEqual({ action: 'release' })
    // a reversal row is never treated as the registration's own row, even if the registration is pending
    expect(at(row({ parentTransactionId: `ptx_${REG}` }), { exists: true, status: 'pending' }, 'ptx_rev')).toEqual({ action: 'release' })
  })
})

describe('approval — removes the approval restriction only', () => {
  it('approval-held only ⇒ back to pending (the normal release on the original paidAt)', () => {
    expect(releaseStateOnApproval(row({ releaseStatus: 'held', approvalHold: HOLD }))).toEqual({ removeApprovalHold: true, releaseStatus: 'pending' })
  })
  it('an active refund review or manual-refund hold keeps the row held', () => {
    expect(releaseStateOnApproval(row({ releaseStatus: 'held', approvalHold: HOLD, releaseHold: { reason: 'refund_review', refundIds: ['r1'] } })))
      .toEqual({ removeApprovalHold: true, releaseStatus: null })
    expect(releaseStateOnApproval(row({ releaseStatus: 'held', approvalHold: HOLD, manualRefundHold: { refundId: 'm1' } })))
      .toEqual({ removeApprovalHold: true, releaseStatus: null })
  })
  it('a reversed / released / unexpected row is never moved to pending (only the marker goes)', () => {
    expect(releaseStateOnApproval(row({ status: 'refunded', releaseStatus: 'held', approvalHold: HOLD }))).toEqual({ removeApprovalHold: true, releaseStatus: null })
    expect(releaseStateOnApproval(row({ releaseStatus: 'released', approvalHold: HOLD }))).toEqual({ removeApprovalHold: true, releaseStatus: null })
    expect(releaseStateOnApproval(row({ releaseStatus: 'pending', approvalHold: HOLD }))).toEqual({ removeApprovalHold: true, releaseStatus: null })
  })
  it('no marker / no row ⇒ nothing to change (auto-confirmed, already approved, or credit not yet written)', () => {
    expect(releaseStateOnApproval(row())).toBeNull()
    expect(releaseStateOnApproval(row({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } }))).toBeNull()
    expect(releaseStateOnApproval(null)).toBeNull()
    expect(releaseStateOnApproval(undefined)).toBeNull()
  })
})

describe('refund-hold lift — never lifts an approval hold', () => {
  it('approval-held stays held; otherwise the lift returns the row to pending as before', () => {
    expect(releaseStatusAfterRefundHoldLift(row({ releaseStatus: 'held', approvalHold: HOLD, releaseHold: { reason: 'refund_review' } }))).toBe('held')
    expect(releaseStatusAfterRefundHoldLift(row({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' } }))).toBe('pending')
  })
})

describe('source contracts', () => {
  it('credit: the approval decision is made on the registration read INSIDE the credit transaction, before the first write', () => {
    const ptx = code('lib/firebase/firestore/platformTransactions.ts')
    const fn = ptx.slice(ptx.indexOf('export async function recordPlatformTransactionAndCredit('), ptx.indexOf('export async function createPlatformTransaction('))
    const regRead = fn.indexOf("tx.get(adminDb.collection('registrations').doc(data.sourceId))")
    const decide = fn.indexOf("awaitingApproval = registrationAwaitsApproval({ exists: regSnap.exists, status: regSnap.get('status') })")
    const firstWrite = fn.indexOf('tx.set(')
    expect(regRead).toBeGreaterThan(0)
    expect(decide).toBeGreaterThan(regRead)
    expect(decide).toBeLessThan(firstWrite)
    expect(fn).toContain("releaseStatus: hold || awaitingApproval || integrity ? 'held' : 'pending'")
    expect(fn).toContain('...(awaitingApproval ? { approvalHold: { registrationId: data.sourceId, heldAt: FieldValue.serverTimestamp() }')
    // the decision is inside the registration-only branch: donations never read it
    expect(fn.indexOf('if (isRegistration) {')).toBeLessThan(decide)
    // F-02 unchanged: the refund hold is still written in its own field
    expect(fn).toContain("releaseHold: { reason: 'refund_review', refundIds: hold.refundIds")
  })
  it('approval: the ledger row is read before any write and the marker is removed in the SAME transaction', () => {
    const regs = code('lib/firebase/firestore/registrations.ts')
    const fn = regs.slice(regs.indexOf('export async function approveRegistration('), regs.indexOf('export async function rejectRegistration('))
    const read = fn.indexOf('txn.get(ptxRef)')
    const firstWrite = fn.indexOf('txn.update(regRef')
    const lift = fn.indexOf('approvalHold: FieldValue.delete()')
    expect(fn).toContain("const ptxRef     = adminDb.collection('platformTransactions').doc(`ptx_${registrationId}`)")
    expect(read).toBeGreaterThan(0)
    expect(read).toBeLessThan(firstWrite)
    expect(lift).toBeGreaterThan(firstWrite)
    expect(fn).toContain('releaseStateOnApproval(ptxSnap.exists ? ptxSnap.data() : null)')
    expect(fn.slice(firstWrite)).not.toMatch(/txn\.get\(/)
    // the refund block still refuses before anything is read or written
    expect(fn.indexOf('if (refundBlock) throw new PaymentNotApprovableError(refundBlock)')).toBeLessThan(read)
  })
  it('release: the approval check reads the registration inside the release transaction, before the wallet and any write', () => {
    const rel = code('lib/settlements/releaseFunds.ts')
    const regRead = rel.indexOf('await tx.get(adminDb.doc(`registrations/${rowData.sourceId}`))')
    const decide = rel.indexOf('const approval = decideApprovalAtRelease({')
    const walletRead = rel.indexOf('const walletSnap = await tx.get(walletRef)')
    const flip = rel.indexOf("releaseStatus: 'released' satisfies ReleaseStatus")
    expect(regRead).toBeGreaterThan(rel.indexOf("if (fresh.status !== 'completed') throw new Error('TX_GONE')"))
    expect(decide).toBeGreaterThan(regRead)
    expect(walletRead).toBeGreaterThan(decide)
    expect(flip).toBeGreaterThan(walletRead)
    expect(rel).toContain('isRegistrationSettlementRow(txDoc.id, rowData)')
    expect(rel).toContain("if ('approvalHeld' in out) { approvalHeld += 1; continue }")
  })
  it('refund-hold lift: the release status after a lift comes from the approval rule, in the transaction and the audit row', () => {
    const rev = code('lib/settlements/refundHoldReview.ts')
    expect(rev).toContain('const statusAfterLift = releaseStatusAfterRefundHoldLift(ptx)')
    expect(rev).toContain('releaseStatus: statusAfterLift,\n      releaseHold: FieldValue.delete(),')
    expect(rev).toContain("releaseStatusAfter: statusAfterLift")
    expect(rev).not.toMatch(/releaseStatus: 'pending',\n\s+releaseHold: FieldValue\.delete\(\)/)
  })
  it('the other hold-removal paths only return to pending rows they held themselves (never an approval-held one)', () => {
    // manual refund: holds — and later un-holds — only a row that was 'pending' when it was requested
    const manual = code('lib/refunds/manualRefunds.ts')
    expect(manual).toContain("const holdSettlement = ptx.releaseStatus === 'pending'")
    expect(manual).toContain('const ourHold = rec.heldSettlement && ptx.manualRefundHold?.refundId === rec.id')
    expect(manual).toContain('if (ptx && rec.heldSettlement && ptx.manualRefundHold?.refundId === rec.id) {')
    // full-refund closure: only a REVERSED row ('refunded' — never released by the job)
    const reg = code('lib/refunds/registrationRefunds.ts')
    expect(reg).toContain("if (ptx.status !== 'refunded') return { closed: false, why: 'not_reversed' }")
  })
})
