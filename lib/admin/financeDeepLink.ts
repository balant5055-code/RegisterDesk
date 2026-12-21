// RD-E360-P4 · Event 360 → Finance Console deep links. Pure, client-safe.
//
// The Finance Console pages read ONE optional parameter, `event` (an event slug), plus `tab` on the console itself.
// It only pre-fills a filter the page already has; every page still asks its own Super Admin API, which re-validates
// the value. No organizer uid is ever put in a URL: the event is the only scope a link carries. With no parameter
// (or an invalid one) each page opens exactly as it always has.

export const EVENT_PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/

type Params = { [key: string]: string | string[] | undefined }

/** A single valid event slug from the page's search parameters, else null. */
export function eventParam(sp: Params): string | null {
  const v = sp.event
  return typeof v === 'string' && EVENT_PARAM_RE.test(v) ? v : null
}

/** The Finance Console tab named in the URL, when it is one of the allowed tabs; else null. */
export function tabParam<T extends string>(sp: Params, allowed: readonly T[]): T | null {
  const v = sp.tab
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null
}

/** The console tabs a link may open (every one exists today; unknown values open the default). */
export const LINKABLE_CONSOLE_TABS = ['refund-requests', 'failed-refunds'] as const

export function financeLinks(slug: string) {
  const e = encodeURIComponent(slug)
  return {
    refundRequests:  `/admin/finance?tab=refund-requests&event=${e}`,
    /** Held payments and failed refunds: the screen where a Super Admin decides them. */
    failedRefunds:   `/admin/finance?tab=failed-refunds&event=${e}`,
    settlementQueue: `/admin/finance/settlement-queue?event=${e}`,
    reconciliation:  `/admin/finance/reconciliation?event=${e}`,
  }
}
