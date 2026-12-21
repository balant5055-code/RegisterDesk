// F-01 follow-up — client-side paging of the Super Admin review lists returned by GET /api/admin/failed-refunds
// (stranded-capture reviews and refused-credit reviews). PURE: shared by the Finance page and its tests, so the
// request the page actually sends is the one under test.

/** Review records per page — the API's maximum (app/api/admin/failed-refunds/route.ts REVIEW_PAGE_MAX). */
export const REVIEW_PAGE_SIZE = 100

export type ReviewListKind = 'stranded' | 'refused'

/**
 * The query string for the NEXT page of one review list. `reviewPageSize` is the review-list page size (100);
 * `pageSize` only sizes the failed-refunds table the same response also carries, which this request does not use.
 */
/** `event` keeps the page inside the event the list is filtered to. */
export function reviewPageQuery(kind: ReviewListKind, cursor: string, event: string | null = null): URLSearchParams {
  return new URLSearchParams({
    status: 'open', pageSize: '1', reviewPageSize: String(REVIEW_PAGE_SIZE),
    [kind === 'stranded' ? 'reviewCursor' : 'refusedCursor']: cursor,
    ...(event ? { event } : {}),
  })
}

/** Appends a page, never duplicating a record (a repeated or overlapping request adds nothing twice). */
export function mergeReviewPage<T>(prev: T[], next: T[], key: (t: T) => string): T[] {
  const seen = new Set(prev.map(key))
  return [...prev, ...next.filter(t => !seen.has(key(t)) && (seen.add(key(t)), true))]
}
