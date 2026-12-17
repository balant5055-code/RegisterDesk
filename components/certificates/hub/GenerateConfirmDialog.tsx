'use client'

// The confirmation shown before ANY certificate generation starts (Issue & Bulk). Presentational: it starts nothing
// itself. The first focusable control is Close, so a stray Enter never generates.

import { Loader2 } from 'lucide-react'
import { Dialog } from '@/components/ui'
import { btnGhost, btnPrimary } from './ui'
import { CertificateWhatsAppSwitch } from '../CertificateWhatsAppSwitch'
import { CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import type { CertificateType } from '@/lib/certificates/types'
import {
  GENERATION_SCOPE_LABELS, generationCountText, generationFacts, type CertificateWhatsAppState, type GenerationRequest, type ScopeTotals,
} from '@/lib/certificates/generationConfirm'

interface Props {
  request:         GenerationRequest
  certificateType: CertificateType
  totals:          ScopeTotals
  /** The event's saved preference for certificate messages. */
  whatsapp:        CertificateWhatsAppState
  /** The one-time choice for this generation. */
  sendWhatsApp:    boolean
  onSendWhatsApp:  (next: boolean) => void
  /** true from the click on "Yes, generate" until the existing flow answers. */
  processing:      boolean
  onCancel:        () => void
  onConfirm:       () => void
}

export default function GenerateConfirmDialog({ request, certificateType, totals, whatsapp, sendWhatsApp, onSendWhatsApp, processing, onCancel, onConfirm }: Props) {
  // While the request is on its way there is nothing to cancel: closing would only hide it.
  const cancel = () => { if (!processing) onCancel() }
  const rows: [string, string][] = [
    ['Recipients', GENERATION_SCOPE_LABELS[request.kind]],
    request.kind === 'single' ? ['Attendee', request.attendeeName] : ['Registrations', generationCountText(request, totals)],
    ['Certificate type', CERTIFICATE_TYPE_LABELS[certificateType]],
  ]
  return (
    <Dialog
      open onClose={cancel} title="Generate certificates?"
      footer={
        <div className="grid w-full grid-cols-2 gap-2 sm:flex sm:w-auto">
          <button type="button" className={`${btnGhost} min-h-11 disabled:opacity-60 sm:min-h-9 sm:px-4`} disabled={processing} onClick={cancel}>Cancel</button>
          <button type="button" className={`${btnPrimary} min-h-11 whitespace-nowrap max-sm:px-2 sm:min-h-9`} disabled={processing} aria-busy={processing} onClick={onConfirm}>
            {processing && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {processing ? 'Starting…' : 'Yes, generate'}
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
        <CertificateWhatsAppSwitch state={whatsapp} checked={sendWhatsApp} disabled={processing} onChange={onSendWhatsApp} />
        <div>
          <p className="text-[13px] font-semibold text-foreground">What happens next</p>
          <ul className="mt-1.5 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground">
            {generationFacts(request, whatsapp, sendWhatsApp).map(fact => <li key={fact}>{fact}</li>)}
          </ul>
        </div>
      </div>
    </Dialog>
  )
}
