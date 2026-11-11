'use client'

// RD-B3 Task 5 · the register page's team section. Rendered only when the event takes teams
// (registrationMode 'team' or 'both'); an Individual-only event never sees it. The rules shown here
// are the ones /submit and /create-order enforce (lib/registrations/teamRegistration).

import { Plus, X } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { FormSectionCard } from './RegistrationUI'
import { FieldShell, FieldError, RadioOption, controlCls, FIELD_HINT } from './formControls'
import { teamSizeBounds, TEAM_LIMITS, type RegistrationMode, type TeamDraft, type TeamSettingsInput } from '@/lib/registrations/teamRegistration'

export const TEAM_SECTION_ID = 'rd-team-entry'

export function TeamEntryPanel({ mode, settings, draft, onChange, error, index }: {
  mode:     Exclude<RegistrationMode, 'individual'>
  settings: TeamSettingsInput | null | undefined
  draft:    TeamDraft
  onChange: (next: TeamDraft) => void
  error:    string | null
  index:    number
}) {
  const { min, max } = teamSizeBounds(settings)
  const isTeam = draft.kind === 'team'
  const size = draft.members.length + 1
  const nameRequired = settings?.teamNameRequired !== false
  const setMember = (i: number, patch: Partial<TeamDraft['members'][number]>) =>
    onChange({ ...draft, members: draft.members.map((m, j) => (j === i ? { ...m, ...patch } : m)) })
  const removeMember = (i: number) => {
    const members = draft.members.filter((_, j) => j !== i)
    // Keep the captain pointing at the same person (or back to "you" if they were removed).
    const c = draft.captainIndex
    onChange({ ...draft, members, captainIndex: c === i + 1 ? 0 : c > i + 1 ? c - 1 : c })
  }

  return (
    <div id={TEAM_SECTION_ID} tabIndex={-1} className="scroll-mt-24 outline-none">
      <FormSectionCard
        title={mode === 'both' ? 'How are you registering?' : 'Your team'}
        description={mode === 'team' ? 'This event takes team entries. You are the team’s contact; add your teammates below.' : undefined}
        index={index}
      >
        {mode === 'both' && (
          <div role="radiogroup" aria-label="Registering as" className="grid gap-2 sm:grid-cols-2">
            <RadioOption name="rd-entry-kind" option="Just me" checked={!isTeam} disabled={false}
              onSelect={() => onChange({ ...draft, kind: 'individual' })} />
            <RadioOption name="rd-entry-kind" option="A team" checked={isTeam} disabled={false}
              onSelect={() => onChange({ ...draft, kind: 'team', members: draft.members.length ? draft.members : Array.from({ length: Math.max(0, min - 1) }, () => ({ name: '', email: '', phone: '' })) })} />
          </div>
        )}

        {isTeam && (
          <div className="flex flex-col gap-4">
            <FieldShell label="Team name" required={nameRequired} htmlFor="rd-team-name" hintId="rd-team-name-hint" errorId="rd-team-name-err">
              <input id="rd-team-name" className={controlCls()} maxLength={TEAM_LIMITS.nameMax} autoComplete="off"
                value={draft.name} onChange={e => onChange({ ...draft, name: e.target.value })} />
            </FieldShell>

            <div>
              <p className={FIELD_HINT}>
                {min === max ? `Teams have exactly ${min} members, including you.` : `Teams have ${min}–${max} members, including you.`}
                {' '}<span aria-live="polite">Your team: {size} {size === 1 ? 'member' : 'members'}.</span>
              </p>
              <ol className="mt-2 flex flex-col gap-2">
                <li className="rounded-lg border border-border bg-muted/[0.04] px-3 py-2 text-fs-sm text-muted-foreground">Member 1 · You (the details above)</li>
                {draft.members.map((m, i) => (
                  <li key={i} className="rounded-lg border border-border p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-fs-sm font-semibold text-foreground">Member {i + 2}</span>
                      <button type="button" onClick={() => removeMember(i)} aria-label={`Remove member ${i + 2}`}
                        className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground">
                        <X className="size-4" aria-hidden />
                      </button>
                    </div>
                    <div className="grid gap-2 sm:grid-cols-3">
                      <input aria-label={`Member ${i + 2} name`} placeholder="Full name" className={controlCls()} maxLength={TEAM_LIMITS.memberNameMax}
                        value={m.name} onChange={e => setMember(i, { name: e.target.value })} />
                      <input aria-label={`Member ${i + 2} email (optional)`} placeholder="Email (optional)" type="email" className={controlCls()} maxLength={TEAM_LIMITS.emailMax}
                        value={m.email} onChange={e => setMember(i, { email: e.target.value })} />
                      <input aria-label={`Member ${i + 2} phone (optional)`} placeholder="Phone (optional)" type="tel" className={controlCls()} maxLength={TEAM_LIMITS.phoneMax}
                        value={m.phone} onChange={e => setMember(i, { phone: e.target.value })} />
                    </div>
                  </li>
                ))}
              </ol>
              {size < max && (
                <button type="button" onClick={() => onChange({ ...draft, members: [...draft.members, { name: '', email: '', phone: '' }] })}
                  className="mt-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-fs-sm font-semibold text-primary hover:bg-primary/[0.06]">
                  <Plus className="size-4" aria-hidden /> Add a member
                </button>
              )}
            </div>

            {settings?.captainRequired === true && (
              <FieldShell label="Team captain" required htmlFor="rd-team-captain" hintId="rd-team-captain-hint" errorId="rd-team-captain-err">
                <select id="rd-team-captain" className={cn(controlCls(), 'pr-8')} value={draft.captainIndex}
                  onChange={e => onChange({ ...draft, captainIndex: Number(e.target.value) })}>
                  <option value={0}>You</option>
                  {draft.members.map((m, i) => <option key={i} value={i + 1}>{m.name.trim() || `Member ${i + 2}`}</option>)}
                </select>
              </FieldShell>
            )}
          </div>
        )}

        {error && <FieldError id="rd-team-error">{error}</FieldError>}
      </FormSectionCard>
    </div>
  )
}
