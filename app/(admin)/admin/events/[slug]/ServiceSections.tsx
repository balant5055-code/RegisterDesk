'use client'

// RD-E360-P2 · Event 360 — the service sections of the Operations and Business workspaces.
//
// Everything here is READ-ONLY apart from the existing, audited controls it embeds unchanged:
//   AdminPrintBadgePanel      (ID badge override — Super Admin, reason required, audited server-side)
//   AdminEventCommercialPanel (per-event commercial terms — Super Admin, reason required, audited)
//   RefundWindowPanel         (service-refund request deadline override — Super Admin, reason required)
// No grant, deduction, refund, retry or payment happens from these sections.
//
// Data: GET /api/admin/events/[slug]/services (one lazy read when Operations or Business first opens; no polling)
// and GET /api/admin/events/[slug]/refunds (lazy, Business only). Both are Super Admin only; a claim-only admin
// sees a plain "Super Admin only" notice instead of figures.

import { useCallback, useEffect, useState } from 'react'
import {
  MessageCircle, Award, Image as ImageIcon, IdCard, History, Undo2, ScrollText, IndianRupee, Receipt,
  AlertTriangle, Info,
} from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import { StatusPill, TableFrame, THead, Th, TBody, Tr, Td, LoadMoreButton, ErrorBanner, type PillTone } from '@/components/admin'
import { AdminPrintBadgePanel } from '@/components/admin/AdminPrintBadgePanel'
import { AdminEventCommercialPanel } from '@/components/admin/AdminEventCommercialPanel'
import RefundWindowPanel from '@/app/(admin)/admin/wallet-management/RefundWindowPanel'
import type { Event360Services, Event360Refunds, UsagePage } from '@/lib/admin/event360Services'
import type { Event360Overview } from '@/lib/admin/event360Types'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import {
  whatsappReconciliation, usedPercent, formatBytes, pageOf,
  type AllowanceBreakdown,
} from '@/lib/admin/event360ServicesModel'
import { financeLinks } from '@/lib/admin/financeDeepLink'
import { rupees, num, btnOutline, SectionTitle, Meter, Figure, CenterSpin, Empty, Kpi, Card, Row, DeepLink } from './ui'

// ─── Data ─────────────────────────────────────────────────────────────────────────────────────

