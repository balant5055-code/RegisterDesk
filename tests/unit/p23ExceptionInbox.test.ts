// P2.3 · WS1 + WS2 — the PURE rules and SOURCE pins of the Financial Exception Inbox and its administrative case
// tracking. Behaviour on real Firestore (counts, paging past 50, transactions, idempotency, audit, derived resolution,
// "no financial record changes"): tests/emulator/p23ExceptionInbox.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { QUEUES, LISTINGS, CLASSES, projectRecord, parseListing, type ListingKey } from '@/lib/finance/exceptions/inboxRules'
import { caseIdFor, splitDomainRef, transition, parseCaseAction, derivedResolution, superAdminUids, CASE_STATUSES } from '@/lib/finance/exceptions/caseRules'
import { AUDIT_ACTIONS, AUDIT_ENTITY_TYPES, isFinancialAuditEntry } from '@/lib/admin/auditConstants'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const q = (o: Record<string, string>) => (k: string) => (k in o ? o[k] : null)
const ts = (m: number) => ({ toMillis: () => m })

describe('WS1 · the queue catalogue', () => {
  it('every persistent queue has a class, a severity, a source, a count query and either a workflow link or an explicit "none yet"', () => {
    const reads = src('lib/finance/exceptions/inboxReads.ts')
    expect(QUEUES.length).toBe(31)                                                     // 29 + the 2 WS3 refund-recovery evidence queues
    expect(new Set(QUEUES.map(x => x.key)).size).toBe(QUEUES.length)
    for (const x of QUEUES) {
      expect(CLASSES, x.key).toContain(x.cls); expect(x.cls, x.key).not.toBe('E')                  // E is derived, never a queue
      expect(['high', 'medium', 'low'], x.key).toContain(x.severity)
      expect(reads, x.key).toContain(`  ${x.key}: `)                                                  // its count query exists
      if (!x.workflow) expect(x.note.length, x.key).toBeGreaterThan(10)
      else expect(x.workflow.href.startsWith('/admin/'), x.key).toBe(true)
      if (x.listing) expect(LISTINGS[x.listing.key].filters.map(f => f.key), x.key).toContain(x.listing.filter)
    }
    // the five queues that had no screen have listings
    for (const k of ['disputes', 'ledger_reversals', 'hold_closures', 'payment_cases', 'refused_credits'] as ListingKey[]) expect(QUEUES.some(x => x.listing?.key === k), k).toBe(true)
  })
})

describe('WS1 · listings: allowlisted fields only, open-exception predicates, parameters', () => {
  it('no personal or payload field is ever projected', () => {
    const forbidden = ['attendeeName', 'attendeeEmail', 'attendeePhone', 'eventName', 'payerName', 'payerEmail', 'ledger', 'credit', 'events', 'email', 'phone']
    for (const d of Object.values(LISTINGS)) for (const f of forbidden) expect(d.fields, `${d.key}.${f}`).not.toContain(f)
    const row = projectRecord(LISTINGS.refused_credits, 'reg1', { registrationId: 'reg1', status: 'needs_review', ledger: { payerEmail: 'a@b.c', payerName: 'A' }, credit: { netSettlementPaise: 900, organizerUid: 'o' }, lastError: 'x'.repeat(900), updatedAt: ts(Date.UTC(2026, 10, 1)) })
    expect(row).toEqual({ id: 'reg1', registrationId: 'reg1', status: 'needs_review', lastError: 'x'.repeat(300), updatedAt: '2026-11-01T00:00:00.000Z', 'credit.netSettlementPaise': 900 })
    expect(JSON.stringify(projectRecord(LISTINGS.payment_cases, 'o1', { attendeeName: 'A', attendeeEmail: 'a@b.c', attendeePhone: '9', amountPaise: 1, status: 'requires_review' }))).not.toMatch(/a@b\.c|attendee/)
  })
  it('the open-exception predicates (the source of DERIVED resolution)', () => {
    expect(LISTINGS.disputes.open({ reviewOpen: true })).toBe(true); expect(LISTINGS.disputes.open({ holdActive: true })).toBe(true)
    expect(LISTINGS.disputes.open({ status: 'lost', lossApplied: false })).toBe(true); expect(LISTINGS.disputes.open({ status: 'won', holdActive: false, reviewOpen: false })).toBe(false)
    expect(LISTINGS.ledger_reversals.open({ status: 'needs_review' })).toBe(true); expect(LISTINGS.ledger_reversals.open({ status: 'resolved' })).toBe(false)
    expect(LISTINGS.hold_closures.open({ status: 'refused' })).toBe(true); expect(LISTINGS.hold_closures.open({ status: 'resolved' })).toBe(false)
    expect(LISTINGS.payment_cases.open({ status: 'resolved', strandedState: 'review' })).toBe(true); expect(LISTINGS.payment_cases.open({ status: 'resolved', strandedState: 'resolved' })).toBe(false)
    expect(LISTINGS.refused_credits.open({ status: 'pending' })).toBe(true); expect(LISTINGS.refused_credits.open({ status: 'resolved' })).toBe(false)
  })
  it('listing parameters are validated', () => {
    expect(parseListing(q({ listing: 'disputes' }))).toMatchObject({ ok: true, key: 'disputes', filter: { key: 'review' }, limit: 25, cursor: null })
    for (const [o, field] of [[{ listing: 'wallets' }, 'listing'], [{ listing: 'disputes', filter: 'x' }, 'filter'], [{ listing: 'disputes', limit: '0' }, 'limit'], [{ listing: 'disputes', limit: '101' }, 'limit'], [{ listing: 'disputes', cursor: 'a/b' }, 'cursor']] as const)
      expect(parseListing(q(o as Record<string, string>)), JSON.stringify(o)).toMatchObject({ ok: false, field })
  })
})

