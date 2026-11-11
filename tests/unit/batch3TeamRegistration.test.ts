// RD-B3 · Task 5 — team registration (Individual / Team Only / Both), Warn Only duplicate handling,
// and the defaults for NEW forms. The route-level behaviour against real handlers is in
// tests/emulator/teamRegistration.emu.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const q = vi.hoisted(() => ({ rows: [] as { field: string; value: string; status: string }[], calls: 0, fail: false }))
vi.mock('@/lib/firebase/admin', () => {
  const query = (filters: Record<string, string>) => ({
    where: (f: string, _op: string, v: string) => query({ ...filters, [f]: v }),
    limit: () => query(filters),
    get: async () => {
      q.calls++
      if (q.fail) throw new Error('missing index')
      const [field, value] = Object.entries(filters).find(([k]) => k.startsWith('attendee.'))!
      return { docs: q.rows.filter(r => `attendee.${r.field}` === field && r.value === value).map(r => ({ data: () => ({ status: r.status }) })) }
    },
  })
  return { adminDb: { collection: () => query({}) } }
})

import {
  validateTeamSubmission, resolveRegistrationMode, teamSizeBounds, initialTeamDraft, teamRequestFields,
  teamRegistrationFields, TEAM_LIMITS, type TeamDraft,
} from '@/lib/registrations/teamRegistration'
import { resolveDuplicatePolicy, findDuplicateWarning, checkDuplicateRegistration } from '@/lib/registrations/duplicateCheck'
import { makeBlankFormDraft, BLANK_REGISTRATION_RULES, NEW_FORM_RULE_DEFAULTS } from '@/components/wizard/registrationFormConfig'

const code = (rel: string) => readFileSync(path.resolve(__dirname, '../..', rel), 'utf8').replace(/\r\n/g, '\n')
const team = (members: unknown[], over: Record<string, unknown> = {}) => ({ name: 'Rockets', members, ...over })
const M = (name = 'Asha', extra: Record<string, unknown> = {}) => ({ name, ...extra })
const IND  = { registrationMode: 'individual' }
const TEAM = { registrationMode: 'team', teamSettings: { minTeamSize: 2, maxTeamSize: 4, captainRequired: false, teamNameRequired: true } }
const BOTH = { registrationMode: 'both', teamSettings: { minTeamSize: null, maxTeamSize: null, captainRequired: false, teamNameRequired: true } }

// ═══ Modes ═══════════════════════════════════════════════════════════════════════

