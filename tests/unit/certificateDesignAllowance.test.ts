// The design replacement allowance: the pure rules (lib/certificates/designAllowance.ts) and where the server enforces
// them. The full flow, on real Firestore, is tests/emulator/certificateReplacementApproval.emu.test.ts.

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { designAllowance, designAllowanceRefusal, designAllowanceSummary, FREE_DESIGN_REPLACEMENTS } from '@/lib/certificates/designAllowance'
import type { DesignRequestRef } from '@/lib/certificates/designAllowance'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const req = (status: DesignRequestRef['status'], extra: Partial<DesignRequestRef> = {}): DesignRequestRef =>
  ({ requestId: 'C1~3~1', status, reason: 'logo', requestedAt: '2026-12-21T00:00:00Z', attempt: 1, ...extra })

describe('designAllowance', () => {
  it('2 free, then a request, then exactly one approved, then no policy', () => {
    expect(FREE_DESIGN_REPLACEMENTS).toBe(2)
    expect(designAllowance({})).toMatchObject({ state: 'free', remainingFree: 2, canReplace: true, canRequest: false })
    expect(designAllowance({ designReplacements: 1 })).toMatchObject({ state: 'free', remainingFree: 1, canReplace: true })
    expect(designAllowance({ designReplacements: 2 })).toMatchObject({ state: 'needs_request', canReplace: false, canRequest: true })
    expect(designAllowance({ designReplacements: 2, designReplacementRequest: req('pending') })).toMatchObject({ state: 'pending', canReplace: false, canRequest: false })
    expect(designAllowance({ designReplacements: 2, designReplacementRequest: req('rejected') })).toMatchObject({ state: 'rejected', canReplace: false, canRequest: true })
    expect(designAllowance({ designReplacements: 2, designReplacementGrants: 1, designReplacementRequest: req('approved') })).toMatchObject({ state: 'approved', canReplace: true })
    expect(designAllowance({ designReplacements: 3, designReplacementGrants: 1, designReplacementRequest: req('used') })).toMatchObject({ state: 'no_policy', canReplace: false, canRequest: false })
  })
  it('a browser-shaped value never adds replacements: bad numbers count as 0, and grants above 1 count as 1', () => {
    expect(designAllowance({ designReplacements: -5 as never })).toMatchObject({ used: 0 })
    expect(designAllowance({ designReplacements: '9' as never })).toMatchObject({ used: 0 })
    expect(designAllowance({ designReplacements: 3, designReplacementGrants: 7 })).toMatchObject({ state: 'no_policy', granted: 1 })
    expect(designAllowance({ designReplacements: 2, designReplacementRequest: req('approved') })).toMatchObject({ state: 'needs_request' })   // no grant on the record
  })
  it('refusals and summaries say what to do next', () => {
    expect(designAllowanceRefusal(designAllowance({ designReplacements: 1 }))).toBeNull()
    expect(designAllowanceSummary(designAllowance({ designReplacements: 1 }))).toBe('1 of 2 free design replacements left for this certificate.')
    expect(designAllowanceRefusal(designAllowance({ designReplacements: 2 }))).toMatch(/Ask for approval/)
    expect(designAllowanceRefusal(designAllowance({ designReplacements: 2, designReplacementRequest: req('rejected', { decisionReason: 'Use a reissue.' }) })))
      .toBe('Your request to replace this certificate’s design again was not approved: Use a reissue.')
    expect(designAllowanceRefusal(designAllowance({ designReplacements: 3, designReplacementGrants: 1 }))).toMatch(/Contact support/)
  })
})

describe('enforcement and wiring', () => {
  const fs = read('lib/certificates/firestore.ts')
  it('the claim and the commit of a design update both check the allowance from the record', () => {
    const claim = fs.slice(fs.indexOf('export async function claimDesignUpdate'), fs.indexOf('export async function commitDesignUpdate'))
    const commit = fs.slice(fs.indexOf('export async function commitDesignUpdate'), fs.indexOf('export async function releaseDesignUpdate'))
    expect(claim).toContain('designAllowanceRefusal(designAllowance(c))')
    expect(claim.indexOf('designAllowanceRefusal')).toBeLessThan(claim.indexOf('designUpdateLock: { owner'))
    expect(commit).toContain('designReplacements: FieldValue.increment(1)')
    expect(commit).toContain("tx.update(requestRef, { status: 'used'")
    expect(commit).not.toMatch(/consumed|txnReadUsage/)                                   // still no credit
  })
  it('the refusal reaches the organizer as 409 DESIGN_REPLACEMENT_LIMIT', () => {
    expect(read('lib/certificates/reissueError.ts')).toContain('err instanceof DesignAllowanceError) return { status: 409, error: err.message, code: DESIGN_REPLACEMENT_LIMIT_CODE }')
  })
  it('requests stage the Super Admin email + in-app item in their transaction, and tell nobody else', () => {
    const svc = read('lib/certificates/replacementRequests.ts')
    expect(svc).toContain('stageOutboxMessage(tx, alert)')
    expect(svc).not.toMatch(/attendeeOutbox|notificationEngine|whatsapp|sendEmail/i)
    expect(read('lib/notifications/actionAlerts.ts')).toMatch(/audience: \{ kind: 'super_admins' \}, adminKind: 'certificate_replacement'/)
  })
  it('every Super Admin route requires a Super Admin; the organizer route requires workspace + event ownership', () => {
    for (const p of ['app/api/admin/certificate-replacements/route.ts', 'app/api/admin/certificate-replacements/[id]/route.ts']) {
      const src = read(p)
      expect(src.match(/export async function (GET|POST)/g)!.length).toBe(src.match(/await requireSuperAdmin\(req\)/g)!.length)
    }
    const org = read('app/api/organizer/events/[eventId]/certificates/replacement-requests/route.ts')
    expect(org).toContain("authorizeWorkspace(req, 'certificates')")
    expect(org).toContain('users/${uid}/eventDrafts/${eventId}')
    expect(org).not.toMatch(/designReplacements|status:\s*body/)                        // nothing about the allowance is read from the body
  })
})
