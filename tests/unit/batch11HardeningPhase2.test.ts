// RD-B11 · Phase 2 hardening — the pure rules and source-level guarantees behind D1–D10, R1 and R2.
// Behaviour against real transactions: tests/emulator/registrationCapacityReservation.emu.test.ts
// (D1, D4, R1), whatsappLifecycle.emu.test.ts A4–A7 (D2), publishAgreementLifecycle.emu.test.ts (D3),
// campaignDraftAgreementRules.emu.test.ts (D11).

import { describe, it, expect, vi } from 'vitest'

// The helpers under test are pure; their modules also export Firestore-backed functions.
vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { paidApprovalBlock, paidRejectionBlock } from '@/lib/registrations/paidRejection'
import { seatsTaken, reservedSeats } from '@/lib/registrations/capacityReservation'
import { decideExistingIntent, teamFingerprint } from '@/lib/registrations/paymentAttempt'
import { warningLookupScope } from '@/lib/registrations/duplicateCheck'
import { soldFromCounter } from '@/lib/licensing/capacityChange'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')

describe('D1 · a returned payment is never confirmed', () => {
  it('paidApprovalBlock: refunded / refund_pending refuse; any standing payment (or none) passes', () => {
    expect(paidApprovalBlock({ paymentStatus: 'refunded' })).toBe('REFUNDED')
    expect(paidApprovalBlock({ paymentStatus: 'refund_pending' })).toBe('REFUND_IN_PROGRESS')
    for (const ps of [undefined, null, 'paid', 'captured', 'not_required']) expect(paidApprovalBlock({ paymentStatus: ps })).toBeNull()
  })
  it('approve and restore check it inside their transactions, before any write', () => {
    const src = code('lib/firebase/firestore/registrations.ts')
    for (const fn of ['export async function approveRegistration(', 'export async function restoreRegistration(']) {
      const body = src.slice(src.indexOf(fn), src.indexOf('\n}\n', src.indexOf(fn)))
      const guard = body.indexOf('const refundBlock = paidApprovalBlock(reg)')
      expect(guard, fn).toBeGreaterThan(0)
      expect(guard).toBeLessThan(body.indexOf('txn.update(regRef'))
      expect(body).toContain('if (refundBlock) throw new PaymentNotApprovableError(refundBlock)')
    }
  })
})

describe('D4 · cancel follows the refund-before-rejection rule for PENDING registrations', () => {
  it('the same paidRejectionBlock, only for status pending, before any write', () => {
    const src = code('lib/firebase/firestore/registrations.ts')
    const body = src.slice(src.indexOf('export async function cancelRegistration('), src.indexOf('export async function restoreRegistration('))
    const at = body.indexOf("if (reg.status === 'pending') {\n      const paidBlock = paidRejectionBlock(reg)")
    expect(at).toBeGreaterThan(0)
    expect(at).toBeLessThan(body.indexOf('txn.update(regRef'))
    expect(paidRejectionBlock({ paymentStatus: 'paid', amount: 50_000 })).toBe('REFUND_REQUIRED')
    expect(paidRejectionBlock({ paymentStatus: 'refunded', amount: 50_000 })).toBeNull()
  })
  it('every cancel route maps the refusal (409), never a 500', () => {
    for (const rel of ['app/api/organizer/registrations/[registrationId]/cancel/route.ts', 'app/api/organizer/registrations/cancel/route.ts']) {
      expect(code(rel), rel).toContain('if (err instanceof PaymentNotRefundedError) {')
    }
    expect(code('app/api/organizer/events/[eventId]/registrations/bulk/route.ts')).toContain("if (err instanceof PaymentNotRefundedError) return err.reason === 'REFUND_IN_PROGRESS' ? 'Refund in progress' : 'Refund required'")
  })
})

