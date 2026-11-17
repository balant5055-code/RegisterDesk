// PL-A7 — attendee + Super Admin UI accuracy. Pure functions + source contracts.
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('firebase/auth', () => ({ getAuth: () => ({ currentUser: null }) }))
vi.mock('@/components/ui', () => ({ useConfirm: () => ({ confirm: async () => false, prompt: async () => null }) }))

import { ticketValidity } from '@/lib/registrations/ticketValidity'
import { checkInBlockReason } from '@/lib/registrations/checkinEligibility'
import { ledgerRowMeaning } from '@/lib/finance/ledgerRowKind'
import { formatCompactINR } from '@/lib/finance/format'
import { rangeBounds, dayBoundDates, fmtDate } from '@/lib/reports/format'
import { parseRupeesToPaise } from '@/components/admin/ManualRefundsPanel'

const ROOT = process.cwd()
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8')

// ── P2-13 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P2-13 · a ticket never contradicts the entry gate', () => {
  const cases: Array<[string, { status: string; paymentStatus?: string; refundAmount?: number; gatewayRefundedPaise?: number; manualRefunds?: { refundedPaise: number } }]> = [
    ['confirmed paid',          { status: 'confirmed', paymentStatus: 'paid' }],
    ['fully refunded',          { status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000 }],
    ['refund in progress',      { status: 'confirmed', paymentStatus: 'refund_pending' }],
    ['partial gateway refund',  { status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 12_550 }],
    ['partial manual refund',   { status: 'confirmed', paymentStatus: 'paid', manualRefunds: { refundedPaise: 10_000 } }],
    ['cancelled',               { status: 'cancelled', paymentStatus: 'paid' }],
    ['cancelled + refunded',    { status: 'cancelled', paymentStatus: 'refunded', refundAmount: 50_000 }],
    ['pending',                 { status: 'pending' }],
    ['rejected',                { status: 'rejected' }],
    ['free confirmed',          { status: 'confirmed' }],
  ]
  it.each(cases)('%s — valid === (gate admits)', (_n, reg) => {
    const v = ticketValidity(reg)
    expect(v.valid).toBe(checkInBlockReason(reg) === null)
    expect(v.blockReason).toBe(checkInBlockReason(reg))
  })

  it('fully refunded → "Refunded", voided, amount in the note', () => {
    const v = ticketValidity({ status: 'confirmed', paymentStatus: 'refunded', refundAmount: 50_000 })
    expect(v).toMatchObject({ label: 'Refunded', pdfStatus: 'refunded', valid: false, voided: true })
    expect(v.note).toContain('₹500')
    expect(v.label).not.toMatch(/confirm/i)
  })
  it('cancelled → voided, never "Confirmed"', () => {
    const v = ticketValidity({ status: 'cancelled', paymentStatus: 'paid' })
    expect(v).toMatchObject({ label: 'Cancelled', voided: true, valid: false })
  })
  it('refund_pending → still valid (gate admits), says the refund is in progress', () => {
    const v = ticketValidity({ status: 'confirmed', paymentStatus: 'refund_pending' })
    expect(v).toMatchObject({ valid: true, voided: false, label: 'Confirmed · refund in progress' })
    expect(v.note).toMatch(/remains valid/)
  })
  it('partial refund → still valid, shows the partial amount', () => {
    const v = ticketValidity({ status: 'confirmed', paymentStatus: 'paid', gatewayRefundedPaise: 12_550 })
    expect(v).toMatchObject({ valid: true, voided: false, label: 'Confirmed' })
    expect(v.note).toContain('₹125.50')
  })
  it('pending / rejected are not valid but not voided (the gate may later admit)', () => {
    expect(ticketValidity({ status: 'pending' })).toMatchObject({ valid: false, voided: false, label: 'Pending' })
    expect(ticketValidity({ status: 'rejected' })).toMatchObject({ valid: false, voided: false, label: 'Not approved' })
  })
  it('a plain paid ticket has no note', () => {
    expect(ticketValidity({ status: 'confirmed', paymentStatus: 'paid' })).toMatchObject({ valid: true, voided: false, note: null })
  })

  it('ticket page + PDF route decide through ticketValidity; QR is withheld when voided', () => {
    const page = src('app/tickets/[registrationId]/page.tsx')
    expect(page).toContain("import { ticketValidity }")
    expect(page).toMatch(/ticketValidity\(reg\)/)
    expect(page).toContain('ticket-qr-void')
    expect(page).toContain('ticket-void-banner')
    const route = src('app/api/tickets/[registrationId]/pdf/route.ts')
    // M2-10 — the route still decides through ticketValidity (M0), now via the shared public-ticket verdict, which voids
    // everything M0 voids AND every other non-usable registration (pending, rejected, waitlisted, no ticket code)
    expect(route).toMatch(/const validity = ticketValidity\(reg\)/)
    expect(route).toMatch(/status:\s+pdfStatusWord\(access, validity\.pdfStatus\)/)
    expect(route).toMatch(/voided:\s+!access\.usable/)
    expect(src('lib/tickets/publicTicketAccess.ts')).toContain("if (ticketValidity({ status, paymentStatus }).voided) return { usable: false, ticketCode, block: 'voided' }")
    const pdf = src('lib/tickets/pdf.ts')
    expect(pdf).toMatch(/case 'refunded'/)
    expect(pdf).toMatch(/NOT VALID/)
  })
})

