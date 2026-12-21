'use client'

// RD-E360-P3 · Event 360 → Attendees. One event's attendee directory, the attendee drawer, the audited reveal and
// the audited export. Lazy: nothing loads until the tab opens; nothing polls — a page loads when the filters, the
// search (debounced) or "Load more" ask for it, and the drawer loads when a row is opened.
//
// Privacy: every value shown here arrives MASKED from the server. Unmasked contact data exists in this component
// only after a reveal the server has already audited, only for the open drawer, and is dropped when it closes.

import { useEffect, useRef, useState } from 'react'
import {
  Users, UserCheck, Clock, Ban, Search, Download, Eye, X, Ticket, CreditCard, MessageSquare, ScanLine,
  Award, FileText, ClipboardList, ShieldCheck, Lock,
} from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import { StatusPill, TableFrame, THead, Th, TBody, Tr, Td, TableStateRow, LoadMoreButton, ErrorBanner, type PillTone } from '@/components/admin'
import { Dialog } from '@/components/ui/Dialog'
import type { AttendeeRow } from '@/lib/admin/attendeePrivacy'
import { checkReason, REGISTRATION_STATUSES, PAYMENT_FILTERS, REFUND_FILTERS, REVEAL_REASON_MIN, REVEAL_REASON_MAX } from '@/lib/admin/attendeePrivacy'
import type { AttendeeDetail, DirectoryCounts, DirectoryPage, RevealedContact } from '@/lib/admin/event360Attendees'
import { rupees, num, btnOutline, CenterSpin, Empty, Kpi, Card, Row, LoadError } from './ui'

// ─── Data ─────────────────────────────────────────────────────────────────────────────────────

