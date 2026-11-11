// RD-B2 Task 4 · switching an event between Free and Paid — PURE.
//
// ═══ WHAT WAS WRONG ══════════════════════════════════════════════════════════
// The switch wrote only `pricing.eventType`. The passes kept the other mode's shape:
//   • Free → Paid: the pass editor had forced every pass to `type: 'free', price: 0`, so on a paid
//     event each pass still read "Free", its price input stayed disabled ("Not applicable"), and the
//     event published with ₹0 passes;
//   • Paid → Free: priced passes stayed priced, so Review / the server refused publishing
//     ("Paid Pass On A Free Event") with nothing on the step explaining why.
//
// ═══ THE CONVERSION ══════════════════════════════════════════════════════════
//   → free   every pass becomes `type: 'free'`, ₹0, early bird off. Complimentary and invite-only
//            passes keep their type (they are ₹0 already and are offered on free events).
//            Each pass's previous values are returned as a STASH, so switching back on the same
//            step restores exactly what the organizer entered. Prices are never cleared silently:
//            `pricedCleared` lists them for a confirmation first.
//   → paid   a pass in the stash is restored as it was. Any other `type: 'free'` pass becomes a
//            `paid` pass with no price (`needPrice`) — it is NOT left at ₹0 looking finished: the
//            editor requires a price and the server's publish rule `pass_price_missing` refuses a
//            paid pass at ₹0. An organizer who wants a free pass on a paid event chooses "Free
//            Pass" for it explicitly. Complimentary and invite-only passes are untouched.

export type PricingMode = 'free' | 'paid'

/** The pass fields this conversion reads and writes (EventPass / EventPassFull both fit). */
export interface PassPricingFields {
  id:               string
  name:             string
  type?:            string
  price:            number
  earlyBirdEnabled?: boolean
  earlyBirdPrice?:  number | null
}

export interface PassPriceStash {
  type?:            string
  price:            number
  earlyBirdEnabled?: boolean
  earlyBirdPrice?:  number | null
}

export interface PricingModePlan<P extends PassPricingFields> {
  passes:        P[]
  /** → free: passes whose entered price (or early-bird price) is set to ₹0 / off. */
  pricedCleared: { id: string; name: string; price: number }[]
  /** → paid: passes that became paid and still need a price. */
  needPrice:     { id: string; name: string }[]
  /** → paid: passes restored from the stash. */
  restored:      { id: string; name: string }[]
  /** The stash to keep for a later switch back (→ free returns a new one; → paid returns the rest). */
  stash:         Record<string, PassPriceStash>
}

const KEEP_TYPE = new Set(['complimentary', 'invite_only'])

export function planPricingModeSwitch<P extends PassPricingFields>(
  passes: readonly P[],
  to: PricingMode,
  stash: Readonly<Record<string, PassPriceStash>> = {},
): PricingModePlan<P> {
  const plan: PricingModePlan<P> = { passes: [], pricedCleared: [], needPrice: [], restored: [], stash: {} }
  for (const p of passes) {
    if (to === 'free') {
      plan.stash[p.id] = { type: p.type, price: p.price, earlyBirdEnabled: p.earlyBirdEnabled, earlyBirdPrice: p.earlyBirdPrice ?? null }
      if (p.price > 0 || (p.earlyBirdEnabled === true && (p.earlyBirdPrice ?? 0) > 0)) {
        plan.pricedCleared.push({ id: p.id, name: p.name, price: p.price })
      }
      plan.passes.push({
        ...p,
        type:             p.type && KEEP_TYPE.has(p.type) ? p.type : 'free',
        price:            0,
        earlyBirdEnabled: false,
        earlyBirdPrice:   null,
      } as P)
      continue
    }
    // → paid
    const saved = stash[p.id]
    if (saved) {
      plan.restored.push({ id: p.id, name: p.name })
      // A legacy pass with no recorded type keeps a priced pass priced.
      const type = saved.type ?? (saved.price > 0 ? 'paid' : p.type)
      plan.passes.push({ ...p, type, price: saved.price, earlyBirdEnabled: saved.earlyBirdEnabled ?? false, earlyBirdPrice: saved.earlyBirdPrice ?? null } as P)
      if (type === 'paid' && !(saved.price > 0)) plan.needPrice.push({ id: p.id, name: p.name })
      continue
    }
    // An untyped legacy pass that already has a price is a paid pass — never zeroed.
    if (p.type === 'free' || (p.type === undefined && !(p.price > 0))) {
      plan.needPrice.push({ id: p.id, name: p.name })
      plan.passes.push({ ...p, type: 'paid', price: 0 } as P)
      continue
    }
    if (p.type === 'paid' && !(p.price > 0)) plan.needPrice.push({ id: p.id, name: p.name })
    plan.passes.push(p)
  }
  return plan
}

/** The confirmation an organizer sees before a switch that changes entered values, or null. */
export function pricingModeConfirmation(to: PricingMode, plan: PricingModePlan<PassPricingFields>, formatPrice: (n: number) => string): {
  title: string; message: string; confirmLabel: string; cancelLabel: string
} | null {
  if (to === 'free' && plan.pricedCleared.length > 0) {
    const list = plan.pricedCleared.map(p => `${p.name || 'Untitled pass'} (${formatPrice(p.price)})`).join(' · ')
    return {
      title:        'Make this a free event?',
      message:      `These passes will be set to ₹0 and their early-bird prices turned off: ${list}. ` +
                    'Switching back to Paid while you are still on this step restores them.',
      confirmLabel: 'Switch to free',
      cancelLabel:  'Keep it paid',
    }
  }
  if (to === 'paid' && plan.needPrice.length > 0) {
    const list = plan.needPrice.map(p => p.name || 'Untitled pass').join(' · ')
    return {
      title:        'Make this a paid event?',
      message:      `These passes will become paid passes and need a price before you can publish: ${list}. ` +
                    'To keep a pass free, open it and choose “Free Pass”.',
      confirmLabel: 'Switch to paid',
      cancelLabel:  'Keep it free',
    }
  }
  return null
}
