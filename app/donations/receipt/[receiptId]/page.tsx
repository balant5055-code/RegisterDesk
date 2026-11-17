// /donations/receipt/[receiptId]
//
// Public receipt view — accessible to anyone holding a valid signed token.
//
// Access paths:
//   • ?token=<hmac>  Donor link from success page or email
//   • Authorization: Bearer <firebase-id-token>  (checked by the PDF API, not here)
//
// It serves as a permanent shareable record for the donor. The page itself is deliberately
// spare — one measured column, no CTA, no sidebar — but it now carries the CANONICAL public
// chrome (HomeShell: HomeNavbar + HomeFooter) rather than MarketingNavbar and no footer.
// A donor who follows a receipt link out of an email is on the public site and should be
// able to leave it the same way they would from any other public page.

import type { Metadata }     from 'next'
import { buildMetadata }     from '@/lib/marketing/seo'
import { notFound }          from 'next/navigation'

// RD-LAUNCH-07 — noIndex: the URL carries a signed receipt token and the page shows one
// donor's personal record. A shareable permanent link is intended; a SEARCHABLE one is
// not.
export const metadata: Metadata = buildMetadata({
  title:       'Donation receipt | RegisterDesk',
  description: 'Your donation receipt.',
  // RBC (2026-11-10) — no canonical: the receipt URL carries a signed token and /donations does not exist, so any
  // canonical would be false. noIndex (index: false, follow: false) is unchanged.
  path:        null,
  noIndex:     true,
})
import { HomeShell }         from '@/components/discovery/home/HomeShell'
import { getDonationReceipt } from '@/lib/firebase/firestore/donations'
import { getDonation }        from '@/lib/firebase/firestore/donations'
import { getCampaignBySlug }  from '@/lib/firebase/firestore/campaigns'
import { verifyReceiptToken } from '@/lib/donations/receiptToken'
import { fmtReceiptDate }     from '@/lib/donations/receiptPdf'
import { Download, Shield }   from 'lucide-react'
import { marketingButton }    from '@/lib/marketing/theme'
import { cn }                 from '@/lib/utils/cn'

export const dynamic = 'force-dynamic'

type PageProps = {
  params:      Promise<{ receiptId: string }>
  searchParams: Promise<{ token?: string }>
}

function toDate(val: unknown): Date {
  if (val && typeof val === 'object' && 'toDate' in val) {
    return (val as { toDate: () => Date }).toDate()
  }
  return new Date()
}

function fmtINR(rupees: number): string {
  try {
    return 'INR ' + new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(rupees)
  } catch {
    return `INR ${rupees.toLocaleString()}`
  }
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4 py-2.5 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="text-right font-medium text-foreground break-all">{value}</dd>
    </div>
  )
}

