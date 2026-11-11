// RD-B2 · Task 10 (the submission-success screen) and Task 4 (wizard reliability: the Free/Paid
// switch, Fundraising Step Health, progress after an event-type change).

import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('next/link', () => ({
  default: ({ href, children, prefetch, ...rest }: { href: string; children: ReactNode; prefetch?: boolean }) =>
    createElement('a', { href, 'data-prefetch': String(prefetch), ...rest }, children),
}))

import {
  submissionOutcomeFrom, submissionCopy, submissionActions, eventWorkspaceHref, parseSubmissionMarker,
  SUBMISSION_MARKER_KEY, type SubmissionOutcome,
} from '@/lib/events/builder/submissionOutcome'
import { SubmissionSuccess } from '@/components/event-builder/SubmissionSuccess'
import { planPricingModeSwitch, pricingModeConfirmation } from '@/lib/events/builder/pricingModeSwitch'
import { publishValueIssues, introducedValueIssues } from '@/lib/events/eventValueRules'
import { fundraisingIssues, stepOfField, isFieldRequired, publishIssuesFor, valueFindings, FIELD } from '@/lib/events/builder/stepHealth'
import { validateFundraising } from '@/lib/events/builder/stepValidation'
import { makeBlankLinkedCampaignDraft, type LinkedCampaignDraft } from '@/lib/campaigns/linkedCampaignConfig'
import { remapProgressForFlow, flowForType, indexOfStep } from '@/lib/events/builder/stepRegistry'

// Normalised: this checkout may hold CRLF working copies.
const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const WIZARD  = code('app/(dashboard)/dashboard/events/new/page.tsx')
const SUCCESS = code('components/event-builder/SubmissionSuccess.tsx')
const between = (s: string, a: string, b: string) => { const i = s.indexOf(a); const j = s.indexOf(b, i + 1); expect(i, a).toBeGreaterThanOrEqual(0); expect(j, b).toBeGreaterThan(i); return s.slice(i, j) }

const render = (outcome: SubmissionOutcome, over: Partial<Parameters<typeof SubmissionSuccess>[0]> = {}) =>
  renderToStaticMarkup(createElement(SubmissionSuccess, {
    outcome, draftId: 'drf_1', eventName: 'City Run', isFree: false, publicPath: '/events/city-run', ...over,
  }))

// ═══ Task 10 · the outcome comes from the persisted lifecycle ═══════════════════

describe('Task 10 · outcome per persisted status', () => {
  it('published ⇒ live; pending_review ⇒ pending (or resubmitted); changes_requested wins over the legacy status', () => {
    expect(submissionOutcomeFrom({ lifecycleStatus: 'published' })).toBe('live')
    expect(submissionOutcomeFrom({ lifecycleStatus: 'pending_review' })).toBe('pending_review')
    expect(submissionOutcomeFrom({ lifecycleStatus: 'pending_review' }, 'resubmitted')).toBe('resubmitted')
    expect(submissionOutcomeFrom({ lifecycleStatus: 'changes_requested', status: 'pending_review' })).toBe('changes_requested')
  })
  it('a legacy draft without lifecycleStatus falls back to status', () => {
    expect(submissionOutcomeFrom({ status: 'published' })).toBe('live')
    expect(submissionOutcomeFrom({ status: 'pending_review' })).toBe('pending_review')
  })
  it('states this screen does not describe ⇒ null (the wizard shows its steps instead)', () => {
    for (const s of ['draft', 'cancelled', 'archived', 'unpublished', '', undefined]) expect(submissionOutcomeFrom({ lifecycleStatus: s, status: s }), String(s)).toBeNull()
    expect(submissionOutcomeFrom(null)).toBeNull()
  })
})

