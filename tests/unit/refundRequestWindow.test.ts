// RD-RRW — the configurable Event Wallet SERVICE-refund request window (pure rule, live-document reader, platform
// configuration, and the source contracts of the routes / lifecycle / publish that carry it).
// Behaviour on real Firestore through the real routes: tests/emulator/refundRequestWindow.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))

import {
  REFUND_WINDOW_HOURS, REFUND_WINDOW_MIN_HOURS, REFUND_WINDOW_MAX_HOURS, REFUND_WINDOW_PRESET_HOURS,
  isValidRefundWindowHours, refundWindowLabel, eventClosedAtMs, effectiveRefundWindow, refundDeadlineMs, withinRefundWindow,
  refundWindowFactsOf, closureRecordToWrite, everManuallyClosed, refundWindowSummary, policyHoursOf, closedAtOf,
  REFUND_REQUEST_WINDOW_FIELD, REFUND_WINDOW_CLOSURE_FIELD, REFUND_WINDOW_OVERRIDE_FIELD,
} from '@/lib/events/refundRequestWindow'
import {
  requestEligibility, refundWindowProblem, refundWindowSnapshot, isClosedLifecycle,
  type EligibilityContext, type ServiceState,
} from '@/lib/wallet/serviceRequestRules'
import * as rulesReexport from '@/lib/wallet/serviceRequestRules'
import {
  BUSINESS_CONFIG_DEFAULTS, CENTRAL_PRICING_FIELDS, SUPER_ADMIN_ONLY_FIELDS, changedCentralPricingFields, resolveSection,
  validateBusinessConfig,
} from '@/lib/config/businessConfig'
import { AUDIT_ACTIONS, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const H = 3_600_000
const T0 = Date.parse('2026-11-12T10:00:00Z')
const ts = (ms: number) => ({ toMillis: () => ms })           // a Firestore Timestamp, duck-typed
const read = (p: string) => readFileSync(resolve(process.cwd(), p), 'utf8')
const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const state = (o: Partial<ServiceState> = {}): ServiceState => ({
  service: 'whatsapp', applicable: true, notApplicableReason: null, purchased: 100, used: 30, carriedIn: 0, carriedOut: 0, refunded: 0,
  remaining: 70, ownUnused: 70, paidPaise: 118_000, lots: [{ orderId: 'lic_a', at: 1, quantity: 100, totalPaise: 118_000 }],
  usedFront: 30, removedBack: 0, problem: null, facts: {}, ...o,
})
const ctx = (o: Partial<EligibilityContext> = {}): EligibilityContext => ({
  lifecycle: 'completed', campaignType: null, openRequest: false, closedAtMs: T0, windowAt: T0 + 1, approvedPaise: 0, ...o,
})

// ═══ 1 · the rule ════════════════════════════════════════════════════════════════════════════════
describe('window length — allowed values', () => {
  it('24 hours is the legacy default; presets are 24 h, 48 h, 72 h, 7 days; custom is any whole hour 1–720', () => {
    expect(REFUND_WINDOW_HOURS).toBe(24)
    expect([...REFUND_WINDOW_PRESET_HOURS]).toEqual([24, 48, 72, 168])
    expect([REFUND_WINDOW_MIN_HOURS, REFUND_WINDOW_MAX_HOURS]).toEqual([1, 720])
    for (const h of [1, 24, 48, 72, 168, 719, 720]) expect(isValidRefundWindowHours(h), String(h)).toBe(true)
    for (const h of [0, -1, 721, 1.5, NaN, Infinity, '48', null, undefined, {}]) expect(isValidRefundWindowHours(h), String(h)).toBe(false)
  })
  it('labels read as people say them', () => {
    expect([1, 24, 48, 72, 168, 720, 200].map(refundWindowLabel)).toEqual(['1 hour', '24 hours', '48 hours', '72 hours', '7 days', '30 days', '200 hours'])
  })
})

describe('the deadline — precedence and boundaries', () => {
  it('no policy ⇒ exactly the old rule: closure + 24 h (existing events keep 24 hours)', () => {
    expect(effectiveRefundWindow(T0)).toEqual({ closedAtMs: T0, hours: 24, deadlineMs: T0 + 24 * H, source: 'legacy', overridden: false })
    expect(refundDeadlineMs(T0)).toBe(T0 + 24 * H)
    expect(refundDeadlineMs(T0, {})).toBe(T0 + 24 * H)
  })
  it.each([[48], [72], [168], [1], [720]])('an event policy of %i hours moves the deadline exactly that far', h => {
    expect(effectiveRefundWindow(T0, { policyHours: h })).toMatchObject({ hours: h, deadlineMs: T0 + h * H, source: 'event' })
  })
  it('a missing, invalid or out-of-range policy NEVER means unlimited — it falls back to 24 hours', () => {
    for (const bad of [null, undefined, 0, 721, 2.5, -24, NaN]) {
      expect(effectiveRefundWindow(T0, { policyHours: bad as number }).deadlineMs, String(bad)).toBe(T0 + 24 * H)
    }
  })
  it('the hours LOCKED at the first manual closure win over the (later-edited) event policy', () => {
    expect(effectiveRefundWindow(T0, { lockedHours: 48, policyHours: 168 })).toMatchObject({ hours: 48, deadlineMs: T0 + 48 * H, source: 'locked' })
    expect(effectiveRefundWindow(T0, { lockedHours: 999, policyHours: 72 })).toMatchObject({ hours: 72, source: 'event' })   // corrupt lock ignored
  })
  it('a Super Admin override wins — but only when it is LATER (an override never shortens a window)', () => {
    expect(effectiveRefundWindow(T0, { policyHours: 48, overrideDeadlineMs: T0 + 100 * H })).toMatchObject({ deadlineMs: T0 + 100 * H, source: 'override', overridden: true, hours: 48 })
    expect(effectiveRefundWindow(T0, { policyHours: 48, overrideDeadlineMs: T0 + 10 * H })).toMatchObject({ deadlineMs: T0 + 48 * H, source: 'event', overridden: false })
    expect(effectiveRefundWindow(T0, { overrideDeadlineMs: NaN })).toMatchObject({ deadlineMs: T0 + 24 * H, overridden: false })
  })
  it('an unknown closure has no deadline, whatever the policy or override (CLOSURE_DATE_UNKNOWN, never "open")', () => {
    expect(effectiveRefundWindow(null, { policyHours: 72, overrideDeadlineMs: T0 + 999 * H })).toMatchObject({ deadlineMs: null, overridden: false })
    expect(refundWindowProblem({ closedAtMs: null, windowAt: T0, window: { overrideDeadlineMs: T0 + 999 * H } })).toMatchObject({ code: 'CLOSURE_DATE_UNKNOWN' })
    expect(withinRefundWindow(T0, null, { policyHours: 72 })).toBeNull()
  })
  it('exclusive boundary: strictly before the deadline is in time; AT the deadline is refused (each window)', () => {
    for (const w of [{}, { policyHours: 72 }, { lockedHours: 168 }, { overrideDeadlineMs: T0 + 300 * H }]) {
      const d = refundDeadlineMs(T0, w)!
      expect(refundWindowProblem({ closedAtMs: T0, windowAt: d - 1, window: w }), JSON.stringify(w)).toBeNull()
      expect(refundWindowProblem({ closedAtMs: T0, windowAt: d, window: w }), JSON.stringify(w)).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
      expect(withinRefundWindow(d - 1, T0, w)).toBe(true)
      expect(withinRefundWindow(d, T0, w)).toBe(false)
    }
  })
  it('the refusal names the window (legacy wording kept for 24 hours) or the extended deadline', () => {
    expect(refundWindowProblem({ closedAtMs: T0, windowAt: T0 + 24 * H })?.reason).toBe('Refund requests closed 24 hours after the event was completed, cancelled or archived.')
    expect(refundWindowProblem({ closedAtMs: T0, windowAt: T0 + 168 * H, window: { policyHours: 168 } })?.reason).toBe('Refund requests closed 7 days after the event was completed, cancelled or archived.')
    expect(refundWindowProblem({ closedAtMs: T0, windowAt: T0 + 50 * H, window: { overrideDeadlineMs: T0 + 50 * H } })?.reason).toMatch(/extended refund request deadline/)
  })
  it('eligibility applies the event window at SUBMISSION only — approval (no windowAt) is never expired by it', () => {
    expect(requestEligibility('refund', state(), ctx({ windowAt: T0 + 30 * H }))).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
    expect(requestEligibility('refund', state(), ctx({ windowAt: T0 + 30 * H, window: { policyHours: 48 } }))).toMatchObject({ eligible: true })
    expect(requestEligibility('refund', state(), ctx({ windowAt: undefined, window: { policyHours: 1 } }))).toMatchObject({ eligible: true })   // review after the deadline
    expect(requestEligibility('carry_forward', state(), ctx({ windowAt: T0 + 999 * H }))).toMatchObject({ eligible: true })                   // carry-forward has no window
  })
  it('a window override NEVER changes the refundable amount, units, deduction or the automatic-closure rule', () => {
    const plain = requestEligibility('refund', state(), ctx({ windowAt: T0 + 1 }))
    const extended = requestEligibility('refund', state(), ctx({ windowAt: T0 + 1, window: { overrideDeadlineMs: T0 + 600 * H, policyHours: 168 } }))
    expect(extended).toEqual(plain)
    expect(requestEligibility('refund', state(), ctx({ closedAutomatically: true, window: { overrideDeadlineMs: T0 + 600 * H } }))).toMatchObject({ code: 'CLOSURE_NOT_MANUAL' })
  })
  it('the submission snapshot records the window in force; without a window it is byte-identical to before', () => {
    expect(refundWindowSnapshot(T0, T0 + H)).toEqual({ closureAt: new Date(T0).toISOString(), deadlineAt: new Date(T0 + 24 * H).toISOString(), submittedAt: new Date(T0 + H).toISOString(), submittedWithinWindow: true })
    expect(refundWindowSnapshot(T0, T0 + 30 * H, { policyHours: 48 })).toEqual({
      closureAt: new Date(T0).toISOString(), deadlineAt: new Date(T0 + 48 * H).toISOString(), submittedAt: new Date(T0 + 30 * H).toISOString(),
      submittedWithinWindow: true, windowHours: 48, windowSource: 'event',
    })
  })
  it('the wallet rules module re-exports the SAME functions (one rule, two import paths)', () => {
    expect(rulesReexport.effectiveRefundWindow).toBe(effectiveRefundWindow)
    expect(rulesReexport.refundDeadlineMs).toBe(refundDeadlineMs)
    expect(rulesReexport.eventClosedAtMs).toBe(eventClosedAtMs)
    expect(rulesReexport.REFUND_WINDOW_HOURS).toBe(24)
  })
})

// ═══ 2 · the live-document reader, the first-closure record and the restore loophole ══════════════
describe('closure — the recorded FIRST manual closure is authoritative', () => {
  it('without a record: the EARLIEST manual closure stamp — a restore no longer starts a new closure; automatic cancel excluded', () => {
    expect(closedAtOf({ completedAt: ts(T0), archivedAt: ts(T0 + 5 * H) })).toBe(T0)
    expect(closedAtOf({ cancelledAt: ts(T0), reviewClosure: { source: 'deadline_expired' } })).toBeNull()
    expect(closedAtOf({ cancelledAt: ts(T0), reviewClosure: { source: 'deadline_expired' }, archivedAt: ts(T0 + 9 * H) })).toBe(T0 + 9 * H)
    // the old rule (eventClosedAtMs with restoredAt) would answer the NEW completion; the reader keeps the first one
    const restored = { cancelledAt: ts(T0), archivedAt: null, restoredAt: ts(T0 + 100 * H), completedAt: ts(T0 + 200 * H) }
    expect(eventClosedAtMs({ completedAt: T0 + 200 * H, cancelledAt: T0, archivedAt: null, restoredAt: T0 + 100 * H })).toBe(T0 + 200 * H)
    expect(closedAtOf(restored)).toBe(T0)
  })
  it('with a record: it wins over every later stamp, restore included', () => {
    const d = { [REFUND_WINDOW_CLOSURE_FIELD]: { closedAt: ts(T0), hours: 48 }, restoredAt: ts(T0 + 100 * H), cancelledAt: ts(T0 + 200 * H) }
    expect(closedAtOf(d)).toBe(T0)
    expect(refundWindowFactsOf(d).effective).toMatchObject({ deadlineMs: T0 + 48 * H, source: 'locked' })
  })
  it('closureRecordToWrite: a fresh closure records the transition stamp and the policy then in force — once', () => {
    const NOW = 'serverTimestamp-sentinel'
    expect(closureRecordToWrite({ [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 72 } }, NOW, ms => ms)).toEqual({ closedAt: NOW, hours: 72, source: 'event' })
    expect(closureRecordToWrite({}, NOW, ms => ms)).toEqual({ closedAt: NOW, hours: 24, source: 'legacy' })
    expect(closureRecordToWrite({ [REFUND_WINDOW_CLOSURE_FIELD]: { closedAt: ts(T0), hours: 24 } }, NOW, ms => ms)).toBeNull()   // never overwritten
  })
  it('an event closed BEFORE this feature records its earlier closure, not the new one (archive after completion; legacy restore)', () => {
    expect(closureRecordToWrite({ completedAt: ts(T0) }, 'now', ms => ms)).toMatchObject({ closedAt: T0 })
    expect(closureRecordToWrite({ completedAt: ts(T0), restoredAt: ts(T0 + 9 * H) }, 'now', ms => ms)).toMatchObject({ closedAt: T0 })
    // restore with nothing earlier: nothing to record
    expect(closureRecordToWrite({}, null, ms => ms)).toBeNull()
    // an automatic cancellation is not a manual closure: the archive that follows is the closure
    expect(closureRecordToWrite({ cancelledAt: ts(T0), reviewClosure: { source: 'deadline_expired' } }, 'now', ms => ms)).toMatchObject({ closedAt: 'now' })
  })

  /** The lifecycle as lib/events/lifecycle writes it, applied to a live document (pure simulation). */
  function transition(d: Record<string, unknown>, action: 'complete' | 'cancel' | 'archive' | 'restore', at: number): Record<string, unknown> {
    const next: Record<string, unknown> = { ...d }
    const rec = ['complete', 'cancel', 'archive', 'restore'].includes(action) ? closureRecordToWrite(d, action === 'restore' ? null : ts(at), ms => ts(ms)) : null
    if (rec) next[REFUND_WINDOW_CLOSURE_FIELD] = rec
    if (action === 'complete') next.completedAt = ts(at)
    if (action === 'cancel') next.cancelledAt = ts(at)
    if (action === 'archive') next.archivedAt = ts(at)
    if (action === 'restore') { next.restoredAt = ts(at); next.archivedAt = null }
    return next
  }
  it('LOOPHOLE CLOSED · archived → restore → republish → cancel during review starts NO fresh window', () => {
    let d: Record<string, unknown> = { [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 24 } }
    d = transition(d, 'archive', T0)
    d = transition(d, 'restore', T0 + 30 * H)               // window already spent
    d = transition(d, 'cancel', T0 + 40 * H)                // republish → cancel during review
    expect(closedAtOf(d)).toBe(T0)
    expect(refundWindowProblem({ closedAtMs: closedAtOf(d), windowAt: T0 + 40 * H + 1, window: refundWindowFactsOf(d).inputs })).toMatchObject({ code: 'REFUND_WINDOW_CLOSED' })
  })
  it('LOOPHOLE CLOSED · repeated restore / re-close cycles never move the closure or the hours', () => {
    let d: Record<string, unknown> = { [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 48 } }
    d = transition(d, 'complete', T0)
    for (let i = 1; i <= 5; i++) {
      d = transition(d, 'archive', T0 + i * 100 * H)
      d = transition(d, 'restore', T0 + i * 100 * H + H)
      d = { ...d, [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 720 } }   // the organizer tries a longer window
      d = transition(d, 'cancel', T0 + i * 100 * H + 2 * H)
      expect(refundWindowFactsOf(d).effective, `cycle ${i}`).toMatchObject({ closedAtMs: T0, hours: 48, deadlineMs: T0 + 48 * H, source: 'locked' })
    }
  })
  it('LEGACY loophole · an event restored before this feature (completion stamp still there) is also held to its first closure', () => {
    let d: Record<string, unknown> = { completedAt: ts(T0), archivedAt: null, restoredAt: ts(T0 + 30 * H) }   // pre-feature data
    d = transition(d, 'cancel', T0 + 40 * H)
    expect(closedAtOf(d)).toBe(T0)
  })
  it('everManuallyClosed — locks the organizer policy from the first manual closure on, through restores', () => {
    expect(everManuallyClosed({})).toBe(false)
    expect(everManuallyClosed({ cancelledAt: ts(T0), reviewClosure: { source: 'deadline_expired' } })).toBe(false)
    expect(everManuallyClosed({ completedAt: ts(T0), restoredAt: ts(T0 + H) })).toBe(true)
    expect(everManuallyClosed({ [REFUND_WINDOW_CLOSURE_FIELD]: { closedAt: ts(T0) } })).toBe(true)
  })
  it('policyHoursOf ignores anything but a valid { mode: "hours", hours }', () => {
    expect(policyHoursOf({ [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 72 } })).toBe(72)
    for (const p of [{ mode: 'days', hours: 72 }, { mode: 'hours', hours: 0 }, { mode: 'hours', hours: '72' }, 'x', null]) {
      expect(policyHoursOf({ [REFUND_REQUEST_WINDOW_FIELD]: p })).toBeNull()
    }
  })
})

// ═══ 3 · display consistency — what every screen shows IS the submission verdict ════════════════════
describe('Super Admin / organizer display == the submission check', () => {
  const docs: Record<string, unknown>[] = [
    { lifecycleStatus: 'completed', completedAt: ts(T0) },
    { lifecycleStatus: 'completed', completedAt: ts(T0), [REFUND_REQUEST_WINDOW_FIELD]: { mode: 'hours', hours: 72 } },
    { lifecycleStatus: 'archived', [REFUND_WINDOW_CLOSURE_FIELD]: { closedAt: ts(T0), hours: 168 }, archivedAt: ts(T0 + H) },
    { lifecycleStatus: 'completed', completedAt: ts(T0), [REFUND_WINDOW_OVERRIDE_FIELD]: { deadlineAt: ts(T0 + 300 * H), reason: 'ops', by: 'sa' } },
    { lifecycleStatus: 'cancelled', cancelledAt: ts(T0), reviewClosure: { source: 'deadline_expired' } },      // automatic: unknown closure
    { lifecycleStatus: 'completed' },                                                                         // closure not recorded
  ]
  it('for every document and every instant, summary.open agrees with refundWindowProblem', () => {
    for (const [i, d] of docs.entries()) {
      for (const now of [T0 - H, T0, T0 + 23 * H, T0 + 24 * H, T0 + 71 * H, T0 + 72 * H, T0 + 200 * H, T0 + 300 * H, T0 + 301 * H]) {
        const s = refundWindowSummary(d, d.lifecycleStatus as string, isClosedLifecycle(d.lifecycleStatus as never), now)
        const f = refundWindowFactsOf(d)
        const problem = refundWindowProblem({ closedAtMs: f.closedAtMs, windowAt: now, window: f.inputs })
        const expected = f.effective.deadlineMs === null ? null : problem === null
        expect(s.open, `doc ${i} at +${(now - T0) / H}h`).toBe(expected)
        expect(s.deadlineAt).toBe(f.effective.deadlineMs === null ? null : new Date(f.effective.deadlineMs).toISOString())
      }
    }
  })
  it('an automatic cancellation is reported as such, with no deadline (review-required state, not "open")', () => {
    const s = refundWindowSummary(docs[4], 'cancelled', true, T0 + H)
    expect(s).toMatchObject({ closed: true, closedAutomatically: true, closedAt: null, deadlineAt: null, open: null })
  })
  it('an override is reported with who, why and when', () => {
    const s = refundWindowSummary(docs[3], 'completed', true, T0 + 100 * H)
    expect(s).toMatchObject({ overridden: true, source: 'override', open: true, override: { reason: 'ops', by: 'sa' } })
  })
})

// ═══ 4 · the platform default (Business Configuration) ═════════════════════════════════════════════
describe('Business Configuration › wallet.serviceRefundWindowHours', () => {
  const W = BUSINESS_CONFIG_DEFAULTS.wallet
  it('defaults to 24 hours; a stored wallet section without the field resolves to 24', () => {
    expect(W.serviceRefundWindowHours).toBe(24)
    const { serviceRefundWindowHours: _drop, ...stored } = W
    void _drop
    expect(resolveSection('wallet', { wallet: stored } as never).serviceRefundWindowHours).toBe(24)
  })
  it('is validated server-side: whole hours 1–720', () => {
    for (const h of [1, 24, 168, 720]) expect(validateBusinessConfig({ wallet: { ...W, serviceRefundWindowHours: h } } as never).valid, String(h)).toBe(true)
    for (const h of [0, 721, 1.5, -5, '24']) expect(validateBusinessConfig({ wallet: { ...W, serviceRefundWindowHours: h } } as never).valid, String(h)).toBe(false)
  })
  it('is Super Admin only to CHANGE (central pricing gate) and still visible to admins', () => {
    expect(CENTRAL_PRICING_FIELDS.wallet).toContain('serviceRefundWindowHours')
    expect(SUPER_ADMIN_ONLY_FIELDS.wallet).not.toContain('serviceRefundWindowHours')
    expect(changedCentralPricingFields('wallet', W, { serviceRefundWindowHours: 48 })).toEqual(['serviceRefundWindowHours'])
    expect(changedCentralPricingFields('wallet', W, { serviceRefundWindowHours: 24 })).toEqual([])
  })
  it('is a distinct field — never the retired media-credit window or the public refund-policy text', () => {
    expect(BUSINESS_CONFIG_DEFAULTS.mediaStudio.refundWindowDays).toBe(30)   // untouched
    const pub = code(read('app/api/events/publish/route.ts'))
    expect(pub).not.toMatch(/refundWindowDays|support\.refundWindow|support\?\.refundWindow/)
  })
})

// ═══ 5 · source contracts — who may change what, and nothing else changes ═══════════════════════════
describe('source contracts', () => {
  const ORG   = code(read('app/api/organizer/events/[eventId]/refund-window/route.ts'))
  const ADMIN = code(read('app/api/admin/events/[slug]/refund-window/route.ts'))
  const LIFE  = code(read('lib/events/lifecycle.ts'))
  const PUB   = code(read('app/api/events/publish/route.ts'))
  const RULES = read('firestore.rules')
  it('organizer route: READ with `events`, CHANGE with `wallet` (Phase 7.6 · L-2); reads ONLY `hours`; refuses after closure', () => {
    expect(ORG).toContain("authorizeEvent(req, 'events', eventId)")                     // GET
    expect(ORG).toContain("const EDIT_PERMISSION = 'wallet' as const")
    expect(ORG).toContain('authorizeEvent(req, EDIT_PERMISSION, eventId)')              // PUT
    expect(ORG.slice(ORG.indexOf('export async function PUT('))).not.toContain("authorizeEvent(req, 'events'")
    expect(ORG).toContain('const hours = body?.hours')
    expect(ORG).not.toMatch(/body\??\.(deadline|closedAt|closure|setAt|override|nowMs|at)\b/)
    expect(ORG).toContain('everManuallyClosed(rec.live) || isClosedLifecycle(lifecycle)')
    expect(ORG).toContain("code: 'REFUND_WINDOW_LOCKED'")
    expect(ORG).not.toMatch(/REFUND_WINDOW_OVERRIDE_FIELD|refundWindowOverride|REFUND_WINDOW_CLOSURE_FIELD/)   // cannot touch the override or the record
  })
  it('override route: Super Admin only, POST only, reason required, audit staged in the SAME transaction', () => {
    expect(ADMIN).toContain('await requireSuperAdmin(req)')
    expect(ADMIN).toMatch(/export async function POST\(/)
    expect(ADMIN).not.toMatch(/export async function (GET|PUT|PATCH|DELETE)\(/)
    expect(ADMIN).toContain('parseFinancialReason(body?.reason)')
    expect(ADMIN).toMatch(/stageAdminAudit\(tx,/)
    // writes the override field and updatedAt — never lifecycle, registrations, money or the closure record
    expect(ADMIN).not.toMatch(/lifecycleStatus\s*:|REFUND_WINDOW_CLOSURE_FIELD\]\s*:|collection\('(registrations|walletServiceRequests|organizerWallets|walletTransactions|eventServiceAllowances|licenseOrders)'\)/)
  })
  it('audit actions exist and are FINANCIAL (Super Admin–readable only)', () => {
    expect(AUDIT_ACTIONS).toEqual(expect.arrayContaining(['wallet_refund_window.extended', 'wallet_refund_window.reopened']))
    expect(isFinancialAuditEntry({ entityType: 'event', action: 'wallet_refund_window.reopened' })).toBe(true)
  })
  it('lifecycle records the first manual closure for complete / cancel / archive / close_review / restore — not expire_review', () => {
    expect(LIFE).toContain("new Set(['complete', 'cancel', 'archive', 'close_review', 'restore'])")
    expect(LIFE).toContain("closureRecordToWrite(eventData, action === 'restore' ? null : now, ms => Timestamp.fromMillis(ms))")
  })
  it('publish carries the record and the override across its full overwrite, and stamps the platform default only on a new event', () => {
    expect(PUB).toContain('...keep(REFUND_WINDOW_CLOSURE_FIELD), ...keep(REFUND_WINDOW_OVERRIDE_FIELD)')
    expect(PUB).toMatch(/!prev && platformWindowHours !== null/)
  })
  it('the browser can write none of the three fields (draft allow-list unchanged)', () => {
    const keys = RULES.slice(RULES.indexOf('function draftWizardKeys()'), RULES.indexOf('function draftSlugOf('))
    for (const f of [REFUND_REQUEST_WINDOW_FIELD, REFUND_WINDOW_CLOSURE_FIELD, REFUND_WINDOW_OVERRIDE_FIELD]) expect(keys).not.toContain(f)
  })
  it('no surface does its own deadline arithmetic', () => {
    for (const f of ['lib/wallet/serviceRequests.ts', 'lib/admin/walletManagementService.ts', 'lib/notifications/reviewDeadlineAlerts.ts',
      'app/(dashboard)/dashboard/wallet/EventWalletClient.tsx', 'app/(admin)/admin/wallet-management/RefundWindowPanel.tsx']) {
      expect(code(read(f)), f).not.toMatch(/REFUND_WINDOW_MS|\*\s*3_?600_?000/)
    }
  })
})
