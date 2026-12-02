'use client'

// Team Registration 2.0 · Phase 4 — organizer team roster, member search and member detail.
//
// Two entry points, both INVISIBLE unless the server says the feature exists (teamMembersV2 on, the caller may
// read registrations of this event, the event is published and owned):
//   • <TeamRosterPanel>   — inside a booking's detail drawer, for a team booking that HAS members. A team booking
//                           not yet migrated, and every individual booking, render exactly as before (nothing).
//   • <TeamMembersButton> — beside Import / Export: opens a drawer to list and search the event's members,
//                           page by page, and open one member's detail.
// Everything shown comes from the member APIs (lib/registrations/teamMembersQuery): no amounts, no payments —
// the booking stays the financial record and is linked, not copied.

import { useCallback, useEffect, useRef, useState } from 'react'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { ChevronLeft, Loader2, Search, Users, X } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { useFocusTrap } from '@/lib/hooks/useFocusTrap'
import type { MemberView, MemberListResult, RosterResult, MemberSearchField } from '@/lib/registrations/teamMembersQuery'

const api = (eventId: string) => `/api/organizer/events/${encodeURIComponent(eventId)}`

// ─── Presentation ──────────────────────────────────────────────────────────────

const EFFECTIVE: Record<MemberView['effectiveStatus'], { label: string; cls: string }> = {
  active:            { label: 'Active',             cls: 'bg-accent-money-bg text-accent-money-fg' },
  booking_pending:   { label: 'Booking pending',    cls: 'bg-accent-pending-bg text-accent-pending-fg' },
  booking_cancelled: { label: 'Booking cancelled',  cls: 'bg-accent-critical-bg text-accent-critical-fg' },
  booking_rejected:  { label: 'Booking rejected',   cls: 'bg-accent-critical-bg text-accent-critical-fg' },
  booking_refunded:  { label: 'Booking refunded',   cls: 'bg-accent-critical-bg text-accent-critical-fg' },
  booking_missing:   { label: 'Booking not found',  cls: 'bg-accent-critical-bg text-accent-critical-fg' },
  member_inactive:   { label: 'Inactive',           cls: 'bg-accent-neutral-bg text-accent-neutral-fg' },
}

