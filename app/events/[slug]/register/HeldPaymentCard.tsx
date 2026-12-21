'use client'

// RD-E360-P5 — a captured payment that is ON HOLD for administrator review. It is neither a failed payment nor one still
// being confirmed, so it says so and offers no way to pay: only "check for an update" (read-only).

import { useEffect, useState } from 'react'
import { Clock3, RotateCcw } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { buttonVariants } from '@/components/ui/button'
import { PANEL } from './registerTheme'

export type HoldPhase = 'awaiting_review' | 'refund_in_progress'

/** Why the payment could not be used, where the attendee can act on it. Every other reason gets the general sentence. */
const REASONS: Record<string, string> = {
  REGISTRATIONS_RESTRICTED: 'New registrations were paused for this event before your registration could be completed.',
  DUPLICATE_EMAIL:     'A registration with this email address already exists for this event.',
  DUPLICATE_MOBILE:    'A registration with this mobile number already exists for this event.',
  EVENT_CAPACITY_FULL: 'This event became full before your registration could be completed.',
  PASS_CAPACITY_FULL:  'This pass sold out before your registration could be completed.',
  COUPON_EXHAUSTED:    'The coupon reached its usage limit before your registration could be completed.',
}

export function HeldPaymentCard({ phase, reason, checking, onCheck }: {
  phase: HoldPhase
  reason?: string
  checking: boolean
  onCheck: () => void
}) {
  return (
    <div role="status" aria-live="polite" className={cn(PANEL, 'mt-4 border-amber-500/30 p-4 text-left sm:p-5')}>
      <div className="flex items-start gap-3">
        <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-amber-600">
          <Clock3 className="size-4" />
        </span>
        <div className="min-w-0">
          <p className="text-fs-base font-bold text-foreground">
            {phase === 'refund_in_progress' ? 'Payment on hold – refund approved' : 'Payment on hold – awaiting admin review'}
          </p>
          <p className="mt-1 text-fs-xs leading-relaxed text-muted-foreground">
            {phase === 'refund_in_progress'
              ? <>An administrator has reviewed this payment and approved a refund, which is being processed. Once it is
                  refunded, you can register again if registrations are available.</>
              : <>We received your payment, but you are not registered.{' '}
                  {(reason && REASONS[reason]) || 'It could not be used to complete your registration.'}{' '}
                  An administrator needs to review the payment, and you do not need to do anything for now.</>}
            {' '}<strong className="font-semibold text-foreground">Please do not pay again.</strong>
          </p>
        </div>
      </div>
      <button
        type="button"
        onClick={onCheck}
        disabled={checking}
        className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), 'mt-4 w-full gap-1.5')}
      >
        <RotateCcw className="size-4" aria-hidden />
        {checking ? 'Checking…' : 'Check for an update'}
      </button>
    </div>
  )
}

export function RefundedPaymentNotice() {
  return (
    <div role="status" className={cn(PANEL, 'mt-4 p-4 text-left sm:p-5')}>
      <p className="text-fs-base font-bold text-foreground">Your payment has been refunded</p>
      <p className="mt-1 text-fs-xs leading-relaxed text-muted-foreground">
        That payment did not create a registration. You can register again when registrations are available.
      </p>
    </div>
  )
}

/**
 * The same status on the "Registration Unavailable" screen. A restricted event shows that screen instead of the form, so a
 * refresh would otherwise hide the hold from the person who paid. Reads the payment this browser already remembers;
 * renders nothing unless the server says it is on hold or refunded, and changes nothing.
 */
export function HeldPaymentNotice({ eventSlug }: { eventSlug: string }) {
  const [held, setHeld] = useState<{ state: 'on_hold' | 'refunded'; hold?: HoldPhase; reason?: string } | null>(null)
  const [checking, setChecking] = useState(false)

  async function check(): Promise<void> {
    let orderId = ''
    try { orderId = (JSON.parse(sessionStorage.getItem(`rd:pay:${eventSlug}`) ?? 'null') as { order?: { orderId?: string } } | null)?.order?.orderId ?? '' } catch { /* nothing remembered */ }
    if (!orderId) return
    setChecking(true)
    try {
      const res = await fetch('/api/registrations/payment-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderId }),
      })
      const json = await res.json() as { state?: string; hold?: HoldPhase; reason?: string }
      if (json.state === 'on_hold' || json.state === 'refunded') setHeld({ state: json.state, hold: json.hold, reason: json.reason })
    } catch { /* nothing learned: keep what is shown */ } finally { setChecking(false) }
  }

  useEffect(() => {
    const raf = requestAnimationFrame(() => void check())
    return () => cancelAnimationFrame(raf)
    // Once per visit; `check` only reads `eventSlug`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [eventSlug])

  if (!held) return null
  if (held.state === 'refunded') return <RefundedPaymentNotice />
  return <HeldPaymentCard phase={held.hold ?? 'awaiting_review'} reason={held.reason} checking={checking} onCheck={() => void check()} />
}
