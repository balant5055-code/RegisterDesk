// Financial remediation · Phase 1 — P2-10 (refund-held units are never spendable) and P2-8 (licence
// refund vs event-service refund guard). Pure rule + source-level placement. Behaviour on real
// Firestore: tests/emulator/whatsappAcceptanceRefundHold.emu.test.ts and
// tests/emulator/licenceServiceRefundGuard.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))

import { spendableUnits, availableUnits, ledgerLine, heldRefundUnits, type ServiceLedgerDoc } from '@/lib/licensing/serviceAllowanceLedger'
import { guardedRefundRequestIds, guardedLicenceEventId, resolveGuardKey, requestIdentityMismatch } from '@/lib/wallet/serviceRefundGuard'
import { assessLicenceRefund, outstandingCarriedIn } from '@/lib/licensing/licenceRefundAssessment'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const doc = (whatsapp: Record<string, number>, held?: number) =>
  ({ whatsapp, ...(held !== undefined ? { refundHold: { orderId: 'lic_x', units: { whatsapp: held } } } : {}) }) as unknown as ServiceLedgerDoc

describe('P2-10 · spendableUnits = available − refund-held, never negative', () => {
  it('no refund hold ⇒ every available unit is spendable', () => {
    expect(spendableUnits(doc({ purchased: 10, consumed: 4 }), 'whatsapp')).toBe(6)
  })
  it('an active refund hold removes exactly the held units', () => {
    expect(spendableUnits(doc({ purchased: 10, consumed: 4 }, 3), 'whatsapp')).toBe(3)
  })
  it('a hold covering every available unit ⇒ nothing spendable (and never negative)', () => {
    expect(spendableUnits(doc({ purchased: 10, consumed: 4 }, 6), 'whatsapp')).toBe(0)
    expect(spendableUnits(doc({ purchased: 10, consumed: 4 }, 9), 'whatsapp')).toBe(0)
  })
  it('carried / refunded units follow availableUnits; other services are unaffected by a WhatsApp hold', () => {
    const d = { whatsapp: { purchased: 5, consumed: 1, carriedIn: 3, carriedOut: 1, refunded: 1 }, certificates: { purchased: 4, consumed: 0 }, refundHold: { orderId: 'o', units: { whatsapp: 2 } } } as unknown as ServiceLedgerDoc
    expect(spendableUnits(d, 'whatsapp')).toBe(availableUnits(ledgerLine(d, 'whatsapp')) - heldRefundUnits(d, 'whatsapp'))
    expect(spendableUnits(d, 'certificates')).toBe(4)
  })
  it('no ledger ⇒ 0', () => { expect(spendableUnits(undefined, 'whatsapp')).toBe(0) })
})

