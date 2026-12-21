// CERT-P3 — the pure rules behind reissue, eligibility, programs and the guided flow, and what every confirmation says.

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/firebase/admin', () => ({ adminDb: {}, adminAuth: {} }))
vi.mock('@/components/ui/Dialog', () => ({
  Dialog: (p: { title: string; children: ReactNode; footer?: ReactNode }) => createElement('section', null, p.title, p.children, p.footer),
}))

import { certificateExclusion, correctedDetails, REVIEW_GROUPS } from '@/lib/certificates/eligibility'
import { eventIsCancelled } from '@/lib/certificates/eventGate'
import { designsApproved, generationBlocker, GUIDED_STEPS, reviewGroupsShown, stepStatus, type GuidedState } from '@/lib/certificates/guidedWorkflow'
import { ACTIVATE_TEMPLATE_FACTS, bulkReplacementFacts, DELETE_CREDIT_FACT, ORIGINAL_REGENERATION_FACTS, replacementFacts, RESTORE_FACTS, REVOKE_FACTS } from '@/lib/certificates/lifecycleCopy'
import { programFor } from '@/lib/certificates/programs'
import { buildCertificateOverview } from '@/lib/certificates/report'
import { certificateStands } from '@/lib/certificates/types'
import { validateJobCreate } from '@/lib/certificates/validation'
import { ActivateTemplateDialog, RestoreDialog } from '@/components/certificates/hub/LifecycleDialogs'

describe('who may receive one', () => {
  it.each([
    [{ status: 'confirmed', paymentStatus: 'paid' }, null], [{ status: 'confirmed' }, null],
    [{ status: 'confirmed', paymentStatus: 'partially_refunded' }, null],
    [{ status: 'confirmed', paymentStatus: 'refunded' }, 'refunded'], [{ status: 'confirmed', paymentStatus: 'pending' }, 'payment_pending'],
    [{ status: 'cancelled', paymentStatus: 'refunded' }, 'cancelled'], [{ status: 'rejected' }, 'rejected'], [{ status: 'waitlisted' }, 'waitlisted'],
    [{ status: 'pending' }, 'awaiting_approval'], [{ status: 'something new' }, 'not_confirmed'], [undefined, 'not_confirmed'],
  ])('%j → %s', (reg, why) => expect(certificateExclusion(reg)).toBe(why))

  it('every reason is a group of the review', () => {
    for (const g of ['cancelled', 'rejected', 'refunded', 'waitlisted', 'payment_pending', 'awaiting_approval', 'not_confirmed']) expect(REVIEW_GROUPS.some(x => x.id === g), g).toBe(true)
  })
  it('only a cancelled event is closed, not one that took place', () => {
    expect([{ lifecycleStatus: 'cancelled' }, { lifecycleStatus: 'archived', cancelledAt: 1 }, { lifecycleStatus: 'archived' }, { lifecycleStatus: 'completed' }, undefined].map(eventIsCancelled))
      .toEqual([true, true, false, false, false])
  })
})

describe('what counts as a correction', () => {
  it('a changed value does; a value that is empty now keeps the issued one; a certificate’s own values never do', () => {
    const r = correctedDetails(
      { participantName: 'Asha Roa', bibNumber: '12', certificateId: 'A', issueDate: 'x' },
      { participantName: ' Asha Rao ', bibNumber: '', certificateId: 'B', issueDate: 'y', passName: '' })
    expect(r.changes.map(c => [c.key, c.from, c.to])).toEqual([['participantName', 'Asha Roa', 'Asha Rao']])
    expect(r.merged).toMatchObject({ participantName: 'Asha Rao', bibNumber: '12' })
    expect(r.merged).not.toHaveProperty('certificateId')
  })
})

