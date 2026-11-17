'use client'

// RD-CHECKIN-AUDIT Gap B / RD-CHECKIN-RELEASE A+B — unsynced offline scans on this device that the signed-in
// account may NOT replay as its own.
//
// Every group is (original operator, event) — or, for scans an older build queued without recording an
// operator, (legacy, event). For each, the SERVER says where things stand:
//   • removed operator, and this account may approve → the handover form (a reason is required);
//   • legacy (operator never recorded), may approve   → the legacy handover form — synced as "operator unknown";
//   • either of those, and this account may not       → "recovery required": kept here, an owner or manager must
//                                                        approve on this device;
//   • operator still active / suspended               → kept for that operator's next session on this device;
//   • not provably part of this workspace / offline    → kept, nothing offered.
// Nothing on this panel ever deletes a scan or changes who scanned it.

import { useEffect, useState } from 'react'
import type { RecoveryGroup } from '@/lib/checkin/offlineSync'
import type { RecoveryStanding } from '@/lib/checkin/useOfflineCheckin'
import { HANDOVER_REASON_MIN, HANDOVER_REASON_MAX } from '@/lib/checkin/handoverRules'

const HANDOVER_ERROR_COPY: Record<string, string> = {
  HANDOVER_NOT_PERMITTED: 'Only the event owner or a manager can approve a handover.',
  REASON_REQUIRED:        'Give a reason for the handover.',
  OPERATOR_NOT_REMOVED:   'This operator still has access — they can sign in on this device to sync their own scans.',
  OPERATOR_NOT_FOUND:     'This operator cannot be shown to have belonged to this workspace.',
  EVENT_NOT_ASSIGNED:     'You are not assigned to this event.',
  NETWORK_ERROR:          'Network error — nothing was changed. Try again when online.',
  SIGNED_OUT:             'Sign in again to approve.',
}

interface Props {
  groups:  RecoveryGroup[]
  online:  boolean
  check:   (eventSlug: string, operatorUid: string | null) => Promise<RecoveryStanding | null>
  approve: (g: RecoveryGroup, reason: string) => Promise<{ ok: true; stamped: number } | { ok: false; error: string }>
}

