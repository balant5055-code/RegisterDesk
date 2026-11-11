'use client'

// P2.1G · Financial exports — CSV downloads of the authoritative financial records (GET /api/admin/finance/exports).
// Used on Financial Operations and on the Reconciliation page. The file states its own status (COMPLETE / TRUNCATED /
// INCOMPLETE); this panel repeats it after the download. A failed export is shown as failed — no file is produced.

import { useState } from 'react'
import { getAuth } from 'firebase/auth'
import { Download } from 'lucide-react'
import { FilterTabs } from '@/components/admin'
import { DATASETS, DATASET_LABEL, EXPORT_ROW_CAP, type Dataset } from '@/lib/finance/reconciliation/exportRules'

const PRESETS = [{ value: '7d', label: 'Last 7 days' }, { value: '30d', label: 'Last 30 days' }, { value: 'month', label: 'This month' }, { value: 'custom', label: 'Custom' }, { value: 'all', label: 'All time' }]
const DESCRIPTION: Record<Dataset, string> = {
  payments: 'Payment intents (orders) by creation time: status, amount charged, gateway-confirmed and manual refunds.',
  settlement_ledger: 'Every ledger row (originals and reversal rows) by paid time: gross, fees, net, reversals, release status.',
  releases: 'Release records by release time: released amount, debt recovered, credited to available.',
  payouts: 'Payout requests by request time: status, amount, reservation, masked bank reference.',
  refunds: 'Gateway refund records, manual refunds and organizer refund requests, by creation time.',
  holds_liabilities: 'Cancellation liabilities, payment disputes and organizer debts, classified as liability, potential exposure or actual debt.',
  reconciliation_exceptions: 'The current reconciliation exceptions for the period (calculated now — not a history).',
}

export default function FinancialExports() {
  const [dataset, setDataset] = useState<Dataset>('settlement_ledger')
  const [range, setRange] = useState('30d')
  const [from, setFrom] = useState(''), [to, setTo] = useState('')
  const [organizer, setOrganizer] = useState('')
  const [s, setS] = useState<{ busy: boolean; error: string | null; done: { status: string; rows: string; name: string } | null }>({ busy: false, error: null, done: null })
  const customMissing = range === 'custom' && (!from || !to)

  async function download() {
    setS({ busy: true, error: null, done: null })
    try {
      const p = new URLSearchParams({ dataset, range })
      if (range === 'custom') { p.set('from', from); p.set('to', to) }
      if (organizer.trim()) p.set('organizer', organizer.trim())
      const user = getAuth().currentUser
      const res = await fetch(`/api/admin/finance/exports?${p}`, { headers: { authorization: `Bearer ${user ? await user.getIdToken() : ''}` }, cache: 'no-store' })
      if (!res.ok || !(res.headers.get('content-type') ?? '').startsWith('text/csv')) {
        const b = await res.json().catch(() => ({})) as { error?: string }
        setS({ busy: false, error: b.error ?? `HTTP ${res.status}`, done: null }); return
      }
      const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${dataset}.csv`
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      setS({ busy: false, error: null, done: { status: res.headers.get('x-export-status') ?? 'UNKNOWN', rows: res.headers.get('x-export-rows') ?? '?', name } })
    } catch (e) { setS({ busy: false, error: e instanceof Error ? e.message : 'Network error', done: null }) }
  }

  const sel = 'h-9 rounded-lg border border-border bg-background px-2 text-[13px] text-foreground'
  return (
    <section aria-label="Financial exports" className="rounded-xl border border-border bg-card p-4">
      <h2 className="flex items-center gap-1.5 text-[14px] font-semibold text-foreground"><Download className="size-4" aria-hidden /> Financial exports (CSV)</h2>
      <p className="mt-1 max-w-3xl text-[12.5px] text-muted-foreground">
        Read from the authoritative records with the period in India time. Amounts are integer paise (with a rupee column beside each). Bank details, attendee names, e-mails and phone numbers are not exported; bank references are masked.
        Each file starts with its status — up to {EXPORT_ROW_CAP.toLocaleString('en-IN')} rows per source; a larger period is marked TRUNCATED, never presented as complete.
      </p>
      <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-3">
        <label className="flex min-w-0 flex-col gap-1 text-[12px] font-medium text-muted-foreground">Dataset
          <select value={dataset} onChange={e => setDataset(e.target.value as Dataset)} className={`${sel} max-w-full`}>
            {DATASETS.map(d => <option key={d} value={d}>{DATASET_LABEL[d]}</option>)}
          </select>
        </label>
        <div className="flex min-w-0 max-w-full flex-col gap-1"><span className="text-[12px] font-medium text-muted-foreground">Period (India time)</span>
          <FilterTabs options={PRESETS} value={range} scrollable aria-label="Export period" onChange={setRange} />
        </div>
        {range === 'custom' && (
          <>
            <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">From<input type="date" value={from} onChange={e => setFrom(e.target.value)} className={sel} /></label>
            <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">To<input type="date" value={to} onChange={e => setTo(e.target.value)} className={sel} /></label>
          </>
        )}
        <label className="flex flex-col gap-1 text-[12px] font-medium text-muted-foreground">Organizer id (optional)<input value={organizer} onChange={e => setOrganizer(e.target.value)} placeholder="exact id" className={`${sel} w-44`} /></label>
        <button type="button" onClick={() => void download()} disabled={s.busy || customMissing} className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-4 text-[13px] font-semibold text-primary-foreground disabled:opacity-50">
          <Download className="size-3.5" aria-hidden /> {s.busy ? 'Preparing…' : 'Download CSV'}
        </button>
      </div>
      <p className="mt-2 text-[12px] text-muted-foreground">{DESCRIPTION[dataset]}</p>
      {s.error && <p role="alert" className="mt-2 text-[12.5px] text-rose-700 dark:text-rose-300">The export failed ({s.error}). No file was produced.</p>}
      {s.done && (
        <p role="status" className={`mt-2 text-[12.5px] ${s.done.status === 'COMPLETE' ? 'text-emerald-700 dark:text-emerald-300' : 'text-amber-800 dark:text-amber-300'}`}>
          {s.done.name}: {s.done.rows} row(s) · status {s.done.status}{s.done.status !== 'COMPLETE' ? ' — the file’s opening lines say what is missing.' : '.'}
        </p>
      )}
      <p className="mt-2 text-[11.5px] text-muted-foreground">Every export is recorded in the audit log (who, dataset, filters, rows, status — never the file’s content) before the file is delivered. If it cannot be recorded, no file is delivered.</p>
    </section>
  )
}
