'use client'

// P2.1C · Settlement detail drawer — nine sections, each requested SEPARATELY from
// GET /api/admin/finance/settlement-queue/[ptxId]?section=…, so each one loads, empties and fails on its own.
// READ-ONLY: there is no action in this drawer. A failed section shows why and no data — never an empty list or ₹0.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { getAuth } from 'firebase/auth'
import { X } from 'lucide-react'
import { StatusPill } from '@/components/admin'
import { StatePill, fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import type { SettlementDetailResponse } from '@/app/api/admin/finance/settlement-queue/[ptxId]/route'
import type { MetricState } from '@/lib/finance/metric'
import type { QueueRow } from '@/lib/settlements/settlementQueue'
import { HOLD_LABEL, STATUS_LABEL } from '@/lib/settlements/settlementQueueLabels'

const SECTIONS = [
  { key: 'breakdown', title: 'Financial breakdown' },
  { key: 'payment', title: 'Original payment references' },
  { key: 'refunds', title: 'Refund deductions' },
  { key: 'partials', title: 'Partial refund reversals' },
  { key: 'liabilities', title: 'Cancellation liabilities' },
  { key: 'holds', title: 'Settlement holds and reasons' },
  { key: 'releases', title: 'Release history' },
  { key: 'payouts', title: 'Organizer-level payout context' },
  { key: 'audit', title: 'Audit history' },
] as const
type Key = (typeof SECTIONS)[number]['key']
type Loaded = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; res: SettlementDetailResponse }

type J = Record<string, unknown>
const money = (v: unknown) => (typeof v === 'number' ? fullINR(v) : <span className="text-muted-foreground">—</span>)
const when = (v: unknown) => (typeof v === 'string' ? istTime(v) : '—')
const txt = (v: unknown) => (typeof v === 'string' && v ? v : '—')
const arr = (v: unknown): J[] => (Array.isArray(v) ? (v as J[]) : [])

function KV({ k, v }: { k: string; v: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/50 py-1 text-[12.5px] last:border-0">
      <dt className="text-muted-foreground">{k}</dt><dd className="text-right font-medium text-foreground tabular-nums break-all">{v}</dd>
    </div>
  )
}
const None = ({ children = 'None recorded.' }: { children?: ReactNode }) => <p className="text-[12.5px] text-muted-foreground">{children}</p>

function List({ items, render }: { items: J[]; render: (x: J) => ReactNode }) {
  if (!items.length) return <None />
  return <ul className="space-y-1.5">{items.map((x, i) => <li key={String(x.id ?? i)} className="rounded-lg border border-border/60 px-2.5 py-1.5 text-[12.5px]">{render(x)}</li>)}</ul>
}

