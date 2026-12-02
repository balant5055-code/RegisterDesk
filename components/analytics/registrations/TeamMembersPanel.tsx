'use client'

// Team Registration 2.0 · Phase 10 — teams and their members, for one event. Rendered only when the analytics payload
// carries `teams` (flag on, and the event has confirmed team bookings with individual members). BOOKINGS and PEOPLE
// are separate rows and never added together. Aggregates only: no member is named here.

import type { TeamAnalytics } from '@/lib/analytics/teamAnalytics'
import { Section, RailMetric, nf } from '../overview/Primitives'

const v = (n: number | null) => (n === null ? null : nf(n))

export function TeamMembersPanel({ teams }: { teams: TeamAnalytics }) {
  const peopleBased = teams.capacityUnit === 'person'
  return (
    <Section
      title="Teams & members"
      subtitle={peopleBased
        ? 'Capacity counts people: every active member uses one place.'
        : 'Capacity counts bookings: a team uses one place, whatever its size.'}
    >
      <div data-testid="analytics-teams">
        <p className="px-5 pt-3.5 text-fs-2xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Team bookings</p>
        <div className="grid divide-y divide-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          <RailMetric label="Team bookings" value={v(teams.teamBookings)} unavailableNote="not measured" sub="Confirmed, with individual members" />
          <RailMetric label="Fully attended" value={v(teams.fullyAttendedTeams)} unavailableNote="not measured" sub="Every active member checked in" />
          <RailMetric label="Partially attended" value={v(teams.partiallyAttendedTeams)} unavailableNote="not measured" sub="Some members checked in" />
          <RailMetric label="Admitted as a group" value={v(teams.groupAdmittedTeams)} unavailableNote="not measured" sub="Checked in before member check-in" />
        </div>
        <p className="border-t border-border px-5 pt-3.5 text-fs-2xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Members (people)</p>
        <div className="grid divide-y divide-border sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
          <RailMetric label="Active members" value={v(teams.activeMembers)} unavailableNote="not measured"
            sub={teams.totalMembers === null ? undefined : `${nf(teams.totalMembers)} recorded in total`} />
          <RailMetric label="Checked in" value={v(teams.checkedInMembers)} unavailableNote="not measured"
            sub={teams.groupAdmittedMembers ? `+ ${nf(teams.groupAdmittedMembers)} admitted as a group` : 'Individually checked in'} />
          <RailMetric label="Not yet checked in" value={v(teams.notCheckedInMembers)} unavailableNote="not measured" sub="Active members still to arrive" />
          <RailMetric label="Cancelled" value={v(teams.cancelledMembers)} unavailableNote="not measured"
            sub={teams.replacementMembers === null ? undefined : `${nf(teams.replacementMembers)} replaced by a new member`} />
        </div>
        {teams.legacyTeamBookings ? (
          <p className="border-t border-border px-5 py-3 text-fs-xs text-muted-foreground">
            {nf(teams.legacyTeamBookings)} older team booking{teams.legacyTeamBookings === 1 ? ' has' : 's have'} no individual member records and {teams.legacyTeamBookings === 1 ? 'is' : 'are'} not counted above.
          </p>
        ) : null}
        {teams.byPass && teams.byPass.length > 0 && (
          <div className="border-t border-border px-5 py-3.5">
            <p className="text-fs-2xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">Members by pass</p>
            <table className="mt-2 w-full text-fs-sm">
              <thead>
                <tr className="text-left text-fs-xs text-muted-foreground">
                  <th className="py-1.5 font-medium">Pass</th>
                  <th className="py-1.5 text-right font-medium">Active members</th>
                  <th className="py-1.5 text-right font-medium">Checked in</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {teams.byPass.map(p => (
                  <tr key={p.passId}>
                    <td className="max-w-0 truncate py-1.5 pr-3 text-foreground">{p.passName}</td>
                    <td className="py-1.5 text-right tabular-nums">{p.activeMembers === null ? '—' : nf(p.activeMembers)}</td>
                    <td className="py-1.5 text-right tabular-nums">{p.checkedInMembers === null ? '—' : nf(p.checkedInMembers)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Section>
  )
}
