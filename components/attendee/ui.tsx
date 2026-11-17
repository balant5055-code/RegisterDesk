'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Inbox, AlertCircle } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { statusToneCls } from '@/lib/ui/statusColors'
import { runAttendeeListRequest, currentAttendeeLocation } from '@/lib/attendee/sessionExpiry'

// ─── Shared list fetch hook ──────────────────────────────────────────────────
//
// P-1: the API pages with a signed `nextCursor`; this hook used to drop it, so every list
// silently stopped at the first page. `loadMore` appends the next page:
//   • one request at a time — repeated clicks while a page is in flight are ignored;
//   • loaded items are kept on append and on a failed append (the error is separate);
//   • a reload starts a new "generation", so a page still in flight from before it can
//     never be appended to the fresh list.
//
// M1-3: a 401 means the session expired — the attendee is sent to the login page with this
// page as `next` (lib/attendee/sessionExpiry: once, however many requests see the 401, and
// never after unmount or for a superseded request). Every other failure keeps its existing
// error message; while the redirect happens the list keeps showing its loading state.

interface ListPage<T> { items: T[]; nextCursor?: string | null }

export interface AttendeeListState<T> {
  items:         T[] | null
  loading:       boolean
  error:         string | null
  reload:        () => void
  loadMore:      () => void
  hasMore:       boolean
  loadingMore:   boolean
  loadMoreError: string | null
}

export function useAttendeeList<T>(path: string): AttendeeListState<T> {
  const [items,         setItems]         = useState<T[] | null>(null)
  const [loading,       setLoading]       = useState(true)
  const [error,         setError]         = useState<string | null>(null)
  const [nextCursor,    setNextCursor]    = useState<string | null>(null)
  const [loadingMore,   setLoadingMore]   = useState(false)
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null)
  const inFlight   = useRef(false)
  const generation = useRef(0)
  const mounted    = useRef(false)
  const router     = useRouter()

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }   // late results are ignored (isCurrent below)
  }, [])

  const reload = useCallback(() => {
    const gen = ++generation.current
    inFlight.current = false
    setLoading(true); setError(null); setLoadMoreError(null); setLoadingMore(false)
    void runAttendeeListRequest<ListPage<T>>(path, {
      replace:      href => router.replace(href),
      currentPath:  () => currentAttendeeLocation(),
      isCurrent:    () => mounted.current && gen === generation.current,
      errorMessage: 'Failed to load. Please try again.',
    }).then(out => {
      if (out.kind === 'ok') {
        setItems(out.data.items)
        setNextCursor(out.data.nextCursor ?? null)
        setLoading(false)
      } else if (out.kind === 'error') {
        setError(out.message)
        setLoading(false)
      }
      // 'redirected' / 'suppressed': leaving for login — stay in the loading state.
      // 'stale': a newer request, or an unmount, owns the state now.
    })
  }, [path, router])

  const loadMore = useCallback(() => {
    if (!nextCursor || inFlight.current) return
    inFlight.current = true
    const gen = generation.current
    setLoadingMore(true); setLoadMoreError(null)
    const sep = path.includes('?') ? '&' : '?'
    void runAttendeeListRequest<ListPage<T>>(`${path}${sep}cursor=${encodeURIComponent(nextCursor)}`, {
      replace:      href => router.replace(href),
      currentPath:  () => currentAttendeeLocation(),
      isCurrent:    () => mounted.current && gen === generation.current,
      errorMessage: 'Could not load more. Please try again.',
    }).then(out => {
      if (out.kind === 'ok') {
        setItems(prev => [...(prev ?? []), ...out.data.items])
        setNextCursor(out.data.nextCursor ?? null)
      } else if (out.kind === 'error') {
        setLoadMoreError(out.message)
      } else {
        return   // redirecting, or stale: leave the in-flight guard set
      }
      inFlight.current = false
      setLoadingMore(false)
    })
  }, [path, nextCursor, router])

  // Deferred so the fetch's setState calls don't run synchronously in the effect body.
  useEffect(() => {
    const t = setTimeout(() => { reload() }, 0)
    return () => clearTimeout(t)
  }, [reload])

  return { items, loading, error, reload, loadMore, hasMore: nextCursor !== null, loadingMore, loadMoreError }
}

// ─── Load more ─────────────────────────────────────────────────────────────────