describe('P2-10 · every unit-taking acceptance path uses it', () => {
  const src = code('lib/whatsapp/acceptance.ts')
  it('late transactional acceptance and broadcast charge-back both use spendableUnits (no raw availableUnits left)', () => {
    expect(src).toContain("const available = f.draftId && ledgerSnap?.exists ? spendableUnits(ledgerSnap.data() as ServiceLedgerDoc, 'whatsapp') : 0")
    expect(src).toContain("if (spendableUnits(allowanceSnap.data() as ServiceLedgerDoc, 'whatsapp') >= units) {")
    expect(src).not.toMatch(/availableUnits\(/)
  })
  it('the send path keeps its own identical rule (decideReserve subtracts heldRefundUnits)', () => {
    // OP-A3 · LIC-1 — `unavailableUnits` = heldRefundUnits (the licence-refund hold) + the external-reversal hold.
    const ledgerSrc = code('lib/licensing/serviceAllowanceLedger.ts')
    expect(ledgerSrc).toContain('if (availableUnits(l) - unavailableUnits(ledger, service) >= quantity) return { mode: \'allowance\', already: false }')
    expect(ledgerSrc).toMatch(/export function unavailableUnits[\s\S]{0,200}return heldRefundUnits\(d, service\) \+ reversalHeldUnits\(d, service\)/)
  })
})

describe('P2-8 · the service-refund guard', () => {
  it('reads the guard list defensively', () => {
    expect(guardedRefundRequestIds({ refundRequestIds: ['a', '', 7, 'b'] })).toEqual(['a', 'b'])
    expect(guardedRefundRequestIds(undefined)).toEqual([])
    expect(guardedRefundRequestIds({ refundRequestIds: 'x' })).toEqual([])
  })
  it('reads the licence-refund claim marker defensively', () => {
    expect(guardedLicenceEventId({ licenceRefund: { eventId: 'ev-1', attemptId: 'a' } })).toBe('ev-1')
    expect(guardedLicenceEventId({ licenceRefund: { eventId: 'bad/slug' } })).toBeNull()
    expect(guardedLicenceEventId({})).toBeNull()
    expect(guardedLicenceEventId(undefined)).toBeNull()
  })
  it('ONE canonical draft id — activation order and live event must agree (else null: fail closed); never a slug from the draft', () => {
    expect(resolveGuardKey({ orderId: 'lic_draft1', liveDraftId: 'draft1', eventId: 'slug-a' })).toBe('draft1')
    expect(resolveGuardKey({ orderId: 'lic_draft1', liveDraftId: 'other', eventId: 'slug-a' })).toBeNull()
    expect(resolveGuardKey({ orderId: 'lic_draft1', liveDraftId: undefined, eventId: 'slug-a' })).toBe('draft1')
    expect(resolveGuardKey({ orderId: 'ord_legacy', liveDraftId: 'draft2', eventId: 'slug-a' })).toBe('draft2')
    expect(resolveGuardKey({ orderId: null, liveDraftId: undefined, eventId: 'slug-a' })).toBe('slug-a')
    expect(resolveGuardKey({ orderId: 'lic_', liveDraftId: 'bad/id', eventId: 'slug-a' })).toBe('slug-a')
    expect(resolveGuardKey({ orderId: null, liveDraftId: null, eventId: 'bad/slug' })).toBeNull()
  })
  it('request side: the request’s draft must BE the canonical draft of the event it acts on', () => {
    const m = (o: Partial<Parameters<typeof requestIdentityMismatch>[0]>) =>
      requestIdentityMismatch({ draftId: 'd1', slug: 'ev', liveDraftId: 'd1', licenceOrderId: 'lic_d1', licenceForeign: false, ...o })
    expect(m({})).toBe(false)
    expect(m({ slug: null })).toBe(false)                                         // no live event / licence of its own
    expect(m({ licenceOrderId: 'lic_d2' })).toBe(true)                            // licence bought by another draft
    expect(m({ liveDraftId: undefined, licenceOrderId: 'lic_d2' })).toBe(true)    // a second draft claiming the slug
    expect(m({ liveDraftId: undefined, licenceOrderId: null })).toBe(true)        // legacy: canonical = slug 'ev' ≠ d1
    expect(m({ liveDraftId: undefined, licenceOrderId: null, slug: 'd1' })).toBe(false)
    expect(m({ licenceForeign: true })).toBe(true)
  })
  it('carried-in credits: exactly what stays usable after the refund retires the own unused units (own units are used first, as the retire rule reads it)', () => {
    expect(outstandingCarriedIn({ purchased: 5, carriedIn: 3, consumed: 0, carriedOut: 0, refunded: 0 })).toBe(3)
    expect(outstandingCarriedIn({ purchased: 5, carriedIn: 10, consumed: 0, carriedOut: 10, refunded: 0 })).toBe(5)
    expect(outstandingCarriedIn({ purchased: 5, carriedIn: 0, consumed: 0, carriedOut: 0, refunded: 0 })).toBe(0)
    expect(outstandingCarriedIn({ purchased: 5, carriedIn: 10, consumed: 3, carriedOut: 0, refunded: 0 })).toBe(10)
    expect(outstandingCarriedIn({ purchased: 5, carriedIn: 10, consumed: 12, carriedOut: 0, refunded: 0 })).toBe(3)
    expect(outstandingCarriedIn({ purchased: 0, carriedIn: 4, consumed: 4, carriedOut: 0, refunded: 0 })).toBe(0)
    expect(outstandingCarriedIn({ purchased: 2, carriedIn: 4, consumed: 0, carriedOut: 3, refunded: 2 })).toBe(1)
  })
  it('the licence-refund assessment requires review for outstanding carried-in credits — even when no money moves', () => {
    const base = { licence: { commercialModel: 'capacity' }, order: null, orderId: null, organizerUid: 'u', eventCapacity: 100, sold: 0, ledger: null, walletChargePaise: 0 }
    expect(assessLicenceRefund(base).conflicts).toEqual([])
    const a = assessLicenceRefund({ ...base, carriedInOutstanding: { whatsapp: 7, certificates: 0 } })
    expect(a.conflicts.map(c => c.code)).toEqual(['CARRIED_IN_UNITS_OUTSTANDING'])
    expect(a.conflicts[0].message).toMatch(/7 whatsapp unit\(s\) carried in/)
  })
  it('the licence-refund claim reads the guard AND queries existing REFUND requests INSIDE its transaction, before any write; then writes its marker', () => {
    const src = code('lib/admin/licenseAdminService.ts')
    const claim = src.indexOf('const claimed = await adminDb.runTransaction')
    const key = src.indexOf('const guardKey = resolveGuardKey({ orderId: doc.orderId, liveDraftId: evData?.draftId, eventId })')
    expect(src).toContain("throw new LicenseActionError(IDENTITY_MISMATCH_MESSAGE, 409, { code: 'EVENT_IDENTITY_MISMATCH' })")
    const guardRead = src.indexOf("txn.get(serviceRefundGuardRef(guardKey)), openRefunds('sourceDraftId', guardKey), openRefunds('sourceSlug', eventId)")
    const firstWrite = src.indexOf("status: 'refunding', refundAttemptId: attemptId")
    const marker = src.indexOf('draftId: guardKey, licenceRefund: { eventId, orderId: doc.orderId ?? null, attemptId')
    expect(claim).toBeGreaterThan(-1)
    expect(key).toBeGreaterThan(claim)
    expect(guardRead).toBeGreaterThan(key)
    expect(firstWrite).toBeGreaterThan(guardRead)
    expect(marker).toBeGreaterThan(firstWrite)
    // Refund requests only, one is enough: other requests can never crowd an old refund out.
    // Phase 6 — every status in which a refund is open or holds retired units / committed money.
    expect(src).toContain("const BLOCKING_SERVICE_REFUND_STATUSES = ['submitted', ...REFUND_UNITS_RETIRED_STATUSES]")
    expect(src).toContain(".where(field, '==', value).where('kind', '==', 'refund').where('status', 'in', BLOCKING_SERVICE_REFUND_STATUSES).limit(1))")
    expect(src).toContain(".where('sourceDraftId', '==', draftKey).where('kind', '==', 'refund').where('status', 'in', BLOCKING_SERVICE_REFUND_STATUSES).limit(1).get()")
    expect(src).not.toMatch(/'walletServiceRequests'\)[^\n]*\.limit\(10\)/)
  })
  it('every submission refuses during a licence refund (source guard, and a carry-forward destination); only refunds go on the guard list', () => {
    const src = code('lib/wallet/serviceRequests.ts')
    expect(src).toContain('if (rec.ledger?.refundHold || rec.licence?.refundHold || await txnLicenceRefundInFlight(txn, draftId)) {')
    expect(src).toContain('if (dest && await txnLicenceRefundInFlight(txn, dest.draftId)) {')
    expect(src).toContain("refundRequestIds: FieldValue.arrayUnion(...refs.map(r => r.id))")
    expect(src).toMatch(/if \(kind === 'refund'\) \{\n\s+txn\.set\(serviceRefundGuardRef\(draftId\)/)
  })
  it('a rejection removes its id; approval checks the source guard, and a carry-forward the destination too', () => {
    const src = code('lib/wallet/serviceRequests.ts')
    expect(src).toContain('refundRequestIds: FieldValue.arrayRemove(id)')
    expect(src).toContain('if (rec.ledger?.refundHold || rec.licence?.refundHold || await txnLicenceRefundInFlight(txn, r.sourceDraftId)) {')
    expect(src).toContain('|| await txnLicenceRefundInFlight(txn, r.destinationDraftId))) {')
  })
})
