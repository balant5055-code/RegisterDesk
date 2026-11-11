// Financial remediation · Phase 8 (P2-6) — the delivered-photo consumption rule (pure), the licence-refund
// conflict, and the source contracts (delivery recorded in the promotion transaction, kept on deletion,
// read inside the refund transactions). Behaviour: tests/emulator/financialPhase8PhotoDelivery.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: () => ({ doc: () => ({}) }) } }))

import { photoConsumption, photoUnitsUsed, type PhotoDeliveryState } from '@/features/media-studio/repositories/photoDeliveryLedger'
import { assessLicenceRefund } from '@/lib/licensing/licenceRefundAssessment'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const genesis = (o: Partial<PhotoDeliveryState> = {}): PhotoDeliveryState => ({ origin: 'genesis', releasedDelivered: 0, anomalies: 0, ...o })

describe('photo consumption for refunds', () => {
  it('consumed = held + delivered-then-deleted on a complete history', () => {
    expect(photoConsumption({ lockExists: true, held: 3, delivery: genesis({ releasedDelivered: 4 }) })).toMatchObject({ status: 'verified', consumed: 7 })
    expect(photoConsumption({ lockExists: true, held: 0, delivery: genesis({ releasedDelivered: 2 }), readyNow: 0, deliveryRecords: 2 })).toMatchObject({ status: 'verified', consumed: 2 })
    expect(photoConsumption({ lockExists: false, held: null, delivery: null, assetsEver: 0 })).toMatchObject({ status: 'verified', consumed: 0 })
  })
  it('history from before the record existed is incomplete — never unused', () => {
    expect(photoConsumption({ lockExists: true, held: 2, delivery: null })).toMatchObject({ status: 'incomplete', consumed: null, held: 2 })
    expect(photoConsumption({ lockExists: true, held: 2, delivery: genesis({ origin: 'legacy' }) })).toMatchObject({ status: 'incomplete' })
    expect(photoConsumption({ lockExists: false, held: null, delivery: null, assetsEver: 3 })).toMatchObject({ status: 'incomplete' })
    expect(photoConsumption({ lockExists: false, held: null, delivery: null, assetsEver: null })).toMatchObject({ status: 'incomplete' })
  })
  it('malformed or disagreeing records are contradictory', () => {
    expect(photoConsumption({ lockExists: true, held: null, delivery: genesis() })).toMatchObject({ status: 'contradictory' })
    expect(photoConsumption({ lockExists: true, held: 1, delivery: genesis({ releasedDelivered: null }) })).toMatchObject({ status: 'contradictory' })
    expect(photoConsumption({ lockExists: true, held: 1, delivery: genesis({ anomalies: 1 }) })).toMatchObject({ status: 'contradictory' })
    expect(photoConsumption({ lockExists: true, held: 1, delivery: genesis(), readyNow: 2 })).toMatchObject({ status: 'contradictory' })
    expect(photoConsumption({ lockExists: true, held: 2, delivery: genesis({ releasedDelivered: 1 }), readyNow: 2, deliveryRecords: 2 })).toMatchObject({ status: 'contradictory' })
  })
  it('the units a refund counts as used never drop below the units held', () => {
    expect(photoUnitsUsed({ status: 'verified', consumed: 5, held: 2, releasedDelivered: 3, reason: null })).toBe(5)
    expect(photoUnitsUsed({ status: 'incomplete', consumed: null, held: 4, releasedDelivered: null, reason: 'x' })).toBe(4)
  })
})

describe('the licence-refund assessment', () => {
  const base = {
    licence: { commercialModel: 'capacity' }, orderId: 'lic_d', organizerUid: 'u', eventCapacity: 250, sold: 0, walletChargePaise: 0,
    order: { status: 'paid', razorpayPaymentId: 'pay', amountPaise: 17_700, serviceItems: [{ service: 'media', quantity: 5 }] },
    ledger: { organizerUid: 'u', appliedOrders: { lic_d: true }, lines: { media: { purchased: 5, consumed: 0, carriedOut: 0, refunded: 0 } } },
  }
  it('an unverifiable photo history is a PHOTO_HISTORY_UNVERIFIED conflict', () => {
    expect(assessLicenceRefund({ ...base, photoHistoryProblem: 'legacy' }).conflicts.map(c => c.code)).toEqual(['PHOTO_HISTORY_UNVERIFIED'])
    expect(assessLicenceRefund(base).conflicts).toEqual([])
  })
})

describe('source contracts', () => {
  const repo = code('features/media-studio/repositories/assetRepo.ts')
  it('the delivery record is read before the MC-03 hook and created (never overwritten) with the ready write', () => {
    const reg = repo.slice(repo.indexOf('export async function registerAsset('), repo.indexOf('// ─── Read'))
    expect(reg.indexOf('await tx.get(photoDeliveryRef(input.assetId))')).toBeLessThan(reg.indexOf('await options.beforeCommit(tx)'))
    expect(reg).toContain("if (!deliverySnap.exists) tx.create(deliverySnap.ref, deliveryRecord(input, 'delivery'))")
  })
  it('deleting a READY photo releases its slot AND records the delivered unit in the same transaction', () => {
    const d = repo.slice(repo.indexOf('export async function markAssetDeleted('), repo.indexOf('// ═══════════════ RD-MEDIA-04 · Move'))
    expect(d).toContain("const deliverySnap = doc.status === 'ready' ? await tx.get(photoDeliveryRef(assetId)) : null")
    expect(d).toContain('if (deliverySnap) txnReleaseDeliveredPhoto(tx, doc, deliverySnap, lockSnap)')
  })
  it('the service-refund approval and the licence-refund claim read the history inside their transactions', () => {
    const sr = code('lib/wallet/serviceRequests.ts')
    expect(sr).toContain('photoConsumption: await txnReadPhotoConsumption(txn, r.organizerUid, r.sourceDraftId),')
    const las = code('lib/admin/licenseAdminService.ts')
    const claim = las.indexOf('const claimed = await adminDb.runTransaction')
    expect(las.indexOf('await photoUsageFor(txn, organizerUid, draftKeyForLedger)', claim)).toBeGreaterThan(claim)
    expect(las).toContain('photoHistoryProblem: photoUse.problem ?? carriedUse.problem,')
  })
  it('nothing in the history module restores units, refunds money or touches a ledger', () => {
    const m = code('features/media-studio/repositories/photoDeliveryLedger.ts')
    expect(m).not.toMatch(/eventServiceAllowances|serviceLedger|refunded:|payments\.refund|purchased/)
  })
})
