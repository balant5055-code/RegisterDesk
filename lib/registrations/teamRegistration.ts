// RD-B3 Task 5 · Team registration — PURE (client and server safe).
//
// ═══ WHAT WAS WRONG ══════════════════════════════════════════════════════════
// The form builder let an organizer choose Individual / Team Only / Both and set team size,
// captain and team-name rules, but nothing at runtime read them: every event took individual
// registrations only, and a "Team Only" event could not take a team at all.
//
// ═══ THE MODEL ═══════════════════════════════════════════════════════════════
// A team registers as ONE ENTRY — the registering attendee is the team's contact, the team's
// other members are listed on the same registration. It is still one registration, one pass
// purchase, one seat and one ticket, so capacity, pricing, payment, settlement and check-in are
// unchanged: an organizer prices a team entry with the pass itself ("Relay team — ₹2,000").
//
//   individual  individual entries only — a team payload is refused
//   team        a valid team entry is required
//   both        either; the attendee chooses, and each kind is validated on its own terms
//
// The SAME `validateTeamSubmission` runs in the register page (UX) and in /submit and
// /create-order (authority), so a crafted request cannot register a kind the event refuses.

export type RegistrationMode = 'individual' | 'team' | 'both'
export type RegistrationType = 'individual' | 'team'

export interface TeamSettingsInput {
  minTeamSize?:      number | null
  maxTeamSize?:      number | null
  captainRequired?:  boolean
  teamNameRequired?: boolean
}

export interface TeamMember {
  name:   string
  email?: string
  phone?: string
}

/** The team as stored on the registration (no undefined values — Firestore rejects them). */
export interface TeamRecord {
  name:         string
  /** The OTHER members; the registering attendee is the team's contact (member 1). */
  members:      TeamMember[]
  /** Total team size, contact included. */
  size:         number
  /** 0 = the registering attendee; n = members[n - 1]. Present when a captain was named. */
  captainIndex?: number
}

/** Hard bounds, whatever the organizer configured. */
export const TEAM_LIMITS = { maxMembers: 100, nameMax: 80, memberNameMax: 100, emailMax: 254, phoneMax: 20 } as const
/** A team is at least two people unless the organizer set a minimum. */
export const DEFAULT_MIN_TEAM_SIZE = 2

/** The configured mode; anything missing or unknown is Individual (how every event behaved). */
export function resolveRegistrationMode(rules: { registrationMode?: unknown } | null | undefined): RegistrationMode {
  const m = rules?.registrationMode
  return m === 'team' || m === 'both' ? m : 'individual'
}

/** The size bounds in force, with an organizer's inverted min/max made safe. */
export function teamSizeBounds(settings: TeamSettingsInput | null | undefined): { min: number; max: number } {
  const int = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : null)
  const min = Math.max(1, int(settings?.minTeamSize) ?? DEFAULT_MIN_TEAM_SIZE)
  const max = Math.min(TEAM_LIMITS.maxMembers + 1, int(settings?.maxTeamSize) ?? TEAM_LIMITS.maxMembers + 1)
  return { min, max: Math.max(min, max) }
}

export type TeamValidationCode =
  | 'TEAM_NOT_ALLOWED'      // individual-only event received a team
  | 'TEAM_REQUIRED'         // team-only event received an individual entry
  | 'TEAM_NAME_REQUIRED'
  | 'TEAM_NAME_TOO_LONG'
  | 'TEAM_SIZE'
  | 'TEAM_MEMBER_INVALID'
  | 'TEAM_CAPTAIN_REQUIRED'
  | 'TEAM_INVALID'

export type TeamValidation =
  | { ok: true; registrationType: RegistrationType; team: TeamRecord | null }
  | { ok: false; code: TeamValidationCode; error: string }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const fail = (code: TeamValidationCode, error: string): TeamValidation => ({ ok: false, code, error })
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

/**
 * Validate what a registration request says about teams against the event's rules.
 * `input.registrationType` / `input.team` come straight from the request body — untrusted.
 */
