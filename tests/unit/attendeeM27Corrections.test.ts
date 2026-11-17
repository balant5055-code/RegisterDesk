// M2-7 — the seven attendee-portal UI corrections from the final browser audit, pinned at the unit level:
//   #1 the registrations table fits the desktop content area (xl+, stacked actions, a non-collapsing Event column);
//   #2 M0's raw "pending_payment" ticket label is worded "Payment pending" (M0 itself unchanged — see the route/view tests);
//   #3 an OPEN refund claim whose only attempts FAILED says both facts, in the list and the detail alike;
//   #5 an unavailable refund total / unavailable refund details / failed attempt carries a fixed explanation;
//   #6 Refund history spans the desktop width and cards keep their natural height;
//   #7 the mobile card's label column is fixed, so a long label ("Payment confirmed") never shifts that card's values.
// (#4 — /api/attendee/me — is pinned on the emulator: tests/emulator/attendeeM27.emu.test.ts.)

import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/firebase/admin', () => ({ adminAuth: {}, adminDb: {} }))

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  attendeeRefundLine, refundOpenAfterFailedAttempt, refundExplanation, REFUND_EXPLANATION,
  REFUND_LINE_ATTEMPT_FAILED, REFUND_TOTAL_UNAVAILABLE, REFUND_DETAILS_UNAVAILABLE,
} from '@/lib/attendee/refundConsistency'
import type { AttendeeRefundEntry } from '@/lib/attendee/refundHistory'
import { RegistrationDetailView } from '@/components/attendee/RegistrationDetailView'
import { RegistrationTable, RegistrationCards } from '@/components/attendee/RegistrationList'
import type { AttendeeRegistrationDetailResponse } from '@/lib/attendee/registrationDetailResponse'
import type { AttendeeRegistration } from '@/lib/attendee/data'

const e = (state: AttendeeRefundEntry['state'], type: AttendeeRefundEntry['type'] = 'gateway'): AttendeeRefundEntry =>
  ({ type, state, amountPaise: 50_000, currency: 'INR', date: null, dateKind: null })

// ─── #3 — failed attempt, claim still open ───────────────────────────────────

describe('M2-7 · #3 — refundOpenAfterFailedAttempt / the shared refund line', () => {
  it('open claim (refund_pending) + only failed attempts → both facts stated, never "completed" or "failed" overall', () => {
    expect(refundOpenAfterFailedAttempt('refund_pending', [e('failed')])).toBe(true)
    expect(refundOpenAfterFailedAttempt('refund_pending', [e('failed'), e('failed')])).toBe(true)
    expect(refundOpenAfterFailedAttempt('refund_pending', [e('completed'), e('failed')])).toBe(true)
    const line = attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: null, refundedPaise: 0, totals: 'consistent', history: [e('failed')] })
    expect(line).toBe(REFUND_LINE_ATTEMPT_FAILED)
    expect(line).toMatch(/failed/i)
    expect(line).toMatch(/still open/i)
    expect(line).not.toMatch(/completed|₹|\d/)
  })

  it('anything still moving (requested / processing / under review) → the ordinary wording, no failure claimed', () => {
    for (const moving of ['requested', 'processing', 'under_review'] as const) {
      expect(refundOpenAfterFailedAttempt('refund_pending', [e('failed'), e(moving)]), moving).toBe(false)
    }
    expect(refundOpenAfterFailedAttempt('refund_pending', [e('failed'), e('requested', 'manual')])).toBe(false)
  })

  it('the claim is NOT open (paid / refunded / unknown) or there is no failed attempt → not this state', () => {
    for (const ps of ['paid', 'refunded', 'pending', 'not_required', undefined, null, 42, 'Refund_pending']) {
      expect(refundOpenAfterFailedAttempt(ps, [e('failed')]), String(ps)).toBe(false)
    }
    expect(refundOpenAfterFailedAttempt('refund_pending', [])).toBe(false)
    expect(refundOpenAfterFailedAttempt('refund_pending', [e('completed')])).toBe(false)
    expect(refundOpenAfterFailedAttempt('refund_pending', null)).toBe(false)
    expect(refundOpenAfterFailedAttempt('refund_pending', undefined)).toBe(false)
  })

  it('mismatch and unverified keep precedence (an untrusted total is never re-worded as a failed attempt)', () => {
    expect(attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: null, refundedPaise: 0, totals: 'mismatch', history: [e('failed')] })).toBe(REFUND_TOTAL_UNAVAILABLE)
    expect(attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: 'Refund in progress', refundedPaise: 0, totals: 'unverified', history: null })).toBe(REFUND_DETAILS_UNAVAILABLE)
  })

  it('without history (older callers) the line is exactly what it was before M2-7', () => {
    expect(attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: null, refundedPaise: 0, totals: 'consistent' }))
      .toBe(attendeeRefundLine({ paymentStatus: 'refund_pending', refundLabel: null, refundedPaise: 0, totals: 'consistent', history: [] }))
  })
})