function GroupRow({ group, online, check, approve }: { group: RecoveryGroup } & Omit<Props, 'groups'>) {
  const [standing, setStanding] = useState<RecoveryStanding | null | 'loading'>('loading')
  const [reason,   setReason]   = useState('')
  const [busy,     setBusy]     = useState(false)
  const [error,    setError]    = useState<string | null>(null)
  // Strings, not the group object: the group is rebuilt on every queue refresh and must not re-query the server.
  const slug = group.eventSlug
  const op   = group.operatorUid

  useEffect(() => {
    let live = true
    if (!online) { queueMicrotask(() => { if (live) setStanding(null) }); return () => { live = false } }
    check(slug, op).then(s => { if (live) setStanding(s) }).catch(() => { if (live) setStanding(null) })
    return () => { live = false }
  }, [slug, op, online, check])

  const n      = group.ids.length
  const scans  = `${n} ${n === 1 ? 'scan' : 'scans'}`
  const name   = (standing && standing !== 'loading' ? standing.name : null) ?? group.operatorName ?? 'another operator'
  const event  = group.eventName ?? group.eventSlug
  const formId = `ho-${op ?? 'legacy'}-${slug}`
  const testId = `recovery-${group.legacy ? 'legacy' : 'operator'}-${slug}`

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (reason.trim().length < HANDOVER_REASON_MIN) { setError(HANDOVER_ERROR_COPY.REASON_REQUIRED); return }
    setBusy(true); setError(null)
    const r = await approve(group, reason.trim())
    setBusy(false)
    if (!r.ok) setError(HANDOVER_ERROR_COPY[r.error] ?? 'The handover could not be approved. Nothing was changed.')
  }

  const form = (
    <form onSubmit={submit} className="mt-2 flex flex-wrap items-center gap-2">
      <label htmlFor={formId} className="sr-only">Reason for the handover</label>
      <input
        id={formId} data-testid={`${testId}-reason`}
        value={reason} maxLength={HANDOVER_REASON_MAX}
        onChange={e => { setReason(e.target.value); setError(null) }}
        placeholder={group.legacy ? 'Reason (e.g. scans left on this device by an older version)' : 'Reason (e.g. operator left before syncing)'}
        className="min-w-0 flex-1 rounded-lg border border-border bg-card px-3 py-1.5 text-fs-sm outline-none focus:border-primary focus-visible:ring-2 focus-visible:ring-primary"
      />
      <button
        type="submit" disabled={busy || !online} data-testid={`${testId}-approve`}
        className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-fs-2xs font-semibold disabled:opacity-50"
      >
        {busy ? 'Approving…' : 'Approve handover & sync'}
      </button>
    </form>
  )

  if (standing === 'loading') {
    return <li data-testid={testId} data-state="checking" className="border-t border-border/60 pt-2 text-muted-foreground">{scans} · {event} — checking…</li>
  }

  // ── RD-CHECKIN-RELEASE A · an older build's scans, operator never recorded ─────
  if (group.legacy) {
    const canApprove = standing?.standing === 'legacy' && standing.canApprove
    return (
      <li data-testid={testId} data-state={canApprove ? 'legacy-approvable' : 'legacy-recovery-required'} className="border-t border-border/60 pt-2">
        <p className="font-medium text-foreground">Legacy recovery required — {scans} · {event}</p>
        <p className="text-fs-2xs text-muted-foreground">
          These admissions were queued by an older version of the check-in app, which did not record who scanned
          them. They are kept on this device and are not synced under anyone&rsquo;s name.
          {canApprove
            ? ' Approving syncs them with the operator recorded as unknown; you are recorded as the one who synced them.'
            : ' An event owner or manager must sign in here and approve their handover.'}
        </p>
        {canApprove && form}
        {error && <p role="alert" className="mt-1 text-fs-2xs text-destructive">{error}</p>}
      </li>
    )
  }

  if (standing?.standing === 'removed' && standing.canApprove) {
    return (
      <li data-testid={testId} data-state="removed-approvable" className="border-t border-border/60 pt-2">
        <p className="text-foreground">
          <span className="font-medium">{scans}</span> recorded by <span className="font-medium">{name}</span>
          {' '}(removed from this workspace) · {event}
        </p>
        <p className="text-fs-2xs text-muted-foreground">
          Approve a handover to sync them under your account. They stay recorded as admitted by {name}; you are
          recorded as the one who synced them.
        </p>
        {form}
        {error && <p role="alert" className="mt-1 text-fs-2xs text-destructive">{error}</p>}
      </li>
    )
  }

  if (standing?.standing === 'removed') {
    return (
      <li data-testid={testId} data-state="removed-recovery-required" className="border-t border-border/60 pt-2">
        <p className="font-medium text-foreground">Recovery required — {scans} by {name} · {event}</p>
        <p className="text-fs-2xs text-muted-foreground">
          This operator was removed before these admissions synced. They are kept on this device.
          An event owner or manager must sign in here and approve their handover.
        </p>
      </li>
    )
  }

  const kept = standing?.standing === 'active' || standing?.standing === 'suspended' || standing?.standing === 'owner'
  return (
    <li data-testid={testId} data-state={kept ? 'kept-for-operator' : 'kept-unverified'} className="border-t border-border/60 pt-2 text-muted-foreground">
      {scans} recorded by {name} · {event}.{' '}
      {kept
        ? 'They are kept and will sync when that operator signs in on this device.'
        : 'They are kept on this device. Their operator cannot be verified as part of this workspace, so no handover is offered.'}
    </li>
  )
}

export default function OfflineRecoveryPanel({ groups, online, check, approve }: Props) {
  if (groups.length === 0) return null
  const total = groups.reduce((s, g) => s + g.ids.length, 0)
  return (
    <section data-testid="offline-recovery" aria-label="Queued scans from other operators" className="rounded-xl border border-border bg-card px-4 py-3 text-fs-sm">
      <p className="font-semibold text-foreground">
        {total} queued {total === 1 ? 'scan' : 'scans'} on this device cannot be synced under your account
      </p>
      <ul className="mt-2 flex flex-col gap-2">
        {groups.map(g => (
          <GroupRow key={`${g.operatorUid ?? 'legacy'}|${g.eventSlug}`} group={g} online={online} check={check} approve={approve} />
        ))}
      </ul>
    </section>
  )
}
