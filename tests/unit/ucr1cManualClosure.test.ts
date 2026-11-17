// UCR-1C — the organizer's manual closure: registration_closed → completed is a valid transition (approved
// 2026-11-10), "Mark Complete" is offered there, the confirmation explains the refund consequence, and the Wallet points
// the organizer at the action. Behaviour end to end: tests/emulator/ucr1UnusedCreditRefunds.emu.test.ts (journey).

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import path from 'path'
import { isValidTransition, VALID_TRANSITIONS } from '@/lib/events/lifecycleStateMachine'

const src = (p: string) => readFileSync(path.join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')

describe('lifecycle: one added edge, nothing else', () => {
  it('registration_closed may now be completed; the rest of its transitions are unchanged', () => {
    expect(isValidTransition('registration_closed', 'completed')).toBe(true)
    expect(VALID_TRANSITIONS.registration_closed).toEqual(['published', 'cancelled', 'completed'])
    expect(VALID_TRANSITIONS.published).toEqual(['registration_closed', 'completed', 'cancelled', 'archived', 'unpublished'])
    expect(VALID_TRANSITIONS.completed).toEqual(['archived'])
    // non-live states still cannot be completed
    for (const s of ['draft', 'pending_review', 'changes_requested', 'unpublished', 'archived', 'cancelled'] as const) expect(isValidTransition(s, 'completed'), s).toBe(false)
  })
})

describe('organizer UI', () => {
  const panel = src('app/(dashboard)/dashboard/events/[eventId]/EventActionsPanel.tsx')
  it('Mark Complete is offered for a published event AND one whose registrations are closed', () => {
    expect(panel).toContain("const canComplete  = ls === 'published' || ls === 'registration_closed'")
    expect(panel).toMatch(/label: 'Mark Complete',\s+onClick: \(\) => \{ setDropdownOpen\(false\); setModal\('complete'\)/)
  })
  it('the confirmation explains the unused-credit refund consequence; cancelling points at Mark Complete', () => {
    // RD-RRW — the window is the event's own (24 hours unless the event sets another), named from the server value.
    expect(panel).toMatch(/For \$\{refundWindowText\} after completing it, you can request a refund of unused WhatsApp, certificate and photo credits from the event's Wallet \(a \$\{REFUND_DEDUCTION_PERCENT\}% deduction applies\)/)
    // PRICING-RECON — the percentage is the constant the deduction is computed with, never a typed "2".
    expect(panel).toContain("import { refundWindowLabel, REFUND_WINDOW_HOURS, REFUND_DEDUCTION_PERCENT } from '@/lib/wallet/serviceRequestRules'")
    expect(panel).toContain('const refundWindowText                = refundWindowLabel(event.refundWindowHours ?? REFUND_WINDOW_HOURS)')
    expect(panel).toMatch(/If the event took place, use\s+Mark Complete instead/)
  })
  it('the Wallet tells the organizer where to close the event', () => {
    expect(src('lib/wallet/serviceRequestRules.ts')).toContain("'Available once the event is closed — open the event, then Actions › Mark Complete (or Cancel Event / Archive).'")
  })
})