async function getToken(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

type Load<T> = { data: T | null; error: string | null; superOnly: boolean }

async function get<T>(url: string): Promise<Load<T>> {
  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${await getToken()}` }, cache: 'no-store' })
    const body = await res.json().catch(() => null) as (T & { error?: string }) | null
    if (res.status === 403) return { data: null, error: null, superOnly: true }
    if (!res.ok || !body) return { data: null, error: body?.error ?? `Request failed (${res.status})`, superOnly: false }
    return { data: body, error: null, superOnly: false }
  } catch {
    return { data: null, error: 'Network error — please try again.', superOnly: false }
  }
}

/** One lazy read of the event's services, shared by Operations and Business. `enabled` flips once. */
export function useEventServices(slug: string, enabled: boolean) {
  const [state, setState] = useState<Load<Event360Services> & { loading: boolean }>({ data: null, error: null, superOnly: false, loading: false })
  const [attempt, setAttempt] = useState(0)
  const [started, setStarted] = useState(false)
  if (enabled && !started) setStarted(true)
  useEffect(() => {
    if (!started) return
    let alive = true
    void Promise.resolve().then(async () => {
      if (!alive) return
      setState(s => ({ ...s, loading: true }))
      const r = await get<Event360Services>(`/api/admin/events/${encodeURIComponent(slug)}/services`)
      if (alive) setState({ ...r, loading: false })
    })
    return () => { alive = false }
  }, [slug, started, attempt])
  const reload = useCallback(() => setAttempt(a => a + 1), [])
  // RD-E360-P6 — the page's Refresh: forget what was read. An open tab reads it again now; a closed one when it is next opened.
  const reset = useCallback(() => {
    setState({ data: null, error: null, superOnly: false, loading: false }); setStarted(false); setAttempt(a => a + 1)
  }, [])
  return { ...state, reload, reset }
}
export type EventServicesState = ReturnType<typeof useEventServices>

// ─── Shared bits ──────────────────────────────────────────────────────────────────────────────

const PAGE = 8
const SERVICE_LABEL: Record<string, string> = { whatsapp: 'WhatsApp', certificates: 'Certificates', media: 'Media (photos)', print_badges: 'ID badges', other: 'Other' }
const serviceLabel = (k: string | null | undefined) => (k ? SERVICE_LABEL[k] ?? k : '—')
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
const n0 = (v: number | null | undefined) => (typeof v === 'number' ? num(v) : '—')
const STATUS_TONE: Record<string, PillTone> = {
  paid: 'success', active: 'success', processed: 'success', settled: 'success', approved: 'info', completed: 'success',
  pending: 'warning', pending_review: 'warning', processing: 'info', requested: 'warning', settling: 'info',
  failed: 'danger', rejected: 'neutral', cancelled: 'neutral', refunded: 'neutral', created: 'neutral',
}
const Pill = ({ value }: { value: string | null | undefined }) =>
  value ? <StatusPill tone={STATUS_TONE[value] ?? 'neutral'} className="whitespace-nowrap">{value.replace(/_/g, ' ')}</StatusPill> : <span className="text-muted-foreground">—</span>

function Note({ children, tone = 'info' }: { children: React.ReactNode; tone?: 'info' | 'warning' }) {
  const Icon = tone === 'warning' ? AlertTriangle : Info
  return (
    <p className={cn('flex items-start gap-2 rounded-lg border px-3 py-2 text-[12px] leading-snug',
      tone === 'warning' ? 'border-amber-200 bg-amber-50 text-amber-900' : 'border-border bg-muted/40 text-muted-foreground')}>
      <Icon className="mt-0.5 size-3.5 shrink-0" aria-hidden /><span>{children}</span>
    </p>
  )
}

function SuperOnly() {
  return <Note>Service allowances, orders and refunds are visible to a Super Admin only.</Note>
}

function Gate({ s, children }: { s: EventServicesState; children: (d: Event360Services) => React.ReactNode }) {
  if (s.superOnly) return <SuperOnly />
  if (s.error) return <div className="space-y-2"><ErrorBanner>{s.error}</ErrorBanner><button type="button" onClick={s.reload} className={btnOutline}>Retry</button></div>
  if (!s.data) return <CenterSpin />
  return <>{children(s.data)}</>
}

/** A bounded list, shown PAGE rows at a time (the server already capped it). */
function PagedTable<T>({ head, rows, render, empty, truncated, minWidth = 'min-w-[640px]' }: {
  head: string[]; rows: T[]; render: (r: T) => React.ReactNode[]; empty: string; truncated?: boolean; minWidth?: string
}) {
  const [page, setPage] = useState(1)
  const p = pageOf(rows, page, PAGE)
  if (rows.length === 0) return <Empty>{empty}</Empty>
  return (
    <div className="space-y-2">
      <TableFrame minWidth={minWidth}>
        <THead>{head.map(h => <Th key={h}>{h}</Th>)}</THead>
        <TBody>{p.rows.map((r, i) => <Tr key={i}>{render(r).map((c, j) => <Td key={j}>{c}</Td>)}</Tr>)}</TBody>
      </TableFrame>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
        <span>{rows.length} record(s){truncated ? ' — capped; older records are not listed' : ''}</span>
        {p.pages > 1 && (
          <span className="inline-flex items-center gap-2">
            <button type="button" className={btnOutline} disabled={p.page <= 1} onClick={() => setPage(p.page - 1)}>Previous</button>
            <span className="tabular-nums">{p.page} / {p.pages}</span>
            <button type="button" className={btnOutline} disabled={p.page >= p.pages} onClick={() => setPage(p.page + 1)}>Next</button>
          </span>
        )}
      </div>
    </div>
  )
}

/** One allowance line: every unit accounted for (purchased + carried in = used + left + carried out + refunded). */
function AllowanceFigures({ b, usedLabel = 'Used', usedValue }: { b: AllowanceBreakdown; usedLabel?: string; usedValue?: string }) {
  if (b.source === 'none') return <Empty>No units bought for this event — nothing is allocated.</Empty>
  return (
    <div>
      <dl className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-3">
        <Figure label="Purchased" value={num(b.purchased)} />
        <Figure label="Carried in" value={num(b.carriedIn)} />
        <Figure label="Carried out" value={num(b.carriedOut)} />
        <Figure label={usedLabel} value={usedValue ?? n0(b.consumed)} />
        <Figure label="Refunded" value={num(b.refunded)} />
        <Figure label="Available" value={n0(b.available)} />
      </dl>
      <Meter percent={usedPercent(b)} />
      <p className="mt-2 text-[11.5px] text-muted-foreground">
        {b.refundable !== null && <>Refundable (own unused) {num(b.refundable)} · </>}
        {b.paidPaise !== null && <>paid {rupees(b.paidPaise)} · </>}
        {b.source === 'figures' ? 'event Wallet figures' : 'ledger counters'}
        {b.balanced === false && <span className="text-destructive"> · units do not balance — check Wallet Management</span>}
      </p>
      {b.problem && <p className="mt-1 text-[11.5px] text-destructive">{b.problem}</p>}
    </div>
  )
}

type Req = Event360Services['detail']['requests'][number]
function RequestTable({ rows, draftId, truncated, empty }: { rows: Req[]; draftId: string; truncated?: boolean; empty: string }) {
  return (
    <PagedTable<Req> head={['Requested', 'Kind', 'Service', 'Units', 'Status', 'Direction']} rows={rows} truncated={truncated} empty={empty}
      render={r => [fmt(r.createdAt), (r.kind ?? '—').replace(/_/g, ' '), serviceLabel(r.service), n0(r.quantity), <Pill key="s" value={r.status} />,
        r.sourceDraftId === draftId ? 'out of this event' : 'into this event']} />
  )
}

// ─── OPERATIONS ───────────────────────────────────────────────────────────────────────────────

export function OperationsServices({ slug, s, a, o }: { slug: string; s: EventServicesState; a: EventAnalytics; o: Event360Overview | null }) {
  return (
    <div className="space-y-4">
      <SectionTitle id="ops-services" title="Services" hint="eventServiceAllowances · emailLogs · mediaGalleries · usage" />
      <Gate s={s}>{d => {
        const reqs = (svc: string) => d.detail.requests.filter(r => r.service === svc)
        const wa = whatsappReconciliation(d.allowances.whatsapp.source === 'none' ? null : d.allowances.whatsapp.consumed, a.communicationCounts?.whatsapp ?? null)
        const photo = o?.services.find(x => x.key === 'media') ?? null
        return (
          <>
            <div className="grid gap-4 lg:grid-cols-2 [&>*]:min-w-0">
              {/* ── WhatsApp ── */}
              <Card title="WhatsApp" icon={MessageCircle}>
                <div className="space-y-4 p-4">
                  <AllowanceFigures b={d.allowances.whatsapp} />
                  <div>
                    <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Allowance use vs message delivery</h3>
                    <dl className="mt-2 grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
                      <Figure label="Units used" value={n0(wa.unitsConsumed)} />
                      <Figure label="Attempted" value={n0(wa.attempted)} />
                      <Figure label="Delivered" value={wa.delivered === null ? '—' : `${num(wa.delivered)}${wa.deliveryRate !== null ? ` (${wa.deliveryRate}%)` : ''}`} />
                      <Figure label="Failed" value={n0(wa.failed)} />
                      <Figure label="Unknown" value={n0(wa.unknown)} />
                      <Figure label="Queued" value={n0(wa.queued)} />
                      <Figure label="Skipped" value={n0(wa.skipped)} />
                      <Figure label="Difference" value={wa.difference === null ? '—' : `${wa.difference > 0 ? '+' : ''}${num(wa.difference)}`} />
                    </dl>
                    <p className="mt-2 text-[11.5px] leading-snug text-muted-foreground">{wa.explanation} &quot;Unknown&quot; = the send timed out; delivery is not known, not failed.</p>
                  </div>
                  <dl className="space-y-1.5 text-[13px]">
                    <Row label="Messages billed to communication balance" value={n0(d.detail.communication.whatsappMessages)} />
                    <Row label="Cost charged to communication balance" value={rupees(d.detail.communication.whatsappCostPaise)} />
                    <Row label="Event communication spend (all channels)" value={a.communicationSpend?.ok ? rupees(a.communicationSpend.paise) : 'Unavailable'} />
                  </dl>
                  <div>
                    <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Service requests</h3>
                    <RequestTable rows={reqs('whatsapp')} draftId={d.detail.draftId} truncated={d.detail.requestsTruncated} empty="No WhatsApp refund or carry-forward requests." />
                  </div>
                </div>
              </Card>

              {/* ── Certificates ── */}
              <Card title="Certificates" icon={Award}>
                <div className="space-y-4 p-4">
                  <AllowanceFigures b={d.allowances.certificates} />
                  <dl className="grid grid-cols-2 gap-2 text-[12px]">
                    <Figure label="Generated" value={a.certificates ? num(a.certificates.issued) : 'Unavailable'} />
                    <Figure label="Downloaded" value={a.certificates?.downloaded != null ? num(a.certificates.downloaded) : 'Unavailable'} />
                  </dl>
                  <p className="text-[11.5px] text-muted-foreground">Generated = certificates on record for this event; downloaded = distinct certificates opened at least once. Allowance units are taken per certificate generated from the allowance.</p>
                  <div>
                    <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Service requests</h3>
                    <RequestTable rows={reqs('certificates')} draftId={d.detail.draftId} truncated={d.detail.requestsTruncated} empty="No certificate refund or carry-forward requests." />
                  </div>
                </div>
              </Card>

              {/* ── Photos & media ── */}
              <Card title="Photos & media" icon={ImageIcon}>
                <div className="space-y-4 p-4">
                  <dl className="grid grid-cols-3 gap-2 text-[12px]">
                    <Figure label="Photo capacity" value={photo?.allocated == null ? '—' : num(photo.allocated)} />
                    <Figure label="Photos uploaded" value={photo?.consumed == null ? '—' : num(photo.consumed)} />
                    <Figure label="Remaining" value={photo?.remaining == null ? '—' : num(photo.remaining)} />
                  </dl>
                  <div>
                    <h3 className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Media allowance (units that raise the photo cap)</h3>
                    <div className="mt-2"><AllowanceFigures b={d.allowances.media} usedLabel="Used" usedValue="see uploads" /></div>
                  </div>
                  {d.media.ok ? (
                    <div className="space-y-2">
                      <dl className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-4">
                        <Figure label="Galleries" value={num(d.media.summary.totals.galleries)} />
                        <Figure label="Albums" value={num(d.media.summary.totals.albums)} />
                        <Figure label="Photos in galleries" value={num(d.media.summary.totals.photos)} />
                        <Figure label="Storage used" value={formatBytes(d.media.summary.totals.bytesStored)} />
                      </dl>
                      <PagedTable head={['Gallery', 'Albums', 'Photos', 'Stored']} rows={d.media.summary.galleries} truncated={d.media.summary.truncated} minWidth="min-w-[420px]"
                        empty="No galleries for this event."
                        render={g => [g.name, num(g.albums), num(g.photos), formatBytes(g.bytesStored)]} />
                      <p className="text-[11.5px] text-muted-foreground">Photos are a count and storage is bytes — the gallery counters keep them apart. Photo capacity counts uploads in progress too, so it can differ from photos in galleries.</p>
                    </div>
                  ) : <Note tone="warning">{d.media.reason}</Note>}
                  <div>
                    <h3 className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Service requests</h3>
                    <RequestTable rows={reqs('media')} draftId={d.detail.draftId} truncated={d.detail.requestsTruncated} empty="No media refund or carry-forward requests." />
                  </div>
                </div>
              </Card>

              {/* ── Print badges ── */}
              <Card title="ID badges (print)" icon={IdCard}>
                <div className="space-y-4 p-4">
                  <AllowanceFigures b={d.allowances.print_badges} />
                  <p className="text-[11.5px] text-muted-foreground">Badge units are written only by a badge purchase, which is not released — the settings below show what is charged today.</p>
                  <AdminPrintBadgePanel eventId={slug} getToken={getToken} />
                </div>
              </Card>
            </div>

            <Card title="Allowance usage history" icon={History}>
              <div className="p-4">{d.usage.ok ? <UsageHistory slug={slug} first={d.usage.page} /> : <Note tone="warning">{d.usage.reason}</Note>}</div>
            </Card>
          </>
        )
      }}</Gate>
    </div>
  )
}

/** The Operations "Certificates & Print" card's badge line — replaces the old "Managed per workspace" placeholder. */
export function badgeSummary(s: EventServicesState): string {
  if (s.superOnly) return 'Super Admin only'
  if (!s.data) return s.error ? 'Unavailable' : '…'
  const b = s.data.allowances.print_badges
  if (b.source === 'none') return 'No badge units bought'
  return `${num(b.purchased)} bought · ${n0(b.consumed)} used · ${n0(b.available)} left`
}

function UsageHistory({ slug, first }: { slug: string; first: UsagePage }) {
  const [rows, setRows] = useState(first.rows)
  const [cursor, setCursor] = useState(first.nextCursor)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const more = async () => {
    if (!cursor) return
    setBusy(true); setError(null)
    const r = await get<UsagePage>(`/api/admin/events/${encodeURIComponent(slug)}/services?view=usage&cursor=${encodeURIComponent(cursor)}`)
    if (r.data) { setRows(prev => [...prev, ...r.data!.rows]); setCursor(r.data.nextCursor) } else setError(r.error ?? 'Super Admin only.')
    setBusy(false)
  }
  return (
    <div className="space-y-2">
      {rows.length === 0 ? <Empty>No prepaid unit has been used yet.</Empty> : (
        <TableFrame minWidth="min-w-[520px]">
          <THead><Th>When</Th><Th>Service</Th><Th align="right">Units</Th><Th>Source</Th></THead>
          <TBody>{rows.map(r => (
            <Tr key={r.rowId}><Td>{fmt(r.createdAt)}</Td><Td>{serviceLabel(r.service)}</Td><Td align="right" className="tabular-nums">{num(r.quantity)}</Td><Td>{r.source ?? '—'}</Td></Tr>
          ))}</TBody>
        </TableFrame>
      )}
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {cursor && <LoadMoreButton onClick={() => void more()} loading={busy} />}
      <p className="text-[11.5px] text-muted-foreground">{first.note}</p>
    </div>
  )
}

// ─── BUSINESS ─────────────────────────────────────────────────────────────────────────────────

export function BusinessCommerce({ slug, s, a, o, onGoto }: {
  slug: string; s: EventServicesState; a: EventAnalytics; o: Event360Overview | null; onGoto: (tab: 'governance') => void
}) {
  const lic = o?.license ?? null
  return (
    <div className="space-y-6">
      {/* ── Commercial ── */}
      <section className="space-y-3" aria-labelledby="biz-commercial">
        <SectionTitle id="biz-commercial" title="Licence & commercial terms" hint="eventLicenses · events.commercial · licenseOrders" />
        <div className="grid gap-4 lg:grid-cols-3 [&>*]:min-w-0">
          <Card title="Licence" icon={ScrollText}>
            <dl className="space-y-2 p-4 text-[13px]">
              {lic ? (
                <>
                  <Row label="Tier" value={lic.tier ?? '—'} />
                  <Row label="Status" value={lic.displayStatus ?? '—'} />
                  <Row label="Payment" value={lic.paymentStatus ?? '—'} />
                  <Row label="Registrations / capacity" value={`${num(lic.used)} / ${lic.registrationLimit === null ? 'unlimited' : num(lic.registrationLimit)}`} />
                  <Row label="Amount paid" value={rupees(lic.amountPaidPaise)} />
                  <Row label="Expires" value={lic.expiresAt ? fmt(lic.expiresAt) : 'Never'} />
                  <Row label="Overrides on licence" value={lic.hasOverrides ? 'Yes' : 'No'} />
                  {lic.complimentary && <Row label="Complimentary" value="Yes" />}
                </>
              ) : <Empty>{!o ? 'The event details have not loaded.' : o.licenseUnavailable ? 'Unavailable — the licence could not be read. Refresh to try again.' : 'No licence record.'}</Empty>}
              <button type="button" onClick={() => onGoto('governance')} className={cn(btnOutline, 'mt-2 w-full justify-between')}>
                <span>Licence actions (suspend, expiry, reissue, refund)</span><span aria-hidden>→</span>
              </button>
              <p className="text-[11.5px] text-muted-foreground">Licence actions stay in Governance, where each one is reasoned and audited. Expiry can be extended, reduced or turned off there.</p>
            </dl>
          </Card>
          <div className="lg:col-span-2">
            <AdminEventCommercialPanel eventId={slug} getToken={getToken} />
          </div>
        </div>
      </section>

      {/* ── Refunds ── */}
      <RefundsSection slug={slug} s={s} a={a} />

      {/* ── Orders, charges and ledger ── */}
      <section className="space-y-3" aria-labelledby="biz-ledger">
        <SectionTitle id="biz-ledger" title="Orders, charges & allowance ledger" hint="getEventWalletDetail (Wallet Management)" />
        <Gate s={s}>{d => (
          <div className="space-y-4">
            <Card title="Current balances" icon={IndianRupee}>
              <div className="p-4">
                <TableFrame minWidth="min-w-[720px]">
                  <THead><Th>Service</Th><Th align="right">Purchased</Th><Th align="right">Carried in</Th><Th align="right">Used</Th><Th align="right">Carried out</Th><Th align="right">Refunded</Th><Th align="right">Available</Th><Th align="right">Paid</Th></THead>
                  <TBody>{(['whatsapp', 'certificates', 'media', 'print_badges'] as const).map(k => {
                    const b = d.allowances[k]
                    return (
                      <Tr key={k}>
                        <Td>{serviceLabel(k)}</Td>
                        {b.source === 'none'
                          ? <Td colSpan={7} className="text-muted-foreground">No units bought</Td>
                          : <>
                              <Td align="right" className="tabular-nums">{num(b.purchased)}</Td><Td align="right" className="tabular-nums">{num(b.carriedIn)}</Td>
                              <Td align="right" className="tabular-nums">{k === 'media' ? 'see photos' : n0(b.consumed)}</Td><Td align="right" className="tabular-nums">{num(b.carriedOut)}</Td>
                              <Td align="right" className="tabular-nums">{num(b.refunded)}</Td><Td align="right" className="tabular-nums">{n0(b.available)}</Td>
                              <Td align="right" className="tabular-nums">{b.paidPaise === null ? '—' : rupees(b.paidPaise)}</Td>
                            </>}
                      </Tr>
                    )
                  })}</TBody>
                </TableFrame>
                {d.detail.serviceLedger === 'not_applicable' && <p className="mt-2 text-[11.5px] text-muted-foreground">This event has no prepaid service ledger — its services are pay-as-you-go; only registration capacity applies.</p>}
              </div>
            </Card>
            <div className="grid gap-4 xl:grid-cols-2 [&>*]:min-w-0">
              <Card title="Orders (activation, add-on, capacity)" icon={Receipt}>
                <div className="p-4">
                  <PagedTable head={['Paid', 'Purpose', 'Status', 'Amount', 'Capacity', 'Services']} rows={d.detail.orders} truncated={d.detail.ordersTruncated}
                    empty="No orders recorded for this event."
                    render={x => [fmt(x.paidAt), x.purpose ?? '—', <Pill key="s" value={x.status} />, rupees(x.amountPaise), n0(x.capacity), x.services ?? '—']} />
                </div>
              </Card>
              <Card title="Service charges (communication balance)" icon={IndianRupee}>
                <div className="p-4">
                  <PagedTable head={['When', 'Type', 'Amount', 'Description']} rows={d.detail.charges} truncated={d.detail.chargesTruncated}
                    empty="No communication-balance entries record this event."
                    render={t => [fmt(t.createdAt), (t.type ?? '—').replace(/_/g, ' '), `${t.sign === 'credit' ? '+' : '−'}${rupees(t.amountPaise)}`, t.description ?? '—']} />
                </div>
              </Card>
            </div>
            <Card title="Refund & carry-forward requests (all services)" icon={Undo2}>
              <div className="space-y-3 p-4">
                <RequestTable rows={d.detail.requests} draftId={d.detail.draftId} truncated={d.detail.requestsTruncated} empty="No refund or carry-forward requests for this event." />
                <p className="text-[11.5px] text-muted-foreground">Decisions on these requests are made in Wallet Management, where each is reasoned and audited.</p>
                <DeepLink href={`/admin/wallet-management?tab=events&event=${encodeURIComponent(slug)}`} label="Open this event in Wallet Management" />
              </div>
            </Card>
          </div>
        )}</Gate>
      </section>
    </div>
  )
}

function RefundsSection({ slug, s, a }: { slug: string; s: EventServicesState; a: EventAnalytics }) {
  const [r, setR] = useState<Load<Event360Refunds> | null>(null)
  const [rows, setRows] = useState<Event360Refunds['requests']>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [moreError, setMoreError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void get<Event360Refunds>(`/api/admin/events/${encodeURIComponent(slug)}/refunds`).then(res => {
      if (!alive) return
      setR(res); setRows(res.data?.requests ?? []); setCursor(res.data?.nextCursor ?? null)
    })
    return () => { alive = false }
  }, [slug, attempt])
  const more = async () => {
    if (!cursor) return
    setBusy(true); setMoreError(null)
    const res = await get<Event360Refunds>(`/api/admin/events/${encodeURIComponent(slug)}/refunds?cursor=${encodeURIComponent(cursor)}`)
    if (res.data) { setRows(prev => [...prev, ...res.data!.requests]); setCursor(res.data.nextCursor) } else setMoreError(res.error ?? 'Super Admin only.')
    setBusy(false)
  }
  const f = a.financial
  const sum = r?.data?.summary
  const waiting = r ? 'Unavailable' : '…'
  return (
    <section className="space-y-3" aria-labelledby="biz-refunds">
      <SectionTitle id="biz-refunds" title="Refunds" hint="registrations · registrationRefunds · organizerRefundRequests · failedRefunds" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi icon={Undo2} label="Refunded (registrations)" value={a.kpis.refunded === null ? 'Unavailable' : num(a.kpis.refunded)} />
        <Kpi icon={Undo2} label="Refund in flight" value={a.kpis.refundPending === null ? 'Unavailable' : num(a.kpis.refundPending)} />
        <Kpi icon={IndianRupee} label="Refunded amount" value={f?.refundsPaise?.ok ? rupees(f.refundsPaise.paise) : 'Unavailable'} />
        <Kpi icon={ScrollText} label="Requests pending" value={sum ? n0(sum.pending) : waiting} />
        <Kpi icon={AlertTriangle} label="Requests failed" value={sum ? n0(sum.failed) : waiting} />
        <Kpi icon={AlertTriangle} label="Failed / held records open" value={sum ? n0(sum.openFailures) : waiting} />
      </div>
      {r?.superOnly && <SuperOnly />}
      {r?.error && <div className="space-y-2"><ErrorBanner>{r.error}</ErrorBanner><button type="button" className={btnOutline} onClick={() => setAttempt(x => x + 1)}>Retry</button></div>}
      <div className="space-y-4">
        <div className="min-w-0">
          <Card title="Attendee refund requests" icon={Undo2}>
            <div className="space-y-3 p-4">
              {sum && (
                <dl className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-5">
                  <Figure label="All" value={n0(sum.requests)} /><Figure label="Pending" value={n0(sum.pending)} />
                  <Figure label="Completed" value={n0(sum.completed)} /><Figure label="Failed" value={n0(sum.failed)} /><Figure label="Rejected" value={n0(sum.rejected)} />
                </dl>
              )}
              {!r ? <CenterSpin /> : r.data && (rows.length === 0 ? <Empty>No refund requests for this event.</Empty> : (
                <TableFrame minWidth="min-w-[640px]">
                  <THead><Th>Requested</Th><Th>Registration</Th><Th>Type</Th><Th align="right">Requested</Th><Th align="right">Approved</Th><Th>Status</Th></THead>
                  <TBody>{rows.map(x => (
                    <Tr key={x.requestId}>
                      <Td>{fmt(x.createdAt)}</Td><Td className="font-mono text-[11.5px]">{x.registrationId}</Td><Td className="capitalize">{x.refundType}</Td>
                      <Td align="right" className="tabular-nums">{rupees(x.requestedPaise)}</Td><Td align="right" className="tabular-nums">{x.approvedPaise === null ? '—' : rupees(x.approvedPaise)}</Td>
                      <Td><Pill value={x.status} />{x.failureReason && <span className="block text-[11px] text-destructive">{x.failureReason}</span>}</Td>
                    </Tr>
                  ))}</TBody>
                </TableFrame>
              ))}
              {moreError && <ErrorBanner>The next page could not be loaded. {moreError}</ErrorBanner>}
              {cursor && <LoadMoreButton onClick={() => void more()} loading={busy} />}
              <p className="text-[11.5px] text-muted-foreground">
                Attendee names, emails and payment ids are not shown here. Reviews, retries and refunds happen in the Finance Console, which opens filtered to this event.
                {sum && sum.closedFailures !== null && <> Closed failed / held refund records for this event: {num(sum.closedFailures)}.</>}
              </p>
              <DeepLink href={financeLinks(slug).refundRequests} label="Refund requests for this event in the Finance Console" />
            </div>
          </Card>
        </div>
        <Card title="Service-refund request window" icon={History}>
          <div className="space-y-2 p-4">
            <p className="text-[11.5px] text-muted-foreground">How long the organizer may ask for unused WhatsApp, certificate or photo units back once the event closes. This is not the attendee refund policy.</p>
            {s.superOnly ? <SuperOnly /> : !s.data ? (s.error ? <ErrorBanner>{s.error}</ErrorBanner> : <CenterSpin />)
              : s.data.detail.refundWindow
                ? <RefundWindowPanel slug={s.data.detail.slug} summary={s.data.detail.refundWindow} onChanged={s.reload} />
                : <Empty>No window yet — it starts when the event closes.</Empty>}
          </div>
        </Card>
      </div>
    </section>
  )
}
