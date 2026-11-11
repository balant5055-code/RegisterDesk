// F-01 follow-up — the event-deletion gate (lib/events/eventDeletionGate.ts): the pure rules, and the source contracts
// that make it a real serialization point (every money transaction reads the gate document BEFORE its first write;
// the deletion writes it before anything is deleted). Behaviour and the forced interleavings on real Firestore:
// tests/emulator/financialF01DeletionGate.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: { collection: (c: string) => ({ doc: (id: string) => ({ path: `${c}/${id}` }) }) } }))

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const G = await import('@/lib/events/eventDeletionGate')

const paidReg = (o: Record<string, unknown> = {}) => ({
  status: 'confirmed', paymentStatus: 'paid', amount: 50_000, paymentOrderId: 'order_1', paymentId: 'pay_1', ...o,
})

describe('gate state — absent / aborted ⇒ none; anything but "completed" is in progress (fail closed)', () => {
  it('states', () => {
    expect(G.deletionGateState(undefined)).toBeNull()
    expect(G.deletionGateState({ state: 'aborted' })).toBeNull()
    expect(G.deletionGateState({ state: 'completed' })).toBe('completed')
    expect(G.deletionGateState({ state: 'in_progress' })).toBe('in_progress')
    expect(G.deletionGateState({ state: 'garbage' })).toBe('in_progress')
    expect(G.deletionGateState({})).toBe('in_progress')
  })
  it('gate ids are slugs, never paths', () => {
    expect(G.deletionGateRef('e1')).toMatchObject({ path: 'eventDeletionGates/e1' })
    for (const bad of ['', 'a/b', undefined, 7]) expect(G.deletionGateRef(bad)).toBeNull()
  })
})

describe('settlement and credit decisions', () => {
  it('settlement is refused only while a deletion is in progress (a completed gate lets a reused slug sell)', () => {
    expect(G.settlementRefusedByDeletionGate({ state: 'in_progress' })).toBe(true)
    expect(G.settlementRefusedByDeletionGate({ state: 'completed' })).toBe(false)
    expect(G.settlementRefusedByDeletionGate({ state: 'aborted' })).toBe(false)
    expect(G.settlementRefusedByDeletionGate(undefined)).toBe(false)
  })
  it('a credit is refused only for a registration that no longer exists under an in-progress or completed gate', () => {
    for (const state of ['in_progress', 'completed']) {
      expect(G.creditRefusedByDeletionGate({ state }, false)).toBe(true)
      expect(G.creditRefusedByDeletionGate({ state }, true)).toBe(false)     // it exists ⇒ serializes with the page delete
    }
    expect(G.creditRefusedByDeletionGate({ state: 'aborted' }, false)).toBe(false)
    expect(G.creditRefusedByDeletionGate(undefined, false)).toBe(false)     // no deletion: the F-01 integrity rules decide
  })
})