// ─── #5 — explanations ───────────────────────────────────────────────────────

describe('M2-7 · #5 — refundExplanation: fixed, amount-free sentences keyed by the approved line only', () => {
  it('each line that needs one has exactly one explanation', () => {
    expect(Object.keys(REFUND_EXPLANATION).sort()).toEqual([REFUND_DETAILS_UNAVAILABLE, REFUND_LINE_ATTEMPT_FAILED, REFUND_TOTAL_UNAVAILABLE].sort())
    expect(refundExplanation(REFUND_TOTAL_UNAVAILABLE)).toMatch(/reconciled|reviewed/)
    expect(refundExplanation(REFUND_DETAILS_UNAVAILABLE)).toMatch(/could not be loaded/)
    expect(refundExplanation(REFUND_LINE_ATTEMPT_FAILED)).toMatch(/still open/)
  })
  it('no explanation states or implies an amount', () => {
    for (const s of Object.values(REFUND_EXPLANATION)) expect(s).not.toMatch(/₹|\d|INR|paise/)
  })
  it('any other value — ordinary lines, near-misses, prototype keys, non-strings — gets none', () => {
    for (const v of ['Partially refunded · ₹200', '₹500 refunded', 'Refund total unavailable ', 'refund total unavailable', '', 'constructor', 'toString', '__proto__',
      null, undefined, 42, {}, [REFUND_TOTAL_UNAVAILABLE]]) {
      expect(refundExplanation(v), JSON.stringify(v)).toBeNull()
    }
  })
})

// ─── #5 / #3 / #6 — the detail view ──────────────────────────────────────────

const VALID = 'This ticket is valid for entry.'
const detail = (refunds: Partial<AttendeeRegistrationDetailResponse['refunds']>, payment: Partial<AttendeeRegistrationDetailResponse['payment']> = {}): AttendeeRegistrationDetailResponse => ({
  registrationId: 'r1', ticketCode: 'RD-ABCD2345', paymentStatusLabel: 'Refund in progress', paymentTone: 'pending',
  registeredAt: '2026-10-01T10:00:00.000Z', paidAt: null, paidAtSource: null,
  payment: { kind: 'paid', amountPaise: 50_000, currency: 'INR', refundedPaise: null, netPaise: null, refundLabel: null, methodLabel: 'Online payment',
    history: [{ type: 'payment', state: 'completed', amountPaise: 50_000 }], ...payment } as AttendeeRegistrationDetailResponse['payment'],
  refunds: { available: true, history: [], totals: 'consistent', line: null, ...refunds } as AttendeeRegistrationDetailResponse['refunds'],
  pass: { name: '10K' }, attendee: { name: 'QA', email: 'qa@example.test', phone: '' },
  ticket: { label: 'Confirmed', note: VALID, pageUrl: null } as AttendeeRegistrationDetailResponse['ticket'],
  event: { slug: 'ev', name: 'City Run', publiclyVisible: true, schedule: null, timing: 'upcoming', location: null, imageUrl: null, publicUrl: null },
} as AttendeeRegistrationDetailResponse)
const view = (d: AttendeeRegistrationDetailResponse) => renderToStaticMarkup(createElement(RegistrationDetailView, { detail: d }))
const explanationOf = (html: string) => html.match(/data-testid="refund-explanation"[^>]*>([^<]*)</)?.[1] ?? null