describe('programs', () => {
  const fallback = { templateId: 'ACTIVE', certificateType: 'participation' as const }
  const reg = { status: 'confirmed', passName: 'Elite', attendee: { name: 'A', email: 'a@rd.test' } } as never
  const rule = (templateId: string, certificateType: string) => ({ id: templateId, field: 'passType', op: 'eq', value: 'Elite', templateId, certificateType }) as never
  it('the first match decides template and type — also when it names the active template', () => {
    expect(programFor([rule('ACTIVE', 'winner'), rule('B', 'volunteer')], reg, fallback, () => true)).toMatchObject({ templateId: 'ACTIVE', certificateType: 'winner' })
  })
  it('a program whose template is gone falls back to the active template and the chosen type', () => {
    expect(programFor([rule('GONE', 'winner')], reg, fallback, () => false)).toEqual({ ...fallback, matchedRuleId: null })
  })
  it('a job applies them unless told otherwise, and carries only well-formed approvals', () => {
    const v = (b: object) => { const r = validateJobCreate({ scope: 'all', ...b }); return r.ok ? [r.value.applyPrograms, r.value.approvedVersionIds] : r }
    expect(v({})).toEqual([true, null])
    expect(v({ applyPrograms: false, approvedVersionIds: ['a', 5, null] })).toEqual([false, ['a']])
  })
})

describe('the guided flow', () => {
  const design = { templateId: 'T', name: 'Classic', versionId: 'V1', version: 1, certificateType: 'participation' as const, count: 2, issues: [] as string[] }
  const review = { blocked: null, hasPrograms: false, emailsOn: true, designs: [design], summary: { exact: true, registrations: 3, holdOtherType: 0, groups: { eligible: 2 } } }
  const ok: GuidedState = { gate: { blocked: false, tone: 'info', message: 'm', href: null }, review, approved: ['V1'], hasTemplate: true, templateIssues: [], generated: 0 }

  it('has the six steps in order', () => {
    expect(GUIDED_STEPS.map(s => s.id)).toEqual(['allowance', 'template', 'participants', 'approve', 'generate', 'deliver'])
  })
  it.each<[string, Partial<GuidedState>, string | null]>([
    ['everything in place', {}, null],
    ['no credits', { gate: { blocked: true, tone: 'warning', message: 'none', href: null } }, 'allowance'],
    ['no active template', { hasTemplate: false }, 'template'],
    ['participants not checked yet', { review: undefined }, 'participants'],
    ['participants could not be checked', { review: null }, 'participants'],
    ['event cancelled or switched off', { review: { ...review, blocked: 'This event is cancelled' } }, 'participants'],
    ['a design with a fault', { review: { ...review, designs: [{ ...design, issues: ['No name'] }] } }, 'template'],
    ['not approved', { approved: [] }, 'approve'],
    ['one of two designs not approved', { review: { ...review, designs: [design, { ...design, versionId: 'V2' }] } }, 'approve'],
    ['no design at all', { review: { ...review, designs: [] } }, 'approve'],
  ])('%s', (_l, over, step) => expect(generationBlocker({ ...ok, ...over })?.step ?? null).toBe(step))

  it('an approval belongs to a version: an edited design is not approved', () => {
    expect(designsApproved([design], ['V1'])).toBe(true)
    expect(designsApproved([{ ...design, versionId: 'V1-edited' }], ['V1'])).toBe(false)
    expect([stepStatus('approve', ok), stepStatus('approve', { ...ok, approved: [] }), stepStatus('allowance', { ...ok, gate: { ...ok.gate, blocked: true } })]).toEqual(['done', 'todo', 'attention'])
  })
  it('Generate is done only when nobody checked is left, not because some certificates exist', () => {
    const none = { ...review, summary: { ...review.summary, groups: { already_issued: 3 } } }
    expect([{ generated: 3, review: undefined }, { generated: 3 }, { generated: 3, review: none }, { generated: 0, review: none }].map(o => stepStatus('generate', { ...ok, ...o }))).toEqual(['todo', 'todo', 'done', 'todo'])
  })
  it('shows eligible and already issued always, other groups only with people in them', () => {
    expect(reviewGroupsShown({ refunded: 2 }).map(g => [g.id, g.count])).toEqual([['eligible', 0], ['already_issued', 0], ['refunded', 2]])
  })
})

