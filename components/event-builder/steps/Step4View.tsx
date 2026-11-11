'use client'

// RD-PRODUCT-01G Phase 8 — Step 4 (Passes & Pricing) of the Event Builder wizard.
//
// Extracted VERBATIM from the Event Builder monolith
// (app/(dashboard)/dashboard/events/new/page.tsx). Step4View is PRESENTATIONAL: it owns only
// Step-4-local UI state (the pricing draft — event type, passes, registration schedule,
// advanced-settings toggle, pass-editor overlay) and pushes its result UP to the parent via
// the StepViewProps callbacks (onNext / onBack / onSaveDraft / onAutosave). It holds NO wizard
// navigation, Firestore, validation engine, licensing, coupon, communications, or publishing
// logic — the parent page remains the single source of truth.
//
// Everything in this file belongs ONLY to Step 4: the pass-id helper (generatePassId) and the
// Step-4 presentational sub-components (RegTypeCard, EventTypeSelectorSection, PassesSection,
// RegistrationPeriodSection, Step4SummaryPanel). The shared bits —
// the AddPassEditor overlay, the fee-preview helpers (calcFees/feeRatesFrom/FEE_MODEL_LABELS),
// and the fee/services sections consumed by Step 7 — are NOT here: the AddPassEditor is
// imported, and the Step-7-consumed fee code stays in the parent. The shared autosave-emit
// hook (useAutosaveEmit) is imported from lib/events/builder — not duplicated.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { AnimatePresence, motion } from 'framer-motion'
import {
  ArrowLeft,
  ArrowRight,
  Calendar,
  Check,
  Copy,
  Eye,
  Headphones,
  Heart,
  IndianRupee,
  Info,
  Lock,
  Pencil,
  Plus,
  Ticket,
  Trash2,
  Users,
  Zap,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { buttonVariants } from '@/components/ui'
import { WizardFooter } from '@/components/wizard/WizardFooter'
import { Stepper } from '@/components/event-builder/Stepper'
import { AddPassEditor } from '@/components/wizard/AddPassEditor'
import { EASE, WIZARD_STEPS, PASS_COLORS } from '@/lib/events/builder/constants'
import type { StepViewProps, EventPass, EventPricingDraft, EventPricingType } from '@/lib/events/builder/types'
import { SUPPORTED_FEE_MODEL } from '@/lib/events/builder/types'
import { formatINR } from '@/lib/events/builder/format'
import { validateStep } from '@/lib/events/builder/stepValidation'
import { useAutosaveEmit } from '@/lib/events/builder/useAutosaveEmit'
import { ROUTES } from '@/config/navigation'
import { cn } from '@/lib/utils/cn'
import { MILESTONE_THRESHOLD_MAX, MILESTONE_MESSAGE_MAX } from '@/lib/events/milestoneAlerts'
import { lockPublishedPricing } from '@/lib/events/editing/publishedPricingLock'
import { useFeesConfig } from '@/lib/fees/feesConfigClient'
import { readFeeCollection } from '@/lib/fees/explicitFeeModel'
import type { MilestoneAlert } from '@/lib/events/milestoneAlerts'
import { pricingIssues, publishIssuesFor, valueFindings, mergeIssues, healthReport, isFieldRequired, FIELD } from '@/lib/events/builder/stepHealth'
import { StepHealthPanel, StepIssuesProvider, InlineIssue, RequiredMark } from '@/components/event-builder/StepHealth'
import { planPricingModeSwitch, pricingModeConfirmation, type PassPriceStash } from '@/lib/events/builder/pricingModeSwitch'
import { useConfirm } from '@/components/ui/ConfirmDialog'

function generatePassId(): string {
  return 'pass_' + Math.random().toString(36).slice(2, 10)
}

// INR_FORMAT + formatINR extracted to lib/events/builder/format.ts (RD-PRODUCT-01G).

// --- Fee model types + calculator ---------------------------------------------

// FeeModel / FeeBreakdown / FeeRates types → lib/events/builder/types.ts (RD-PRODUCT-01G Phase 4).

function RegTypeCard({
  selected, onClick, icon: Icon, title, subtitle, description, examples, dividerClass, disabled = false, describedBy,
}: {
  selected:     boolean
  onClick:      () => void
  /** RD-PRICING-UI-LOCK-01 — published event: the free/paid choice is read-only. */
  disabled?:    boolean
  describedBy?: string
  icon:         LucideIcon
  title:        string
  subtitle:     string
  description:  string
  examples:     string[]
  dividerClass: string
}) {
  const [infoOpen, setInfoOpen]   = useState(false)
  const [coords, setCoords]       = useState({ top: 0, left: 0 })
  const iconBtnRef                = useRef<HTMLButtonElement>(null)
  const popoverDivRef             = useRef<HTMLDivElement>(null)

  const openInfo = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!infoOpen && iconBtnRef.current) {
      const r   = iconBtnRef.current.getBoundingClientRect()
      const top = r.bottom + window.scrollY + 6
      // clamp left so popover (208px wide) never overflows the right viewport edge
      const left = Math.min(r.left + window.scrollX, window.innerWidth - 216)
      setCoords({ top, left })
    }
    setInfoOpen(v => !v)
  }

  useEffect(() => {
    if (!infoOpen) return
    const close = (e: MouseEvent) => {
      if (
        iconBtnRef.current?.contains(e.target as Node) ||
        popoverDivRef.current?.contains(e.target as Node)
      ) return
      setInfoOpen(false)
    }
    const dismiss = () => setInfoOpen(false)
    document.addEventListener('mousedown', close)
    window.addEventListener('scroll', dismiss, { passive: true })
    window.addEventListener('resize', dismiss)
    return () => {
      document.removeEventListener('mousedown', close)
      window.removeEventListener('scroll', dismiss)
      window.removeEventListener('resize', dismiss)
    }
  }, [infoOpen])

  return (
    <>
      {/* Fixed popover — position:fixed bypasses any ancestor overflow:hidden */}
      <AnimatePresence>
        {infoOpen && (
          <motion.div
            ref={popoverDivRef}
            initial={{ opacity: 0, y: 4, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 2, scale: 0.97 }}
            transition={{ duration: 0.14 }}
            style={{ position: 'fixed', top: coords.top, left: coords.left, zIndex: 9999 }}
            className="w-52 rounded-xl border border-border bg-card p-4 shadow-xl"
            onClick={e => e.stopPropagation()}
          >
            <p className="mb-2.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Best suited for</p>
            <ul className="flex flex-col gap-2">
              {examples.map(ex => (
                <li key={ex} className="flex items-center gap-2 text-[13px] text-foreground">
                  <span className="size-1.5 shrink-0 rounded-full bg-primary/50" aria-hidden />
                  {ex}
                </li>
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>

      <motion.div
        whileHover={{ y: selected || disabled ? 0 : -2 }}
        whileTap={{ scale: disabled ? 1 : 0.998 }}
        onClick={disabled ? undefined : onClick}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        aria-disabled={disabled || undefined}
        aria-describedby={disabled ? describedBy : undefined}
        onKeyDown={e => { if (!disabled && (e.key === 'Enter' || e.key === ' ')) onClick() }}
        className={cn(
          'relative flex-col p-6 text-left transition-all duration-200 sm:p-7',
          disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          dividerClass,
          selected
            ? 'bg-primary/[0.04] shadow-md ring-2 ring-inset ring-primary/20'
            : disabled ? 'bg-card opacity-55' : 'bg-card hover:shadow-lg',
        )}
      >
        {selected && (
          <span className="absolute inset-x-0 top-0 h-[3px]" style={{ backgroundImage: 'var(--primary-gradient)' }} aria-hidden />
        )}

        {/* Title row */}
        <div className="mb-3 flex items-center gap-3">
          <div className={cn(
            'flex size-11 shrink-0 items-center justify-center rounded-xl transition-colors',
            selected ? 'bg-primary/10' : 'bg-muted/50',
          )}>
            <Icon className={cn('size-5', selected ? 'text-primary' : 'text-muted-foreground/60')} aria-hidden />
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex items-center gap-1.5">
              <p className="text-[16px] font-bold text-foreground">{title}</p>
              <button
                ref={iconBtnRef}
                type="button"
                onClick={openInfo}
                aria-label={`Examples for ${title}`}
                className="flex items-center justify-center p-0.5 text-muted-foreground transition-colors hover:text-primary"
              >
                <Info className="size-4" aria-hidden />
              </button>
            </div>
            <p className={cn('text-[12px] font-semibold', selected ? 'text-primary' : 'text-muted-foreground/60')}>{subtitle}</p>
          </div>

        <div className={cn(
          'flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition-all',
          selected ? 'border-primary bg-primary' : 'border-border bg-background',
        )}>
          {selected && <Check className="size-3 text-primary-foreground" aria-hidden />}
        </div>
      </div>

        {/* Description */}
        <p className="text-[13px] leading-relaxed text-muted-foreground">{description}</p>
      </motion.div>
    </>
  )
}

/**
 * RD-PRICING-UI-LOCK-01 — the single, concise note shown where a published event's pricing
 * controls are locked. The server refuses these changes regardless (save-changes 409).
 */
export const PRICING_LOCKED_MESSAGE = 'Ticket pricing is locked after publication. Contact support if a pricing change is required.'

function PricingLockedNote({ id, className }: { id?: string; className?: string }) {
  return (
    <p id={id} className={cn('flex items-start gap-1.5 text-[12.5px] text-muted-foreground', className)}>
      <Lock className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>{PRICING_LOCKED_MESSAGE}</span>
    </p>
  )
}

// Section 1: Registration Type — simple free / paid selector
function EventTypeSelectorSection({
  value,
  onChange,
  locked = false,
}: {
  value:    EventPricingType
  onChange: (v: EventPricingType) => void
  /** RD-PRICING-UI-LOCK-01 — a published event cannot switch between free and paid. */
  locked?:  boolean
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      {/* Header */}
      <div className="flex items-center gap-3 border-b border-border px-5 py-4 sm:px-6">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/[0.09]">
          <Ticket className="size-4 text-primary" aria-hidden />
        </div>
        <div>
          <p className="text-[15px] font-bold tracking-tight text-foreground">Registration Type</p>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Choose whether attendees will register for free or pay during registration.
          </p>
          {locked && <PricingLockedNote id="registration-type-locked" className="mt-1.5" />}
        </div>
      </div>

      {/* Two selection cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2">
        <RegTypeCard
          selected={value === 'free'}
          onClick={() => onChange('free')}
          disabled={locked}
          describedBy="registration-type-locked"
          icon={Heart}
          title="Free Registration"
          subtitle="No payment required"
          description="Attendees can register without making any payment."
          examples={['Community Programs', 'Awareness Campaigns', 'NGO Events', 'School Functions', 'Free Workshops']}
          dividerClass="border-b border-border/60 sm:border-b-0 sm:border-r"
        />
        <RegTypeCard
          selected={value === 'paid'}
          onClick={() => onChange('paid')}
          disabled={locked}
          describedBy="registration-type-locked"
          icon={IndianRupee}
          title="Paid Registration"
          subtitle="Online payment at checkout"
          description="Attendees must complete payment during registration."
          examples={['Marathons', 'Conferences', 'Training Programs', 'Exhibitions', 'Fundraising Events']}
          dividerClass=""
        />
      </div>
    </div>
  )
}

function PassesSection({
  passes,
  isFreeEvent,
  onUpdate,
  onAddNew,
  onEdit,
  locked = false,
}: {
  passes:      EventPass[]
  isFreeEvent: boolean
  onUpdate:    (passes: EventPass[]) => void
  onAddNew:    () => void
  onEdit:      (pass: EventPass) => void
  /** RD-PRICING-UI-LOCK-01 — published: ticket categories cannot be added or removed. */
  locked?:     boolean
}) {
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)

  const toggleStatus = (id: string) =>
    onUpdate(passes.map(p =>
      p.id === id ? { ...p, status: p.status === 'active' ? 'inactive' : 'active' } : p
    ))

  const handleDuplicate = (pass: EventPass) => {
    const copy: EventPass = {
      ...pass,
      id:               generatePassId(),
      name:             `${pass.name} (Copy)`,
      status:           'inactive',
      benefits:         [...pass.benefits],
      customBenefits:   [...pass.customBenefits],
      raceDetails:      pass.raceDetails ? { ...pass.raceDetails } : null,
      advancedSettings: { ...pass.advancedSettings },
    }
    onUpdate([...passes, copy])
  }

  const handleDeleteConfirm = (id: string) => {
    onUpdate(passes.filter(p => p.id !== id))
    setDeleteConfirmId(null)
  }

  return (
    <div>
      {/* Table or empty state */}
      {passes.length === 0 ? (
        <div className="flex flex-col items-center gap-4 rounded-xl border border-dashed border-border bg-muted/[0.03] py-14 text-center">
          <div className="flex size-14 items-center justify-center rounded-full bg-muted/40">
            <Ticket className="size-6 text-muted-foreground/40" aria-hidden />
          </div>
          <div>
            <p className="text-[13.5px] font-semibold text-foreground">No passes created yet</p>
            <p className="mt-1 max-w-[260px] text-[12px] leading-relaxed text-muted-foreground/70">
              Create your first pass to start accepting registrations.
            </p>
          </div>
          <button
            type="button"
            onClick={onAddNew}
            className="flex items-center gap-2 rounded-xl bg-primary px-5 py-2.5 text-[13px] font-semibold text-primary-foreground transition-colors hover:bg-[var(--primary-hover)]"
          >
            <Plus className="size-4" aria-hidden />
            Add First Pass
          </button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] text-left" aria-label="Ticket passes">
              <thead>
                <tr className="border-b border-border/70 bg-muted/[0.04]">
                  <th className="px-4 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Pass Name
                  </th>
                  <th className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Price {!isFreeEvent && '(₹)'}
                  </th>
                  <th className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Qty / Seats
                  </th>
                  <th className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Early Bird (₹)
                  </th>
                  <th className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Sales End
                  </th>
                  <th className="px-3 py-2.5 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Status
                  </th>
                  <th className="w-[88px] px-3 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {passes.map((pass, i) => {
                  const clr        = PASS_COLORS[i % PASS_COLORS.length]
                  const isDeleting = deleteConfirmId === pass.id
                  return (
                    <tr
                      key={pass.id}
                      className={cn(
                        'group border-b border-border/40 transition-colors last:border-0',
                        isDeleting ? 'bg-red-50/60' : 'hover:bg-muted/[0.04]',
                      )}
                    >
                      {/* Pass name + description */}
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-3">
                          <div className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', clr.bg)}>
                            <Ticket className={cn('size-3.5', clr.color)} aria-hidden />
                          </div>
                          <div className="min-w-0">
                            <p className="text-[14px] font-semibold leading-tight text-foreground">
                              {pass.name}
                            </p>
                            <p className="mt-0.5 max-w-[180px] truncate text-[12px] leading-snug text-muted-foreground">
                              {pass.description}
                            </p>
                          </div>
                        </div>
                      </td>
                      {/* Price */}
                      <td className="px-3 py-3">
                        {/* RD-B2 Task 4 — a paid pass with no price is not "₹0": it still needs one. */}
                        {isFreeEvent || (pass.type !== 'paid' && pass.price === 0) ? (
                          <span className="inline-flex items-center rounded-full bg-emerald-50 px-2 py-[2px] text-[12px] font-semibold text-emerald-600">
                            Free
                          </span>
                        ) : pass.type === 'paid' && pass.price === 0 ? (
                          <button
                            type="button"
                            onClick={() => onEdit(pass)}
                            data-testid="pass-price-needed"
                            className="inline-flex items-center rounded-full bg-amber-50 px-2 py-[2px] text-[12px] font-semibold text-amber-700 hover:bg-amber-100"
                          >
                            Price needed<span className="sr-only"> — set a price for {pass.name}</span>
                          </button>
                        ) : (
                          <span className="text-[13px] font-bold text-foreground">{formatINR(pass.price)}</span>
                        )}
                      </td>
                      {/* Quantity */}
                      <td className="px-3 py-3 text-[14px] text-foreground">
                        {pass.quantity !== null
                          ? pass.quantity.toLocaleString('en-IN')
                          : <span className="text-muted-foreground">Unlimited</span>
                        }
                      </td>
                      {/* Early bird price */}
                      <td className="px-3 py-3">
                        {pass.earlyBirdEnabled && pass.earlyBirdPrice !== null ? (
                          <span className="text-[14px] font-medium text-primary">
                            {formatINR(pass.earlyBirdPrice)}
                          </span>
                        ) : (
                          <span className="text-[12px] text-muted-foreground/40">—</span>
                        )}
                      </td>
                      {/* Sales end date */}
                      <td className="px-3 py-3 text-[12px] text-muted-foreground">
                        {pass.salesEndDate
                          ? new Date(pass.salesEndDate).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
                          : <span className="text-muted-foreground/40">—</span>
                        }
                      </td>
                      {/* Status toggle */}
                      <td className="px-3 py-3">
                        <button
                          type="button"
                          onClick={() => toggleStatus(pass.id)}
                          aria-label={`${pass.status === 'active' ? 'Deactivate' : 'Activate'} ${pass.name}`}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] font-semibold transition-colors',
                            pass.status === 'active'
                              ? 'bg-emerald-50 text-emerald-600 hover:bg-emerald-100'
                              : 'bg-muted text-muted-foreground hover:bg-muted/70',
                          )}
                        >
                          <span className={cn(
                            'size-1.5 rounded-full',
                            pass.status === 'active' ? 'bg-emerald-500' : 'bg-muted-foreground/40',
                          )} />
                          {pass.status === 'active' ? 'Active' : 'Inactive'}
                        </button>
                      </td>
                      {/* Row actions */}
                      <td className="px-3 py-3">
                        {isDeleting ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleDeleteConfirm(pass.id)}
                              className="rounded bg-red-500 px-2 py-0.5 text-[12px] font-semibold text-white hover:bg-red-600"
                            >
                              Confirm
                            </button>
                            <button
                              type="button"
                              onClick={() => setDeleteConfirmId(null)}
                              className="rounded px-2 py-0.5 text-[12px] text-muted-foreground hover:bg-muted/40"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-0.5 transition-opacity sm:opacity-0 sm:group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={() => onEdit(pass)}
                              className="flex size-6 items-center justify-center rounded-md text-muted-foreground/50 hover:bg-primary/10 hover:text-primary"
                              aria-label={`Edit ${pass.name}`}
                            >
                              <Pencil className="size-3.5" aria-hidden />
                            </button>
                            <button
                              type="button"
                              onClick={() => { if (!locked) handleDuplicate(pass) }}
                              disabled={locked}
                              title={locked ? 'Ticket categories are locked after publication' : undefined}
                              className="flex size-6 items-center justify-center rounded-md text-muted-foreground/50 hover:bg-muted/60 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground/50"
                              aria-label={locked ? `Duplicate ${pass.name} (locked after publication)` : `Duplicate ${pass.name}`}
                            >
                              <Copy className="size-3.5" aria-hidden />
                            </button>
                            <button
                              type="button"
                              onClick={() => { if (!locked) setDeleteConfirmId(pass.id) }}
                              disabled={locked}
                              title={locked ? 'Ticket categories are locked after publication' : undefined}
                              className="flex size-6 items-center justify-center rounded-md text-muted-foreground/50 hover:bg-red-50 hover:text-red-500 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground/50"
                              aria-label={locked ? `Delete ${pass.name} (locked after publication)` : `Delete ${pass.name}`}
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* RD-PRICING-UI-LOCK-01 — published: no add link; one concise note in its place. */}
      {locked && passes.length > 0 && <PricingLockedNote className="mt-3" />}

      {/* Secondary add link — only shown when table already has entries */}
      {!locked && passes.length > 0 && (
        <button
          type="button"
          onClick={onAddNew}
          className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-border py-2 text-[12px] font-medium text-muted-foreground transition-colors hover:border-primary/40 hover:text-primary"
        >
          <Plus className="size-3.5" aria-hidden />
          Add another pass
        </button>
      )}
    </div>
  )
}

// Section 4: Registration Schedule — timeline-style card
function RegistrationPeriodSection({
  draft,
  onUpdate,
}: {
  draft:    EventPricingDraft
  onUpdate: (partial: Partial<EventPricingDraft>) => void
}) {
  const inputCls =
    'h-9 w-full rounded-lg border border-border bg-background px-3 text-[14px] text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20'

  const milestones = [
    {
      key:     'open' as const,
      icon:    Zap,
      label:   'Registration Opens',
      hint:    'When attendees can start registering',
      optional: true,   // RD-WIZARD-HEALTH — empty is accepted; only a bad date or order is refused
      fieldId: FIELD.regOpen,
      value:   draft.registrationOpenDate,
      onChange:(v: string) => onUpdate({ registrationOpenDate: v }),
      dotCls:  'bg-primary',
      iconCls: 'bg-primary/10 text-primary',
    },
    // Early Bird Ends is intentionally NOT here — it is a pass-level field set in
    // the pass editor (Pricing section), not an event-wide schedule milestone.
    {
      key:     'close' as const,
      icon:    Lock,
      label:   'Registration Closes',
      hint:    'Last day attendees can register',
      optional: true,
      fieldId: FIELD.regClose,
      value:   draft.registrationEndDate,
      onChange:(v: string) => onUpdate({ registrationEndDate: v }),
      dotCls:  'bg-rose-400',
      iconCls: 'bg-rose-50 text-rose-500',
    },
  ] as const

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
      {/* Header */}
      <div className="border-b border-border px-5 py-4 sm:px-6">
        <p className="text-[15px] font-bold tracking-tight text-foreground">Registration Schedule</p>
        <p className="mt-0.5 text-[13px] text-muted-foreground">
          Control when your event is open for registration.
        </p>
      </div>

      {/* Timeline */}
      <div className="px-5 py-5 sm:px-6">
        <div className="flex flex-col gap-0">
          {milestones.map(({ key, icon: Icon, label, hint, optional, value, onChange, iconCls, fieldId }, i, arr) => (
            <div key={key} className="flex items-start gap-4">
              {/* Dot + connector */}
              <div className="flex flex-col items-center">
                <div className={cn('flex size-9 shrink-0 items-center justify-center rounded-xl', iconCls)}>
                  <Icon className="size-4" aria-hidden />
                </div>
                {i < arr.length - 1 && (
                  <div className="my-1.5 w-px flex-1 bg-border/60" style={{ minHeight: '28px' }} />
                )}
              </div>

              {/* Content */}
              <div className={cn('min-w-0 flex-1', i < arr.length - 1 ? 'pb-5' : '')}>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <label htmlFor={fieldId} className="text-[13px] font-semibold text-foreground">{label}</label>
                  {optional && (
                    <span className="rounded-full bg-muted/60 px-2 py-0.5 text-[12px] font-medium text-muted-foreground">
                      Optional
                    </span>
                  )}
                  {value && (
                    <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[12px] font-semibold text-primary">
                      {new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' })}
                    </span>
                  )}
                </div>
                <input
                  id={fieldId}
                  type="date"
                  value={value}
                  onChange={e => onChange(e.target.value)}
                  className={cn(inputCls, 'max-w-[220px]')}
                  aria-label={label}
                />
                <InlineIssue field={fieldId} />
                <p className="mt-1.5 text-[13px] text-muted-foreground">{hint}</p>
              </div>
            </div>
          ))}
        </div>

        {/* Show remaining seats toggle */}
        <div className="mt-5 flex items-center justify-between gap-4 rounded-xl border border-border/60 bg-muted/[0.04] px-4 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/50">
              <Users className="size-4 text-muted-foreground" aria-hidden />
            </div>
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-foreground">Show remaining seats</p>
              <p className="text-[13px] text-muted-foreground">Encourages early registration by showing available capacity</p>
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={draft.showRemainingSeats}
            onClick={() => onUpdate({ showRemainingSeats: !draft.showRemainingSeats })}
            className={cn(
              'relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              draft.showRemainingSeats ? 'bg-primary' : 'bg-muted-foreground/25',
            )}
          >
            <span className={cn(
              'inline-block size-[20px] rounded-full bg-white shadow-sm transition-transform duration-200',
              draft.showRemainingSeats ? 'translate-x-5' : 'translate-x-0',
            )} />
          </button>
        </div>

        {/* ── Event Total Milestones ──────────────────────────────────────────
            EVENT-WIDE notices, keyed to the total confirmed bookings across every pass —
            5 KM at 1,500 plus 10 KM at 700 reaches 2,000 even though neither pass did.
            Distinct from the per-pass milestones inside each pass editor: both may be set
            and neither suppresses the other. Housed beside "Show remaining seats" because
            both are event-level, count-driven public-display settings. Informational only —
            nothing here affects capacity, price, checkout or eligibility. */}
        <div className="mt-5 rounded-xl border border-border/60 bg-muted/[0.04] px-4 py-3.5">
          <div className="flex items-start justify-between gap-4">
            <div className="flex min-w-0 items-start gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/50">
                <Users className="size-4 text-muted-foreground" aria-hidden />
              </div>
              <div className="min-w-0">
                <p className="text-[14px] font-semibold text-foreground">Event Total Milestones</p>
                <p className="text-[13px] text-muted-foreground">
                  Notices shown once TOTAL bookings across all passes reach a number
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onUpdate({
                eventMilestoneAlerts: [
                  ...(draft.eventMilestoneAlerts ?? []),
                  { threshold: 1000, message: '', tone: 'info' },
                ],
              })}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-[13px] font-medium text-foreground transition-colors hover:border-primary/45 hover:text-primary"
            >
              <Plus className="size-3.5" aria-hidden />
              Add Milestone
            </button>
          </div>

          {(draft.eventMilestoneAlerts?.length ?? 0) > 0 && (
            <div className="mt-3 flex flex-col gap-3">
              {(draft.eventMilestoneAlerts ?? []).map((a, i) => (
                <div key={i} className="rounded-lg border border-border/60 bg-background p-3">
                  <div className="grid gap-3 sm:grid-cols-[140px_1fr]">
                    <div>
                      <label className="mb-1 block text-[13px] font-medium text-foreground">Total bookings</label>
                      <input
                        type="number"
                        min={1}
                        max={MILESTONE_THRESHOLD_MAX}
                        step={1}
                        className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[14px] text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
                        value={a.threshold}
                        // Clamped to a whole number in range: an out-of-range value would be
                        // ignored at render anyway, so correcting it here shows the organizer
                        // what will actually happen.
                        onChange={e => onUpdate({
                          eventMilestoneAlerts: (draft.eventMilestoneAlerts ?? []).map((x, k) => k === i
                            ? { ...x, threshold: Math.min(MILESTONE_THRESHOLD_MAX, Math.max(1, Math.floor(Number(e.target.value) || 1))) }
                            : x),
                        })}
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[13px] font-medium text-foreground">Message</label>
                      <input
                        type="text"
                        maxLength={MILESTONE_MESSAGE_MAX}
                        className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[14px] text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
                        placeholder="Thank you — we have crossed 2,000 registrations!"
                        value={a.message}
                        onChange={e => onUpdate({
                          eventMilestoneAlerts: (draft.eventMilestoneAlerts ?? []).map((x, k) => k === i ? { ...x, message: e.target.value } : x),
                        })}
                      />
                    </div>
                  </div>

                  <div className="mt-3 flex items-end justify-between gap-3">
                    <div className="w-[140px]">
                      <label className="mb-1 block text-[13px] font-medium text-foreground">Tone</label>
                      <select
                        className="h-9 w-full rounded-lg border border-border bg-background px-3 text-[14px] text-foreground outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20"
                        value={a.tone ?? 'info'}
                        onChange={e => onUpdate({
                          eventMilestoneAlerts: (draft.eventMilestoneAlerts ?? []).map((x, k) => k === i
                            ? { ...x, tone: e.target.value as MilestoneAlert['tone'] } : x),
                        })}
                      >
                        <option value="info">Info</option>
                        <option value="success">Success</option>
                        <option value="warning">Warning</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      aria-label={`Remove event milestone at ${a.threshold} bookings`}
                      onClick={() => onUpdate({
                        eventMilestoneAlerts: (draft.eventMilestoneAlerts ?? []).filter((_, k) => k !== i),
                      })}
                      className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:border-destructive/50 hover:text-destructive"
                    >
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>

                  {a.message.trim().length === 0 && (
                    <p className="mt-2 text-[12.5px] text-muted-foreground">
                      Add a message — a milestone with no text is never shown.
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

      </div>
    </div>
  )
}

function Step4SummaryPanel({ pricing }: { pricing: EventPricingDraft }) {
  const activePasses     = pricing.passes.filter(p => p.status === 'active')
  const paidActivePasses = activePasses.filter(p => pricing.eventType === 'paid' && p.price > 0)
  const freePasses       = activePasses.filter(p => pricing.eventType === 'free' || p.price === 0)
  const hasUnlimited     = pricing.passes.some(p => p.unlimited)
  const totalSeats       = hasUnlimited
    ? null
    : pricing.passes.reduce((s, p) => s + (p.quantity ?? 0), 0)

  return (
    <aside className="flex flex-col gap-3 lg:sticky lg:top-5">

      {/* Pricing Summary */}
      <div className="rounded-xl border border-border bg-card shadow-sm">
        <div className="border-b border-border px-4 py-3">
          <p className="text-[14px] font-semibold text-foreground">Pricing Summary</p>
        </div>
        <div className="flex flex-col gap-0 divide-y divide-border/40 px-4 py-1">
          {([
            { label: 'Total Passes',  val: String(pricing.passes.length) },
            { label: 'Active Passes', val: String(activePasses.length)   },
            { label: 'Paid Passes',   val: String(paidActivePasses.length), hidden: pricing.eventType !== 'paid' },
            { label: 'Free Passes',   val: String(freePasses.length),       hidden: paidActivePasses.length === 0 && pricing.eventType === 'paid' },
            {
              label: 'Total Capacity',
              val:   hasUnlimited
                ? 'Unlimited'
                : totalSeats != null && totalSeats > 0
                ? totalSeats.toLocaleString('en-IN')
                : '—',
              valCls: hasUnlimited ? 'text-amber-600' : '',
            },
          ] as Array<{ label: string; val: string; valCls?: string; hidden?: boolean }>)
            .filter(r => !r.hidden)
            .map(({ label, val, valCls }) => (
              <div key={label} className="flex items-center justify-between py-2.5">
                <span className="text-[12px] text-muted-foreground">{label}</span>
                <span className={cn('text-[12px] font-semibold', valCls ?? 'text-foreground')}>{val}</span>
              </div>
            ))}
        </div>
      </div>

      {/* Event Preview */}
      <div className="rounded-xl border border-border bg-card shadow-sm">
        <div className="border-b border-border px-4 py-3">
          <div className="flex items-center gap-1.5">
            <Eye className="size-3.5 text-muted-foreground" aria-hidden />
            <p className="text-[14px] font-semibold text-foreground">Event Preview</p>
          </div>
          <p className="mt-0.5 text-[12px] text-muted-foreground">How passes appear to attendees</p>
        </div>
        <div className="px-4 py-3">
          <div className="overflow-hidden rounded-lg border border-border/60">
            {/* Mini event header */}
            <div className="bg-gradient-to-br from-primary/[0.08] to-primary/[0.04] px-3 py-3">
              <p className="text-[12px] font-semibold text-foreground">Your Event Name</p>
              <div className="mt-1 flex items-center gap-1.5 text-[12px] text-muted-foreground">
                <Calendar className="size-3" aria-hidden />
                <span>Date TBD · Venue TBD</span>
              </div>
            </div>

            {/* Pass list preview */}
            {pricing.passes.length > 0 ? (
              <div className="divide-y divide-border/40">
                {pricing.passes.slice(0, 3).map((pass, i) => (
                  <div key={pass.id} className="flex items-center justify-between px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className={cn('size-2 rounded-full', PASS_COLORS[i % PASS_COLORS.length].dot)} />
                      <span className="max-w-[110px] truncate text-[13px] font-medium text-foreground">
                        {pass.name}
                      </span>
                    </div>
                    <span className="text-[13px] font-bold text-primary">
                      {pricing.eventType === 'free' ? 'Free' : formatINR(pass.price)}
                    </span>
                  </div>
                ))}
                {pricing.passes.length > 3 && (
                  <p className="px-3 py-1.5 text-center text-[12px] text-muted-foreground">
                    +{pricing.passes.length - 3} more pass{pricing.passes.length - 3 !== 1 ? 'es' : ''}
                  </p>
                )}
              </div>
            ) : (
              <div className="px-3 py-5 text-center">
                <p className="text-[13px] text-muted-foreground/60">No passes added yet</p>
              </div>
            )}

            {/* Register CTA preview */}
            <div className="border-t border-border/40 px-3 py-2.5">
              <div className="rounded-lg bg-primary/10 py-2 text-center">
                <p className="flex items-center gap-1 text-[13px] font-bold text-primary">
                  Register Now <ArrowRight className="size-3" aria-hidden />
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Need help */}
      <div className="rounded-xl border border-border bg-card px-4 py-3 shadow-sm">
        <div className="mb-1 flex items-center gap-1.5">
          <Headphones className="size-3.5 shrink-0 text-foreground" aria-hidden />
          <p className="text-[12px] font-semibold text-foreground">Need help with pricing?</p>
        </div>
        <p className="mb-2.5 text-[12px] leading-relaxed text-muted-foreground">
          Learn about ticket types, early bird pricing, and revenue best practices.
        </p>
        {/* GA-7 S1: pricing guide not yet published — action hidden until the guide exists. */}
      </div>

    </aside>
  )
}
export function Step4View({ currentStep, completedValues, onNext, onBack, onSaveDraft, onAutosave, initialData, wizardSteps, onNavigateIssue }: StepViewProps) {
  const eventTypeId  = (initialData?.eventTypeId  as string | null) ?? null
  const eventSubtype = (initialData?.eventSubtype as string | null) ?? null
  // RD-WIZARD-01 · the pass editor states how fees are charged: the recorded choice behind the
  // live flag — the rule checkout charges by (lib/fees/explicitFeeModel `checkoutFeeModel`).
  const feesConfig   = useFeesConfig()

  // RD-PRICING-UI-LOCK-01 — a PUBLISHED event's commercial pricing is read-only here.
  //
  // `status` is the draft's lifecycle status. It is written only by the server (the publish
  // route and lifecycle transitions); firestore.rules refuse any client update that touches it,
  // so no client flag can unlock this. `'published'` is exactly the state in which POST
  // /save-changes accepts a save — and in which it refuses commercial changes (409).
  //
  // The baseline is the RAW saved pricing (before the legacy early-bird migration below), so a
  // locked event never acquires a commercial difference from what was published.
  const pricingLocked     = initialData?.status === 'published'
  const [publishedPricing] = useState<EventPricingDraft | null>(() => (pricingLocked ? (initialData?.pricing as EventPricingDraft | null) ?? null : null))

  const [pricing, setPricing] = useState<EventPricingDraft>(() => {
    const savedRaw = initialData?.pricing as (EventPricingDraft & { earlyBirdEndDate?: unknown }) | null
    if (savedRaw) {
      // LS3.2 migration: the early-bird end date used to live at the event level
      // (pricing.earlyBirdEndDate). It now belongs only to the pass
      // (pricing.passes[].earlyBirdEndDate). Backfill any legacy value into
      // early-bird-enabled passes that don't yet have their own date, then drop
      // the legacy field so there is exactly one source of truth. No data loss.
      const { earlyBirdEndDate: legacyEbEnd, ...saved } = savedRaw
      const legacy = typeof legacyEbEnd === 'string' ? legacyEbEnd.trim() : ''
      const passes = Array.isArray(saved.passes)
        ? saved.passes.map(p =>
            legacy && p.earlyBirdEnabled && !p.earlyBirdEndDate
              ? { ...p, earlyBirdEndDate: legacy }
              : p,
          )
        : saved.passes
      const restored: EventPricingDraft = {
        ...saved,
        passes,
        // RD-PHASE4-S3 · Q1 — fee collection is fixed to organizer-pays; a stored value is not honoured.
        feeModel:               SUPPORTED_FEE_MODEL,
        estimatedRegistrations: saved.estimatedRegistrations ?? 100,
        whatsappEnabled:        saved.whatsappEnabled        ?? false,
        smsEnabled:             saved.smsEnabled             ?? false,
        certEnabled:            saved.certEnabled            ?? false,
      }
      return publishedPricing ? lockPublishedPricing(publishedPricing, restored) : restored
    }
    return {
      eventType:              'paid',
      feeModel:               SUPPORTED_FEE_MODEL,
      estimatedRegistrations: 100,
      passes:                 [],
      registrationOpenDate:   '',
      registrationEndDate:    '',
      showRemainingSeats:     true,
      whatsappEnabled:        false,
      smsEnabled:             false,
      certEnabled:            false,
      advancedSettings:       { taxes: [], fees: [], coupons: [], discounts: [] },
    }
  })
  const [addPassOpen,   setAddPassOpen]   = useState(false)
  const [editingPass,   setEditingPass]   = useState<EventPass | null>(null)

  // RD-B2 Task 4 — switching Free ↔ Paid converts the passes with it (lib/events/builder/
  // pricingModeSwitch): a paid event is never left with ₹0 "Free" passes, a free event never keeps
  // priced passes that publishing refuses. A switch that changes entered values is confirmed first,
  // and the entered prices are stashed so switching back on this step restores them.
  const { confirm } = useConfirm()
  const priceStash = useRef<Record<string, PassPriceStash>>({})
  const switchPricingMode = async (to: EventPricingType) => {
    if (pricingLocked || to === pricing.eventType) return
    const plan = planPricingModeSwitch(pricing.passes, to, priceStash.current)
    const ask  = pricingModeConfirmation(to, plan, formatINR)
    if (ask && !(await confirm(ask))) return
    priceStash.current = to === 'free' ? plan.stash : {}
    updatePricing({ eventType: to, passes: plan.passes })
  }

  // Defence in depth: on a published event EVERY pricing update is re-locked to the published
  // commercial values, so a stray control or stale editor state can never put a price change
  // into the draft (the server would refuse it on Save anyway).
  const updatePricing = (partial: Partial<EventPricingDraft>) =>
    setPricing(prev => {
      const next = { ...prev, ...partial }
      return publishedPricing ? lockPublishedPricing(publishedPricing, next) : next
    })

  const handleSavePass = (saved: EventPass) => {
    if (pricingLocked && !editingPass) { setEditingPass(null); return }   // no new category
    if (editingPass) {
      updatePricing({ passes: pricing.passes.map(p => p.id === saved.id ? saved : p) })
    } else {
      updatePricing({ passes: [...pricing.passes, saved] })
    }
    setEditingPass(null)
  }

  const handleEditPass = (pass: EventPass) => {
    setEditingPass(pass)
    setAddPassOpen(true)
  }

  const handleAddNew = () => {
    if (pricingLocked) return
    setEditingPass(null)
    setAddPassOpen(true)
  }

  useAutosaveEmit(pricing, onAutosave)   // RD-PRODUCT-01B: autosave passes/pricing as edited

  // RD-EVENT-05: this step had no `canProceed` — its rule was written inline at the footer
  // AND again on the warning below. One source now drives both.
  const canProceed = validateStep('pricing', { passCount: pricing.passes.length }).valid
  // RD-WIZARD-HEALTH — the Continue rule above, plus what the server's value rules would refuse at
  // publish for THIS step (pass values, the registration window), as named findings.
  const health = healthReport('pricing', mergeIssues(
    pricingIssues({ passCount: pricing.passes.length }),
    publishIssuesFor('pricing', { critical: valueFindings({ pricing, eventDetails: initialData?.eventDetails ?? null, eventType: eventTypeId, eventSubtype }), warning: [] }),
  ))

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.35, ease: EASE }}
      className="flex min-h-full flex-col"
    >

      {/* -- Back link -- */}
      <Link
        href={ROUTES.DASHBOARD}
        className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded"
      >
        <ArrowLeft className="size-4" aria-hidden />
        Back to Dashboard
      </Link>

      {/* -- Stepper -- */}
      <Stepper currentStep={currentStep} completedValues={completedValues} steps={wizardSteps ?? WIZARD_STEPS} />

      {/* -- Title -- */}
      <div className="mt-4">
        <h1 className="text-[22px] font-bold tracking-tight text-foreground">
          Passes &amp; Pricing
        </h1>
        <p className="mt-1 text-[13px] text-muted-foreground">
          Configure your passes, ticket types, and registration schedule.
        </p>
      </div>

      <StepHealthPanel className="mt-4" report={health} onNavigate={i => onNavigateIssue?.(i)} />
      <StepIssuesProvider issues={health.issues}>

      {/* -- Main content -- */}
      <div className="mt-4 grid flex-1 items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">

        {/* Left column — min-w-0 prevents the table from stretching the grid */}
        <div className="flex min-w-0 flex-col gap-5">

          {/* SECTION 1: RegisterDesk Plan */}
          <div id={FIELD.pricingModel} className="rounded-2xl">
            <EventTypeSelectorSection
              value={pricing.eventType}
              onChange={v => { void switchPricingMode(v) }}
              locked={pricingLocked}
            />
            <InlineIssue field={FIELD.pricingModel} />
          </div>

          {/* SECTION 2: Ticket Types & Pricing */}
          {(() => {
            const hasUnlimitedPass = pricing.passes.some(p => p.unlimited)
            const totalCapacity    = hasUnlimitedPass
              ? null
              : pricing.passes.reduce((s, p) => s + (p.quantity ?? 0), 0)
            return (
          <div id={FIELD.passes} className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
            {/* Section header */}
            <div className="border-b border-border px-5 py-4 sm:px-6">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/[0.09]">
                    <Ticket className="size-4 text-primary" aria-hidden />
                  </div>
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[15px] font-bold tracking-tight text-foreground">Ticket Types &amp; Pricing{isFieldRequired(FIELD.passes) && <RequiredMark />}</p>
                      {hasUnlimitedPass ? (
                        <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[12px] font-semibold text-amber-700">
                          Unlimited Capacity
                        </span>
                      ) : totalCapacity != null && totalCapacity > 0 ? (
                        <span className="rounded-full bg-muted px-2.5 py-0.5 text-[12px] font-semibold text-muted-foreground">
                          {totalCapacity.toLocaleString('en-IN')} Attendees
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-[13px] text-muted-foreground">
                      Create ticket categories with different pricing and limits.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleAddNew}
                  disabled={pricingLocked}
                  title={pricingLocked ? 'Ticket categories are locked after publication' : undefined}
                  aria-label={pricingLocked ? 'Add Pass (locked after publication)' : undefined}
                  className={cn(
                    buttonVariants({ variant: 'outline' }),
                    'shrink-0 gap-1.5 border-primary/30 text-primary hover:border-primary/60 hover:bg-primary/[0.03] text-[12px]',
                    'disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent',
                  )}
                >
                  <Plus className="size-3.5" aria-hidden />
                  Add Pass
                </button>
              </div>
            </div>

            {/* Passes table */}
            <div className="px-5 py-5 sm:px-6">
              <PassesSection
                passes={pricing.passes}
                isFreeEvent={pricing.eventType === 'free'}
                onUpdate={passes => updatePricing({ passes })}
                onAddNew={handleAddNew}
                onEdit={handleEditPass}
                locked={pricingLocked}
              />
              <InlineIssue field={FIELD.passes} />
            </div>

            {/* Spacer at bottom when section has content */}
            <div className="h-5" />
          </div>
            )
          })()}

          {/* SECTION 3: Registration Schedule */}
          <RegistrationPeriodSection
            draft={pricing}
            onUpdate={updatePricing}
          />

          {/* RD-PHASE4-S3 — the "Advanced Settings" tiles (Taxes / Convenience Fees / Coupons / Group
              Discounts) are removed: they had no action and implied organizer control of fees.
              Coupons are managed from the event's Coupons tab. */}

        </div>

        {/* Right column: summary panel */}
        <Step4SummaryPanel pricing={pricing} />

      </div>
      </StepIssuesProvider>

      {!canProceed && (
        <p className="mt-4 text-center text-[13px] font-medium text-amber-600">
          At least one pass is required before continuing.
        </p>
      )}

      <WizardFooter
        onBack={onBack}
        onSaveDraft={() => onSaveDraft?.(pricing)}
        // RD-WIZARD-01 · the stepper's completed label summarises the step instead of repeating its title.
        onNext={() => onNext(`${pricing.passes.length} pass${pricing.passes.length === 1 ? '' : 'es'} · ${pricing.eventType === 'free' ? 'Free' : 'Paid'}`, pricing)}
        isNextDisabled={!canProceed}
        stepContext={(() => {
          const steps = wizardSteps ?? WIZARD_STEPS
          return `Step ${currentStep + 1} of ${steps.length} · ${steps[currentStep]?.name ?? ''}`
        })()}
      />

      {/* Add / Edit Pass editor overlay */}
      <AddPassEditor
        isOpen={addPassOpen}
        onClose={() => { setAddPassOpen(false); setEditingPass(null) }}
        onSave={handleSavePass}
        editingPass={editingPass}
        eventTypeId={eventTypeId}
        eventSubtype={eventSubtype}
        isFreeEvent={pricing.eventType === 'free'}
        pricingLocked={pricingLocked}
        attendeePaysFees={feesConfig.pricingEngineEnabled === true && readFeeCollection(pricing)?.model === 'attendee_pays'}
      />

    </motion.div>
  )
}
