// The guided certificate flow: its steps, what each one shows as its state, and when generation may start. PURE,
// client-safe. Moving between steps never generates or sends anything; only the Generate step's own buttons do, each
// after its confirmation. The server checks everything here again.

import type { EligibilityDesign, EligibilitySummaryResponse } from '@/app/api/organizer/events/[eventId]/certificates/eligibility/route'
import type { CertificateIssueGate } from './capacityGate'
import { REVIEW_GROUPS, type ReviewGroup } from './eligibility'

export const GUIDED_STEPS = [
  { id: 'allowance',    label: 'Allowance' },
  { id: 'template',     label: 'Template' },
  { id: 'participants', label: 'Participants' },
  { id: 'approve',      label: 'Preview & approve' },
  { id: 'generate',     label: 'Generate' },
  { id: 'deliver',      label: 'Deliver & track' },
] as const
export type GuidedStep = (typeof GUIDED_STEPS)[number]['id']

export interface GuidedState {
  gate:       CertificateIssueGate
  /** undefined = loading · null = could not be read. */
  review:     EligibilitySummaryResponse | null | undefined
  /** The design versions the organizer approved in the preview. */
  approved:   readonly string[]
  hasTemplate: boolean
  templateIssues: readonly string[]
  generated:  number | null
}

export const designsApproved = (designs: readonly EligibilityDesign[] | undefined, approved: readonly string[]): boolean =>
  !!designs?.length && designs.every(d => approved.includes(d.versionId))

/** Why generation cannot start yet, and the step that answers it; null ⇒ it can. The first unmet one wins. */
export function generationBlocker(s: GuidedState): { step: GuidedStep; message: string } | null {
  if (s.review?.blocked) return { step: 'participants', message: s.review.blocked }
  if (s.gate.blocked) return { step: 'allowance', message: s.gate.message ?? 'No certificate credits are left.' }
  if (!s.hasTemplate) return { step: 'template', message: 'Choose an active template first.' }
  if (s.review === undefined) return { step: 'participants', message: 'Checking participants…' }
  if (s.review === null) return { step: 'participants', message: 'The participants could not be checked. Try again in step 3.' }
  const broken = s.review.designs.find(d => d.issues.length)
  if (broken) return { step: 'template', message: `“${broken.name}” needs fixing: ${broken.issues[0]}` }
  if (!designsApproved(s.review.designs, s.approved)) return { step: 'approve', message: 'Look at the preview and approve the design first.' }
  return null
}

export type StepStatus = 'done' | 'attention' | 'todo'

export function stepStatus(step: GuidedStep, s: GuidedState): StepStatus {
  switch (step) {
    case 'allowance':    return s.gate.blocked ? 'attention' : s.gate.message ? 'done' : 'todo'
    case 'template':     return !s.hasTemplate ? 'todo' : s.templateIssues.length ? 'attention' : 'done'
    case 'participants': return s.review?.blocked ? 'attention' : s.review ? 'done' : 'todo'
    case 'approve':      return designsApproved(s.review?.designs, s.approved) ? 'done' : 'todo'
    // Done only when the people checked leave nobody to generate for — not because the event has some certificates.
    case 'generate':     return s.generated && s.review && !s.review.blocked && !s.review.summary.groups.eligible ? 'done' : 'todo'
    case 'deliver':      return 'todo'
  }
}

/** The review's groups with people in them, in reading order. Eligible and already issued are always shown. */
export function reviewGroupsShown(groups: Partial<Record<ReviewGroup, number>>): { id: ReviewGroup; label: string; hint: string; count: number }[] {
  return REVIEW_GROUPS.map(g => ({ ...g, count: groups[g.id] ?? 0 }))
    .filter(g => g.count > 0 || g.id === 'eligible' || g.id === 'already_issued')
}

/** Names that show how a design copes: short, long, and the scripts Indian events use. */
export const PREVIEW_NAMES: readonly { label: string; name: string }[] = [
  { label: 'Short',     name: 'Asha Rao' },
  { label: 'Long',      name: 'Venkata Subramaniam Ramachandran Iyer' },
  { label: 'Tamil',     name: 'கார்த்திகேயன் சுந்தரம்' },
  { label: 'Hindi',     name: 'श्रीकृष्ण त्रिपाठी' },
  { label: 'Telugu',    name: 'శ్రీనివాస్ రెడ్డి' },
  { label: 'Kannada',   name: 'ಕೃಷ್ಣಮೂರ್ತಿ ಹೆಗ್ಡೆ' },
  { label: 'Malayalam', name: 'ശ്രീലക്ഷ്മി നായർ' },
]
