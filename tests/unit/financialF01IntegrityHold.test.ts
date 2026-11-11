// F-01 follow-up — a registration settlement row whose registration is MISSING releases only on an intent that
// proves approvalMode 'auto'; everything else is integrity-held. Event deletion is refused while registration
// money is unsettled. The pure rules (lib/settlements/approvalHold.ts) and the source contracts. Behaviour on real
// Firestore: tests/emulator/financialF01IntegrityHold.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  intentApprovalEvidence, integrityHoldAtCredit, decideApprovalAtRelease, releaseStateOnApproval,
  releaseStatusAfterRefundHoldLift, heldRowKinds, ledgerIntentId,
} from '@/lib/settlements/approvalHold'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const REG = 'reg_1'
const ID = `ptx_${REG}`
const row = (o: Record<string, unknown> = {}) => ({
  sourceType: 'registration', sourceId: REG, status: 'completed', releaseStatus: 'pending',
  gatewayOrderId: 'order_1', gatewayPaymentId: 'pay_1', organizerUid: 'org_1', ...o,
})
const intent = (o: Record<string, unknown> = {}) => ({ exists: true, data: { registrationId: REG, paymentId: 'pay_1', organizerUid: 'org_1', approvalMode: 'auto', ...o } })
const MISSING = { exists: false }

describe('intent evidence — only a consistent intent saying "auto" proves ordinary eligibility', () => {
  it('auto, consistent ⇒ verified', () => {
    expect(intentApprovalEvidence(row(), intent())).toEqual({ verdict: 'auto' })
    // a side that does not record payment / organizer is not a conflict
    expect(intentApprovalEvidence(row(), intent({ paymentId: undefined, organizerUid: undefined }))).toEqual({ verdict: 'auto' })
  })
  it('manual / no mode / unreadable mode ⇒ unverified, with the observed mode', () => {
    expect(intentApprovalEvidence(row(), intent({ approvalMode: 'manual' }))).toEqual({ verdict: 'unverified', evidence: 'intent_manual', approvalMode: 'manual' })
    expect(intentApprovalEvidence(row(), intent({ approvalMode: undefined }))).toEqual({ verdict: 'unverified', evidence: 'intent_approval_mode_missing', approvalMode: null })
    expect(intentApprovalEvidence(row(), intent({ approvalMode: null }))).toEqual({ verdict: 'unverified', evidence: 'intent_approval_mode_missing', approvalMode: null })
    for (const m of [42, 'AUTO', '', true, {}]) expect(intentApprovalEvidence(row(), intent({ approvalMode: m })), String(m)).toEqual({ verdict: 'unverified', evidence: 'intent_approval_mode_unreadable', approvalMode: null })
  })
  it('missing / unreadable intent, or no usable order id ⇒ unverified', () => {
    expect(intentApprovalEvidence(row(), MISSING)).toMatchObject({ verdict: 'unverified', evidence: 'intent_missing' })
    expect(intentApprovalEvidence(row(), null)).toMatchObject({ verdict: 'unverified', evidence: 'intent_missing' })
    for (const data of [undefined, null, 'x', 7, []]) expect(intentApprovalEvidence(row(), { exists: true, data }), String(data)).toMatchObject({ verdict: 'unverified', evidence: 'intent_unreadable' })
    for (const gatewayOrderId of [undefined, '', 'a/b', 7]) expect(intentApprovalEvidence(row({ gatewayOrderId }), intent()), String(gatewayOrderId)).toMatchObject({ verdict: 'unverified', evidence: 'order_id_missing' })
    expect(ledgerIntentId(row())).toBe('order_1')
    expect(ledgerIntentId(row({ gatewayOrderId: 'a/b' }))).toBeNull()
  })
  it('an intent of ANOTHER registration / payment / organizer is a conflict, even if it says auto', () => {
    expect(intentApprovalEvidence(row(), intent({ registrationId: 'other' }))).toEqual({ verdict: 'unverified', evidence: 'intent_identity_mismatch', approvalMode: 'auto' })
    expect(intentApprovalEvidence(row(), intent({ registrationId: undefined }))).toMatchObject({ evidence: 'intent_identity_mismatch' })
    expect(intentApprovalEvidence(row(), intent({ paymentId: 'pay_2' }))).toMatchObject({ evidence: 'intent_identity_mismatch' })
    expect(intentApprovalEvidence(row(), intent({ organizerUid: 'org_2' }))).toMatchObject({ evidence: 'intent_identity_mismatch' })
  })
})

