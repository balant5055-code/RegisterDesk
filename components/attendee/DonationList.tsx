'use client'

// M1-6 — the attendee Donations list: a table from the `lg` breakpoint up (the sidebar sits
// beside it), stacked cards below (no horizontal scroll at 390px). Presentational only — the
// page owns loading, errors and pagination. "View receipt" appears only when the server sent a
// receiptUrl: the receipt page's existing signed capability, minted for THIS attendee's own
// donations (the list is scoped to the session's email server-side).

import { FileText } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { StatusBadge, fmtDate, fmtINR } from '@/components/attendee/ui'
import type { AttendeeDonation } from '@/lib/attendee/data'

const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

function ReceiptLink({ d }: { d: AttendeeDonation }) {
  if (!d.receiptUrl) return null
  return (
    <a href={d.receiptUrl} target="_blank" rel="noopener noreferrer"
      aria-label={`View receipt ${d.receiptNumber ?? ''} for ${d.campaignName || 'this donation'} (opens in a new tab)`.replace(/\s+/g, ' ')}
      className={cn('inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-border px-2.5 py-1 text-[12px] font-medium text-foreground hover:bg-muted', FOCUS_RING)}>
      <FileText className="size-3.5" aria-hidden /> View receipt
    </a>
  )
}

/** Desktop: the table (the existing columns plus the receipt action). */
export function DonationTable({ items }: { items: AttendeeDonation[] }) {
  return (
    <div className="hidden overflow-x-auto rounded-2xl border border-border lg:block" data-testid="donations-table">
      <table className="w-full text-[13.5px]">
        <caption className="sr-only">Your donations and receipts</caption>
        <thead>
          <tr className="border-b border-border bg-muted/40 text-left text-[12px] font-semibold text-muted-foreground">
            <th scope="col" className="px-4 py-2.5">Campaign</th>
            <th scope="col" className="px-4 py-2.5 text-right">Amount</th>
            <th scope="col" className="px-4 py-2.5">Status</th>
            <th scope="col" className="px-4 py-2.5">Date</th>
            <th scope="col" className="px-4 py-2.5">Receipt No.</th>
            <th scope="col" className="px-4 py-2.5 text-right">Receipt</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {items.map(d => (
            <tr key={d.donationId} className="hover:bg-muted/20">
              <td className="px-4 py-3 font-medium text-foreground">{d.campaignName || '—'}</td>
              <td className="whitespace-nowrap px-4 py-3 text-right font-semibold text-foreground">{fmtINR(d.amount)}</td>
              <td className="px-4 py-3"><StatusBadge status={d.status} /></td>
              <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">{fmtDate(d.donatedAt)}</td>
              <td className="whitespace-nowrap px-4 py-3 font-mono text-[12px] text-muted-foreground">{d.receiptNumber || '—'}</td>
              <td className="whitespace-nowrap px-4 py-3 text-right">
                {d.receiptUrl ? <ReceiptLink d={d} /> : <><span className="text-[12px] text-muted-foreground/50" aria-hidden>—</span><span className="sr-only">No receipt</span></>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Mobile: one card per donation, every field labelled, nothing wider than the screen. */
export function DonationCards({ items }: { items: AttendeeDonation[] }) {
  return (
    <ul className="flex flex-col gap-3 lg:hidden" data-testid="donations-cards" aria-label="Your donations">
      {items.map(d => (
        <li key={d.donationId} className="min-w-0 rounded-2xl border border-border bg-card p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <h2 className="break-words text-[14px] font-semibold text-foreground">{d.campaignName || 'Donation'}</h2>
              <div className="mt-1"><StatusBadge status={d.status} /></div>
            </div>
            <p className="shrink-0 text-right text-[15px] font-bold text-foreground">{fmtINR(d.amount)}</p>
          </div>
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
            <dt className="text-muted-foreground">Date</dt>
            <dd className="text-foreground">{fmtDate(d.donatedAt)}</dd>
            {d.receiptNumber && (<>
              <dt className="text-muted-foreground">Receipt No.</dt>
              <dd className="break-all font-mono text-foreground">{d.receiptNumber}</dd>
            </>)}
          </dl>
          {d.receiptUrl && <div className="mt-3"><ReceiptLink d={d} /></div>}
        </li>
      ))}
    </ul>
  )
}
