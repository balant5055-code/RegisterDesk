# RD-COUPON-COMBINED — combined licence coupons

One licence coupon that discounts registration capacity and every prepaid service (WhatsApp, certificates,
photos) on any licence purchase: a new event's activation, an add-on, or a live event's purchase or capacity
change. Existing **activation** coupons keep working exactly as before.

Status: implemented on `feature/combined-coupons`; **not enabled in production**. Production activation needs the
CA confirmation (D8) and the checklist at the end.

## Decisions

| # | Decision |
|---|---|
| D1 | A fixed discount is applied **before GST**. |
| D2 | Existing coupons stay activation-only. A coupon's scope never changes; convert one by **cloning** it with a new scope. |
| D3 | A combined coupon covers all four lines (capacity, WhatsApp, certificates, photos); there are no per-service toggles. |
| D4 | Min/max purchase is checked against the **pre-GST eligible subtotal**. |
| D5 | Per-organizer usage is restored only on a confirmed full licence refund; global usage is never restored. |
| D6 | The capacity-decrease fee is never discounted. |
| D7 | A payable of 1–99 paise is refused (below the gateway minimum); it is never silently adjusted. |
| D8 | GST treatment and SAC must be confirmed by the CA before production activation. |
| D9 | `licenseCoupons.allowFreeOrder` (Business Configuration) — default **OFF**. Off ⇒ a coupon that makes an order ₹0 is refused. |
| D10 | No invoice or credit-note generation. |
| D11 | The discount is split across eligible lines by `largest-remainder-v1`; ties go capacity → WhatsApp → certificates → photos. |
| D12 | The coupon code the organizer typed is kept in `sessionStorage` only (`rd.coupon.{draftId}`, `rd.coupon.cap.{eventId}`). |
| D13 | An unpaid version-2 order keeps the coupon terms it was priced on after edits or expiry, but settlement is refused if the coupon is paused, archived, disabled, the master switch is off, `allowFreeOrder` was turned off for a ₹0 order, or a usage limit is exhausted. |
| D14 | An abandoned free-coupon order expires after 30 minutes. Enforced twice, independently of `LICENCE_ORDER_EXPIRY_MODE`: every settlement transaction refuses a ₹0 order from exactly 30:00 after its **server** `createdAt` (or with no trusted `createdAt`) — `checkout_expired`, nothing granted, redeemed, counted or held — and the expiry cron marks it expired. A late, halted or missing cron therefore cannot extend the window. |

## Pricing (one engine)

`lib/licensing/coupons/combinedPricing.ts` is pure and works in integer paise.

1. List lines come from the server's own quote: the capacity snapshot plus the service items.
2. Percentage: `floor(S × pct / 100)` of the eligible pre-GST subtotal `S`, capped by the coupon's max discount
   and the business-config cap. Fixed: the value, capped. Free: `S`.
3. The discount is allocated across eligible lines (D11). GST is recomputed per line on the net taxable value.
4. `payable = Σ net line totals`. ₹0 needs `allowFreeOrder` (D9); 1–99 paise is refused (D7).

No coupon ⇒ list price, unchanged — version-1 orders are never repriced.

## Order record (version 2)

A combined-coupon order is written with `pricingVersion: 2`, `couponScope: 'combined'`, `pricedLines`,
`pricingTotals`, `couponApplication` (the frozen terms + config + `pricedAtMs`, engine and allocation method) and
`settlementMode` (`razorpay` | `free_coupon`). Legacy fields keep their meaning: `amountPaise` =
`razorpayAmountPaise` = `finalPricePaise` = payable; `discountPaise` = list total − payable.

`verifyPricedOrder` (`lib/licensing/coupons/pricedOrder.ts`) re-derives the payable from the stored lines and
frozen terms at every settlement; any mismatch refuses the order. **Settlement never reprices.**

## Redemption (single writer)

