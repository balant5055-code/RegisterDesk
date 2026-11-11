'use client'

// RD-B4 Task 6 · "After Registration → Redirect to URL". Shown only for a CONFIRMED registration on
// the attendee's first arrival, with a destination the server already validated
// (lib/registrations/redirectUrl). The ticket, QR and downloads stay on the page above and below it;
// the attendee can go now or stay, and nothing happens until the countdown ends.

import { useEffect, useState } from 'react'
import { ArrowUpRight } from 'lucide-react'
import { REDIRECT_COUNTDOWN_SECONDS } from '@/lib/registrations/redirectUrl'

export function RedirectCountdown({ url }: { url: string }) {
  const [left, setLeft] = useState(REDIRECT_COUNTDOWN_SECONDS)
  const [stayed, setStayed] = useState(false)
  const host = (() => { try { return new URL(url).host } catch { return url } })()

  useEffect(() => {
    if (stayed) return
    if (left <= 0) { window.location.assign(url); return }
    const t = setTimeout(() => setLeft(n => n - 1), 1000)
    return () => clearTimeout(t)
  }, [left, stayed, url])

  return (
    <div
      data-testid="registration-redirect"
      className="mt-6 flex flex-col gap-3 rounded-xl border border-border/70 bg-card px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="text-fs-sm text-hero-ink" aria-live="polite">
        {stayed
          ? <>You’re staying on this page. Your ticket is below.</>
          : <>Taking you to <span className="font-semibold">{host}</span> in <span data-testid="registration-redirect-seconds" className="font-semibold tabular-nums">{left}</span> {left === 1 ? 'second' : 'seconds'}…</>}
      </p>
      {/* Phones: stacked, full width, so neither label wraps inside a fixed-height button. */}
      <div className="flex flex-col gap-2 sm:shrink-0 sm:flex-row sm:items-center">
        {!stayed && (
          <button type="button" onClick={() => setStayed(true)}
            className="inline-flex min-h-9 items-center justify-center rounded-lg border border-border px-3.5 py-1.5 text-fs-sm font-semibold text-hero-ink transition-colors hover:bg-muted">
            Stay on this page
          </button>
        )}
        <a href={url} rel="noopener noreferrer" data-testid="registration-redirect-link"
          className="inline-flex min-h-9 min-w-0 items-center justify-center gap-1.5 rounded-lg bg-primary px-3.5 py-1.5 text-center text-fs-sm font-semibold text-primary-foreground transition-colors hover:bg-primary/90 [overflow-wrap:anywhere]">
          Continue to {host} <ArrowUpRight className="size-4" aria-hidden />
        </a>
      </div>
    </div>
  )
}
