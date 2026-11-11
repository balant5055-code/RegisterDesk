'use client'

// RD-B2 Task 10 · the screen after an event is submitted (first submission or resubmission).
//
// Rendered by the wizard both right after a submission AND when the same tab reloads, from the
// draft's PERSISTED lifecycle (lib/events/builder/submissionOutcome). It is presentation only: it
// submits nothing, publishes nothing and registers nothing — every action is a link or a local
// navigation back into the wizard.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { motion, useReducedMotion } from 'framer-motion'
import type { LucideIcon } from 'lucide-react'
import {
  AlertCircle, ArrowLeft, ArrowRight, BarChart3, Check, CheckCircle2, Clock, Copy, ExternalLink,
  LayoutDashboard, PencilLine, Send, Users,
} from 'lucide-react'
import { buttonVariants } from '@/components/ui'
import { cn } from '@/lib/utils/cn'
import { EASE } from '@/lib/events/builder/constants'
import { readIntent, clearIntent, returnLabelFor } from '@/lib/wallet/purchaseIntent'
import {
  submissionActions, submissionCopy, outcomeIsLive, forgetSubmission, readRememberedSubmission, rememberSubmission,
  type SubmissionActionId, type SubmissionOutcome, type SubmissionTone, type SubmissionKind,
} from '@/lib/events/builder/submissionOutcome'

const TONE: Record<SubmissionTone, { pill: string; dot: string; icon: LucideIcon }> = {
  success:   { pill: 'bg-accent-money-bg text-accent-money-fg',       dot: 'bg-accent-money-fg',    icon: CheckCircle2 },
  review:    { pill: 'bg-accent-pending-bg text-accent-pending-fg',   dot: 'bg-accent-pending-fg',  icon: Clock },
  attention: { pill: 'bg-accent-critical-bg text-accent-critical-fg', dot: 'bg-accent-critical-fg', icon: AlertCircle },
  neutral:   { pill: 'bg-accent-neutral-bg text-accent-neutral-fg',   dot: 'bg-accent-neutral-fg',  icon: Send },
}

const ACTION_ICON: Record<SubmissionActionId, LucideIcon> = {
  view_live: ExternalLink, attendees: Users, analytics: BarChart3, workspace: LayoutDashboard, review_changes: PencilLine,
}

export interface SubmissionSuccessProps {
  outcome:    SubmissionOutcome
  draftId:    string
  eventName:  string
  isFree:     boolean
  /** The canonical public path (`/events/{slug}`), or null. Used only while the event is live. */
  publicPath: string | null
  /** changes_requested only — leaves this screen for the wizard's Review step. */
  onReviewChanges?: () => void
}

