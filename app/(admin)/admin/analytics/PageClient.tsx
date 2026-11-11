'use client'

// Admin Analytics & Insights (RD-ANA-01) — platform-wide metrics from aggregation
// (no full scans). Reuses the shared admin primitives + chart components.

import { useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { Loader2, BarChart3, Building2, CalendarDays, Users, Banknote, KeyRound, Bell, Mail } from 'lucide-react'
import { AdminToolbar, TableFrame, THead, Th, TBody, Tr, Td, TableStateRow, ErrorBanner } from '@/components/admin'
import { Bars, HBars } from '@/components/analytics/Charts'
import type { AdminAnalytics } from '@/lib/analytics/adminAnalytics'
import type { LucideIcon } from 'lucide-react'

const rupees = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`

async function getToken(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

export default function AdminAnalyticsPage() {
  const [data, setData]     = useState<AdminAnalytics | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError]   = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const token = await getToken()
        const res = await fetch('/api/admin/analytics', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
        if (!res.ok) throw new Error(`Request failed (${res.status})`)
        const d = await res.json() as { analytics: AdminAnalytics }
        if (alive) setData(d.analytics)
      } catch (e) { if (alive) setError(e instanceof Error ? e.message : 'Failed to load analytics') }
      finally { if (alive) setLoading(false) }
    })()
    return () => { alive = false }
  }, [])

  return (
    <div className="space-y-5">
      <AdminToolbar title="Analytics" description="Platform revenue, growth, top organizers & events, and usage." icon={BarChart3} />
      {error && <ErrorBanner>{error}</ErrorBanner>}

      {loading || !data ? (
        <div className="flex justify-center py-20"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
      ) : (
        <>
          <PlatformRevenuePanel r={data.platformRevenue} />

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {/* PL-A7 · P2-15 — wallet lifetime counters (increment-only: refunds and disputes never reduce them). Relabelled to
                say what they are. Platform revenue (owner-defined, PL-A7 closure) is the panel above — never these counters. */}
            <Kpi icon={Banknote} label="Organizer gross (before refunds)" value={rupees(data.platform.lifetimeGrossPaise)} />
            <Kpi icon={Banknote} label="Fees recorded (before refunds)" value={rupees(data.platform.lifetimeFeesPaise)} />
            <Kpi icon={Banknote} label="Organizer net credited (before refunds)" value={rupees(data.platform.lifetimeNetPaise)} />
            <Kpi icon={Banknote} label="Pending settlement" value={rupees(data.platform.pendingSettlementPaise)} />
            <Kpi icon={Building2} label="Organizers" value={String(data.platform.organizers)} />
            <Kpi icon={CalendarDays} label="Published events" value={String(data.platform.publishedEvents)} />
            <Kpi icon={Users} label="Registrations" value={data.platform.totalRegistrations.toLocaleString('en-IN')} />
            <Kpi icon={KeyRound} label="License revenue" value={data.licenseSales.revenuePaise === null ? 'Unavailable' : rupees(data.licenseSales.revenuePaise)} />
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Platform growth — published events / day">
              <div className="p-4"><Bars data={data.growth.eventsByDay} /></div>
            </Card>
            <Card title="License sales by tier">
              <div className="p-4">
                {data.licenseSales.byTier.length ? <HBars data={data.licenseSales.byTier} /> : <p className="text-[13px] text-muted-foreground">No license sales yet.</p>}
                <div className="mt-3 flex gap-4 text-[12.5px] text-muted-foreground">
                  <span>Paid: <strong className="text-foreground">{data.licenseSales.paidCount ?? 'Unavailable'}</strong></span>
                  <span>Refunded: <strong className="text-foreground">{data.licenseSales.refundedCount ?? 'Unavailable'}</strong></span>
                </div>
              </div>
            </Card>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Top organizers by revenue">
              <TableFrame minWidth="min-w-[420px]">
                <THead><Th>Organizer</Th><Th align="right">Gross</Th><Th align="right">Net</Th></THead>
                <TBody>
                  {data.topOrganizers.length === 0 ? <TableStateRow colSpan={3}>No data.</TableStateRow>
                    : data.topOrganizers.map(o => (
                      <Tr key={o.uid}><Td className="font-medium text-foreground">{o.name}</Td><Td align="right" className="tabular-nums">{rupees(o.grossPaise)}</Td><Td align="right" className="tabular-nums">{rupees(o.netPaise)}</Td></Tr>
                    ))}
                </TBody>
              </TableFrame>
            </Card>
            <Card title="Top events by registrations">
              <TableFrame minWidth="min-w-[420px]">
                <THead><Th>Event</Th><Th align="right">Registrations</Th></THead>
                <TBody>
                  {data.topEvents.length === 0 ? <TableStateRow colSpan={2}>No data.</TableStateRow>
                    : data.topEvents.map(e => (
                      <Tr key={e.eventId}><Td className="font-medium text-foreground">{e.name}</Td><Td align="right" className="tabular-nums">{e.registrations.toLocaleString('en-IN')}</Td></Tr>
                    ))}
                </TBody>
              </TableFrame>
            </Card>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Kpi icon={Mail} label="Emails sent" value={data.communication.totalSent.toLocaleString('en-IN')} />
            <Kpi icon={Mail} label="Emails failed" value={data.communication.totalFailed.toLocaleString('en-IN')} />
            <Kpi icon={Bell} label="Reminders (total)" value={data.reminders.total.toLocaleString('en-IN')} />
            <Kpi icon={Bell} label="Reminders sent" value={data.reminders.sent.toLocaleString('en-IN')} />
          </div>
        </>
      )}
    </div>
  )
}

// PL-A7 closure — the ONE platform-revenue figure: platform fee BASE retained after actual reversals (server-computed from
// the ledger). GST and gateway fees are shown beside it only to say they are NOT in it; organizer money never is.
const REVENUE_REFUSAL: Record<string, string> = {
  attendee_pays_policy_not_implemented: 'Attendee-pays ledger rows exist, and the approved attendee-pays refund policy is not implemented yet — no figure is stated.',
  out_of_budget: 'Too many reversal rows to read in one pass — no figure is stated rather than a partial one.',
  parent_missing: 'A reversal row points at a sale that does not exist — no figure is stated until it is investigated.',
  charge_unknown: 'A partially refunded sale has no known charge — no figure is stated.',
  query_failed: 'The ledger could not be read.',
}
function PlatformRevenuePanel({ r }: { r: AdminAnalytics['platformRevenue'] }) {
  // exact to the paisa (this page's rupees() rounds to whole rupees)
  const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  return (
    <section className="rounded-xl border border-border bg-card p-4" data-testid="platform-revenue" aria-labelledby="pr-h">
      <p id="pr-h" className="text-[12px] font-medium text-muted-foreground">Platform revenue — platform fees retained after refunds &amp; disputes</p>
      {r.ok ? (
        <>
          <p className="mt-1 text-[22px] font-bold tabular-nums text-foreground">{rupees(r.platformRevenuePaise)}</p>
          <dl className="mt-2 grid gap-x-6 gap-y-1 text-[12.5px] sm:grid-cols-2">
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Platform fees recorded (excl. GST)</dt><dd className="tabular-nums">{rupees(r.feeBaseRecordedPaise)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">− Given up on full refunds / lost disputes</dt><dd className="tabular-nums">{rupees(r.fullReversalsPaise)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">− Given up on partial refunds / losses ({r.partiallyReversedSales})</dt><dd className="tabular-nums">{rupees(r.partialReversalsPaise)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Not included: GST on platform fees</dt><dd className="tabular-nums text-muted-foreground">{rupees(r.excluded.platformFeeGstPaise)}</dd></div>
            <div className="flex justify-between gap-3"><dt className="text-muted-foreground">Not included: gateway fees (estimate)</dt><dd className="tabular-nums text-muted-foreground">{rupees(r.excluded.gatewayFeeEstimatePaise)}</dd></div>
          </dl>
        </>
      ) : (
        <p role="alert" className="mt-1 text-[13px] text-amber-800 dark:text-amber-300">Unavailable. {REVENUE_REFUSAL[r.reason] ?? r.reason}</p>
      )}
    </section>
  )
}

function Kpi({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground"><Icon className="size-3.5" />{label}</div>
      <p className="mt-1 text-[20px] font-bold text-foreground">{value}</p>
    </div>
  )
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    // PL-A9B · P3-6 — min-w-0: a grid item otherwise grows to its table's min-width (420px) and the page scrolls
    // sideways on a phone; with it the card fits and the table scrolls inside its own frame
    <div className="min-w-0 rounded-xl border border-border bg-card">
      <div className="border-b border-border px-4 py-3"><p className="text-[14px] font-bold text-foreground">{title}</p></div>
      {children}
    </div>
  )
}
