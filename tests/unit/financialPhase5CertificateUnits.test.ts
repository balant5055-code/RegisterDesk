// Financial remediation · Phase 5 (P2-5) — certificate unit outcomes: the pure stale-claim decision, and
// the source contracts (the record is written ONLY under its claim; a failure is SETTLED, never released
// on the error alone; the artifact is deleted only after the decision). Behaviour on real Firestore:
// tests/emulator/financialPhase5CertificateUnits.emu.test.ts.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {} }))
vi.mock('@/features/platform-storage', () => ({ storage: {} }))
vi.mock('@/lib/firebase/storage/admin', () => ({ deleteServerFile: async () => {} }))

import { decideStaleClaim, certificateUnitKey } from '@/lib/certificates/firestore'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const reads = (o: Partial<Parameters<typeof decideStaleClaim>[1]> = {}) => ({
  draftId: 'd1', unitKey: 'cert_X', recordSameTuple: false, recordOtherTuple: false, tupleHasOtherCertificate: false,
  usage: { exists: false, quantity: 0 }, ...o,
})
const U = { exists: true, quantity: 1 }

describe('a stale claim’s outcome (pure)', () => {
  it('certificate exists ⇒ the unit is USED (kept); without a unit ⇒ review, never a silent take', () => {
    expect(decideStaleClaim({ state: 'issued' }, reads({ recordSameTuple: true, usage: U }))).toEqual({ kind: 'used' })
    expect(decideStaleClaim({ state: 'issuing' }, reads({ recordSameTuple: true, usage: U }))).toEqual({ kind: 'used' })
    expect(decideStaleClaim({ state: 'issued' }, reads({ recordSameTuple: true }))).toEqual({ kind: 'review', reason: 'certificate_without_unit' })
  })
  it('no certificate for the claim, still issuing ⇒ release the unit (or nothing to release)', () => {
    expect(decideStaleClaim({ state: 'issuing' }, reads({ usage: U }))).toEqual({ kind: 'release' })
    expect(decideStaleClaim({}, reads({ usage: U }))).toEqual({ kind: 'release' })                // legacy claim (no state)
    expect(decideStaleClaim({ state: 'issuing' }, reads())).toEqual({ kind: 'nothing' })
  })
  it('contradictions are reviewed, never released', () => {
    expect(decideStaleClaim({ state: 'issued' }, reads({ usage: U }))).toEqual({ kind: 'review', reason: 'claim_issued_but_certificate_missing' })
    expect(decideStaleClaim({ state: 'issued' }, reads())).toEqual({ kind: 'review', reason: 'claim_issued_but_certificate_missing' })
    expect(decideStaleClaim({ state: 'issuing' }, reads({ usage: U, tupleHasOtherCertificate: true }))).toEqual({ kind: 'review', reason: 'unit_with_certificate_under_other_id' })
    expect(decideStaleClaim({ state: 'issuing' }, reads({ draftId: null }))).toEqual({ kind: 'review', reason: 'unit_ledger_unknown' })
  })
  it('a record under the claim’s id for ANOTHER tuple (an id collision) does not make this claim issued', () => {
    expect(decideStaleClaim({ state: 'issuing' }, reads({ recordOtherTuple: true, usage: U }))).toEqual({ kind: 'release' })
  })
  it('the unit key scheme is unchanged', () => { expect(certificateUnitKey('RDC-2026-AB12CD')).toBe('cert_RDC-2026-AB12CD') })
})

describe('source contracts', () => {
  const fs = stripComments(code('lib/certificates/firestore.ts'))
  const gen = stripComments(code('lib/certificates/generate.ts'))
  it('the certificate record is created ONLY inside a transaction that requires its claim, and marks it issued', () => {
    const body = fs.slice(fs.indexOf('export async function issueCertificateUnderClaim('))
    expect(body).toContain('if (!c || c.certificateId !== input.certificateId || c.reviewRequired === true) throw new CertificateClaimLostError()')
    expect(body.indexOf('tx.create(ref, newCertificateDoc(input))')).toBeGreaterThan(body.indexOf('throw new CertificateClaimLostError()'))
    expect(body).toContain("tx.update(claimRef, { state: 'issued', issuedAt: FieldValue.serverTimestamp() })")
    expect(gen).toContain('const certificate: Certificate = await issueCertificateUnderClaim(certInput, certificateType)')
    expect(gen).not.toMatch(/\bcreateCertificate\(/)
  })
  it('a failure never releases on the error alone: it is settled from the records; the artifact goes only after', () => {
    expect(gen).not.toMatch(/releaseServiceUnits\(/)
    const settleAt = gen.indexOf('settled = await settleFailedIssuance(')
    expect(settleAt).toBeGreaterThan(-1)
    expect(settleAt).toBeLessThan(gen.indexOf('await deleteCertificateArtifact(uploadedFileKey)'))
    expect(gen).toContain("if (uploadedFileKey && (settled === 'released' || settled === 'nothing' || settled === 'not_owned')) {")
  })
  it('a release happens only in the same transaction that deletes the claim (the proof), keyed by the usage record', () => {
    const settle = fs.slice(fs.indexOf('export async function settleFailedIssuance('))
    expect(settle.indexOf("if (decision.kind === 'release') stageUnitRelease(tx, c, reads, 'generation_failure')")).toBeLessThan(settle.indexOf('tx.delete(claimRef)'))
    const sweep = fs.slice(fs.indexOf('export async function sweepStaleCertificateClaims('), fs.indexOf('export const CERTIFICATE_UNIT_RELEASES'))
    expect(sweep).toContain("if (decision.kind === 'release') stageUnitRelease(tx, c, reads, 'stale_claim_sweep')\n      tx.delete(doc.ref)")
    expect(fs).toContain("txnTrimUnits(tx, r.draftId, 'certificates', r.unitKey, r.usage, 0)")
  })
  it('the cron drains while it makes progress; claims under review do not spin it', () => {
    const cron = code('app/api/cron/certificate-claims/route.ts')
    expect(cron).toContain('if (r.scanned < BATCH || r.deleted === 0) break')
  })
})
