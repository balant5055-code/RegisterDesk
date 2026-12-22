'use client'

// Replacing issued certificates with the current design, one or many. The server says which design versions would be used;
// the organizer goes through the Preview & approve step for exactly those, and the approved versions travel with the
// confirmation. If the design changed meanwhile the server replaces nothing: the approval is dropped and the new version
// is loaded here, to be previewed and approved again.
//
// One certificate also shows its design replacement allowance (lib/certificates/designAllowance.ts): 2 free, then one more
// only once a Super Admin approves a request sent from here. The numbers are the server's, from the certificate record;
// the server checks them again when it replaces, so this dialog only explains and never decides.

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { designsApproved } from '@/lib/certificates/guidedWorkflow'
import {
  DESIGN_REQUEST_REASON_MAX, DESIGN_REQUEST_REASON_MIN, DESIGN_REQUEST_STATUS_LABEL, FREE_DESIGN_REPLACEMENTS,
  designAllowance, designAllowanceSummary, type DesignAllowance,
} from '@/lib/certificates/designAllowance'
import { bulkReplacementFacts, replacementFacts } from '@/lib/certificates/lifecycleCopy'
import type { SerializedCertificate } from '@/lib/certificates/types'
import type { ReissuePreviewResponse } from '@/app/api/organizer/events/[eventId]/certificates/reissue/route'
import { ApproveStep, Note } from './GuidedSteps'
import { ActionDialog, Changes, Facts, HistoryNote, Who } from './LifecycleDialogs'
import { ErrorBox, inputCls } from './ui'
import { designNotApproved, type CertApi } from './api'

type Plan = Pick<ReissuePreviewResponse, 'designs'> & Partial<ReissuePreviewResponse>

export function ReplaceDesignDialog({ api, certificateIds, certificate, onClose, onConfirm, onRequested }: {
  api: CertApi; certificateIds: string[]; /** The certificate, when there is only one. */ certificate?: SerializedCertificate
  onClose: () => void; onConfirm: (approvedVersionIds: string[], reason?: string) => Promise<unknown>
  /** After an approval request was sent for the one certificate. */
  onRequested?: () => void
}) {
  // After a request is sent, its answer is shown until the list is read again.
  const [sent, setSent] = useState<DesignAllowance | null>(null)
  const allowance = certificate ? sent ?? designAllowance(certificate) : null
  if (certificate && allowance && !allowance.canReplace) {
    return <RequestApprovalDialog api={api} certificate={certificate} allowance={allowance} onClose={onClose}
      onSent={a => { setSent(a); onRequested?.() }} />
  }
  return <ReplaceDesign api={api} certificateIds={certificateIds} certificate={certificate} allowance={allowance} onClose={onClose} onConfirm={onConfirm} />
}

