'use client'

// Replacing issued certificates with the current design, one or many. The server says which design versions would be used;
// the organizer goes through the Preview & approve step for exactly those, and the approved versions travel with the
// confirmation. If the design changed meanwhile the server replaces nothing: the approval is dropped and the new version
// is loaded here, to be previewed and approved again.

import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { designsApproved } from '@/lib/certificates/guidedWorkflow'
import { bulkReplacementFacts, replacementFacts } from '@/lib/certificates/lifecycleCopy'
import type { SerializedCertificate } from '@/lib/certificates/types'
import type { ReissuePreviewResponse } from '@/app/api/organizer/events/[eventId]/certificates/reissue/route'
import { ApproveStep } from './GuidedSteps'
import { ActionDialog, Changes, Facts, HistoryNote, Who } from './LifecycleDialogs'
import { ErrorBox } from './ui'
import { designNotApproved, type CertApi } from './api'

type Plan = Pick<ReissuePreviewResponse, 'designs'> & Partial<ReissuePreviewResponse>

export function ReplaceDesignDialog({ api, certificateIds, certificate, onClose, onConfirm }: {
  api: CertApi; certificateIds: string[]; /** The certificate, when there is only one. */ certificate?: SerializedCertificate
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
      confirmLabel={one ? 'Replace certificate' : `Replace ${n} certificates`} busyLabel="Making new certificates…"
      disabled={!ready} onClose={onClose}
      onConfirm={async () => {
        try { await onConfirm(approved, reason.trim() || undefined) }
        catch (e) { if (designNotApproved(e)) again(); throw e }
      }}
    >
      {certificate && <Who certificate={certificate} />}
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
