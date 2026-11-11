'use client'

// RD-PRODUCT-01G Phase 10 — Step 6 (Event Details & Communication) of the Event Builder wizard.
//
// Extracted VERBATIM from the Event Builder monolith
// (app/(dashboard)/dashboard/events/new/page.tsx). PURE RELOCATION — no redesign of the
// communication system (email / WhatsApp / SMS / provider / credits logic all live untouched
// inside EventDetailsBuilder, which this view lazy-loads). Step6View is PRESENTATIONAL: it owns
// only Step-6-local UI state (the event-details draft) and pushes its result UP to the parent
// via the StepViewProps callbacks (onNext / onBack / onSaveDraft / onAutosave). It holds NO
// wizard navigation, Firestore, autosave engine, validation engine, licensing, pricing, coupon,
// or publishing logic — the parent page remains the single source of truth.
//
// Step 6 defines no sub-components/constants/types of its own: the entire event-details +
// communication UI (branding, location, media, SEO, schedule, attendee comms) lives in the
// shared EventDetailsBuilder component. The only Step-6-only item is its dynamic import (used
// nowhere else). Shared helpers are imported, not duplicated: useAutosaveEmit
// (lib/events/builder), the auth singleton, and the eventDetailsConfig draft factories.

import { useState } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { motion } from 'framer-motion'
import { ArrowLeft } from 'lucide-react'
import { WizardFooter } from '@/components/wizard/WizardFooter'
import { Stepper } from '@/components/event-builder/Stepper'
import { EASE, WIZARD_STEPS } from '@/lib/events/builder/constants'
import type { StepViewProps } from '@/lib/events/builder/types'
import { useAutosaveEmit } from '@/lib/events/builder/useAutosaveEmit'
import { auth } from '@/lib/firebase/auth'
import { makeBlankEventDetailsDraft, normalizeEventDetailsDraft, type EventDetailsDraft, calcStepHealth } from '@/components/wizard/eventDetailsConfig'
import type { DetailsTab } from '@/lib/events/editorPath'
import type { EventPassFull } from '@/components/wizard/AddPassEditor'
import { ROUTES } from '@/config/navigation'
import { detailsIssues, publishIssuesFor, requirementFindings, valueFindings, mergeIssues, healthReport } from '@/lib/events/builder/stepHealth'
import { StepHealthPanel, StepIssuesProvider } from '@/components/event-builder/StepHealth'

// Step-6's lazy event-details + communication builder. Mirrors the parent's shared
// `builderLoading` fallback so the dynamic import stays self-contained here (the parent keeps
// its own copy for the other per-step builders) — the fallback is a presentational spinner.
const builderLoading = () => (
  <div className="flex items-center justify-center py-16 text-[13px] text-muted-foreground">Loading…</div>
)
const EventDetailsBuilder = dynamic(
  () => import('@/components/wizard/EventDetailsBuilder').then(m => m.EventDetailsBuilder), { loading: builderLoading },
)