describe('credit time — the integrity hold for a missing registration', () => {
  const at = (r: Record<string, unknown>, registrationExists: boolean, i: Parameters<typeof integrityHoldAtCredit>[0]['intent'], id = ID) =>
    integrityHoldAtCredit({ docId: id, row: r, registrationExists, intent: i })
  it('registration present, or a non-registration-settlement row ⇒ no integrity hold', () => {
    expect(at(row(), true, MISSING)).toBeNull()
    expect(at({ ...row(), sourceType: 'donation' }, false, MISSING)).toBeNull()
    expect(at(row({ parentTransactionId: ID }), false, MISSING, 'ptx_rev')).toBeNull()
  })
  it('missing registration: auto ⇒ none; manual / missing / unreadable / conflicting ⇒ held, with the evidence', () => {
    expect(at(row(), false, intent())).toBeNull()
    expect(at(row(), false, intent({ approvalMode: 'manual' }))).toEqual({ reason: 'registration_missing', approvalMode: 'manual', evidence: 'intent_manual' })
    expect(at(row(), false, MISSING)).toEqual({ reason: 'registration_missing', approvalMode: null, evidence: 'intent_missing' })
    expect(at(row(), false, { exists: true, data: null })).toEqual({ reason: 'registration_missing', approvalMode: null, evidence: 'intent_unreadable' })
    expect(at(row(), false, intent({ registrationId: 'x' }))).toEqual({ reason: 'registration_missing', approvalMode: 'auto', evidence: 'intent_identity_mismatch' })
  })
})

describe('release time — the same rule, and existing markers win', () => {
  const at = (r: Record<string, unknown>, registration: { exists: boolean; status?: unknown } | null, i?: Parameters<typeof integrityHoldAtCredit>[0]['intent']) =>
    decideApprovalAtRelease({ docId: ID, row: r, registration, intent: i })
  it('missing registration: auto ⇒ release; anything else ⇒ integrity hold', () => {
    expect(at(row(), MISSING, intent())).toEqual({ action: 'release' })
    expect(at(row(), MISSING, intent({ approvalMode: 'manual' }))).toEqual({ action: 'integrity_hold', reason: 'registration_missing', approvalMode: 'manual', evidence: 'intent_manual' })
    expect(at(row(), MISSING, MISSING)).toEqual({ action: 'integrity_hold', reason: 'registration_missing', approvalMode: null, evidence: 'intent_missing' })
    expect(at(row(), MISSING)).toMatchObject({ action: 'integrity_hold', evidence: 'intent_missing' })
    // a registration row whose registration was not read is never treated as present
    expect(at(row(), null, intent({ approvalMode: 'manual' }))).toMatchObject({ action: 'integrity_hold' })
  })
  it('an integrity marker is never released — even if the registration reappears; the approval marker is checked first', () => {
    const ih = { reason: 'registration_missing', approvalMode: 'manual', evidence: 'intent_manual' }
    expect(at(row({ integrityHold: ih }), { exists: true, status: 'confirmed' })).toEqual({ action: 'integrity_hold', reason: 'integrity_hold_present', approvalMode: 'manual', evidence: 'intent_manual' })
    expect(at(row({ integrityHold: ih, approvalHold: { registrationId: REG } }), MISSING)).toEqual({ action: 'hold', reason: 'approval_hold_present' })
  })
  it('donations and other rows are untouched', () => {
    expect(decideApprovalAtRelease({ docId: 'ptx_d1', row: { sourceType: 'donation', sourceId: 'd1' }, registration: null })).toEqual({ action: 'release' })
  })
})

describe('the other hold transitions keep an integrity hold', () => {
  const ih = { integrityHold: { reason: 'registration_missing' } }
  it('approval removes only the approval marker; the row stays held', () => {
    expect(releaseStateOnApproval(row({ releaseStatus: 'held', approvalHold: { registrationId: REG }, ...ih }))).toEqual({ removeApprovalHold: true, releaseStatus: null })
  })
  it('a refund-hold lift leaves an integrity-held row held', () => {
    expect(releaseStatusAfterRefundHoldLift(row({ releaseStatus: 'held', releaseHold: { reason: 'refund_review' }, ...ih }))).toBe('held')
  })
  it('held rows are classified by every hold they carry; "other" only when none of the three', () => {
    expect(heldRowKinds(row({ releaseHold: { reason: 'refund_review' }, approvalHold: {} }))).toEqual({ refundReview: true, awaitingApproval: true, integrity: false, other: false })
    expect(heldRowKinds(row(ih))).toEqual({ refundReview: false, awaitingApproval: false, integrity: true, other: false })
    expect(heldRowKinds(row({ releaseHold: { reason: 'refund_reversal_pending' } }))).toMatchObject({ refundReview: false, other: true })
    expect(heldRowKinds(row({ manualRefundHold: { refundId: 'm' } }))).toMatchObject({ other: true })
  })
})

