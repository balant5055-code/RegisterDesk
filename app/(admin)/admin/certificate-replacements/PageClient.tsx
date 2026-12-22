'use client'

// Super Admin review of organizers' requests for the 3rd design replacement of one certificate
// (lib/certificates/replacementRequests.ts). Every read and decision goes through /api/admin/certificate-replacements, which
// requires a Super Admin. A decision needs a reason; approving allows ONE more replacement of the certificate in the
// request. Nothing here replaces a certificate or tells the participant anything.

import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { Award, Loader2, X } from 'lucide-react'
import { auth } from '@/lib/firebase/auth'
import { AdminToolbar, FilterTabs, StatusPill, ErrorBanner, TableFrame, THead, Th, TBody, Tr, Td, type PillTone } from '@/components/admin'
import { DESIGN_DECISION_REASON_MAX, DESIGN_DECISION_REASON_MIN, DESIGN_REQUEST_STATUS_LABEL, type DesignRequestStatus } from '@/lib/certificates/designAllowance'
import { HISTORY_LABELS } from '@/lib/certificates/lifecycleCopy'
import type { ReplacementRequestDetail, ReplacementRequestRow } from '@/lib/certificates/replacementRequests'

type Filter = 'all' | DesignRequestStatus
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'pending', label: 'Pending' }, { value: 'approved', label: 'Approved' }, { value: 'used', label: 'Used' },
  { value: 'rejected', label: 'Rejected' }, { value: 'all', label: 'All' },
]
const TONE: Record<DesignRequestStatus, PillTone> = { pending: 'warning', approved: 'success', used: 'neutral', rejected: 'danger' }
const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')

async function api(path: string, init?: RequestInit): Promise<Response> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  return fetch(path, { ...init, cache: 'no-store', headers: { ...(init?.headers ?? {}), authorization: `Bearer ${await u.getIdToken()}`, 'content-type': 'application/json' } })
}

export default function AdminCertificateReplacementsPage() {
  const params = useSearchParams()
  const [filter, setFilter] = useState<Filter>('pending')
  const [rows, setRows] = useState<ReplacementRequestRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(params.get('id'))

  const load = useCallback(async () => {
    setRows(null)
    try {
      const res = await api(`/api/admin/certificate-replacements${filter === 'all' ? '' : `?status=${filter}`}`)
      const json = await res.json() as { rows?: ReplacementRequestRow[]; error?: string }
      if (!res.ok) throw new Error(res.status === 403 ? 'Certificate approvals are available to Super Admins only.' : (json.error ?? 'Failed to load'))
      setRows(json.rows ?? []); setError(null)
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); setRows([]) }
  }, [filter])

  useEffect(() => auth.onAuthStateChanged(u => { if (u) void load() }), [load])

  return (
    <div className="space-y-5">
      <AdminToolbar icon={Award} title="Certificate Approvals" description="Organizers who used the 2 free design replacements of a certificate and asked for one more." />
      <FilterTabs options={FILTERS} value={filter} onChange={setFilter} aria-label="Filter by status" scrollable />
      {error && <ErrorBanner>{error}</ErrorBanner>}
      {!rows ? (
        <div className="flex justify-center py-16"><Loader2 className="size-6 animate-spin text-muted-foreground" /></div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-border px-4 py-10 text-center text-[13px] text-muted-foreground">No requests{filter === 'all' ? '' : ` with status “${DESIGN_REQUEST_STATUS_LABEL[filter]}”`}.</div>
      ) : (
        <TableFrame minWidth="min-w-[760px]">
          <THead><Th>Certificate</Th><Th>Event</Th><Th>Status</Th><Th>Requested</Th></THead>
          <TBody>
            {rows.map(r => (
              <Tr key={r.requestId} className="cursor-pointer" onClick={() => setOpenId(r.requestId)}>
                <Td>
                  <div className="font-medium text-foreground">{r.participantName || '—'}</div>
                  <div className="text-[11.5px] text-muted-foreground">{r.certificateId}{r.attempt > 1 ? ` · request ${r.attempt}` : ''}</div>
                </Td>
                <Td className="text-[12.5px]">{r.eventName || r.eventSlug}</Td>
                <Td><StatusPill tone={TONE[r.status]}>{DESIGN_REQUEST_STATUS_LABEL[r.status]}</StatusPill></Td>
                <Td className="text-[12px] text-muted-foreground">{fmt(r.createdAt)}</Td>
              </Tr>
            ))}
          </TBody>
        </TableFrame>
      )}
      {openId && <DetailPanel id={openId} onClose={() => setOpenId(null)} onDecided={() => void load()} />}
    </div>
  )
}

