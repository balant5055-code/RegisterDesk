'use client'

// F9 · Share a link — natively where that is the right tool, by copying everywhere else.
//
// ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
// The Passes tab showed a Share button whenever `navigator.share` existed — which includes
// desktop Chrome on Windows, where it opens the OS share window outside the page. The handler
// awaited it inside `catch {}`: no pending state, no repeat-click guard, no feedback, no
// fallback. In production the click produced nothing visible and the tab then refused to
// navigate until reloaded (the pending OS share UI held it — a hypothesis, but the gaps in the
// handler are certain).
//
// The rules here:
//   • The native sheet is offered only on a touch-first device (`pointer: coarse`) whose
//     browser can share this payload (`canShare`, when the browser has it). Desktop gets Copy.
//   • One share at a time — a second call while one is pending is ignored, never queued.
//   • AbortError (the person closed the sheet) is silent. Any other failure falls back to
//     copying the link, and the outcome is always reported so the caller can SAY what happened.
//   • Capability is read through `useSyncExternalStore` with a `false` server snapshot, so the
//     server render and the first client render agree (no hydration mismatch).
//
// No request, no persistence, no analytics — this only touches the browser APIs it names.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'

export interface ShareData { title?: string; url: string }

export type ShareOutcome =
  | 'shared'      // the native sheet completed
  | 'copied'      // the link is on the clipboard (directly, or as the fallback)
  | 'dismissed'   // the person closed the native sheet — say nothing
  | 'failed'      // neither sharing nor copying worked — show the link to select

/** The browser surface the helper uses, injectable so it can be tested without a DOM. */
export interface ShareEnv {
  share?:     (data: ShareData) => Promise<void>
  canShare?:  (data: ShareData) => boolean
  writeText?: (text: string) => Promise<void>
  /** True on a touch-first device (`(pointer: coarse)`). */
  coarsePointer: boolean
}

/** Whether the native share sheet is the right tool for this payload on this device. */
export function nativeShareAppropriate(env: ShareEnv, data: ShareData): boolean {
  if (typeof env.share !== 'function' || !env.coarsePointer) return false
  if (typeof env.canShare === 'function') {
    try { return env.canShare(data) } catch { return false }
  }
  return true
}

/** Copy only. */
export async function copyLink(url: string, env: ShareEnv): Promise<'copied' | 'failed'> {
  if (typeof env.writeText !== 'function') return 'failed'
  try { await env.writeText(url); return 'copied' } catch { return 'failed' }
}

/** Native share where appropriate; otherwise — or when sharing fails — copy the link. */
export async function shareOrCopy(data: ShareData, env: ShareEnv): Promise<ShareOutcome> {
  if (nativeShareAppropriate(env, data)) {
    try {
      await env.share!(data)
      return 'shared'
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') return 'dismissed'
      // NotAllowedError / InvalidStateError / TypeError / anything else → the link still gets out.
    }
  }
  return copyLink(data.url, env)
}

/** The live browser surface. Only call in an event handler or effect (never during render). */
export function browserShareEnv(): ShareEnv {
  const nav = typeof navigator !== 'undefined' ? navigator : undefined
  return {
    share:     typeof nav?.share === 'function' ? (d: ShareData) => nav.share(d) : undefined,
    canShare:  typeof nav?.canShare === 'function' ? (d: ShareData) => nav.canShare(d) : undefined,
    writeText: nav?.clipboard && typeof nav.clipboard.writeText === 'function'
      ? (t: string) => nav.clipboard.writeText(t) : undefined,
    coarsePointer: typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches,
  }
}

// ─── React ────────────────────────────────────────────────────────────────────

const COARSE = '(pointer: coarse)'

function subscribeCoarse(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const mq = window.matchMedia(COARSE)
  mq.addEventListener?.('change', onChange)
  return () => mq.removeEventListener?.('change', onChange)
}
function canNativeShareNow(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.share === 'function'
    && typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    && window.matchMedia(COARSE).matches
}

/** Whether to OFFER a native Share button. False on the server and on desktop. */
export function useCanNativeShare(): boolean {
  return useSyncExternalStore(subscribeCoarse, canNativeShareNow, () => false)
}

export interface ShareLinkState {
  pending: boolean
  /** The last outcome, cleared after a few seconds; null while idle. */
  outcome: ShareOutcome | null
  share:   (data: ShareData) => Promise<void>
  copy:    (url: string) => Promise<void>
}

/** Pending + feedback state around shareOrCopy / copyLink, with a one-at-a-time guard. */
export function useShareLink(resetMs = 2500): ShareLinkState {
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<ShareOutcome | null>(null)
  const inFlight = useRef(false)
  const timer    = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  const settle = useCallback((o: ShareOutcome) => {
    setOutcome(o === 'dismissed' ? null : o)
    if (timer.current) clearTimeout(timer.current)
    // A failure keeps its message (and the selectable link) until the next attempt.
    if (o !== 'failed') timer.current = setTimeout(() => setOutcome(null), resetMs)
  }, [resetMs])

  const run = useCallback(async (op: () => Promise<ShareOutcome>) => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    try { settle(await op()) }
    catch { settle('failed') }
    finally { inFlight.current = false; setPending(false) }
  }, [settle])

  const share = useCallback((data: ShareData) => run(() => shareOrCopy(data, browserShareEnv())), [run])
  const copy  = useCallback((url: string) => run(() => copyLink(url, browserShareEnv())), [run])

  return { pending, outcome, share, copy }
}
