'use client'

// PL-A8 · P3-3 — the visible, actionable outcome of a failed export (lib/download/fetchDownload). Before, a failed
// export only stopped its spinner. Retry re-runs the same export; Dismiss clears the notice.

export function ExportErrorNotice({ message, onRetry, onDismiss, retrying = false }: {
  message: string; onRetry: () => void; onDismiss: () => void; retrying?: boolean
}) {
  return (
    <div role="alert" data-testid="export-error" className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border border-destructive/30 bg-destructive/[0.05] px-3 py-2 text-[12.5px] text-destructive">
      <span className="min-w-0 flex-1">Export failed: {message}</span>
      <span className="flex shrink-0 gap-1.5">
        <button type="button" onClick={onRetry} disabled={retrying}
          className="rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground hover:bg-muted disabled:opacity-50">
          {retrying ? 'Retrying…' : 'Retry'}
        </button>
        <button type="button" onClick={onDismiss} className="rounded-md px-2 py-1 font-medium text-muted-foreground hover:text-foreground">Dismiss</button>
      </span>
    </div>
  )
}