describe('Individual', () => {
  it('takes an individual entry, with or without an explicit type', () => {
    expect(validateTeamSubmission(IND, {})).toEqual({ ok: true, registrationType: 'individual', team: null })
    expect(validateTeamSubmission(IND, { registrationType: 'individual' })).toMatchObject({ ok: true, registrationType: 'individual' })
  })
  it('refuses a team — by type, or by a team payload sent without one (crafted request)', () => {
    expect(validateTeamSubmission(IND, { registrationType: 'team', team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_NOT_ALLOWED' })
    expect(validateTeamSubmission(IND, { team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_NOT_ALLOWED' })
    expect(validateTeamSubmission(IND, { registrationType: 'individual', team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_NOT_ALLOWED' })
  })
  it('legacy forms (no mode, unknown mode, no rules at all) are Individual — exactly how every event behaved', () => {
    for (const r of [undefined, null, {}, { registrationMode: 'squad' }, { registrationMode: 7 }]) {
      expect(resolveRegistrationMode(r as never)).toBe('individual')
      expect(validateTeamSubmission(r as never, {})).toMatchObject({ ok: true, registrationType: 'individual', team: null })
    }
  })
})

describe('Team Only', () => {
  it('requires a team: no team, or an explicit individual entry, is refused', () => {
    expect(validateTeamSubmission(TEAM, {})).toMatchObject({ ok: false, code: 'TEAM_REQUIRED' })
    expect(validateTeamSubmission(TEAM, { registrationType: 'individual' })).toMatchObject({ ok: false, code: 'TEAM_REQUIRED' })
  })
  it('accepts a valid team and returns the stored shape (size includes the registrant)', () => {
    const r = validateTeamSubmission(TEAM, { registrationType: 'team', team: team([M('Asha', { email: 'ASHA@X.IN ' }), M('Ravi', { phone: '+91 98765 43210' })]) })
    expect(r).toEqual({ ok: true, registrationType: 'team', team: {
      name: 'Rockets', size: 3,
      members: [{ name: 'Asha', email: 'asha@x.in' }, { name: 'Ravi', phone: '+91 98765 43210' }],
    } })
    // No undefined anywhere (Firestore rejects undefined values).
    expect(JSON.stringify(r)).not.toContain('undefined')
  })
  it('enforces the size bounds (min / max include the registrant)', () => {
    expect(validateTeamSubmission(TEAM, { team: team([]) })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })
    expect(validateTeamSubmission(TEAM, { team: team([M(), M(), M(), M()]) })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })
    expect(validateTeamSubmission(TEAM, { team: team([M(), M(), M()]) })).toMatchObject({ ok: true })
  })
  it('team name: required by default, optional when the organizer says so', () => {
    expect(validateTeamSubmission(TEAM, { team: team([M()], { name: '  ' }) })).toMatchObject({ ok: false, code: 'TEAM_NAME_REQUIRED' })
    const optional = { ...TEAM, teamSettings: { ...TEAM.teamSettings, teamNameRequired: false } }
    expect(validateTeamSubmission(optional, { team: team([M()], { name: '' }) })).toMatchObject({ ok: true })
    expect(validateTeamSubmission(TEAM, { team: team([M()], { name: 'x'.repeat(TEAM_LIMITS.nameMax + 1) }) })).toMatchObject({ ok: false, code: 'TEAM_NAME_TOO_LONG' })
  })
  it('captain: required ⇒ a valid team position; never out of range', () => {
    const cap = { ...TEAM, teamSettings: { ...TEAM.teamSettings, captainRequired: true } }
    expect(validateTeamSubmission(cap, { team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_CAPTAIN_REQUIRED' })
    expect(validateTeamSubmission(cap, { team: team([M()], { captainIndex: 2 }) })).toMatchObject({ ok: false, code: 'TEAM_CAPTAIN_REQUIRED' })
    expect(validateTeamSubmission(cap, { team: team([M()], { captainIndex: 1 }) })).toMatchObject({ ok: true, team: { captainIndex: 1 } })
    expect(validateTeamSubmission(TEAM, { team: team([M()], { captainIndex: -1 }) })).toMatchObject({ ok: false })
  })
  it('refuses malformed members and payloads', () => {
    expect(validateTeamSubmission(TEAM, { team: team([{ email: 'a@b.co' }]) })).toMatchObject({ ok: false, code: 'TEAM_MEMBER_INVALID' })
    expect(validateTeamSubmission(TEAM, { team: team([M('A', { email: 'not-an-email' })]) })).toMatchObject({ ok: false, code: 'TEAM_MEMBER_INVALID' })
    expect(validateTeamSubmission(TEAM, { team: team([M('A', { phone: 'call me' })]) })).toMatchObject({ ok: false, code: 'TEAM_MEMBER_INVALID' })
    expect(validateTeamSubmission(TEAM, { team: team([M(), 'x']) })).toMatchObject({ ok: false, code: 'TEAM_MEMBER_INVALID' })
    expect(validateTeamSubmission(TEAM, { team: { name: 'R', members: 'everyone' } })).toMatchObject({ ok: false, code: 'TEAM_INVALID' })
    expect(validateTeamSubmission(TEAM, { team: ['R'] })).toMatchObject({ ok: false, code: 'TEAM_INVALID' })
    expect(validateTeamSubmission(TEAM, { registrationType: 'admin', team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_INVALID' })
    const huge = { ...TEAM, teamSettings: { ...TEAM.teamSettings, maxTeamSize: null } }
    expect(validateTeamSubmission(huge, { team: team(Array.from({ length: TEAM_LIMITS.maxMembers + 1 }, () => M())) })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })
  })
})

describe('Both', () => {
  it('takes either kind; neither blocks the other', () => {
    expect(validateTeamSubmission(BOTH, {})).toMatchObject({ ok: true, registrationType: 'individual', team: null })
    expect(validateTeamSubmission(BOTH, { registrationType: 'individual' })).toMatchObject({ ok: true, registrationType: 'individual' })
    expect(validateTeamSubmission(BOTH, { registrationType: 'team', team: team([M()]) })).toMatchObject({ ok: true, registrationType: 'team' })
  })
  it('each kind is validated on its own terms', () => {
    expect(validateTeamSubmission(BOTH, { registrationType: 'individual', team: team([M()]) })).toMatchObject({ ok: false, code: 'TEAM_INVALID' })
    expect(validateTeamSubmission(BOTH, { registrationType: 'team' })).toMatchObject({ ok: false, code: 'TEAM_INVALID' })
    expect(validateTeamSubmission(BOTH, { registrationType: 'team', team: team([]) })).toMatchObject({ ok: false, code: 'TEAM_SIZE' })   // default minimum 2
  })
  it('size bounds: default min 2, organizer values honoured, an inverted min/max made safe', () => {
    expect(teamSizeBounds(null)).toEqual({ min: 2, max: TEAM_LIMITS.maxMembers + 1 })
    expect(teamSizeBounds({ minTeamSize: 4, maxTeamSize: 6 })).toEqual({ min: 4, max: 6 })
    expect(teamSizeBounds({ minTeamSize: 6, maxTeamSize: 4 })).toEqual({ min: 6, max: 6 })
    expect(teamSizeBounds({ minTeamSize: 0, maxTeamSize: 2.5 })).toEqual({ min: 2, max: TEAM_LIMITS.maxMembers + 1 })
  })
})

describe('the register page builds exactly what the server validates', () => {
  it('Individual-only events send nothing new (the request is unchanged)', () => {
    expect(teamRequestFields('individual', initialTeamDraft('individual', null), null)).toEqual({})
  })
  it('Team Only starts as a team with the minimum rows; Both starts as an individual', () => {
    expect(initialTeamDraft('team', { minTeamSize: 3 })).toMatchObject({ kind: 'team', members: [{}, {}].map(() => ({ name: '', email: '', phone: '' })) })
    expect(initialTeamDraft('both', { minTeamSize: 3 })).toMatchObject({ kind: 'individual', members: [] })
  })
  it('a filled draft round-trips through the server validator; blank optional fields are omitted', () => {
    const draft: TeamDraft = { kind: 'team', name: 'Rockets', members: [{ name: 'Asha', email: '', phone: '' }], captainIndex: 1 }
    const cap = { ...TEAM, teamSettings: { ...TEAM.teamSettings, captainRequired: true } }
    const fields = teamRequestFields('team', draft, cap.teamSettings)
    expect(fields).toEqual({ registrationType: 'team', team: { name: 'Rockets', members: [{ name: 'Asha' }], captainIndex: 1 } })
    expect(validateTeamSubmission(cap, fields)).toMatchObject({ ok: true, team: { size: 2, captainIndex: 1 } })
    expect(teamRequestFields('both', { ...draft, kind: 'individual' }, null)).toEqual({ registrationType: 'individual' })
  })
  it('the stored fields: nothing for an individual entry', () => {
    expect(teamRegistrationFields({ registrationType: 'individual', team: null })).toEqual({})
    expect(teamRegistrationFields({ registrationType: 'team', team: { name: 'R', members: [], size: 1 } })).toEqual({ registrationType: 'team', team: { name: 'R', members: [], size: 1 } })
  })
})

// ═══ Duplicate handling ══════════════════════════════════════════════════════════

describe('Warn Only', () => {
  beforeEach(() => { q.rows = []; q.calls = 0; q.fail = false })
  const base = { slug: 'ev', email: 'A@x.in ', phone: '+911', limitPerEmail: false, limitPerMobile: false }

  it('reports a same-email match (case-insensitive) and never blocks', async () => {
    q.rows = [{ field: 'email', value: 'a@x.in', status: 'confirmed' }]
    expect(await findDuplicateWarning({ ...base, policy: 'warn' })).toEqual({ field: 'email' })
    expect((await checkDuplicateRegistration(base)).duplicate).toBe(false)   // no limit ⇒ no block
  })
  it('reports a same-mobile match', async () => {
    q.rows = [{ field: 'phone', value: '+911', status: 'pending' }]
    expect(await findDuplicateWarning({ ...base, policy: 'warn' })).toEqual({ field: 'mobile' })
  })
  it('a cancelled registration does not count', async () => {
    q.rows = [{ field: 'email', value: 'a@x.in', status: 'cancelled' }]
    expect(await findDuplicateWarning({ ...base, policy: 'warn' })).toBeNull()
  })
  it('a LIMIT wins: with limitPerEmail on, the email is the limit’s to refuse (no warning query for it)', async () => {
    q.rows = [{ field: 'email', value: 'a@x.in', status: 'confirmed' }]
    expect(await findDuplicateWarning({ ...base, policy: 'warn', limitPerEmail: true, phone: '' })).toBeNull()
    expect(await checkDuplicateRegistration({ ...base, limitPerEmail: true })).toEqual({ duplicate: true, field: 'email' })
  })
  it('block / allow / unset keep today’s behaviour: no warning and no extra query', async () => {
    q.rows = [{ field: 'email', value: 'a@x.in', status: 'confirmed' }]
    for (const policy of ['block', 'allow', null] as const) expect(await findDuplicateWarning({ ...base, policy })).toBeNull()
    expect(q.calls).toBe(0)
  })
  it('a failed lookup is "no warning" — never a block', async () => {
    q.fail = true
    expect(await findDuplicateWarning({ ...base, policy: 'warn' })).toBeNull()
  })
  it('resolveDuplicatePolicy reads only the three supported values', () => {
    expect(resolveDuplicatePolicy({ duplicatePolicy: 'warn' })).toBe('warn')
    expect(resolveDuplicatePolicy({ duplicatePolicy: 'block' })).toBe('block')
    expect(resolveDuplicatePolicy({ duplicatePolicy: 'allow' })).toBe('allow')
    for (const v of [undefined, 'WARN', 1, null]) expect(resolveDuplicatePolicy({ duplicatePolicy: v })).toBeNull()
    expect(resolveDuplicatePolicy(null)).toBeNull()
  })
})

// ═══ Defaults for NEW forms; legacy forms untouched ══════════════════════════════

describe('new-form defaults', () => {
  it('a new form starts on Warn Only with Limit by Email OFF (and its legacy mirror agrees)', () => {
    const f = makeBlankFormDraft()
    expect(f.registrationRules).toMatchObject({ duplicatePolicy: 'warn', limitPerEmail: false, registrationMode: 'individual' })
    expect(f.settings.oneRegistrationPerEmail).toBe(false)
    expect(NEW_FORM_RULE_DEFAULTS).toEqual({ duplicatePolicy: 'warn', limitPerEmail: false })
  })
  it('each new form is a fresh object (no shared mutable defaults)', () => {
    const a = makeBlankFormDraft(), b = makeBlankFormDraft()
    a.registrationRules.duplicatePolicy = 'block'; a.registrationRules.teamSettings.minTeamSize = 9
    expect(b.registrationRules.duplicatePolicy).toBe('warn')
    expect(b.registrationRules.teamSettings.minTeamSize).toBeNull()
  })
  it('the legacy fallback is UNCHANGED, so a saved form missing these fields is not rewritten', () => {
    expect(BLANK_REGISTRATION_RULES).toMatchObject({ duplicatePolicy: 'block', limitPerEmail: true })
    const builder = code('components/wizard/RegistrationFormBuilder.tsx')
    // A saved form's own values are spread OVER the fallback — an explicit choice always wins.
    expect(builder).toMatch(/\.\.\.BLANK_REGISTRATION_RULES,\n\s+\.\.\.rawRR,/)
  })
  it('the defaults apply only where a form is created (Step 5 with no saved form)', () => {
    const step5 = code('components/event-builder/steps/Step5View.tsx')
    expect(step5).toContain('if (rawForm != null) return rawForm as unknown as RegistrationFormDraft')
    expect(step5).toContain('const blank = makeBlankFormDraft()')
  })
  it('runtime readers keep their legacy reading of a missing limit (off), so legacy events behave as before', () => {
    for (const p of ['app/api/registrations/submit/route.ts', 'app/api/registrations/create-order/route.ts', 'app/api/registrations/check-duplicate/route.ts']) {
      expect(code(p), p).toMatch(/limitPerEmail:\s+regRules\?\.limitPerEmail\s+\?\? false/)
    }
  })
})

// ═══ Server wiring — enforced on both paths, before anything is written or charged ═

describe('server enforcement', () => {
  const SUBMIT = code('app/api/registrations/submit/route.ts')
  const ORDER  = code('app/api/registrations/create-order/route.ts')
  const VALIDATE = 'validateTeamSubmission(regRules, { registrationType: body.registrationType, team: body.team })'

  it('/submit validates the mode before the registration transaction and refuses with 400', () => {
    expect(SUBMIT).toContain(VALIDATE)
    expect(SUBMIT.indexOf(VALIDATE)).toBeLessThan(SUBMIT.indexOf('await createRegistration({'))
    expect(SUBMIT).toMatch(/if \(!teamCheck\.ok\) \{\n\s+return NextResponse\.json\(\{ success: false, reason: teamCheck\.code, error: teamCheck\.error \}, \{ status: 400 \}\)/)
    expect(SUBMIT).toContain('...(teamCheck.team ? { team: teamCheck.team } : {}),')
  })
  it('/create-order validates BEFORE any provider order or payment intent exists', () => {
    const at = ORDER.indexOf(VALIDATE)
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(ORDER.indexOf('.createOrder({'))
    expect(at).toBeLessThan(ORDER.indexOf('await createPaymentIntent({'))
    expect(ORDER).toContain("...(teamCheck.team ? { registrationType: 'team' as const, team: teamCheck.team } : {}),")
  })
  it('settlement stamps the team and the warning from the intent — never from a client', () => {
    const settle = code('lib/payments/settleCapturedRegistration.ts')
    expect(settle).toContain("...(intent.team ? { registrationType: 'team', team: intent.team } : {}),")
    expect(settle).toContain('...(intent.duplicateWarning ? { duplicateWarning: intent.duplicateWarning } : {}),')
  })
  it('the registration document gains fields ONLY for a team / a warning (individual rows unchanged)', () => {
    const regs = code('lib/firebase/firestore/registrations.ts')
    expect(regs).toContain("...(input.team ? { registrationType: 'team', team: input.team } : {}),")
    expect(regs).toContain('...(input.duplicateWarning ? { duplicateWarning: input.duplicateWarning } : {}),')
  })
  it('Warn Only is computed on both paths and never returns an error', () => {
    for (const src of [SUBMIT, ORDER]) {
      const i = src.indexOf('const duplicateWarning = await findDuplicateWarning({')
      expect(i).toBeGreaterThan(-1)
      expect(src.slice(i, i + 400)).not.toMatch(/NextResponse\.json/)
    }
  })
  it('the pre-check returns a warning only when the limit did not already refuse', () => {
    const pre = code('app/api/registrations/check-duplicate/route.ts')
    expect(pre.indexOf('if (result.duplicate) {')).toBeLessThan(pre.indexOf('await findDuplicateWarning({'))
    expect(pre).toContain('return NextResponse.json({ duplicate: false, ...(warning ? { warning } : {}) })')
  })
})

describe('register page wiring', () => {
  const CLIENT = code('app/events/[slug]/register/RegisterClient.tsx')
  it('sends the team fields on both paths (one request body) and validates the team before review', () => {
    expect(CLIENT).toContain('...teamRequestFields(registrationMode, teamDraft, teamSettings),')
    expect(CLIENT).toContain('const team = validateTeamSubmission({ registrationMode, teamSettings }, teamRequestFields(registrationMode, teamDraft, teamSettings))')
  })
  it('Warn Only asks once and continues through the same path; it does not set an error or block', () => {
    const i = CLIENT.indexOf('if (!dupJson.duplicate && dupJson.warning && !duplicateAcknowledged.current) {')
    expect(i).toBeGreaterThan(-1)
    expect(CLIENT.slice(i, i + 220)).not.toContain('setSubmitError')
    expect(CLIENT).toContain('onClick={() => { duplicateAcknowledged.current = true; setDuplicateNotice(null); void finaliseRegistration() }}')
  })
  it('the page passes the published mode and team rules; legacy forms resolve to Individual', () => {
    const page = code('app/events/[slug]/register/page.tsx')
    expect(page).toContain('registrationMode={resolveRegistrationMode(regRules)}')
    expect(page).toContain('teamSettings={regRules?.teamSettings ?? null}')
  })
})
