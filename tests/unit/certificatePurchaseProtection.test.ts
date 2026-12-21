// CERT-P1 — the pure rules: what is sold in which lifecycle, what a gateway answer means, and what the organizer pages offer.
// Behaviour through the real routes: tests/emulator/certificatePurchaseProtection.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: 'unit', razorpay: {} }))
vi.mock('@/lib/notifications/servicePurchase', () => ({ scheduleServicePurchaseNotification: () => undefined }))
import {
  isCertificatePurchaseLifecycle, isCertificatesOnlySelection, isCertificatesOnlyOrder, mayOfferPurchase,
} from '@/lib/licensing/certificatePurchaseRules'
import { isPurchaseEligibleLifecycle } from '@/lib/licensing/capacityChange'
import { classifyPayments, pendingPaymentRefusal } from '@/lib/licensing/pendingServicePayment'
import { certificateIssueGate, CANNOT_BUY_NOTE } from '@/lib/certificates/capacityGate'

const ALL = ['draft', 'pending_review', 'changes_requested', 'published', 'registration_closed', 'completed', 'cancelled', 'unpublished', 'archived', 'rejected']
const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('what is sold, by lifecycle', () => {
  it('certificates: the general rule plus registration_closed and completed; everything else stays with the general rule', () => {
    expect(ALL.filter(isCertificatePurchaseLifecycle)).toEqual(['pending_review', 'published', 'registration_closed', 'completed'])
    expect(ALL.filter(s => isPurchaseEligibleLifecycle({ lifecycleStatus: s }))).toEqual(['pending_review', 'published'])
  })
  it('a certificates-only selection / order is exactly that', () => {
    expect(isCertificatesOnlySelection({ whatsapp: 0, certificates: 1, media: 0 })).toBe(true)
    expect(isCertificatesOnlySelection({ whatsapp: 0, certificates: 0, media: 0 })).toBe(false)
    expect(isCertificatesOnlySelection({ whatsapp: 1, certificates: 1, media: 0 })).toBe(false)
    expect(isCertificatesOnlySelection({ whatsapp: 0, certificates: 1, media: 1 })).toBe(false)
    expect(isCertificatesOnlyOrder([{ service: 'certificates', quantity: 5 }], null)).toBe(true)
    expect(isCertificatesOnlyOrder([{ service: 'certificates', quantity: 5 }], { capacity: 600 })).toBe(false)
    expect(isCertificatesOnlyOrder([{ service: 'certificates', quantity: 5 }, { service: 'media', quantity: 1 }], null)).toBe(false)
    expect(isCertificatesOnlyOrder([], null)).toBe(false)
    expect(isCertificatesOnlyOrder(undefined, null)).toBe(false)
  })
  it('the pages offer only what the server sells', () => {
    expect(ALL.filter(s => mayOfferPurchase(s, 'certificates'))).toEqual(['draft', 'pending_review', 'published', 'registration_closed', 'completed'])
    for (const k of ['registrations', 'whatsapp', 'media'] as const) expect(ALL.filter(s => mayOfferPurchase(s, k)), k).toEqual(['draft', 'pending_review', 'published'])
    expect(src('app/(dashboard)/dashboard/wallet/EventWalletClient.tsx')).toContain('mayOfferPurchase(detail.event.lifecycle, s.service)')
  })
  it('the Certificates tab drops its purchase link when the event cannot buy — issuing is still gated as before', () => {
    const c = { state: 'exhausted' as const, purchased: 5, used: 5, available: 0, manageHref: '/x' }
    expect(certificateIssueGate(c).href).toBe('/x')
    expect(certificateIssueGate({ ...c, canPurchase: true }).href).toBe('/x')
    const g = certificateIssueGate({ ...c, canPurchase: false })
    expect(g).toMatchObject({ blocked: true, href: null })
    expect(g.message).toContain(CANNOT_BUY_NOTE)
  })
})

describe('what Razorpay’s answer means', () => {
  const now = 1_800_000_000_000, min = 60_000
  const p = (status: string, createdAtMs?: number) => ({ id: 'pay_1', status, amount: 1, currency: 'INR', ...(createdAtMs === undefined ? {} : { createdAtMs }) })
  it('captured wins; authorised or recently started ⇒ in progress; nothing / failed / refunded ⇒ clear; anything else ⇒ unknown', () => {
    expect(classifyPayments([p('failed'), p('captured')], now, now)).toBe('captured')
    expect(classifyPayments([p('failed'), p('authorized')], now, now)).toBe('in_progress')
    expect(classifyPayments([p('created', now - 29 * min)], now - 60 * min, now)).toBe('in_progress')
    expect(classifyPayments([p('created', now - 30 * min)], now, now)).toBe('clear')
    expect(classifyPayments([p('created')], now - 5 * min, now)).toBe('in_progress')
    expect(classifyPayments([p('created')], null, now)).toBe('in_progress')          // unknown age is never "nothing there"
    expect(classifyPayments([p('failed'), p('refunded')], now, now)).toBe('clear')
    expect(classifyPayments([], now, now)).toBe('clear')
    expect(classifyPayments([p('failed'), p('mystery')], now, now)).toBe('unknown')
  })
  it('only "clear" lets a new payment start', () => {
    expect(pendingPaymentRefusal('clear')).toBeNull()
    for (const s of ['in_progress', 'unknown'] as const) expect(pendingPaymentRefusal(s)!.message).toMatch(/don’t pay again/)
    expect(pendingPaymentRefusal('applied')!.code).toBe('EARLIER_PAYMENT_APPLIED')
    expect(pendingPaymentRefusal('held')!.code).toBe('EARLIER_PAYMENT_HELD')
  })
})

describe('the payment panel', () => {
  const panel = src('components/wizard/ActivationPaymentPanel.tsx')
  it('never tells the organizer that paying again is safe after an unconfirmed payment', () => {
    expect(panel).not.toContain('paying again will not charge you twice')
    expect(panel).not.toContain('Refresh the status in a moment — you will not be charged twice')
  })
  it('shows a processing / already-applied / held answer as itself, never as "nothing was charged", and sends what it showed', () => {
    const at = panel.indexOf("purchase.code === 'PAYMENT_PROCESSING'")
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(panel.indexOf('if (!pRes.ok || !purchase.ok) throw'))
    expect(panel).toContain("...(mode === 'published' && purchasedSeen ? { purchasedSeen } : {})")
    expect(src('components/wizard/LicenseServicesStep.tsx')).toContain('purchasedSeen={isSubmitted ? coverage?.purchased ?? null : null}')
  })
})