function DetailPanel({ id, onClose, onDecided }: { id: string; onClose: () => void; onDecided: () => void }) {
  const [d, setD] = useState<ReplacementRequestDetail | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)

  const fetchDetail = useCallback(async () => {
    const res = await api(`/api/admin/certificate-replacements/${encodeURIComponent(id)}`)
    const json = await res.json() as { request?: ReplacementRequestDetail; error?: string }
    if (!res.ok || !json.request) throw new Error(json.error ?? 'Failed to load')
    return json.request
  }, [id])
  const load = useCallback(async () => {
    try { setD(await fetchDetail()); setErr(null) } catch (e) { setErr(e instanceof Error ? e.message : 'Failed to load') }
  }, [fetchDetail])
  useEffect(() => {
    let alive = true
    void (async () => {
      try { const r = await fetchDetail(); if (alive) { setD(r); setErr(null) } }
      catch (e) { if (alive) setErr(e instanceof Error ? e.message : 'Failed to load') }
    })()
    return () => { alive = false }
  }, [fetchDetail])

  async function decide(action: 'approve' | 'reject') {
    if (busy) return
    setBusy(true); setErr(null)
    try {
      const res = await api(`/api/admin/certificate-replacements/${encodeURIComponent(id)}`, { method: 'POST', body: JSON.stringify({ action, reason: reason.trim() }) })
      const json = await res.json() as { error?: string }
      if (!res.ok) throw new Error(json.error ?? 'The decision could not be saved')
      setReason(''); await load(); onDecided()
    } catch (e) { setErr(e instanceof Error ? e.message : 'The decision could not be saved') } finally { setBusy(false) }
  }

  const ok = reason.trim().length >= DESIGN_DECISION_REASON_MIN
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-foreground/30" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Certificate design replacement request" className="h-full w-full max-w-xl overflow-y-auto bg-card p-5 shadow-xl" onClick={e => e.stopPropagation()}>
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 className="text-[16px] font-bold text-foreground">Another design replacement</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded-md p-1 text-muted-foreground hover:bg-muted"><X className="size-4" /></button>
        </div>
        {err && <ErrorBanner>{err}</ErrorBanner>}
        {!d ? <div className="flex justify-center py-12"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div> : (
          <div className="space-y-4 text-[13px]">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone={TONE[d.status]}>{DESIGN_REQUEST_STATUS_LABEL[d.status]}</StatusPill>
              <span className="text-muted-foreground">Requested {fmt(d.createdAt)}{d.attempt > 1 ? ` · request ${d.attempt} for this certificate` : ''}</span>
            </div>
            <dl className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-lg border border-border p-3" data-testid="request-facts">
              <dt className="text-muted-foreground">Event</dt><dd className="break-words">{d.eventName || d.eventSlug}</dd>
              <dt className="text-muted-foreground">Organizer</dt><dd className="break-words">{d.organizer.name || d.organizer.uid}{d.organizer.email ? ` · ${d.organizer.email}` : ''}</dd>
              <dt className="text-muted-foreground">Participant</dt><dd className="break-words">{d.participantName || '—'}</dd>
              <dt className="text-muted-foreground">Certificate</dt><dd className="break-words">{d.certificateId} · {d.certificateTypeLabel}{d.certificate.exists ? '' : ' · deleted'}{d.certificate.status && d.certificate.status !== 'generated' ? ` · ${d.certificate.status}` : ''}</dd>
              <dt className="text-muted-foreground">Issued</dt><dd>{fmt(d.certificate.issuedAt)}</dd>
              <dt className="text-muted-foreground">Replacements</dt><dd>{d.certificate.replacementsUsed} used of {d.certificate.freeReplacements} free{d.certificate.approvedExtra ? ` + ${d.certificate.approvedExtra} approved` : ''}</dd>
            </dl>
            <section className="space-y-1 rounded-lg border border-border p-3">
              <p className="font-semibold">Organizer’s reason</p>
              <p className="whitespace-pre-wrap break-words">{d.reason}</p>
            </section>
            {d.status !== 'pending' && (
              <section className="space-y-1 rounded-lg border border-border p-3" data-testid="request-decision">
                <p className="font-semibold">Decision</p>
                <p>{DESIGN_REQUEST_STATUS_LABEL[d.status]} {fmt(d.decidedAt)}{d.decidedBy ? ` by ${d.decidedBy}` : ''}{d.usedAt ? ` · used ${fmt(d.usedAt)}` : ''}</p>
                {d.decisionReason && <p className="whitespace-pre-wrap break-words text-muted-foreground">{d.decisionReason}</p>}
              </section>
            )}
            <section className="space-y-2">
              <p className="font-semibold">Replacement history</p>
              {d.history.length === 0 ? <p className="text-muted-foreground">Nothing recorded.</p> : (
                <ol className="space-y-1.5" data-testid="request-history">
                  {d.history.map(h => (
                    <li key={h.id} className="rounded-md bg-muted/40 px-2.5 py-1.5">
                      <span className="font-medium">{HISTORY_LABELS[h.action] ?? h.action}</span>
                      <span className="text-muted-foreground"> · {fmt(h.at)}</span>
                      {h.reason && <span className="block break-words text-[12px] text-muted-foreground">{h.reason}</span>}
                    </li>
                  ))}
                </ol>
              )}
              {d.earlierRequests.length > 0 && (
                <p className="text-[12px] text-muted-foreground">Earlier requests: {d.earlierRequests.map(e => `${DESIGN_REQUEST_STATUS_LABEL[e.status]} (${fmt(e.createdAt)})`).join(', ')}</p>
              )}
            </section>
            {d.status === 'pending' && (
              <section className="space-y-2 rounded-lg border border-border p-3">
                <label className="block">
                  <span className="mb-1 block font-semibold">Reason for your decision <span className="font-normal text-muted-foreground">(required, the organizer sees it)</span></span>
                  <textarea className="min-h-20 w-full rounded-md border border-border bg-background px-2 py-1.5 text-[13px] text-foreground" maxLength={DESIGN_DECISION_REASON_MAX}
                    value={reason} onChange={e => setReason(e.target.value)} />
                </label>
                <p className="text-[12px] text-muted-foreground">Approving allows one more design replacement of this certificate only. Nothing is replaced or sent now.</p>
                <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
                  <button type="button" disabled={!ok || busy} onClick={() => void decide('reject')}
                    className="min-h-10 rounded-lg border border-border px-4 text-[13px] font-semibold text-red-700 disabled:opacity-50">Reject</button>
                  <button type="button" disabled={!ok || busy} onClick={() => void decide('approve')}
                    className="min-h-10 rounded-lg bg-primary px-4 text-[13px] font-semibold text-white disabled:opacity-50">{busy ? 'Saving…' : 'Approve'}</button>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