function ReplaceDesign({ api, certificateIds, certificate, allowance, onClose, onConfirm }: {
  api: CertApi; certificateIds: string[]; certificate?: SerializedCertificate; allowance: DesignAllowance | null
  onClose: () => void; onConfirm: (approvedVersionIds: string[], reason?: string) => Promise<unknown>
}) {
  const [plan, setPlan] = useState<Plan | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [approved, setApproved] = useState<string[]>([])
  const [reason, setReason] = useState('')
  const [round, setRound] = useState(0)
  const n = certificateIds.length
  const one = certificate?.certificateId
  const ids = certificateIds.join(',')
  useEffect(() => {
    let on = true
    ;(one ? api.previewReissue(one, 'design') : api.previewReplacementDesigns(ids.split(',')))
      .then(p => { if (on) setPlan(p) })
      .catch(e => { if (on) setRefusal(e instanceof Error ? e.message : 'The design can’t be checked right now.') })
    return () => { on = false }
  }, [api, one, ids, round])

  const again = () => { setApproved([]); setPlan(null); setRefusal(null); setRound(r => r + 1) }
  const ready = !!plan && designsApproved(plan.designs, approved)
  return (
    <ActionDialog
      title={one ? 'Replace with the current design?' : `Replace ${n} certificates?`} size="lg"
      confirmLabel={one ? 'Replace certificate' : `Replace ${n} certificates`} busyLabel="Updating certificates…"
      disabled={!ready} onClose={onClose}
      onConfirm={async () => {
        try { await onConfirm(approved, reason.trim() || undefined) }
        catch (e) { if (designNotApproved(e)) again(); throw e }
      }}
    >
      {certificate && <Who certificate={certificate} />}
      {allowance && <Note>{designAllowanceSummary(allowance)}</Note>}
      {!certificate && <Note>Each certificate has {FREE_DESIGN_REPLACEMENTS} free design replacements. One that has used them is not replaced and is listed afterwards; ask for approval from that certificate.</Note>}
      {refusal ? <div role="alert"><ErrorBox message={refusal} /></div>
        : !plan ? <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking the design…</p>
        : plan.designs.length === 0 ? <p className="text-[13px] text-foreground">None of these certificates can be replaced with the current design. They already have it, are no longer valid, or are of another type.</p>
        : (
          <>
            <ApproveStep api={api} review={plan} approved={approved} replacing onApprove={setApproved} onRetry={again} />
            <Changes items={plan.changes ?? []} />
            <Facts items={one ? replacementFacts('design', !!plan.losesPhoto) : bulkReplacementFacts(n)} />
            {one && <HistoryNote value={reason} onChange={setReason} />}
          </>
        )}
    </ActionDialog>
  )
}

/** The free replacements are used: ask a Super Admin for one more, or see where the request stands. */
function RequestApprovalDialog({ api, certificate, allowance, onClose, onSent }: {
  api: CertApi; certificate: SerializedCertificate; allowance: DesignAllowance; onClose: () => void; onSent: (a: DesignAllowance) => void
}) {
  const [reason, setReason] = useState('')
  const r = allowance.request
  const asking = allowance.canRequest
  return (
    <ActionDialog
      title={asking ? 'Ask for another design replacement?' : 'Replace with the current design'}
      confirmLabel={asking ? 'Request approval' : allowance.state === 'pending' ? 'Waiting for approval' : 'Replace certificate'}
      busyLabel="Sending request…" disabled={!asking || reason.trim().length < DESIGN_REQUEST_REASON_MIN} onClose={onClose}
      onConfirm={async () => { onSent((await api.requestDesignReplacement(certificate.certificateId, reason.trim())).allowance) }}
    >
      <Who certificate={certificate} />
      <Note tone={allowance.state === 'rejected' || allowance.state === 'no_policy' ? 'warning' : 'info'}>{designAllowanceSummary(allowance)}</Note>
      {r && (allowance.state === 'pending' || allowance.state === 'rejected') && (
        <dl className="divide-y divide-border rounded-lg bg-muted/30 px-3 text-[13px]" data-testid="design-request-status">
          <div className="flex justify-between gap-3 py-2"><dt className="text-muted-foreground">Request</dt><dd className="font-medium text-foreground">{DESIGN_REQUEST_STATUS_LABEL[r.status]}</dd></div>
          <div className="py-2"><dt className="text-[12px] text-muted-foreground">Your reason</dt><dd className="break-words text-foreground">{r.reason}</dd></div>
          {r.status === 'rejected' && r.decisionReason && (
            <div className="py-2"><dt className="text-[12px] text-muted-foreground">Reason it was not approved</dt><dd className="break-words text-foreground">{r.decisionReason}</dd></div>
          )}
        </dl>
      )}
      {asking && (
        <>
          <label className="block text-[13px]">
            <span className="mb-1 block text-muted-foreground">Why does this certificate need another design?</span>
            <textarea className={`${inputCls} h-auto min-h-20 py-2`} maxLength={DESIGN_REQUEST_REASON_MAX} value={reason} onChange={e => setReason(e.target.value)} />
          </label>
          <Facts items={[
            'A Super Admin reviews the request. Nothing is replaced until it is approved.',
            'An approval allows one more design replacement of this certificate only.',
            'No certificate credit is used, and the participant is not told about the request.',
          ]} />
        </>
      )}
    </ActionDialog>
  )
}
