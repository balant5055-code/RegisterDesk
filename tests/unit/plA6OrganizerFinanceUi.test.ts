// PL-A6 — organizer financial UI accuracy: the pure balance / readiness rules, the cards' values, the fee cell, and
// source contracts that keep the screens on the SERVER's figures. End-to-end proof (screen figure == what the server
// accepts) is tests/emulator/plA6OrganizerFinanceAccuracy.emu.test.ts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }) }))

const { organizerBalance, payoutProfileReadiness } = await import('@/lib/finance/organizerBalance')
const { balanceCards } = await import('@/components/dashboard/finance/RevenueWalletSummary')
const { FeeCell } = await import('@/components/dashboard/finance/TransactionExplorer')
const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

const exposure = (o: Partial<Record<'clawbackOutstandingPaise' | 'liabilityReservedPaise' | 'disputeReservedPaise' | 'refundReservedPaise', number>> = {}) => {
  const e = { clawbackOutstandingPaise: 0, clawbackCount: 0, liabilityReservedPaise: 0, liabilityCount: 0, disputeReservedPaise: 0, disputeCount: 0, refundReservedPaise: 0, refundCount: 0, ...o }
  return { ...e, totalPaise: e.clawbackOutstandingPaise + e.liabilityReservedPaise + e.disputeReservedPaise + e.refundReservedPaise }
}

describe('P2-11 · organizerBalance (withdrawable = available − in transit − held back, never < 0)', () => {
  it('splits the wallet exactly as the payout request does', () => {
    expect(organizerBalance({ pendingPaise: 5_000, availablePaise: 180_000, inTransitPaise: 30_000, settledPaise: 30_000 }, exposure({ disputeReservedPaise: 90_000 })))
      .toEqual({ pendingPaise: 5_000, availablePaise: 180_000, inTransitPaise: 30_000, heldBackPaise: 90_000, withdrawablePaise: 60_000, paidOutPaise: 30_000,
        heldBackParts: { clawbacksPaise: 0, liabilitiesPaise: 0, disputesPaise: 90_000, refundsInFlightPaise: 0 }, exposureVerifiable: true })
  })
  it('held back larger than what is free ⇒ 0 withdrawable, never negative', () => {
    expect(organizerBalance({ availablePaise: 10_000, inTransitPaise: 0 }, exposure({ clawbackOutstandingPaise: 25_000 })).withdrawablePaise).toBe(0)
  })
  it('unverifiable exposure ⇒ nothing withdrawable (the server refuses every request then)', () => {
    expect(organizerBalance({ availablePaise: 90_000 }, null)).toMatchObject({ heldBackPaise: null, withdrawablePaise: 0, exposureVerifiable: false, heldBackParts: null })
  })
  it('older / partial wallet documents read missing buckets as 0', () => {
    expect(organizerBalance({ availablePaise: 12_345 }, exposure())).toMatchObject({ pendingPaise: 0, inTransitPaise: 0, paidOutPaise: 0, withdrawablePaise: 12_345 })
    expect(organizerBalance(null, exposure())).toMatchObject({ availablePaise: 0, withdrawablePaise: 0 })
  })
})

describe('P2-12 · payoutProfileReadiness', () => {
  it('missing / pending / rejected / verified — only verified is ready', () => {
    expect(payoutProfileReadiness(null)).toEqual({ state: 'missing', ready: false, rejectionNote: null })
    expect(payoutProfileReadiness({ isVerified: false, rejectionNote: null })).toEqual({ state: 'pending_verification', ready: false, rejectionNote: null })
    expect(payoutProfileReadiness({ isVerified: false, rejectionNote: '  IFSC mismatch ' })).toEqual({ state: 'rejected', ready: false, rejectionNote: 'IFSC mismatch' })
    expect(payoutProfileReadiness({ isVerified: true, rejectionNote: 'stale' })).toEqual({ state: 'verified', ready: true, rejectionNote: null })
    expect(payoutProfileReadiness({ isVerified: 'true' as unknown as boolean })).toMatchObject({ ready: false })      // only the boolean true
  })
  it('the server gate uses the SAME rule', () => {
    expect(read('lib/payout/verification.ts')).toMatch(/return payoutProfileReadiness\(snap\.exists \? snap\.data\(\) as OrganizerPayoutProfileDoc : null\)\.ready/)
  })
})

