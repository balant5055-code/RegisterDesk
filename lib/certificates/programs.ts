// Which design and certificate type a participant gets. Server-only. The ONE answer for single issue, bulk jobs, the
// eligibility review and a design replacement, so they can never disagree.
//
// The first matching Programs rule wins and decides both the template and the type. A rule whose template is gone (or
// belongs elsewhere) falls back to the event's active template and the chosen type — the participant is still served.

import { buildAssignmentContext, resolveAssignment, type AssignmentResult, type AssignmentRule } from './assignment'
import { getTemplateById } from './firestore'
import { ensureTemplateVersion, type VersionedTemplate } from './templateVersions'
import type { CertificateType, JobPrograms } from './types'
import type { RegistrationDocument } from '@/lib/registrations/types'

interface Fallback { templateId: string; certificateType: CertificateType }

/** PURE. `usable` — may this template be used for this event? */
export function programFor(
  rules: AssignmentRule[] | null | undefined, reg: RegistrationDocument, fallback: Fallback, usable: (templateId: string) => boolean,
): AssignmentResult {
  const r = resolveAssignment(rules ?? undefined, buildAssignmentContext(reg), fallback)
  return r.matchedRuleId && !usable(r.templateId) ? { ...fallback, matchedRuleId: null } : r
}

/** The templates the rules name that exist and belong to this event. */
export async function usableProgramTemplates(
  rules: AssignmentRule[] | null | undefined, eventId: string, organizerUid: string,
): Promise<Set<string>> {
  const ids = [...new Set((rules ?? []).map(r => r.templateId).filter(Boolean))]
  const found = await Promise.all(ids.map(id => getTemplateById(id)))
  return new Set(found.flatMap(t => (t && t.eventId === eventId && t.organizerUid === organizerUid ? [t.templateId] : [])))
}

/** Fixes the rules and the version of every program's design for the whole life of a job. Null ⇒ the event has no programs. */
export async function pinPrograms(
  rules: AssignmentRule[] | null | undefined, eventId: string, organizerUid: string,
): Promise<{ programs: JobPrograms; templates: VersionedTemplate[] } | null> {
  if (!rules?.length) return null
  const usable = await usableProgramTemplates(rules, eventId, organizerUid)
  const templates = (await Promise.all([...usable].map(id => ensureTemplateVersion(id)))).filter((t): t is VersionedTemplate => !!t)
  return { programs: { rules, versions: Object.fromEntries(templates.map(t => [t.templateId, t.versionId])) }, templates }
}