function Body({ k, data }: { k: Key; data: J | null }) {
  if (!data) return <None>No data.</None>
  if (k === 'breakdown') {
    const r = data.row as QueueRow, a = r.amounts
    return (
      <dl>
        <KV k="Status" v={<>{STATUS_LABEL[r.status]}{r.holdKinds.length ? ` · ${r.holdKinds.map(h => HOLD_LABEL[h]).join(', ')}` : ''}</>} />
        <KV k="Gross collection" v={money(a.grossPaise)} />
        <KV k="Platform fee (base)" v={money(data.platformFeeBasePaise)} />
        <KV k="Platform fee (GST)" v={money(data.platformFeeGstPaise)} />
        <KV k="Platform fees (total)" v={money(a.platformFeePaise)} />
        <KV k={a.gatewayFeeBasis === 'estimated' ? 'Gateway fees (estimate)' : 'Gateway fees'} v={money(a.gatewayFeePaise)} />
        {a.gatewayFeeBasis === 'actual' && <KV k="of which gateway GST" v={money(data.gatewayTaxPaise)} />}
        <KV k="Organizer net" v={money(a.netPaise)} />
        <KV k="Manual refund reversals" v={money(data.manualReversalPaise)} />
        <KV k="Partial refund reversals" v={money(data.partialReversalPaise)} />
        <KV k="Releasable (release job amount)" v={money(a.releasablePaise)} />
        <KV k="Held" v={money(a.heldPaise)} />
        <KV k="Released" v={r.release === 'missing' ? 'Release record missing' : money(r.releasedPaise)} />
        <KV k="Clawback recovered at release" v={money(r.clawbackPaise)} />
        <KV k="Remaining payable" v={a.remaining.kind === 'organizer_level' ? 'Organizer-level' : a.remaining.kind === 'not_payable' ? 'Not payable (reversed)' : money(a.remaining.paise)} />
      </dl>
    )
  }
  if (k === 'payment') {
    const intent = data.intent as J | null
    return (
      <dl>
        <KV k="Gateway payment" v={txt(data.gatewayPaymentId)} /><KV k="Gateway order" v={txt(data.gatewayOrderId)} />
        <KV k="Provider" v={txt(data.provider)} /><KV k="Source" v={`${txt(data.sourceType)} · ${txt(data.sourceId)}`} />
        <KV k={data.entityType === 'campaign' ? 'Campaign' : 'Event'} v={txt(data.entityId)} />
        <KV k="Payer" v={`${txt(data.payerName)} · ${txt(data.payerEmail)}`} /><KV k="Paid" v={when(data.paidAt)} />
        <KV k="Fee model · plan" v={`${txt(data.feeModel)} · ${txt(data.planTier)}`} />
        <KV k="Payment intent" v={intent ? `${txt(intent.id)} · ${intent.exists ? txt(intent.status) : 'not found'}` : '—'} />
      </dl>
    )
  }
  if (k === 'refunds') {
    const sources = arr(data.sources)
    if (!sources.length) return <None>No refund source applies to this payment.</None>
    return (
      <div className="space-y-2">
        {sources.map(s => (
          <div key={String(s.label)}>
            <p className="mb-1 flex items-center gap-2 text-[12px] font-semibold text-foreground">{txt(s.label)} <StatePill state={s.state as MetricState} /></p>
            {s.state === 'failed' ? <None>Could not be read — not “none”.</None>
              : <List items={arr(s.items)} render={x => <span className="flex justify-between gap-2"><span>{txt(x.source)} · {txt(x.kind)} · {txt(x.status)} · {when(x.createdAt)}</span><span className="font-medium tabular-nums">{money(x.amountPaise)}</span></span>} />}
          </div>
        ))}
      </div>
    )
  }
  if (k === 'partials') {
    const c = data.cumulative as J
    return (
      <div className="space-y-2">
        <dl><KV k="Cumulative manual reversal (on the row)" v={money(c?.manualReversedNetPaise)} /><KV k="Cumulative partial reversal (on the row)" v={money(c?.partialReversedNetPaise)} /><KV k="Partial refunds — gross refunded" v={money(c?.partialRefundedGrossPaise)} /></dl>
        <p className="text-[12px] font-semibold">Reversal rows</p>
        <List items={arr(data.reversalRows)} render={x => <span className="flex justify-between gap-2"><span>{txt(x.method)} · {txt(x.refundId)} · {when(x.createdAt)}</span><span className="tabular-nums">{money(x.netPaise)}</span></span>} />
        <p className="text-[12px] font-semibold">Refund operations on the payment intent</p>
        {data.operations === null ? <None>Could not be read — not “none”.</None>
          : <List items={arr(data.operations)} render={x => <span className="flex justify-between gap-2"><span>{txt(x.kind)} · {txt(x.status)} · {txt(x.refundId)}</span><span className="tabular-nums">{money(x.amountPaise)}</span></span>} />}
      </div>
    )
  }
  if (k === 'liabilities') {
    const l = data.liability as J | null
    if (!l) return <None>No cancellation liability for this registration.</None>
    return <dl><KV k="Liability" v={txt(l.id)} /><KV k="Status" v={txt(l.status)} /><KV k="Charged" v={money(l.chargedPaise)} /><KV k="Refunds recorded" v={String(l.refunds ?? '—')} /><KV k="Resolution" v={txt(l.resolution)} /><KV k="Opened" v={when(l.createdAt)} /></dl>
  }
  if (k === 'holds') {
    return (
      <div className="space-y-2">
        <dl><KV k="Release status" v={txt(data.releaseStatus)} /></dl>
        <p className="text-[12px] font-semibold">Hold markers on the settlement</p>
        <List items={arr(data.markers)} render={x => <span>{txt(x.kind)} · {txt(x.reason)}{arr(x.refs).length ? ` · ${arr(x.refs).join(', ')}` : ''} · {when(x.heldAt)}</span>} />
        <p className="text-[12px] font-semibold">Payment disputes</p>
        <List items={arr(data.disputes)} render={x => <span className="flex justify-between gap-2"><span>{txt(x.id)} · {txt(x.status)} · {x.holdActive ? `active ${txt(x.protection)}` : 'no active hold'}{x.reviewOpen ? ' · review open' : ''}</span><span className="tabular-nums">{money(x.amountPaise)}</span></span>} />
      </div>
    )
  }
  if (k === 'releases') {
    const at = data.attempts as J | null
    return (
      <div className="space-y-2">
        <dl><KV k="Release status" v={txt(data.releaseStatus)} /><KV k="Released at (on the row)" v={when(data.releasedAt)} /></dl>
        <p className="text-[12px] font-semibold">Release records</p>
        <List items={arr(data.records)} render={x => <span className="flex justify-between gap-2"><span>{when(x.releasedAt)} · held {String(x.daysHeld ?? '—')} days · clawback {typeof x.recoveredClawbackPaise === 'number' ? fullINR(x.recoveredClawbackPaise) : '—'} · credited {typeof x.creditedAvailablePaise === 'number' ? fullINR(x.creditedAvailablePaise) : '—'}</span><span className="tabular-nums">{money(x.amountPaise)}</span></span>} />
        <p className="text-[12px] font-semibold">Refused or failed release attempts</p>
        {at ? <dl><KV k="Status" v={txt(at.status)} /><KV k="Attempts" v={String(at.attempts ?? '—')} /><KV k="Last code · outcome" v={`${txt(at.lastCode)} · ${txt(at.lastOutcome)}`} /><KV k="Last attempt" v={when(at.lastAttemptAt)} /></dl> : <None />}
      </div>
    )
  }
  if (k === 'payouts') {
    return (
      <div className="space-y-2">
        <p role="note" className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[12px] font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-300">{txt(data.label)}</p>
        <List items={arr(data.requests)} render={x => <span className="flex justify-between gap-2"><span>{txt(x.status)} · requested {when(x.requestedAt)}{x.paidAt ? ` · paid ${when(x.paidAt)}` : ''}{x.utrNumber ? ` · UTR ${txt(x.utrNumber)}` : ''}</span><span className="tabular-nums">{money(x.amountPaise)}</span></span>} />
      </div>
    )
  }
  return <List items={arr(data.entries)} render={x => <span>{when(x.createdAt)} · {txt(x.action)} · {txt(x.entityType)} {txt(x.entityId)} · {txt(x.actorRole)}{x.reason ? ` · “${txt(x.reason)}”` : ''}</span>} />
}