describe('what each confirmation says', () => {
  const all = { correction: replacementFacts('correction', true), design: replacementFacts('design', false), bulk: bulkReplacementFacts(3), revoke: REVOKE_FACTS, restore: RESTORE_FACTS, activate: ACTIVATE_TEMPLATE_FACTS, again: ORIGINAL_REGENERATION_FACTS }
  it.each(Object.entries(all))('%s: credits, the link or QR code, and who is told', (_k, facts) => {
    const t = facts.join(' ')
    expect(t).toMatch(/credit/i)
    expect(t).toMatch(/link|QR/)
    expect(t).toMatch(/nobody is notified|participant is not notified/i)
  })
  it('a correction is free, ends the old certificate and says a photo is not copied', () => {
    expect(all.correction.join(' ')).toMatch(/Free.*“Replaced”.*no longer valid.*photo/)
    expect(all.design.join(' ')).not.toMatch(/photo/)
  })
  it('deletion states that its credit does not come back, in the dialog itself', () => {
    expect(DELETE_CREDIT_FACT).toBe('Deleting an issued certificate does not return its credit.')
    expect(readFileSync('components/certificates/hub/RecipientsPanel.tsx', 'utf8')).toContain('{DELETE_CREDIT_FACT}')
  })
  it('opening a dialog runs nothing; it offers Cancel and the named action', () => {
    const run = vi.fn()
    const cert = { certificateId: 'RDC-1', attendeeName: 'Asha', certificateType: 'participation' } as never
    const restore = renderToStaticMarkup(createElement(RestoreDialog, { certificate: cert, onClose() {}, onConfirm: run }))
    const activate = renderToStaticMarkup(createElement(ActivateTemplateDialog, { name: 'Classic', onClose() {}, onConfirm: run }))
    expect(restore).toMatch(/Asha.*RDC-1.*valid again.*Cancel.*Restore/)
    expect(activate).toMatch(/Classic.*already issued keep the design.*Cancel.*Use this design/)
    expect(run).not.toHaveBeenCalled()
  })
  it('restore, revoke, replace and activate all ask first; viewing and downloading do not', () => {
    const r = readFileSync('components/certificates/hub/RecipientsPanel.tsx', 'utf8')
    for (const opener of ['setRestoring(c)', 'setRevoking(c)', 'setDeleting([c.certificateId])', 'setReissuing(c)']) expect(r).toContain(opener)
    expect(r.match(/api\.restore\(/g)).toHaveLength(1)
    for (const p of ['TemplatesPanel', 'GuidedSteps']) {
      const s = readFileSync(`components/certificates/hub/${p}.tsx`, 'utf8')
      expect(s.match(/isActive: true \}/g), p).toHaveLength(1)
      expect(s.indexOf('<ActivateTemplateDialog'), p).toBeLessThan(s.indexOf('isActive: true }'))
    }
  })
})

describe('a replaced certificate is history, not a certificate', () => {
  it('does not stand and is not counted as generated', () => {
    expect(['generated', 'emailed', 'revoked', 'replaced'].map(status => certificateStands({ status }))).toEqual([true, true, false, false])
    const o = buildCertificateOverview({ total: 5, generated: 2, emailed: 0, emailedSent: 0, emailedDelivered: 0, revoked: 1, replaced: 2, failed: 0, downloadsTotal: 0 })
    expect([o.generated.value, o.replaced.value]).toEqual([2, 2])
  })
  it('the lifecycle code sends nothing and never touches credits', () => {
    for (const f of ['reissue', 'history', 'deletion', 'review']) {
      const s = readFileSync(`lib/certificates/${f}.ts`, 'utf8')
      expect(s, f).not.toMatch(/emailCertificate\(|sendCertificateWhatsApp\(|reserveServiceUnits|releaseServiceUnits|chargeCertificate/)
    }
  })
})
