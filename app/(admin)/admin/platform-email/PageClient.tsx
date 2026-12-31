'use client'

// RD-NOTIFY-ADMIN-02 — Super Admin: PLATFORM (admin) notification email, newest first. READ-ONLY.
//
// The super_admins outbox notices, the critical operations alert and the new-organizer notice have no event, so they are
// not in Email Recovery (event-wise by design). Here each one shows whether the provider ACCEPTED it, what SES later
// reported (delivered / bounced / complaint), and the diagnosis. Nothing on this page sends, retries or writes.

import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Inbox, Loader2 } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { AdminToolbar, StatusPill, ErrorBanner, TableFrame, THead, Th, TBody, Tr, Td, type PillTone } from '@/components/admin'
import type { FailureDiagnosis } from '@/lib/email-recovery/classify'
import type { PlatformEmailRecord, PlatformEmailStatus } from '@/lib/notifications/platformEmailDelivery'

type Row = PlatformEmailRecord & { diagnosis: FailureDiagnosis | null }
interface PageData {
  rows: Row[]
  nextCursor: string | null
  recipient: { domain: string; onPlatformDomain: boolean }
  feedbackConfigured: boolean
}

const STATUS: Record<PlatformEmailStatus, { label: string; tone: PillTone }> = {
  accepted:     { label: 'Accepted — not yet confirmed', tone: 'info' },
  delivered:    { label: 'Delivered', tone: 'success' },
  rejected:     { label: 'Rejected — not sent', tone: 'danger' },
  suppressed:   { label: 'Suppressed — not sent', tone: 'warning' },
  unknown:      { label: 'Delivery unknown', tone: 'neutral' },
  bounced:      { label: 'Bounced', tone: 'danger' },
  soft_bounced: { label: 'Temporary bounce', tone: 'warning' },
  complained:   { label: 'Complaint', tone: 'danger' },
}
const KIND_LABEL: Record<string, string> = {
  ops_critical_alert: 'Critical operations alert', organizer_registered: 'New organizer registered',
  event_review: 'Event review', payout_profile: 'Payout profile', service_request: 'Service request',
  settlement_request: 'Payout request', refund_attention: 'Refund attention', feature_request: 'Feature request',
  support_ticket: 'Support ticket', whatsapp_template: 'WhatsApp template', certificate_replacement: 'Certificate replacement',
  service_purchase: 'Service purchase', super_admin_notice: 'Admin notice',
}
const kindLabel = (k: string) => KIND_LABEL[k] ?? (k || 'Admin notice')
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')