describe('WS2 · case rules', () => {
  it('the case id is deterministic per exception (one case per exception); "/" is encoded', () => {
    expect(caseIdFor('reconciliation', 'amount_mismatch:paymentIntents/order_1')).toBe('recon~amount_mismatch:paymentIntents~order_1')
    expect(caseIdFor('reconciliation', 'amount_mismatch:paymentIntents/order_1')).toBe(caseIdFor('reconciliation', 'amount_mismatch:paymentIntents/order_1'))
    expect(caseIdFor('domain', 'payment_cases:order_9')).toBe('domain~payment_cases:order_9')
    for (const bad of ['', 'nokind', 'x:../y', 'amount_mismatch:paymentIntents/a/b', 'BAD:col/id']) expect(caseIdFor('reconciliation', bad), bad).toBeNull()
    expect(caseIdFor('domain', 'wallets:x')).toBeNull(); expect(caseIdFor('domain', 'disputes:a/b')).toBeNull()
    expect(splitDomainRef('hold_closures:reg_1')).toEqual({ key: 'hold_closures', id: 'reg_1' })
  })
  it('permitted transitions — and "resolved" can never be set', () => {
    expect(transition(null, 'open')).toEqual({ ok: true, status: 'open', created: true })
    expect(transition('investigating', 'open')).toMatchObject({ ok: true, noop: true, status: 'investigating' })
    expect(transition('dismissed', 'open')).toMatchObject({ ok: false, code: 'CASE_DISMISSED' })
    expect(transition('open', 'set_status', 'investigating')).toMatchObject({ ok: true, status: 'investigating' })
    expect(transition('investigating', 'set_status', 'awaiting_external')).toMatchObject({ ok: true, status: 'awaiting_external' })
    expect(transition('awaiting_external', 'set_status', 'open')).toMatchObject({ ok: true, status: 'open' })
    for (const to of ['resolved', 'dismissed', 'closed']) expect(transition('open', 'set_status', to), to).toMatchObject({ ok: false, code: 'INVALID_STATUS' })
    expect(transition('dismissed', 'set_status', 'open')).toMatchObject({ ok: false, code: 'CASE_DISMISSED' })
    expect(transition('open', 'dismiss')).toMatchObject({ ok: true, status: 'dismissed' }); expect(transition('dismissed', 'dismiss')).toMatchObject({ ok: false })
    expect(transition('dismissed', 'reopen')).toMatchObject({ ok: true, status: 'open' }); expect(transition('open', 'reopen')).toMatchObject({ ok: false, code: 'CASE_NOT_DISMISSED' })
    expect(transition(null, 'note')).toMatchObject({ ok: false, code: 'CASE_NOT_FOUND' })
    expect(transition('dismissed', 'note')).toMatchObject({ ok: true, status: 'dismissed' }); expect(transition('dismissed', 'assign')).toMatchObject({ ok: false })
    expect(CASE_STATUSES).toEqual(['open', 'investigating', 'awaiting_external', 'dismissed'])
  })
  it('inputs are validated (reason 3–500, note size, evidence shape, requestId, assignee)', () => {
    const base = { source: 'domain', ref: 'payment_cases:o1', requestId: 'req_12345678' }
    expect(parseCaseAction({ ...base, action: 'open', title: 't' })).toMatchObject({ ok: true, a: { caseId: 'domain~payment_cases:o1' } })
    expect(parseCaseAction({ ...base, action: 'dismiss' })).toMatchObject({ ok: false, field: 'reason' })
    expect(parseCaseAction({ ...base, action: 'dismiss', reason: 'no' })).toMatchObject({ ok: false, field: 'reason' })
    expect(parseCaseAction({ ...base, action: 'dismiss', reason: 'x'.repeat(501) })).toMatchObject({ ok: false, field: 'reason' })
    expect(parseCaseAction({ ...base, action: 'dismiss', reason: '  checked: duplicate  ' })).toMatchObject({ ok: true, a: { reason: 'checked: duplicate' } })
    expect(parseCaseAction({ ...base, action: 'note', text: '' })).toMatchObject({ ok: false, field: 'text' })
    expect(parseCaseAction({ ...base, action: 'note', text: 'x'.repeat(2_001) })).toMatchObject({ ok: false, field: 'text' })
    expect(parseCaseAction({ ...base, action: 'evidence', evidence: { kind: 'record', reference: 'paymentIntents/order_1' } })).toMatchObject({ ok: true })
    expect(parseCaseAction({ ...base, action: 'evidence', evidence: { kind: 'external', reference: 'https://dashboard.razorpay.com/x' } })).toMatchObject({ ok: true })
    for (const e of [{ kind: 'external', reference: 'http://x.y/z' }, { kind: 'external', reference: 'javascript:alert(1)' }, { kind: 'record', reference: '../x' }, { kind: 'other', reference: 'a/b' }])
      expect(parseCaseAction({ ...base, action: 'evidence', evidence: e }), JSON.stringify(e)).toMatchObject({ ok: false, field: 'evidence' })
    expect(parseCaseAction({ ...base, action: 'open', requestId: 'short' })).toMatchObject({ ok: false, field: 'requestId' })
    expect(parseCaseAction({ ...base, action: 'assign', assignee: 'a/b' })).toMatchObject({ ok: false, field: 'assignee' })
    expect(parseCaseAction({ ...base, action: 'assign', assignee: null })).toMatchObject({ ok: true })
    expect(parseCaseAction({ ...base, action: 'resolve' })).toMatchObject({ ok: false, field: 'action' })              // no such action
    expect(parseCaseAction({ ...base, source: 'x', action: 'open' })).toMatchObject({ ok: false, field: 'source' })
  })
  it('a missing or unreadable domain source is UNKNOWN — absence never derives "no_longer_reported" (route source)', () => {
    const r = src('app/api/admin/finance/exception-cases/route.ts')
    const dom = r.slice(r.indexOf('if (dom.length) {'), r.indexOf("const rec = cases.filter"))
    expect(dom).toContain("try { p = await readListingPresence(")
    expect(dom).toContain("p ? derivedResolution(p.get(`${x.d!.key}:${x.d!.id}`)) : 'unknown'")
    expect(dom).not.toContain("'no_longer_reported'")
    expect(derivedResolution(null)).toBe('unknown')                                     // readListingPresence: null = record missing
  })
  it('derived resolution and the Super Admin list', () => {
    expect([derivedResolution(true), derivedResolution(false), derivedResolution(null), derivedResolution(undefined)]).toEqual(['reported', 'no_longer_reported', 'unknown', 'unknown'])
    expect(superAdminUids(' a, b ,a,, ')).toEqual(['a', 'b']); expect(superAdminUids(undefined)).toEqual([])
  })
})