describe('Task 10 · status-accurate copy', () => {
  it('pending approval never says "live" and says it is not public yet', () => {
    for (const o of ['pending_review', 'resubmitted'] as const) {
      const c = submissionCopy(o, { eventName: 'City Run', isFree: true })
      expect(c.status).toBe('Pending approval')
      expect(`${c.title} ${c.body} ${c.nextSteps.join(' ')}`).not.toMatch(/\bis live\b|accepting registrations/i)
    }
    expect(submissionCopy('pending_review', { eventName: 'City Run', isFree: true }).body).toMatch(/isn’t public yet/)
  })
  it('live names the event and the free / paid case', () => {
    expect(submissionCopy('live', { eventName: 'City Run', isFree: true }).title).toBe('City Run is live')
    expect(submissionCopy('live', { eventName: 'City Run', isFree: false }).body).toMatch(/Paid registrations are open/)
    expect(submissionCopy('live', { eventName: '  ', isFree: true }).title).toBe('Your event is live')
  })
  it('changes requested and the unknown case have their own copy', () => {
    expect(submissionCopy('changes_requested', { eventName: 'X', isFree: true }).tone).toBe('attention')
    expect(submissionCopy('submitted', { eventName: 'X', isFree: true }).title).toBe('Event submitted')
  })
})

describe('Task 10 · event-specific, permission-safe links', () => {
  it('Attendees and Analytics are THIS event’s workspace tabs (the shell gates them)', () => {
    const a = submissionActions('live', { draftId: 'drf_1', publicPath: '/events/city-run' })
    expect(a.find(x => x.id === 'attendees')?.href).toBe('/dashboard/events/drf_1?tab=registrations')
    expect(a.find(x => x.id === 'analytics')?.href).toBe('/dashboard/events/drf_1?tab=reports')
    expect(a.find(x => x.id === 'view_live')).toMatchObject({ href: '/events/city-run', external: true })
    expect(eventWorkspaceHref('a/b c')).toBe('/dashboard/events/a%2Fb%20c')
  })
  it('a live event without a known slug offers no public link (never a draft id)', () => {
    expect(submissionActions('live', { draftId: 'drf_1', publicPath: null }).some(x => x.id === 'view_live')).toBe(false)
  })
  it('pending: no live page, no Attendees / Analytics — only the event workspace', () => {
    for (const o of ['pending_review', 'resubmitted', 'submitted'] as const) {
      expect(submissionActions(o, { draftId: 'drf_1', publicPath: '/events/city-run' }).map(x => x.id)).toEqual(['workspace'])
    }
  })
  it('changes requested: review the request in place, or open the workspace', () => {
    expect(submissionActions('changes_requested', { draftId: 'drf_1', publicPath: null }).map(x => [x.id, x.href]))
      .toEqual([['review_changes', null], ['workspace', '/dashboard/events/drf_1']])
  })
})