function Chip({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={cn('inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-semibold', cls)}>{children}</span>
}

const fmt = (iso: string | null) => {
  if (!iso) return null
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function CheckinChip({ c }: { c: MemberView['checkin'] }) {
  if (c.state === 'checked_in') return <Chip cls="bg-accent-money-bg text-accent-money-fg">Checked in</Chip>
  if (c.state === 'legacy_group') {
    return <Chip cls="bg-accent-event-bg text-accent-event-fg">Admitted with team</Chip>
  }
  if (c.state === 'not_checked_in') return <Chip cls="bg-accent-neutral-bg text-accent-neutral-fg">Not checked in</Chip>
  return <Chip cls="bg-accent-neutral-bg text-accent-neutral-fg">Unknown</Chip>
}

/** Phase 10 — the participant chip; an inactive member says WHY (cancelled / replaced) rather than just "Inactive". */
function StatusChip({ m }: { m: Pick<MemberView, 'effectiveStatus' | 'memberStatus'> }) {
  if (m.effectiveStatus === 'member_inactive' && (m.memberStatus === 'cancelled' || m.memberStatus === 'replaced')) {
    return <Chip cls="bg-accent-critical-bg text-accent-critical-fg">{m.memberStatus === 'replaced' ? 'Replaced' : 'Cancelled'}</Chip>
  }
  return <Chip cls={EFFECTIVE[m.effectiveStatus].cls}>{EFFECTIVE[m.effectiveStatus].label}</Chip>
}

function RoleChip({ m }: { m: Pick<MemberView, 'role' | 'isCaptain'> }) {
  return (
    <>
      {m.role === 'leader' && <Chip cls="bg-accent-people-bg text-accent-people-fg">Leader</Chip>}
      {m.isCaptain && <Chip cls="bg-accent-verify-bg text-accent-verify-fg">Captain</Chip>}
    </>
  )
}

/** The legacy-group explanation, said once and the same everywhere. */
function LegacyGroupNote({ c }: { c: Extract<MemberView['checkin'], { state: 'legacy_group' }> }) {
  const when = fmt(c.admittedAt)
  const who  = c.admittedByName ?? (c.admittedBy ? 'an operator' : null)
  return (
    <p className="text-[12px] leading-relaxed text-muted-foreground">
      The team was admitted together before individual check-in existed{when ? ` on ${when}` : ''}{who ? `, by ${who}` : ''}
      {c.source ? ` (${c.source})` : ''}. This person was not checked in individually.
    </p>
  )
}

// ─── Booking roster (inside the registration drawer) ──────────────────────────

export function TeamRosterPanel({ eventId, registrationId, memberModel, token }: {
  eventId: string; registrationId: string; memberModel?: unknown; token: string | null
}) {
  const [roster, setRoster] = useState<RosterResult | null>(null)
  const [error, setError]   = useState<string | null>(null)

  useEffect(() => {
    // A booking without members (individual, or a team not yet migrated) keeps the current screen: no request.
    if (memberModel !== 'v2' || !token) return
    let live = true
    fetch(`${api(eventId)}/team-rosters/${encodeURIComponent(registrationId)}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(async r => {
        if (!live) return
        if (r.status === 404) { setRoster(null); return }   // feature off, or not visible: render nothing
        if (!r.ok) { setError('The team roster could not be loaded.'); return }
        setRoster(await r.json() as RosterResult)
      })
      .catch(() => { if (live) setError('The team roster could not be loaded.') })
    return () => { live = false }
  }, [eventId, registrationId, memberModel, token])

  if (memberModel !== 'v2') return null
  if (error) return <p role="alert" className="rounded-xl border border-border bg-card px-4 py-3 text-[13px] text-muted-foreground">{error}</p>
  if (!roster || roster.state !== 'ok') return null
  const { registration: r, members, missingMemberIds } = roster

  return (
    <section aria-label="Team roster" data-testid="team-roster" className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Team roster</p>
          <p className="truncate text-[14px] font-semibold text-foreground">{r.teamName || 'Unnamed team'}</p>
        </div>
        <p className="text-[12px] text-muted-foreground" data-testid="team-roster-count">
          {members.length} of {r.teamSize ?? r.headcount} {(r.teamSize ?? r.headcount) === 1 ? 'person' : 'people'}
          <span className="mx-1.5 text-border">·</span>
          Booking <span className="font-mono text-foreground">{r.ticketCode ?? r.id}</span>
        </p>
      </div>
      <ul className="divide-y divide-border">
        {members.map(m => (
          <li key={m.memberId} data-testid="team-roster-member" className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <p className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-foreground">
                <span className="truncate">{m.name}</span><RoleChip m={m} />
              </p>
              <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
                {[m.email, m.phone].filter(Boolean).join(' · ') || 'No contact details'}
              </p>
              {m.checkin.state === 'legacy_group' && <div className="mt-1"><LegacyGroupNote c={m.checkin} /></div>}
            </div>
            <div className="flex shrink-0 flex-col items-end gap-1">
              <span className="font-mono text-[12px] text-foreground">{m.ticketCode}</span>
              <span className="flex gap-1"><Chip cls={EFFECTIVE[m.effectiveStatus].cls}>{EFFECTIVE[m.effectiveStatus].label}</Chip><CheckinChip c={m.checkin} /></span>
            </div>
          </li>
        ))}
        {missingMemberIds.length > 0 && (
          <li className="px-4 py-3 text-[12px] text-accent-critical-fg" data-testid="team-roster-missing">
            {missingMemberIds.length} member record{missingMemberIds.length === 1 ? ' is' : 's are'} listed by this booking but could not be found.
          </li>
        )}
      </ul>
    </section>
  )
}

// ─── Event-wide member search (drawer) ─────────────────────────────────────────

const FIELD_LABEL: Record<MemberSearchField, string> = {
  name: 'Name', email: 'Email', phone: 'Phone', ticket: 'Ticket code', team: 'Team name', registration: 'Booking ID',
}

type GetToken = () => Promise<string | null>

export function TeamMembersButton({ eventId, getToken, onOpenRegistration }: {
  /** Called with the booking's ticket code (the registrations search resolves it exactly), else its id. */
  eventId: string; getToken: GetToken; onOpenRegistration: (bookingRef: string) => void
}) {
  const [enabled, setEnabled] = useState(false)
  const [open, setOpen] = useState(false)

  // Probe once: the button exists only when the server serves members for this event and caller.
  useEffect(() => {
    let live = true
    getToken()
      .then(t => t ? fetch(`${api(eventId)}/team-members?limit=1`, { headers: { authorization: `Bearer ${t}` }, cache: 'no-store' }) : null)
      .then(r => { if (live) setEnabled(!!r?.ok) })
      .catch(() => { if (live) setEnabled(false) })
    return () => { live = false }
  }, [eventId, getToken])

  if (!enabled) return null
  return (
    <>
      <button
        type="button" onClick={() => setOpen(true)} data-testid="team-members-open"
        className="inline-flex h-11 shrink-0 items-center gap-2 rounded-control border border-border bg-card px-3.5 text-fs-sm font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 sm:h-9"
      >
        <Users className="size-4" aria-hidden />
        Team members
      </button>
      {open && <TeamMembersDrawer eventId={eventId} getToken={getToken} onClose={() => setOpen(false)}
        onOpenRegistration={id => { setOpen(false); onOpenRegistration(id) }} />}
    </>
  )
}

function TeamMembersDrawer({ eventId, getToken, onClose, onOpenRegistration }: {
  eventId: string; getToken: GetToken; onClose: () => void; onOpenRegistration: (id: string) => void
}) {
  const trapRef = useFocusTrap<HTMLDivElement>(true)
  const [field, setField]       = useState<MemberSearchField>('name')
  const [q, setQ]               = useState('')
  const [applied, setApplied]   = useState<{ field: MemberSearchField; q: string }>({ field: 'name', q: '' })
  const [inactive, setInactive] = useState(false)
  const [rows, setRows]         = useState<MemberView[]>([])
  const [cursor, setCursor]     = useState<string | null>(null)
  const [loading, setLoading]   = useState(false)
  const [error, setError]       = useState<string | null>(null)
  const [detail, setDetail]     = useState<MemberView | null>(null)

  const load = useCallback(async (next: string | null) => {
    setLoading(true); setError(null)
    const p = new URLSearchParams({ field: applied.field, limit: '25', ...(applied.q ? { q: applied.q } : {}), ...(inactive ? { inactive: '1' } : {}), ...(next ? { cursor: next } : {}) })
    try {
      const token = await getToken()
      if (!token) { setError('Sign in again to view members.'); return }
      const r = await fetch(`${api(eventId)}/team-members?${p}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      const body = await r.json().catch(() => null) as MemberListResult & { error?: string } | null
      if (!r.ok || !body) { setError(body?.error === 'INDEX_NOT_READY' ? 'Member search is being prepared. Try again shortly.' : 'Members could not be loaded.'); return }
      setRows(prev => next ? [...prev, ...body.members] : body.members)
      setCursor(body.nextCursor)
    } catch { setError('Members could not be loaded.') }
    finally { setLoading(false) }
  }, [eventId, getToken, applied, inactive])

  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(null) }, [load])
  // Phase 10 — after a member action: the list reloads and the detail shows the member as the server now has it.
  const refreshDetail = useCallback(async (memberId: string) => {
    void load(null)
    const token = await getToken()
    if (!token) return
    const r = await fetch(`${api(eventId)}/team-members/${encodeURIComponent(memberId)}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
    const body = await r.json().catch(() => null) as { member?: MemberView } | null
    if (r.ok && body?.member) setDetail(body.member)
  }, [eventId, getToken, load])
  useEffect(() => {
    // A confirmation dialog above the drawer owns Escape (it cancels the dialog, not the drawer).
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !document.querySelector('[aria-labelledby="confirm-title"]')) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const field_ = 'h-9 rounded-control border border-border bg-card px-3 text-fs-sm text-foreground outline-none focus:border-primary focus-visible:ring-2 focus-visible:ring-primary/40'

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-foreground/30" onClick={onClose}>
      <div ref={trapRef} role="dialog" aria-modal="true" aria-labelledby="team-members-title" data-testid="team-members-drawer"
        className="flex h-full w-full max-w-2xl flex-col overflow-hidden bg-card shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border px-5 py-4">
          <div className="flex items-center gap-2">
            {detail && (
              <button type="button" onClick={() => setDetail(null)} aria-label="Back to members" className="text-muted-foreground hover:text-foreground">
                <ChevronLeft className="size-4" aria-hidden />
              </button>
            )}
            <h2 id="team-members-title" className="text-[16px] font-bold text-foreground">{detail ? detail.name : 'Team members'}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-muted-foreground hover:text-foreground"><X className="size-4" aria-hidden /></button>
        </div>

        {detail ? <MemberDetail m={detail} onOpenRegistration={onOpenRegistration} eventId={eventId} getToken={getToken} onChanged={refreshDetail} /> : (
          <>
            <form className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3"
              onSubmit={e => { e.preventDefault(); setApplied({ field, q: q.trim() }) }}>
              <label htmlFor="tm-field" className="sr-only">Search by</label>
              <select id="tm-field" data-testid="team-members-field" value={field} onChange={e => setField(e.target.value as MemberSearchField)} className={field_}>
                {(Object.keys(FIELD_LABEL) as MemberSearchField[]).map(f => <option key={f} value={f}>{FIELD_LABEL[f]}</option>)}
              </select>
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
                <label htmlFor="tm-q" className="sr-only">Search members</label>
                <input id="tm-q" data-testid="team-members-q" value={q} onChange={e => setQ(e.target.value)} placeholder={`Search by ${FIELD_LABEL[field].toLowerCase()}`}
                  className={cn(field_, 'w-full pl-8')} />
              </div>
              <button type="submit" data-testid="team-members-search" className="h-9 rounded-control bg-primary px-3.5 text-fs-sm font-semibold text-primary-foreground">Search</button>
              <label className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
                <input type="checkbox" data-testid="team-members-inactive" checked={inactive} onChange={e => setInactive(e.target.checked)} />
                Include cancelled, pending &amp; refunded bookings
              </label>
            </form>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {error && <p role="alert" className="px-5 py-4 text-[13px] text-accent-critical-fg">{error}</p>}
              {!error && !loading && rows.length === 0 && (
                <p className="px-5 py-10 text-center text-[13px] text-muted-foreground" data-testid="team-members-empty">
                  {applied.q ? 'No members match.' : 'No team members yet. Team bookings with individual members appear here.'}
                </p>
              )}
              <ul className="divide-y divide-border">
                {rows.map(m => (
                  <li key={m.memberId}>
                    <button type="button" data-testid="team-members-row" onClick={() => setDetail(m)}
                      className="flex w-full items-start justify-between gap-3 px-5 py-3 text-left hover:bg-muted/30">
                      <span className="min-w-0">
                        <span className="flex flex-wrap items-center gap-1.5 text-[13px] font-semibold text-foreground"><span className="truncate">{m.name}</span><RoleChip m={m} /></span>
                        <span className="mt-0.5 block truncate text-[12px] text-muted-foreground">{m.teamName || 'Unnamed team'} · {m.memberIndex} of {m.teamSize}</span>
                      </span>
                      <span className="flex shrink-0 flex-col items-end gap-1">
                        <span className="font-mono text-[12px] text-foreground">{m.ticketCode}</span>
                        <span className="flex gap-1"><StatusChip m={m} /><CheckinChip c={m.checkin} /></span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {loading && <p className="flex items-center justify-center gap-2 px-5 py-4 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Loading…</p>}
              {!loading && cursor && (
                <div className="px-5 py-4 text-center">
                  <button type="button" data-testid="team-members-more" onClick={() => void load(cursor)}
                    className="h-9 rounded-control border border-border bg-card px-4 text-fs-sm font-semibold text-foreground hover:bg-muted">Load more</button>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function MemberDetail({ m, onOpenRegistration, eventId, getToken, onChanged }: {
  m: MemberView; onOpenRegistration: (id: string) => void
  eventId: string; getToken: GetToken; onChanged: (memberId: string) => Promise<void>
}) {
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid grid-cols-[8.5rem_1fr] gap-3 py-2">
      <dt className="text-[12px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-[13px] text-foreground">{value}</dd>
    </div>
  )
  return (
    <div className="flex-1 overflow-y-auto px-5 py-4" data-testid="team-member-detail">
      <div className="mb-4 flex flex-wrap items-center gap-1.5">
        <RoleChip m={m} />
        <StatusChip m={m} />
        <CheckinChip c={m.checkin} />
      </div>
      <dl className="divide-y divide-border rounded-xl border border-border px-4">
        {row('Name', m.name)}
        {row('Email', m.email ?? <span className="text-muted-foreground">Not provided</span>)}
        {row('Phone', m.phone ?? <span className="text-muted-foreground">Not provided</span>)}
        {row('Team', `${m.teamName || 'Unnamed team'} · member ${m.memberIndex} of ${m.teamSize}`)}
        {row('Ticket code', <span className="font-mono">{m.ticketCode}</span>)}
        {row('Member status', m.memberStatus.charAt(0).toUpperCase() + m.memberStatus.slice(1))}
        {row('Check-in', m.checkin.state === 'legacy_group' ? <LegacyGroupNote c={m.checkin} /> : m.checkin.state === 'not_checked_in' ? 'Not checked in'
          : m.checkin.state === 'checked_in' ? `Checked in${fmt(m.checkin.at) ? ` on ${fmt(m.checkin.at)}` : ''}` : 'Unknown')}
        {m.cancellation && row('Cancelled', `${fmt(m.cancellation.at) ?? ''}${m.cancellation.reason ? ` — ${m.cancellation.reason}` : ''}`)}
        {m.replacedBy && row('Replaced by', <span className="font-mono">{m.replacedBy}</span>)}
        {m.replacesMemberId && row('Replaces', <span className="font-mono">{m.replacesMemberId}</span>)}
        {m.refundRequest && row('Refund', `Requested for this place (₹${(m.refundRequest.amountPaise / 100).toLocaleString('en-IN')}) — reviewed by RegisterDesk`)}
        {row('Booking', (
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono">{m.registration.ticketCode ?? m.registration.id}</span>
            {m.registration.status && <span className="text-muted-foreground">({m.registration.status})</span>}
            <button type="button" data-testid="team-member-open-booking" onClick={() => onOpenRegistration(m.registration.ticketCode ?? m.registration.id)}
              className="text-[12px] font-semibold text-primary hover:underline">Open booking</button>
          </span>
        ))}
        {m.migrated && row('Record', 'Created from the booking’s original team details')}
      </dl>
      <p className="mt-3 text-[12px] text-muted-foreground">Payment and refunds are managed on the booking.</p>
      <MemberActions m={m} eventId={eventId} getToken={getToken} onChanged={onChanged} />
    </div>
  )
}

// ─── Phase 10 · member actions ────────────────────────────────────────────────
//
// Cancel (an active, not-yet-admitted member who is not the lead) · Replace (a cancelled member) · Request a refund
// for a cancelled member's place (the amount comes from the server, never from this page). Each asks for a reason,
// sends ONE request (repeated clicks are ignored while it runs) and then shows the member as the server has it.

function MemberActions({ m, eventId, getToken, onChanged }: { m: MemberView; eventId: string; getToken: GetToken; onChanged: (memberId: string) => Promise<void> }) {
  const { confirm, prompt } = useConfirm()
  const busy = useRef(false)
  const [working, setWorking] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [replacing, setReplacing] = useState(false)
  const [person, setPerson] = useState({ name: '', email: '', phone: '', reason: '' })
  const bookingLive = m.registration.status === 'confirmed' && m.effectiveStatus !== 'booking_refunded'
  const admitted = m.checkin.state === 'checked_in' || m.checkin.state === 'legacy_group'
  const canCancel = bookingLive && m.memberStatus === 'active' && m.role !== 'leader' && !admitted
  const canReplace = bookingLive && m.memberStatus === 'cancelled' && !m.refundRequest
  const canRefund = m.memberStatus === 'cancelled' && !m.refundRequest

  const send = async (path: string, body: unknown): Promise<{ ok: boolean; memberId?: string }> => {
    const token = await getToken()
    if (!token) { setError('Sign in again to continue.'); return { ok: false } }
    const r = await fetch(`${api(eventId)}/team-members/${encodeURIComponent(m.memberId)}/${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => null)
    const json = await r?.json().catch(() => null) as { error?: string; memberId?: string } | null
    if (!r || !r.ok) { setError(json?.error ?? 'That did not go through. Please try again.'); return { ok: false } }
    return { ok: true, memberId: json?.memberId }
  }
  const run = async (fn: () => Promise<void>) => {
    if (busy.current) return
    busy.current = true; setWorking(true); setError(null)
    try { await fn() } finally { busy.current = false; setWorking(false) }
  }

  const cancel = () => run(async () => {
    const reason = (await prompt({
      title: `Cancel ${m.name}?`,
      message: 'Their ticket stops working at once. The booking, its payment and the other members are not changed, and no refund is made.',
      placeholder: 'Reason for cancelling', required: true, confirmLabel: 'Cancel member', cancelLabel: 'Keep member', tone: 'danger', confirmOnEnter: false,
    }))?.trim()
    if (!reason) return
    const r = await send('cancel', { reason })
    if (r.ok) await onChanged(m.memberId)
  })

  const refund = () => run(async () => {
    const token = await getToken()
    if (!token) { setError('Sign in again to continue.'); return }
    const pre = await fetch(`${api(eventId)}/team-members/${encodeURIComponent(m.memberId)}/refund-request`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(r => r.json()).catch(() => null) as { eligible?: boolean; amountPaise?: number; reason?: string } | null
    if (!pre?.eligible || typeof pre.amountPaise !== 'number') { setError(pre?.reason ?? 'A refund for this place cannot be worked out.'); return }
    const reason = (await prompt({
      title: 'Request a refund for this place?',
      message: `₹${(pre.amountPaise / 100).toLocaleString('en-IN')} — the pass price this member paid. RegisterDesk reviews the request before any money is returned.`,
      placeholder: 'Reason for the refund', required: true, confirmLabel: 'Request refund', confirmOnEnter: false,
    }))?.trim()
    if (!reason) return
    const r = await send('refund-request', { reason })
    if (r.ok) await onChanged(m.memberId)
  })

  const replace = () => run(async () => {
    const ok = await confirm({ title: `Give ${m.name}’s place to ${person.name.trim() || 'someone new'}?`, message: 'They get a new ticket of their own. The cancelled ticket stays invalid, and the booking’s payment does not change.', confirmLabel: 'Replace member' })
    if (!ok) return
    const r = await send('replace', { reason: person.reason, person: { name: person.name, email: person.email, phone: person.phone } })
    if (r.ok && r.memberId) { setReplacing(false); setPerson({ name: '', email: '', phone: '', reason: '' }); await onChanged(r.memberId) }
  })

  if (!canCancel && !canReplace && !canRefund) {
    return m.role === 'leader' && m.memberStatus === 'active'
      ? <p className="mt-3 text-[12px] text-muted-foreground" data-testid="member-leader-note">The team lead holds the booking’s own ticket, so they cannot be cancelled or replaced on their own.</p>
      : null
  }
  const input = 'h-9 w-full rounded-control border border-border bg-card px-3 text-fs-sm text-foreground outline-none focus:border-primary focus-visible:ring-2 focus-visible:ring-primary/40'
  return (
    <div className="mt-4 space-y-3 rounded-xl border border-border p-4" data-testid="member-actions">
      {error && <p role="alert" data-testid="member-action-error" className="text-[13px] text-accent-critical-fg">{error}</p>}
      <div className="flex flex-wrap gap-2">
        {canCancel && <button type="button" data-testid="member-cancel" disabled={working} onClick={() => void cancel()}
          className="h-9 rounded-control border border-accent-critical-fg/40 px-3.5 text-fs-sm font-semibold text-accent-critical-fg hover:bg-accent-critical-bg disabled:opacity-60">Cancel member</button>}
        {canReplace && !replacing && <button type="button" data-testid="member-replace-open" disabled={working} onClick={() => setReplacing(true)}
          className="h-9 rounded-control border border-border px-3.5 text-fs-sm font-semibold text-foreground hover:bg-muted disabled:opacity-60">Replace member</button>}
        {canRefund && <button type="button" data-testid="member-refund" disabled={working} onClick={() => void refund()}
          className="h-9 rounded-control border border-border px-3.5 text-fs-sm font-semibold text-foreground hover:bg-muted disabled:opacity-60">Request refund for this place</button>}
        {working && <span className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><Loader2 className="size-3.5 animate-spin" aria-hidden /> Working…</span>}
      </div>
      {replacing && (
        <form className="grid gap-2 sm:grid-cols-2" data-testid="member-replace-form" onSubmit={e => { e.preventDefault(); void replace() }}>
          <input aria-label="Replacement name" placeholder="Full name" className={input} value={person.name} onChange={e => setPerson(p => ({ ...p, name: e.target.value }))} />
          <input aria-label="Replacement email (optional)" placeholder="Email (optional)" type="email" className={input} value={person.email} onChange={e => setPerson(p => ({ ...p, email: e.target.value }))} />
          <input aria-label="Replacement phone (optional)" placeholder="Phone (optional)" type="tel" className={input} value={person.phone} onChange={e => setPerson(p => ({ ...p, phone: e.target.value }))} />
          <input aria-label="Reason" placeholder="Reason" className={input} value={person.reason} onChange={e => setPerson(p => ({ ...p, reason: e.target.value }))} />
          <p className="text-[12px] text-muted-foreground sm:col-span-2">Contact details are recorded as entered and are not verified; the new member is not emailed automatically.</p>
          <div className="flex gap-2 sm:col-span-2">
            <button type="submit" data-testid="member-replace-submit" disabled={working} className="h-9 rounded-control bg-primary px-3.5 text-fs-sm font-semibold text-primary-foreground disabled:opacity-60">Replace member</button>
            <button type="button" onClick={() => setReplacing(false)} className="h-9 rounded-control border border-border px-3.5 text-fs-sm font-semibold text-foreground hover:bg-muted">Cancel</button>
          </div>
        </form>
      )}
    </div>
  )
}
