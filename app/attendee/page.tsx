'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter }           from 'next/navigation'
import Link                    from 'next/link'
import { ClipboardList, Ticket, Heart, Award, ChevronRight } from 'lucide-react'
import { cn }                  from '@/lib/utils/cn'
import { AttendeePageHeader, ErrorState, fmtDate, fmtINR, StatusBadge } from '@/components/attendee/ui'
import type { AttendeeSummary } from '@/lib/attendee/data'
import { loadAttendeeDashboard, type DashboardLists } from '@/lib/attendee/dashboardLoad'
import { currentAttendeeLocation } from '@/lib/attendee/sessionExpiry'

// P-1: the totals come from /api/attendee/summary (server-side COUNT aggregation — accurate
// past any page size), and "Recent activity" needs only the newest few of each list, so the
// lists are fetched with a small limit instead of up to 100 records each.
//
// M1-3: the load lives in lib/attendee/dashboardLoad — if any of its four requests answers 401
// the attendee is sent ONCE to /attendee/login?next=<this page>; other failures behave as before.
type Loaded = DashboardLists

export default function AttendeeDashboard() {
  const [data,         setData]         = useState<Loaded | null>(null)
  const [summary,      setSummary]      = useState<AttendeeSummary | null>(null)
  const [loading,      setLoading]      = useState(true)
  const [error,        setError]        = useState<string | null>(null)
  const [summaryError, setSummaryError] = useState<string | null>(null)

  const router  = useRouter()
  const mounted = useRef(false)
  const loadId  = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const load = useCallback(() => {
    const id = ++loadId.current
    setLoading(true); setError(null); setSummaryError(null)
    void loadAttendeeDashboard({
      replace:     href => router.replace(href),
      currentPath: () => currentAttendeeLocation(),
      isCurrent:   () => mounted.current && id === loadId.current,
    }).then(out => {
      if (out.kind !== 'loaded') return   // leaving for login, or stale — keep the loading state
      // The totals fail independently: a failed count is shown as unavailable, never as 0,
      // and does not hide recent activity.
      setSummary(out.summary)
      setSummaryError(out.summaryError)
      if (out.lists) setData(out.lists)
      setError(out.listsError)
      setLoading(false)
    })
  }, [router])

  // Deferred so the fetch's setState calls don't run synchronously in the effect.
  useEffect(() => {
    const t = setTimeout(load, 0)
    return () => clearTimeout(t)
  }, [load])

  const cards = [
    { label: 'Registrations', href: '/attendee/registrations', icon: ClipboardList, count: summary?.registrations },
    { label: 'Tickets',       href: '/attendee/tickets',       icon: Ticket,        count: summary?.tickets },
    { label: 'Donations',     href: '/attendee/donations',     icon: Heart,         count: summary?.donations },
    { label: 'Certificates',  href: '/attendee/certificates',  icon: Award,         count: summary?.certificates },
  ]

  return (
    <div>
      <AttendeePageHeader title="My Account" subtitle="Your registrations, tickets, donations, and certificates." />

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {cards.map(c => (
          <Link key={c.label} href={c.href}
            className="group flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 transition-colors hover:border-primary/40">
            <div className="flex items-center justify-between">
              <div className="flex size-9 items-center justify-center rounded-xl bg-primary/[0.08] text-primary">
                <c.icon className="size-4.5 size-[18px]" aria-hidden />
              </div>
              <ChevronRight className="size-4 text-muted-foreground/40 transition-transform group-hover:translate-x-0.5" aria-hidden />
            </div>
            <div>
              <p className="text-[24px] font-bold leading-none text-foreground">
                {loading ? <span className="inline-block h-6 w-8 animate-pulse rounded bg-muted" /> : (c.count ?? '—')}
              </p>
              <p className="mt-1 text-[13px] text-muted-foreground">{c.label}</p>
            </div>
          </Link>
        ))}
      </div>

      {!loading && summaryError && !error && (
        <p className="mt-3 flex items-center gap-2 text-[12.5px] text-muted-foreground" role="status">
          {summaryError}
          <button type="button" onClick={load} className="font-medium text-foreground underline-offset-2 hover:underline">Retry</button>
        </p>
      )}

      {error && <div className="mt-5"><ErrorState message={error} onRetry={load} /></div>}

      {/* Recent activity */}
      {!error && (
        <section className="mt-6">
          <h2 className="mb-2.5 text-[13px] font-semibold uppercase tracking-wider text-muted-foreground">Recent activity</h2>
          {loading ? (
            <div className="space-y-2.5">{Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-14 animate-pulse rounded-xl border border-border bg-muted/30" />)}</div>
          ) : (
            <RecentActivity data={data!} />
          )}
        </section>
      )}
    </div>
  )
}

type ActivityItem = { key: string; icon: React.ElementType; title: string; meta: string; date: string | null; status?: string; href: string }

function RecentActivity({ data }: { data: Loaded }) {
  const items: ActivityItem[] = [
    ...data.registrations.map(r => ({ key: `r_${r.registrationId}`, icon: ClipboardList, title: r.eventName || 'Event', meta: 'Registration', date: r.registeredAt, status: r.status, href: '/attendee/registrations' })),
    ...data.donations.map(d => ({ key: `d_${d.donationId}`, icon: Heart, title: d.campaignName || 'Campaign', meta: fmtINR(d.amount), date: d.donatedAt, status: d.status, href: '/attendee/donations' })),
    ...data.certificates.map(c => ({ key: `c_${c.certificateId}`, icon: Award, title: c.eventName || 'Certificate', meta: 'Certificate', date: c.issuedAt, href: '/attendee/certificates' })),
  ]
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))
    .slice(0, 6)

  if (items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-border py-14 text-center">
        <p className="text-[14px] font-medium text-foreground">Nothing here yet</p>
        <p className="text-[13px] text-muted-foreground">Your registrations and donations will appear here.</p>
      </div>
    )
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      {items.map(it => (
        <Link key={it.key} href={it.href} className={cn('flex items-center gap-3 border-b border-border/40 px-4 py-3 last:border-0 hover:bg-muted/20')}>
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 text-muted-foreground"><it.icon className="size-4" aria-hidden /></div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13.5px] font-medium text-foreground">{it.title}</p>
            <p className="text-[12px] text-muted-foreground">{it.meta} · {fmtDate(it.date)}</p>
          </div>
          {it.status && <StatusBadge status={it.status} />}
        </Link>
      ))}
    </div>
  )
}
