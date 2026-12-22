'use client'

// Recipients: every certificate of the event, who can be reached, and what each person was sent.
//
// Search, filters and "select all matching" run on the server over the WHOLE event; the rows here are only the part that
// has been loaded. Sending goes through DeliverDialog and nothing else: opening, refreshing or leaving this page starts
// nothing. A confirmed delivery is a job on the server; an open page only helps it along and shows it.

import { useCallback, useEffect, useRef, useState } from 'react'
import { Ban, Download, FilePenLine, History, Loader2, RefreshCw, RotateCcw, Search, Send, Trash2, X } from 'lucide-react'
import { REVOCATION_REASONS, REVOCATION_REASON_LABELS, CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import { cn } from '@/lib/utils/cn'
import { Dialog } from '@/components/ui/Dialog'
import { Spinner, ErrorBox, Badge, btnGhost, btnPrimary, selectCls, inputCls } from './ui'
import { ActionDialog, Facts, HistoryDialog, ReissueDialog, RestoreDialog, Who } from './LifecycleDialogs'
import { ReplaceDesignDialog } from './ReplaceDesignDialog'
import { DeliverDialog, num, plural } from './DeliverDialog'
import { DeliveryChannels } from './DeliveryChannels'
import { DeliveryProgress, jobActive, type DeliveryJobRow } from './DeliveryProgress'
import { DELETE_CREDIT_FACT, DELIVER_LATER, DESIGN_UPDATED_NOTICE, ORIGINAL_REGENERATION_FACTS, REVOKE_FACTS } from '@/lib/certificates/lifecycleCopy'
import { CHANNEL_LABEL, DELIVERY_CHANNELS, DELIVERY_STATE_LABEL, isFiltering, OVERALL_DELIVERY_LABEL, overallDelivery, type DeliveryState, type OverallDelivery, type RecipientFilter } from '@/lib/certificates/delivery'
import { DeliverySummaryView } from './DeliverySummary'
import type { DeliveryScope } from '@/lib/certificates/deliveryJob'
import type { CertApi, CertificateRegenerateResponse } from './api'
import type { CertificateRecord } from '@/app/api/organizer/events/[eventId]/certificates/records/route'
import type { SerializedCertificate, RevocationReason } from '@/lib/certificates/types'
import { certificateStands } from '@/lib/certificates/types'

const PAGE_SIZE = 50
const POLL_MS   = 4_000
/** What the server takes in one request. */
const MAX_REGENERATE = 100
const MAX_DELETE     = 200

type RowAction = 'download' | 'regenerate' | 'delete'

const STATE_TONE: Record<DeliveryState, Parameters<typeof Badge>[0]['tone']> = {
  not_sent: 'gray', queued: 'blue', sending: 'blue', sent: 'green', delivered: 'green', failed: 'red', unknown: 'amber', skipped: 'gray',
}
const OVERALL_TONE: Record<OverallDelivery, Parameters<typeof Badge>[0]['tone']> = {
  sent: 'green', partly_sent: 'amber', not_sent: 'gray', failed: 'red', unconfirmed: 'amber',
}
/** The filter menu. One choice answers one question, so the list stays short. */
const VIEWS: { value: string; label: string; filter: RecipientFilter }[] = [
  { value: '', label: 'All certificates', filter: {} },
  ...(['not_sent', 'partly_sent', 'sent', 'failed', 'unconfirmed'] as const).map(o => ({
    value: `overall:${o}`, label: o === 'not_sent' ? 'Not sent on any channel' : `${OVERALL_DELIVERY_LABEL[o]} (email and WhatsApp)`, filter: { overall: o } as RecipientFilter,
  })),
  ...DELIVERY_CHANNELS.flatMap(c => (['not_sent', 'sent', 'delivered', 'failed', 'unknown', 'queued', 'skipped'] as const).map(s => ({
    value: `${c}:${s}`, label: `${CHANNEL_LABEL[c]}: ${DELIVERY_STATE_LABEL[s].toLowerCase()}`, filter: { [c]: s } as RecipientFilter,
  }))),
  { value: 'missing:email', label: 'No valid email address', filter: { missing: 'email' } },
  { value: 'missing:whatsapp', label: 'No valid phone number', filter: { missing: 'whatsapp' } },
  { value: 'record:valid', label: 'Valid certificates', filter: { record: 'valid' } },
  { value: 'record:revoked', label: 'Revoked', filter: { record: 'revoked' } },
  { value: 'record:replaced', label: 'Replaced', filter: { record: 'replaced' } },
]

const message = (e: unknown, fallback: string) => e instanceof Error ? e.message : fallback

export default function RecipientsPanel({ api }: { api: CertApi }) {
  const [certs, setCerts]     = useState<CertificateRecord[] | null>(null)
  const [cursor, setCursor]   = useState<string | null>(null)
  const [total, setTotal]     = useState<number | null>(null)
  const [busyList, setBusyList] = useState<'search' | 'more' | 'select' | null>('search')
  const [err, setErr]         = useState<string | null>(null)
  const [notice, setNotice]   = useState<string | null>(null)

  const [typed, setTyped]     = useState('')
  const [view, setView]       = useState('')
  const [filter, setFilter]   = useState<RecipientFilter>({})
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const [rowBusy, setRowBusy] = useState<Record<string, RowAction>>({})
  const [delivering, setDelivering] = useState<{ scope: DeliveryScope; who?: string } | null>(null)
  const [regenerating, setRegenerating] = useState<string[] | null>(null)
  const [regenBusy, setRegenBusy] = useState(false)
  const [deleting, setDeleting]   = useState<string[] | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [revoking, setRevoking] = useState<SerializedCertificate | null>(null)
  const [restoring, setRestoring] = useState<SerializedCertificate | null>(null)
  const [reissuing, setReissuing] = useState<SerializedCertificate | null>(null)
  const [redesigning, setRedesigning] = useState<string[] | null>(null)
  /** 'all' — the whole event's history. */
  const [history, setHistory] = useState<SerializedCertificate | 'all' | null>(null)

  const [job, setJob]   = useState<DeliveryJobRow | null>(null)
  const [past, setPast] = useState<DeliveryJobRow[]>([])
  const drivingRef = useRef(false)
  /** Answers to an older search are dropped. */
  const request = useRef(0)

  // ── The list ──
  const loadFirst = useCallback(async () => {
    const mine = ++request.current
    try {
      const r = await api.getRecords({ limit: PAGE_SIZE, filter, total: true, delivery: true })
      if (mine !== request.current) return
      setCerts(r.certificates); setCursor(r.hasMore ? r.nextCursor : null); setTotal(r.total ?? null)
    } catch (e) {
      if (mine === request.current) { setErr(message(e, 'The recipients could not be loaded.')); setCerts(p => p ?? []) }
    } finally { if (mine === request.current) setBusyList(null) }
  }, [api, filter])
  // eslint-disable-next-line react-hooks/set-state-in-effect -- every state change is after the request
  useEffect(() => { void loadFirst() }, [loadFirst])

  const apply = (q: string, v: string) => {
    setBusyList('search'); setErr(null)
    setFilter({ ...VIEWS.find(x => x.value === v)!.filter, ...(q.trim() ? { q: q.trim() } : {}) })
  }
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const onType = (q: string) => {
    setTyped(q)
    if (searchTimer.current) clearTimeout(searchTimer.current)
    searchTimer.current = setTimeout(() => apply(q, view), 400)
  }
  const onView = (v: string) => {
    if (searchTimer.current) clearTimeout(searchTimer.current)
    setView(v); apply(typed, v)
  }
  useEffect(() => () => { if (searchTimer.current) clearTimeout(searchTimer.current) }, [])

  async function loadMore() {
    if (!cursor || busyList) return
    const mine = request.current
    setBusyList('more')
    try {
      const r = await api.getRecords({ limit: PAGE_SIZE, cursor, filter, delivery: true })
      if (mine !== request.current) return
      setCerts(p => { const have = new Set((p ?? []).map(c => c.certificateId)); return [...p ?? [], ...r.certificates.filter(c => !have.has(c.certificateId))] })
      setCursor(r.hasMore ? r.nextCursor : null)
    } catch (e) { setErr(message(e, 'More recipients could not be loaded.')) }
    finally { if (mine === request.current) setBusyList(null) }
  }

  /** The real list of every match, from the server — not the rows that happen to be loaded. */
  async function selectAllMatching() {
    const mine = request.current
    setBusyList('select'); setErr(null); setNotice(null)
    try {
      const r = await api.getRecordIds(filter)
      if (mine !== request.current) return
      setSelected(new Set(r.ids))
      if (r.truncated) setNotice(`The first ${num(r.ids.length)} matches are selected. Deliver these, then select the rest.`)
    } catch (e) { setErr(message(e, 'The matching recipients could not be selected.')) }
    finally { if (mine === request.current) setBusyList(null) }
  }

  // ── The delivery in progress ──
  const applyJobs = useCallback((jobs: DeliveryJobRow[]) => {
    setPast(jobs)
    setJob(p => jobs.find(jobActive) ?? (p ? jobs.find(j => j.jobId === p.jobId) ?? p : null))
  }, [])
  const loadJobs = useCallback(async () => {
    const r = await api.listEmailJobs().catch(() => null)
    if (r) applyJobs(r.jobs)
  }, [api, applyJobs])
  useEffect(() => {
    let live = true
    api.listEmailJobs().then(r => { if (live) applyJobs(r.jobs) }).catch(() => {})
    return () => { live = false }
  }, [api, applyJobs])

  // Only a delivery that was confirmed is ever here. Cron would finish it alone; an open page saves the wait.
  const jobId = job && jobActive(job) ? job.jobId : null
  const finished = useRef<() => void>(() => {})
  const [summaryKey, setSummaryKey] = useState(0)
  useEffect(() => { finished.current = () => { void loadFirst(); void loadJobs(); setSummaryKey(k => k + 1) } }, [loadFirst, loadJobs])
  useEffect(() => {
    if (!jobId) return
    let live = true
    const tick = async () => {
      if (!live || drivingRef.current) return   // one request at a time: a chunk can outlast the interval
      drivingRef.current = true
      try {
        await api.processEmailJob(jobId).catch(() => {})
        const { job: now } = await api.getEmailJob(jobId)
        if (!live) return
        setJob(p => ({ ...now, startedBy: p?.startedBy }))
        if (!jobActive(now)) finished.current()
      } catch { /* a failed read does not stop the loop */ }
      finally { drivingRef.current = false }
    }
    void tick()
    const timer = setInterval(() => { void tick() }, POLL_MS)
    return () => { live = false; clearInterval(timer) }
  }, [api, jobId])

  async function stopDelivery() {
    if (!job) return
    try {
      await api.cancelDelivery(job.jobId)
      const { job: now } = await api.getEmailJob(job.jobId)
      setJob(p => ({ ...now, startedBy: p?.startedBy }))
      await loadFirst()
    } catch (e) { setErr(message(e, 'The delivery could not be stopped.')) }
  }

  // ── Actions on certificates ──
  function markRows(ids: string[], kind: RowAction | null) {
    setRowBusy(prev => {
      const next = { ...prev }
      for (const id of ids) { if (kind) next[id] = kind; else delete next[id] }
      return next
    })
  }

  async function download(id: string) {
    if (rowBusy[id]) return
    setErr(null); markRows([id], 'download')
    try { window.open(await api.downloadCertificateObjectUrl(id), '_blank', 'noopener') }
    catch (e) { setErr(message(e, 'The certificate could not be downloaded.')) }
    finally { markRows([id], null) }
  }

  /** The route answers 200 even when every item failed: `results[].ok` is what says whether anything worked. */
  function reportRegenerated(r: CertificateRegenerateResponse, ids: string[], design: 'original' | 'current') {
    const failures = r.results.filter(x => !x.ok)
    const done = design === 'current' ? 'updated in the new design. No email or WhatsApp messages were sent' : 'regenerated'
    if (failures.length === 0) {
      setNotice(ids.length === 1 && design === 'original' ? 'Certificate regenerated successfully.'
        : design === 'current' ? `${DESIGN_UPDATED_NOTICE} ${DELIVER_LATER}` : `${plural(r.succeeded, 'certificate')} ${done}.`)
      return
    }
    const detail = failures.map(f => `${f.certificateId}: ${regenerateError(f.error)}`).join('; ')
    setErr(ids.length === 1 ? `Certificate regeneration failed: ${regenerateError(failures[0].error)}` : `${failures.length} failed — ${detail}`)
    if (r.succeeded > 0) setNotice(`${r.succeeded} certificates ${done}.`)
  }

  /** Makes each certificate's file again in place. (Another design makes NEW certificates: ReplaceDesignDialog.) */
  async function runRegenerate(ids: string[], design: 'original') {
    setRegenBusy(true); setErr(null); setNotice(null)
    markRows(ids, 'regenerate')
    try {
      reportRegenerated(await api.regenerate(ids, design), ids, design)
      setRegenerating(null)
      await loadFirst()
    } catch (e) { setErr(message(e, 'Regeneration failed')) }
    finally { setRegenBusy(false); markRows(ids, null) }
  }

  /** Permanently deletes. Only the ids the SERVER confirmed leave the list; the rest of the list stays where it was. */
  async function runDelete(ids: string[]) {
    setDeleteBusy(true); setErr(null); setNotice(null)
    markRows(ids, 'delete')
    try {
      const r = await api.remove(ids)
      const gone = new Set(r.results.filter(x => x.ok).map(x => x.certificateId))
      const failures = r.results.filter(x => !x.ok)
      if (gone.size) {
        setCerts(p => (p ?? []).filter(c => !gone.has(c.certificateId)))
        setSelected(p => new Set([...p].filter(id => !gone.has(id))))
        setTotal(t => t === null ? null : Math.max(0, t - gone.size))
        // Storage residue is NOT a failed deletion, but it is never silently accepted.
        setNotice((gone.size === 1 ? 'Certificate deleted.' : `${num(gone.size)} certificates deleted.`)
          + (r.orphanedKeys > 0 ? ` ${r.orphanedKeys} storage object(s) could not be removed and were reported.` : ''))
      }
      if (failures.length) setErr(`${failures.length} could not be deleted — ${failures.map(f => `${f.certificateId}: ${f.error ?? 'failed'}`).join('; ')}`)
      setDeleting(null)
    } catch (e) { setErr(message(e, 'Deletion failed')) }
    finally { setDeleteBusy(false); markRows(ids, null) }
  }

  if (certs === null) return <Spinner />

  const active    = jobActive(job)
  const pageIds   = certs.map(c => c.certificateId)
  const onPage    = pageIds.filter(id => selected.has(id)).length
  const pageAll   = pageIds.length > 0 && onPage === pageIds.length
  const filtering = isFiltering(filter)
  const setMany   = (ids: string[], on: boolean) => setSelected(p => { const n = new Set(p); ids.forEach(id => { if (on) n.add(id); else n.delete(id) }); return n })
  const actions   = (c: CertificateRecord) => (
    <RowActions
      c={c} busy={rowBusy[c.certificateId]} locked={active}
      onDeliver={() => setDelivering({ scope: { kind: 'ids', ids: [c.certificateId] }, who: `${c.attendeeName} · ${c.certificateId}` })}
      onDownload={() => void download(c.certificateId)} onReissue={() => setReissuing(c)} onRegenerate={() => setRegenerating([c.certificateId])}
      onRevoke={() => setRevoking(c)} onRestore={() => setRestoring(c)} onHistory={() => setHistory(c)} onDelete={() => setDeleting([c.certificateId])}
    />
  )
  const check = (c: CertificateRecord, size: string) => (
    <input type="checkbox" className={size} aria-label={`Select ${c.attendeeName}`} checked={selected.has(c.certificateId)} onChange={e => setMany([c.certificateId], e.target.checked)} />
  )

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-[16px] font-semibold text-foreground">Deliver certificates</h2>
          <p className="text-[13px] text-muted-foreground">Certificates are never sent by themselves. Review, confirm, then they go out.</p>
        </div>
        <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-10')} disabled={active}
          onClick={() => setDelivering({ scope: selected.size ? { kind: 'ids', ids: [...selected] } : { kind: 'all' } })}>
          <Send className="size-4" aria-hidden /> {selected.size ? `Deliver ${num(selected.size)} selected` : 'Deliver certificates'}
        </button>
      </div>

      <DeliverySummaryView api={api} refresh={summaryKey} />
      <DeliveryChannels api={api} />
      <DeliveryProgress job={job} past={past} onStop={stopDelivery} />

      {/* ── Search and filter: over every certificate of the event ── */}
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input type="search" aria-label="Search all recipients" className={cn(inputCls, 'h-11 pl-9 sm:h-9')} placeholder="Search name, email or certificate number" value={typed} maxLength={100} onChange={e => onType(e.target.value)} />
        </div>
        <select aria-label="Filter recipients" className={cn(selectCls, 'h-11 sm:h-9 sm:w-60')} value={view} onChange={e => onView(e.target.value)}>
          {VIEWS.map(v => <option key={v.value} value={v.value}>{v.label}</option>)}
        </select>
        <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9')} onClick={() => setHistory('all')}><History className="size-3.5" aria-hidden /> History</button>
      </div>

      {notice && <p role="status" className="text-[13px] text-emerald-700">{notice}</p>}
      {err && <div role="alert"><ErrorBox message={err} /></div>}

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
        <span aria-live="polite" data-testid="recipient-count">
          {busyList === 'search' ? 'Searching…' : total === null ? `${num(certs.length)} shown`
            : `${plural(total, filtering ? 'match' : 'certificate', filtering ? 'matches' : 'certificates')}${total > certs.length ? `, ${num(certs.length)} shown` : ''}`}
        </span>
        {total !== null && total > 0 && busyList !== 'search' && (
          <button type="button" className="min-h-8 font-medium text-primary hover:underline disabled:opacity-50" disabled={busyList !== null} onClick={() => void selectAllMatching()}>
            {busyList === 'select' ? 'Selecting…' : `Select all ${num(total)}${filtering ? ' matching' : ''}`}
          </button>
        )}
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/30 bg-card px-3.5 py-2.5 text-[13px]" data-testid="selection-bar">
          <span className="mr-auto text-foreground"><span className="font-semibold">{num(selected.size)} selected</span>{onPage !== selected.size && <span className="text-muted-foreground">, {num(onPage)} of them in this list</span>}</span>
          <button type="button" className={cn(btnGhost, 'min-h-9')} disabled={active || regenBusy || selected.size > MAX_REGENERATE} onClick={() => setRegenerating([...selected])}><RefreshCw className="size-3.5" aria-hidden /> Regenerate</button>
          <button type="button" className={cn(btnGhost, 'min-h-9 text-red-600 hover:bg-red-50')} disabled={active || deleteBusy || selected.size > MAX_DELETE} onClick={() => setDeleting([...selected])}><Trash2 className="size-3.5" aria-hidden /> Delete</button>
          <button type="button" className={cn(btnGhost, 'min-h-9')} onClick={() => setSelected(new Set())}><X className="size-3.5" aria-hidden /> Clear</button>
          {selected.size > MAX_REGENERATE && <p className="w-full text-[12px] text-muted-foreground">Regenerate works on up to {MAX_REGENERATE} at a time{selected.size > MAX_DELETE ? `, delete on up to ${MAX_DELETE}` : ''}. Deliver takes them all.</p>}
        </div>
      )}

      {certs.length === 0 ? (
        <p className="py-10 text-center text-[13px] text-muted-foreground">{filtering ? 'No certificates match.' : 'No certificates yet. Generate them first, then deliver them here.'}</p>
      ) : (
        <>
          {/* Phones and tablets: cards, so no action is ever cut off at the side. */}
          <ul className={cn('space-y-2.5 lg:hidden', busyList === 'search' && 'opacity-60')}>
            {certs.map(c => (
              <li key={c.certificateId} className="rounded-xl border border-border bg-card p-3.5">
                <label className="flex items-start gap-3">{check(c, 'mt-1 size-5 shrink-0')}<Recipient c={c} /></label>
                <div className="mt-3 space-y-2 border-t border-border pt-3"><Delivery c={c} /></div>
                <div className="mt-3 flex flex-wrap gap-1.5">{actions(c)}</div>
              </li>
            ))}
          </ul>

          <div className={cn('hidden overflow-x-auto rounded-xl border border-border bg-card lg:block', busyList === 'search' && 'opacity-60')}>
            <table className="w-full text-left text-[13px]">
              <thead className="border-b border-border text-[12px] text-muted-foreground">
                <tr>
                  <th className="w-10 px-3 py-2.5"><input type="checkbox" aria-label={`Select the ${pageIds.length} shown`} checked={pageAll} onChange={e => setMany(pageIds, e.target.checked)} /></th>
                  <th className="px-3 py-2.5 font-medium">Recipient</th>
                  <th className="px-3 py-2.5 font-medium">Delivery</th>
                  <th className="px-3 py-2.5 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {certs.map(c => (
                  <tr key={c.certificateId} className="align-top hover:bg-muted/20">
                    <td className="px-3 py-3">{check(c, '')}</td>
                    <td className="max-w-[260px] px-3 py-3"><Recipient c={c} /></td>
                    <td className="space-y-1.5 px-3 py-3"><Delivery c={c} /></td>
                    <td className="px-3 py-3"><div className="flex flex-wrap items-center justify-end gap-1">{actions(c)}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {cursor && (
        <div className="flex justify-center">
          <button type="button" className={cn(btnGhost, 'min-h-10 px-4')} disabled={busyList !== null} onClick={() => void loadMore()}>
            {busyList === 'more' && <Loader2 className="size-3.5 animate-spin" aria-hidden />} Show more
          </button>
        </div>
      )}

      {delivering && (
        <DeliverDialog
          api={api} scope={delivering.scope} who={delivering.who}
          title={delivering.who ? 'Deliver this certificate' : delivering.scope.kind === 'ids' ? `Deliver ${plural(delivering.scope.ids.length, 'certificate')}` : 'Deliver certificates'}
          onClose={() => setDelivering(null)}
          onStarted={started => { setDelivering(null); setSelected(new Set()); setNotice(null); setErr(null); setJob(started); void loadFirst() }}
        />
      )}

      {regenerating && (
        <RegenerateDialog
          certificateIds={regenerating}
          busy={regenBusy}
          onClose={() => setRegenerating(null)}
          onConfirm={design => void runRegenerate(regenerating, design)}
          onReplace={() => { setRedesigning(regenerating); setRegenerating(null) }}
        />
      )}

      {deleting && (
        <DeleteDialog
          count={deleting.length}
          certificates={certs.filter(c => deleting.includes(c.certificateId))}
          busy={deleteBusy}
          onClose={() => setDeleting(null)}
          onConfirm={() => void runDelete(deleting)}
        />
      )}

      {revoking && (
        <RevokeDialog
          certificate={revoking}
          onClose={() => setRevoking(null)}
          onConfirm={async (reason, custom) => {
            await api.revoke(revoking.certificateId, reason, custom)
            setRevoking(null); setNotice('Certificate revoked.'); await loadFirst()
          }}
        />
      )}

      {restoring && (
        <RestoreDialog
          certificate={restoring} onClose={() => setRestoring(null)}
          onConfirm={async () => {
            await api.restore(restoring.certificateId)
            setRestoring(null); setNotice('Certificate restored. It is valid again.'); await loadFirst()
          }}
        />
      )}

      {reissuing && (
        <ReissueDialog
          api={api} certificate={reissuing} onClose={() => setReissuing(null)}
          onDone={async created => {
            setReissuing(null); setNotice(`New certificate ${created.certificateId} made for ${created.attendeeName}. It has not been sent.`); await loadFirst()
          }}
        />
      )}

      {redesigning && (
        <ReplaceDesignDialog
          api={api} certificateIds={redesigning} onClose={() => setRedesigning(null)}
          certificate={redesigning.length === 1 ? certs.find(c => c.certificateId === redesigning[0]) : undefined}
          onRequested={() => { setRedesigning(null); setNotice('Request sent. A Super Admin will review it; the certificate is not replaced until it is approved.'); void loadFirst() }}
          onConfirm={async (approved, reason) => {
            setErr(null); setNotice(null)
            if (redesigning.length === 1) {
              const { certificate: made } = await api.reissue(redesigning[0], 'design', reason, approved)
              setNotice(`Certificate ${made.certificateId} for ${made.attendeeName} is now in the new design. ${DESIGN_UPDATED_NOTICE} ${DELIVER_LATER}`)
            } else {
              reportRegenerated(await api.regenerate(redesigning, 'current', approved), redesigning, 'current')
            }
            setRedesigning(null); await loadFirst()
          }}
        />
      )}

      {history && <HistoryDialog api={api} certificate={history === 'all' ? null : history} onClose={() => setHistory(null)} />}
    </div>
  )
}

