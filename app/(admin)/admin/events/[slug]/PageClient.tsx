'use client'

// Enterprise Event 360 Console (GA-2 S1).
// The single admin command center for ONE event. Six workspaces (Overview / Attendees /
// Operations / Business / Finance / Governance) over a permanent Health Panel. The event
// report and its exports are the Reports view of Business (RD-E360-P6).
// Purely additive + READ-first: every read hits a thin admin endpoint that reuses
// existing services; every MUTATION reuses an EXISTING admin route
// (POST /api/admin/licenses/[slug], POST …/review, PATCH …/[slug]). Overview loads
// first; the other workspaces load lazily on first open (analytics is shared by
// Operations, Business and Finance and fetched once). Refresh re-reads the Overview and
// whatever the open tab shows; the open tab is in the URL (?tab=), so a reload, a link
// and the browser's Back keep it.

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useParams, useSearchParams } from 'next/navigation'
import { auth } from '@/lib/firebase/auth'
import { cn } from '@/lib/utils/cn'
import {
  Loader2, ExternalLink, KeyRound, Users, IndianRupee, Ticket,
  CalendarDays, MapPin, Building2, Mail, Phone, ShieldCheck, Award, Printer,
  Send, Activity, ScrollText, RefreshCw, PlayCircle, PauseCircle, XCircle,
  BadgeCheck, Undo2,
  Gift, CalendarPlus, CalendarMinus, CalendarX, Unlock, Fingerprint, ShieldAlert,
  Zap, RotateCcw, CheckCircle2, Ban, Clock, TicketPercent, FileUp,
  MessageCircle, Image as ImageIcon, FileSpreadsheet,
} from 'lucide-react'
import { StatusPill, ErrorBanner } from '@/components/admin'
import type { AdminEventCouponSwitchResponse as CouponSwitchView } from '@/app/api/admin/events/[slug]/coupons/route'
import type { AdminEventParticipantUploadsResponse as DocUploadsView } from '@/app/api/admin/events/[slug]/participant-uploads/route'
// RD-ADMIN-CLOSURE-01 · the EXISTING breadcrumb component. No second breadcrumb system.
import { Breadcrumbs } from '@/components/ui'
import { ROUTES } from '@/config/navigation'
import type { PillTone } from '@/components/admin'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { postLicenceAction, refundWithPreview, LicenceActionCancelled } from '@/lib/admin/licenceActionClient'
import { Bars, HBars, Donut, Funnel } from '@/components/analytics/Charts'
import type {
  Event360Overview, Event360Response, Event360Analytics, Event360Governance,
  HealthIndicator, HealthLevel,
  HealthTarget, ServiceUsage, ServiceState, FeatureState,
} from '@/lib/admin/event360Types'
import type { LicenseAdminActionType, LicenseAdminActionRequest } from '@/lib/admin/licenseAdminTypes'
import type { EventAnalytics } from '@/lib/analytics/eventAnalytics'
import type { MaybeMoney } from '@/lib/finance/financeAnalytics'
import { GatewayVarianceCard } from '@/components/admin/GatewayVarianceCard'
import { financeLinks } from '@/lib/admin/financeDeepLink'
import { LicenceRefundStatePanel } from '@/components/admin/LicenceRefundStatePanel'
import { useEventServices, OperationsServices, BusinessCommerce, badgeSummary, type EventServicesState } from './ServiceSections'
import { AttendeesWorkspace } from './AttendeeSections'
import { FinanceWorkspace } from './FinanceSections'
import { ReportsWorkspace } from './ReportSections'
import { REASON_MAX, REASON_MIN } from '@/lib/admin/financialReason'
import { HistoryCard, LicenceComplianceCard, ReviewDecisions, ServiceRestrictionsCard } from './GovernanceSections'
import { rupees, num, btnOutline, SectionTitle, Meter, Figure, CenterSpin, LoadError, Empty, Kpi, Card, Row, DeepLink, RestrictionNotice, periodText, dayLabel, stateText } from './ui'

// ─── Utilities ──────────────────────────────────────────────────────────────