describe('M2-7 · the detail view', () => {
  it('#5: mismatch → "Refund total unavailable" + why; no refunded total and no net appear', () => {
    const html = view(detail({ totals: 'mismatch', line: REFUND_TOTAL_UNAVAILABLE, history: [{ type: 'gateway', state: 'completed', amountPaise: 20_000, currency: 'INR', date: null, dateKind: null }] }))
    expect(explanationOf(html)).toBe(REFUND_EXPLANATION[REFUND_TOTAL_UNAVAILABLE])
    expect(html).not.toContain('data-testid="payment-net"')
  })
  it('#5: unverified → "Refund details unavailable" + why', () => {
    const html = view(detail({ available: false, totals: 'unverified', line: REFUND_DETAILS_UNAVAILABLE }))
    expect(explanationOf(html)).toBe(REFUND_EXPLANATION[REFUND_DETAILS_UNAVAILABLE])
  })
  it('#3: failed attempt, claim open → the line, the why, the failed entry, and the status still "Refund in progress"', () => {
    const html = view(detail({ line: REFUND_LINE_ATTEMPT_FAILED, history: [{ type: 'gateway', state: 'failed', amountPaise: 50_000, currency: 'INR', date: null, dateKind: null }] }))
    expect(html).toContain(`>${REFUND_LINE_ATTEMPT_FAILED}<`)
    expect(explanationOf(html)).toBe(REFUND_EXPLANATION[REFUND_LINE_ATTEMPT_FAILED])
    expect(html).toMatch(/data-testid="payment-label"[^>]*>Refund in progress</)
    expect(html).toContain('Refund failed')
    expect(html).not.toContain('Refund completed')
  })
  it('#5: ordinary lines and arbitrary server text get no explanation', () => {
    for (const line of [null, 'Partially refunded · ₹200', '₹500 refunded', 'something the server should never send']) {
      expect(explanationOf(view(detail({ line }))), String(line)).toBeNull()
    }
  })
  it('#6: on desktop Refund history spans both columns and cards keep their natural height; mobile order unchanged', () => {
    const html = view(detail({}))
    expect(html).toMatch(/class="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start"/)
    expect(html).toMatch(/<section class="[^"]*lg:col-span-2"[^>]*aria-labelledby="sec-Refund history"/)
    const order = [...html.matchAll(/aria-labelledby="sec-([^"]+)"/g)].map(m => m[1])
    expect(order).toEqual(['Ticket', 'Event', 'Registration', 'Payment', 'Refund history'])
  })
})

// ─── #1 / #7 — the list ──────────────────────────────────────────────────────

const row = (over: Partial<AttendeeRegistration> = {}): AttendeeRegistration => ({
  registrationId: 'r1', eventName: 'The Extraordinarily Long Annual International Coastal Ultra Marathon', eventSlug: 'ev', passName: '10K',
  status: 'confirmed', paymentStatus: 'paid', amountPaid: 123_456_789, refundedPaise: null, refundLabel: null, refundLine: null,
  ticketCode: 'RD-ABCD2345', ticketPageUrl: '/tickets/r1', registeredAt: '2026-10-01T10:00:00.000Z', paidAt: '2026-11-12T04:30:00.000Z', paidAtSource: 'settlement',
  eventDate: '2099-03-01', eventTiming: 'upcoming', ...over,
} as AttendeeRegistration)

describe('M2-7 · the registrations list', () => {
  it('#1: the table shows from xl up, both row actions are stacked in one column, the Event column cannot collapse', () => {
    const html = renderToStaticMarkup(createElement(RegistrationTable, { items: [row()] }))
    expect(html).toMatch(/border border-border xl:block" data-testid="registrations-table"/)
    expect(html).toMatch(/<div class="flex flex-col items-end gap-1\.5"><a [^>]*>[\s\S]*View Ticket<\/a><a data-testid="registration-details-link"/)
    expect(html).toMatch(/<td class="min-w-\[12rem\] px-3 py-3 font-medium text-foreground">/)
    expect(html).not.toMatch(/px-4 py-/)                                   // tighter cell padding throughout
  })
  it('#1: the cards cover every width below xl', () => {
    expect(renderToStaticMarkup(createElement(RegistrationCards, { items: [row()] }))).toMatch(/<ul class="flex flex-col gap-3 xl:hidden"/)
  })
  it('#7: a fixed label column — "Payment confirmed" and a long amount render without an auto-sized column', () => {
    const html = renderToStaticMarkup(createElement(RegistrationCards, { items: [row(), row({ registrationId: 'r2', paidAt: null, paidAtSource: null })] }))
    expect(html.match(/grid-cols-\[7\.5rem_minmax\(0,1fr\)\]/g)).toHaveLength(2)
    expect(html).not.toMatch(/grid-cols-\[auto_/)
    expect(html).toContain('>Payment confirmed</dt>')
    expect(html).toContain('₹12,34,567.89')
  })
})
