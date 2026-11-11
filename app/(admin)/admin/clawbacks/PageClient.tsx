'use client'

import { useCallback, useEffect, useState } from 'react'
import { auth } from '@/lib/firebase/auth'
import { Loader2, X, Search, AlertTriangle } from 'lucide-react'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { useToast } from '@/components/ui/Toast'
import {
  AdminToolbar, StatusPill, TableFrame, THead, Th, TBody, Tr, Td, TableStateRow, ErrorBanner, LoadMoreButton,
} from '@/components/admin'
import type { PillTone } from '@/components/admin'
import { CLAWBACK_STATUS_LABELS, type ClawbackStatus, type ClawbackView } from '@/lib/clawbacks/types'
import type { DebtTotals } from '@/lib/settlements/debtTotals'

async function getToken(): Promise<string> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return u.getIdToken()
}

const inr = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN')}`
function fmt(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

const STATUS_TONE: Record<ClawbackStatus, PillTone> = {
  open:                'danger',
  partially_recovered: 'warning',
  recovered:           'success',
  waived:              'neutral',
}

function StatusBadge({ status }: { status: ClawbackStatus }) {
  return <StatusPill tone={STATUS_TONE[status]}>{CLAWBACK_STATUS_LABELS[status]}</StatusPill>
}

interface HistoryEntry { action: string; actorUid: string; metadata: unknown; createdAt: string | null }

// F-09 — a payment dispute row (GET /api/admin/disputes)
interface DisputeRow {
  disputeId: string; status: string | null; organizerUid: string | null; registrationId: string | null; amountPaise: number | null
  exposurePaise: number | null; protection: string | null; holdActive: boolean; reviewOpen: boolean; reviewReasons: string[]; updatedAt: string | null
}
// -1 = the aggregate could not be read
const inrOrUnknown = (p: number | undefined) => (typeof p !== 'number' || p < 0 ? 'unknown' : inr(p))
const countOrUnknown = (n: number | undefined) => (typeof n !== 'number' || n < 0 ? 'unknown' : String(n))

export default function AdminClawbacksPage() {
  const [items,   setItems]   = useState<ClawbackView[]>([])
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState<string | null>(null)
  const [statusF, setStatusF] = useState('')
  const [orgF,    setOrgF]     = useState('')
  const [applied, setApplied] = useState({ status: '', organizer: '' })
  // P2.2 · G6 — the cursor of the next page (null = every clawback matching the filters is loaded)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [moreLoading, setMoreLoading] = useState(false)

  const [totals,   setTotals]   = useState<DebtTotals | null>(null)
  const [disputes, setDisputes] = useState<DisputeRow[] | null>(null)
  // P2.3 · WS1 — disputes are paged through the server cursor (this list used to stop at the first 50 records)
  const [disputesCursor, setDisputesCursor] = useState<string | null>(null)
  const [disputesMore, setDisputesMore] = useState(false)
  const [pendingByOrg, setPendingByOrg] = useState<Record<string, number | null>>({})
  const [selected, setSelected] = useState<ClawbackView | null>(null)
  const [history,  setHistory]  = useState<HistoryEntry[]>([])
  const [busy,     setBusy]     = useState(false)
  const { confirm, prompt } = useConfirm()
  const { showToast } = useToast()

  const load = useCallback((f: { status: string; organizer: string }) => {
    setLoading(true); setError(null)
    ;(async () => {
      const token = await getToken()
      const qs = new URLSearchParams()
      if (f.status)    qs.set('status', f.status)
      if (f.organizer) qs.set('organizer', f.organizer.trim())
      const res = await fetch(`/api/admin/clawbacks?${qs.toString()}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`Request failed (${res.status})`)
      const body = await res.json() as { clawbacks: ClawbackView[]; nextCursor?: string | null; totals?: DebtTotals; organizerPendingPaise?: Record<string, number | null> }
      setTotals(body.totals ?? null)
      setNextCursor(body.nextCursor ?? null)
      setPendingByOrg(body.organizerPendingPaise ?? {})
      // F-09 — payment disputes holding funds or needing review (first page; totals above are platform-wide)
      const dres = await fetch('/api/admin/disputes?limit=50', { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      const dbody = dres.ok ? await dres.json() as { items: DisputeRow[]; nextCursor?: string | null } : null
      setDisputes(dbody ? dbody.items.filter(d => d.holdActive || d.reviewOpen) : null)
      setDisputesCursor(dbody?.nextCursor ?? null)
      return body.clawbacks
    })()
      .then(setItems)
      .catch(e => setError(e instanceof Error ? e.message : 'Failed to load clawbacks'))
      .finally(() => setLoading(false))
  }, [])

  // P2.2 · G6 — the next page, appended (same filters); a failure leaves the loaded rows untouched
  const loadMore = useCallback(async () => {
    if (!nextCursor) return
    setMoreLoading(true)
    try {
      const token = await getToken()
      const qs = new URLSearchParams({ cursor: nextCursor })
      if (applied.status)    qs.set('status', applied.status)
      if (applied.organizer) qs.set('organizer', applied.organizer.trim())
      const res = await fetch(`/api/admin/clawbacks?${qs.toString()}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`Request failed (${res.status})`)
      const body = await res.json() as { clawbacks: ClawbackView[]; nextCursor?: string | null; organizerPendingPaise?: Record<string, number | null> }
      setItems(prev => [...prev, ...body.clawbacks])
      setPendingByOrg(prev => ({ ...prev, ...(body.organizerPendingPaise ?? {}) }))
      setNextCursor(body.nextCursor ?? null)
    } catch (e) {
      setError(e instanceof Error ? `More clawbacks could not be loaded (${e.message}). The rows below are unchanged.` : 'More clawbacks could not be loaded.')
    } finally { setMoreLoading(false) }
  }, [nextCursor, applied])

  // the next page of disputes (same server order); only those holding funds or under review are shown
  const loadMoreDisputes = useCallback(async () => {
    if (!disputesCursor) return
    setDisputesMore(true)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/disputes?limit=50&cursor=${encodeURIComponent(disputesCursor)}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) throw new Error(`Request failed (${res.status})`)
      const body = await res.json() as { items: DisputeRow[]; nextCursor?: string | null }
      setDisputes(prev => [...(prev ?? []), ...body.items.filter(d => d.holdActive || d.reviewOpen)])
      setDisputesCursor(body.nextCursor ?? null)
    } catch (e) {
      setError(e instanceof Error ? `More disputes could not be loaded (${e.message}). The rows below are unchanged.` : 'More disputes could not be loaded.')
    } finally { setDisputesMore(false) }
  }, [disputesCursor])

  useEffect(() => {
    const t = setTimeout(() => load(applied), 0)
    return () => clearTimeout(t)
  }, [load, applied])

  const openDetail = useCallback((c: ClawbackView) => {
    setSelected(c); setHistory([])
    ;(async () => {
      const token = await getToken()
      const res = await fetch(`/api/admin/clawbacks/${c.clawbackId}`, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (res.ok) {
        const data = await res.json() as { clawback: ClawbackView; history: HistoryEntry[] }
        setSelected(cur => (cur && cur.clawbackId === c.clawbackId ? data.clawback : cur))
        setHistory(data.history)
      }
    })().catch(() => {})
  }, [])

  async function act(action: 'waive' | 'mark_recovered') {
    if (!selected) return
    const label = action === 'waive' ? 'Waive this clawback (write off the debt)?' : 'Mark this clawback fully recovered (collected out-of-band)?'
    if (!(await confirm({ title: action === 'waive' ? 'Waive clawback' : 'Mark recovered', message: label, tone: 'danger' }))) return
    // RD-PHASE4-S4 · D3 — the server requires a reason (Super Admin only).
    const reason = (await prompt({ title: 'Reason required', message: 'Reason for this clawback decision:', required: true }))?.trim()
    if (!reason) return
    setBusy(true)
    try {
      const token = await getToken()
      const res = await fetch(`/api/admin/clawbacks/${selected.clawbackId}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ action, reason }),
      })
      const data = await res.json().catch(() => null) as { error?: string } | null
      if (!res.ok) throw new Error(data?.error ?? 'Action failed')
      setSelected(null)
      load(applied)
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Action failed', 'error')
    } finally { setBusy(false) }
  }

  const totalOutstanding = items.reduce((s, c) => s + c.outstandingAmountPaise, 0)

  return (
    <div className="space-y-5">
      <AdminToolbar title="Clawbacks" description="Insolvent reversal debts — recovered automatically from future revenue, or resolved manually." />

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card p-4">
        <label className="text-[12.5px]">
          <span className="mb-1 block font-medium text-muted-foreground">Status</span>
          <select value={statusF} onChange={e => setStatusF(e.target.value)} className="rounded-lg border border-border bg-background px-3 py-2 text-[13.5px]">
            <option value="">All</option>
            {(Object.keys(CLAWBACK_STATUS_LABELS) as ClawbackStatus[]).map(s => <option key={s} value={s}>{CLAWBACK_STATUS_LABELS[s]}</option>)}
          </select>
        </label>
        <label className="text-[12.5px]">
          <span className="mb-1 block font-medium text-muted-foreground">Organizer UID</span>
          <input value={orgF} onChange={e => setOrgF(e.target.value)} placeholder="Organizer UID" className="rounded-lg border border-border bg-background px-3 py-2 text-[13.5px]" />
        </label>
        <button onClick={() => setApplied({ status: statusF, organizer: orgF })} className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-[13.5px] font-semibold text-primary-foreground hover:opacity-90">
          <Search className="size-4" /> Search
        </button>
        <button onClick={() => { setStatusF(''); setOrgF(''); setApplied({ status: '', organizer: '' }) }} className="rounded-lg border border-border px-4 py-2 text-[13.5px] font-medium text-foreground hover:bg-muted">Clear</button>
        <span className="ml-auto text-[13px] text-muted-foreground">Outstanding (rows loaded): <strong className="text-foreground">{inr(totalOutstanding)}</strong></span>
      </div>

      {/* F-09 — totals across EVERY record (scoped to the organizer filter), counts and amounts kept apart */}
      {totals && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-[12px] font-medium text-muted-foreground">Clawback debt outstanding (all pages)</p>
            <p className="mt-1 text-[18px] font-semibold text-rose-700 tabular-nums">{inrOrUnknown(totals.clawbackOutstandingPaise)}</p>
            <p className="text-[12px] text-muted-foreground">{countOrUnknown(totals.clawbackOutstandingCount)} open or partially recovered</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-[12px] font-medium text-muted-foreground">Cancellations over released funds</p>
            <p className="mt-1 text-[18px] font-semibold text-amber-700 tabular-nums">{inrOrUnknown(totals.cancellationExposurePaise)}</p>
            <p className="text-[12px] text-muted-foreground">{countOrUnknown(totals.cancellationExposureCount)} open liabilities · reserved against payouts</p>
          </div>
          <div className="rounded-xl border border-border bg-card p-4">
            <p className="text-[12px] font-medium text-muted-foreground">Payment disputes holding funds</p>
            <p className="mt-1 text-[18px] font-semibold text-amber-700 tabular-nums">{inrOrUnknown(totals.disputeExposurePaise)}</p>
            <p className="text-[12px] text-muted-foreground">{countOrUnknown(totals.disputesProtectedCount)} protected · {countOrUnknown(totals.disputesNeedingReview)} need review</p>
          </div>
        </div>
      )}

      {error && <ErrorBanner>{error}</ErrorBanner>}

      {/* Table */}
      <TableFrame minWidth="min-w-[920px]">
        <THead>
          <Th>Organizer</Th>
          <Th>Source</Th>
          <Th align="right">Amount</Th>
          <Th align="right">Recovered</Th>
          <Th align="right">Outstanding</Th>
          <Th>Status</Th>
          <Th>Created</Th>
        </THead>
        <TBody>
          {loading ? (
            <TableStateRow colSpan={7}><Loader2 className="mx-auto size-5 animate-spin" /></TableStateRow>
          ) : items.length === 0 ? (
            <TableStateRow colSpan={7}>No clawbacks found.</TableStateRow>
          ) : items.map(c => (
            <Tr key={c.clawbackId} onClick={() => openDetail(c)}>
              <Td className="font-mono text-[12px] text-muted-foreground">{c.organizerUid}</Td>
              <Td className="capitalize text-muted-foreground">{c.sourceType} · <span className="text-[11px]">{c.reason}</span></Td>
              <Td align="right" className="font-semibold text-foreground">{inr(c.reversalAmountPaise)}</Td>
              <Td align="right" className="text-emerald-700">{inr(c.recoveredAmountPaise)}</Td>
              <Td align="right" className="font-semibold text-rose-700">
                {inr(c.outstandingAmountPaise)}
                {/* F-09 — nothing unreleased to recover from: the debt stays open until new revenue or a Super Admin decision */}
                {c.outstandingAmountPaise > 0 && (c.status === 'open' || c.status === 'partially_recovered') && (pendingByOrg[c.organizerUid] ?? 0) <= 0 && (
                  <span className="block text-[11px] font-normal text-amber-700" title="This organizer has no unreleased revenue: future releases cannot recover this debt yet.">no future revenue</span>
                )}
              </Td>
              <Td><StatusBadge status={c.status} /></Td>
              <Td className="whitespace-nowrap text-muted-foreground">{fmt(c.createdAt)}</Td>
            </Tr>
          ))}
        </TBody>
      </TableFrame>
      {nextCursor && !loading && <LoadMoreButton onClick={() => void loadMore()} loading={moreLoading} />}

      {/* F-09 — payment disputes still holding / reserving funds, or waiting for a Super Admin */}
      {disputes && (disputes.length > 0 || disputesCursor) && (
        <div className="space-y-2">
          <h2 className="text-[14px] font-semibold text-foreground">Payment disputes needing attention</h2>
          <p className="text-[12px] text-muted-foreground">Every dispute, filtered on the server (under review, holding funds, lost), is also listed in <a href="/admin/finance/reconciliation" className="text-primary hover:underline">Reconciliation › Domain queues</a>.</p>
          <TableFrame minWidth="min-w-[920px]">
            <THead>
              <Th>Dispute</Th>
              <Th>Organizer</Th>
              <Th align="right">Disputed</Th>
              <Th align="right">Organizer share held</Th>
              <Th>State</Th>
              <Th>Review</Th>
            </THead>
            <TBody>
              {disputes.map(d => (
                <Tr key={d.disputeId}>
                  <Td className="font-mono text-[12px] text-muted-foreground">{d.disputeId}<span className="block text-[11px]">{d.registrationId ?? '—'}</span></Td>
                  <Td className="font-mono text-[12px] text-muted-foreground">{d.organizerUid ?? '—'}</Td>
                  <Td align="right" className="font-semibold text-foreground">{typeof d.amountPaise === 'number' ? inr(d.amountPaise) : '—'}</Td>
                  <Td align="right" className="text-amber-700">{d.holdActive && typeof d.exposurePaise === 'number' ? inr(d.exposurePaise) : '—'}</Td>
                  <Td className="text-muted-foreground">{d.status ?? '—'}{d.protection && d.protection !== 'none' ? ` · ${d.protection}` : ''}</Td>
                  <Td className="text-[12px] text-rose-700">{d.reviewOpen ? d.reviewReasons.join(', ') || 'open' : '—'}</Td>
                </Tr>
              ))}
            </TBody>
          </TableFrame>
          {disputesCursor && <LoadMoreButton onClick={() => void loadMoreDisputes()} loading={disputesMore} />}
        </div>
      )}

      {/* Detail drawer */}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/50" onClick={() => setSelected(null)}>
          <div className="h-full w-full max-w-md overflow-y-auto bg-card p-5 shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="mb-4 flex items-center justify-between">
              <h2 className="flex items-center gap-2 text-[16px] font-semibold text-foreground"><AlertTriangle className="size-4 text-amber-500" /> Clawback</h2>
              <button onClick={() => setSelected(null)} className="rounded-md p-1 text-muted-foreground hover:bg-muted" aria-label="Close"><X className="size-4" /></button>
            </div>

            <dl className="space-y-3 text-[13.5px]">
              <Row label="Status"><StatusBadge status={selected.status} /></Row>
              <Row label="Organizer"><span className="font-mono text-[12px] break-all">{selected.organizerUid}</span></Row>
              <Row label="Source"><span className="capitalize">{selected.sourceType} · {selected.reason}</span> <span className="font-mono text-[11px] text-muted-foreground">{selected.sourceId}</span></Row>
              <Row label="Linked transaction"><span className="font-mono text-[12px] break-all">{selected.transactionId}</span></Row>
              <Row label="Reversal amount">{inr(selected.reversalAmountPaise)}</Row>
              <Row label="Recovered from wallet"><span className="text-emerald-700">{inr(selected.recoveredAmountPaise)}</span></Row>
              {(selected.offPlatformRecoveredAmountPaise ?? 0) > 0 && <Row label="Collected off-platform"><span className="text-emerald-700">{inr(selected.offPlatformRecoveredAmountPaise)}</span></Row>}
              <Row label="Outstanding"><span className="font-semibold text-rose-700">{inr(selected.outstandingAmountPaise)}</span></Row>
              <Row label="Created">{fmt(selected.createdAt)}</Row>
              {selected.resolvedAt && <Row label="Resolved">{fmt(selected.resolvedAt)} {selected.resolvedBy && <span className="text-muted-foreground">by {selected.resolvedBy}</span>}</Row>}
            </dl>

            {/* History */}
            <div className="mt-5">
              <p className="mb-2 text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">History</p>
              {history.length === 0 ? (
                <p className="text-[13px] text-muted-foreground">No recorded events.</p>
              ) : (
                <ul className="space-y-2">
                  {history.map((h, i) => (
                    <li key={i} className="rounded-lg border border-border/60 px-3 py-2 text-[12.5px]">
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-foreground">{h.action.replace('clawback.', '')}</span>
                        <span className="text-[11px] text-muted-foreground">{fmt(h.createdAt)}</span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">by {h.actorUid}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {/* Actions */}
            {(selected.status === 'open' || selected.status === 'partially_recovered') && (
              <div className="mt-5 flex gap-2">
                <button disabled={busy} onClick={() => void act('mark_recovered')} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-[13px] font-semibold text-white hover:opacity-90 disabled:opacity-50">
                  {busy && <Loader2 className="size-4 animate-spin" />} Mark Recovered
                </button>
                <button disabled={busy} onClick={() => void act('waive')} className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-border px-3 py-2 text-[13px] font-medium text-foreground hover:bg-muted disabled:opacity-50">
                  Waive
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[12px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-foreground">{children}</dd>
    </div>
  )
}