export function SubmissionSuccess({ outcome, draftId, eventName, isFree, publicPath, onReviewChanges }: SubmissionSuccessProps) {
  const copy    = submissionCopy(outcome, { eventName, isFree })
  const tone    = TONE[copy.tone]
  const live    = outcomeIsLive(outcome)
  const actions = submissionActions(outcome, { draftId, publicPath: live ? publicPath : null })
  const primary = actions.find(a => a.id === (outcome === 'changes_requested' ? 'review_changes' : 'workspace'))
  const cards   = actions.filter(a => a !== primary)
  const reduce  = useReducedMotion()

  // Move focus to the heading so a screen reader announces the result, not the page chrome.
  const headingRef = useRef<HTMLHeadingElement>(null)
  useEffect(() => { headingRef.current?.focus() }, [outcome])

  const publicUrl = live && publicPath && typeof window !== 'undefined' ? `${window.location.origin}${publicPath}` : null
  const [copied, setCopied] = useState(false)
  const copyLink = () => {
    if (!publicUrl) return
    navigator.clipboard?.writeText(publicUrl).then(() => setCopied(true), () => null)
  }
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(t)
  }, [copied])

  // The Wallet's "Increase Limit" hand-off (lib/wallet/purchaseIntent): a draft's purchase is paid
  // together with its submission, so the organizer returns to the same event's Wallet from here.
  const walletIntent = readIntent(draftId)

  // RD-B11 D8 — the per-tab revisit marker lives exactly as long as this screen. A RELOAD keeps it
  // (the page unloads without unmounting, so the success screen comes back); leaving any other way —
  // an action, the sidebar, Back, the selector — unmounts it and ends the marker, so reopening the
  // event's editor in this tab shows the editor. The marker is captured once (a ref survives React's
  // dev double-mount) and re-written on mount, so that remount cannot lose it.
  const markerKind = useRef<SubmissionKind | null>(null)
  const unloading  = useRef(false)
  useEffect(() => {
    const kind = readRememberedSubmission(draftId) ?? markerKind.current
    if (kind) { markerKind.current = kind; rememberSubmission(draftId, kind) }
    const onPageHide = () => { unloading.current = true }
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      if (!unloading.current) forgetSubmission()
    }
  }, [draftId])

  // Leaving through an action ends the revisit marker: a later visit shows the event's normal view.
  const leave = () => forgetSubmission()
  const ToneIcon = tone.icon

  return (
    <motion.section
      aria-labelledby="submission-title"
      data-testid="submission-success"
      data-outcome={outcome}
      initial={reduce ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: EASE }}
      className="mx-auto flex w-full max-w-2xl flex-col gap-4 py-6 sm:py-10"
    >
      {/* ── Result ─────────────────────────────────────────────────────────── */}
      <div className="relative overflow-hidden rounded-2xl border border-primary/15 bg-card p-5 shadow-sm sm:p-8">
        <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-28 bg-gradient-to-br from-primary-from/[0.10] via-primary-to/[0.06] to-transparent" />
        <div className="relative flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary-from to-primary-to text-primary-foreground shadow-[0_6px_18px_rgb(var(--primary-rgb)_/_0.28)]">
              <ToneIcon className="size-5" aria-hidden />
            </span>
            <span data-testid="submission-status" className={cn('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-semibold', tone.pill)}>
              <span className={cn('size-1.5 rounded-full', tone.dot)} aria-hidden />
              {copy.status}
            </span>
          </div>

          <div>
            <h1 id="submission-title" ref={headingRef} tabIndex={-1}
              className="text-[22px] font-bold leading-tight tracking-tight text-foreground [text-wrap:balance] focus:outline-none sm:text-[26px]">
              {copy.title}
            </h1>
            <p className="mt-2 max-w-prose text-[14px] leading-relaxed text-muted-foreground">{copy.body}</p>
          </div>

          {publicUrl && (
            <div className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-muted/[0.04] p-2 pl-3.5 sm:flex-row sm:items-center">
              <p className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground" title={publicUrl}>{publicUrl}</p>
              <button type="button" onClick={copyLink} data-testid="submission-copy-link"
                className={cn(buttonVariants({ variant: 'outline' }), 'h-9 shrink-0 gap-1.5 text-[13px]')}>
                {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
                {copied ? 'Copied' : 'Copy link'}
              </button>
              <span className="sr-only" aria-live="polite">{copied ? 'Link copied' : ''}</span>
            </div>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
            {primary && (primary.href === null ? (
              <button type="button" onClick={() => { leave(); onReviewChanges?.() }} data-action={primary.id}
                className={cn(buttonVariants({ variant: 'primary' }), 'h-10 gap-2')}>
                {primary.label} <ArrowRight className="size-4" aria-hidden />
              </button>
            ) : (
              <Link href={primary.href} prefetch={false} onClick={leave} data-action={primary.id}
                className={cn(buttonVariants({ variant: 'primary' }), 'h-10 gap-2')}>
                {primary.label} <ArrowRight className="size-4" aria-hidden />
              </Link>
            ))}
            {walletIntent && (
              <Link href={walletIntent.returnTo} onClick={() => { clearIntent(); leave() }}
                className={cn(buttonVariants({ variant: 'outline' }), 'h-10 gap-1.5')}>
                {/* RD-PURCHASE-RETURN-01 — named after where it goes (Wallet / Certificates / Broadcasts). */}
                <ArrowLeft className="size-4" aria-hidden />{returnLabelFor(walletIntent.returnTo)}
              </Link>
            )}
          </div>
        </div>
      </div>

      {/* ── This event's next places to go ─────────────────────────────────── */}
      {cards.length > 0 && (
        <ul className={cn('grid grid-cols-1 gap-3', cards.length >= 3 ? 'sm:grid-cols-3' : cards.length === 2 ? 'sm:grid-cols-2' : '')}>
          {cards.map(a => {
            const Icon = ACTION_ICON[a.id]
            const body = (
              <>
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                  <Icon className="size-4 text-primary-text" aria-hidden />
                </span>
                <span className="min-w-0">
                  <span className="flex items-center gap-1 text-[14px] font-semibold text-foreground">
                    {a.label}
                    {a.external && <span className="sr-only"> (opens in a new tab)</span>}
                  </span>
                  <span className="block text-[12.5px] leading-snug text-muted-foreground">{a.description}</span>
                </span>
              </>
            )
            const cls = 'flex h-full items-start gap-3 rounded-xl border border-border bg-card p-4 shadow-sm transition-colors hover:border-primary/30 hover:bg-primary/[0.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'
            return (
              <li key={a.id}>
                {a.href === null ? (
                  <button type="button" onClick={() => { leave(); onReviewChanges?.() }} data-action={a.id} className={cn(cls, 'w-full text-left')}>{body}</button>
                ) : a.external ? (
                  <a href={a.href} target="_blank" rel="noopener noreferrer" data-action={a.id} className={cls}>{body}</a>
                ) : (
                  <Link href={a.href} prefetch={false} onClick={leave} data-action={a.id} className={cls}>{body}</Link>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {/* ── What happens next ──────────────────────────────────────────────── */}
      <div className="rounded-2xl border border-border bg-card p-5 shadow-sm">
        <h2 className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">What happens next</h2>
        <ul className="mt-3 flex flex-col gap-2.5">
          {copy.nextSteps.map(step => (
            <li key={step} className="flex items-start gap-2.5 text-[13.5px] leading-relaxed text-foreground">
              <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-primary/60" aria-hidden />
              {step}
            </li>
          ))}
        </ul>
      </div>
    </motion.section>
  )
}
