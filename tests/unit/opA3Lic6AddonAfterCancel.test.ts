// OP-A3 · LIC-6 — source contracts: the add-on settlement applies the EXISTING purchase-lifecycle rule
// (isPurchaseEligibleLifecycle) to the live event it reads in its own transaction, before any grant, and takes the
// existing inactive-licence refusal + hold. Behaviour: tests/emulator/opA3Lic6AddonAfterCancel.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/lib/razorpay/client', () => ({ RAZORPAY_KEY_ID: 'rzp_test_unit', RAZORPAY_KEY_SECRET: 'unit', razorpay: {} }))
import { isPurchaseEligibleLifecycle, PURCHASE_ELIGIBLE_LIFECYCLES } from '@/lib/licensing/capacityChange'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('the policy (unchanged): what may still buy', () => {
  it('published and pending_review (and legacy events with no lifecycle) only', () => {
    expect([...PURCHASE_ELIGIBLE_LIFECYCLES]).toEqual(['published', 'pending_review'])
    for (const s of ['cancelled', 'archived', 'completed', 'rejected', 'unpublished', 'registration_closed', 'changes_requested']) expect(isPurchaseEligibleLifecycle({ lifecycleStatus: s }), s).toBe(false)
    expect(isPurchaseEligibleLifecycle({})).toBe(true)
  })
})

describe('activateAddonOrder — the lifecycle refusal sits in the transaction, before any grant', () => {
  const dc = src('lib/licensing/draftCommerce.ts')
  const at = dc.indexOf('export async function activateAddonOrder(')
  const body = dc.slice(at, dc.indexOf('\nexport ', at + 10))
  it('reads the live events in the transaction, refuses a non-live one with the inactive-licence refusal + event_not_live', () => {
    const read = body.indexOf('(await txn.get(liveEventsForDraft(o.eventId)))')
    const notLive = body.indexOf('const notLive = !eventDeleted && live.some(d => !(isPurchaseEligibleLifecycle(d.data()) || (certificatesOnly && isCertificatePurchaseLifecycle(d.data().lifecycleStatus))))')
    const refuse = body.indexOf('if (reviewClosed || notLive || lics.some(')
    const grant = body.indexOf("txn.set(orderRef, { ...o, status: 'paid'")
    expect(read).toBeGreaterThan(-1)
    expect(notLive).toBeGreaterThan(read)
    expect(refuse).toBeGreaterThan(notLive)
    expect(grant).toBeGreaterThan(refuse)
    expect(body).toContain('...(!reviewClosed && notLive ? { failDetail: ADDON_EVENT_NOT_LIVE } : {}),')
    expect(body.indexOf('const eventDeleted = deletion !== null')).toBeLessThan(notLive)   // deletion keeps its own refusal
    expect(dc).toContain("export const ADDON_EVENT_NOT_LIVE = 'event_not_live'")
  })
  it('the confirm route explains it; every caller already holds licence_inactive refusals (webhook, sweep, confirm)', () => {
    expect(src('app/api/licensing/checkout/confirm/route.ts')).toContain('refused?.failDetail === ADDON_EVENT_NOT_LIVE')
    expect(src('lib/licensing/serviceOrderSettlement.ts')).toMatch(/holdLicenceInactiveAddon\(/)
    expect(src('lib/licensing/licencePaymentRecovery.ts')).toMatch(/holdLicenceInactiveAddon\(/)
  })
})
