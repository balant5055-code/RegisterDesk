'use client'

// Revenue wallet balance summary (Phase H.5.2) — read-only.
// Reuses GET /api/organizer/finance (FinanceOverview). No recalculation here.
//
// PL-A6 · P2-10 / P2-11 — the ONE balance strip of every organizer finance page (Finance, Settlements, Ledger), so the
// pages can no longer disagree. Every figure is the SERVER's `balance` (lib/finance/organizerBalance):
//   • "Available for withdrawal" is withdrawablePaise — available − in transit − held back, the exact amount a payout
//     request may take (the server computes it with the request's own exposure read). It used to show the RAW
//     available balance, which still contains in-transit and held money.
//   • "Held back" is the reserved exposure (clawbacks, cancellation liabilities, disputes, refunds in flight).
//   • The old "Lifetime earnings" card read the wallet's increment-only lifetime counter, which refunds and disputes never
//     reduce; it is gone. Authoritative lifetime revenue is the ledger aggregate in the Finance Control Center.

import { Clock, DollarSign, ShieldAlert, Truck, Wallet } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { Card } from '@/components/ui'
import { KpiCardSkeleton } from '@/components/dashboard/Skeleton'
// PL-A9B · P3-4 — exact to the paisa: an organizer requests payouts against these figures (was "₹1.13K")
import { formatExactINR } from '@/lib/finance/format'
import type { FinanceOverview } from '@/app/api/organizer/finance/route'

/** PURE — the strip's cards from the server's balance (exported for tests). */
export function balanceCards(b: FinanceOverview['balance'] | undefined) {
  const unverifiable = !!b && !b.exposureVerifiable
  return [
    { key: 'pending',      label: 'Pending',                  value: formatExactINR(b?.pendingPaise ?? 0),      sub: 'Awaiting release',                     icon: Clock,       color: 'text-amber-600',   bg: 'bg-amber-500/[0.09]' },
    { key: 'withdrawable', label: 'Available for withdrawal', value: unverifiable ? '—' : formatExactINR(b?.withdrawablePaise ?? 0),
      sub: unverifiable ? 'Cannot be verified right now' : 'After payouts in progress and held amounts', icon: DollarSign, color: 'text-emerald-600', bg: 'bg-emerald-500/[0.09]' },
    { key: 'inTransit',    label: 'In transit',               value: formatExactINR(b?.inTransitPaise ?? 0),    sub: 'Payout requests in progress',          icon: Truck,       color: 'text-blue-600',    bg: 'bg-blue-500/[0.09]' },
    { key: 'heldBack',     label: 'Held back',                value: b?.heldBackPaise === null || unverifiable ? '—' : formatExactINR(b?.heldBackPaise ?? 0),
      sub: 'Refunds, disputes and debts under review',                                                     icon: ShieldAlert, color: 'text-rose-600',    bg: 'bg-rose-500/[0.09]' },
    { key: 'paidOut',      label: 'Paid out',                 value: formatExactINR(b?.paidOutPaise ?? 0),      sub: 'Transferred to your bank',             icon: Wallet,      color: 'text-violet-600',  bg: 'bg-violet-500/[0.09]' },
  ]
}

export function RevenueWalletSummary({ overview, loading }: { overview: FinanceOverview | null; loading: boolean }) {
  const cards = balanceCards(overview?.balance)

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" aria-label="Revenue wallet balances" aria-busy={loading} data-testid="revenue-wallet-summary">
      {loading
        ? Array.from({ length: 5 }).map((_, i) => <KpiCardSkeleton key={i} />)
        : cards.map(({ key, label, value, sub, icon: Icon, color, bg }) => (
            <Card key={key} padded={false} className="p-4" role="figure" aria-label={`${label}: ${value}`} data-testid={`balance-${key}`}>
              <div className={cn('flex size-9 items-center justify-center rounded-lg', bg)}>
                <Icon className={cn('size-[17px]', color)} aria-hidden />
              </div>
              <p className="mt-3 text-[19px] font-bold leading-tight tracking-tight tabular-nums text-foreground [overflow-wrap:anywhere] sm:text-[21px] xl:text-[24px]">{value}</p>
              <p className="mt-1.5 text-[13px] font-medium text-foreground">{label}</p>
              <p className="mt-0.5 text-[13px] text-muted-foreground">{sub}</p>
            </Card>
          ))
      }
    </div>
  )
}