export function validateTeamSubmission(
  rules: { registrationMode?: unknown; teamSettings?: TeamSettingsInput | null } | null | undefined,
  input: { registrationType?: unknown; team?: unknown },
): TeamValidation {
  const mode = resolveRegistrationMode(rules)
  const hasTeam = input.team !== undefined && input.team !== null
  const rt = input.registrationType
  if (rt !== undefined && rt !== null && rt !== 'team' && rt !== 'individual') return fail('TEAM_INVALID', 'Choose how you are registering.')
  // Absent (every client before this change) ⇒ inferred from whether a team was sent.
  const kind: RegistrationType = rt === 'team' || rt === 'individual' ? rt : hasTeam ? 'team' : 'individual'

  if (mode === 'individual') {
    if (kind === 'team' || hasTeam) return fail('TEAM_NOT_ALLOWED', 'This event takes individual registrations only.')
    return { ok: true, registrationType: 'individual', team: null }
  }
  if (kind === 'individual') {
    if (mode === 'team') return fail('TEAM_REQUIRED', 'This event takes team registrations only. Add your team’s details.')
    if (hasTeam) return fail('TEAM_INVALID', 'An individual registration cannot include a team.')
    return { ok: true, registrationType: 'individual', team: null }
  }

  // ── a team entry ──
  if (!input.team || typeof input.team !== 'object' || Array.isArray(input.team)) return fail('TEAM_INVALID', 'Add your team’s details.')
  const raw = input.team as Record<string, unknown>
  const settings = rules?.teamSettings ?? {}
  const name = text(raw.name)
  if (settings.teamNameRequired !== false && !name) return fail('TEAM_NAME_REQUIRED', 'Enter your team’s name.')
  if (name.length > TEAM_LIMITS.nameMax) return fail('TEAM_NAME_TOO_LONG', `Keep the team name under ${TEAM_LIMITS.nameMax} characters.`)

  const rawMembers = Array.isArray(raw.members) ? raw.members : null
  if (raw.members !== undefined && rawMembers === null) return fail('TEAM_INVALID', 'Team members could not be read.')
  if ((rawMembers?.length ?? 0) > TEAM_LIMITS.maxMembers) return fail('TEAM_SIZE', `A team can list at most ${TEAM_LIMITS.maxMembers} other members.`)
  const members: TeamMember[] = []
  for (const [i, m] of (rawMembers ?? []).entries()) {
    const r = m && typeof m === 'object' && !Array.isArray(m) ? m as Record<string, unknown> : null
    const mName = text(r?.name), email = text(r?.email).toLowerCase(), phone = text(r?.phone)
    if (!mName || mName.length > TEAM_LIMITS.memberNameMax) return fail('TEAM_MEMBER_INVALID', `Enter a name for team member ${i + 2}.`)
    if (email && (email.length > TEAM_LIMITS.emailMax || !EMAIL_RE.test(email))) return fail('TEAM_MEMBER_INVALID', `Team member ${i + 2}: enter a valid email or leave it blank.`)
    if (phone && (phone.length > TEAM_LIMITS.phoneMax || !/^[+\d][\d\s-]*$/.test(phone))) return fail('TEAM_MEMBER_INVALID', `Team member ${i + 2}: enter a valid phone number or leave it blank.`)
    members.push({ name: mName, ...(email ? { email } : {}), ...(phone ? { phone } : {}) })
  }

  const size = members.length + 1
  const { min, max } = teamSizeBounds(settings)
  if (size < min || size > max) {
    return fail('TEAM_SIZE', min === max ? `Teams must have exactly ${min} members, including you.` : `Teams must have ${min}–${max} members, including you.`)
  }

  const cap = raw.captainIndex
  const captainOk = typeof cap === 'number' && Number.isInteger(cap) && cap >= 0 && cap < size
  if (cap !== undefined && cap !== null && !captainOk) return fail('TEAM_CAPTAIN_REQUIRED', 'Choose your team captain from the team.')
  if (settings.captainRequired === true && !captainOk) return fail('TEAM_CAPTAIN_REQUIRED', 'Choose your team captain.')

  return { ok: true, registrationType: 'team', team: { name, members, size, ...(captainOk ? { captainIndex: cap as number } : {}) } }
}

// ─── The register page's draft ───────────────────────────────────────────────

/** What the register page edits. `members` are the OTHER members (the attendee is member 1). */
export interface TeamDraft {
  kind:         RegistrationType
  name:         string
  members:      { name: string; email: string; phone: string }[]
  captainIndex: number
}

const blankMember = () => ({ name: '', email: '', phone: '' })

/** The page's starting state: Team Only starts as a team with the minimum number of member rows. */
export function initialTeamDraft(mode: RegistrationMode, settings: TeamSettingsInput | null | undefined): TeamDraft {
  const kind: RegistrationType = mode === 'team' ? 'team' : 'individual'
  const rows = kind === 'team' ? Math.max(0, teamSizeBounds(settings).min - 1) : 0
  return { kind, name: '', members: Array.from({ length: rows }, blankMember), captainIndex: 0 }
}

/** The request fields the page sends (none on an Individual-only event — exactly as before). */
export function teamRequestFields(mode: RegistrationMode, draft: TeamDraft, settings: TeamSettingsInput | null | undefined): { registrationType?: RegistrationType; team?: unknown } {
  if (mode === 'individual') return {}
  if (draft.kind === 'individual') return { registrationType: 'individual' }
  return {
    registrationType: 'team',
    team: {
      name: draft.name,
      members: draft.members.map(m => ({ name: m.name, ...(m.email.trim() ? { email: m.email } : {}), ...(m.phone.trim() ? { phone: m.phone } : {}) })),
      ...(settings?.captainRequired === true ? { captainIndex: draft.captainIndex } : {}),
    },
  }
}

/** The registration fields to store (nothing for an individual entry, so legacy readers see no change). */
export function teamRegistrationFields(v: { registrationType: RegistrationType; team: TeamRecord | null }): { registrationType?: 'team'; team?: TeamRecord } {
  return v.registrationType === 'team' && v.team ? { registrationType: 'team', team: v.team } : {}
}