export async function token(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

async function call<T>(url: string, init?: RequestInit): Promise<{ data: T | null; error: string | null; status: number }> {
  try {
    const res = await fetch(url, { ...init, headers: { ...(init?.headers ?? {}), authorization: `Bearer ${await token()}` }, cache: 'no-store' })
    const body = await res.json().catch(() => null) as (T & { error?: string }) | null
    if (!res.ok || !body) return { data: null, error: body?.error ?? `Request failed (${res.status})`, status: res.status }
    return { data: body, error: null, status: res.status }
  } catch {
    return { data: null, error: 'Network error — please try again.', status: 0 }
  }
}

type Filters = { status: string; payment: string; refund: string; passId: string; checkin: string; q: string; limit: number }
export const NO_ATTENDEE_FILTERS: Filters = { status: '', payment: '', refund: '', passId: '', checkin: '', q: '', limit: 25 }
type ListBody = DirectoryPage & { counts: DirectoryCounts | null; passes: { id: string; name: string }[] }

type ListMeta = Pick<ListBody, 'nextCursor' | 'scanCapped' | 'mode' | 'search'>
const metaOf = (b: ListBody): ListMeta => ({ nextCursor: b.nextCursor, scanCapped: b.scanCapped, mode: b.mode, search: b.search })

function query(f: Filters): string {
  const p = new URLSearchParams()
  for (const k of ['status', 'payment', 'refund', 'passId', 'checkin'] as const) if (f[k]) p.set(k, f[k])
  if (f.q.trim().length >= 2) p.set('q', f.q.trim())
  p.set('limit', String(f.limit))
  return p.toString()
}

// ─── Labels ───────────────────────────────────────────────────────────────────────────────────

const LABEL: Record<string, string> = {
  confirmed: 'Confirmed', pending: 'Pending', cancelled: 'Cancelled', rejected: 'Rejected', waitlisted: 'Waitlisted',
  paid: 'Paid', not_required: 'Free', refund_pending: 'Refund pending', refunded: 'Refunded',
}
const label = (v: string | null | undefined) => (v ? LABEL[v] ?? v.replace(/_/g, ' ') : '—')
const tone = (v: string | null | undefined): PillTone =>
  v === 'confirmed' || v === 'paid' || v === 'sent' || v === 'delivered' || v === 'read' || v === 'issued' || v === 'generated' ? 'success'
  : v === 'pending' || v === 'refund_pending' || v === 'queued' || v === 'waitlisted' ? 'warning'
  : v === 'cancelled' || v === 'rejected' || v === 'failed' || v === 'revoked' ? 'danger'
  : v === 'refunded' ? 'info' : 'neutral'
const when = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—')
export const selectCls = 'h-9 rounded-md border border-border bg-card px-2.5 text-[13px] text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30'

// ─── Directory ────────────────────────────────────────────────────────────────────────────────

export function AttendeesWorkspace({ slug, eventName }: { slug: string; eventName: string }) {
  const [f, setF] = useState<Filters>(NO_ATTENDEE_FILTERS)
  const [q, setQ] = useState('')
  // The loaded list and the filters it was asked with: it is shown and extended only while those filters are selected.
  const [list, setList] = useState<{ key: string; rows: AttendeeRow[]; meta: ListMeta | null; error: string | null; moreError: string | null } | null>(null)
  const [moreFor, setMoreFor] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [counts, setCounts] = useState<DirectoryCounts | null>(null)
  const [passes, setPasses] = useState<{ id: string; name: string }[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const key = `/api/admin/events/${encodeURIComponent(slug)}/attendees?${query(f)}`

  // Search is debounced: one request after typing stops, never one per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setF(x => (x.q === q ? x : { ...x, q })), 400)
    return () => clearTimeout(t)
  }, [q])

  useEffect(() => {
    let alive = true
    void call<ListBody>(key).then(r => {
      if (!alive) return
      if (!r.data) { setList({ key, rows: [], meta: null, error: r.error, moreError: null }); return }
      setList({ key, rows: r.data.rows, meta: metaOf(r.data), error: null, moreError: null })
      if (r.data.counts) setCounts(r.data.counts)
      setPasses(r.data.passes)
    })
    return () => { alive = false }
  }, [key, attempt])

  const mine = list?.key === key ? list : null
  const rows = mine?.rows ?? [], meta = mine?.meta ?? null, loading = !mine, more = moreFor === key

  const loadMore = async () => {
    const cursor = meta?.nextCursor
    if (!cursor || more) return
    setMoreFor(key)
    const r = await call<ListBody>(`${key}&cursor=${encodeURIComponent(cursor)}`)
    setMoreFor(x => (x === key ? null : x))
    setList(x => (x?.key !== key || x.meta?.nextCursor !== cursor ? x      // the filters changed meanwhile: these rows are not this list's
      : r.data ? { key, rows: [...x.rows, ...r.data.rows], meta: metaOf(r.data), error: null, moreError: null }
      : { ...x, moreError: r.error }))
  }
  const retry = () => { setList(null); setAttempt(n => n + 1) }

  const set = (k: keyof Filters, v: string) => setF(x => {
    const n = { ...x, [k]: k === 'limit' ? Number(v) : v } as Filters
    // Payment and refund status are the same field: choosing one clears the other.
    if (k === 'payment' && v) n.refund = ''
    if (k === 'refund' && v) n.payment = ''
    return n
  })
  const filtered = !!(f.status || f.payment || f.refund || f.passId || f.checkin || f.q)
  const c = counts
  const fig = (n: number | null | undefined) => (typeof n === 'number' ? num(n) : '—')

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 [&>*]:min-w-0">
        <Kpi icon={Users} label="Confirmed" value={fig(c?.confirmed)} />
        <Kpi icon={UserCheck} label="Checked in" value={fig(c?.checkedIn)} />
        <Kpi icon={Clock} label="Pending approval" value={fig(c?.pending)} />
        <Kpi icon={Ban} label="Cancelled / rejected" value={c?.complete ? fig((c.cancelled ?? 0) + (c.rejected ?? 0)) : '—'} />
      </div>
      {c && !c.complete && <p className="text-[12px] text-muted-foreground">Some totals are not shown — this event&apos;s registration counters predate the complete figures. Counts are never computed by reading every registration.</p>}

      <Card title="Attendee directory" icon={ClipboardList}>
        <div className="space-y-3 border-b border-border px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <label className="relative min-w-[220px] flex-1">
              <span className="sr-only">Search attendees</span>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <input value={q} onChange={e => setQ(e.target.value)} maxLength={120} placeholder="Name, email, phone, ticket code or bib"
                className="h-9 w-full rounded-md border border-border bg-card pl-8 pr-3 text-[13px] focus:outline-none focus:ring-2 focus:ring-primary/30" />
            </label>
            <button type="button" className={btnOutline} onClick={() => setExporting(true)}><Download className="size-3.5" aria-hidden />Export</button>
          </div>
          <div className="flex flex-wrap gap-2">
            <select aria-label="Registration status" className={selectCls} value={f.status} onChange={e => set('status', e.target.value)}>
              <option value="">All registrations</option>
              {REGISTRATION_STATUSES.map(s => <option key={s} value={s}>{label(s)}</option>)}
            </select>
            <select aria-label="Payment status" className={selectCls} value={f.payment} onChange={e => set('payment', e.target.value)}>
              <option value="">Any payment</option>
              {PAYMENT_FILTERS.map(s => <option key={s} value={s}>{label(s)}</option>)}
            </select>
            <select aria-label="Refund status" className={selectCls} value={f.refund} onChange={e => set('refund', e.target.value)}>
              <option value="">Any refund</option>
              {REFUND_FILTERS.map(s => <option key={s} value={s}>{label(s)}</option>)}
            </select>
            <select aria-label="Pass" className={selectCls} value={f.passId} onChange={e => set('passId', e.target.value)}>
              <option value="">All passes</option>
              {passes.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
            <select aria-label="Check-in" className={selectCls} value={f.checkin} onChange={e => set('checkin', e.target.value)}>
              <option value="">Any check-in</option>
              <option value="yes">Checked in</option>
              <option value="no">Not checked in</option>
            </select>
            <select aria-label="Rows per page" className={selectCls} value={String(f.limit)} onChange={e => set('limit', e.target.value)}>
              {[25, 50, 100].map(n => <option key={n} value={n}>{n} per page</option>)}
            </select>
            {filtered && <button type="button" className={btnOutline} onClick={() => { setQ(''); setF(NO_ATTENDEE_FILTERS) }}>Clear</button>}
          </div>
          <p className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><Lock className="size-3" aria-hidden />Email, phone and ticket codes are masked. Open an attendee and give a reason to reveal them — every reveal is recorded.</p>
        </div>

        {mine?.error && <div className="px-4 pt-3"><LoadError onRetry={retry}>{mine.error}</LoadError></div>}
        <TableFrame minWidth="min-w-[860px]">
          <THead>
            <Th>Attendee</Th><Th>Contact</Th><Th>Ticket</Th><Th>Pass</Th><Th>Registration</Th><Th>Payment</Th><Th>Check-in</Th><Th>Registered</Th>
          </THead>
          <TBody>
            {loading ? <TableStateRow colSpan={8}>Loading attendees…</TableStateRow>
              : mine?.error ? <TableStateRow colSpan={8}>The attendees could not be loaded.</TableStateRow>
              : rows.length === 0 ? <TableStateRow colSpan={8}>{filtered ? 'No attendees match these filters.' : 'No registrations for this event yet.'}</TableStateRow>
              : rows.map(r => (
                <Tr key={r.registrationId} className="cursor-pointer hover:bg-muted/40" onClick={() => setOpen(r.registrationId)}>
                  <Td>
                    <button type="button" className="text-left font-medium text-foreground hover:underline" onClick={e => { e.stopPropagation(); setOpen(r.registrationId) }}>{r.name}</button>
                    {r.identifier && <p className="text-[11.5px] text-muted-foreground">#{r.identifier}</p>}
                  </Td>
                  <Td className="text-[12.5px] text-muted-foreground"><p className="font-mono">{r.email ?? '—'}</p><p className="font-mono">{r.phone ?? ''}</p></Td>
                  <Td className="font-mono text-[12.5px] text-muted-foreground">{r.ticketCode ?? '—'}</Td>
                  <Td className="text-[13px]">{r.passName ?? '—'}</Td>
                  <Td><StatusPill tone={tone(r.status)}>{label(r.status)}</StatusPill></Td>
                  <Td><StatusPill tone={tone(r.paymentStatus)}>{label(r.paymentStatus)}</StatusPill></Td>
                  <Td>{r.checkedIn ? <StatusPill tone="success">In · {when(r.checkedInAt)}</StatusPill> : <span className="text-[12.5px] text-muted-foreground">Not yet</span>}</Td>
                  <Td className="whitespace-nowrap text-[12.5px] text-muted-foreground">{when(r.registeredAt)}</Td>
                </Tr>
              ))}
          </TBody>
        </TableFrame>
        {mine?.moreError && <div className="px-4 pt-3"><LoadError onRetry={() => void loadMore()} busy={more}>The next page could not be loaded. {mine.moreError}</LoadError></div>}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[12px] text-muted-foreground">
          <span>
            {rows.length > 0 && `${num(rows.length)} shown`}
            {meta?.mode === 'search' && meta.search?.truncated && ' · search looked at the newest registrations only — refine it to look further'}
            {meta?.mode === 'search' && meta.search?.capped && ' · showing the first 50 matches'}
            {meta?.scanCapped && ' · this filter combination is checked in batches — load more to continue'}
          </span>
          {meta?.nextCursor && <LoadMoreButton onClick={() => void loadMore()} loading={more} />}
        </div>
      </Card>

      {open && <AttendeeDrawer slug={slug} registrationId={open} onClose={() => setOpen(null)} />}
      {exporting && <AttendeeExportDialog slug={slug} eventName={eventName} filters={f} onClose={() => setExporting(false)} />}
    </div>
  )
}

// ─── Drawer ───────────────────────────────────────────────────────────────────────────────────

type DetailBody = AttendeeDetail & { financial: boolean }

function AttendeeDrawer({ slug, registrationId, onClose }: { slug: string; registrationId: string; onClose: () => void }) {
  const [d, setD] = useState<DetailBody | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [revealed, setRevealed] = useState<RevealedContact | null>(null)
  const [asking, setAsking] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const panel = useRef<HTMLDivElement>(null)
  const url = `/api/admin/events/${encodeURIComponent(slug)}/attendees/${encodeURIComponent(registrationId)}`

  useEffect(() => {
    let alive = true
    void Promise.resolve().then(async () => {
      const r = await call<DetailBody>(url)
      if (!alive) return
      if (r.data) { setD(r.data); setError(null) } else setError(r.error)
    })
    return () => { alive = false }
  }, [url, attempt])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !asking) onClose() }
    window.addEventListener('keydown', onKey)
    panel.current?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, asking])

  const answerOf = (fieldId: string) => revealed?.answers.find(a => a.fieldId === fieldId)
  const docOf = (uploadId: string) => revealed?.documents.find(x => x.uploadId === uploadId)

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Attendee details">
      <button type="button" aria-label="Close" className="absolute inset-0 bg-foreground/20" onClick={onClose} />
      <div ref={panel} tabIndex={-1} className="relative flex h-full w-full max-w-2xl flex-col overflow-hidden bg-background shadow-2xl outline-none">
        <header className="flex items-start justify-between gap-3 border-b border-border bg-card px-5 py-4">
          <div className="min-w-0">
            <h2 className="truncate text-[16px] font-semibold text-foreground">{d?.row.name ?? 'Attendee'}</h2>
            {d && <div className="mt-1 flex flex-wrap gap-1.5">
              <StatusPill tone={tone(d.row.status)}>{label(d.row.status)}</StatusPill>
              <StatusPill tone={tone(d.paymentStatus)}>{label(d.paymentStatus)}</StatusPill>
              {d.row.checkedIn && <StatusPill tone="success">Checked in</StatusPill>}
            </div>}
          </div>
          <button type="button" onClick={onClose} className="rounded-md p-1.5 text-muted-foreground hover:bg-muted" aria-label="Close details"><X className="size-4" /></button>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto p-5 [&>*]:min-w-0">
          {error && <LoadError onRetry={() => { setError(null); setAttempt(n => n + 1) }}>{error}</LoadError>}
          {!d && !error && <CenterSpin />}
          {d && <>
            <Card title="Contact" icon={revealed ? Eye : Lock}>
              <Rows><Row label="Email" value={revealed?.email ?? d.row.email ?? '—'} mono />
              <Row label="Phone" value={revealed?.phone ?? d.row.phone ?? '—'} mono /></Rows>
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-3">
                {revealed
                  ? <p className="flex items-center gap-1.5 text-[12px] text-emerald-700"><ShieldCheck className="size-3.5" aria-hidden />Revealed and recorded. Hidden again when this panel closes.</p>
                  : <p className="text-[12px] text-muted-foreground">Masked. Revealing needs a reason and is recorded with your account and the time.</p>}
                {!revealed && <button type="button" className={btnOutline} onClick={() => setAsking(true)}><Eye className="size-3.5" aria-hidden />Reveal personal information</button>}
              </div>
            </Card>

            <Card title="Registration" icon={ClipboardList}>
              <Rows><Row label="Pass" value={d.row.passName ?? '—'} />
              <Row label="Registered" value={when(d.registration.registeredAt)} />
              <Row label="Source" value={label(d.registration.source)} />
              <Row label="Attendee account" value={d.registration.signedIn ? 'Signed in when registering' : 'Guest registration'} />
              {d.row.identifier && <Row label="Identifier" value={d.row.identifier} mono />}
              {d.registration.waiver && <Row label="Waiver" value={label(d.registration.waiver)} />}
              {d.registration.selectedSessions.length > 0 && <Row label="Sessions" value={d.registration.selectedSessions.join(', ')} />}
              {d.registration.company && <Row label="Company" value={d.registration.company} />}
              <Row label="Registration ID" value={d.row.registrationId} mono /></Rows>
            </Card>

            <Card title="Ticket & QR" icon={Ticket}>
              <Rows><Row label="Ticket code" value={revealed?.ticketCode ?? d.ticket.ticketCode ?? '—'} mono />
              <Row label="QR ticket" value={d.ticket.qrIssued ? `Issued ${when(d.ticket.qrGeneratedAt)}` : 'Not issued'} />
              <Row label="Ticket email" value={`${label(d.ticket.emailStatus)}${d.ticket.emailSentAt ? ` · ${when(d.ticket.emailSentAt)}` : ''}`} />
              <Row label="Ticket WhatsApp" value={`${label(d.ticket.whatsappStatus)}${d.ticket.whatsappSentAt ? ` · ${when(d.ticket.whatsappSentAt)}` : ''}${d.ticket.whatsappQrFormat ? ` · ${d.ticket.whatsappQrFormat === 'qr' ? 'QR image' : 'text code'}` : ''}`} /></Rows>
            </Card>

            <Card title="Payment & refunds" icon={CreditCard}>
              {!d.payment ? <><Rows><Row label="Payment status" value={label(d.paymentStatus)} /></Rows><p className="px-4 pb-3 text-[12px] text-muted-foreground">Amounts, gateway references and refunds are shown to a Super Admin only.</p></> : <>
                <Rows><Row label="Amount" value={rupees(d.payment.amountPaise)} />
                {(d.payment.discountPaise ?? 0) > 0 && <Row label="Discount" value={`${rupees(d.payment.discountPaise)}${d.payment.couponCode ? ` · ${d.payment.couponCode}` : ''}`} />}
                <Row label="Paid" value={when(d.payment.paidAt)} />
                <Row label="Provider" value={[d.payment.provider, d.payment.method].filter(Boolean).join(' · ') || '—'} />
                <Row label="Payment reference" value={d.payment.paymentRef ?? '—'} mono />
                {(d.payment.refundedPaise ?? 0) > 0 && <Row label="Refunded" value={`${rupees(d.payment.refundedPaise)} · ${when(d.payment.refundedAt)}`} />}</Rows>
                <MiniTable title="Payment attempts" empty="No payment attempts recorded." head={['Reference', 'Provider', 'Status', 'Amount', 'Created']}
                  rows={d.payment.intents.map(i => [i.ref, i.provider ?? '—', <StatusPill key="s" tone={tone(i.status)}>{label(i.status)}</StatusPill>, rupees(i.amountPaise), when(i.createdAt)])} />
                <MiniTable title="Refunds" empty="No refunds recorded." head={['Reference', 'Amount', 'Status', 'Origin', 'Created']}
                  rows={d.payment.refunds.map(i => [i.ref, rupees(i.amountPaise), <StatusPill key="s" tone={tone(i.status)}>{label(i.status)}</StatusPill>, label(i.origin), when(i.createdAt)])} />
                <MiniTable title="Refund requests" empty="No refund requests." head={['Reference', 'Status', 'Requested', 'Created']}
                  rows={d.payment.requests.map(i => [i.ref, <StatusPill key="s" tone={tone(i.status)}>{label(i.status)}</StatusPill>, rupees(i.requestedPaise), when(i.createdAt)])} />
              </>}
            </Card>

            <Card title="Email & WhatsApp history" icon={MessageSquare}>
              <MiniTable empty="No messages recorded for this attendee." head={['Channel', 'Message', 'Status', 'Sent', 'Outcome']}
                rows={d.deliveries.map(x => [
                  x.channel === 'whatsapp' ? 'WhatsApp' : 'Email', x.template,
                  <StatusPill key="s" tone={tone(x.deliveryStatus ?? x.status)}>{label(x.deliveryStatus ?? x.status)}</StatusPill>, when(x.at),
                  x.error ?? (x.readAt ? `Read ${when(x.readAt)}` : x.deliveredAt ? `Delivered ${when(x.deliveredAt)}` : x.failedAt ? `Failed ${when(x.failedAt)}` : '—'),
                ])} />
              {d.deliveriesTruncated && <p className="px-4 pb-3 text-[12px] text-muted-foreground">Showing the first 50 messages.</p>}
            </Card>

            <Card title="Check-in history" icon={ScanLine}>
              <MiniTable empty={d.row.checkedIn ? 'Checked in before check-in history was recorded.' : 'Not checked in.'} head={['Action', 'Method', 'When', 'By', 'Note']}
                rows={d.checkins.map(h => [h.action === 'CHECK_IN_UNDO' ? 'Undone' : 'Checked in', label(h.method), when(h.at), h.operator ?? '—', [h.member, h.reason].filter(Boolean).join(' · ') || '—'])} />
            </Card>

            <Card title="Certificates" icon={Award}>
              {d.certificates.length === 0 ? <Empty>No certificate issued.</Empty> : d.certificates.map(c => (
                <Rows key={c.certificateId} className="border-b border-border last:border-0">
                  <Row label="Certificate" value={`${c.certificateId}${c.type ? ` · ${label(c.type)}` : ''}`} mono />
                  <Row label="Status" value={`${label(c.status)} · generated ${when(c.generatedAt)}`} />
                  <Row label="Email" value={`${label(c.emailStatus)}${c.emailedAt ? ` · ${when(c.emailedAt)}` : ''}`} />
                  <Row label="WhatsApp" value={`${label(c.whatsappStatus)}${c.whatsappAt ? ` · ${when(c.whatsappAt)}` : ''}`} />
                  <Row label="Downloads" value={num(c.downloads)} />
                  {c.revokedAt && <Row label="Revoked" value={`${when(c.revokedAt)}${c.revokeReason ? ` · ${c.revokeReason}` : ''}`} />}
                  {c.history.length > 0 && <Row label="Email history" value={c.history.map(h => `${label(h.status)} ${when(h.at)}`).join(' · ')} />}
                </Rows>
              ))}
            </Card>

            <Card title="Form answers" icon={ClipboardList}>
              {d.answers.length === 0 ? <Empty>No form answers.</Empty> : <Rows>{d.answers.map(a => {
                const r = answerOf(a.fieldId)
                return <Row key={a.fieldId} label={a.label} value={r?.value ?? a.value} mono={a.masked && !r} />
              })}</Rows>}
            </Card>

            <Card title="Uploaded documents" icon={FileText}>
              {d.documents.length === 0 ? <Empty>No documents uploaded.</Empty> : <Rows>{d.documents.map(x => (
                <Row key={x.uploadId} label={x.fieldLabel} value={`${docOf(x.uploadId)?.filename ?? x.filename} · ${x.mimeType || 'file'}${x.size ? ` · ${Math.max(1, Math.round(x.size / 1024))} KB` : ''} · ${when(x.uploadedAt)}`} />
              ))}</Rows>}
              {d.documents.length > 0 && <p className="px-4 pb-3 text-[12px] text-muted-foreground">Document files open from the organizer&apos;s registration view; this panel lists them only.</p>}
            </Card>
          </>}
        </div>
      </div>
      {asking && <ReasonDialog title="Reveal personal information" action="Reveal" busyLabel="Recording…"
        note="Shows this attendee's email, phone, full ticket code, sensitive form answers and document names. Your account, the time and this reason are recorded."
        onClose={() => setAsking(false)}
        onSubmit={async reason => {
          const r = await call<RevealedContact>(`${url}/reveal`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason }) })
          if (!r.data) return r.error ?? 'Could not reveal.'
          setRevealed(r.data); setAsking(false); return null
        }} />}
    </div>
  )
}