`lib/licensing/coupons/redemption.ts` is the only code that writes coupon usage. Inside the settlement
transaction it reads the coupon, the per-organizer counter and the redemption record, decides (version 1:
`revalidateCouponAtSettlement`, exactly as before; version 2: D13), then increments `currentUses`, sets the
counter and `create`s one immutable record in `licenseCouponRedemptions/{orderId}__{razorpayOrderId | free_<createdAtMs>}`.
A second settlement of the same checkout finds the record and is refused, so redemption is exactly once.

The key is per **checkout attempt**, deliberately not `{orderId}` alone: the primary guard is the order's
`created → paid` transition in the same transaction (a paid order answers "already"); the attempt-level record is
the second guard. `lic_{eventId}` is reused when an organizer buys again after a confirmed full refund, and that new,
legitimate checkout must be able to redeem under its own record (a plain `{orderId}` key would refuse it forever).
Add-on and capacity orders get a new order id per checkout.

A refused coupon on a paid order **holds the payment** for review (existing hold flow); a refused free order is
simply failed. Nothing is granted.

## Purchase surfaces

| Flow | Server | Settles via |
|---|---|---|
| F1 activation (new event) | `/api/licensing/purchase` | `activateLicenseOrder` |
| F2 add-on (draft) | `/api/licensing/purchase` → `purchaseAddon` | `activateAddonOrder` |
| F3 add-on (live) | `/api/licensing/published/purchase` → `purchaseAddon` | `activateAddonOrder` |
| F4 capacity change (live) | `/api/licensing/published/purchase` → `openCapacityCheckout` | `applyCapacityChange` |
| F5 capacity change (dashboard) | `/api/licensing/capacity/order` | `applyCapacityChange` |
| F6 print badges | unchanged (badge coupons are separate) | — |

Every settlement caller (`checkout/confirm`, `capacity/confirm`, webhook recovery, `serviceOrderSweep`,
`activationSelfHeal`) goes through the same functions, so the same checks apply everywhere and remain idempotent.

The quote routes (`checkout/quote`, `capacity/quote`) accept `couponCode` and return the server's verdict in
`coupon`. The page sends only a code the server accepted plus the payable it showed (`expectedTotalPaise`); the
purchase route re-prices and refuses a different total (`QUOTE_CHANGED`) before any Razorpay order exists.

## Refunds and reporting

- Wallet refund caps value a version-2 lot at its **net** line total (after the discount, incl. GST), exactly:
  `F(n) = ⌊n × total ÷ quantity⌋`, so partial refunds sum to the lot total to the paisa (`PurchaseLot.exact`).
  Version-1 lots are valued exactly as before.
- The unused-value estimate uses the net pre-GST value for version-2 orders (report only; moves no money).
- The purchase email lists net lines and "Coupon CODE discount (before GST)".
- Admin: the event commercial panel shows the discount split; the coupon drawer shows redemption records by
  order type, discount before GST, total reduction and free orders.

## Admin

- Create: scope (immutable), type/value (fixed labelled before GST for combined), max discount, min/max purchase,
  start/expiry, usage and per-organizer limits, event types, visibility, notes, mandatory reason (audited).
- Edit: scope refused; a warning explains D13. Clone takes an optional target scope (conversion, D2).
- Business Configuration: "Allow ₹0 orders (combined coupons)" — default OFF.

## Security

`licenseCoupons`, `licenseCouponRedemptions` and `licenseOrders` are `allow read, write: if false` for clients
(`firestore.rules`); everything is written through the Admin SDK on the server.

## Production activation checklist (not authorised yet)

1. CA confirms GST treatment and SAC for discounted capacity and services (D8).
2. Review and deploy `firestore.rules` (adds the explicit `licenseCouponRedemptions` deny; default-deny already applied).
3. Razorpay end-to-end test with **test** credentials (never `.env.local`, which holds live keys).
4. Decide `allowFreeOrder` (leave OFF unless free orders are wanted).
5. Create the first combined coupon disabled, verify a quote in production, then enable it.
6. Review existing fixed-value activation coupons created through the old Admin dialog: it sent ₹ as paise
   (100× too small); the dialog is fixed here, stored values are unchanged. The fix is pinned by a real browser test
   (`e2e/adminFixedCoupon.spec.ts`, project `admin-coupons`: ₹100 → 10,000 paise → shown as ₹100).