// ─── One recipient ───────────────────────────────────────────────────────────

function Recipient({ c }: { c: CertificateRecord }) {
  return (
    <span className="block min-w-0 flex-1 text-[13px]">
      <span className="block break-words font-medium text-foreground">{c.attendeeName}</span>
      <span className="block break-all text-[12.5px] text-muted-foreground">{c.attendeeEmail || 'No email address'}</span>
      <span className="block text-[12px] text-muted-foreground">{CERTIFICATE_TYPE_LABELS[c.certificateType]} · {c.certificateId}</span>
    </span>
  )
}

function Delivery({ c }: { c: CertificateRecord }) {
  if (c.status === 'revoked') return <Badge tone="red">Revoked</Badge>
  if (!certificateStands(c)) return <><Badge tone="gray">Replaced</Badge>{c.replacedBy && <p className="text-[12px] text-muted-foreground">By {c.replacedBy}. No longer valid.</p>}</>
  const d = c.delivery
  if (!d) return <span className="text-[12.5px] text-muted-foreground">Not available</span>
  const overall = overallDelivery(d.email.state, d.whatsapp.state)
  return (
    <>
      <div className="mb-1"><Badge tone={OVERALL_TONE[overall]}>{OVERALL_DELIVERY_LABEL[overall]}</Badge></div>
      {DELIVERY_CHANNELS.map(channel => {
        const { state, at, problem } = d[channel], contact = d.contact[channel]
        const note = problem ?? (contact.ok ? null : contact.problem)
        return (
          <div key={channel} className="flex gap-2 text-[12.5px]">
            <span className="w-[68px] shrink-0 pt-0.5 text-muted-foreground">{CHANNEL_LABEL[channel]}</span>
            <span className="min-w-0">
              <Badge tone={STATE_TONE[state]}>{DELIVERY_STATE_LABEL[state]}</Badge>
              {at && <span className="ml-1.5 text-[12px] text-muted-foreground">{new Date(at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</span>}
              {channel === 'whatsapp' && d.contact.whatsapp.masked && <span className="ml-1.5 text-[12px] text-muted-foreground">{d.contact.whatsapp.masked}</span>}
              {note && <span className="block max-w-[300px] leading-snug text-muted-foreground">{note}</span>}
            </span>
          </div>
        )
      })}
      {d.contact.excluded && <p className="text-[12.5px] text-amber-700">{d.contact.excluded} It will not be sent.</p>}
    </>
  )
}

function RowActions({ c, busy, locked, onDeliver, onDownload, onReissue, onRegenerate, onRevoke, onRestore, onHistory, onDelete }: {
  c: CertificateRecord; busy: RowAction | undefined
  /** A delivery is running: another cannot start. */
  locked: boolean
  onDeliver: () => void; onDownload: () => void; onReissue: () => void; onRegenerate: () => void; onRevoke: () => void; onRestore: () => void; onHistory: () => void; onDelete: () => void
}) {
  const valid = certificateStands(c), spin = <Loader2 className="size-3.5 animate-spin" aria-hidden />
  const icon = (label: string, node: React.ReactNode, onClick: () => void, extra?: string) => (
    <button type="button" className={cn(btnGhost, 'size-10 p-0 lg:size-8', extra)} title={label} aria-label={`${label}: ${c.attendeeName}`} disabled={!!busy} onClick={onClick}>{node}</button>
  )
  return (
    <>
      {valid && <button type="button" className={cn(btnGhost, 'h-10 px-3 lg:h-8')} disabled={!!busy || locked} onClick={onDeliver}><Send className="size-3.5" aria-hidden /> Deliver</button>}
      {icon('Download', busy === 'download' ? spin : <Download className="size-3.5" aria-hidden />, onDownload)}
      {/* Corrected details make a NEW certificate; this one becomes "Replaced". */}
      {valid && icon('Reissue corrected certificate', <FilePenLine className="size-3.5" aria-hidden />, onReissue)}
      {valid && icon('Regenerate', busy === 'regenerate' ? spin : <RefreshCw className="size-3.5" aria-hidden />, onRegenerate)}
      {c.status === 'revoked' ? icon('Restore', <RotateCcw className="size-3.5" aria-hidden />, onRestore) : valid && icon('Revoke', <Ban className="size-3.5" aria-hidden />, onRevoke)}
      {icon('History', <History className="size-3.5" aria-hidden />, onHistory)}
      {icon('Delete permanently', busy === 'delete' ? spin : <Trash2 className="size-3.5" aria-hidden />, onDelete, 'text-red-600 hover:bg-red-50')}
    </>
  )
}

const REGENERATE_ERRORS: Record<string, string> = {
  no_active_template:          'no active template with a design',
  original_design_unavailable: 'the original design is no longer available — choose “Replace with the current design”',
  revoked:                     'it is revoked',
  replaced:                    'it was already replaced',
  not_found:                   'it no longer exists',
  busy:                        'it is being updated right now — try again in a minute',
}
const regenerateError = (code?: string) => (code && REGENERATE_ERRORS[code]) ?? code ?? 'failed'

/**
 * Two different things, so the consequences shown follow the choice: making the same certificate's file again (its identity
 * is untouched), or replacing it with a new certificate in the current design, which has its own confirmation: the design is
 * previewed and approved there first.
 */
function RegenerateDialog({
  certificateIds, busy, onClose, onConfirm, onReplace,
}: {
  certificateIds: string[]
  busy:      boolean
  onClose:   () => void
  onConfirm: (design: 'original') => void
  onReplace: () => void
}) {
  const many = certificateIds.length > 1
  const [design, setDesign] = useState<'original' | 'current'>('original')
  return (
    <Dialog
      open
      onClose={onClose}
      title={many ? `Regenerate ${certificateIds.length} certificates?` : `Regenerate ${certificateIds[0]}`}
    >
      <div className="space-y-3">
        <fieldset className="space-y-2" disabled={busy}>
          <legend className="sr-only">Design</legend>
          {([
            ['original', 'Make the same file again', 'Same details and the design it was issued with, even if the template was edited later.'],
            ['current', 'Replace with the current design', 'The same certificate, in the design you approve: its ID, link and QR code stay the same. Nothing is sent.'],
          ] as const).map(([value, label, hint]) => (
            <label key={value} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border px-3 py-2 has-[:checked]:border-primary/50 has-[:checked]:bg-primary/5">
              <input type="radio" name="regenerate-design" className="mt-1" checked={design === value} onChange={() => setDesign(value)} />
              <span className="text-[13px]"><span className="font-medium text-foreground">{label}</span><span className="block text-muted-foreground">{hint}</span></span>
            </label>
          ))}
        </fieldset>
        {design === 'original' ? <Facts items={ORIGINAL_REGENERATION_FACTS} /> : <p className="text-[13px] text-muted-foreground">You preview and approve the design before anything is replaced.</p>}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className={btnPrimary} disabled={busy} onClick={() => (design === 'current' ? onReplace() : onConfirm(design))}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
            {design === 'original' ? 'Regenerate' : 'Continue'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

/**
 * Confirms PERMANENT deletion.
 *
 * The copy names the irreversible parts rather than asking "are you sure". Revoke already
 * exists one button away and is the reversible option, so the difference between the two has
 * to be legible here or the operator will pick the wrong one — the verification link dying is
 * what separates them, and an attendee may already be holding that link.
 *
 * The confirm button is disabled while the request is in flight, which is also what prevents a
 * double submission from issuing a second batch.
 */
function DeleteDialog({
  count, certificates, busy, onClose, onConfirm,
}: {
  count:        number
  /** Those of them that are loaded here: shown by name. */
  certificates: SerializedCertificate[]
  busy:         boolean
  onClose:      () => void
  onConfirm:    () => void
}) {
  const many  = count > 1
  const first = certificates[0] as SerializedCertificate | undefined
  // A long selection is summarised rather than rendered in full — a 200-row dialog scrolls
  // the buttons off screen, and the exact count is the number that matters.
  const shown = certificates.slice(0, 8)

  return (
    <Dialog
      open
      onClose={onClose}
      title={many ? `Delete ${count} certificates?` : `Delete ${first?.certificateId ?? 'this certificate'}?`}
    >
      <div className="space-y-3">
        {!many && first && (
          <p className="text-[13px] text-foreground">
            {first.attendeeName}
            <span className="text-muted-foreground"> · {first.attendeeEmail}</span>
          </p>
        )}
        {many && shown.length > 0 && (
          <div className="max-h-40 overflow-y-auto rounded-lg border border-border bg-muted/20 px-3 py-2 text-[12px]">
            {shown.map(c => (
              <div key={c.certificateId} className="truncate text-muted-foreground">
                <span className="text-foreground">{c.attendeeName}</span> · {c.certificateId}
              </div>
            ))}
            {count > shown.length && (
              <div className="pt-1 text-muted-foreground">
                …and {count - shown.length} more
              </div>
            )}
          </div>
        )}
        <p className="text-[13px] text-muted-foreground">
          This permanently removes the certificate record and every asset it owns — the
          generated PDF and any uploaded participant photo. The participant is not notified.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-[13px] text-muted-foreground">
          <li><strong className="text-foreground">{DELETE_CREDIT_FACT}</strong></li>
          <li><strong className="text-foreground">This cannot be undone.</strong></li>
          <li>The verification link and QR code stop working, including copies already emailed or printed.</li>
          <li>Your certificate history keeps a record of this certificate and of its deletion.</li>
          <li>The attendee&rsquo;s registration and their portal photo are not affected.</li>
          <li>The event&rsquo;s certificate template is not affected.</li>
          <li>To keep the record and only invalidate it, use Revoke instead.</li>
        </ul>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" className={btnGhost} disabled={busy} onClick={onClose}>Cancel</button>
          <button
            type="button"
            className={cn(btnPrimary, 'bg-red-600 hover:bg-red-700')}
            disabled={busy}
            onClick={onConfirm}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {busy
              ? 'Deleting…'
              : many ? `Delete ${count} certificates` : 'Delete certificate'}
          </button>
        </div>
      </div>
    </Dialog>
  )
}

function RevokeDialog({
  certificate, onClose, onConfirm,
}: {
  certificate: SerializedCertificate
  onClose: () => void
  onConfirm: (reason: RevocationReason, custom?: string) => Promise<unknown>
}) {
  const [reason, setReason] = useState<RevocationReason>('duplicate')
  const [custom, setCustom] = useState('')
  return (
    <ActionDialog
      title="Revoke this certificate?" confirmLabel="Revoke certificate" busyLabel="Revoking…" tone="danger"
      disabled={reason === 'other' && !custom.trim()} onClose={onClose} onConfirm={() => onConfirm(reason, custom || undefined)}
    >
      <Who certificate={certificate} />
      <Facts items={REVOKE_FACTS} />
        <div>
          <label htmlFor="revoke-reason" className="mb-1 block text-[13px] text-muted-foreground">Reason (shown on the verification page)</label>
          <select id="revoke-reason" className={selectCls} value={reason} onChange={e => setReason(e.target.value as RevocationReason)}>
            {REVOCATION_REASONS.map(r => <option key={r} value={r}>{REVOCATION_REASON_LABELS[r]}</option>)}
          </select>
        </div>
        {reason === 'other' && (
          <div>
            <label htmlFor="revoke-details" className="mb-1 block text-[13px] text-muted-foreground">Details</label>
            <input id="revoke-details" className={inputCls} value={custom} onChange={e => setCustom(e.target.value)} />
          </div>
        )}
    </ActionDialog>
  )
}
