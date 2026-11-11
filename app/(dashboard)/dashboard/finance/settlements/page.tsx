'use client'

// Organizer Settlement Center (Phase H.5.1) — the financial operations workspace.
//
// PURE aggregation over existing endpoints (zero new financial logic, no new
// ledger): balances from GET /api/organizer/finance, history from
// GET /api/organizer/settlements, bank from GET /api/organizer/payout-profile,
// request via POST /api/organizer/settlements, export via the existing reports
// endpoint. Shared components/status metadata keep it consistent with the
// finance overview.

import { useCallback, useEffect, useState } from 'react'
import { fetchDownload } from '@/lib/download/fetchDownload'
import { ExportErrorNotice } from '@/components/shared/ExportErrorNotice'
import Link from 'next/link'
import { useAuth } from '@/components/auth/AuthProvider'
import { ArrowLeft, Download, Loader2, Send } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ErrorState } from '@/components/ui'
import { DashboardCard } from '@/components/dashboard/DashboardCard'
// PL-A6 — the one balance strip shared with the Finance and Ledger pages (the server's balance)
import { RevenueWalletSummary } from '@/components/dashboard/finance/RevenueWalletSummary'
import { SettlementHistoryTable } from '@/components/dashboard/finance/SettlementHistoryTable'
import { BankSummaryCard } from '@/components/dashboard/finance/BankSummaryCard'
import { RequestSettlementModal } from '@/components/dashboard/finance/RequestSettlementModal'
import type { FinanceOverview } from '@/app/api/organizer/finance/route'
import type { PayoutProfileGetResponse, PayoutProfileSummary } from '@/lib/payout/types'
import type { SettlementRequestSummary, SettlementsApiResponse } from '@/lib/settlements/types'