export function SettlementDetailDrawer({ ptxId, onClose }: { ptxId: string; onClose: () => void }) {
  const [sections, setSections] = useState<Record<string, Loaded>>({})
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let alive = true
    closeRef.current?.focus()
    for (const s of SECTIONS) {
      void (async () => {
        let next: Loaded
        try {
          const user = getAuth().currentUser
          const token = user ? await user.getIdToken() : ''
          const res = await fetch(`/api/admin/finance/settlement-queue/${encodeURIComponent(ptxId)}?section=${s.key}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
          const body = await res.json().catch(() => ({})) as SettlementDetailResponse & { error?: string }
          next = res.ok ? { status: 'ok', res: body } : { status: 'error', error: body.error ?? `HTTP ${res.status}` }
        } catch (e) { next = { status: 'error', error: e instanceof Error ? e.message : 'Network error' } }
        if (alive) setSections(prev => ({ ...prev, [s.key]: next }))
      })()
    }
    return () => { alive = false }
  }, [ptxId])

  return (
    <>
      <div className="fixed inset-0 z-40 bg-black/40" onClick={onClose} aria-hidden />
      <div
        role="dialog" aria-modal aria-label={`Settlement ${ptxId}`}
        onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}
        className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-background shadow-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <p className="text-[15px] font-bold text-foreground">Settlement detail</p>
            <p className="truncate font-mono text-[12px] text-muted-foreground">{ptxId}</p>
            <p className="mt-0.5 text-[12px] text-muted-foreground">Read-only — actions stay in the Finance Console.</p>
          </div>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close settlement detail"
            className="flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/60">
            <X className="size-4" aria-hidden />
          </button>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4">
          {SECTIONS.map(s => {
            const l = sections[s.key] ?? { status: 'loading' as const }
            return (
              <section key={s.key} aria-label={s.title} className="rounded-xl border border-border bg-card p-3.5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-[13px] font-semibold text-foreground">{s.title}</h3>
                  {l.status === 'ok' ? <StatePill state={l.res.section.state} /> : l.status === 'error' ? <StatusPill tone="danger">Failed</StatusPill> : <StatusPill tone="neutral">Loading</StatusPill>}
                </div>
                {l.status === 'loading' && <div className="h-10 animate-pulse rounded-lg bg-muted" aria-label="Loading" />}
                {l.status === 'error' && <p className="text-[12.5px] text-rose-700 dark:text-rose-300">Could not be loaded ({l.error}). Nothing is shown rather than a wrong figure.</p>}
                {l.status === 'ok' && (
                  <>
                    {l.res.section.state === 'failed'
                      ? <p className="text-[12.5px] text-rose-700 dark:text-rose-300">Could not be read — not “none”.</p>
                      : <Body k={s.key} data={l.res.section.data as J | null} />}
                    {l.res.section.issues.length > 0 && (
                      <ul className="mt-2 list-disc pl-4 text-[12px] text-amber-800 dark:text-amber-300">{l.res.section.issues.map(i => <li key={i}>{i}</li>)}</ul>
                    )}
                    <details className="mt-2 text-[11.5px] text-muted-foreground">
                      <summary className="cursor-pointer select-none">Source</summary>
                      <p className="mt-1">{l.res.section.basis} · read {istTime(l.res.section.calculatedAt)}</p>
                    </details>
                  </>
                )}
              </section>
            )
          })}
        </div>
      </div>
    </>
  )
}
