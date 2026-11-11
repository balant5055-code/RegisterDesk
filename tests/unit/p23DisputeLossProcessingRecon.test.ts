// P2.3 · WS4-B step 6 — reconciliation visibility of interrupted dispute-loss processing: the PURE check (every phase,
// every audited consistency rule, the attribution limits, the coexistence with WS4-D3) and SOURCE guards (read-only, bounded,
// server-only, reconRules untouched). Real Firestore: tests/emulator/p23DisputeLossProcessingRecon.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { lossProcessingCheck, liveProcessingOwner, lossProcessingAuditIds, LOSS_PROCESSING_KIND, type LossProcessingContext } from '@/lib/disputes/disputeLossProcessingRecon'
import { RESUME_LOCK_MS } from '@/lib/disputes/disputeLossResumeRules'
import { disputeCheck } from '@/lib/finance/reconciliation/reconRules'

const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\r\n/g, '\n')
const strip = (t: string) => t.replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '').replace(/\/\*[^]*?\*\//g, '')
const NOW = Date.UTC(2026, 10, 7, 12)
const ts = (ms: number) => ({ toMillis: () => ms })
const RID = 'b6req_owner_abcdef'
const lr = (o: Record<string, unknown> = {}) => ({ generation: 1, requestId: RID, state: 'executing', action: 'confirm_full_loss', authorizedAt: ts(NOW - 120_000), executingAt: ts(NOW - 60_000), claimGeneration: 1, fingerprint: 'fp1', ptxId: 'ptx_reg1', ...o })
const dispute = (o: Record<string, unknown> = {}) => ({ status: 'review', reviewOpen: true, lossApplied: undefined, ptxId: 'ptx_reg1', organizerUid: 'org1', lossResume: lr(), ...o })
const auth = (o: Record<string, unknown> = {}) => ({ action: 'dispute.full_loss_confirm_authorized', entityId: 'd1', metadata: { generation: 1, fingerprint: 'fp1', ptxId: 'ptx_reg1', ...o } })
const ctx = (o: Partial<LossProcessingContext> = {}): LossProcessingContext => ({ nowMs: NOW, otherDisputesApplied: 0, audits: { authorized: auth(), supersededExists: false }, ...o })
const C = (d: Record<string, unknown>, row: Record<string, unknown> | null = { status: 'completed' }, c: Partial<LossProcessingContext> = {}) => lossProcessingCheck('d1', d, row, ctx(c))
const one = (xs: ReturnType<typeof C>) => { expect(xs).toHaveLength(1); expect(xs[0]).toMatchObject({ kind: LOSS_PROCESSING_KIND, record: { collection: 'paymentDisputes', id: 'd1' } }); return xs[0] }

describe('phases → severity (one finding per dispute)', () => {
  it('active lease, nothing committed → info / pending', () => {
    expect(one(C(dispute()))).toMatchObject({ severity: 'info', state: 'pending' })
    expect(one(C(dispute({ lossResume: lr({ state: 'authorized', executingAt: undefined, claimGeneration: undefined }) })))).toMatchObject({ severity: 'info' })
  })
  it('expired lease, nothing committed → medium / incomplete (recoverable) — at exactly the lock boundary', () => {
    expect(one(C(dispute({ lossResume: lr({ executingAt: ts(NOW - RESUME_LOCK_MS) }) })))).toMatchObject({ severity: 'medium', state: 'incomplete' })
    expect(one(C(dispute({ lossResume: lr({ executingAt: ts(NOW - RESUME_LOCK_MS + 1) }) })))).toMatchObject({ severity: 'info' })
    expect(one(C(dispute({ status: 'lost', lossApplied: false, lossResume: lr({ action: 'resume_pending_loss', executingAt: ts(NOW - 2 * RESUME_LOCK_MS) }) }))).severity).toBe('medium')   // S6-1
  })
  it('CONFIRM reversal committed, completion pending → high; RESUME → nothing (WS4-D3 Case A reports it)', () => {
    const f = one(C(dispute(), { status: 'disputed' }))
    expect(f).toMatchObject({ severity: 'high', state: 'mismatch' })
    expect(f.reason).toMatch(/not provable/); expect(f.reason).not.toMatch(/₹|debited|this request (made|caused)/i)
    const resume = dispute({ status: 'lost', lossApplied: false, lossResume: lr({ action: 'resume_pending_loss' }) })
    expect(C(resume, { status: 'disputed' })).toEqual([])
    expect(disputeCheck('d1', resume, { status: 'disputed', netSettlementPaise: 1_000 }).map(x => x.kind)).toContain('dispute_loss_summary_mismatch')   // D3 still reports it
  })
  it('loss applied, completion pending → confirm medium, resume low', () => {
    expect(one(C(dispute({ lossApplied: true }), { status: 'disputed' }))).toMatchObject({ severity: 'medium', state: 'incomplete' })
    expect(one(C(dispute({ status: 'lost', lossApplied: true, lossResume: lr({ action: 'resume_pending_loss' }) }), { status: 'disputed' }))).toMatchObject({ severity: 'low' })
  })
  it('terminal and consistent → nothing; legacy (no lossResume) and pre-fence terminal records → nothing', () => {
    expect(C(dispute({ status: 'lost', lossApplied: true, adminConfirmation: { requestId: RID }, lossResume: lr({ state: 'completed', completedGeneration: 1 }) }), { status: 'disputed' })).toEqual([])
    expect(C(dispute({ lossResume: lr({ state: 'not_completed', completedGeneration: 1 }) }))).toEqual([])
    expect(C(dispute({ status: 'lost', lossApplied: false, lossResume: lr({ state: 'refused', completedGeneration: 1, action: 'resume_pending_loss' }) }))).toEqual([])
    expect(C(dispute({ lossResume: undefined }))).toEqual([]); expect(C(dispute({ lossResume: null }))).toEqual([])
    expect(C(dispute({ lossResume: { requestId: 'legacy_req_1', state: 'not_completed' } }))).toEqual([])
    expect(C(dispute({ status: 'lost', lossApplied: true, lossResume: { requestId: 'legacy_req_1', state: 'completed' } }), { status: 'disputed' })).toEqual([])
  })
})

describe('invalid or inconsistent records → high (the audited checks only)', () => {
  const high = (d: Record<string, unknown>, row: Record<string, unknown> | null, c: Partial<LossProcessingContext>, re: RegExp) => {
    const f = one(C(d, row, c)); expect(f).toMatchObject({ severity: 'high', state: 'mismatch' }); expect(f.reason, String(re)).toMatch(re)
  }
  it('malformed generation, missing / malformed lease, unknown state', () => {
    for (const g of ['x', -1, 1.5, 0]) high(dispute({ lossResume: lr({ generation: g }) }), { status: 'completed' }, {}, /generation is malformed or missing/)
    high(dispute({ lossResume: lr({ generation: undefined }) }), { status: 'completed' }, {}, /generation is malformed or missing/)
    high(dispute({ lossResume: lr({ executingAt: null }) }), { status: 'completed' }, {}, /lease timestamp is missing or malformed/)
    high(dispute({ lossResume: lr({ state: 'paused' }) }), { status: 'completed' }, {}, /state "paused" is unknown/)
  })
  it('the live owner\'s authorization: missing, other generation, other fingerprint, other row; a superseded owner', () => {
    high(dispute(), { status: 'completed' }, { audits: { authorized: null, supersededExists: false } }, /no authorization audit record/)
    high(dispute(), { status: 'completed' }, { audits: { authorized: auth({ generation: 2 }), supersededExists: false } }, /another generation/)
    high(dispute(), { status: 'completed' }, { audits: { authorized: auth({ fingerprint: 'other' }), supersededExists: false } }, /another request fingerprint/)
    high(dispute(), { status: 'completed' }, { audits: { authorized: auth({ ptxId: 'ptx_other' }), supersededExists: false } }, /different settlement rows/)
    high(dispute({ lossResume: lr({ ptxId: 'ptx_other' }) }), { status: 'completed' }, { audits: { authorized: auth({ ptxId: 'ptx_other' }), supersededExists: false } }, /different settlement rows/)
    high(dispute(), { status: 'completed' }, { audits: { authorized: auth(), supersededExists: true } }, /also has a superseded record/)
    expect(one(C(dispute(), { status: 'completed' }, { audits: null })).severity).toBe('info')                     // not read → not guessed
  })
  it('a terminal record that disagrees with what it completed; a confirmation on a dispute that is not lost', () => {
    high(dispute({ lossApplied: true, status: 'lost', lossResume: lr({ state: 'completed', completedGeneration: 2 }) }), { status: 'disputed' }, {}, /another generation/)
    high(dispute({ lossApplied: false, status: 'lost', lossResume: lr({ state: 'completed', completedGeneration: 1 }) }), { status: 'disputed' }, {}, /loss is not applied/)
    high(dispute({ lossApplied: true, status: 'lost', lossResume: lr({ state: 'completed', completedGeneration: 1 }) }), { status: 'completed' }, {}, /not disputed/)
    high(dispute({ lossApplied: true, adminConfirmation: { requestId: RID }, lossResume: lr({ state: 'completed', completedGeneration: 1 }) }), { status: 'disputed' }, {}, /confirmation is recorded but the dispute is "review"/)
  })
})

describe('attribution — never claimed', () => {
  it('another dispute already holds the reversed row → high, ambiguous, no debit, not this request', () => {
    const f = one(C(dispute(), { status: 'disputed' }, { otherDisputesApplied: 1 }))
    expect(f).toMatchObject({ severity: 'high', state: 'mismatch' })
    expect(f.reason).toMatch(/ANOTHER dispute already holds its reversal: attribution is ambiguous — this request did not make that reversal/)
    expect(f).not.toHaveProperty('observedPaise'); expect(f).not.toHaveProperty('expectedPaise')
  })
  it('a row refunded by another workflow is reported as such — never as a reversal by this request', () => {
    const a = one(C(dispute(), { status: 'refunded' }))
    expect(a.severity).toBe('info'); expect(a.reason).toMatch(/settlement row is "refunded", so the request cannot reverse it/)
    const b = one(C(dispute({ lossResume: lr({ executingAt: ts(NOW - 2 * RESUME_LOCK_MS) }) }), { status: 'refunded' }))
    expect(b.severity).toBe('medium'); expect(b.reason).toMatch(/reversed by another workflow, not by this request/)
  })
  it('no finding ever carries an amount; the evidence is the row and the authorization record', () => {
    const f = one(C(dispute(), { status: 'disputed' }))
    expect(f.sources).toEqual(['platformTransactions/ptx_reg1', `adminAuditLogs/${lossProcessingAuditIds('d1', RID).authorized}`])
    expect(f.reason).toContain('generation 1'); expect(f.reason).toContain('request …abcdef'); expect(f.reason).not.toContain(RID)
  })
  it('only LIVE records name an owner whose audits are read', () => {
    expect(liveProcessingOwner(dispute())).toEqual({ requestId: RID })
    expect(liveProcessingOwner(dispute({ lossResume: lr({ state: 'completed' }) }))).toBeNull()
    expect(liveProcessingOwner(dispute({ lossResume: lr({ generation: 'x' }) }))).toBeNull()
    expect(liveProcessingOwner(dispute({ lossResume: undefined }))).toBeNull()
    expect(liveProcessingOwner(dispute({ lossResume: lr({ requestId: 'bad id' }) }))).toBeNull()
  })
})

describe('SOURCE guards — read-only, bounded, server-only, D3 and reconRules untouched', () => {
  const mod = strip(src('lib/disputes/disputeLossProcessingRecon.ts'))
  const reads = strip(src('lib/finance/reconciliation/reconReads.ts'))
  it('the module is pure: no Admin SDK, no write, no financial helper, no money', () => {
    // (createHash('sha256').update(…) is the audit-id hash — a ')' precedes it; a Firestore write is called on a name: tx.update(…))
    expect(mod).not.toMatch(/firebase-admin|adminDb|runTransaction|(?<!\))\.(set|update|create|delete|add)\(|batch\(|FieldValue|stageAdminAudit|logAdminAction/)
    expect(mod.match(/\.update\(/g)).toHaveLength(1)                                                           // only the hash
    // ('paymentDisputes' appears as the finding's record collection name; the MODULE lib/disputes/paymentDisputes is never imported)
    expect(mod).not.toMatch(/applyDisputeLoss|reversePlatformTransactionAndDebit|disputeLossResume'|lib\/disputes\/paymentDisputes|clawback|revenueWallet|payout|releaseFunds|lib\/refunds|organizerWallets|walletTransactions|finalizeLossSummary|razorpay/i)
    expect([...mod.matchAll(/from '([^']+)'/g)].map(m => m[1]).sort()).toEqual(['@/lib/disputes/disputeLossResumeRules', '@/lib/disputes/disputeLossViewRules', '@/lib/finance/reconciliation/reconRules', 'node:crypto'])
    expect(mod).toContain("from '@/lib/disputes/disputeLossViewRules'")                                       // ONE definition of the phases
  })
  it('its audit ids are EXACTLY the resume module\'s formula', () => {
    const resume = src('lib/disputes/disputeLossResume.ts')
    const body = (t: string, name: string) => t.slice(t.indexOf(`export function ${name}(`)).split('\n').slice(1, 4).join('\n').trim()
    expect(body(src('lib/disputes/disputeLossProcessingRecon.ts'), 'lossProcessingAuditIds')).toBe(body(resume, 'resumeAuditIds'))
  })
  it('the reader: the fifth query is bounded; the audit reads are only for live owners; D3 is called unchanged next to it', () => {
    expect(reads).toContain("adminDb.collection('paymentDisputes').where('lossResume.state', 'in', ['authorized', 'executing']).limit(SCAN_CAP + 1).get()")
    expect(reads).toContain('processing.size > SCAN_CAP')
    expect(reads).toContain('for (const d of unique) { const o = liveProcessingOwner(d.data() as Doc); if (o) owners.set(d.id, o.requestId) }')
    expect(reads).toContain("const audits = await getMany('adminAuditLogs', [...owners].flatMap(")
    expect(reads).toContain('...disputeCheck(d.id, data, ledger, { lossAppliedOnRow: onRow, ...(pid ? { partialRow: partialRows.get(pid) ?? null } : {}) }),')   // WS4-C: + the partial row
    for (const q of reads.split('\n').filter(l => /adminDb\.collection\('paymentDisputes'\)/.test(l))) expect(q, q).toMatch(/\.limit\(SCAN_CAP \+ 1\)/)
  })
  it('server-only: imported by the reader alone — never by reconRules, a client component or the UI', () => {
    expect(src('lib/finance/reconciliation/reconRules.ts')).not.toMatch(/disputeLossProcessingRecon|disputeLossViewRules|disputeLossResumeRules|node:crypto/)
    const files: string[] = []
    const walk = (d: string) => { for (const e of readdirSync(join(process.cwd(), d), { withFileTypes: true })) { const p = `${d}/${e.name}`; if (e.isDirectory()) walk(p); else if (/\.tsx?$/.test(e.name)) files.push(p) } }
    walk('app'); walk('components'); walk('lib'); walk('features')
    expect(files.filter(f => src(f).includes("from '@/lib/disputes/disputeLossProcessingRecon'"))).toEqual(['lib/finance/reconciliation/reconReads.ts'])
  })
})
