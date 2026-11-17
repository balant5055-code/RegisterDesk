// RBC-1 Task 4 — the organizer Wallet showed "Completed 31 Oct 2026", Refund window "Not open" and "Usage could not be
// verified right now". Two causes, both pinned here; behaviour end to end: tests/emulator/ucr1UnusedCreditRefunds.emu.test.ts
// ("RBC-1 · fixture 1/2").
//  1. The Wallet TAB is date-derived (walletEventPhase: a published event past its end date reads "completed"), while the
//     refund window opens only on a MANUAL closure (UCR-1). The page now says "Ended · not closed" and how to close it.
//  2. The per-event usage sum (`eventServiceAllowances/{id}/usage where service == … sum(quantity)`) needs a composite
//     index in production; the emulator never enforces indexes, so it was missing.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import { walletEventPhase } from '@/lib/wallet/eventWalletView'
import { isClosedLifecycle } from '@/lib/wallet/serviceRequestRules'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('the two lifecycle readings the screenshot mixed up', () => {
  it('a published event past its dates is "completed" for the Wallet tab, yet NOT closed for refunds', () => {
    expect(walletEventPhase('published', '2026-10-31', '2026-10-31', '2026-11-10')).toBe('completed')
    expect(walletEventPhase('registration_closed', '2026-10-31', '2026-10-31', '2026-11-10')).toBe('completed')
    expect(isClosedLifecycle('published')).toBe(false)
    expect(isClosedLifecycle('registration_closed')).toBe(false)
    expect(isClosedLifecycle('completed')).toBe(true)
  })
})

describe('the Wallet page explains an ended-but-open event', () => {
  const page = src('app/(dashboard)/dashboard/wallet/EventWalletClient.tsx')
  it('the chip and the notice name the state and the action', () => {
    expect(page).toContain("ev.phase === 'completed' && !current.view.closed")
    expect(page).toContain("endedNotClosed ? 'Ended · not closed' : PHASE_LABEL[ev.phase]")
    // RD-RRW — the notice names THIS event's window (server value; "24 hours" for an event without its own policy)
    expect(page).toContain('choose Actions › Mark Complete — refund requests are then accepted for {windowText}.')
    expect(page).toContain("const windowText = rw?.hours ? refundWindowLabel(rw.hours) : 'the refund request window'")
    expect(page).toContain("endedNotClosed ? 'Opens when you mark the event complete'")
  })
})

describe('firestore.indexes.json · the allowance usage sum is indexed', () => {
  const indexes = JSON.parse(src('firestore.indexes.json')).indexes as Array<{ collectionGroup: string; queryScope: string; fields: Array<{ fieldPath: string; order?: string }> }>
  it('usage (service ASC, quantity ASC), collection scope — the shape lib/wallet/serviceRequests.ts usageConsumed queries', () => {
    const hit = indexes.filter(i => i.collectionGroup === 'usage')
    expect(hit).toEqual([{ collectionGroup: 'usage', queryScope: 'COLLECTION', fields: [{ fieldPath: 'service', order: 'ASCENDING' }, { fieldPath: 'quantity', order: 'ASCENDING' }] }])
  })
  it('the query it serves is still that shape', () => {
    const q = src('lib/wallet/serviceRequests.ts')
    expect(q).toMatch(/collection\(ALLOWANCE_USAGE_SUBCOLLECTION\)\s*\.where\('service', '==', service\)/)
    expect(q).toMatch(/AggregateField\.sum\('quantity'\)/)
  })
})