describe('per-registration deletion block — the financial guard, per document', () => {
  const none = { exists: false }
  it('a paid registration awaiting approval', () => {
    expect(G.registrationDeletionBlock(paidReg({ status: 'pending' }), { exists: true, status: 'completed', releaseStatus: 'held' })).toBe('PAID_REGISTRATIONS_AWAITING_APPROVAL')
    expect(G.registrationDeletionBlock(paidReg({ status: 'pending', paymentStatus: 'refund_pending' }), none)).toBe('PAID_REGISTRATIONS_AWAITING_APPROVAL')
  })
  it('an unreleased ledger row (pending or held, whatever holds it)', () => {
    expect(G.registrationDeletionBlock(paidReg(), { exists: true, status: 'completed', releaseStatus: 'pending' })).toBe('UNRELEASED_REGISTRATION_SETTLEMENTS')
    expect(G.registrationDeletionBlock(paidReg(), { exists: true, status: 'completed', releaseStatus: 'held' })).toBe('UNRELEASED_REGISTRATION_SETTLEMENTS')
    // even on a refunded registration (e.g. a refund review hold)
    expect(G.registrationDeletionBlock(paidReg({ paymentStatus: 'refunded' }), { exists: true, status: 'completed', releaseStatus: 'held' })).toBe('UNRELEASED_REGISTRATION_SETTLEMENTS')
  })
  it('a paid registration whose ledger row does not exist yet', () => {
    expect(G.registrationDeletionBlock(paidReg(), none)).toBe('PENDING_REGISTRATION_CREDITS')
    expect(G.registrationDeletionBlock(paidReg({ paymentOrderId: undefined, razorpayOrderId: 'order_legacy' }), null)).toBe('PENDING_REGISTRATION_CREDITS')
  })
  it('deletable: released / refunded rows; refunded, free, walk-in and offline registrations owe no row', () => {
    expect(G.registrationDeletionBlock(paidReg(), { exists: true, status: 'completed', releaseStatus: 'released' })).toBeNull()
    expect(G.registrationDeletionBlock(paidReg(), { exists: true, status: 'refunded', releaseStatus: 'pending' })).toBeNull()
    expect(G.registrationDeletionBlock(paidReg({ paymentStatus: 'refunded' }), none)).toBeNull()
    expect(G.registrationDeletionBlock({ status: 'confirmed', paymentStatus: 'not_required', amount: 0 }, null)).toBeNull()
    expect(G.registrationDeletionBlock(paidReg({ paymentOrderId: undefined }), null)).toBeNull()        // cash / offline: no gateway order
    expect(G.registrationDeletionBlock(paidReg({ paymentId: undefined }), none)).toBeNull()
    expect(G.registrationDeletionBlock({ status: 'pending', paymentStatus: 'not_required', amount: 0 }, null)).toBeNull()   // free pending
  })
})