export default function SettlementCenterPage() {
  const { user, getToken } = useAuth()
  const [overview,    setOverview]    = useState<FinanceOverview | null>(null)
  const [settlements, setSettlements] = useState<SettlementRequestSummary[]>([])
  const [profile,     setProfile]     = useState<PayoutProfileSummary | null>(null)

  const [token,     setToken]     = useState('')
  const [loading,   setLoading]   = useState(true)
  const [error,     setError]     = useState<string | null>(null)
  const [retryKey,  setRetryKey]  = useState(0)
  const [showModal, setShowModal] = useState(false)
  const [exporting, setExporting] = useState(false)
  // PL-A8 · P3-3 — a failed export is shown, never swallowed
  const [exportError, setExportError] = useState<string | null>(null)
  // P2.2 · G8 — older payout requests are loaded page by page (the list used to stop at the newest 100)
  const [nextCursor,  setNextCursor]  = useState<string | null>(null)
  const [moreLoading, setMoreLoading] = useState(false)
  const [moreError,   setMoreError]   = useState<string | null>(null)
  // PL-A8 · P3-6 — a failed history load is SAID: it used to become an empty history ("no payouts")
  const [historyError, setHistoryError] = useState<string | null>(null)

  const fetchSettlements = useCallback(async (tok: string) => {
    const res = await fetch('/api/organizer/settlements', { headers: { Authorization: `Bearer ${tok}` } }).catch(() => null)
    if (!res || !res.ok) { setHistoryError(res ? `HTTP ${res.status}` : 'network error'); return }
    const data = await res.json() as SettlementsApiResponse
    setSettlements(data.requests)
    setNextCursor(data.nextCursor ?? null)
    setHistoryError(null)
  }, [])

  const loadOlder = useCallback(async () => {
    if (!nextCursor || !token) return
    setMoreLoading(true); setMoreError(null)
    try {
      const res = await fetch(`/api/organizer/settlements?cursor=${encodeURIComponent(nextCursor)}`, { headers: { Authorization: `Bearer ${token}` } })
      if (!res.ok) throw new Error(`(${res.status})`)
      const data = await res.json() as SettlementsApiResponse
      setSettlements(prev => [...prev, ...data.requests])
      setNextCursor(data.nextCursor ?? null)
    } catch (e) {
      setMoreError(`Older requests could not be loaded ${e instanceof Error ? e.message : ''}. The list above is unchanged.`)
    } finally { setMoreLoading(false) }
  }, [nextCursor, token])

  useEffect(() => {
    if (user === undefined) return
    let cancelled = false
    // State resets happen inside the (async) run(), never synchronously
    // in the effect body — loading defaults to true on first mount.
    const run = async () => {
      setLoading(true)
      setError(null)
      if (!user) { setLoading(false); return }
      try {
        const t = await getToken(retryKey > 0)
        if (cancelled || !t) return
        setToken(t)
        const [finRes, setRes, payRes] = await Promise.all([
          fetch('/api/organizer/finance',        { headers: { Authorization: `Bearer ${t}` } }),
          fetch('/api/organizer/settlements',    { headers: { Authorization: `Bearer ${t}` } }),
          fetch('/api/organizer/payout-profile', { headers: { Authorization: `Bearer ${t}` } }),
        ])
        if (!finRes.ok) throw new Error(`Failed to load settlement data. (${finRes.status})`)
        const [finData, setData, payData] = await Promise.all([
          finRes.json() as Promise<FinanceOverview>,
          setRes.ok ? setRes.json() as Promise<SettlementsApiResponse> : Promise.resolve({ requests: [] } as SettlementsApiResponse),
          payRes.ok ? payRes.json() as Promise<PayoutProfileGetResponse> : Promise.resolve({ profile: null } as PayoutProfileGetResponse),
        ])
        if (cancelled) return
        setHistoryError(setRes.ok ? null : `HTTP ${setRes.status}`)
        setOverview(finData)
        setSettlements(setData.requests)
        setNextCursor(setData.nextCursor ?? null)
        setProfile(payData.profile)
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : 'Failed to load settlement data.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [user, getToken, retryKey])

  const handleSubmit = useCallback(async (amountPaise: number) => {
    const res = await fetch('/api/organizer/settlements', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ amountPaise }),
    })
    if (!res.ok) {
      const err = await res.json().catch(() => ({})) as { error?: string }
      throw new Error(err.error ?? `Request failed (${res.status})`)
    }
    await fetchSettlements(token)
  }, [token, fetchSettlements])

  // Export reuses the existing reports endpoint — no new export code/backend.
  const handleExport = useCallback(async () => {
    if (!token || exporting) return
    setExporting(true)
    setExportError(null)
    try {
      const out = await fetchDownload('/api/organizer/reports/settlements?format=csv', { token, fallbackFilename: 'settlements.csv' })
      if (!out.ok) setExportError(out.error)
    } finally {
      setExporting(false)
    }
  }, [token, exporting])

  // M1 — a request held for review also blocks a new one (the server refuses it too)
  const hasPendingRequest = settlements.some(s => s.status === 'pending' || s.underReview === true)
  const hasReviewHold     = settlements.some(s => s.underReview === true)


  return (
    <div className="space-y-5 pb-12">
      {/* Heading */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link href="/dashboard/finance" className="mb-1 inline-flex items-center gap-1 text-[12.5px] text-muted-foreground transition-colors hover:text-foreground">
            <ArrowLeft className="size-3.5" aria-hidden /> Finance
          </Link>
          <h1 className="text-[22px] font-bold tracking-tight text-foreground">Settlement Center</h1>
          <p className="mt-0.5 text-[14px] text-muted-foreground">Balances, payouts, and settlement history for your workspace.</p>
        </div>
        {!loading && !error && (
          <div className="flex shrink-0 items-center gap-2">
            <button
              onClick={() => void handleExport()}
              disabled={exporting}
              className="flex items-center gap-1.5 rounded-lg border border-border px-4 py-2 text-[13px] font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            >
              {exporting ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Download className="size-3.5" aria-hidden />}
              Export
            </button>
            <button
              onClick={() => setShowModal(true)}
              disabled={hasPendingRequest}
              title={hasReviewHold ? 'A payout request is on hold for review' : hasPendingRequest ? 'A settlement request is already pending' : undefined}
              className={cn(
                'flex items-center gap-1.5 rounded-lg px-4 py-2 text-[13px] font-semibold text-primary-foreground transition-opacity',
                hasPendingRequest ? 'cursor-not-allowed opacity-50' : 'hover:opacity-90',
              )}
              style={{ backgroundImage: 'var(--primary-gradient)' }}
            >
              <Send className="size-3.5" aria-hidden />
              Request Settlement
            </button>
          </div>
        )}
      </div>
      {exportError && <ExportErrorNotice message={exportError} retrying={exporting} onRetry={() => void handleExport()} onDismiss={() => setExportError(null)} />}

      {error ? (
        <ErrorState message={error} onRetry={() => setRetryKey(k => k + 1)} />
      ) : (
        <>
          {/* Balance buckets — PL-A6: the shared strip (server figures; "Available for withdrawal" excludes
              payout requests in progress and held amounts, exactly as the payout request does) */}
          <RevenueWalletSummary overview={overview} loading={loading} />

          {/* Bank summary */}
          {!loading && <BankSummaryCard profile={profile} />}

          {/* History with filters + search */}
          <DashboardCard title="Settlement history">
            {historyError ? (
              <div role="alert" data-testid="settlement-history-error" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-[13px] text-destructive">
                <span>Your payout requests could not be loaded ({historyError}). This is an error — not an empty history.</span>
                <button type="button" onClick={() => setRetryKey(k => k + 1)} className="rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground hover:bg-muted">Retry</button>
              </div>
            ) : (
              <SettlementHistoryTable settlements={settlements} loading={loading} enableControls />
            )}
            {!loading && nextCursor && (
              <div className="mt-3 flex flex-col items-center gap-1.5">
                <button type="button" onClick={() => void loadOlder()} disabled={moreLoading}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-border bg-card px-4 text-[13px] font-medium text-foreground hover:bg-muted disabled:opacity-60">
                  {moreLoading && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Load older requests
                </button>
                <p className="text-[12px] text-muted-foreground">Status filter and search apply to the requests loaded so far.</p>
              </div>
            )}
            {moreError && <p role="alert" className="mt-2 text-center text-[12.5px] text-rose-700 dark:text-rose-300">{moreError}</p>}
          </DashboardCard>
        </>
      )}

      {showModal && (
        <RequestSettlementModal
          balance={overview?.balance ?? null}
          payoutProfile={overview?.payoutProfile ?? null}
          onClose={() => setShowModal(false)}
          onSubmit={handleSubmit}
        />
      )}
    </div>
  )
}