describe('source contracts', () => {
  it('credit: the integrity decision uses the registration + intent read INSIDE the credit transaction, before the first write', () => {
    const ptx = code('lib/firebase/firestore/platformTransactions.ts')
    const fn = ptx.slice(ptx.indexOf('export async function recordPlatformTransactionAndCredit('), ptx.indexOf('export async function createPlatformTransaction('))
    const decide = fn.indexOf('integrity = integrityHoldAtCredit({')
    expect(decide).toBeGreaterThan(fn.indexOf("tx.get(adminDb.collection('paymentIntents').doc(orderId))"))
    expect(decide).toBeLessThan(fn.indexOf('tx.set('))
    expect(fn).toContain("releaseStatus: hold || awaitingApproval || integrity ? 'held' : 'pending'")
    // its own key: never written over releaseHold / approvalHold
    expect(fn).toContain("...(integrity ? { integrityHold: { ...integrity, detectedAt: FieldValue.serverTimestamp(), detectedBy: 'credit' } satisfies IntegrityHold } : {}),")
    expect(fn).toContain("releaseHold: { reason: 'refund_review', refundIds: hold.refundIds")
  })
  it('release: the intent is read inside the release transaction, only when the registration is missing, before the wallet', () => {
    const rel = code('lib/settlements/releaseFunds.ts')
    const intentRead = rel.indexOf('await tx.get(adminDb.doc(`paymentIntents/${intentId}`))')
    expect(rel).toContain('const intentId = regSnap && !regSnap.exists ? ledgerIntentId(rowData) : null')
    expect(intentRead).toBeGreaterThan(rel.indexOf('await tx.get(adminDb.doc(`registrations/${rowData.sourceId}`))'))
    expect(intentRead).toBeLessThan(rel.indexOf('const walletSnap = await tx.get(walletRef)'))
    expect(rel).toContain("if (approval.action === 'integrity_hold') {")
    expect(rel).toContain('...(rowData.integrityHold ? {} : {')
    expect(rel).toContain("if ('integrityHeld' in out) { integrityHeld += 1; continue }")
  })
  it('the reports use the job\'s rule; health counts refund-review holds by their own marker', () => {
    // P2.1B — the preview's computation moved to lib/settlements/releasePreview.ts (the route calls it; same response)
    expect(code('lib/settlements/releasePreview.ts')).toContain('decideApprovalForRows(eligibleSnap.docs.map(')
    expect(code('app/api/admin/finance/release-preview/route.ts')).toContain('computeReleasePreview()')
    expect(code('lib/reconciliation/stuckReleases.ts')).toContain('const decisions = await decideApprovalForRows(page.docs.map(')
    const health = code('lib/operations/healthMetrics.ts')
    expect(health).toContain("countOf(col('platformTransactions').where('releaseHold.reason', '==', 'refund_review')),")
    expect(health).not.toContain("countOf(col('platformTransactions').where('releaseStatus', '==', 'held')),")
    expect(health).toContain('readHeldSettlementBreakdown().catch(() => null)')
  })
  it('event deletion: the financial gate runs before anything is deleted and again before the event record', () => {
    const route = code('app/api/organizer/events/[eventId]/route.ts')
    const DELETE = route.slice(route.indexOf('export async function DELETE('))
    const gate = DELETE.indexOf('await checkEventDeletionFinancials({ eventSlug: slug, organizerUid: uid })')
    expect(gate).toBeGreaterThan(DELETE.indexOf('isReviewClosed(draft)'))
    expect(gate).toBeLessThan(DELETE.indexOf('runEventDeletion(target,'))
    expect(DELETE).toContain('beforeAnchor: async () => {')
    const del = code('lib/events/eventDeletion.ts')
    expect(del).toContain("manifest[progress.step]?.label === 'eventDraft'")
    // the anchors are still the last two steps, so the re-check runs before both
    expect(del.indexOf("{ kind: 'doc', label: 'eventDraft'")).toBeLessThan(del.indexOf("{ kind: 'doc', label: 'events',"))
    const guard = code('lib/events/eventDeletionFinancialGuard.ts')
    expect(guard).toContain("return { ok: false, status: 503, code: 'FINANCIAL_CHECK_UNAVAILABLE',")
    expect(guard).toContain('isRegistrationSettlementRow(d.id, d.data())')
    // financial records are still never deleted by the event deletion
    expect(del).toMatch(/RETAINED_COLLECTIONS = \[\s*'platformTransactions'/)
  })
})