function Rows({ children, className }: { children: React.ReactNode; className?: string }) {
  return <dl className={cn('space-y-1.5 px-4 py-3 text-[13px]', className)}>{children}</dl>
}

function MiniTable({ title, head, rows, empty }: { title?: string; head: string[]; rows: React.ReactNode[][]; empty: string }) {
  return (
    <div className="px-4 py-3">
      {title && <p className="mb-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</p>}
      {rows.length === 0 ? <p className="text-[12.5px] text-muted-foreground">{empty}</p> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-[12.5px]">
            <thead><tr className="text-left text-muted-foreground">{head.map(h => <th key={h} className="py-1 pr-3 font-medium">{h}</th>)}</tr></thead>
            <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-border align-top">{r.map((c, j) => <td key={j} className="py-1.5 pr-3 text-foreground">{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── Reason + export dialogs ──────────────────────────────────────────────────────────────────

/** Saves an export the server has already audited. Shared by the attendee export and the event report exports. */
export async function saveResponse(res: Response, fallback: string): Promise<{ name: string; rows: number | null; truncated: boolean }> {
  const blob = await res.blob()
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallback
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob); a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
  const rows = res.headers.get('x-export-rows')
  return { name, rows: rows ? Number(rows) : null, truncated: res.headers.get('x-export-status') === 'TRUNCATED' }
}

export function ReasonDialog({ title, note, action, busyLabel, onClose, onSubmit, children, placeholder = 'e.g. Support ticket — attendee cannot find their ticket email' }: {
  title: string; note: string; action: string; busyLabel: string; onClose: () => void; placeholder?: string
  onSubmit: (reason: string) => Promise<string | null>; children?: React.ReactNode
}) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const check = checkReason(reason)
  const submit = async () => {
    if (!check.ok) { setErr(check.error); return }
    setBusy(true); setErr(null)
    const e = await onSubmit(check.reason)
    setBusy(false)
    if (e) setErr(e)
  }
  return (
    <Dialog open onClose={busy ? () => {} : onClose} title={title} size="md" closeOnBackdrop={!busy}
      footer={<div className="flex justify-end gap-2">
        <button type="button" className={btnOutline} onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" onClick={() => void submit()} disabled={busy || !check.ok}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-[13px] font-medium text-primary-foreground disabled:opacity-50">{busy ? busyLabel : action}</button>
      </div>}>
      <div className="space-y-3">
        <p className="text-[13px] text-muted-foreground">{note}</p>
        {children}
        <label className="block">
          <span className="text-[12.5px] font-medium text-foreground">Reason</span>
          <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3} maxLength={REVEAL_REASON_MAX}
            placeholder={placeholder}
            className="mt-1 w-full rounded-md border border-border bg-card px-3 py-2 text-[13px] focus:outline-none focus:ring-2 focus:ring-primary/30" />
          <span className="text-[11.5px] text-muted-foreground">At least {REVEAL_REASON_MIN} characters · {reason.trim().length}/{REVEAL_REASON_MAX}</span>
        </label>
        {err && <ErrorBanner>{err}</ErrorBanner>}
      </div>
    </Dialog>
  )
}

export function AttendeeExportDialog({ slug, eventName, filters, onClose }: { slug: string; eventName: string; filters: Filters; onClose: () => void }) {
  const [format, setFormat] = useState<'csv' | 'xlsx'>('csv')
  const [contact, setContact] = useState<'masked' | 'full'>('masked')
  const [done, setDone] = useState<string | null>(null)
  const active = Object.entries({ status: filters.status, payment: filters.payment, refund: filters.refund, pass: filters.passId, 'check-in': filters.checkin, search: filters.q.trim().length >= 2 ? 'yes' : '' })
    .filter(([, v]) => v).map(([k, v]) => `${k}: ${label(v)}`)
  const body = (reason: string) => ({
    format, contact, reason,
    filters: { status: filters.status, payment: filters.payment, refund: filters.refund, passId: filters.passId, checkin: filters.checkin, q: filters.q.trim().length >= 2 ? filters.q.trim() : '' },
  })
  if (done) {
    return (
      <Dialog open onClose={onClose} title="Export ready" size="sm" footer={<div className="flex justify-end"><button type="button" className={btnOutline} onClick={onClose}>Close</button></div>}>
        <p className="text-[13px] text-muted-foreground">{done}</p>
      </Dialog>
    )
  }
  return (
    <ReasonDialog title="Export attendees" action="Export" busyLabel="Preparing…"
      note={`Exports ${eventName}'s attendees${active.length ? ` matching ${active.join(', ')}` : ''}. The export, its filters and its row count are recorded with your account and this reason.`}
      onClose={onClose}
      onSubmit={async reason => {
        try {
          const res = await fetch(`/api/admin/events/${encodeURIComponent(slug)}/attendees/export`, {
            method: 'POST', cache: 'no-store',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
            body: JSON.stringify(body(reason)),
          })
          if (!res.ok) { const b = await res.json().catch(() => null) as { error?: string } | null; return b?.error ?? `Export failed (${res.status})` }
          const { name, rows, truncated } = await saveResponse(res, `${slug}-attendees.${format}`)
          setDone(`${rows === null ? 'The file' : `${num(rows)} row(s)`} downloaded as ${name}${truncated ? ' — the export stopped at its 10,000-row limit; narrow the filters for the rest' : ''}. The export was recorded.`)
          return null
        } catch { return 'Network error — please try again.' }
      }}>
      <div className="grid gap-3 sm:grid-cols-2">
        <fieldset className="space-y-1">
          <legend className="text-[12.5px] font-medium text-foreground">Format</legend>
          {(['csv', 'xlsx'] as const).map(v => (
            <label key={v} className="flex items-center gap-2 text-[13px]"><input type="radio" name="fmt" checked={format === v} onChange={() => setFormat(v)} />{v === 'csv' ? 'CSV' : 'Excel (XLSX)'}</label>
          ))}
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="text-[12.5px] font-medium text-foreground">Contact details</legend>
          <label className="flex items-center gap-2 text-[13px]"><input type="radio" name="contact" checked={contact === 'masked'} onChange={() => setContact('masked')} />Masked (recommended)</label>
          <label className={cn('flex items-center gap-2 text-[13px]', contact === 'full' && 'text-amber-700')}><input type="radio" name="contact" checked={contact === 'full'} onChange={() => setContact('full')} />Full email, phone and answers</label>
        </fieldset>
      </div>
    </ReasonDialog>
  )
}
