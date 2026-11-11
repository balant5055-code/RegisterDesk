'use client'

// RD-B7 Task 9 — the organizer Publish Agreement for acts OTHER than the wizard's first publish:
// resubmitting after changes were requested, republishing an unpublished event, and publishing a
// donation campaign. The same four statements as the wizard's License & Services step (no new legal
// wording), none pre-checked; the primary action stays disabled until every applicable item is
// ticked. The server re-checks every item and the version (lib/legal/organizerAgreement) — this
// dialog is only what the organizer reads and ticks.

import { useState } from 'react'
import { Check } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { cn } from '@/lib/utils/cn'
import {
  ORGANIZER_AGREEMENT_VERSION, PUBLISH_AGREEMENT_DOCUMENTS, SETTLEMENT_SUMMARY, type PublishAgreementInput,
} from '@/lib/legal/organizerAgreement'

type Item = 'accurateInformation' | 'settlementFeePolicy' | 'termsOfService' | 'privacyPolicy'

type Props = {
  open:          boolean
  title:         string
  /** What this action does (shown above the agreement). */
  description?:  string
  confirmLabel:  string
  /** False only for a known FREE event: the settlement & fee-policy item does not apply. */
  paidEvent?:    boolean
  busy?:         boolean
  onCancel:      () => void
  onConfirm:     (agreement: PublishAgreementInput) => void
}

/**
 * RD-B10 — rendered only while open, so every opening starts with NOTHING ticked. Callers keep this
 * component mounted while closed (the events list, the wizard), and the ticks used to survive a Cancel:
 * reopening showed earlier ticks as pre-checked.
 */
export function PublishAgreementDialog(props: Props) {
  return props.open ? <PublishAgreementDialogOpen {...props} /> : null
}

function PublishAgreementDialogOpen({ open, title, description, confirmLabel, paidEvent = true, busy = false, onCancel, onConfirm }: Props) {
  const [ticked, setTicked] = useState<Record<Item, boolean>>({ accurateInformation: false, settlementFeePolicy: false, termsOfService: false, privacyPolicy: false })
  const items: Item[] = paidEvent ? ['accurateInformation', 'settlementFeePolicy', 'termsOfService', 'privacyPolicy'] : ['accurateInformation', 'termsOfService', 'privacyPolicy']
  const all = items.every(k => ticked[k])
  const toggle = (k: Item) => setTicked(t => ({ ...t, [k]: !t[k] }))
  const link = (href: string, text: string) => (
    <a href={href} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2 hover:no-underline">{text}</a>
  )

  const label: Record<Item, React.ReactNode> = {
    accurateInformation: <>Event information is accurate and complete.</>,
    settlementFeePolicy: <>I understand settlement timelines and fee policy ({link('/pricing', 'fees')}).</>,
    termsOfService:      <>I agree to RegisterDesk {link(PUBLISH_AGREEMENT_DOCUMENTS.termsOfService, 'Terms of Service')}.</>,
    privacyPolicy:       <>I agree to RegisterDesk {link(PUBLISH_AGREEMENT_DOCUMENTS.privacyPolicy, 'Privacy Policy')}.</>,
  }

  return (
    <Dialog
      open={open}
      onClose={() => { if (!busy) onCancel() }}
      title={title}
      size="md"
      footer={(
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" onClick={onCancel} disabled={busy}
            className="inline-flex h-9 items-center rounded-lg border border-border px-4 text-[13.5px] font-semibold text-foreground hover:bg-muted disabled:opacity-50">
            Cancel
          </button>
          <button type="button" disabled={!all || busy} data-testid="publish-agreement-confirm"
            onClick={() => onConfirm({ ...Object.fromEntries(items.map(k => [k, true])), version: ORGANIZER_AGREEMENT_VERSION })}
            className="inline-flex h-9 items-center rounded-lg bg-primary px-4 text-[13.5px] font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
            {busy ? 'Submitting…' : confirmLabel}
          </button>
        </div>
      )}
    >
      {description && <p className="mb-2 text-[13px] text-foreground">{description}</p>}
      <p className="text-[13px] text-muted-foreground">Accept the Publish Agreement to continue. Every item is required.</p>
      <ul className="mt-3 divide-y divide-border rounded-lg border border-border">
        {items.map(k => (
          <li key={k} className="flex items-start gap-3 px-3 py-3">
            <button type="button" role="checkbox" aria-checked={ticked[k]} aria-labelledby={`pa-${k}`} onClick={() => toggle(k)}
              className={cn('mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded border-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                ticked[k] ? 'border-primary bg-primary' : 'border-border bg-background hover:border-primary/50')}>
              {ticked[k] && <Check className="size-2.5 text-primary-foreground" aria-hidden />}
            </button>
            <div className="min-w-0">
              <p id={`pa-${k}`} className="text-[13px] text-foreground">{label[k]}</p>
              {k === 'settlementFeePolicy' && (
                <ol className="mt-2 flex flex-col gap-1 text-[12px] text-muted-foreground">
                  {SETTLEMENT_SUMMARY.map((s, i) => <li key={s.label}><span className="font-semibold text-foreground">{i + 1}. {s.label}</span> — {s.sub}</li>)}
                </ol>
              )}
            </div>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}
