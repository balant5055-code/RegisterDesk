'use client'

// P2.1B · one Financial Operations metric (lib/finance/metric.ts). Every state renders distinctly — a failed or
// unavailable metric shows "—" with its reason, never ₹0; a lower bound reads "at least"; the basis and the calculation
// time are one click away on every tile.

import type { ReactNode } from 'react'
import { StatusPill, type PillTone } from '@/components/admin'
import { formatCompactINR } from '@/lib/finance/format'
import type { Metric, MetricState } from '@/lib/finance/metric'

export const STATE_LABEL: Record<MetricState, string> = {
  exact: 'Exact', lower_bound: 'Lower bound', incomplete: 'Incomplete', unavailable: 'Unavailable', failed: 'Failed',
}
const STATE_TONE: Record<MetricState, PillTone> = {
  exact: 'success', lower_bound: 'warning', incomplete: 'warning', unavailable: 'neutral', failed: 'danger',
}

/** Exact rupees with paise (en-IN grouping) — used in titles / details where the compact form would hide precision. */
export function fullINR(paise: number): string {
  const neg = paise < 0, abs = Math.abs(Math.round(paise))
  return `${neg ? '−' : ''}₹${Math.floor(abs / 100).toLocaleString('en-IN')}.${String(abs % 100).padStart(2, '0')}`
}

export function istTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '—' : `${d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} IST`
}

export function StatePill({ state }: { state: MetricState }) {
  return <StatusPill tone={STATE_TONE[state]}>{STATE_LABEL[state]}</StatusPill>
}

/** The headline value of a metric: "—" unless it has a value; "at least" for a lower bound. */
export function MetricValue({ m }: { m: Metric }) {
  if (m.state === 'failed' || m.state === 'unavailable') return <span className="text-muted-foreground">—</span>
  if (m.unit === 'count') return <span>{m.count ?? '—'}</span>
  if (m.valuePaise === null) return <span className="text-muted-foreground">—</span>
  return (
    <span title={fullINR(m.valuePaise)}>
      {m.state === 'lower_bound' && <span className="mr-1 text-[12px] font-medium text-amber-700 dark:text-amber-300">at least</span>}
      {formatCompactINR(m.valuePaise)}
    </span>
  )
}

export function MetricBasis({ m }: { m: Metric }) {
  return (
    <details className="group mt-3 text-[12px] text-muted-foreground">
      <summary className="cursor-pointer select-none font-medium text-foreground/80 hover:text-foreground">How this is calculated</summary>
      <div className="mt-1.5 space-y-1">
        <p>{m.basis}</p>
        <p>Calculated {istTime(m.calculatedAt)}{m.valuePaise !== null && m.unit !== 'count' ? ` · ${fullINR(m.valuePaise)}` : ''}{m.count !== null ? ` · ${m.count} record${m.count === 1 ? '' : 's'}` : ''}</p>
        {m.issues.length > 0 && <ul className="list-disc pl-4">{m.issues.map(i => <li key={i}>{i}</li>)}</ul>}
      </div>
    </details>
  )
}

export function MetricTile({ label, letter, m, children }: { label: string; letter: string; m: Metric; children?: ReactNode }) {
  return (
    <section aria-label={label} className="flex flex-col rounded-xl border border-border bg-card p-4 shadow-sm">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[12px] font-medium text-muted-foreground"><span className="mr-1.5 font-mono text-[11px] text-muted-foreground/70">{letter}</span>{label}</p>
        <StatePill state={m.state} />
      </div>
      <p className="mt-1.5 text-[22px] font-bold leading-tight tracking-tight text-foreground tabular-nums"><MetricValue m={m} /></p>
      {m.upperBoundPaise !== undefined && m.state === 'lower_bound' && (
        <p className="text-[12px] text-muted-foreground tabular-nums">
          at most {m.upperBoundPaise === null ? '— (unavailable)' : <span title={fullINR(m.upperBoundPaise)}>{formatCompactINR(m.upperBoundPaise)}</span>}
        </p>
      )}
      {(m.state === 'failed' || m.state === 'unavailable') && m.issues[0] && (
        <p className={m.state === 'failed' ? 'text-[12px] text-rose-700 dark:text-rose-300' : 'text-[12px] text-muted-foreground'}>{m.state === 'failed' ? 'Could not be calculated — not zero. ' : ''}{m.issues[0]}</p>
      )}
      {children && <div className="mt-2 space-y-0.5 text-[12px] text-muted-foreground tabular-nums">{children}</div>}
      <MetricBasis m={m} />
    </section>
  )
}

/** A compact "label · value (state)" line for sub-figures and exception rows. */
export function MetricLine({ label, m, note }: { label: string; m: Metric; note?: string }) {
  const amount = m.unit === 'count' || m.valuePaise === null ? null : m.valuePaise
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border/60 py-2 last:border-0">
      {/* the label column takes the free width (and wraps its own text); the figures stay right-aligned on the same row
          until the row is genuinely too narrow (mobile), where they drop below */}
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-[13px] text-foreground">{label}</p>
        {note && <p className="text-[11.5px] text-muted-foreground">{note}</p>}
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-3 text-[13px] tabular-nums">
        <span className="text-muted-foreground">{m.state === 'failed' || m.state === 'unavailable' || m.count === null ? '—' : `${m.count}`}</span>
        {m.unit !== 'count' && (
          <span className="min-w-[6rem] text-right font-semibold text-foreground" title={amount !== null ? fullINR(amount) : undefined}>
            {m.state === 'failed' || m.state === 'unavailable' || amount === null ? '—' : `${m.state === 'lower_bound' ? '≥ ' : ''}${formatCompactINR(amount)}`}
          </span>
        )}
        <span title={[m.basis, ...m.issues].join(' · ')}><StatePill state={m.state} /></span>
      </div>
    </div>
  )
}