async function load(cursor: string | null): Promise<PageData> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  const res = await fetch(`/api/admin/platform-email${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, {
    cache: 'no-store', headers: { authorization: `Bearer ${await u.getIdToken()}` },
  })
  if (res.status === 403) throw new Error('Platform email is available to Super Admins only.')
  if (!res.ok) throw new Error('Could not load platform email.')
  return res.json() as Promise<PageData>
}

export default function AdminPlatformEmailPage() {
  const [data, setData] = useState<PageData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [more, setMore] = useState(false)
  const [open, setOpen] = useState<string | null>(null)

  const first = useCallback(async () => {
    setError(null)
    try { setData(await load(null)) } catch (e) { setError(e instanceof Error ? e.message : 'Could not load platform email.') }
  }, [])
  useEffect(() => {
    const off = auth.onAuthStateChanged(u => { if (u) void first() })
    return () => off()
  }, [first])

  const loadMore = async () => {
    if (!data?.nextCursor) return
    setMore(true)
    try {
      const next = await load(data.nextCursor)
      setData({ ...next, rows: [...data.rows, ...next.rows] })
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load more.') } finally { setMore(false) }
  }

  return (
    <div className="space-y-5">
      <AdminToolbar icon={Inbox} title="Platform Email" description="Admin notification emails: accepted, delivered, bounced — and why. Read-only." />
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {!data && !error && <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Loading…</p>}
      {data && (
        <>
          {!data.recipient.onPlatformDomain && (
            <ErrorBanner>The admin alert address is not on a RegisterDesk mail domain, so admin alert email is refused until it is corrected in code.</ErrorBanner>
          )}
          {!data.feedbackConfigured && (
            <div role="status" className="rounded-xl border border-amber-300/60 bg-amber-50 px-4 py-3 text-[13px] text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
              Amazon SES bounce / complaint feedback is not configured, so an <strong>accepted</strong> email can never be confirmed as
              delivered or bounced here. Accepted is not delivered.
            </div>
          )}
          <p className="text-[12.5px] text-muted-foreground">Recipient: the admin alert inbox on <span className="font-medium text-foreground">{data.recipient.domain || '—'}</span>.</p>
          {data.rows.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-[13px] text-muted-foreground">No platform email recorded yet.</p>
          ) : (
            <TableFrame minWidth="min-w-[900px]">
              <THead><Th>Last attempt</Th><Th>Notification</Th><Th>Recipient</Th><Th>Status</Th><Th>Attempts</Th><Th><span className="sr-only">Details</span></Th></THead>
              <TBody>
                {data.rows.map(r => {
                  const expanded = open === r.id
                  const s = STATUS[r.status] ?? STATUS.unknown
                  return (
                    <RowView key={r.id} r={r} s={s} expanded={expanded} onToggle={() => setOpen(expanded ? null : r.id)} />
                  )
                })}
              </TBody>
            </TableFrame>
          )}
          {data.nextCursor && (
            <button type="button" onClick={() => void loadMore()} disabled={more} className="rounded-lg border border-border px-3 py-1.5 text-[13px] font-semibold text-foreground disabled:opacity-60">
              {more ? 'Loading…' : 'Load older'}
            </button>
          )}
        </>
      )}
    </div>
  )
}

function RowView({ r, s, expanded, onToggle }: { r: Row; s: { label: string; tone: PillTone }; expanded: boolean; onToggle: () => void }) {
  const d = r.diagnosis
  return (
    <>
      <Tr>
        <Td className="whitespace-nowrap text-[12px] text-muted-foreground">{fmt(r.lastAttemptAt)}</Td>
        <Td>
          <div className="text-[13px] font-medium text-foreground">{kindLabel(r.kind)}</div>
          <div className="max-w-[360px] truncate text-[12px] text-muted-foreground" title={r.subject}>{r.subject}</div>
        </Td>
        <Td className="text-[12.5px] text-muted-foreground">{r.recipientKey || '—'} · {r.recipientDomain || '—'}</Td>
        <Td>
          <StatusPill tone={s.tone}>{s.label}</StatusPill>
          {d && <div className="mt-0.5 text-[11.5px] text-muted-foreground">{d.categoryLabel}</div>}
        </Td>
        <Td className="text-[12.5px]">{r.attempts}</Td>
        <Td className="whitespace-nowrap text-right">
          <button type="button" onClick={onToggle} aria-expanded={expanded} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[12.5px] font-semibold text-muted-foreground hover:bg-muted">
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />} Details
          </button>
        </Td>
      </Tr>
      {expanded && (
        <tr className="bg-muted/30">
          <td colSpan={6} className="px-4 py-4">
            <dl className="grid gap-x-6 gap-y-2 text-[12.5px] sm:grid-cols-2">
              <Fact label="Provider accepted">{fmt(r.acceptedAt)}</Fact>
              <Fact label="Delivered">{fmt(r.deliveredAt)}</Fact>
              <Fact label="Provider event">{r.providerEvent ? `${r.providerEvent.kind}${r.providerEvent.bounceType ? ` · ${r.providerEvent.bounceType}` : ''}${r.providerEvent.bounceSubType ? ` · ${r.providerEvent.bounceSubType}` : ''}` : 'None received'}</Fact>
              <Fact label="Event time">{fmt(r.providerEventAt)}</Fact>
              <Fact label="SES Message-ID"><span className="break-all font-mono text-[11.5px]">{r.providerMessageId ?? '—'}</span></Fact>
              <Fact label="First attempt">{fmt(r.firstAttemptAt)}</Fact>
              {d && <Fact label="Diagnosis">{d.categoryLabel} — {d.explanation}</Fact>}
              {d && <Fact label="Provider diagnostic"><span className="break-words">{d.diagnostic}</span></Fact>}
              {!d && r.status === 'accepted' && <Fact label="Diagnosis">The provider accepted this email. No delivery or bounce report has been received for it yet.</Fact>}
            </dl>
          </td>
        </tr>
      )}
    </>
  )
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="text-foreground">{children}</dd>
    </div>
  )
}