describe('Task 10 · the rendered screen', () => {
  it('pending: no "Open Live Event", no live link, status pill reads Pending approval', () => {
    const html = render('pending_review')
    expect(html).not.toMatch(/Open Live Event|is live|View live page|target="_blank"/)
    expect(html).toContain('Pending approval')
    expect(html).toContain('href="/dashboard/events/drf_1"')
    expect(html).not.toContain('?tab=registrations')
  })
  it('live: event-specific Attendees / Analytics, live page opens in a new tab, ?tab= links are not prefetched', () => {
    const html = render('live')
    expect(html).toContain('City Run is live')
    expect(html).toContain('href="/dashboard/events/drf_1?tab=registrations" data-prefetch="false"')
    expect(html).toContain('href="/dashboard/events/drf_1?tab=reports" data-prefetch="false"')
    expect(html).toMatch(/href="\/events\/city-run" target="_blank" rel="noopener noreferrer"/)
    expect(html).not.toContain('href="/dashboard"')   // the old global links
  })
  it('heading is focusable for screen readers; the section is labelled', () => {
    const html = render('live')
    expect(html).toMatch(/<h1 id="submission-title"[^>]*tabindex="-1"/)
    expect(html).toContain('aria-labelledby="submission-title"')
  })
  it('the screen itself submits nothing (no request, no API path)', () => {
    expect(SUCCESS).not.toMatch(/fetch\(|\/api\/|getIdToken/)
  })
})

describe('Task 10 · refresh / revisit and duplicate safety', () => {
  it('the revisit marker is per draft and tolerates garbage', () => {
    expect(SUBMISSION_MARKER_KEY).toBe('rd_submission_success')
    expect(parseSubmissionMarker(JSON.stringify({ draftId: 'd1', kind: 'submitted' }), 'd1')).toBe('submitted')
    expect(parseSubmissionMarker(JSON.stringify({ draftId: 'd1', kind: 'resubmitted' }), 'd1')).toBe('resubmitted')
    expect(parseSubmissionMarker(JSON.stringify({ draftId: 'd2', kind: 'submitted' }), 'd1')).toBeNull()
    expect(parseSubmissionMarker('{nope', 'd1')).toBeNull()
    expect(parseSubmissionMarker(null, 'd1')).toBeNull()
  })
  it('a reload re-derives the outcome from the PERSISTED draft, never from a stored status', () => {
    const hydrate = between(WIZARD, '// RD-B2 Task 10 — this tab submitted the event, then reloaded', 'setHydrated(true)')
    expect(hydrate).toContain('const submittedKind = readRememberedSubmission(draft.id)')
    expect(hydrate).toContain('submissionOutcomeFrom(draft as unknown as Record<string, unknown>, submittedKind)')
    expect(hydrate).toContain('else if (submittedKind) forgetSubmission()')
  })
  it('"already submitted" is not assumed live: the status is re-read from Firestore', () => {
    const branch = between(WIZARD, "} else if (json.reason === 'EVENT_ALREADY_PUBLISHED') {", "} else if (json.reason === 'DRAFT_NOT_FOUND') {")
    expect(branch).toContain("onSubmitted?.({ kind: 'submitted', lifecycleStatus: null, slug: null })")
    const handler = between(WIZARD, 'const handleSubmitted = useCallback(', '// Called by "Save Draft" buttons')
    expect(handler).toContain('if (!lifecycle) {')
    expect(handler).toContain('await loadEventDraft(uid, id)')
    expect(handler).toContain("?? 'submitted', slug })")
  })
  it('reporting a result never submits again (no request in the handler, the success path, or on reload)', () => {
    const handler = between(WIZARD, 'const handleSubmitted = useCallback(', '// Called by "Save Draft" buttons')
    expect(handler).not.toMatch(/fetch\(|\/api\/events\/publish|resubmit/)
    const hydrate = between(WIZARD, '// On first load, seed wizard state from the persisted draft', 'const goNext = useCallback(')
    expect(hydrate).not.toMatch(/fetch\(|handleConfirmPublish|handlePublish/)
  })
  it('the old in-view screen is gone; the view holds a status line until the wizard swaps in the result', () => {
    expect(WIZARD).not.toMatch(/Open Live Event|is live!|Event Submitted Successfully/)
    const hold = between(WIZARD, "if (publishState === 'published' && !isAlreadyPublished) {", '// -- Review & Submit')
    expect(hold).toContain('role="status"')
    expect(hold).not.toMatch(/<button|onClick/)
  })
  it('the one-at-a-time publish guard and the server refusal both remain', () => {
    expect(WIZARD).toContain('if (publishInFlight.current) return')
    expect(code('app/api/events/publish/route.ts')).toContain("reason: 'EVENT_ALREADY_PUBLISHED'")
  })
  it('publish and resubmit both report through onSubmitted with the server lifecycle', () => {
    expect(WIZARD).toContain("onSubmitted?.({ kind: 'submitted', lifecycleStatus: json.lifecycleStatus ?? null, slug: json.slug ?? null })")
    expect(WIZARD).toContain("onSubmitted?.({ kind: 'resubmitted', lifecycleStatus: 'pending_review', slug: null })")
    expect(WIZARD.match(/onSubmitted=\{handleSubmitted\}/g)?.length).toBe(2)   // Review + new-event final step
  })
})

// ═══ Task 4.1 · Free ↔ Paid ═════════════════════════════════════════════════════

const pass = (id: string, type: string | undefined, price: number, eb: number | null = null) =>
  ({ id, name: id.toUpperCase(), type, price, earlyBirdEnabled: eb !== null, earlyBirdPrice: eb })

describe('Task 4 · switching Free / Paid converts the passes', () => {
  it('Paid → Free: priced passes go to ₹0 free with early bird off, listed for confirmation; complimentary keeps its type', () => {
    const plan = planPricingModeSwitch([pass('a', 'paid', 499, 399), pass('b', 'free', 0), pass('c', 'complimentary', 0)], 'free')
    expect(plan.passes.map(p => [p.type, p.price, p.earlyBirdEnabled, p.earlyBirdPrice]))
      .toEqual([['free', 0, false, null], ['free', 0, false, null], ['complimentary', 0, false, null]])
    expect(plan.pricedCleared).toEqual([{ id: 'a', name: 'A', price: 499 }])
    const ask = pricingModeConfirmation('free', plan, n => `₹${n}`)
    expect(ask?.message).toContain('A (₹499)')
    expect(ask?.confirmLabel).toBe('Switch to free')
  })
  it('… and switching back on the step restores exactly what was entered', () => {
    const before = [pass('a', 'paid', 499, 399), pass('b', 'free', 0)]
    const toFree = planPricingModeSwitch(before, 'free')
    const back   = planPricingModeSwitch(toFree.passes, 'paid', toFree.stash)
    expect(back.passes.map(p => [p.type, p.price, p.earlyBirdEnabled, p.earlyBirdPrice])).toEqual([['paid', 499, true, 399], ['free', 0, false, null]])
    expect(back.needPrice).toEqual([])
    expect(pricingModeConfirmation('paid', back, String)).toBeNull()
  })
  it('Free → Paid with no stash: forced-free passes become paid and NEED a price (never left at ₹0 looking done)', () => {
    const plan = planPricingModeSwitch([pass('a', 'free', 0), pass('b', 'invite_only', 0)], 'paid')
    expect(plan.passes.map(p => [p.type, p.price])).toEqual([['paid', 0], ['invite_only', 0]])
    expect(plan.needPrice).toEqual([{ id: 'a', name: 'A' }])
    expect(pricingModeConfirmation('paid', plan, String)?.message).toMatch(/need a price before you can publish: A/)
  })
  it('an untyped legacy pass that already has a price is never zeroed', () => {
    const plan = planPricingModeSwitch([pass('a', undefined, 250)], 'paid')
    expect(plan.passes[0]).toMatchObject({ price: 250 })
    expect(plan.needPrice).toEqual([])
  })
  it('nothing entered changes ⇒ no confirmation', () => {
    expect(pricingModeConfirmation('free', planPricingModeSwitch([pass('a', 'free', 0)], 'free'), String)).toBeNull()
    expect(pricingModeConfirmation('paid', planPricingModeSwitch([], 'paid'), String)).toBeNull()
  })
  it('Step 4 wires the switch through the planner, confirms, and marks a paid pass with no price', () => {
    const step = code('components/event-builder/steps/Step4View.tsx')
    expect(step).toContain('onChange={v => { void switchPricingMode(v) }}')
    expect(step).not.toContain('onChange={v => updatePricing({ eventType: v })}')
    expect(step).toContain('if (ask && !(await confirm(ask))) return')
    expect(step).toContain('if (pricingLocked || to === pricing.eventType) return')   // published pricing stays locked
    expect(step).toContain('data-testid="pass-price-needed"')
  })
})

describe('Task 4 · the same rule at publish (server), Review and Step Health', () => {
  const issues = (pricing: Record<string, unknown>) => publishValueIssues({ pricing, eventDetails: null }).map(i => i.id.split(':')[0])
  const P = (type: string, price: number) => ({ id: 'p1', name: 'Pass', type, price, unlimited: true })
  it('a paid event refuses a paid pass at ₹0; a free pass on a paid event stays allowed', () => {
    expect(issues({ eventType: 'paid', passes: [P('paid', 0)] })).toContain('pass_price_missing')
    expect(issues({ eventType: 'paid', passes: [P('free', 0)] })).not.toContain('pass_price_missing')
    expect(issues({ eventType: 'paid', passes: [P('paid', 499)] })).not.toContain('pass_price_missing')
  })
  it('a free event still refuses a priced pass (and never asks for a price)', () => {
    expect(issues({ eventType: 'free', passes: [P('paid', 499)] })).toContain('pass_price_free')
    expect(issues({ eventType: 'free', passes: [P('free', 0)] })).not.toContain('pass_price_missing')
  })
  it('Step Health on Passes & Pricing shows it, anchored to the passes', () => {
    const found = publishIssuesFor('pricing', { critical: valueFindings({ pricing: { eventType: 'paid', passes: [P('paid', 0)] }, eventDetails: null }), warning: [] })
    expect(found.some(i => i.key.startsWith('pass_price_missing') && i.field === FIELD.passes && i.severity === 'blocker' && i.gate === 'publish')).toBe(true)
  })
  it('a live legacy event carrying it can still be edited (only INTRODUCED issues refuse an edit)', () => {
    const legacy = { pricing: { eventType: 'paid', passes: [P('paid', 0)] }, eventDetails: null }
    expect(introducedValueIssues(legacy, legacy)).toEqual([])
  })
  it('the publish route runs these value rules', () => {
    expect(code('lib/events/validatePublish.ts')).toContain('publishValueIssues(')
  })
})

// ═══ Task 4.2 · Fundraising Step Health ═════════════════════════════════════════

const inDays = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().split('T')[0] }
const filled = (): LinkedCampaignDraft => {
  const d = makeBlankLinkedCampaignDraft()
  return { ...d, story: 'x'.repeat(120), goal: { ...d.goal, targetAmountRupees: 50_000, endDate: inDays(30) } }
}

describe('Task 4 · Fundraising Step Health', () => {
  it('a blank campaign: story, goal and end date are Continue blockers, anchored to their fields', () => {
    const out = fundraisingIssues(makeBlankLinkedCampaignDraft())
    expect(out.map(i => [i.field, i.severity, i.gate])).toEqual([
      [FIELD.fundraisingStory, 'blocker', 'continue'],
      [FIELD.fundraisingGoal,  'blocker', 'continue'],
      [FIELD.fundraisingEnd,   'blocker', 'continue'],
    ])
    expect(out.every(i => i.step === 'fundraising')).toBe(true)
  })
  it('parity with the step’s own Continue rule', () => {
    for (const d of [makeBlankLinkedCampaignDraft(), filled(), { ...filled(), story: 'short' }]) {
      expect(fundraisingIssues(d).some(i => i.severity === 'blocker'), JSON.stringify(d.story.length)).toBe(!validateFundraising({ draft: d }).valid)
    }
  })
  it('incomplete 80G details are advice (a warning), never a blocker — the publish route does not check them', () => {
    const d = filled(); d.taxConfig = { ...d.taxConfig, enabled: true }
    const out = fundraisingIssues(d)
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ field: FIELD.fundraising80g, severity: 'warning', gate: 'advice' })
    expect(code('app/api/events/publish/route.ts')).not.toMatch(/validateLinkedCampaign|isLinkedCampaignValid/)
  })
  it('a switched-off campaign has nothing to fix and no required marks', () => {
    expect(fundraisingIssues({ ...makeBlankLinkedCampaignDraft(), enabled: false })).toEqual([])
    expect(isFieldRequired(FIELD.fundraisingStory, { fundraising: { enabled: false } })).toBe(false)
    expect(isFieldRequired(FIELD.fundraisingStory, { fundraising: { enabled: true } })).toBe(true)
  })
  it('its fields belong to the Fundraising step, which is index 6 of the 9-step flow', () => {
    for (const f of [FIELD.fundraisingStory, FIELD.fundraisingGoal, FIELD.fundraisingEnd, FIELD.fundraising80g]) expect(stepOfField(f)).toBe('fundraising')
    expect(indexOfStep('fundraising', 'fundraising')).toBe(6)
    expect(indexOfStep('standard', 'fundraising')).toBe(-1)
  })
  it('the step renders the panel and the anchors, and the wizard wires its navigation', () => {
    const step = code('components/wizard/LinkedCampaignStep.tsx')
    expect(step).toContain('<StepHealthPanel report={health} onNavigate={i => onNavigateIssue?.(i)} />')
    for (const f of ['fundraisingStory', 'fundraisingGoal', 'fundraisingEnd']) expect(step).toContain(`id={FIELD.${f}}`)
    expect(step).toContain('id={FIELD.fundraising80g}')
    expect(step).toContain("isNextDisabled={showErrors && !validateStep('fundraising', { draft }).valid}")   // deferred gate kept
    expect(between(WIZARD, '<LinkedCampaignStep', '/>')).toContain('onNavigateIssue={navigateIssue}')
  })
})

