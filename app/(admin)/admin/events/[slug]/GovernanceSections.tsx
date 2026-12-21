'use client'

// RD-E360-P5 · the Governance tab's new sections. Display + existing admin routes only; every decision is the server's.
//
//   ReviewDecisions        the review's recent decisions (from …/governance)
//   LicenceComplianceCard  licence, validity, capacity and the recorded compliance facts (…/governance + the Overview)
//   ServiceRestrictionsCard five independent switches (POST …/service-restrictions, reason required)
//   HistoryCard            the merged history, fetched only when opened, one page at a time (…/timeline)

import { useState } from 'react'
import { Ban, CheckCircle2, KeyRound, Loader2, ScrollText, ShieldAlert } from 'lucide-react'
import { StatusPill, type PillTone } from '@/components/admin'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { cn } from '@/lib/utils/cn'
import { SERVICE_RESTRICTION_EFFECT, SERVICE_RESTRICTION_LABEL, type RestrictableService } from '@/lib/events/serviceRestrictions'
import { REASON_MAX, REASON_MIN } from '@/lib/admin/financialReason'
import type { Event360Governance, Event360Overview, Event360Timeline, Event360TimelineEntry, ServiceUsage } from '@/lib/admin/event360Types'
import { btnOutline, Card, CenterSpin, Empty, LoadError, num, Row } from './ui'

const fmtDate = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
const words = (s: string): string => s.replace(/[._]/g, ' ')
/** A recorded name, else a short form of the id; never invented. */
const person = (name: string | null | undefined, uid: string | null): string | null =>
  name ?? (uid ? `${uid.slice(0, 10)}…` : null)

type Token = () => Promise<string>
async function errorOf(res: Response): Promise<string> {
  const b = await res.json().catch(() => null) as { error?: string } | null
  return b?.error ?? `Request failed (${res.status})`
}

// ─── Review decisions ─────────────────────────────────────────────────────────