export default async function DonationReceiptPage({ params, searchParams }: PageProps) {
  const { receiptId } = await params
  const { token }     = await searchParams

  // Verify token
  if (!token || !verifyReceiptToken(receiptId, token)) {
    notFound()
  }

  // Load data
  const receipt = await getDonationReceipt(receiptId)
  if (!receipt) notFound()

  const [donation, campaign] = await Promise.all([
    getDonation(receipt.donationId),
    getCampaignBySlug(receipt.campaignSlug),
  ])

  const cd           = campaign?.campaignDetails
  // M2-11 — a missing organizer name is omitted, not shown as the placeholder "Organization: Organization"
  const organizerName = typeof cd?.organizer?.name === 'string' ? cd.organizer.name.trim() : ''
  const paidAt        = toDate(receipt.paidAt)
  const downloadUrl   = `/api/donations/receipt/${receiptId}?token=${token}`
  const isRefunded    = receipt.status === 'refunded'

  return (
    <HomeShell>
      {/* The watermark is absolutely positioned against THIS block, not the page: it has to
          sit behind the receipt, not behind the navbar and footer as well. */}
      <div className={cn('relative', isRefunded && 'overflow-hidden')}>

        {/* REFUNDED watermark — shown for fully-refunded receipts (still downloadable) */}
        {isRefunded && (
          <div className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center" aria-hidden>
            <span className="rotate-[-30deg] select-none text-[68px] font-black uppercase tracking-widest text-red-500/10">
              Refunded
            </span>
          </div>
        )}

        <div className="relative z-10 mx-auto max-w-lg px-4 py-10">
          {/* Header */}
          <div className="mb-6 text-center">
            <div className="mb-3 inline-flex size-14 items-center justify-center rounded-full bg-orange-100">
              <Shield className="size-7 text-orange-600" aria-hidden />
            </div>
            <h1 className="text-2xl font-bold text-foreground">Donation Receipt</h1>
            <p className="mt-1 font-mono text-sm text-muted-foreground">{receipt.receiptNumber}</p>
            {isRefunded && (
              <p className="mt-2 inline-flex items-center rounded-full bg-red-50 px-3 py-1 text-[12px] font-semibold text-red-700 ring-1 ring-red-600/20">
                This donation was refunded
              </p>
            )}
          </div>

          {/* Amount */}
          <div className="mb-6 rounded-2xl border border-orange-200 bg-orange-50 p-6 text-center">
            {/* M2-11 — orange-700 on orange-50 = 4.93:1 (WCAG AA for normal text); orange-600 was 3.38:1. Same colour as the
                amount below, so the card keeps one orange. */}
            <p className="text-xs font-semibold uppercase tracking-wider text-orange-700">
              Amount Donated
            </p>
            <p className="mt-1 text-4xl font-bold text-orange-700">
              {fmtINR(receipt.amountRupees)}
            </p>
            <p className="mt-1 text-sm text-orange-700">{fmtReceiptDate(paidAt)}</p>
          </div>

          {/* Details card */}
          <div className="rounded-2xl border border-border bg-card p-5">
            <dl className="divide-y divide-border">
              <Row label="Campaign"       value={receipt.campaignTitle} />
              {organizerName && <Row label="Organization"   value={organizerName} />}
              <Row label="Donor"          value={receipt.donorName} />
              <Row label="Email"          value={receipt.donorEmail} />
              <Row label="Receipt Number" value={receipt.receiptNumber} />
              <Row label="Date"           value={fmtReceiptDate(paidAt)} />
              {donation?.razorpayPaymentId && (
                <Row label="Transaction ID" value={donation.razorpayPaymentId} />
              )}
              <Row label="Payment Method" value="Online (Razorpay)" />
            </dl>
          </div>

          {/* 80G section */}
          {receipt.is80G && cd?.taxConfig && (
            <div className="mt-4 rounded-2xl border border-emerald-200 bg-emerald-50 p-5">
              <div className="mb-3 flex items-center gap-2">
                <Shield className="size-4 text-emerald-700" aria-hidden />
                <h2 className="text-sm font-semibold text-emerald-800">
                  80G Tax Exemption Applicable
                </h2>
              </div>
              <dl className="divide-y divide-emerald-100 text-sm">
                {cd.taxConfig.organizationPan && (
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-emerald-700">NGO / Org PAN</dt>
                    <dd className="font-mono font-medium text-emerald-900">
                      {cd.taxConfig.organizationPan.toUpperCase()}
                    </dd>
                  </div>
                )}
                {cd.taxConfig.registrationNumber && (
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-emerald-700">80G Registration No.</dt>
                    <dd className="font-medium text-emerald-900">
                      {cd.taxConfig.registrationNumber}
                    </dd>
                  </div>
                )}
                {cd.taxConfig.certificateExpiry && (
                  <div className="flex justify-between gap-4 py-2">
                    <dt className="text-emerald-700">Certificate Valid Until</dt>
                    <dd className="font-medium text-emerald-900">
                      {new Date(cd.taxConfig.certificateExpiry + 'T00:00:00')
                        .toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })}
                    </dd>
                  </div>
                )}
              </dl>
              <p className="mt-3 text-xs text-emerald-700">
                This donation qualifies for a deduction under Section 80G of the Income Tax
                Act, 1961. Retain this receipt for your tax filing. Deduction amounts vary
                based on the applicable sub-section.
              </p>
            </div>
          )}

          {/* Download */}
          <div className="mt-6">
            <a
              href={downloadUrl}
              download
              className={cn(
                marketingButton({ emphasis: 'gradient', variant: 'primary' }),
                'w-full gap-2 py-3',
              )}
            >
              <Download className="size-4" aria-hidden />
              Download PDF Receipt
            </a>
          </div>

          {/* Legal */}
          <p className="mt-4 text-center text-xs text-muted-foreground">
            This is a computer-generated receipt. Powered by RegisterDesk.
          </p>
        </div>
      </div>
    </HomeShell>
  )
}