describe('the balance strip shows the server figures', () => {
  it('"Available for withdrawal" is withdrawablePaise; no lifetime counter is shown', () => {
    const b = organizerBalance({ pendingPaise: 0, availablePaise: 180_000, inTransitPaise: 30_000, settledPaise: 30_000 }, exposure({ disputeReservedPaise: 90_000 }))
    const cards = balanceCards(b)
    expect(cards.map(c => c.key)).toEqual(['pending', 'withdrawable', 'inTransit', 'heldBack', 'paidOut'])
    expect(cards.find(c => c.key === 'withdrawable')!.value).toBe('₹600.00')
    expect(cards.find(c => c.key === 'heldBack')!.value).toBe('₹900.00')
    expect(cards.map(c => c.label).join(' ')).not.toMatch(/lifetime/i)
  })
  it('unverifiable ⇒ "—", never a figure that looks withdrawable', () => {
    const cards = balanceCards(organizerBalance({ availablePaise: 90_000 }, null))
    expect(cards.find(c => c.key === 'withdrawable')!.value).toBe('—')
    expect(cards.find(c => c.key === 'heldBack')!.value).toBe('—')
  })
})

describe('P2-09 · the fee cell (shared by the Finance page ledger and the Transaction Explorer)', () => {
  const row = (o: Record<string, unknown>) => ({ platformFeeTotalPaise: 7_000, gatewayFeeEstimatePaise: 3_000, gatewayFeeActualPaise: null, gatewayFeeBasis: 'estimated', attendeeBorneFeePaise: 0, organizerBorneFeePaise: 0, feeBearer: 'organizer', ...o }) as never
  const html = (o: Record<string, unknown>) => renderToStaticMarkup(createElement(FeeCell, { t: row(o) }))
  it('organizer-borne: a deduction (minus) of the organizer-borne amount', () => {
    const h = html({ feeBearer: 'organizer', organizerBorneFeePaise: 10_000 })
    expect(h).toMatch(/^<span>− ₹100/)
    expect(h).toContain('from payout')
  })
  it('attendee-borne: NO minus — the attendee paid it on top', () => {
    const h = html({ feeBearer: 'attendee', attendeeBorneFeePaise: 10_000 })
    expect(h).not.toContain('−')
    expect(h).toContain('paid by attendee')
  })
  it('no fee / unconfirmed bearer never asserts a deduction', () => {
    expect(html({ feeBearer: 'none' })).not.toContain('−')
    expect(html({ feeBearer: 'unknown' })).toContain('bearer unconfirmed')
  })
})

describe('source contracts — the screens read the server, never raw counters', () => {
  const FIN = read('app/(dashboard)/dashboard/finance/page.tsx')
  const SET = read('app/(dashboard)/dashboard/finance/settlements/page.tsx')
  const MODAL = read('components/dashboard/finance/RequestSettlementModal.tsx')
  const ROUTE = read('app/api/organizer/finance/route.ts')
  it('the Finance page: shared strip, shared fee cell, organizer net, no lifetime counters, no raw available', () => {
    expect(FIN).toMatch(/<RevenueWalletSummary overview=\{overview\} loading=\{loadingPage\} \/>/)
    expect(FIN).toMatch(/<FeeCell t=\{tx\} \/>/)
    expect(FIN).toMatch(/formatCompactINR\(tx\.organizerNetPaise\)/)
    expect(FIN).not.toMatch(/lifetimeGrossPaise|lifetimeFeesPaise|lifetimeNetPaise|wallet\.availablePaise|− \{formatCompactINR\(tx\.totalFeesPaise\)\}/)
    expect(FIN).toMatch(/s\.status === 'pending' \|\| s\.underReview === true/)
  })
  it('the Settlements page uses the same strip and the same modal inputs', () => {
    expect(SET).toMatch(/<RevenueWalletSummary overview=\{overview\} loading=\{loading\} \/>/)
    expect(SET).not.toMatch(/wallet\.availablePaise|hasPayoutProfile=/)
    for (const src of [FIN, SET]) expect(src).toMatch(/balance=\{overview\?\.balance \?\? null\}\s*payoutProfile=\{overview\?\.payoutProfile \?\? null\}/)
  })
  it('the modal caps at the server\'s withdrawable amount and requires a VERIFIED profile', () => {
    expect(MODAL).toMatch(/const availablePaise   = balance\?\.exposureVerifiable \? balance\.withdrawablePaise : 0/)
    expect(MODAL).toMatch(/const hasPayoutProfile = payoutProfile\?\.ready === true/)
    expect(MODAL).toMatch(/amountPaise <= availablePaise/)
  })
  it('the finance API computes the balance with the payout request\'s own exposure read', () => {
    expect(ROUTE).toMatch(/readPayoutExposure\(uid\)/)
    expect(ROUTE).toMatch(/balance: organizerBalance\(w, exposureRead\.ok \? exposureRead\.exposure : null\)/)
    expect(read('lib/finance/organizerBalance.ts')).toMatch(/withdrawableAfterExposure\(available, inTransit, exposure\)/)
    expect(read('app/api/organizer/settlements/route.ts')).toMatch(/withdrawableAfterExposure\(wallet\.availablePaise, held, exposure\)/)
  })
})
