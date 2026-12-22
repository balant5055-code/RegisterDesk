'use client'

// The confirmations for actions on certificates that already exist, and for changing the active template. Each says what
// happens to the certificate, its link and QR code, the credits and the participant (lib/certificates/lifecycleCopy).
// Opening or cancelling one changes nothing; the first focusable control is Close.

import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { cn } from '@/lib/utils/cn'
import { CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import { ACTIVATE_TEMPLATE_FACTS, HISTORY_LABELS, replacementFacts, RESTORE_FACTS } from '@/lib/certificates/lifecycleCopy'
import type { SerializedCertificate } from '@/lib/certificates/types'
import { CHANNEL_LABEL } from '@/lib/certificates/delivery'
import type { CertificateHistoryRow, DeliveryHistoryRow } from '@/app/api/organizer/events/[eventId]/certificates/history/route'
import type { ReissuePreviewResponse } from '@/app/api/organizer/events/[eventId]/certificates/reissue/route'
import { Badge, ErrorBox, btnGhost, btnPrimary, inputCls } from './ui'
import type { CertApi } from './api'

export function Facts({ items }: { items: readonly string[] }) {
  return <ul className="list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed text-muted-foreground">{items.map(f => <li key={f}>{f}</li>)}</ul>
}

/** A confirmation that runs one action once, and shows its error in place. */
export function ActionDialog({ title, confirmLabel, busyLabel, tone = 'default', size, disabled = false, children, onClose, onConfirm }: {
  title: string; confirmLabel: string; busyLabel: string; tone?: 'default' | 'danger'; size?: 'lg'; disabled?: boolean
  children: React.ReactNode; onClose: () => void; onConfirm: () => Promise<unknown>
}) {
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const started = useRef(false)   // synchronous: a second click in the same frame starts nothing
  const close = () => { if (!busy) onClose() }
  const confirm = async () => {
    if (started.current) return
    started.current = true
    setBusy(true); setErr(null)
    try { await onConfirm() }
    catch (e) { setErr(e instanceof Error ? e.message : 'That did not work. Please try again.') }
    finally { started.current = false; setBusy(false) }
  }
  return (
    <Dialog
      open onClose={close} title={title} size={size}
      footer={
        <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
          <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-4')} disabled={busy} onClick={close}>Cancel</button>
          <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-9', tone === 'danger' && 'bg-red-600')} disabled={busy || disabled} aria-busy={busy} onClick={() => void confirm()}>
            {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}{busy ? busyLabel : confirmLabel}
          </button>
        </div>
      }
    >
      <div className="max-h-[60dvh] space-y-4 overflow-y-auto">{children}</div>
      {/* Outside the scrolling part: a refusal is seen wherever the organizer had scrolled to. */}
      {err && <div role="alert" className="mt-4"><ErrorBox message={err} /></div>}
    </Dialog>
  )
}

export function Who({ certificate: c }: { certificate: SerializedCertificate }) {
  return (
    <p className="text-[13px] text-foreground">
      <span className="font-medium">{c.attendeeName}</span>
      <span className="text-muted-foreground"> · {CERTIFICATE_TYPE_LABELS[c.certificateType]} · {c.certificateId}</span>
    </p>
  )
}

/** What the new certificate will say differently. */
export function Changes({ items }: { items: ReissuePreviewResponse['changes'] }) {
  if (!items.length) return null
  return (
    <dl className="divide-y divide-border rounded-lg bg-muted/30 px-3 text-[13px]">
      {items.map(c => (
        <div key={c.key} className="py-2">
          <dt className="text-[12px] text-muted-foreground">{c.label}</dt>
          <dd className="break-words"><span className="text-muted-foreground line-through">{c.from || 'blank'}</span> <span aria-hidden>→</span> <span className="font-medium text-foreground">{c.to}</span></dd>
        </div>
      ))}
    </dl>
  )
}

export function HistoryNote({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="block text-[13px]">
      <span className="mb-1 block text-muted-foreground">Note for your history (optional)</span>
      <input className={inputCls} maxLength={300} value={value} onChange={e => onChange(e.target.value)} />
    </label>
  )
}

export function ActivateTemplateDialog({ name, onClose, onConfirm }: { name: string; onClose: () => void; onConfirm: () => Promise<unknown> }) {
  return (
    <ActionDialog title="Use this design?" confirmLabel="Use this design" busyLabel="Saving…" onClose={onClose} onConfirm={onConfirm}>
      <p className="text-[13px] text-foreground">“{name}” becomes this event’s active template.</p>
      <Facts items={ACTIVATE_TEMPLATE_FACTS} />
    </ActionDialog>
  )
}

export function RestoreDialog({ certificate, onClose, onConfirm }: { certificate: SerializedCertificate; onClose: () => void; onConfirm: () => Promise<unknown> }) {
  return (
    <ActionDialog title="Restore this certificate?" confirmLabel="Restore" busyLabel="Restoring…" onClose={onClose} onConfirm={onConfirm}>
      <Who certificate={certificate} />
      <Facts items={RESTORE_FACTS} />
    </ActionDialog>
  )
}

/** Reissue with corrected details. Shows exactly what will change before anything does. (Another design: ReplaceDesignDialog.) */
export function ReissueDialog({ api, certificate, onClose, onDone }: {
  api: CertApi; certificate: SerializedCertificate; onClose: () => void; onDone: (created: SerializedCertificate) => Promise<unknown>
}) {
  const [plan, setPlan] = useState<ReissuePreviewResponse | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  useEffect(() => {
    let on = true
    api.previewReissue(certificate.certificateId, 'correction')
      .then(p => { if (on) setPlan(p) })
      .catch(e => { if (on) setRefusal(e instanceof Error ? e.message : 'This certificate can’t be replaced right now.') })
    return () => { on = false }
  }, [api, certificate.certificateId])

  return (
    <ActionDialog
      title="Reissue corrected certificate?" confirmLabel="Reissue certificate" busyLabel="Making the new certificate…"
      disabled={!plan} onClose={onClose}
      onConfirm={async () => onDone((await api.reissue(certificate.certificateId, 'correction', reason.trim() || undefined)).certificate)}
    >
      <Who certificate={certificate} />
      {refusal ? <div role="alert"><ErrorBox message={refusal} /></div>
        : !plan ? <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking the registration…</p>
        : (
          <>
            <Changes items={plan.changes} />
            <p className="text-[13px] text-foreground">Design: {plan.template.name}{plan.template.version ? `, version ${plan.template.version}` : ''} (the one it was issued with)</p>
            <Facts items={replacementFacts('correction', plan.losesPhoto)} />
            <HistoryNote value={reason} onChange={setReason} />
          </>
        )}
    </ActionDialog>
  )
}

const TONE = {
  issued: 'green', reissued: 'blue', design_replaced: 'blue', revoked: 'red', restored: 'green', deleted: 'gray',
  design_replacement_requested: 'amber', design_replacement_approved: 'green', design_replacement_rejected: 'red',
} as const

function HistoryList({ entries, withName }: { entries: CertificateHistoryRow[]; withName: boolean }) {
  return (
    <ol className="divide-y divide-border">
      {entries.map(e => (
        <li key={e.id} className="py-3 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <Badge tone={TONE[e.action]}>{HISTORY_LABELS[e.action]}</Badge>
            <span className="text-[12px] text-muted-foreground">{e.at ? new Date(e.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '—'}</span>
          </div>
          <p className="mt-1.5 break-words text-foreground">{withName && <span className="font-medium">{e.participantName} · </span>}{CERTIFICATE_TYPE_LABELS[e.certificateType]} · <span className="text-muted-foreground">{e.certificateId}</span></p>
          {e.previousCertificateId && e.action !== 'deleted' && <p className="text-[12.5px] text-muted-foreground">Took the place of {e.previousCertificateId}</p>}
          {e.action === 'design_replaced' && !e.previousCertificateId && <p className="text-[12.5px] text-muted-foreground">Same certificate, updated in place: its ID, link and QR code were kept.</p>}
          {e.changes?.map(c => <p key={c.label} className="break-words text-[12.5px] text-muted-foreground">{c.label}: {c.from || 'blank'} → {c.to}</p>)}
          {e.reason && <p className="break-words text-[12.5px] text-muted-foreground">{e.reason}</p>}
          <p className="text-[12.5px] text-muted-foreground">By {e.by ?? 'a team member whose name is not on record'}</p>
        </li>
      ))}
    </ol>
  )
}

const DELIVERY_STATUS: Record<string, [Parameters<typeof Badge>[0]['tone'], string]> = {
  sent: ['green', 'Sent'], delivered: ['green', 'Delivered'], read: ['green', 'Read'], failed: ['red', 'Failed'], unknown: ['amber', 'Unknown'], skipped: ['gray', 'Skipped'],
}

/** Every attempt on both channels, and what the provider reported later. */
function DeliveryHistory({ rows }: { rows: DeliveryHistoryRow[] }) {
  if (!rows.length) return <p className="mt-1 text-[13px] text-muted-foreground">Not sent yet.</p>
  return (
    <ol className="divide-y divide-border">
      {rows.map((r, i) => {
        const [tone, label] = DELIVERY_STATUS[r.status] ?? ['gray', r.status]
        return (
          <li key={i} className="py-2.5 text-[13px]">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <span className="flex items-center gap-2 font-medium text-foreground">{CHANNEL_LABEL[r.channel]} <Badge tone={tone}>{label}</Badge></span>
              <span className="text-[12px] text-muted-foreground">{new Date(r.at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</span>
            </div>
            <p className="mt-1 break-all text-[12.5px] text-muted-foreground">To {r.recipient}{r.by ? ` · by ${r.by}` : ''}</p>
            {r.error && <p className="break-words text-[12.5px] text-muted-foreground">{r.error}</p>}
          </li>
        )
      })}
    </ol>
  )
}

/** The audit trail: of one certificate and its replacements, or of the whole event (deleted certificates included). */
export function HistoryDialog({ api, certificate, onClose }: { api: CertApi; certificate: SerializedCertificate | null; onClose: () => void }) {
  const [entries, setEntries] = useState<CertificateHistoryRow[] | null>(null)
  const [deliveries, setDeliveries] = useState<DeliveryHistoryRow[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const id = certificate?.certificateId
  useEffect(() => {
    let on = true
    api.getHistory({ certificateId: id })
      .then(r => { if (on) { setEntries(r.entries); setCursor(r.nextCursor); setDeliveries(r.deliveries ?? null) } })
      .catch(e => { if (on) setErr(e instanceof Error ? e.message : 'The history could not be loaded.') })
    return () => { on = false }
  }, [api, id])
  async function more() {
    setBusy(true)
    try { const r = await api.getHistory({ cursor }); setEntries(p => [...p ?? [], ...r.entries]); setCursor(r.nextCursor) }
    catch (e) { setErr(e instanceof Error ? e.message : 'The history could not be loaded.') }
    finally { setBusy(false) }
  }
  return (
    <Dialog open onClose={onClose} title={certificate ? `History of ${certificate.attendeeName}’s certificate` : 'Certificate history'}>
      <div className="max-h-[65dvh] overflow-y-auto">
        {err && <ErrorBox message={err} />}
        {!entries && !err && <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Loading…</p>}
        {deliveries && <><h3 className="text-[13px] font-semibold text-foreground">Delivery</h3><DeliveryHistory rows={deliveries} /><h3 className="mt-5 text-[13px] font-semibold text-foreground">Certificate</h3></>}
        {entries?.length === 0 && (
          <p className="text-[13px] text-muted-foreground">
            Nothing recorded yet.{certificate?.generatedAt ? ` This certificate was issued on ${new Date(certificate.generatedAt).toLocaleDateString('en-IN', { dateStyle: 'medium' })}, before the history was kept.` : ''}
          </p>
        )}
        {entries && entries.length > 0 && <HistoryList entries={entries} withName={!certificate} />}
        {cursor && <button type="button" className={btnGhost} disabled={busy} onClick={() => void more()}>{busy ? 'Loading…' : 'Load more'}</button>}
      </div>
    </Dialog>
  )
}
