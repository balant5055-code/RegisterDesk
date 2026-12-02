// Team Registration 2.0 · Phase 8 — the ON-SITE TEAM part of a walk-in request. PURE (no I/O).
//
// The roster is validated by the SAME validator online registration uses (lib/registrations/teamRegistration
// validateTeamSubmission — passed in, so this module stays free of it for tests): name, size bounds, member names,
// optional email / phone format, captain. Who is PRESENT at the desk is the walk-in's own addition: 1-based member
// positions (1 = the leader). Absent ⇒ everyone is present (the individual walk-in admits its attendee; a team that
// walks up together is admitted together). An empty list registers the team with nobody admitted yet.

import type { TeamRecord, TeamValidation, TeamSettingsInput } from '@/lib/registrations/teamRegistration'

type Validate = (
  rules: { registrationMode?: unknown; teamSettings?: TeamSettingsInput | null } | null | undefined,
  input: { registrationType?: unknown; team?: unknown },
) => TeamValidation

export type TeamWalkinParse =
  | { ok: true; team: TeamRecord; presentMemberIndexes: number[] }
  | { ok: false; code: string; error: string }

export function parseTeamWalkin(
  rules: { registrationMode?: unknown; teamSettings?: TeamSettingsInput | null } | null,
  rawTeam: unknown, rawPresent: unknown, validate: Validate,
): TeamWalkinParse {
  const v = validate(rules, { registrationType: 'team', team: rawTeam })
  if (!v.ok) return { ok: false, code: v.code, error: v.error }
  if (!v.team) return { ok: false, code: 'TEAM_INVALID', error: 'Add the team’s details.' }
  const size = v.team.size
  if (rawPresent === undefined || rawPresent === null) {
    return { ok: true, team: v.team, presentMemberIndexes: Array.from({ length: size }, (_, i) => i + 1) }
  }
  if (!Array.isArray(rawPresent) || rawPresent.length > size
    || !rawPresent.every(i => Number.isInteger(i) && (i as number) >= 1 && (i as number) <= size)
    || new Set(rawPresent).size !== rawPresent.length) {
    return { ok: false, code: 'TEAM_PRESENT_INVALID', error: 'Mark who is present using the team’s member positions.' }
  }
  return { ok: true, team: v.team, presentMemberIndexes: [...(rawPresent as number[])].sort((a, b) => a - b) }
}

/** PURE — is a retried submission the SAME team (or the same individual entry) as the one already registered? */
export function sameTeamRoster(prior: TeamRecord | null | undefined, current: TeamRecord | null | undefined): boolean {
  if (!prior && !current) return true
  if (!prior || !current) return false
  if (prior.size !== current.size || (prior.name ?? '') !== (current.name ?? '')) return false
  if ((prior.captainIndex ?? null) !== (current.captainIndex ?? null)) return false
  if (prior.members.length !== current.members.length) return false
  return prior.members.every((m, i) => {
    const c = current.members[i]
    return m.name === c.name && (m.email ?? '') === (c.email ?? '') && (m.phone ?? '') === (c.phone ?? '')
  })
}
