// Shared organizer-finance display formatters (Phase H.5.1).
//
// Extracted verbatim from the finance page so the Settlement Center, the shared
// settlement components, and the finance overview all render money/dates
// identically — one source instead of per-page copies. Presentation only.

// P2.1A — the compact units, in PAISE: thousand (K), lakh (L = ₹1,00,000) and crore (Cr = ₹1,00,00,000). The lakh unit
// was ₹10,00,000 (ten lakh) before, so ₹10,00,000 read "₹1.00L" — ten times too low — and everything from ₹1,00,000 up
// read as K.
const THOUSAND_PAISE = 1_000 * 100
const LAKH_PAISE     = 1_00_000 * 100
const CRORE_PAISE    = 1_00_00_000 * 100

/** Integer division rounding half away from zero (non-negative inputs). */
const divRound = (n: number, d: number) => Math.floor((n + Math.floor(d / 2)) / d)

/**
 * Compact ₹ with K / L / Cr abbreviation (the finance overview KPIs), two decimals. Integer-paise arithmetic only (no
 * float division of the amount), so the shown hundredths are exactly rounded. Below ₹1,000 the exact amount is shown.
 * When rounding reaches the next unit it is shown in that unit (₹99,999.99 → "₹1.00L", never "₹100.00K").
 * Negative amounts keep their sign ("−₹1.50K"); a non-finite input shows "—". Display only — never parse it back.
 */
export function formatCompactINR(paise: number): string {
  if (!Number.isFinite(paise)) return '—'
  const p = Math.round(paise)
  const sign = p < 0 ? '−' : ''
  const abs = Math.abs(p)
  const two = (hundredths: number) => `${Math.floor(hundredths / 100)}.${String(hundredths % 100).padStart(2, '0')}`
  if (abs < THOUSAND_PAISE) return `${sign}₹${two(abs)}`
  // the unit is chosen on the exact amount, then promoted if its 2-decimal rounding reaches 100 of that unit
  let unit = abs >= CRORE_PAISE ? CRORE_PAISE : abs >= LAKH_PAISE ? LAKH_PAISE : THOUSAND_PAISE
  let h = divRound(abs, unit / 100)
  if (unit === THOUSAND_PAISE && h >= 100 * 100) { unit = LAKH_PAISE; h = divRound(abs, unit / 100) }
  if (unit === LAKH_PAISE && h >= 100 * 100) { unit = CRORE_PAISE; h = divRound(abs, unit / 100) }
  const suffix = unit === CRORE_PAISE ? 'Cr' : unit === LAKH_PAISE ? 'L' : 'K'
  return `${sign}₹${two(h)}${suffix}`
}

/**
 * PL-A8 · P3-1 — the EXACT amount, to the paisa, Indian digit grouping ("₹1,23,456.78"). For every place a user makes
 * a financial decision from the figure (a payout amount, a settlement row, a registration's charge / refund), where
 * the compact form ("₹1.23L") or a whole-rupee rounding is not good enough. Integer-paise arithmetic only. Negative
 * amounts keep their sign ("−₹12.50"); a non-finite input shows "—". `trimZeroPaise` drops a ".00" (₹500 not ₹500.00).
 */
export function formatExactINR(paise: number, opts: { trimZeroPaise?: boolean } = {}): string {
  if (!Number.isFinite(paise)) return '—'
  const p = Math.round(paise)
  const abs = Math.abs(p)
  const rupees = Math.floor(abs / 100).toLocaleString('en-IN')
  const fraction = abs % 100
  const tail = opts.trimZeroPaise && fraction === 0 ? '' : `.${String(fraction).padStart(2, '0')}`
  return `${p < 0 ? '−' : ''}₹${rupees}${tail}`
}

/** Short readable date; em-dash for null. */
export function formatShortDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric',
  })
}