export function LoadMoreButton({ hasMore, loading, error, onClick }: {
  hasMore: boolean; loading: boolean; error: string | null; onClick: () => void
}) {
  if (!hasMore) return null
  return (
    <div className="mt-4 flex flex-col items-center gap-2">
      {error && <p className="text-[12.5px] text-destructive" role="alert">{error}</p>}
      <button
        type="button"
        onClick={onClick}
        disabled={loading}
        aria-busy={loading}
        className="inline-flex items-center gap-2 rounded-lg border border-border bg-card px-4 py-2 text-[13px] font-medium text-foreground hover:bg-muted disabled:opacity-60"
      >
        {loading && <Loader2 className="size-3.5 animate-spin" aria-hidden />}
        {loading ? 'Loading…' : error ? 'Try again' : 'Load more'}
      </button>
    </div>
  )
}

// ─── Event timing label ────────────────────────────────────────────────────────
// P-1: upcoming / ongoing / past, classified server-side in the EVENT's timezone. Uses the
// existing accent tokens (lib/ui/statusColors' palette); 'unscheduled' renders nothing.

const TIMING: Record<string, { label: string; cls: string }> = {
  upcoming: { label: 'Upcoming',      cls: 'bg-accent-event-bg  text-accent-event-fg  ring-accent-event-fg/20'  },
  ongoing:  { label: 'Happening now', cls: 'bg-accent-verify-bg text-accent-verify-fg ring-accent-verify-fg/20' },
  past:     { label: 'Past',          cls: 'bg-muted text-muted-foreground ring-border' },
}

export function TimingBadge({ timing }: { timing?: string | null }) {
  const t = timing ? TIMING[timing] : undefined
  if (!t) return null
  return (
    <span className={cn('inline-flex shrink-0 rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1', t.cls)}>
      {t.label}
    </span>
  )
}

// ─── Formatting ────────────────────────────────────────────────────────────────

export function fmtDate(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
}

export function fmtINR(paise: number): string {
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 0 })}`
}

// ─── Page header ────────────────────────────────────────────────────────────────

export function AttendeePageHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="mb-5">
      <h1 className="text-[20px] font-bold tracking-tight text-foreground">{title}</h1>
      {subtitle && <p className="mt-0.5 text-[13.5px] text-muted-foreground">{subtitle}</p>}
    </div>
  )
}

// ─── States ──────────────────────────────────────────────────────────────────────

export function LoadingState({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border bg-card py-16 text-muted-foreground">
      <Loader2 className="size-5 animate-spin" aria-hidden />
      <p className="text-[13px]">{label}</p>
    </div>
  )
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-destructive/30 bg-destructive/5 py-14 text-center">
      <AlertCircle className="size-6 text-destructive" aria-hidden />
      <p className="px-6 text-[13.5px] text-destructive">{message}</p>
      {onRetry && (
        <button onClick={onRetry} className="rounded-lg border border-border bg-card px-4 py-2 text-[13px] font-medium text-foreground hover:bg-muted">
          Try again
        </button>
      )}
    </div>
  )
}

/**
 * `titleAs` (M2-9 · #4): a page whose ONLY content is this empty state (e.g. "Registration not found") passes 'h1' so
 * the page has its heading. Default 'p' — every list's empty state sits under the page's own <h1> and is unchanged.
 * Same text and styling either way.
 */
export function EmptyState({ title, hint, titleAs: Title = 'p' }: { title: string; hint?: string; titleAs?: 'p' | 'h1' }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border py-16 text-center">
      <div className="flex size-11 items-center justify-center rounded-full bg-muted/60">
        <Inbox className="size-5 text-muted-foreground" aria-hidden />
      </div>
      <Title className="text-[14px] font-medium text-foreground">{title}</Title>
      {hint && <p className="max-w-xs px-6 text-[13px] text-muted-foreground">{hint}</p>}
    </div>
  )
}

export function ListSkeleton({ rows = 4 }: { rows?: number }) {
  return (
    <div className="space-y-2.5" aria-hidden>
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="h-14 animate-pulse rounded-xl border border-border bg-muted/30" />
      ))}
    </div>
  )
}

// ─── Status badge ──────────────────────────────────────────────────────────────
// GA-7D S2: tone map centralised in lib/ui/statusColors (statusToneCls) — no local
// duplicate, so an attendee's status never renders a different colour than the
// organizer sees for the same status.

export function StatusBadge({ status }: { status: string }) {
  const tone = statusToneCls[status] ?? 'bg-muted text-muted-foreground ring-border'
  return (
    <span className={cn('inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ring-1', tone)}>
      {status.replace(/_/g, ' ')}
    </span>
  )
}