describe('security, audit and "metadata only" (SOURCE TEXT)', () => {
  const firestoreWrite = /\.doc\([^)]*\)\s*\.(set|update|delete|create)\(|\.collection\([^)]*\)\s*\.add\(|\b(tx|t|txn|batch)\.(update|delete|create)\(|\.batch\(\)|bulkWriter|FieldValue/
  it('the inbox reads write nothing; the reconciliation route stays GET-only', () => {
    for (const f of ['lib/finance/exceptions/inboxRules.ts', 'lib/finance/exceptions/inboxReads.ts', 'lib/finance/exceptions/caseRules.ts']) expect(src(f), f).not.toMatch(firestoreWrite)
    expect(src('lib/finance/exceptions/inboxReads.ts')).not.toContain('runTransaction')
    const r = src('app/api/admin/finance/reconciliation/route.ts')
    expect(r).not.toMatch(/export (async )?function (POST|PUT|PATCH|DELETE)/)
  })
  it('the case service writes ONLY the case document and its staged audit row — no financial collection, no money module', () => {
    const s = src('lib/finance/exceptions/caseService.ts')
    expect(s.match(/tx\.set\(/g)).toHaveLength(1); expect(s).toContain('tx.set(caseRef, next)')
    expect(s).toContain("stageAdminAudit(tx, {"); expect(s).toContain("entityType: 'financial_exception'")
    expect(s).not.toMatch(/tx\.(update|delete|create)\(|\.add\(|FieldValue\.increment|batch\(\)/)
    expect(s).not.toMatch(/releaseFunds|refundService|clawbackService|confirmedTransfer|razorpay|cashfree|paymentDisputes'|reversePlatformTransaction|accumulatePaymentRefund|recordRefundFailure|manualRefunds/)
    expect(src('app/api/admin/finance/exception-cases/route.ts')).not.toMatch(/razorpay|cashfree|releaseFunds|refundService/)
  })
  it('Super Admin on both methods, no-store, no other method; rules deny client access; one index declared', () => {
    const r = src('app/api/admin/finance/exception-cases/route.ts')
    expect(r.match(/const gate = await requireSuperAdmin\(req\)/g)).toHaveLength(2)
    expect(r).not.toMatch(/export (async )?function (PUT|PATCH|DELETE)/); expect(r).toContain("'Cache-Control': 'no-store'")
    expect(src('firestore.rules')).toContain('match /financialExceptionCases/{docId}              { allow read, write: if false; }')
    const idx = (JSON.parse(src('firestore.indexes.json')) as { indexes: Array<{ collectionGroup: string; fields: Array<{ fieldPath: string; order?: string }> }> }).indexes
    expect(idx.some(i => i.collectionGroup === 'financialExceptionCases' && JSON.stringify(i.fields.map(f => [f.fieldPath, f.order])) === JSON.stringify([['status', 'ASCENDING'], ['updatedAt', 'DESCENDING']]))).toBe(true)
    expect(src('lib/finance/exceptions/caseService.ts')).toContain("q = q.orderBy('updatedAt', 'desc')")
  })
  it('the finance.exception_* audit vocabulary exists and is financial (Super Admin–only to read)', () => {
    for (const a of ['opened', 'status_changed', 'assigned', 'note_added', 'evidence_added', 'dismissed', 'reopened']) expect(AUDIT_ACTIONS as readonly string[], a).toContain(`finance.exception_${a}`)
    expect(AUDIT_ENTITY_TYPES as readonly string[]).toContain('financial_exception')
    expect(isFinancialAuditEntry({ entityType: 'financial_exception', action: 'finance.exception_dismissed' })).toBe(true)
  })
  it('the UI says dismissal is tracking only; no resolve action exists anywhere', () => {
    const ui = src('components/admin/finance-operations/ExceptionInbox.tsx')
    expect(ui).toContain('Dismissing closes the case only; the source keeps reporting the exception while it exists.')
    expect(ui).not.toMatch(/action: 'resolve'|Mark resolved/)
    expect(ui).not.toMatch(/method: 'POST'[^]*\/api\/admin\/(settlements|clawbacks|finance\/(refund(?!-recovery)|release|gateway|cancellation))/)   // refund-recovery = the WS3 READ-ONLY evidence check
    // WS4-A: the ONLY POST to /api/admin/disputes is the review acknowledgement (metadata only — pinned in p23DisputeReview.test.ts)
    expect([...ui.matchAll(/\/api\/admin\/disputes\/[^`'"]*[`'"], \{ method: 'POST', body: \{ action: '(\w+)'/g)].map(m => m[1])).toEqual(['acknowledge'])
  })
})