describe('R1 · seats held by paid registrations awaiting approval', () => {
  it('seatsTaken counts confirmed + reserved, event-wide and per pass; junk reads as 0', () => {
    expect(seatsTaken({ totalCount: 3, passCounts: { p1: 2 }, reservedCount: 2, reservedPassCounts: { p1: 1, p2: 1 } }, 'p1')).toEqual({ event: 5, pass: 3 })
    expect(seatsTaken({ totalCount: 3 }, 'p1')).toEqual({ event: 3, pass: 0 })                      // legacy counter
    expect(seatsTaken(null, 'p1')).toEqual({ event: 0, pass: 0 })
    expect(seatsTaken({ totalCount: -4, reservedCount: 'x', passCounts: 'y' }, 'p1')).toEqual({ event: 0, pass: 0 })
    expect(reservedSeats({ reservedCount: 2 })).toBe(2)
  })
  it('the capacity-reduction floor includes reservations', () => {
    expect(soldFromCounter({ totalCount: 10, reservedCount: 3 })).toBe(13)
    expect(soldFromCounter({ totalCount: 10 })).toBe(10)
  })
  it('every capacity decision uses seatsTaken: create, settle, approve, restore, the gate', () => {
    expect(code('lib/firebase/firestore/registrations.ts').match(/seatsTaken\(/g)?.length).toBeGreaterThanOrEqual(3)
    expect(code('lib/payments/settleCapturedRegistration.ts')).toContain('const taken = seatsTaken(')
    // Phase 9 — the same call, told the event's capacity method.
    expect(code('lib/registrations/gate.ts')).toContain('const { event: eventCount, pass: passCount } = seatsTaken(counter, passId, capUnit)')
  })
  it('settlement reserves for PENDING only, in the same write as the registration and pendingCount', () => {
    const src = code('lib/payments/settleCapturedRegistration.ts')
    expect(src).toContain("...(settledStatus === 'pending' ? { capacityReserved: true } : {}),")
    const pendingBranch = src.slice(src.indexOf("if (settledStatus === 'pending') {"), src.indexOf('} else {', src.indexOf("if (settledStatus === 'pending') {")))
    expect(pendingBranch).toContain('...buildReservationDelta(intent.passId, 1, bookingTeamExtra),')   // Phase 9 — + a team's extra people
  })
  it('approval converts (reserved −1 with total +1); reject / cancel release once (flag cleared in the same write)', () => {
    const src = code('lib/firebase/firestore/registrations.ts')
    expect(src).toContain('approveUpdate.reservedCount      = FieldValue.increment(-1)')
    expect(src).toContain("...(reserved ? { capacityReserved: false } : {}),")
    expect(src.match(/\.\.\.\(releaseReservation \? \{ capacityReserved: false \} : \{\}\),/g)).toHaveLength(2)
    // Phase 9 — the release also gives back a team's extra people.
    expect(src).toContain('...(releaseReservation ? buildReservationDelta(reg.passId, -1, teamExtraOf(reg as never)) : {}),')
    expect(src).toContain('if (releaseReservation) Object.assign(updates, buildReservationDeltaForUpdate(reg.passId, -1, teamExtraOf(reg as never)))')
  })
})

describe('D2 · approval WhatsApp is durable', () => {
  it('queued in the approval transaction; sent within a budget; drained by the registration-bulk cron', () => {
    expect(code('lib/firebase/firestore/registrations.ts')).toContain("approvalWhatsAppState: 'queued',")
    expect(code('app/api/organizer/registrations/bulk-approve/route.ts')).toContain('sendApprovalWhatsAppBatch(eligible.map(e => e.id), startedAt + APPROVAL_WA_ROUTE_BUDGET_MS)')
    expect(code('app/api/cron/registration-bulk/route.ts')).toContain('await drainApprovalWhatsApp({ deadlineMs: start + CRON_BUDGET_MS })')
    expect(code('.github/workflows/cron-runners.yml')).toContain('/api/cron/registration-bulk')    // already scheduled — no deploy change
  })
  it('the sender reports already_held, and an interrupted attempt becomes unknown (not re-sent)', () => {
    expect(code('lib/registrations/sendWhatsAppConfirmation.ts')).toContain("if (funding.reason === 'already_held') return 'already_held'")
    const src = code('lib/registrations/approvalWhatsApp.ts')
    // Verification pass — via the sender's own unknown-outcome writer (status + comm-log row together).
    expect(src).toContain("if (opts.recoverInterrupted && outcome === 'already_held' && !reg.whatsappStatus) {")
    expect(src).toContain('await recordUnknownOutcome(args,')
  })
})

describe('D5 · Block only when a duplicate limit can enforce it', () => {
  it('the Block card is disabled while both limits are off; a saved Block is shown, never changed', () => {
    const src = code('components/wizard/RegistrationFormBuilder.tsx')
    expect(src).toContain('const blockEnforceable = rules.limitPerEmail === true || rules.limitPerMobile === true')
    expect(src).toContain("disabled={opt.id === 'block' && !blockEnforceable}")
    expect(src).toContain('Block needs Limit by Email or Limit by Mobile. Until one is on, duplicate registrations are not blocked.')
    expect(src).not.toMatch(/upd\(\{ duplicatePolicy: 'warn' \}\)/)   // nothing rewrites a saved policy
  })
})

describe('D6 · a changed team never reuses the first payment order', () => {
  const base = { status: 'created' as const, amount: 50_000, passId: 'p1', attendeeEmail: 'a@rd.test', createdAtMs: 1_000 }
  const req  = { passId: 'p1', amountPaise: 50_000, attendeeEmail: 'a@rd.test', nowMs: 2_000 }
  const team = { name: 'Rockets', size: 3, members: [{ name: 'B', email: 'B@rd.test' }, { name: 'C', phone: '+919000000000' }] }
  it('fingerprint is stable (case / whitespace) and changes with any member detail', () => {
    expect(teamFingerprint(null)).toBe('')
    expect(teamFingerprint(team)).toBe(teamFingerprint({ ...team, name: ' Rockets ', members: [{ name: 'B ', email: 'b@rd.test' }, { name: 'C', phone: '+919000000000' }] }))
    expect(teamFingerprint(team)).not.toBe(teamFingerprint({ ...team, members: [{ name: 'B', email: 'b@rd.test' }, { name: 'D', phone: '+919000000000' }] }))
    expect(teamFingerprint(team)).not.toBe(teamFingerprint({ ...team, size: 4 }))
  })
  it('same team ⇒ reuse (idempotent); edited team, or individual ↔ team ⇒ supersede (captured-payment check first)', () => {
    const fp = teamFingerprint(team)
    expect(decideExistingIntent({ ...base, teamFingerprint: fp }, { ...req, teamFingerprint: fp })).toEqual({ kind: 'reuse_order' })
    expect(decideExistingIntent({ ...base, teamFingerprint: fp }, { ...req, teamFingerprint: teamFingerprint({ ...team, name: 'Comets' }) })).toEqual({ kind: 'supersede', why: 'team_changed' })
    expect(decideExistingIntent({ ...base, teamFingerprint: '' }, { ...req, teamFingerprint: fp })).toEqual({ kind: 'supersede', why: 'team_changed' })
    expect(decideExistingIntent(base, req)).toEqual({ kind: 'reuse_order' })                         // no team on either side
  })
  it('create-order passes both fingerprints', () => {
    const src = code('app/api/registrations/create-order/route.ts')
    expect(src).toContain('teamFingerprint: teamFingerprint((existing as { team?: unknown }).team),')
    // RD-REG-DOCS-01 — the documents fingerprint now follows the team's in the same request object.
    expect(src).toContain('teamFingerprint: teamFingerprint(teamCheck.team), documentsFingerprint: documentsFingerprint(docs.documents) },')
  })
})

describe('D7 · a stale ?eventId= never outranks a new pick', () => {
  it('selectEvent drops the parameter on routes that do not rewrite it', () => {
    const src = code('components/dashboard/EventContextProvider.tsx')
    const at = src.indexOf('if (searchParams.has(EVENT_PARAM)) {')
    expect(at).toBeGreaterThan(src.indexOf('if (selectionRewritesUrl(pathname, EVENT_SCOPED_PREFIXES)) {'))
    expect(src.slice(at, at + 260)).toContain('rest.delete(EVENT_PARAM)')
    expect(src.slice(at, at + 400)).toContain('router.replace(')
  })
})

describe('D8 · the success marker lives only as long as the success screen', () => {
  it('re-written on mount, cleared on unmount unless the page is unloading (reload keeps it)', () => {
    const src = code('components/event-builder/SubmissionSuccess.tsx')
    expect(src).toContain("window.addEventListener('pagehide', onPageHide)")
    expect(src).toContain('if (!unloading.current) forgetSubmission()')
    expect(src).toContain('if (kind) { markerKind.current = kind; rememberSubmission(draftId, kind) }')
  })
})

describe('D9 · support attachments honour the upload switch', () => {
  it('both organizer routes gate when (and only when) files are attached', () => {
    for (const rel of ['app/api/organizer/support/tickets/route.ts', 'app/api/organizer/support/tickets/[id]/replies/route.ts']) {
      const src = code(rel)
      const at = src.indexOf('if (parsed.files.length > 0) {')
      expect(at, rel).toBeGreaterThan(src.indexOf('const parsed = await parseMessageRequest(req)'))
      expect(src.slice(at, at + 120)).toContain('const refused = await uploadsRefusal()')
    }
  })
})

describe('D10 · campaign publish is idempotent under concurrency', () => {
  it('the draft is re-read in the transaction and an already-published draft is refused (409)', () => {
    const src = code('app/api/campaigns/publish/route.ts')
    expect(src).toContain('const [existingCampaign, freshDraft] = await Promise.all([txn.get(campaignRef), txn.get(draftRef)])')
    expect(src).toContain("if (name === 'ALREADY_PUBLISHED') {")
  })
})

describe('D11 · campaignDrafts.publishAgreement is server-only', () => {
  it('denied at create and update in firestore.rules', () => {
    const rules = code('firestore.rules')
    const block = rules.slice(rules.indexOf('match /campaignDrafts/{draftId} {'), rules.indexOf('// ── Notification Center inbox'))
    expect(block).toContain("&& !('publishAgreement' in request.resource.data);")
    expect(block).toContain(".hasAny(['status', 'publishedCampaignId', 'publishedSlug', 'publishAgreement']);")
  })
})

describe('R2 · duplicate warnings only for the caller’s OWN verified identifiers', () => {
  it('guests and other people’s addresses get nothing; the verified owner gets the lookup', () => {
    const q = { email: 'Asha@RD.test', phone: '+919811111111' }
    expect(warningLookupScope(q, null)).toEqual({})
    expect(warningLookupScope(q, { email: 'other@rd.test', emailVerified: true, phone: '+919800000000' })).toEqual({})
    expect(warningLookupScope(q, { email: 'asha@rd.test', emailVerified: false })).toEqual({})          // unverified email
    expect(warningLookupScope(q, { email: 'asha@rd.test', emailVerified: true })).toEqual({ email: 'asha@rd.test' })
    expect(warningLookupScope(q, { email: null, phone: '+919811111111' })).toEqual({ phone: '+919811111111' })
  })
  it('the route verifies the token and scopes the lookup; blocking (limits) is unchanged; the page sends its token', () => {
    const src = code('app/api/registrations/check-duplicate/route.ts')
    expect(src).toContain('const scope = warningLookupScope({ email, phone }, await verifiedCaller(req))')
    expect(src).toContain('const d = await adminAuth.verifyIdToken(token)')
    expect(src.indexOf('const result = await checkDuplicateRegistration({')).toBeLessThan(src.indexOf('const scope = warningLookupScope('))
    expect(code('app/events/[slug]/register/RegisterClient.tsx')).toMatch(/fetch\('\/api\/registrations\/check-duplicate', \{\n\s+method: 'POST', headers,/)
  })
})

// ═══ Verification pass ════════════════════════════════════════════════════════════════════════

describe('R1 · a COMPLETED full refund releases the reservation, atomically and exactly once', () => {
  it('every path that records paymentStatus "refunded" releases in the same transaction (or its own, for the non-transactional retry route)', () => {
    const gateway = code('lib/refunds/registrationRefunds.ts')
    expect(gateway.split('stageRefundedReservationRelease(tx, regRef, regSnap')).toHaveLength(3)   // 2 uses: finalize + webhook claim
    expect(code('lib/refunds/manualRefunds.ts')).toContain('if (plan.fullyRefunded) stageRefundedReservationRelease(tx, regRef, regS.data()')
    expect(code('app/api/admin/failed-refunds/[id]/retry/route.ts')).toContain('await releaseRefundedReservation(registrationId)')
  })
  it('the release acts only while the flag is set on a PENDING registration, and clears it in the same write', () => {
    const src = code('lib/firebase/firestore/registrationCounters.ts')
    const fn = src.slice(src.indexOf('export function stageRefundedReservationRelease('), src.indexOf('export async function releaseRefundedReservation('))
    expect(fn).toContain("if (!reg || reg.status !== 'pending' || reg.capacityReserved !== true) return false")
    expect(fn).toContain('tx.update(regRef, { capacityReserved: false')
    expect(fn).toContain('buildReservationDelta(reg.passId, -1, teamExtraOf(reg))')   // Phase 9 — + a team's extra people
    expect(src).toContain("if (!reg || reg.paymentStatus !== 'refunded') return false")   // never on a merely pending refund
  })
})

describe('R1 · reconciliation counts reserved seats separately, from the registrations', () => {
  it('reservedCount / reservedPassCounts are recomputed from PENDING + capacityReserved registrations and never touch totalCount or revenue', () => {
    const src = code('lib/reconciliation/events.ts')
    expect(src).toContain("const reservedQ = regsCol.where('status', '==', 'pending').where('capacityReserved', '==', true)")
    expect(src).toContain("mismatch('event', slug, 'reservedCount', reserved, c.reservedCount ?? 0, repair)); if (repair) repairs.reservedCount = reserved")
    expect(src).toContain('repairs.reservedPassCounts = m')
  })
})

describe('D2 · drain paging and claim hardening', () => {
  it('the drain pages by document id within its deadline; a stale attempt is re-checked inside the claim', () => {
    const src = code('lib/registrations/approvalWhatsApp.ts')
    expect(src).toContain('.orderBy(FieldPath.documentId())')
    expect(src).toContain('if (after) q = q.startAfter(after)')
    expect(src).toContain("if (state === 'sending' && Date.now() - atMillis(reg.approvalWhatsAppAt) < APPROVAL_WA_STALE_SENDING_MS) return { claim: 'skip' as const }")
  })
  it('an interrupted, credit-reserved attempt is recorded UNKNOWN with the deterministic comm-log row (retry from WhatsApp logs)', () => {
    expect(code('lib/registrations/approvalWhatsApp.ts')).toContain('await recordUnknownOutcome(args,')
    expect(code('lib/registrations/sendWhatsAppConfirmation.ts')).toContain('export async function recordUnknownOutcome(')
  })
})