export function Step6View({ currentStep, completedValues, onNext, onBack, onSaveDraft, onAutosave, initialData, focusHint, wizardSteps, onNavigateIssue }: StepViewProps) {
  const eventTypeId  = (initialData?.eventTypeId  as string | null) ?? null
  const eventSubtype = (initialData?.eventSubtype as string | null) ?? null
  const rawForm      = initialData?.eventDetails
  const draftId      = (initialData?.draftId as string | null) ?? null
  // RD-EVENT-SLUG — a published event's URL is its public identity and is frozen
  // server-side (RESTRICTED_EDIT_KEYS). The field is shown read-only rather than hidden,
  // so the organizer can still see and copy the address their attendees use.
  const slugLocked   = ((initialData?.status as string | null) ?? null) === 'published'
  const uid          = auth.currentUser?.uid ?? null
  const uploadContext = uid && draftId ? { uid, draftId } : undefined

  const pricingPasses = (() => {
    const pricing = initialData?.pricing as { passes?: EventPassFull[] } | null | undefined
    return (pricing?.passes ?? [])
      .filter((p: EventPassFull) => p.name.trim().length > 0)
      .map((p: EventPassFull) => ({ id: p.id, name: p.name, price: p.price, type: p.type as 'paid'|'free' }))
  })()

  const [form, setForm] = useState<EventDetailsDraft>(() =>
    // normalizeEventDetailsDraft deep-merges Firestore data with blank defaults,
    // ensuring no nested sub-object is ever undefined regardless of schema drift.
    rawForm != null ? normalizeEventDetailsDraft(rawForm) : makeBlankEventDetailsDraft()
  )

  useAutosaveEmit(form, onAutosave)   // RD-PRODUCT-01B: autosave event details as edited

  // RD-WIZARD-HEALTH — the Continue gate (detailsHealthItems, behind calcStepHealth) plus what the
  // server would refuse at publish for THIS step (value rules), live. The publish REQUIREMENTS'
  // criticals are already the gate's blockers (RD-CE-FIX M7) — listing them again would count one
  // problem twice, anchored to the wrong input — so only their warnings are added.
  const detailsRecord = form as unknown as Record<string, unknown>
  const reqs   = requirementFindings({ pricing: null, eventDetails: detailsRecord, registrationForm: null })
  const health = healthReport('details', mergeIssues(
    detailsIssues(form),
    publishIssuesFor('details', {
      critical: valueFindings({ eventDetails: form, pricing: initialData?.pricing ?? null, eventType: eventTypeId, eventSubtype }),
      warning:  reqs.warning,
    }),
  ))

  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease: EASE }} className="flex flex-col">
      <Link href={ROUTES.DASHBOARD} className="mb-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded">
        <ArrowLeft className="size-4" aria-hidden />Back to Dashboard
      </Link>
      <Stepper currentStep={currentStep} completedValues={completedValues} steps={wizardSteps ?? WIZARD_STEPS} />
      <div className="mt-4">
        <h1 className="text-[22px] font-bold tracking-tight text-foreground">Event Details &amp; Communication</h1>
        <p className="mt-1 text-[13px] text-muted-foreground">Configure your event page, venue, schedule, and attendee communication.</p>
      </div>
      <StepHealthPanel className="mt-4" report={health} onNavigate={i => onNavigateIssue?.(i)} />
      <StepIssuesProvider issues={health.issues}>
      <div className="mt-4">
        <EventDetailsBuilder
          form={form}
          onChange={setForm}
          eventTypeId={eventTypeId}
          eventSubtype={eventSubtype}
          pricingPasses={pricingPasses}
          uploadContext={uploadContext}
          focusHint={focusHint}
          slugLocked={slugLocked}
          healthCounts={{ blockers: health.blockers.length, warnings: health.warnings.length }}
          // RD-EDIT-04 — a deep link's tab (lib/events/editorPath); absent ⇒ the first tab, as before.
          initialTab={(initialData?.initialTab as DetailsTab | null | undefined) ?? undefined}
        />
      </div>
      </StepIssuesProvider>
      <WizardFooter
        onBack={onBack}
        onSaveDraft={() => onSaveDraft?.(form)}
        // RD-WIZARD-01 · the stepper's completed label names the event instead of repeating the title.
        onNext={() => onNext(form.info?.name?.trim().slice(0, 60) || 'Event Details', form)}
        // RD-CE-FIX M7 — blockers block (warnings only warn): the step health panel names what to fix.
        isNextDisabled={calcStepHealth(form).blockers.length > 0}
        stepContext={(() => {
          const steps = wizardSteps ?? WIZARD_STEPS
          return `Step ${currentStep + 1} of ${steps.length} · ${steps[currentStep]?.name ?? ''}`
        })()}
      />
    </motion.div>
  )
}
