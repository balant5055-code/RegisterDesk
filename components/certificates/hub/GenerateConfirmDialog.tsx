'use client'

// The confirmation shown before ANY certificate generation starts (Issue & Bulk). Presentational: it starts nothing
// itself. The first focusable control is Close, so a stray Enter never generates.
//
// The credit figures are the server's (POST …/certificates/jobs with dryRun, lib/certificates/generationConfirm
// quoteView). They inform; the job route counts again and each credit is reserved in a transaction.

import { AlertTriangle, Info, Loader2 } from 'lucide-react'
import { Dialog } from '@/components/ui'
import { btnGhost, btnPrimary } from './ui'
import { CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import type { CertificateType } from '@/lib/certificates/types'
import {
  GENERATION_SCOPE_LABELS, generationFacts, quoteView,
  type GenerationAcceptance, type GenerationQuote, type GenerationRequest,
} from '@/lib/certificates/generationConfirm'

interface Props {
  request:         GenerationRequest
  certificateType: CertificateType
  /** The active template's name; undefined while it is not known. */
  templateName?:   string
  /** The event's programs decide the template and type where they match. */
  programs?:       boolean
  /** The server's count. undefined = counting · null = could not be counted here. */
  quote:           GenerationQuote | null | undefined
  /** License & Services, where more certificate credits are bought. */
  purchaseHref?:   string | null
  /** true from the click on "Yes, generate" until the existing flow answers. */
  processing:      boolean
  onCancel:        () => void
  onConfirm:       (accept: GenerationAcceptance) => void
}

/** GuidedSteps' Note, kept here so the Check-in screen can show the summary without the guided flow's code. */
function QuoteNote({ tone = 'info', children }: { tone?: 'info' | 'warning'; children: React.ReactNode }) {
  const Icon = tone === 'warning' ? AlertTriangle : Info
  return (
    <div role={tone === 'warning' ? 'alert' : 'status'} className={`flex items-start gap-2 rounded-lg px-3 py-2.5 text-[13px] leading-relaxed ${tone === 'warning' ? 'bg-amber-50 text-amber-900' : 'bg-primary/5 text-foreground'}`}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden /><div className="min-w-0">{children}</div>
    </div>
  )
}

/** The credit table and its warning. Shared with the Check-in screen's confirmation. */
export function GenerationQuoteSummary({ quote, purchaseHref }: { quote: GenerationQuote | null | undefined; purchaseHref?: string | null }) {
  if (quote === undefined) {
    return <p className="flex items-center gap-2 text-[13px] text-muted-foreground" data-testid="generation-quote-loading"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking credits and attendees…</p>
  }
  if (quote === null) {
    return <QuoteNote>The credits could not be counted here. They are checked again before anything starts, and nothing is generated without them.</QuoteNote>
  }
  const v = quoteView(quote)
  return (
    <div className="space-y-3" data-testid="generation-quote">
      <dl className="divide-y divide-border rounded-lg border border-border bg-card px-3 text-[13px]">
        {v.rows.map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-4 py-2">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={`text-right font-semibold tabular-nums ${label === 'Credit shortage' ? 'text-red-600' : 'text-foreground'}`}>{value}</dd>
          </div>
        ))}
      </dl>
      <div data-testid="generation-credit-warning">
        <QuoteNote tone={v.nothingNew ? 'info' : 'warning'}>
          {v.message}
          {v.shortage > 0 && purchaseHref && <>{' '}<a href={purchaseHref} className="font-semibold text-primary underline underline-offset-2">Buy certificate credits</a></>}
        </QuoteNote>
      </div>
    </div>
  )
}

export default function GenerateConfirmDialog({ request, certificateType, templateName, programs = false, quote, purchaseHref, processing, onCancel, onConfirm }: Props) {
  // While the request is on its way there is nothing to cancel: closing would only hide it.
  const cancel = () => { if (!processing) onCancel() }
  const rows: [string, string][] = [
    ['Recipients', GENERATION_SCOPE_LABELS[request.kind]],
    ...(request.kind === 'single' ? [['Attendee', request.attendeeName] as [string, string]] : []),
    ['Certificate type', `${CERTIFICATE_TYPE_LABELS[certificateType]}${programs ? ', or the program’s type' : ''}`],
    ...(templateName ? [['Template', `${templateName}${programs ? ', or the program’s template' : ''}`] as [string, string]] : []),
  ]
  const v = quote ? quoteView(quote) : null
  // One certificate cannot be generated in part; a run of many can, as far as the credits go — only when asked.
  const partial = !!v?.shortage && request.kind !== 'single' && (quote?.available ?? 0) > 0
  const label = processing ? 'Starting…'
    : quote === undefined ? 'Checking…'
    : v?.nothingNew ? 'Nothing new to generate'
    : partial ? `Generate ${(quote!.available ?? 0).toLocaleString('en-IN')} now`
    : v?.shortage ? 'More credits needed'
    : 'Yes, generate'
  const blocked = quote === undefined || !!v?.nothingNew || (!!v?.shortage && !partial)
  return (
    <Dialog
      open onClose={cancel} title="Generate certificates?"
      footer={
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
          <button type="button" className={`${btnGhost} min-h-11 sm:min-h-9 sm:px-4`} disabled={processing} onClick={cancel}>Cancel</button>
          <button
            type="button" className={`${btnPrimary} min-h-11 whitespace-nowrap max-sm:px-2 sm:min-h-9`} data-testid="generation-confirm"
            disabled={processing || blocked} aria-busy={processing} onClick={() => onConfirm(partial ? { limitToCredits: true } : {})}
          >
            {processing && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {label}
          </button>
        </div>
      }
    >
      {/* Scrolls inside the dialog on a short screen, so the buttons always stay reachable. */}
      <div className="max-h-[55dvh] space-y-4 overflow-y-auto">
        <dl className="divide-y divide-border rounded-lg border border-border bg-muted/30 px-3 text-[13px]">
          {rows.map(([label, value]) => (
            <div key={label} className="flex items-start justify-between gap-4 py-2">
              <dt className="shrink-0 text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-words text-right font-medium text-foreground">{value}</dd>
            </div>
          ))}
        </dl>
        <GenerationQuoteSummary quote={quote} purchaseHref={purchaseHref} />
        <div>
          <p className="text-[13px] font-semibold text-foreground">What happens next</p>
          <ul className="mt-1.5 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground">
            {generationFacts(request, programs).map(fact => <li key={fact}>{fact}</li>)}
          </ul>
        </div>
      </div>
    </Dialog>
  )
}
