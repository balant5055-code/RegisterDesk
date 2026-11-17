// RD-CHECKIN-AUDIT M3 (2026-11-11) — how a gate walk-in is paid for, decided against the PASS's own price.
//
// Before: the route accepted 'free' | 'cash' | 'upi' | 'complimentary' for ANY pass and the panel defaulted to
// Free, so a gate lead (checkin + walkin) could admit people on a paid pass for ₹0 with no authority and no
// reason — and an operator who took cash but left the default recorded the sale as free.
//
// Approved rule (owner, 2026-11-11):
//   • a FREE pass (price 0)  → 'free' only.
//   • a PAID pass            → 'cash' or 'upi' (collected at the gate, recorded as paid at the pass price);
//                              'complimentary' only for a caller holding the `registrations` permission
//                              (owner / admin / manager — never checkin_staff or checkin_lead) AND with a
//                              reason; 'free' is refused.
// PURE and server-side: the route calls this with the pass it loaded and the caller's own permissions, so a
// manipulated request cannot pick its way past it. The panel only mirrors it.

export const WALKIN_PAYMENT_MODES = ['free', 'cash', 'upi', 'complimentary'] as const
export type WalkinPaymentMode = typeof WALKIN_PAYMENT_MODES[number]

export const COMP_REASON_MIN = 3
export const COMP_REASON_MAX = 300

export type WalkinPaymentDecision =
  | {
      ok: true
      paymentStatus: 'paid' | 'not_required'
      amountPaise:   number
      /** stored on the registration; undefined for a free pass */
      paymentMethod: 'cash' | 'upi' | 'complimentary' | undefined
      complimentary: boolean
      reason:        string | null
    }
  | { ok: false; status: 400 | 403; error: string; message: string }

/** The modes a caller may choose for a pass — what the panel offers, from the same rule. */
export function allowedWalkinModes(pricePaise: number, canComp: boolean): WalkinPaymentMode[] {
  if (pricePaise <= 0) return ['free']
  return canComp ? ['cash', 'upi', 'complimentary'] : ['cash', 'upi']
}

/** The mode the panel selects first: Free on a free pass, Cash on a paid one. */
export function defaultWalkinMode(pricePaise: number): WalkinPaymentMode {
  return pricePaise > 0 ? 'cash' : 'free'
}

/** The mode actually in effect: the operator's choice when the pass allows it, otherwise the pass's default. */
export function resolveWalkinMode(chosen: WalkinPaymentMode, pricePaise: number, canComp: boolean): WalkinPaymentMode {
  return allowedWalkinModes(pricePaise, canComp).includes(chosen) ? chosen : defaultWalkinMode(pricePaise)
}

export function decideWalkinPayment(input: {
  pricePaise: number
  mode:       unknown
  /** the CALLER's own authority (server-derived) — holds `registrations` */
  canComp:    boolean
  reason?:    unknown
}): WalkinPaymentDecision {
  const mode = input.mode
  if (typeof mode !== 'string' || !(WALKIN_PAYMENT_MODES as readonly string[]).includes(mode)) {
    return { ok: false, status: 400, error: 'INVALID_PAYMENT_MODE', message: 'Invalid payment mode.' }
  }
  const price = Math.max(0, Math.round(input.pricePaise))

  if (price === 0) {
    if (mode !== 'free') {
      return { ok: false, status: 400, error: 'PAYMENT_MODE_NOT_ALLOWED', message: 'This pass is free — choose Free.' }
    }
    return { ok: true, paymentStatus: 'not_required', amountPaise: 0, paymentMethod: undefined, complimentary: false, reason: null }
  }

  if (mode === 'cash' || mode === 'upi') {
    return { ok: true, paymentStatus: 'paid', amountPaise: price, paymentMethod: mode, complimentary: false, reason: null }
  }
  if (mode === 'free') {
    return { ok: false, status: 400, error: 'PAYMENT_MODE_NOT_ALLOWED', message: 'This is a paid pass — record Cash or UPI.' }
  }
  // complimentary on a paid pass
  if (!input.canComp) {
    return { ok: false, status: 403, error: 'COMPLIMENTARY_NOT_PERMITTED',
      message: 'Only the event owner or a manager can admit someone on a paid pass without payment.' }
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (reason.length < COMP_REASON_MIN) {
    return { ok: false, status: 400, error: 'REASON_REQUIRED', message: 'Give a reason for the complimentary admission.' }
  }
  return {
    ok: true, paymentStatus: 'not_required', amountPaise: 0, paymentMethod: 'complimentary',
    complimentary: true, reason: reason.slice(0, COMP_REASON_MAX),
  }
}