export function ReviewDecisions({ review }: { review: Event360Governance['review'] }) {
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <dl className="grid gap-1.5 text-[13px] sm:grid-cols-2 sm:gap-x-6">
        <Row label="Publication" value={review.lifecycleStatus ? words(review.lifecycleStatus) : '—'} />
        <Row label="Submitted" value={fmtDate(review.submittedAt)} />
        <Row label="Resubmissions" value={num(review.resubmissionCount)} />
      </dl>
      <h3 className="pt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Recent decisions</h3>
      {review.decisions.length === 0 ? <Empty>No review decision is recorded for this event.</Empty> : (
        <ol className="space-y-1.5">
          {review.decisions.map(d => (
            <li key={d.id} className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-[12.5px]">
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <span className="font-medium capitalize text-foreground">{words(d.action)}</span>
                <span className="text-[11px] text-muted-foreground">{fmtDate(d.at)}</span>
              </div>
              {(d.text || d.category) && <p className="mt-0.5 break-words text-muted-foreground">{[d.category, d.text].filter(Boolean).join(' — ')}</p>}
              {d.notes && <p className="mt-0.5 break-words text-muted-foreground">Internal note: {d.notes}</p>}
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {d.actorRole === 'system' ? 'System' : `${d.actorRole === 'organizer' ? 'Organizer' : 'Admin'}: ${person(d.actorName, d.actor) ?? 'not recorded'}`}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

// ─── Licence and compliance ───────────────────────────────────────────────────

const PAYOUT_LABEL = { verified: 'Verified', unverified: 'Not verified', missing: 'Not set up' } as const

export function LicenceComplianceCard({ gov, o, failed, onRetry }: { gov: Event360Governance | null; o: Event360Overview; failed: boolean; onRetry: () => void }) {
  const row = gov?.license?.row ?? null
  const c = gov?.compliance
  const validity = o.licenseUnavailable ? 'Unavailable' : !o.license ? '—'
    : o.license.consumed ? 'Used by this event (no longer expires)'
    : o.license.expiresAt ? `Unused licence expires ${fmtDate(o.license.expiresAt)}` : 'No expiry set'
  return (
    <Card title="Licence and compliance" icon={KeyRound}>
      {gov === null ? (failed ? <div className="p-4"><Empty>The licence and compliance details could not be loaded. Use Retry at the top of this tab.</Empty></div> : <CenterSpin />) : (
        <div className="grid gap-5 p-4 text-[13px] lg:grid-cols-2">
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Licence</h3>
            {gov.licenseUnavailable ? <LoadError onRetry={onRetry}>Unavailable — the licence could not be read.</LoadError>
              : !row ? <Empty>This event has no licence record.</Empty> : (
                <dl className="space-y-1.5">
                  <Row label="Status" value={words(row.displayStatus)} />
                  <Row label="Type" value={[row.tierName, row.complimentary ? 'complimentary' : null, row.source === 'admin' ? 'granted by admin' : 'self-serve'].filter(Boolean).join(' · ')} />
                  <Row label="Payment" value={words(row.paymentStatus)} />
                  <Row label="Purchased" value={fmtDate(row.purchaseDate)} />
                  <Row label="Validity" value={validity} />
                  <Row label="Registration capacity" value={row.registrationLimit === null ? 'Unlimited' : num(row.registrationLimit)} />
                  <Row label="Registrations used" value={num(row.used)} />
                </dl>
              )}
          </div>
          <div className="space-y-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Compliance on record</h3>
            <dl className="space-y-1.5">
              <Row label="Publish Agreement" value={c?.agreementAccepted ? `Accepted${c.agreementVersion ? ` · version ${c.agreementVersion}` : ''}` : 'No complete acceptance on record'} />
              <Row label="Accepted on" value={fmtDate(c?.agreementAt ?? null)} />
              <Row label="Organizer account" value={c?.organizerAccount ? words(c.organizerAccount) : 'Unavailable'} />
              <Row label="Organizer email" value={c?.organizerEmail ? words(c.organizerEmail) : 'Unavailable'} />
              <Row label="Payout profile" value={c?.payoutProfile ? PAYOUT_LABEL[c.payoutProfile] : 'Unavailable'} />
            </dl>
            <p className="text-[12px] text-muted-foreground">These are recorded facts only. Earlier licence changes are in the history below.</p>
          </div>
        </div>
      )}
    </Card>
  )
}

// ─── Service restrictions ─────────────────────────────────────────────────────

const USAGE_KEY: Partial<Record<RestrictableService, ServiceUsage['key']>> =
  { registrations: 'registrations', whatsapp: 'whatsapp', certificates: 'certificates', media: 'media' }

/** The service's ordinary state, apart from any restriction. */
function ordinaryState(s: RestrictableService, o: Event360Overview): string {
  if (s === 'email') return `Sent through ${o.emailProvider === 'resend' ? 'Resend' : 'Amazon SES'}.`
  const u = o.services.find(x => x.key === USAGE_KEY[s])
  if (!u || u.state === 'unavailable') return u?.note ?? 'Allowance could not be read.'
  if (u.state === 'not_purchased') return 'No allowance was bought.'
  if (u.allocated === null) return `${num(u.consumed ?? 0)} used, no limit.`
  return `${num(u.consumed ?? 0)} of ${num(u.allocated)} used${u.state === 'exhausted' ? ' — allowance used up' : u.state === 'low' ? ' — almost used up' : ''}.`
}

export function ServiceRestrictionsCard({ slug, gov, o, failed, onRetry, getToken, onChanged }: {
  slug: string; failed: boolean; onRetry: () => void; gov: Event360Governance | null; o: Event360Overview; getToken: Token; onChanged: () => void
}) {
  const { prompt } = useConfirm()
  const [busy, setBusy] = useState<RestrictableService | null>(null)
  const [err, setErr] = useState<string | null>(null)

  async function change(service: RestrictableService, restricted: boolean) {
    const label = SERVICE_RESTRICTION_LABEL[service], effect = SERVICE_RESTRICTION_EFFECT[service]
    const reason = (await prompt({
      title: restricted ? `Restrict ${label} for this event` : `Allow ${label} again`,
      message: restricted
        ? `Stops: ${effect.stops}\n\nKeeps working: ${effect.keeps}\n\nReason (${REASON_MIN}–${REASON_MAX} characters):`
        : `The service goes back to its normal rules. Nothing missed meanwhile is sent or created automatically.\n\nReason (${REASON_MIN}–${REASON_MAX} characters):`,
      tone: restricted ? 'danger' : undefined, required: true, multiline: true,
      confirmLabel: restricted ? 'Restrict' : 'Allow again',
    }))?.trim()
    if (!reason) return
    if (reason.length < REASON_MIN || reason.length > REASON_MAX) { setErr(`Give a reason of ${REASON_MIN}–${REASON_MAX} characters.`); return }
    setBusy(service); setErr(null)
    try {
      const res = await fetch(`/api/admin/events/${slug}/service-restrictions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await getToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ service, restricted, reason }),
      })
      if (!res.ok) throw new Error(await errorOf(res))
      onChanged()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not change the restriction')
    } finally { setBusy(null) }
  }

  return (
    <Card title="Service restrictions" icon={ShieldAlert}>
      <div className="space-y-3 p-4">
        <p className="text-[12.5px] text-muted-foreground">
          Stop one service for this event only. Each switch is separate. The organizer&rsquo;s settings, purchased
          allowances and platform switches do not change.
        </p>
        {err && <p role="alert" className="text-[12.5px] font-medium text-red-600">{err}</p>}
        {gov === null ? (failed ? <Empty>The restrictions could not be loaded, so they cannot be changed here. Use Retry at the top of this tab.</Empty> : <CenterSpin />)
          : gov.restrictions === null ? <LoadError onRetry={onRetry}>The restrictions could not be read.</LoadError> : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {gov.restrictions.map(r => {
              const label = SERVICE_RESTRICTION_LABEL[r.service]
              return (
                <li key={r.service} className="flex flex-col gap-2 p-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                  <div className="min-w-0 space-y-1 text-[12.5px] text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium text-foreground">{label}</span>
                      <StatusPill tone={r.restricted ? 'danger' : 'success'}>{r.restricted ? 'Restricted by admin' : 'No restriction'}</StatusPill>
                    </div>
                    {r.restricted && <p>Stopped: {SERVICE_RESTRICTION_EFFECT[r.service].stops}</p>}
                    {r.reason && <p className="break-words">{r.restricted ? 'Reason' : 'Last reason'}: {r.reason}</p>}
                    {r.updatedAt && <p>Changed {fmtDate(r.updatedAt)} by {person(r.updatedByName, r.updatedBy) ?? 'not recorded'}</p>}
                    <p>Normal state: {ordinaryState(r.service, o)}</p>
                  </div>
                  <button type="button" disabled={busy !== null} onClick={() => void change(r.service, !r.restricted)}
                    aria-label={`${r.restricted ? 'Allow' : 'Restrict'} ${label}`}
                    className={cn(btnOutline, 'shrink-0 self-start')}>
                    {busy === r.service ? <Loader2 className="size-3.5 animate-spin" /> : r.restricted ? <CheckCircle2 className="size-3.5" /> : <Ban className="size-3.5" />}
                    {r.restricted ? 'Allow again' : 'Restrict'}
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </Card>
  )
}

// ─── History ──────────────────────────────────────────────────────────────────

const TONE: Record<Event360TimelineEntry['source'], PillTone> = {
  lifecycle: 'neutral', audit: 'info', license: 'accent', governance: 'warning', moderation: 'danger', review: 'success',
}

/** Remounted (by key) after a change, so an open history never shows a stale first page. */
export function HistoryCard({ slug, getToken, startOpen, onOpen }: { slug: string; getToken: Token; startOpen: boolean; onOpen: () => void }) {
  const [entries, setEntries] = useState<Event360TimelineEntry[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [limited, setLimited] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function load(next: string | null) {
    setBusy(true); setErr(null)
    try {
      const res = await fetch(`/api/admin/events/${slug}/timeline${next ? `?cursor=${encodeURIComponent(next)}` : ''}`, {
        headers: { authorization: `Bearer ${await getToken()}` }, cache: 'no-store',
      })
      if (!res.ok) throw new Error(await errorOf(res))
      const d = await res.json() as Event360Timeline
      setEntries(prev => (next && prev ? [...prev, ...d.entries] : d.entries))
      setCursor(d.nextCursor)
      if (d.licenceHistoryLimited) setLimited(true)
      onOpen()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'The history could not be loaded')
    } finally { setBusy(false) }
  }

  return (
    <Card title="Governance history" icon={ScrollText}>
      <div className="space-y-3 p-4">
        {err && <p role="alert" className="text-[12.5px] font-medium text-red-600">{err}</p>}
        {entries === null ? (
          <div className="space-y-2">
            <Empty>{startOpen
              ? 'Something changed since the history was opened. Show it again to see the latest entries.'
              : 'Reviews, moderation, licence actions, restrictions and other admin actions, newest first.'}</Empty>
            <button type="button" className={btnOutline} disabled={busy} onClick={() => void load(null)}>
              {busy ? <Loader2 className="size-3.5 animate-spin" /> : <ScrollText className="size-3.5" />}Show history
            </button>
          </div>
        ) : (
          <>
            {entries.length === 0 ? <Empty>{cursor ? 'Nothing to show on this page.' : 'No history is recorded for this event.'}</Empty> : (
              <ol className="space-y-2">
                {entries.map(t => (
                  <li key={t.id} className="rounded-lg border border-border bg-muted/30 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="inline-flex min-w-0 flex-wrap items-center gap-2">
                        <StatusPill tone={TONE[t.source]}>{t.source}</StatusPill>
                        <span className="text-[13px] font-medium capitalize text-foreground">{words(t.action)}</span>
                      </span>
                      <span className="text-[11px] text-muted-foreground">{fmtDate(t.at)}</span>
                    </div>
                    {t.detail && <p className="mt-0.5 break-words text-[12.5px] text-muted-foreground">{t.detail}</p>}
                    {t.actor && <p className="mt-0.5 text-[11px] text-muted-foreground">By {person(t.actorName, t.actor)}</p>}
                  </li>
                ))}
              </ol>
            )}
            {limited && <p className="text-[12px] text-muted-foreground">Only 200 licence-history records are included.</p>}
            {cursor
              ? <button type="button" className={btnOutline} disabled={busy} onClick={() => void load(cursor)}>{busy && <Loader2 className="size-3.5 animate-spin" />}Load more</button>
              : entries.length > 0 && <p className="text-[12px] text-muted-foreground">End of the recorded history. Actions that were never recorded are not shown.</p>}
          </>
        )}
      </div>
    </Card>
  )
}
