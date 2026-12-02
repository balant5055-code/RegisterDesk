'use client'

// RD-COUPON-COMBINED · the ONE licence-coupon field and discount breakdown, shared by every organizer purchase
// surface (License & Services for a new or a live event, and the dashboard capacity manager).
//
// It never computes a discount. The code is sent to the server's quote; what is shown is the server's verdict
// (`coupon` on the quote response): a combined coupon's priced lines and totals, a version-1 activation coupon's
// discount, or the refusal message. The purchase routes re-price from scratch and refuse a total that differs.

import { useState } from 'react'
import { Tag, X, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { formatPaise } from '@/lib/licensing/capacityPricing'
import { SERVICE_LABELS } from '@/lib/licensing/serviceAllowances'
import type { PricedLine, PricingTotals } from '@/lib/licensing/coupons/combinedPricing'

/** The server's coupon verdict on a quote (see lib/licensing/coupons/couponQuote couponQuoteJson). */
export type CouponQuoteView =
  | { code: string; state: 'applied'; scope: 'combined'; type: string; value: number; campaign?: string; lines: PricedLine[]; totals: PricingTotals }
  | { code: string; state: 'applied_legacy'; discountPaise: number; activationAfterPaise: number; campaign?: string }
  | { code: string; state: 'refused'; failure: string; message: string; retryable: boolean }
  | { code: string; state: 'legacy' }

/** The coupon code the server ACCEPTED for this quote, or null. Only this code is ever sent to a purchase. */
export function appliedCouponCode(c: CouponQuoteView | null | undefined, requested: string | null): string | null {
  if (!c || !requested || c.code !== requested) return null
  return c.state === 'applied' || c.state === 'applied_legacy' ? c.code : null
}

/** What the buyer pays now for `listPayablePaise` once the server's coupon verdict is applied. */
export function payableWithCoupon(listPayablePaise: number, c: CouponQuoteView | null | undefined, requested: string | null): number {
  if (!appliedCouponCode(c, requested)) return listPayablePaise
  if (c!.state === 'applied') return c!.totals.payablePaise
  if (c!.state === 'applied_legacy') return Math.max(0, listPayablePaise - c!.discountPaise)
  return listPayablePaise
}

/** The coupon's reduction of the GST-inclusive total (combined: list − payable; activation: its discount). */
export function couponReductionPaise(c: CouponQuoteView | null | undefined, requested: string | null): number {
  if (!appliedCouponCode(c, requested)) return 0
  if (c!.state === 'applied') return c!.totals.listTotalPaise - c!.totals.payablePaise
  if (c!.state === 'applied_legacy') return c!.discountPaise
  return 0
}

const LINE_LABEL = (l: PricedLine): string =>
  l.line === 'capacity' ? (l.capacityOperation === 'decrease' ? 'Capacity reduction charge' : 'Registration capacity') : SERVICE_LABELS[l.line].title

/** The discount rows for the totals block. Renders nothing unless the server applied the code. */
export function CouponDiscountRows({ coupon, requested, className }: { coupon: CouponQuoteView | null | undefined; requested: string | null; className?: string }) {
  if (!appliedCouponCode(coupon, requested)) return null
  const tone = 'text-emerald-700 dark:text-emerald-400'
  if (coupon!.state === 'applied_legacy') {
    return (
      <div className={cn('flex items-baseline justify-between gap-3 py-1 text-[12.5px]', className)} data-testid="coupon-discount-legacy">
        <span className={cn('inline-flex items-center gap-1.5', tone)}><Tag className="size-3" aria-hidden />Coupon {coupon!.code} (activation)</span>
        <span className={cn('shrink-0 tabular-nums font-medium', tone)}>−{formatPaise(coupon!.discountPaise)}</span>
      </div>
    )
  }
  if (coupon!.state !== 'applied') return null
  const t = coupon!.totals
  const gstReduction = t.listGstPaise - t.netGstPaise
  return (
    <div className={className} data-testid="coupon-discount-combined">
      <div className="flex items-baseline justify-between gap-3 py-1 text-[12.5px]">
        <span className={cn('inline-flex items-center gap-1.5', tone)}><Tag className="size-3" aria-hidden />Coupon {coupon!.code} discount (before GST)</span>
        <span className={cn('shrink-0 tabular-nums font-medium', tone)}>−{formatPaise(t.discountTaxablePaise)}</span>
      </div>
      {gstReduction > 0 && (
        <div className="flex items-baseline justify-between gap-3 py-1 text-[12.5px]">
          <span className="text-muted-foreground">GST reduced by the discount</span>
          <span className={cn('shrink-0 tabular-nums font-medium', tone)}>−{formatPaise(gstReduction)}</span>
        </div>
      )}
      <ul className="mt-0.5 space-y-0.5 pl-3" aria-label="How the discount is split">
        {coupon!.lines.map(l => (
          <li key={l.line} className="flex items-baseline justify-between gap-3 text-[11.5px] text-muted-foreground">
            <span>{LINE_LABEL(l)}</span>
            <span className="shrink-0 tabular-nums">
              {l.eligible ? `−${formatPaise(l.discountPaise)} → ${formatPaise(l.netTotalPaise)} incl. GST` : 'Not discounted'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * The code field. `requested` is the code the page asked the server to price; `coupon` is the server's verdict
 * for the current quote (null while none was asked for). `checking` = a quote for `requested` is in flight.
 */
export function CouponCodeField({
  requested, coupon, checking, onApply, onRemove, note,
}: {
  requested: string | null
  coupon:    CouponQuoteView | null | undefined
  checking:  boolean
  onApply:   (code: string) => void
  onRemove:  () => void
  note?:     React.ReactNode
}) {
  const [code, setCode] = useState('')
  const verdict = requested && coupon && coupon.code === requested ? coupon : null
  const applied = appliedCouponCode(verdict, requested)
  const pending = !!requested && (checking || !verdict)
  const apply = () => { const c = code.trim().toUpperCase(); if (c) onApply(c) }

  if (requested) {
    return (
      <div>
        <div className={cn('flex items-center justify-between gap-2 rounded-xl border px-3 py-2',
          applied ? 'border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40' : 'border-border bg-muted/30')}>
          <span className={cn('inline-flex min-w-0 items-center gap-1.5 text-[12.5px] font-semibold', applied ? 'text-emerald-700 dark:text-emerald-400' : 'text-foreground')}>
            {pending ? <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden /> : <Tag className="size-3.5 shrink-0" aria-hidden />}
            <span className="truncate">
              {pending ? `Checking ${requested}…` : applied ? `${requested} applied` : `${requested} not applied`}
            </span>
          </span>
          <button type="button" onClick={() => { setCode(''); onRemove() }} aria-label="Remove coupon"
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] font-medium text-muted-foreground hover:bg-muted"><X className="size-3.5" aria-hidden />Remove</button>
        </div>
        {!pending && verdict?.state === 'refused' && (
          <p role="alert" className="mt-1.5 text-[11.5px] text-destructive" data-testid="coupon-refused">
            {verdict.message}
            {verdict.retryable && <> <button type="button" className="font-semibold underline" onClick={() => onApply(requested)}>Try again</button></>}
          </p>
        )}
        {!pending && verdict?.state === 'legacy' && (
          <p role="alert" className="mt-1.5 text-[11.5px] text-destructive">This coupon applies only to the registration-capacity activation fee of a new event.</p>
        )}
        {note && <p className="mt-1.5 text-[11px] text-muted-foreground">{note}</p>}
      </div>
    )
  }
  return (
    <div>
      <div className="flex items-center gap-2">
        <input value={code} onChange={e => setCode(e.target.value.toUpperCase())}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); apply() } }}
          placeholder="Coupon code" aria-label="Coupon code" maxLength={40}
          className="h-9 min-w-0 flex-1 rounded-xl border border-border bg-background px-3 text-[12.5px] font-semibold uppercase tracking-wide text-foreground placeholder:font-normal placeholder:normal-case placeholder:tracking-normal placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/15" />
        <button type="button" onClick={apply} disabled={!code.trim()}
          className="inline-flex h-9 shrink-0 items-center rounded-xl border border-border px-3.5 text-[12.5px] font-semibold text-foreground hover:bg-muted/50 disabled:opacity-50">
          Apply
        </button>
      </div>
      {note && <p className="mt-1.5 text-[11px] text-muted-foreground">{note}</p>}
    </div>
  )
}

/** D12 — the requested code is remembered for this browser tab only (sessionStorage), never anywhere else. */
export const couponStorageKey = (scope: string) => `rd.coupon.${scope}`
export function readStoredCoupon(scope: string | null): string | null {
  if (!scope) return null
  try { const v = window.sessionStorage.getItem(couponStorageKey(scope)); return v && /^[A-Z0-9_-]{1,40}$/.test(v) ? v : null } catch { return null }
}
export function writeStoredCoupon(scope: string | null, code: string | null): void {
  if (!scope) return
  try {
    if (code) window.sessionStorage.setItem(couponStorageKey(scope), code)
    else window.sessionStorage.removeItem(couponStorageKey(scope))
  } catch { /* storage unavailable — the code simply is not remembered */ }
}
