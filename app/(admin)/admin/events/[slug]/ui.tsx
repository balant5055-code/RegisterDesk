'use client'

// RD-E360-P2 · the Event 360 page's shared visual primitives, moved verbatim out of PageClient.tsx so the
// Operations / Business service sections (ServiceSections.tsx) reuse them instead of re-implementing them.

import Link from 'next/link'
import { Loader2, ExternalLink, RefreshCw, ShieldAlert, type LucideIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ErrorBanner } from '@/components/admin'
import { SERVICE_RESTRICTION_LABEL, type RestrictableService } from '@/lib/events/serviceRestrictions'

// RD-CLOSE — a withheld (null) amount — financial fields are Super Admin only — reads '—', never ₹0.
export const rupees = (p: number | null | undefined): string => (typeof p === 'number' ? `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 0 })}` : '—')

export const num = (n: number): string => n.toLocaleString('en-IN')

export const btnOutline = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-[13px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50'

export function SectionTitle({ id, title, hint }: { id: string; title: string; hint: string }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 id={id} className="text-[14px] font-semibold tracking-tight text-foreground">{title}</h2>
      <span className="text-[11.5px] text-muted-foreground">{hint}</span>
    </div>
  )
}

export function Meter({ percent, barClass }: { percent: number | null; barClass?: string }) {
  if (percent == null) return null
  const w = Math.max(0, Math.min(100, percent))
  return (
    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={w} aria-label={`${percent}% used`}>
      <div className={cn('h-full rounded-full', barClass ?? (w >= 100 ? 'bg-red-500' : w >= 90 ? 'bg-amber-500' : 'bg-primary'))} style={{ width: `${w}%` }} />
    </div>
  )
}

export function Figure({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md bg-muted/40 px-2 py-1.5">
      <dt className="text-[10.5px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 font-semibold text-foreground tabular-nums">{value}</dd>
    </div>
  )
}

export function CenterSpin() {
  return <div className="flex justify-center py-16"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
}

/** RD-E360-P7 — a request that FAILED, with the way to run it again. Never replaced by, or shown with, an empty-state message. */
export function LoadError({ children, onRetry, busy }: { children: React.ReactNode; onRetry: () => void; busy?: boolean }) {
  return (
    <div className="space-y-2">
      <ErrorBanner>{children}</ErrorBanner>
      <button type="button" className={btnOutline} onClick={onRetry} disabled={busy}>
        {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <RefreshCw className="size-3.5" aria-hidden />}Retry
      </button>
    </div>
  )
}

export function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-[13px] text-muted-foreground">{children}</p>
}

export function Kpi({ icon: Icon, label, value }: { icon: LucideIcon; label: string; value: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-3.5">
      <div className="flex items-center gap-1.5 text-muted-foreground"><Icon className="size-3.5" aria-hidden /><span className="line-clamp-2 text-[11px] font-medium uppercase leading-tight tracking-wide">{label}</span></div>
      <p className="mt-1.5 truncate text-[19px] font-bold tabular-nums text-foreground" title={value}>{value}</p>
    </div>
  )
}

export function Card({ title, icon: Icon, children }: { title: string; icon?: LucideIcon; children: React.ReactNode }) {
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        {Icon && <Icon className="size-4 text-muted-foreground" aria-hidden />}
        <h2 className="text-[13.5px] font-semibold text-foreground">{title}</h2>
      </header>
      {children}
    </section>
  )
}

/** A long LABEL wraps (it gives way first), so its value is never pushed out of view; a long value is cut with its full text in the title. */
export function Row({ label, value, icon: Icon, mono }: { label: string; value: string; icon?: LucideIcon; mono?: boolean }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <dt className="inline-flex items-center gap-1.5 shrink-[9999] text-[12.5px] text-muted-foreground">{Icon && <Icon className="size-3.5" aria-hidden />}{label}</dt>
      <dd className={cn('min-w-0 truncate text-right font-medium text-foreground', mono && 'font-mono text-[12px]')} title={value}>{value}</dd>
    </div>
  )
}

/** RD-E360-P6 — one day/month label for every daily chart, and a stored state without its underscores. */
export const dayLabel = (date: string) => `${Number(date.slice(8))}/${Number(date.slice(5, 7))}`
export const stateText = (s: string) => s.replace(/_/g, ' ')

const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

/** RD-E360-P6 — which days a daily chart covers, and where recording began when that is inside the period. */
export function periodText(p: { from: string; to: string; coverageSince?: string | null; coveragePartial?: boolean }): string {
  return `${day(p.from)} to ${day(p.to)}, India time${p.coveragePartial && p.coverageSince ? `. Daily recording began on ${day(p.coverageSince)}` : ''}`
}

/** RD-E360-P6 — what a Super Admin has stopped for this event, beside the figures it explains. Nothing when unrestricted. */
export function RestrictionNotice({ restricted, onGoto }: { restricted: RestrictableService[] | null | undefined; onGoto: () => void }) {
  if (!restricted?.length) return null
  return (
    <div role="note" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12.5px] text-amber-900">
      <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
      <span><strong>Restricted by admin:</strong> {restricted.map(s => SERVICE_RESTRICTION_LABEL[s]).join(', ')}. New use is stopped; the figures below include earlier use.</span>
      <button type="button" onClick={onGoto} className="font-medium underline underline-offset-2">Open Governance</button>
    </div>
  )
}

export function DeepLink({ href, label, newTab }: { href: string; label: string; newTab?: boolean }) {
  return (
    <Link href={href} className={cn(btnOutline, 'justify-between')} {...(newTab ? { target: '_blank', rel: 'noreferrer' } : {})}>
      <span>{label}</span><ExternalLink className="size-3.5 text-muted-foreground" />
    </Link>
  )
}