async function getToken(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

async function authedGet<T>(url: string): Promise<T> {
  const token = await getToken()
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
  if (!res.ok) {
    const b = await res.json().catch(() => null) as { error?: string } | null
    throw new Error(b?.error ?? `Request failed (${res.status})`)
  }
  return await res.json() as T
}

const fmtDate = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
const fmtDay = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—'

const HEALTH_DOT: Record<HealthLevel, string> = {
  green: 'bg-emerald-500', yellow: 'bg-amber-500', red: 'bg-red-500', neutral: 'bg-muted-foreground/40',
}

type TabKey = 'overview' | 'attendees' | 'operations' | 'business' | 'finance' | 'governance'
const TABS: { key: TabKey; label: string }[] = [
  { key: 'overview',   label: 'Overview' },
  { key: 'attendees',  label: 'Attendees' },
  { key: 'operations', label: 'Operations' },
  { key: 'business',   label: 'Business' },
  { key: 'finance',    label: 'Finance' },
  { key: 'governance', label: 'Governance' },
]
/** RD-E360-P6 — the Business workspace's two views. */
type BusinessView = 'commerce' | 'reports'
type Goto = (tab: TabKey, view?: BusinessView) => void

// ─── Page ───────────────────────────────────────────────────────────────────

export default function Event360Page() {
  const { slug } = useParams<{ slug: string }>()
  // RD-E360-P6 — the open tab is the URL's; an unknown value opens the Overview. history.pushState is the documented
  // way to change it without a navigation (no request, no remount), and Back steps through the tabs.
  const params = useSearchParams()
  const tab = TABS.find(t => t.key === params.get('tab'))?.key ?? 'overview'
  const view: BusinessView = tab === 'business' && params.get('view') === 'reports' ? 'reports' : 'commerce'
  const setTab = useCallback<Goto>((next, nextView) => {
    const q = next === 'overview' ? '' : `?tab=${next}${nextView === 'reports' ? '&view=reports' : ''}`
    if (window.location.search !== q) window.history.pushState(null, '', `${window.location.pathname}${q}`)
  }, [])

  const [overview, setOverview] = useState<Event360Overview | null>(null)
  const [overviewErr, setOverviewErr] = useState<string | null>(null)

  // Lazy caches — fetched once, on first open of the workspace that needs them.
  const [analytics, setAnalytics] = useState<EventAnalytics | null>(null)
  const [analyticsErr, setAnalyticsErr] = useState<string | null>(null)
  const [analyticsReloadKey, setAnalyticsReloadKey] = useState(0)

  // Live health starts from /360; deferred indicators are upgraded from analytics. RD-E360-P6 — derived from the two,
  // never patched in place, so it cannot add the same signal twice or depend on which of them arrived first.
  const health = useMemo(
    () => (!overview ? [] : analytics ? upgradeHealth(overview.health, analytics) : overview.health), [overview, analytics])

  const [refreshing, setRefreshing] = useState(false)
  /** Bumped by Refresh: the tabs that load their own data are remounted and so read again. */
  const [refreshKey, setRefreshKey] = useState(0)

  // The Overview (backbone) — loads first, and again after a change or a Refresh. A failed re-read keeps the last
  // figures on screen and says so.
  const refreshOverview = useCallback(async () => {
    if (!slug) return
    try {
      const d = await authedGet<Event360Response>(`/api/admin/events/${slug}/360`)
      setOverview(d.overview)
      setOverviewErr(null)
    } catch (e) {
      setOverviewErr(e instanceof Error ? e.message : 'Failed to load event')
    }
  }, [slug])
  useEffect(() => { void Promise.resolve().then(refreshOverview) }, [refreshOverview])

  // Analytics — lazily fetched when Operations or Business first opens (shared,
  // once; re-fetched only when the reload key is bumped). Inline async IIFE keeps
  // every setState off the synchronous effect path.
  // RD-E360-P4 — Finance reuses the same lazily loaded analytics object (its ledger money): no second read.
  const needAnalytics = tab === 'operations' || tab === 'business' || tab === 'finance'
  // RD-E360-P2 — this event's services (allowances, orders, requests, galleries): one lazy read, shared by both tabs.
  const services = useEventServices(slug, needAnalytics)
  useEffect(() => {
    if (!slug || !needAnalytics || analytics) return
    let alive = true
    void (async () => {
      try {
        const d = await authedGet<Event360Analytics>(`/api/admin/events/${slug}/analytics`)
        if (!alive) return
        setAnalyticsErr(null)
        setAnalytics(d.analytics)
      } catch (e) {
        if (alive) setAnalyticsErr(e instanceof Error ? e.message : 'Failed to load analytics')
      }
    })()
    return () => { alive = false }
  }, [slug, needAnalytics, analytics, analyticsReloadKey])

  const retryAnalytics = useCallback(() => { setAnalyticsErr(null); setAnalyticsReloadKey(k => k + 1) }, [])

  // RD-E360-P6 — Refresh re-reads everything on screen, so two tabs never show figures from different times. What a
  // closed tab had read is forgotten and read again only when that tab is opened.
  const resetServices = services.reset
  const refreshAll = useCallback(async () => {
    setRefreshing(true)
    setAnalytics(null); setAnalyticsErr(null); setAnalyticsReloadKey(k => k + 1)
    resetServices()
    setRefreshKey(k => k + 1)
    await refreshOverview()
    setRefreshing(false)
  }, [refreshOverview, resetServices])

  const analyticsLoading = !analytics && !analyticsErr

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {/* RD-ADMIN-CLOSURE-01 · a real breadcrumb, using the shared component.
              This was a back link LABELLED "Events" that pointed at /admin/event-approvals —
              the approvals queue, which holds only events awaiting review. Following it from
              an approved event landed somewhere that did not contain the event you came from.
              It now points at the Events list, which is this console's actual parent. */}
          <Breadcrumbs
            className="mb-1"
            items={[
              { label: 'Events', href: ROUTES.ADMIN_EVENTS },
              { label: overview?.eventName ?? slug },
            ]}
          />
          <h1 className="text-[20px] font-bold tracking-tight text-foreground">
            {overview?.eventName ?? (overviewErr ? 'Event' : 'Loading…')}
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[12.5px] text-muted-foreground">
            <span className="font-mono">{slug}</span>
            {overview?.lifecycleStatus && <StatusPill tone="neutral">{stateText(overview.lifecycleStatus)}</StatusPill>}
            {overview?.reviewStatus && overview.reviewStatus !== overview.lifecycleStatus && (
              <StatusPill tone="warning">{stateText(overview.reviewStatus)}</StatusPill>
            )}
            {overview?.moderationStatus && overview.moderationStatus !== 'active' && (
              <StatusPill tone="danger">{stateText(overview.moderationStatus)}</StatusPill>
            )}
          </div>
        </div>
        <button onClick={() => void refreshAll()} disabled={refreshing} className={btnOutline}>
          <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} /> Refresh
        </button>
      </div>

      {overviewErr && (
        <div className="space-y-2">
          <ErrorBanner>{overviewErr}{overview ? ' — the figures below are from the last successful load.' : ''}</ErrorBanner>
          <button onClick={() => void refreshOverview()} className={btnOutline}><RefreshCw className="size-3.5" /> Retry</button>
        </div>
      )}

      {/* Permanent Health Panel */}
      {(health.length > 0 || !overviewErr) && <HealthPanel indicators={health} onGoto={setTab} />}

      {/* Workspace tabs */}
      <div className="flex flex-wrap gap-1 border-b border-border">
        {TABS.map(t => (
          <button
            key={t.key}
            onClick={() => setTab(t.key)}
            aria-current={tab === t.key ? 'page' : undefined}
            className={cn(
              'rounded-t-md px-3.5 py-2 text-[13.5px] font-medium transition-colors',
              tab === t.key ? 'border-b-2 border-primary text-primary' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Workspace body */}
      {tab === 'overview' && (
        overview ? <OverviewWorkspace o={overview} analytics={analytics} onGoto={setTab} /> : !overviewErr && <CenterSpin />
      )}
      {/* RD-E360-P3 — lazy: mounts (and fetches) only while this tab is open. */}
      {tab === 'attendees' && <AttendeesWorkspace key={refreshKey} slug={slug} eventName={overview?.eventName ?? slug} />}
      {tab === 'operations' && (
        <AnalyticsGate loading={analyticsLoading} error={analyticsErr} data={analytics} onRetry={retryAnalytics}>
          {a => <OperationsWorkspace a={a} o={overview} slug={slug} services={services} onGoto={setTab} />}
        </AnalyticsGate>
      )}
      {tab === 'business' && (
        <AnalyticsGate loading={analyticsLoading} error={analyticsErr} data={analytics} onRetry={retryAnalytics}>
          {a => (
            <div className="space-y-4">
              <div role="tablist" aria-label="Business views" className="flex flex-wrap gap-1.5">
                {([['commerce', 'Revenue & commerce'], ['reports', 'Reports & exports']] as const).map(([k, label]) => (
                  <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setTab('business', k)}
                    className={cn('rounded-full border px-3 py-1.5 text-[12.5px] font-medium transition-colors',
                      view === k ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-card text-muted-foreground hover:text-foreground')}>
                    {label}
                  </button>
                ))}
              </div>
              {view === 'reports'
                ? <ReportsWorkspace slug={slug} eventName={overview?.eventName ?? slug} a={a} o={overview} services={services} />
                : <BusinessWorkspace a={a} slug={slug} o={overview} services={services} onGoto={setTab} />}
            </div>
          )}
        </AnalyticsGate>
      )}
      {tab === 'finance' && (
        <AnalyticsGate loading={analyticsLoading} error={analyticsErr} data={analytics} onRetry={retryAnalytics}>
          {a => <FinanceWorkspace slug={slug} a={a} />}
        </AnalyticsGate>
      )}
      {tab === 'governance' && overview && (
        <GovernanceWorkspace key={refreshKey} slug={slug} o={overview} onChanged={() => void refreshOverview()} />
      )}
      {tab === 'governance' && !overview && !overviewErr && <CenterSpin />}
    </div>
  )
}

// Fold the analytics-derived signals into the permanent health strip.
// RD-E360-P1 · the server already judged Certificates and Communications from capacity and the platform
// switches; analytics adds what was SENT / ISSUED. The worse level wins and both facts are kept, so a
// capacity problem the server found is never painted over by a healthy-looking send count.
const LEVEL_RANK: Record<HealthLevel, number> = { neutral: 0, green: 1, yellow: 2, red: 3 }
function mergeIndicator(server: HealthIndicator, level: HealthLevel, detail: string | null, explanation: string | null): HealthIndicator {
  if (!detail) return server
  const worse = LEVEL_RANK[level] > LEVEL_RANK[server.level]
  return {
    ...server,
    level:       worse ? level : server.level,
    detail:      `${server.detail} · ${detail}`,
    explanation: worse && explanation ? explanation : server.explanation,
  }
}
function upgradeHealth(prev: HealthIndicator[], a: EventAnalytics): HealthIndicator[] {
  return prev.map(h => {
    if (h.key === 'certificates' && a.certificates) {
      // RD-ANALYTICS-01 · null means the read FAILED — then nothing is added.
      return mergeIndicator(h, 'neutral', a.certificates.issued > 0 ? `${num(a.certificates.issued)} issued` : 'none issued', null)
    }
    if (h.key === 'communications' && a.communication && a.communication.sent != null) {
      // RD-ANALYTICS-11 · each count is independently nullable; an unmeasured count colours nothing.
      const failed = a.communication.failed
      return mergeIndicator(h, failed != null && failed > 0 ? 'yellow' : 'neutral',
        `${num(a.communication.sent)} sent${failed != null ? ` · ${num(failed)} failed` : ''}`,
        failed != null && failed > 0 ? `${num(failed)} message(s) to attendees failed to send.` : null)
    }
    return h
  })
}

// ─── Health Panel ─────────────────────────────────────────────────────────────

function HealthPanel({ indicators, onGoto }: { indicators: HealthIndicator[]; onGoto: (t: TabKey) => void }) {
  if (!indicators.length) {
    return <div className="flex items-center gap-2 rounded-xl border border-border bg-card p-4 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" /> Evaluating health…</div>
  }
  // Only a real problem (yellow / red) earns a line of explanation — the strip stays quiet otherwise.
  const attention = indicators.filter(h => (h.level === 'red' || h.level === 'yellow') && h.explanation)
  return (
    <div className="rounded-xl border border-border bg-card p-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 2xl:grid-cols-8">
        {indicators.map(h => (
          <div key={h.key} className="rounded-lg border border-border bg-muted/30 px-3 py-2" title={h.explanation ?? h.detail}>
            <div className="flex items-center gap-1.5">
              <span className={cn('size-2 shrink-0 rounded-full', HEALTH_DOT[h.level])} aria-hidden />
              <span className="truncate text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{h.label}</span>
            </div>
            <p className="mt-1 truncate text-[12.5px] font-medium text-foreground">{h.detail}</p>
          </div>
        ))}
      </div>
      {attention.length > 0 && (
        <ul className="mt-3 space-y-1.5 border-t border-border pt-3">
          {attention.map(h => (
            <li key={h.key} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12.5px]">
              <span className={cn('size-2 shrink-0 rounded-full', HEALTH_DOT[h.level])} aria-hidden />
              <span className="font-semibold text-foreground">{h.label}:</span>
              <span className="text-muted-foreground">{h.explanation}</span>
              {h.target && <HealthTargetLink target={h.target} onGoto={onGoto} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function HealthTargetLink({ target, onGoto }: { target: HealthTarget; onGoto: (t: TabKey) => void }) {
  const cls = 'inline-flex items-center gap-1 font-medium text-primary hover:underline'
  return target.kind === 'tab'
    ? <button type="button" onClick={() => onGoto(target.tab)} className={cls}>{target.label} →</button>
    : <Link href={target.href} className={cls}>{target.label} <ExternalLink className="size-3" /></Link>
}

// ─── Overview workspace ────────────────────────────────────────────────────────

const SERVICE_STATE: Record<ServiceState, { label: string; tone: PillTone; bar: string }> = {
  available:     { label: 'Available',     tone: 'success', bar: 'bg-emerald-500' },
  low:           { label: 'Running low',   tone: 'warning', bar: 'bg-amber-500' },
  exhausted:     { label: 'Used up',       tone: 'danger',  bar: 'bg-red-500' },
  not_purchased: { label: 'None bought',   tone: 'neutral', bar: 'bg-muted-foreground/40' },
  unlimited:     { label: 'Unlimited',     tone: 'info',    bar: 'bg-primary' },
  no_license:    { label: 'No licence',    tone: 'neutral', bar: 'bg-muted-foreground/40' },
  unavailable:   { label: 'Unavailable',   tone: 'neutral', bar: 'bg-muted-foreground/40' },
}

const FEATURE_STATE: Record<FeatureState, { label: string; tone: PillTone }> = {
  on:             { label: 'On',             tone: 'success' },
  off:            { label: 'Off',            tone: 'neutral' },
  not_configured: { label: 'Not configured', tone: 'info' },
  not_available:  { label: 'Not available',  tone: 'warning' },
}

const SERVICE_ICON: Record<ServiceUsage['key'], typeof Users> = {
  registrations: Users, whatsapp: MessageCircle, certificates: Award, media: ImageIcon,
}

function OverviewWorkspace({ o, analytics, onGoto }: { o: Event360Overview; analytics: EventAnalytics | null; onGoto: Goto }) {
  const c = o.counters
  const reg = o.services.find(s => s.key === 'registrations') ?? null
  // Refunds come from the refund ledger, which only the (lazy) analytics read touches — shown once it has
  // been loaded for Operations / Business, never fetched by the Overview itself.
  const refunds = analytics?.financial?.refundsPaise
  const published = o.lifecycleStatus === 'published'
  return (
    <div className="space-y-5">
      {/* ── Performance ── */}
      <section aria-labelledby="ov-performance" className="space-y-3">
        <SectionTitle id="ov-performance" title="Event performance" hint="registrationCounters · licence" />
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Stat icon={Users} label="Confirmed" value={num(c.totalRegistrations)}
            sub={reg?.allocated != null ? `of ${num(reg.allocated)} licensed` : reg?.state === 'unlimited' ? 'Unlimited capacity' : o.licenseUnavailable ? 'Licence limit unavailable' : 'No licence limit'}
            percent={reg?.usagePercent ?? null} />
          <Stat icon={Clock} label="Pending approval" value={num(c.pending)}
            sub={c.reserved > 0 ? `${num(c.reserved)} paid seat(s) held` : 'Awaiting the organizer'} />
          <Stat icon={Ban} label="Cancelled" value={num(c.cancelled)} sub={`${num(c.rejected)} rejected`} />
          <Stat icon={CheckCircle2} label="Checked in" value={num(c.checkedIn)}
            sub={c.attendancePercent != null ? `${c.attendancePercent}% of confirmed` : 'Nobody confirmed yet'} percent={c.attendancePercent} />
          <Stat icon={IndianRupee} label="Confirmed ticket revenue" value={rupees(c.revenuePaise)}
            sub={`Licence ${o.licenseUnavailable ? 'unavailable' : o.license?.paymentStatus ?? '—'}`} />
          {refunds
            ? <Stat icon={Undo2} label="Refunds" value={rupeesOf(refunds)} sub="From the refund ledger" />
            : (
              <button type="button" onClick={() => onGoto('business')}
                className="flex flex-col items-start justify-between rounded-xl border border-dashed border-border bg-card p-4 text-left transition-colors hover:border-primary/40 hover:bg-primary/[0.03]">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"><Undo2 className="size-3.5" /> Refunds</span>
                <span className="mt-2 text-[12.5px] font-medium text-primary">Load in Business →</span>
              </button>
            )}
        </div>
        {!c.statsComplete && (
          <p className="text-[12px] text-muted-foreground">Aggregate statistics are being reconciled — figures may be approximate.</p>
        )}
      </section>

      {/* ── Schedule & status ── */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Schedule & venue" icon={CalendarDays}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            <Row label="Type" value={o.eventType ?? '—'} />
            <Row label="Starts" value={`${fmtDay(o.schedule.startDate)}${o.schedule.startTime ? ` · ${o.schedule.startTime}` : ''}`} />
            <Row label="Ends" value={fmtDay(o.schedule.endDate)} />
            <Row label="Timezone" value={o.schedule.timezone ?? '—'} />
            <Row label="Venue" value={[o.venue.name, o.venue.city, o.venue.state].filter(Boolean).join(', ') || (o.venue.type ?? '—')} icon={MapPin} />
            {o.tagline && <Row label="Tagline" value={o.tagline} />}
          </dl>
        </Card>
        <Card title="Publishing & approval" icon={BadgeCheck}>
          <div className="space-y-3 p-4 text-[13.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={published ? 'success' : 'neutral'}>{stateText(o.lifecycleStatus ?? 'unknown')}</StatusPill>
              {o.reviewStatus && <StatusPill tone={o.reviewStatus === 'approved' ? 'success' : o.reviewStatus === 'pending_review' ? 'warning' : 'neutral'}>review: {stateText(o.reviewStatus)}</StatusPill>}
              <StatusPill tone={!o.moderationStatus || o.moderationStatus === 'active' ? 'success' : 'danger'}>moderation: {stateText(o.moderationStatus ?? 'active')}</StatusPill>
            </div>
            <dl className="space-y-2">
              <Row label="Created" value={fmtDate(o.lifecycle.createdAt)} />
              <Row label="Published" value={fmtDate(o.lifecycle.publishedAt)} />
              <Row label="Approved" value={fmtDate(o.lifecycle.approvedAt)} />
            </dl>
            <button onClick={() => onGoto('governance')} className={btnOutline}>
              <ShieldCheck className="size-3.5" /> Review &amp; moderation in Governance
            </button>
          </div>
        </Card>
      </div>

      {/* ── Service allowances ── */}
      <section aria-labelledby="ov-services" className="space-y-3">
        <SectionTitle id="ov-services" title="Service allowances" hint="eventServiceAllowances · licence · photo counts" />
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {o.services.map(s => <ServiceCard key={s.key} s={s} />)}
        </div>
      </section>

      {/* ── Effective features ── */}
      <section aria-labelledby="ov-features" className="space-y-3">
        <SectionTitle id="ov-features" title="Effective features" hint="what attendees of this event get right now" />
        <div className="overflow-hidden rounded-xl border border-border bg-card">
          <ul className="grid divide-y divide-border md:grid-cols-2 md:divide-y-0">
            {o.features.map((f, i) => (
              <li key={f.key} className={cn('flex items-start justify-between gap-3 px-4 py-3', i >= 2 && 'md:border-t md:border-border', i % 2 === 1 && 'md:border-l md:border-border')} title={`Source: ${f.source}`}>
                <div className="min-w-0">
                  <p className="text-[13.5px] font-semibold text-foreground">{f.label}</p>
                  <p className="mt-0.5 text-[12.5px] leading-snug text-muted-foreground">{f.reason}</p>
                </div>
                <StatusPill tone={FEATURE_STATE[f.state].tone} className="shrink-0 whitespace-nowrap">{FEATURE_STATE[f.state].label}</StatusPill>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Organizer */}
        <Card title="Organizer" icon={Building2}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            <Row label="Name" value={o.organizer.name ?? '—'} />
            <Row label="Workspace" value={o.organizer.workspace ?? '—'} />
            <Row label="Email" value={o.organizer.email ?? '—'} icon={Mail} />
            <Row label="Phone" value={o.organizer.phone ?? '—'} icon={Phone} />
            <Row label="UID" value={o.organizer.uid || '—'} mono />
            {o.organizer.uid && (
              <Link href={`/admin/organizers/${o.organizer.uid}`} className="inline-flex items-center gap-1.5 pt-1 text-[12.5px] font-medium text-primary hover:underline">
                <ExternalLink className="size-3.5" /> Open Organizer 360 console
              </Link>
            )}
          </dl>
        </Card>

        {/* Licence */}
        <Card title="Licence" icon={KeyRound}>
          {o.license ? (
            <div className="space-y-3 p-4">
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone={o.license.displayStatus === 'active' ? 'success' : o.license.displayStatus === 'pending' ? 'warning' : 'danger'}>
                  {o.license.displayStatus ?? 'unknown'}
                </StatusPill>
                <StatusPill tone="neutral">{o.license.tier ?? '—'}</StatusPill>
                <StatusPill tone={o.license.paymentStatus === 'paid' || o.license.paymentStatus === 'free' || o.license.paymentStatus === 'complimentary' ? 'success' : o.license.paymentStatus === 'pending' ? 'warning' : 'neutral'}>
                  {o.license.paymentStatus ?? '—'}
                </StatusPill>
                {o.license.complimentary && <StatusPill tone="accent">complimentary</StatusPill>}
                {o.license.hasOverrides && <StatusPill tone="info">overrides</StatusPill>}
                {o.license.consumed && <StatusPill tone="neutral">consumed</StatusPill>}
              </div>
              <dl className="space-y-2 text-[13.5px]">
                <Row label="Reg. limit" value={o.license.registrationLimit === null ? 'Unlimited' : `${num(o.license.used)} / ${num(o.license.registrationLimit)}`} />
                <Row label="Amount paid" value={rupees(o.license.amountPaidPaise)} />
                <Row label="Expires" value={o.license.expiresAt ? fmtDay(o.license.expiresAt) : 'Never'} />
              </dl>
              {o.coupon && (
                <div className="rounded-lg border border-border bg-muted/30 px-3 py-2 text-[12.5px]">
                  <span className="font-semibold text-foreground">Coupon {o.coupon.code}</span>
                  {o.coupon.campaign ? ` · ${o.coupon.campaign}` : ''} · −{rupees(o.coupon.discountPaise)}
                  {o.coupon.finalPricePaise != null ? ` → ${rupees(o.coupon.finalPricePaise)}` : ''}
                </div>
              )}
              <button onClick={() => onGoto('governance')} className={btnOutline}>
                <ShieldCheck className="size-3.5" /> Manage in Governance
              </button>
            </div>
          ) : (
            <p className="p-4 text-[13px] text-muted-foreground">{o.licenseUnavailable ? 'Unavailable — the licence could not be read. Refresh to try again.' : 'No licence record.'}</p>
          )}
        </Card>

        {/* Quick actions — every destination is THIS event (RD-E360-P1: no platform-wide lists). */}
        <Card title="Quick actions" icon={Zap}>
          <div className="flex flex-col gap-2 p-4">
            <DeepLink href={`/admin/wallet-management?tab=events&event=${encodeURIComponent(o.slug)}`} label="Services, orders & charges in Wallet Management" />
            <DeepLink href={`/admin/preview/events/${encodeURIComponent(o.slug)}`} label="Preview the public page" newTab />
            {published && <DeepLink href={`/events/${encodeURIComponent(o.slug)}`} label="Open the live event page" newTab />}
            <TabLink onClick={() => onGoto('governance')} icon={ShieldCheck} label="Review, moderation & licence actions" />
            <TabLink onClick={() => onGoto('governance')} icon={ScrollText} label="Audit timeline for this event" />
            <TabLink onClick={() => onGoto('business')} icon={IndianRupee} label="Revenue, refunds & gateway costs" />
            <TabLink onClick={() => onGoto('business', 'reports')} icon={FileSpreadsheet} label="Event report & exports" />
          </div>
        </Card>
      </div>
    </div>
  )
}

function Stat({ icon: Icon, label, value, sub, percent }: { icon: typeof Users; label: string; value: string; sub: string; percent?: number | null }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground"><Icon className="size-3.5" /> {label}</div>
      <p className="mt-1.5 text-[22px] font-bold leading-none tracking-tight text-foreground tabular-nums">{value}</p>
      <p className="mt-1.5 truncate text-[12px] text-muted-foreground" title={sub}>{sub}</p>
      {percent !== undefined && <Meter percent={percent} />}
    </div>
  )
}

function ServiceCard({ s }: { s: ServiceUsage }) {
  const st = SERVICE_STATE[s.state]
  const Icon = SERVICE_ICON[s.key]
  const finite = s.allocated !== null
  const headline =
    s.state === 'unavailable' ? 'Unavailable'
    : s.state === 'unlimited' ? 'Unlimited'
    : s.state === 'no_license' ? 'No licence'
    : s.state === 'not_purchased' ? '0'
    : num(s.remaining ?? 0)
  return (
    <div className="flex flex-col rounded-xl border border-border bg-card p-4" title={`Source: ${s.source}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-foreground"><Icon className="size-4 text-primary" /> {s.label}</span>
        <StatusPill tone={st.tone} className="shrink-0 whitespace-nowrap">{st.label}</StatusPill>
      </div>
      <p className="mt-3 text-[24px] font-bold leading-none tracking-tight text-foreground tabular-nums">
        {headline}
        {finite && s.state !== 'not_purchased' && <span className="ml-1.5 text-[12.5px] font-medium text-muted-foreground">left</span>}
      </p>
      {finite && <Meter percent={s.usagePercent} barClass={st.bar} />}
      <dl className="mt-3 grid grid-cols-3 gap-2 text-[12px]">
        <Figure label="Allocated" value={s.state === 'unlimited' ? '∞' : s.allocated === null ? '—' : num(s.allocated)} />
        <Figure label="Used" value={s.consumed === null ? '—' : num(s.consumed)} />
        <Figure label="Used %" value={s.usagePercent === null ? '—' : `${s.usagePercent}%`} />
      </dl>
      {(s.carriedInUnits > 0 || s.movedOutUnits > 0 || s.heldUnits > 0) && (
        <p className="mt-2 text-[11.5px] text-muted-foreground">
          {[s.carriedInUnits > 0 && `${num(s.carriedInUnits)} carried in`, s.movedOutUnits > 0 && `${num(s.movedOutUnits)} moved out`, s.heldUnits > 0 && `${num(s.heldUnits)} held`].filter(Boolean).join(' · ')}
        </p>
      )}
      {s.note && <p className="mt-2 text-[11.5px] leading-snug text-muted-foreground">{s.note}</p>}
    </div>
  )
}

function TabLink({ onClick, icon: Icon, label }: { onClick: () => void; icon: typeof Users; label: string }) {
  return (
    <button type="button" onClick={onClick} className={cn(btnOutline, 'justify-between')}>
      <span className="inline-flex items-center gap-2"><Icon className="size-3.5" /> {label}</span>
      <span aria-hidden className="text-muted-foreground">→</span>
    </button>
  )
}

// ─── Operations workspace ──────────────────────────────────────────────────────

function OperationsWorkspace({ a, o, slug, services, onGoto }: { a: EventAnalytics; o: Event360Overview | null; slug: string; services: EventServicesState; onGoto: Goto }) {
  const toChart = (pts: { label: string; date?: string; value: number }[]) => pts.map(p => ({ label: p.date ? dayLabel(p.date) : p.label, value: p.value }))
  return (
    <div className="space-y-4">
      <RestrictionNotice restricted={o?.restricted} onGoto={() => onGoto('governance')} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        <Kpi icon={Users} label="All registrations" value={countOf(a.kpis.registrations)} />
        <Kpi icon={BadgeCheck} label="Paid" value={countOf(a.kpis.paidCharged)} />
        <Kpi icon={Ticket} label="Free" value={countOf(a.kpis.free)} />
        <Kpi icon={Clock} label="Payment pending" value={countOf(a.kpis.paymentPending)} />
        <Kpi icon={CheckCircle2} label="Checked in" value={countOf(a.kpis.checkedIn)} />
        <Kpi icon={Ban} label="Cancelled" value={countOf(a.kpis.cancelled)} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Confirmed registrations / day" icon={Users}><div className="p-4">{a.registrationsByDay ? <Bars data={toChart(a.registrationsByDay)} /> : <Empty>{UNAVAILABLE}</Empty>}<ChartPeriod a={a} /></div></Card>
        <Card title="Check-ins / day" icon={CheckCircle2}><div className="p-4">{a.checkInsByDay ? <Bars data={toChart(a.checkInsByDay)} /> : <Empty>{UNAVAILABLE}</Empty>}<ChartPeriod a={a} /></div></Card>

        <Card title="Participant 360" icon={Activity}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            <Row label="All registrations" value={countOf(a.kpis.registrations)} />
            {/* RD-ANALYTICS-03 · `confirmed` is now counted directly rather than inferred
                as registrations − cancelled, which treated pending, rejected and
                waitlisted rows as confirmed. */}
            <Row label="Confirmed / capacity" value={o?.license?.registrationLimit != null ? `${countOf(a.kpis.confirmed)} / ${num(o.license.registrationLimit)}` : countOf(a.kpis.confirmed)} />
            <Row label="Attendance rate" value={a.kpis.checkedIn !== null && a.kpis.confirmed !== null && a.kpis.confirmed > 0 ? `${Math.round((a.kpis.checkedIn / a.kpis.confirmed) * 100)}%` : '—'} />
            <Row label="Refunded" value={countOf(a.kpis.refunded)} />
          </dl>
        </Card>

        <Card title="Certificates & Print" icon={Award}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            <Row label="Certificates issued" value={a.certificates ? num(a.certificates.issued) : UNAVAILABLE} icon={Award} />
            <Row label="Certificates downloaded" value={a.certificates?.downloaded != null ? num(a.certificates.downloaded) : UNAVAILABLE} />
            {/* RD-E360-P2 — the real badge allowance, replacing the "Managed per workspace" placeholder. */}
            <Row label="ID badges" value={badgeSummary(services)} icon={Printer} />
          </dl>
        </Card>

        <Card title="Communications" icon={Send}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            <Row label="Messages sent" value={a.communication?.sent != null ? num(a.communication.sent) : UNAVAILABLE} icon={Mail} />
            <Row label="Delivered" value={a.communication?.delivered != null ? num(a.communication.delivered) : UNAVAILABLE} />
            <Row label="Failed" value={a.communication?.failed != null ? num(a.communication.failed) : UNAVAILABLE} />
            <Row label="Reminders scheduled" value={a.reminders ? num(a.reminders.scheduled) : UNAVAILABLE} />
            <Row label="Reminders sent" value={a.reminders ? num(a.reminders.sent) : UNAVAILABLE} />
          </dl>
        </Card>

        <Card title="Pass sales" icon={Ticket}>
          <div className="p-4">{a.passSales.length ? <HBars data={toChart(a.passSales)} /> : <Empty>No pass sales.</Empty>}</div>
        </Card>
      </div>

      <OperationsServices slug={slug} s={services} a={a} o={o} />
    </div>
  )
}

/**
 * RD-ANALYTICS-01 · what a figure reads as when its source could not be read.
 *
 * Deliberately not "0" and not "—" alone: an em dash beside five real numbers is read as
 * "nothing happened", which is the same lie in quieter type.
 */
const UNAVAILABLE = 'Unavailable'

/** RD-E360-P6 — the totals beside these charts are lifetime; the charts are not, so each names its days. */
const ChartPeriod = ({ a }: { a: EventAnalytics }) => (
  <p className="mt-3 text-[11.5px] text-muted-foreground">{periodText({ ...a.range, coverageSince: a.coverageSince, coveragePartial: a.coveragePartial })}</p>
)

/** RD-ANALYTICS-02 · MaybeMoney → a figure, or the reason there isn't one. */
const rupeesOf = (m: MaybeMoney | undefined): string => (m && m.ok ? rupees(m.paise) : UNAVAILABLE)

/**
 * RD-ANALYTICS-03 · counts come from aggregates now and are `number | null`.
 * A failed aggregate must not render as an event with nobody in it.
 */
const countOf = (v: number | null): string => (v === null ? UNAVAILABLE : num(v))

// ─── Business workspace ────────────────────────────────────────────────────────

function BusinessWorkspace({ a, slug, o, services, onGoto }: { a: EventAnalytics; slug: string; o: Event360Overview | null; services: EventServicesState; onGoto: Goto }) {
  const toChart = (pts: { label: string; date?: string; value: number }[]) => pts.map(p => ({ label: p.date ? dayLabel(p.date) : p.label, value: p.value }))
  const f = a.financial
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {/* RD-ANALYTICS-02 · "Revenue" is the canonical CONFIRMED ticket revenue; "Gross"
            is what the payment ledger collected. Two populations, two labels — the pair
            used to be one field whose meaning depended on which read had succeeded. Each
            is MaybeMoney, so an unread source says so rather than showing ₹0. */}
        <Kpi icon={IndianRupee} label="Confirmed ticket revenue" value={rupeesOf(f?.confirmedRevenuePaise)} />
        <Kpi icon={IndianRupee} label="Gross collected" value={rupeesOf(f?.grossPaise)} />
        <Kpi icon={IndianRupee} label="Platform fee" value={rupeesOf(f?.platformFeePaise)} />
        <Kpi icon={IndianRupee} label="GST on platform fee" value={rupeesOf(f?.gstPaise)} />
        <Kpi icon={IndianRupee} label="Gateway fee" value={rupeesOf(f?.gatewayFeePaise)} />
        <Kpi icon={IndianRupee} label="Organizer net (ledger)" value={rupeesOf(f?.netPaise)} />
        {/* Completed refunds from the refund LEDGER — not registrations whose payment
            status happens to mention a refund, and never one still in flight. */}
        <Kpi icon={IndianRupee} label="Completed refunds" value={rupeesOf(f?.refundsPaise)} />
      </div>

      {/* RD-FEE-04 — this event's gateway cost reconciliation (Super Admin API, reporting only). */}
      <GatewayVarianceCard getToken={getToken} eventSlug={slug} scopeLabel="This event · lifetime" />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Revenue / day" icon={IndianRupee}>
          <div className="p-4">{a.revenueByDay ? <Bars data={toChart(a.revenueByDay)} format={rupees} /> : <Empty>{UNAVAILABLE}</Empty>}<ChartPeriod a={a} /></div>
        </Card>
        <Card title="Confirmed registrations / day" icon={Users}><div className="p-4">{a.registrationsByDay ? <Bars data={toChart(a.registrationsByDay)} /> : <Empty>{UNAVAILABLE}</Empty>}<ChartPeriod a={a} /></div></Card>

        <Card title="Payment status" icon={BadgeCheck}>
          <div className="p-4">{a.paymentStatus.length ? <Donut segments={toChart(a.paymentStatus)} /> : <Empty>No data.</Empty>}</div>
        </Card>
        <Card title="Conversion funnel" icon={Activity}>
          <div className="p-4"><Funnel steps={toChart(a.funnel)} /></div>
        </Card>

        <Card title="Pass revenue" icon={Ticket}>
          <div className="p-4">{a.passRevenue?.length ? <HBars data={toChart(a.passRevenue)} format={rupees} /> : <Empty>No revenue yet.</Empty>}</div>
        </Card>
        <Card title="Coupon usage" icon={Gift}>
          <div className="p-4">
            {a.couponUsage?.length ? <HBars data={toChart(a.couponUsage)} /> : <Empty>No coupons used.</Empty>}
            {(a.couponPerformance?.totalDiscountPaise ?? 0) > 0 && <p className="mt-3 text-[12.5px] text-muted-foreground">Total discount: <strong className="text-foreground">{rupees(a.couponPerformance!.totalDiscountPaise)}</strong></p>}
          </div>
        </Card>

        {/*
          RD-ANALYTICS-01 · Available / Pending / Settled used to be read here from
          organizerRevenueWallets/{organizerUid} — WORKSPACE-wide balances, rendered inside
          a per-EVENT page under the heading "Settlement". Every figure was correct and
          every figure was about the wrong subject: an organizer running six events saw one
          payout position attributed to whichever event was open.

          There is no authoritative event-level settlement figure to substitute, so the
          rows are gone rather than approximated. The workspace position lives one card to
          the right, on the Finance Console this page already deep-links to.
        */}
        <Card title="Event financials" icon={IndianRupee}>
          <dl className="space-y-2 p-4 text-[13.5px]">
            {/* Published only when net settlement, completed refunds and communication
                spend all read — the subtraction is meaningless otherwise, and there is no
                canonical profit definition in the codebase to fall back on. */}
            <Row label="Est. profit (net – refunds – comms)" value={rupeesOf(f?.profitEstimatePaise)} />
            <Row label="Communication cost" value={rupeesOf(f?.communicationCostPaise)} />
            <p className="pt-1 text-[12px] text-muted-foreground">
              Workspace payout position (available / pending / settled) is not event-scoped —
              see the Finance Console.
            </p>
          </dl>
        </Card>
        {/* RD-E360-P6 — this event's report and its event-filtered Finance Console pages (the platform-wide links lost the event). */}
        <Card title="Reports" icon={ScrollText}>
          <div className="flex flex-col gap-2 p-4">
            <TabLink onClick={() => onGoto('business', 'reports')} icon={FileSpreadsheet} label="Event report & exports" />
            <TabLink onClick={() => onGoto('finance')} icon={IndianRupee} label="Payments, refunds & issues in Finance" />
            <DeepLink href={financeLinks(slug).settlementQueue} label="Settlement queue for this event" />
          </div>
        </Card>
      </div>

      <BusinessCommerce slug={slug} s={services} a={a} o={o} onGoto={onGoto} />
    </div>
  )
}

// ─── Governance workspace ──────────────────────────────────────────────────────

function GovernanceWorkspace({ slug, o, onChanged }: {
  slug: string; o: Event360Overview; onChanged: () => void
}) {
  const [gov, setGov] = useState<Event360Governance | null>(null)
  /** The governance read failed — kept apart from `err` (a refused action), and cleared only by a read that succeeds. */
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const [historyOpened, setHistoryOpened] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  // RD-COUPON-SWITCH-01 — the event's coupon switch (Super Admin only). undefined = loading, null = unavailable.
  const [couponSwitch, setCouponSwitch] = useState<CouponSwitchView | null | undefined>(undefined)
  // RD-REG-DOCS-01 — this event's participant-document switch (Super Admin only). undefined = loading, null = unavailable.
  const [docUploads, setDocUploads] = useState<DocUploadsView | null | undefined>(undefined)
  const { confirm, prompt } = useConfirm()

  // Inline async IIFE (setState only after await) — re-runs when reloadKey bumps.
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const g = await authedGet<Event360Governance>(`/api/admin/events/${slug}/governance`)
        if (!alive) return
        setErr(null); setLoadErr(null); setGov(g)
      } catch (e) {
        if (alive) setLoadErr(e instanceof Error ? e.message : 'Request failed')
      }
      // Separate and non-fatal: each card says 'unavailable' on its own, whatever happened to the others.
      const cs = await authedGet<CouponSwitchView>(`/api/admin/events/${slug}/coupons`).catch(() => null)
      if (alive) setCouponSwitch(cs)
      const du = await authedGet<DocUploadsView>(`/api/admin/events/${slug}/participant-uploads`).catch(() => null)
      if (alive) { setDocUploads(du); setRetrying(false) }
    })()
    return () => { alive = false }
  }, [slug, reloadKey])

  // Called from mutation handlers (event handlers, not effects): reload + refresh.
  const afterMutation = useCallback(() => { setReloadKey(k => k + 1); onChanged() }, [onChanged])

  const retryLoad = useCallback(() => { setRetrying(true); setReloadKey(k => k + 1) }, [])
  /** The reason the admin gave, or null: cancelled (nothing to say), or refused here with a message — never dropped silently. */
  const checkedReason = (answer: string | null, what = 'reason'): string | null => {
    if (answer === null) return null
    const v = answer.trim()
    if (v.length < REASON_MIN || v.length > REASON_MAX) { setErr(`Nothing was changed. Give a ${what} of ${REASON_MIN}–${REASON_MAX} characters.`); return null }
    return v
  }

  // ── Licence actions (reuse the EXISTING admin route; no new mutation logic) ──
  async function postLicense(action: LicenseAdminActionType, body: Partial<LicenseAdminActionRequest>) {
    setBusy(action); setErr(null)
    try {
      // RD-SA-COMMERCE-P1 — shared client: confirms server-requested confirmations (refunded-licence restore).
      await postLicenceAction(slug, { action, ...body }, getToken, confirm)
      afterMutation()
    } catch (e) {
      if (!(e instanceof LicenceActionCancelled)) setErr(e instanceof Error ? e.message : 'Action failed')
    } finally { setBusy(null) }
  }

  // RD-SA-COMMERCE-P1 — refund: reason → server preview (amount, capacity before/after) → confirm → refund.
  async function refundLicence() {
    const reason = checkedReason(await prompt({ title: 'Reason required', message: 'Reason for "refund":', required: true }))
    if (!reason) return
    setBusy('refund'); setErr(null)
    try {
      await refundWithPreview(slug, reason, getToken, confirm)
      afterMutation()
    } catch (e) {
      if (!(e instanceof LicenceActionCancelled)) setErr(e instanceof Error ? e.message : 'Refund failed')
    } finally { setBusy(null) }
  }

  async function withReason(action: LicenseAdminActionType, extra: Partial<LicenseAdminActionRequest> = {}, confirmMsg?: string, tone: 'danger' | 'default' = 'default') {
    if (confirmMsg && !(await confirm({ message: confirmMsg, tone: tone === 'danger' ? 'danger' : undefined }))) return
    const reason = checkedReason(await prompt({ title: 'Reason required', message: `Reason for "${action}":`, required: true }))
    if (!reason) return
    await postLicense(action, { ...extra, reason })
  }

  async function promptDays(action: 'extendExpiry' | 'reduceExpiry') {
    const v = (await prompt({ title: action === 'extendExpiry' ? 'Extend expiry' : 'Reduce expiry', message: 'New expiry window in days from now:', placeholder: 'e.g. 30' }))?.trim()
    if (!v) return
    const n = Number(v)
    if (!Number.isInteger(n) || n <= 0) { setErr('Days must be a positive integer'); return }
    await withReason(action, { expiryDays: n })
  }

  // ── Review actions (POST …/review) ──
  async function review(action: 'approve' | 'reject' | 'request_changes') {
    // The decision names the review cycle that is on screen; the server refuses it if the event moved on.
    if (!gov) return
    const reviewCycleId = gov.review.reviewCycleId
    const key = `review:${action}`
    let extra: Record<string, string> = {}
    if (action === 'reject') {
      const reason = checkedReason(await prompt({ title: 'Reject event', message: 'Rejection reason (min 3 chars):', required: true }), 'rejection reason')
      if (!reason) return
      extra = { reason }
    } else if (action === 'request_changes') {
      const comment = (await prompt({ title: 'Request changes', message: 'Describe the requested changes (min 3 chars):', required: true, multiline: true }))?.trim()
      if (comment === undefined) return
      if (comment.length < REASON_MIN) { setErr(`Nothing was changed. Describe the requested changes in at least ${REASON_MIN} characters.`); return }
      extra = { comment }
    } else if (!(await confirm({ message: 'Approve and publish this event?' }))) return

    setBusy(key); setErr(null)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/events/${slug}/review`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action, reviewCycleId, ...extra }),
      })
      if (!res.ok) { const b = await res.json().catch(() => null) as { error?: string } | null; throw new Error(b?.error ?? `Request failed (${res.status})`) }
      afterMutation()
    } catch (e) { setErr(e instanceof Error ? e.message : 'Review failed') } finally { setBusy(null) }
  }

  // ── Moderation actions (PATCH …/[slug]) ──
  async function moderate(action: 'take_down' | 'restore' | 'under_review') {
    const key = `mod:${action}`
    const danger = action === 'take_down'
    if (!(await confirm({ message: `${action.replace('_', ' ')} this event?`, tone: danger ? 'danger' : undefined }))) return
    // A takedown and a restore may have an empty reason; marking an event under review may not (the server checks the same).
    const needsReason = action === 'under_review'
    const answer = await prompt({ title: 'Reason', message: `Reason for ${action.replace('_', ' ')}${needsReason ? '' : ' (optional)'}:`, required: needsReason })
    if (answer === null) return      // Cancel decides nothing
    const reason = needsReason ? checkedReason(answer) : answer.trim()
    if (reason === null) return
    setBusy(key); setErr(null)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/events/${slug}`, {
        method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ action, reason }),
      })
      if (!res.ok) { const b = await res.json().catch(() => null) as { error?: string } | null; throw new Error(b?.error ?? `Request failed (${res.status})`) }
      afterMutation()
    } catch (e) { setErr(e instanceof Error ? e.message : 'Moderation failed') } finally { setBusy(null) }
  }

  // ── RD-EMAIL-PROVIDER — ADMIN-ONLY email transport (PATCH …/email-provider) ──
  // Optimistic UI is deliberately avoided: the displayed value only moves after the
  // server confirms, so the console can never show a transport that was not persisted.
  async function changeEmailProvider(next: 'ses' | 'resend') {
    if (next === o.emailProvider) return
    const label = next === 'resend' ? 'Resend' : 'Amazon SES'
    if (!(await confirm({
      message: `Route this event's attendee email through ${label}? Mail already sent is unaffected.`,
      tone: next === 'resend' ? 'danger' : undefined,
    }))) return
    const reason = checkedReason(await prompt({ title: 'Reason required', message: `Reason for moving this event's email to ${label} (3–500 characters):`, required: true }))
    if (!reason) return

    setBusy('emailProvider'); setErr(null)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/events/${slug}/email-provider`, {
        method: 'PATCH',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ emailProvider: next, reason }),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(b?.error ?? `Request failed (${res.status})`)
      }
      afterMutation()   // re-reads the overview — the shown value comes from the server
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not change the email provider')
    } finally { setBusy(null) }
  }

  // ── RD-COUPON-SWITCH-01 — switch this event's coupons off / back on (POST …/coupons, reason required) ──
  // Not optimistic: the card only changes after the server confirms (afterMutation re-reads it).
  async function setEventDocumentUploads(enabled: boolean) {
    const reason = (await prompt({
      title: enabled ? 'Allow participant document uploads for this event' : 'Stop participant document uploads for this event',
      message: enabled
        ? 'Reason (5–500 characters). The organizer can then choose to turn File Uploads on for this event’s form; nothing is switched on for them:'
        : 'Reason (5–500 characters). Participants of this event can no longer upload documents. Documents already attached stay available, and the organizer’s own setting is kept:',
      required: true,
    }))?.trim()
    if (!reason) return
    if (reason.length < 5 || reason.length > 500) { setErr('Give a reason of 5–500 characters.'); return }
    setBusy('docUploads'); setErr(null)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/events/${slug}/participant-uploads`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled, reason }),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(b?.error ?? `Request failed (${res.status})`)
      }
      afterMutation()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not change the document upload setting')
    } finally { setBusy(null) }
  }

  async function setEventCoupons(enabled: boolean) {
    const reason = checkedReason(await prompt({
      title: enabled ? 'Allow coupons again' : 'Turn coupons off for this event',
      message: enabled
        ? 'Reason for allowing coupons again (min 3 chars):'
        : "Reason (min 3 chars). No coupon code will be accepted for this event at checkout; the organizer's coupons are kept:",
      required: true,
    }))
    if (!reason) return
    setBusy('coupons'); setErr(null)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/events/${slug}/coupons`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ enabled, reason }),
      })
      if (!res.ok) {
        const b = await res.json().catch(() => null) as { error?: string } | null
        throw new Error(b?.error ?? `Request failed (${res.status})`)
      }
      afterMutation()
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Could not change the coupon setting')
    } finally { setBusy(null) }
  }

  // The server decides from the lifecycle status; the fresher governance read wins over the Overview's.
  const lifecycleNow = gov?.review.lifecycleStatus ?? o.lifecycleStatus
  const reviewable = gov !== null && lifecycleNow === 'pending_review'
  const moderation = gov?.moderation
  const modStatus = moderation?.status ?? o.moderationStatus ?? 'active'
  // Which licence actions can apply now — the server's own rules (lib/admin/licenseAdminService), which still decides.
  const lic = o.license
  const lifecycle = gov?.license?.row.lifecycle ?? (lic?.displayStatus === 'suspended' || lic?.displayStatus === 'cancelled' ? lic.displayStatus : 'active')
  const onHold = !!lic?.refundState?.hold
  const refunded = !!lic?.refundState?.refundedAt
  const refundedNotRestored = refunded && !lic?.refundState?.entitlementRestoredAt
  const capacityLicence = gov?.license?.row.tierName === 'Capacity licence'
  const unpaid = lic?.paymentStatus === 'pending' || lic?.paymentStatus === 'failed'
  const overrides = gov?.baseline?.overrides

  return (
    <div className="space-y-4">
      {err && <ErrorBanner>{err}</ErrorBanner>}
      {loadErr && (
        <LoadError onRetry={retryLoad} busy={retrying}>
          {gov ? 'The governance details could not be refreshed — what is shown below is from the last successful load.' : 'The governance details could not be loaded.'} {loadErr}
        </LoadError>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Lifecycle review */}
        <Card title="Lifecycle review" icon={BadgeCheck}>
          <div className="space-y-3 p-4">
            <p className="text-[12.5px] text-muted-foreground">
              {!gov && loadErr ? 'The review details could not be loaded, so nothing can be decided here yet.' : reviewable ? 'This event is awaiting review.' : `Review status: ${(gov?.review.reviewStatus ?? o.reviewStatus ?? '—').replace(/_/g, ' ')} (only a pending-review event can be reviewed).`}
            </p>
            <div className="flex flex-wrap gap-2">
              <Act icon={CheckCircle2} label="Approve" tone="emerald" disabled={!reviewable} busy={busy === 'review:approve'} onClick={() => void review('approve')} />
              <Act icon={XCircle} label="Reject" tone="red" disabled={!reviewable} busy={busy === 'review:reject'} onClick={() => void review('reject')} />
              <Act icon={RotateCcw} label="Request changes" tone="amber" disabled={!reviewable} busy={busy === 'review:request_changes'} onClick={() => void review('request_changes')} />
            </div>
            {gov && <ReviewDecisions review={gov.review} />}
          </div>
        </Card>

        {/* Moderation */}
        <Card title="Moderation" icon={ShieldAlert}>
          <div className="space-y-3 p-4">
            <p className="text-[12.5px] text-muted-foreground">Current: {modStatus.replace(/_/g, ' ')}</p>
            {moderation && (moderation.at
              ? (
                <dl className="space-y-1.5 text-[13px]">
                  <Row label="Last decision" value={fmtDate(moderation.at)} />
                  <Row label="Decided by" value={moderation.byName ?? (moderation.by ? `${moderation.by.slice(0, 10)}…` : 'not recorded')} />
                  <div><dt className="text-[12.5px] text-muted-foreground">Reason</dt><dd className="break-words text-foreground">{moderation.reason ?? 'None recorded'}</dd></div>
                </dl>
              )
              : <p className="text-[12.5px] text-muted-foreground">No moderation decision is recorded.</p>)}
            <p className="text-[12px] text-muted-foreground">Earlier decisions are in the governance history below.</p>
            <div className="flex flex-wrap gap-2">
              <Act icon={Ban} label="Take down" tone="red" disabled={modStatus === 'taken_down'} busy={busy === 'mod:take_down'} onClick={() => void moderate('take_down')} />
              <Act icon={PlayCircle} label="Restore" tone="emerald" disabled={modStatus === 'active'} busy={busy === 'mod:restore'} onClick={() => void moderate('restore')} />
              <Act icon={Activity} label="Under review" tone="amber" disabled={modStatus !== 'active'} busy={busy === 'mod:under_review'} onClick={() => void moderate('under_review')} />
            </div>
          </div>
        </Card>
      </div>

      <ServiceRestrictionsCard slug={slug} failed={!!loadErr} onRetry={retryLoad} gov={gov} o={o} getToken={getToken} onChanged={afterMutation} />

      <LicenceComplianceCard gov={gov} o={o} failed={!!loadErr} onRetry={retryLoad} />

      {/* Email delivery provider — ADMIN ONLY. Never rendered on any organizer surface. */}
      <Card title="Email delivery provider" icon={Mail}>
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12.5px] text-muted-foreground">Current:</span>
            <StatusPill tone={o.emailProvider === 'resend' ? 'info' : 'neutral'}>
              {o.emailProvider === 'resend' ? 'Resend' : 'Amazon SES'}
            </StatusPill>
          </div>
          <p className="text-[12.5px] text-muted-foreground">
            Controls which service carries this event&rsquo;s attendee email. Organizers cannot
            see or change this. If the selected provider is not configured, sending fails
            loudly &mdash; it never falls back to the other provider.
          </p>
          <div className="flex flex-wrap gap-2">
            <Act icon={Mail} label="Use Amazon SES" tone="emerald"
              disabled={o.emailProvider === 'ses'} busy={busy === 'emailProvider'}
              onClick={() => void changeEmailProvider('ses')} />
            <Act icon={Send} label="Use Resend"
              disabled={o.emailProvider === 'resend'} busy={busy === 'emailProvider'}
              onClick={() => void changeEmailProvider('resend')} />
          </div>
        </div>
      </Card>

      {/* Event coupons — SUPER ADMIN switch (RD-COUPON-SWITCH-01). */}
      <Card title="Event coupons" icon={TicketPercent}>
        <div className="space-y-3 p-4">
          {couponSwitch === undefined ? <Empty>Loading…</Empty> : couponSwitch === null ? (
            <LoadError onRetry={retryLoad} busy={retrying}>The coupon setting could not be loaded.</LoadError>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] text-muted-foreground">This event:</span>
                <StatusPill tone={couponSwitch.couponsDisabled ? 'warning' : 'success'}>
                  {couponSwitch.couponsDisabled ? 'Coupons off' : 'Coupons allowed'}
                </StatusPill>
                {couponSwitch.platformCouponsEnabled === false && <StatusPill tone="warning">Off across the platform</StatusPill>}
              </div>
              {couponSwitch.couponsDisabled && couponSwitch.reason && (
                <p className="text-[12.5px] text-muted-foreground">Reason: {couponSwitch.reason}</p>
              )}
              <p className="text-[12.5px] text-muted-foreground">
                While off, no coupon code is accepted for this event at checkout. The organizer&rsquo;s coupons
                are kept and work again when switched back on; orders already created keep their price.
              </p>
              <div className="flex flex-wrap gap-2">
                <Act icon={Ban} label="Turn coupons off" tone="amber"
                  disabled={couponSwitch.couponsDisabled} busy={busy === 'coupons'}
                  onClick={() => void setEventCoupons(false)} />
                <Act icon={CheckCircle2} label="Allow coupons" tone="emerald"
                  disabled={!couponSwitch.couponsDisabled} busy={busy === 'coupons'}
                  onClick={() => void setEventCoupons(true)} />
              </div>
            </>
          )}
        </div>
      </Card>

      {/* Participant documents — SUPER ADMIN switch for THIS event (RD-REG-DOCS-01, control 2 of 3). */}
      <Card title="Participant document uploads" icon={FileUp}>
        <div className="space-y-3 p-4">
          {docUploads === undefined ? <Empty>Loading…</Empty> : docUploads === null ? (
            <LoadError onRetry={retryLoad} busy={retrying}>The document upload setting could not be loaded.</LoadError>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12.5px] text-muted-foreground">This event:</span>
                <StatusPill tone={docUploads.enabled ? 'success' : 'neutral'}>
                  {docUploads.enabled ? 'Allowed' : 'Not allowed'}
                </StatusPill>
                {!docUploads.platformEnabled && (
                  <StatusPill tone="warning">{docUploads.platformStatus === 'unreadable' ? 'Platform setting unreadable' : 'Off across the platform'}</StatusPill>
                )}
                <StatusPill tone={docUploads.organizerAllows ? 'success' : 'neutral'}>
                  {docUploads.organizerAllows ? 'Organizer: on' : 'Organizer: off'}
                </StatusPill>
              </div>
              {docUploads.reason && (
                <p className="text-[12.5px] text-muted-foreground">Last reason: {docUploads.reason}</p>
              )}
              <p className="text-[12.5px] text-muted-foreground">
                Participants can upload documents only when this is allowed, the platform switch is on, and the
                organizer turns on File Uploads in the event&rsquo;s form. Changing this never changes the
                organizer&rsquo;s setting or any other event.
              </p>
              <div className="flex flex-wrap gap-2">
                <Act icon={CheckCircle2} label="Allow document uploads" tone="emerald"
                  disabled={docUploads.enabled} busy={busy === 'docUploads'}
                  onClick={() => void setEventDocumentUploads(true)} />
                <Act icon={Ban} label="Stop document uploads" tone="amber"
                  disabled={!docUploads.enabled} busy={busy === 'docUploads'}
                  onClick={() => void setEventDocumentUploads(false)} />
              </div>
            </>
          )}
        </div>
      </Card>

      {/* Publish governance baseline */}
      <Card title="Publish governance" icon={Fingerprint}>
        <div className="space-y-3 p-4 text-[13.5px]">
          {gov === null ? (loadErr ? <Empty>The publish governance record could not be loaded. Use Retry at the top of this tab.</Empty> : <CenterSpin />) : gov.baseline ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StatusPill tone="neutral">{gov.baseline.publishCount} publish(es)</StatusPill>
                {overrides?.publish && <StatusPill tone="info">publish override</StatusPill>}
                {overrides?.identity && <StatusPill tone="info">identity override</StatusPill>}
                {overrides?.registrationSafety && <StatusPill tone="info">reg-safety override</StatusPill>}
              </div>
              <dl className="grid grid-cols-2 gap-2">
                <Row label="Baseline name" value={gov.baseline.identity?.name ?? '—'} />
                <Row label="Baseline city" value={gov.baseline.identity?.city ?? '—'} />
                <Row label="Baseline type" value={gov.baseline.identity?.eventType ?? '—'} />
                <Row label="First published" value={fmtDate(gov.baseline.firstPublishedAt)} />
              </dl>
            </>
          ) : (
            <p className="text-muted-foreground">No governance baseline yet — captured on first governed publish.</p>
          )}
        </div>
      </Card>

      {/* Licence actions — the full EA-4 set. Offered only where they can apply: without a licence the server refuses every one. */}
      <Card title="Licence actions" icon={KeyRound}>
        <div className="space-y-3 p-4">
          {/* RD-SA-COMMERCE-P1 (P1-5) — the same refund-state panel as the Licenses and License Center drawers. */}
          {gov?.license?.refundState && (
            <LicenceRefundStatePanel
              state={gov.license.refundState}
              busy={busy === 'releaseRefundHold' || busy === 'completeRefund' || busy === 'acknowledgeRefundFailure'}
              onAcknowledgeFailure={() => void withReason('acknowledgeRefundFailure', {}, 'Acknowledge this failed refund? It records your decision only — nothing is refunded or restored.')}
              onRelease={() => void withReason('releaseRefundHold', {}, 'Release this licence’s refund hold? Only possible when Razorpay confirms no refund was issued and the hold is at least 15 minutes old.')}
              onComplete={() => void withReason('completeRefund', {}, 'Complete this refund? Only possible when Razorpay shows the full refund (or the wallet credit-back exists).', 'danger')}
            />
          )}
          {!lic ? (
            o.licenseUnavailable
              ? <LoadError onRetry={() => { retryLoad(); onChanged() }} busy={retrying}>The licence could not be read, so no licence action is offered.</LoadError>
              : <Empty>This event has no licence, so there is no licence action to take.</Empty>
          ) : <>
          <div className="flex flex-wrap gap-2">
            {lifecycle === 'active' && !refundedNotRestored
              ? <Act icon={PauseCircle} label="Suspend" tone="amber" busy={busy === 'suspend'} onClick={() => void withReason('suspend')} />
              : <Act icon={PlayCircle} label="Reactivate" tone="emerald" disabled={onHold} busy={busy === 'reactivate'} onClick={() => void withReason('reactivate', {}, 'Reactivate this licence?')} />}
            <Act icon={XCircle} label="Cancel" tone="red" disabled={lifecycle === 'cancelled'} busy={busy === 'cancel'} onClick={() => void withReason('cancel', {}, 'Cancel this licence?', 'danger')} />
            <Act icon={BadgeCheck} label="Mark paid" tone="emerald" disabled={!unpaid || capacityLicence} busy={busy === 'markPaymentReceived'} onClick={() => void withReason('markPaymentReceived', {}, 'Mark payment as received?')} />
            <Act icon={Undo2} label="Refund" tone="red" disabled={onHold || refunded} busy={busy === 'refund'} onClick={() => void refundLicence()} />
            <Act icon={RefreshCw} label="Reissue" disabled={onHold} busy={busy === 'reissue'} onClick={() => void withReason('reissue', {}, 'Reissue this licence?')} />
          </div>

          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Expiry &amp; consumption</p>
            <div className="flex flex-wrap gap-2">
              <Act icon={CalendarPlus} label="Extend expiry" disabled={lic.consumed} busy={busy === 'extendExpiry'} onClick={() => void promptDays('extendExpiry')} />
              <Act icon={CalendarMinus} label="Reduce expiry" disabled={lic.consumed} busy={busy === 'reduceExpiry'} onClick={() => void promptDays('reduceExpiry')} />
              <Act icon={CalendarX} label="Disable expiry" disabled={lic.consumed || !lic.expiresAt} busy={busy === 'disableExpiry'} onClick={() => void withReason('disableExpiry', {}, 'Make this licence perpetual (never expire)?')} />
              <Act icon={Zap} label="Force consume" tone="amber" disabled={lic.consumed} busy={busy === 'forceConsume'} onClick={() => void withReason('forceConsume', {}, 'Force-consume this licence, binding it to the event identity?', 'danger')} />
              <Act icon={RotateCcw} label="Reset licence" tone="red" disabled={!lic.consumed && !overrides?.publish && !overrides?.identity && !overrides?.registrationSafety} busy={busy === 'resetLicense'} onClick={() => void withReason('resetLicense', {}, 'Reset this licence (clears consumption + binding)? This is a powerful action.', 'danger')} />
            </div>
            {lic.consumed && <p className="mt-2 text-[12px] text-muted-foreground">This licence is used by the event, so it no longer expires and its expiry cannot be changed.</p>}
          </div>

          <div>
            <p className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Governance overrides</p>
            <div className="flex flex-wrap gap-2">
              <Act icon={Unlock} label={overrides?.publish ? 'Clear publish override' : 'Override publish'} disabled={!gov} busy={busy === 'overridePublish'} onClick={() => void withReason('overridePublish', { overrideEnabled: !overrides?.publish }, overrides?.publish ? 'Clear the force-publish override?' : 'Force-publish: bypass ALL governance for this event?', 'danger')} />
              <Act icon={Fingerprint} label={overrides?.identity ? 'Clear identity override' : 'Override identity'} disabled={!gov} busy={busy === 'overrideIdentity'} onClick={() => void withReason('overrideIdentity', { overrideEnabled: !overrides?.identity }, overrides?.identity ? 'Clear the identity-validation override?' : 'Bypass identity validation for this event?', 'danger')} />
              <Act icon={ShieldAlert} label={overrides?.registrationSafety ? 'Clear reg-safety override' : 'Override reg-safety'} disabled={!gov} busy={busy === 'overrideRegistrationSafety'} onClick={() => void withReason('overrideRegistrationSafety', { overrideEnabled: !overrides?.registrationSafety }, overrides?.registrationSafety ? 'Clear the registration-safety override?' : 'Bypass the registration-safety escalation?', 'danger')} />
            </div>
          </div>

          </>}

          <Link href="/admin/licenses" className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-primary hover:underline">
            <ExternalLink className="size-3.5" /> Open full Licence Console
          </Link>
        </div>
      </Card>

      {/* RD-E360-P5 — fetched only when opened, one page at a time. */}
      <HistoryCard key={`history-${reloadKey}`} slug={slug} getToken={getToken} startOpen={historyOpened} onOpen={() => setHistoryOpened(true)} />
    </div>
  )
}

// ─── Shared primitives ─────────────────────────────────────────────────────────

function AnalyticsGate({ loading, error, data, onRetry, children }: {
  loading: boolean; error: string | null; data: EventAnalytics | null
  onRetry: () => void; children: (a: EventAnalytics) => React.ReactNode
}) {
  if (error) return <div className="space-y-3"><ErrorBanner>{error}</ErrorBanner><button onClick={onRetry} className={btnOutline}><RefreshCw className="size-3.5" /> Retry</button></div>
  if (loading || !data) return <CenterSpin />
  return <>{children(data)}</>
}

function Act({ icon: Icon, label, onClick, busy, disabled, tone }: {
  icon: typeof KeyRound; label: string; onClick: () => void; busy?: boolean; disabled?: boolean
  tone?: 'emerald' | 'amber' | 'red'
}) {
  const toneCls = tone === 'emerald' ? 'hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700'
    : tone === 'amber' ? 'hover:border-amber-300 hover:bg-amber-50 hover:text-amber-700'
    : tone === 'red' ? 'hover:border-red-300 hover:bg-red-50 hover:text-red-700'
    : 'hover:bg-muted'
  return (
    <button onClick={onClick} disabled={busy || disabled}
      className={cn('inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-[12.5px] font-medium text-foreground transition-colors disabled:opacity-40', toneCls)}>
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Icon className="size-3.5" />}{label}
    </button>
  )
}