// ── P2-14 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P2-14 · lakh = ₹1,00,000 everywhere', () => {
  it.each([
    [0, '₹0.00'], [100, '₹1.00'], [-100, '−₹1.00'], [12_345, '₹123.45'], [99_999, '₹999.99'],
    [1_00_000, '₹1.00K'], [99_99_999, '₹1.00L'], [1_00_00_000, '₹1.00L'], [10_00_00_000, '₹10.00L'],
    [1_00_00_00_000, '₹1.00Cr'], [-2_50_00_000, '−₹2.50L'], [Number.NaN, '—'], [150.6, '₹1.51'],
  ])('%s paise → %s', (p, s) => expect(formatCompactINR(p)).toBe(s))

  it('admin dashboard + campaign pages use the shared formatter, no private ₹10,00,000 lakh', () => {
    for (const f of ['app/(admin)/admin/dashboard/PageClient.tsx', 'app/(dashboard)/dashboard/campaigns/page.tsx', 'app/(dashboard)/dashboard/campaigns/[slug]/page.tsx']) {
      const s = src(f)
      expect(s, f).toContain('formatCompactINR')
      expect(s, f).not.toMatch(/1_?000_?000\b.*L|10_00_000|>=\s*1e6/)
    }
  })
})

// ── P2-15 / PL-A6 follow-ups ─────────────────────────────────────────────────────────────────────────
describe('P2-15 · organizer gross is not labelled platform revenue', () => {
  it('admin surfaces say "Organizer gross" and "before refunds"', () => {
    const dash = src('app/(admin)/admin/dashboard/PageClient.tsx')
    expect(dash).toContain('Organizer Gross Collections')
    expect(dash).toContain('not platform revenue')
    expect(dash).not.toMatch(/['"]Platform Revenue['"]/)
    expect(src('app/(admin)/admin/analytics/PageClient.tsx')).toContain('Organizer gross (before refunds)')
    expect(src('app/(admin)/admin/license-center/PageClient.tsx')).toContain('Organizer gross (before refunds)')
    expect(src('app/(admin)/admin/platform-monitor/PageClient.tsx')).toContain('Organizer gross (lifetime, before refunds)')
  })
  it('organizer dashboard says gross ticket sales', () => {
    const s = src('app/(dashboard)/dashboard/page.tsx')
    expect(s).toContain('Gross ticket sales')
    expect(s).toContain('Gross sales today')
  })
  it('Organizer 360 reads the server balance + payout readiness', () => {
    const svc = src('lib/admin/organizer360Service.ts')
    expect(svc).toMatch(/readPayoutExposure\(/)
    expect(svc).toMatch(/organizerBalance\(/)
    expect(svc).toMatch(/payoutProfileReadiness\(/)
    const ui = src('app/(admin)/admin/organizers/[organizerUid]/PageClient.tsx')
    expect(ui).toContain('withdrawablePaise')
    expect(ui).toContain('Awaiting verification')
  })
})

// ── P2-16 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P2-16 · manual refunds + cancellation liabilities UI', () => {
  it.each([
    ['100', 10_000], ['1', 100], ['0.01', 1], ['12.5', 1_250], ['12.50', 1_250], [' 7 ', 700],
  ])('parseRupeesToPaise(%j) → %d', (v, p) => expect(parseRupeesToPaise(v)).toBe(p))
  it.each(['0', '0.00', '-5', '1.234', 'abc', '', '1e3', '1,000', '.5'])('parseRupeesToPaise(%j) → null', v => {
    expect(parseRupeesToPaise(v)).toBeNull()
  })
  it('the panels call only the existing APIs and the console mounts them', () => {
    const mr = src('components/admin/ManualRefundsPanel.tsx')
    expect(mr).toContain('/api/admin/registrations/')
    expect(mr).toContain('/manual-refunds')
    expect(mr).toContain('/api/admin/manual-refunds/')
    expect(mr).toContain('confirmNoGatewayRefund')
    const cl = src('components/admin/CancellationLiabilitiesPanel.tsx')
    expect(cl).toContain('/api/admin/finance/cancellation-liabilities')
    expect(cl).toMatch(/reconcile_refunds/)
    expect(cl).toMatch(/no_refund/)
    expect(cl).toMatch(/requestId: newId\(\)/)
    const fc = src('app/(admin)/admin/finance/PageClient.tsx')
    expect(fc).toContain('<ManualRefundsPanel')
    expect(fc).toContain('<CancellationLiabilitiesPanel')
    expect(fc).toMatch(/'manual-refunds'/)
    expect(fc).toMatch(/'cancellation-liabilities'/)
  })
})

// ── P2-17 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P2-17 · ledger reversal rows + error states', () => {
  it('sale rows', () => {
    expect(ledgerRowMeaning({ id: 'ptx_a', status: 'success', grossAmountPaise: 50_000 })).toMatchObject({ kind: 'sale', label: 'Sale', returnedPaise: null })
    expect(ledgerRowMeaning({ id: 'ptx_a', status: 'refunded' }).label).toMatch(/fully refunded/)
    expect(ledgerRowMeaning({ id: 'ptx_a', status: 'disputed' }).label).toMatch(/dispute lost/)
  })
  it('manual refund reversal → amount returned is the |negative gross|', () => {
    expect(ledgerRowMeaning({ id: 'ptx_mrefund_x', parentTransactionId: 'ptx_a', refundMethod: 'manual', grossAmountPaise: -20_000 }))
      .toMatchObject({ kind: 'manual_refund', returnedPaise: 20_000, parentId: 'ptx_a' })
  })
  it('gateway partial reversal → refundGrossPaise (gross is 0)', () => {
    expect(ledgerRowMeaning({ id: 'ptx_a_partial_rfnd1', parentTransactionId: 'ptx_a', refundMethod: 'gateway_partial', grossAmountPaise: 0, refundGrossPaise: 15_000 }))
      .toMatchObject({ kind: 'gateway_partial_refund', returnedPaise: 15_000 })
  })
  it('dispute partial loss → lossGrossPaise; recognised by id when the method field is absent', () => {
    expect(ledgerRowMeaning({ id: 'ptx_a_dsppartial_d1', parentTransactionId: 'ptx_a', lossGrossPaise: 9_000 }))
      .toMatchObject({ kind: 'dispute_partial_loss', returnedPaise: 9_000 })
  })
  it('unknown reversal with a parent is still a reversal, never a sale', () => {
    expect(ledgerRowMeaning({ id: 'x', parentTransactionId: 'ptx_a', grossAmountPaise: -5 }).kind).toBe('reversal')
  })
  it('transactions API carries the reversal fields; the console shows errors, not empty lists', () => {
    const api = src('app/api/admin/transactions/route.ts')
    for (const k of ['parentTransactionId', 'refundMethod', 'reversalMethod', 'refundGrossPaise', 'lossGrossPaise']) expect(api).toContain(k)
    const fc = src('app/(admin)/admin/finance/PageClient.tsx')
    expect(fc).toContain('ledgerRowMeaning(t)')
    for (const e of ['txnsError', 'payoutProfilesError', 'failedRefundsError']) {
      expect(fc).toMatch(new RegExp(`set${e[0].toUpperCase()}${e.slice(1)}\\(e instanceof Error`))
    }
    expect(fc).not.toMatch(/catch \{\s*\/\/ non-fatal/)
  })
})

// ── P2-18 ────────────────────────────────────────────────────────────────────────────────────────────
describe('P2-18 · report ranges are IST days', () => {
  const ms = (iso: string) => Date.parse(iso)
  it('a single day is 00:00 → 23:59:59.999 IST', () => {
    const { fromMs, toMs } = rangeBounds('2026-11-01', '2026-11-01')
    expect(fromMs).toBe(ms('2026-10-31T18:30:00.000Z'))
    expect(toMs).toBe(ms('2026-11-01T18:29:59.999Z'))
  })
  it('00:00–05:30 IST belongs to that IST day (was the previous UTC day)', () => {
    const { fromMs, toMs } = rangeBounds('2026-11-01', '2026-11-01')
    const at0200ist = ms('2026-10-31T20:30:00.000Z')
    expect(at0200ist).toBeGreaterThanOrEqual(fromMs)
    expect(at0200ist).toBeLessThanOrEqual(toMs)
    const prev = rangeBounds('2026-10-31', '2026-10-31')
    expect(at0200ist).toBeGreaterThan(prev.toMs)
  })
  it('month end: 30 Nov 23:59:59.999 IST inside, 1 Dec 00:00 IST outside', () => {
    const { toMs } = rangeBounds('2026-11-01', '2026-11-30')
    expect(toMs).toBe(ms('2026-11-30T18:29:59.999Z'))
    expect(ms('2026-11-30T18:30:00.000Z')).toBeGreaterThan(toMs)
  })
  it('year end: 31 Dec IST closes at 18:29:59.999Z; 1 Jan 00:00 IST opens the next year', () => {
    expect(rangeBounds(undefined, '2026-12-31').toMs).toBe(ms('2026-12-31T18:29:59.999Z'))
    expect(rangeBounds('2027-01-01').fromMs).toBe(ms('2026-12-31T18:30:00.000Z'))
  })
  it('adjacent ranges neither overlap nor leave a gap', () => {
    expect(rangeBounds('2026-12-01').fromMs - rangeBounds(undefined, '2026-11-30').toMs).toBe(1)
  })
  it('no bound / invalid bound stay unbounded; dayBoundDates mirrors rangeBounds', () => {
    expect(rangeBounds()).toEqual({ fromMs: 0, toMs: Number.MAX_SAFE_INTEGER })
    expect(rangeBounds('nope', 'nope')).toEqual({ fromMs: 0, toMs: Number.MAX_SAFE_INTEGER })
    expect(dayBoundDates()).toEqual({ fromDate: null, toDate: null })
    const d = dayBoundDates('2026-11-01', '2026-11-30')
    expect(d.fromDate?.getTime()).toBe(rangeBounds('2026-11-01').fromMs)
    expect(d.toDate?.getTime()).toBe(rangeBounds(undefined, '2026-11-30').toMs)
  })
  it('a row printed in a report shows its IST date (matches the filter)', () => {
    expect(fmtDate('2026-10-31T20:30:00.000Z')).toMatch(/01.*Nov.*2026/)
    expect(fmtDate('2026-12-31T18:30:00.000Z')).toMatch(/01.*Jan.*2027/)
    expect(fmtDate(null)).toBe('—')
  })
  it('reports page defaults come from istDay; truncation stays visible', () => {
    const ui = src('app/(dashboard)/dashboard/finance/reports/page.tsx')
    expect(ui).toContain('const today = () => istDay(Date.now())')
    expect(ui).toMatch(/\(capped\)/)
  })
})

// ── no private lakh formatter crept back anywhere in app/ or components/ ─────────────────────────────
describe('no private ₹10,00,000 "lakh"', () => {
  const walk = (d: string, out: string[] = []): string[] => {
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) { if (n !== 'node_modules' && !n.startsWith('.')) walk(p, out) }
      else if (/\.tsx?$/.test(n)) out.push(p)
    }
    return out
  }
  it('no `/ 1_000_000` / `1e6` → "L" pattern on paise or rupees', () => {
    const bad = [...walk(join(ROOT, 'app')), ...walk(join(ROOT, 'components'))]
      .filter(f => /(1_?000_?000|1e6|10_00_000)[^\n]{0,80}L[`'"]/.test(readFileSync(f, 'utf8')))
      .map(f => f.slice(ROOT.length + 1))
    expect(bad).toEqual([])
  })
})