// ═══ Task 4.3 · progress after an event-type change ═════════════════════════════

describe('Task 4 · resume after an event-type change', () => {
  const STD = ['Conference', 'Public', 'Open', '2 passes · Paid', 'Template', 'Details', 'Reviewed', undefined, undefined]
  it('standard → event + donations: each label follows its step; Fundraising starts incomplete', () => {
    const out = remapProgressForFlow('standard', 'fundraising', STD)
    expect(out.slice(0, 9)).toEqual(['Conference', 'Public', 'Open', '2 passes · Paid', 'Template', 'Details', undefined, 'Reviewed', undefined])
  })
  it('event + donations → standard: the Fundraising label is dropped, Review / License move up', () => {
    const FUN = ['Fundraising', 'Public', 'Open', 'P', 'F', 'D', 'Fundraising', 'Reviewed', 'Licensed']
    expect(remapProgressForFlow('fundraising', 'standard', FUN).slice(0, 8)).toEqual(['Fundraising', 'Public', 'Open', 'P', 'F', 'D', 'Reviewed', 'Licensed'])
  })
  it('a step whose data the type change reset loses its label', () => {
    expect(remapProgressForFlow('standard', 'standard', STD, ['form'])[4]).toBeUndefined()
  })
  it('the donation-only campaign wizard keeps its own indexing', () => {
    expect(remapProgressForFlow('standard', 'campaign', STD)).toEqual(STD)
  })
  it('flowForType reads the same rule the wizard reads off the draft', () => {
    expect(flowForType({ eventType: 'fundraising', campaignType: 'event_plus_donation' })).toBe('fundraising')
    expect(flowForType({ eventType: 'fundraising', campaignType: 'donation_only' })).toBe('campaign')
    expect(flowForType({ eventType: 'conference', campaignType: null })).toBe('standard')
    expect(flowForType(null)).toBe('standard')
  })
  it('Continue and Save Draft both persist the re-keyed progress; Save Draft reopens on the Event Type step', () => {
    const next = between(WIZARD, 'const goNext = useCallback(', 'const goBack = useCallback(')
    expect(next).toContain('remapProgressForFlow(wizardFlow, flowForType(step0), newValues,')
    expect(next).toContain('completedValues: progress.map(v => v ?? null),')
    const save = between(WIZARD, 'const saveDraft = useCallback(', '// RD-PRODUCT-01B: within-step autosave funnel')
    expect(save).toContain('payload.completedValues = progress.map(v => v ?? null)')
    expect(save).toContain('if (toFlow !== wizardFlow) payload.currentStep = step')
  })
})