describe('source contracts — the gate is read INSIDE each money transaction, before its first write', () => {
  const before = (src: string, a: string, b: string) => {
    const i = src.indexOf(a), j = src.indexOf(b)
    expect(i, a).toBeGreaterThan(-1); expect(j, b).toBeGreaterThan(-1)
    expect(i, `${a} before ${b}`).toBeLessThan(j)
  }
  it('settlement: the gate is in the same read batch as the event, refused before the registration is staged', () => {
    const s = code('lib/payments/settleCapturedRegistration.ts')
    const txn = s.slice(s.indexOf('await adminDb.runTransaction(async txn => {'))
    before(txn, 'deletionGate ? txn.get(deletionGate) : Promise.resolve(null)', 'if (settlementRefusedByDeletionGate(deletionGateSnap?.data())) throw new EventDeletionInProgressError()')
    before(txn, 'throw new EventDeletionInProgressError()', 'txn.set(regRef, {')
    expect(s).toContain('if (err instanceof EventDeletionInProgressError) return holdForReview(err.reason)')
  })
  it('every other registration (free, walk-in, imported): createRegistration reads the gate in its first read batch, before any write', () => {
    const s = code('lib/firebase/firestore/registrations.ts')
    const fn = s.slice(s.indexOf('export async function createRegistration('), s.indexOf('// ─── Ownership resolution'))
    const txn = fn.slice(fn.indexOf('await adminDb.runTransaction(async txn => {'))
    before(txn, '...claimReads, deletionGate ? txn.get(deletionGate) : Promise.resolve(null)])', 'if (settlementRefusedByDeletionGate(deletionGateSnap?.data())) throw new EventDeletionInProgressError()')
    before(txn, 'throw new EventDeletionInProgressError()', 'txn.set(regRef, regDoc)')
    expect(txn.indexOf('txn.set(')).toBeGreaterThan(txn.indexOf('throw new EventDeletionInProgressError()'))
    // the two routes that answer a person map it to a clear 409 (the import job records the row as failed)
    for (const route of ['app/api/registrations/submit/route.ts', 'app/api/checkin/walkin/route.ts']) {
      expect(code(route), route).toMatch(/if \(err instanceof EventDeletionInProgressError\) \{[\s\S]{0,400}status: 409/)
    }
  })
  it('settlement and createRegistration are the ONLY writers of a new registration document', () => {
    // A new registration is a `set` of a fresh registrations/{uuid}; every other registration write in the
    // application is an update / merge of an EXISTING document (it serializes with the verified page instead).
    // A tripwire over every application source file: a new minting site must be gated and added here.
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name.startsWith('.')) continue
        const full = path.join(dir, name)
        if (statSync(full).isDirectory()) walk(full)
        else if (name.endsWith('.ts') || name.endsWith('.tsx')) files.push(full)
      }
    }
    for (const top of ['app', 'lib', 'features', 'components']) walk(path.resolve(__dirname, '../..', top))
    const rel = (f: string) => path.relative(path.resolve(__dirname, '../..'), f).split(path.sep).join('/')
    const hits = (re: RegExp) => files.filter(f => re.test(readFileSync(f, 'utf8'))).map(rel)
    expect(hits(/collection\(['"]registrations['"]\)\s*\.(add\(|doc\(\s*\))/)).toEqual([])                    // no auto-id registrations
    expect(hits(/collection\(['"]registrations['"]\)\s*\.doc\(crypto\.randomUUID\(\)\)/)).toEqual(['lib/payments/settleCapturedRegistration.ts'])
    expect(hits(/txn\.set\(regRef, regDoc\)/)).toEqual(['lib/firebase/firestore/registrations.ts'])
    const create = code('lib/firebase/firestore/registrations.ts')
    expect(create).toContain("const registrationId = crypto.randomUUID()")
    expect(create.match(/crypto\.randomUUID\(\)/g)).toHaveLength(1)
  }, 60_000)   // reads every application source file
  it('credit: the gate is read with the registration, refused before the ledger row is written; existing rows stay idempotent', () => {
    const s = code('lib/firebase/firestore/platformTransactions.ts')
    const fn = s.slice(s.indexOf('export async function recordPlatformTransactionAndCredit('))
    before(fn, 'if (existing.exists) return { created: false }', 'gateRef ? tx.get(gateRef) : Promise.resolve(null)')
    before(fn, "if (decision.action === 'skip')", 'if (creditRefusedByDeletionGate(gateSnap?.data(), regSnap.exists))')
    before(fn, 'throw new EventDeletionCreditRefusedError(', 'tx.set(txRef, {')
  })
  it('every credit caller turns a throw into a durable pending reconciliation', () => {
    const settle = code('lib/payments/settleCapturedRegistration.ts')
    expect(settle).toMatch(/await recordPlatformTransactionAndCredit\(ledger, credit\)\n\s*\} catch \(walletErr\) \{\n\s*await recordRegistrationFinancialReconciliation\(/)
    const recon = code('lib/payments/registrationReconciliation.ts')
    // the uncredited sweep: a REFUSED credit is recorded and given its terminal state at once (never left pending);
    // any other throw is recorded as a pending reconciliation for the drain
    const sweepCatch = recon.slice(recon.indexOf('const r = await recordPlatformTransactionAndCredit(bundle.ledger, bundle.credit)'))
    expect(sweepCatch).toMatch(/\} catch \(recordErr\) \{[\s\S]{0,400}if \(recordErr instanceof EventDeletionCreditRefusedError\) \{\n\s*await recordRegistrationFinancialReconciliation\(\{[\s\S]{0,300}await settleRefusedCredit\(adminDb\.collection\(COLLECTION\)\.doc\(registrationId\), bundle\.ledger, recordErr\.message\)[\s\S]{0,200}continue\n\s*\}\n\s*\/\/[^\n]*\n\s*await recordRegistrationFinancialReconciliation\(/)
    // the drain: a refused credit gets its terminal state; any other throw keeps the record pending (attempts + lastError)
    expect(recon).toMatch(/const r = await recordPlatformTransactionAndCredit\(d\.ledger, d\.credit\)[\s\S]{0,900}\} catch \(e\) \{[\s\S]{0,300}if \(e instanceof EventDeletionCreditRefusedError\) \{\n\s*const v = await settleRefusedCredit\(doc\.ref, d\.ledger, e\.message\)[\s\S]{0,200}await doc\.ref\.set\(\n\s*\{\n\s*attempts:\s+FieldValue\.increment\(1\)/)
  })
  it('restore: refused in the lifecycle transaction while the gate is open', () => {
    const s = code('lib/events/lifecycle.ts')
    const txn = s.slice(s.indexOf('const txnFailure = await adminDb.runTransaction('))
    before(txn, "const restoreGate = action === 'restore' ? deletionGateRef(slug) : null", 'txn.update(')
    expect(txn).toContain("code: 'EVENT_DELETION_IN_PROGRESS'")
  })
  it('the DELETE route: pre-check → open gate → check under the gate → destruction mark → gated run', () => {
    const r = code('app/api/organizer/events/[eventId]/route.ts')
    const DELETE = r.slice(r.indexOf('export async function DELETE('))
    before(DELETE, 'const financial = await checkEventDeletionFinancials(', 'gate = await openDeletionGate(target)')
    before(DELETE, 'gate = await openDeletionGate(target)', 'const gated = await checkEventDeletionFinancials(')
    before(DELETE, 'const gated = await checkEventDeletionFinancials(', 'started = await markDeletionDestructionStarted(target)')
    before(DELETE, 'started = await markDeletionDestructionStarted(target)', 'await runEventDeletion(target, undefined, undefined, {\n    beforeAnchor:')
    expect(DELETE).toContain('if (!gate.destructionStarted) await abandonUnstartedDeletionGate(target)')
    expect(DELETE).toContain('const refusal = deletionFinancialRefusal(registrationsBlocked)')
  })
  it('the gated runner: verified registration pages, a stop (never skip) on failure, and ONE anchor transaction', () => {
    const d = code('lib/events/eventDeletion.ts')
    expect(d).toContain("if (step?.kind === 'query' && step.collection === 'registrations') {")
    expect(d).toContain('page = await deleteVerifiedRegistrationPage(target)')
    expect(d).toContain('await completeDeletionAnchors(target)')
    const m = d.slice(d.indexOf('export function buildDeletionManifest'), d.indexOf('// ─── Execution'))
    // the anchor transaction replaces exactly the LAST two steps
    expect(m.trimEnd()).toMatch(/\{ kind: 'doc', label: 'eventDraft', path: `users\/\$\{organizerUid\}\/eventDrafts\/\$\{eventId\}` \},\n\s*\{ kind: 'doc', label: 'events',\s+path: `events\/\$\{slug\}` \},\n\s*\]\n\}$/)
    expect(m).not.toContain('eventDeletionGates')   // the gate outlives the event
    const g = code('lib/events/eventDeletionGate.ts')
    const page = g.slice(g.indexOf('export async function deleteVerifiedRegistrationPage('))
    before(page, 'const gateSnap = await tx.get(gate)', 'const regs = await tx.getAll(...refs)')
    before(page, 'const regs = await tx.getAll(...refs)', "adminDb.collection('platformTransactions').doc(`ptx_${s.id}`)")
    before(page, 'if (counts.size) return', 'for (const s of present) tx.delete(s.ref)')
    const anchors = g.slice(g.indexOf('export async function completeDeletionAnchors('))
    before(anchors, 'const snap = await tx.get(gate)', 'tx.delete(adminDb.doc(`users/${t.organizerUid}/eventDrafts/${t.eventId}`))')
    expect(anchors).toContain("tx.update(gate, { state: 'completed'")
  })
})
