'use client'

// OE-4 Sprint 4 — Bulk action bar. ORCHESTRATION only. Every action calls an
// EXISTING endpoint; nothing new is built:
//   check-in    → POST /events/[id]/registrations/bulk-jobs {kind:'check_in'}   (job runner, ≤20k)
//   badges      → POST /api/organizer/print-jobs {templateId, filters:{registrationIds}}  (job)
//                 RD-PRINT-BILL-P6 — through useBadgeGeneration: the Phase 5 quote first; a PAID event
//                 shows the server quote for confirmation, free / complimentary runs exactly as before.
//   certificates→ POST /events/[id]/certificates/jobs       (event-wide background job)
//   ticket email→ POST /events/[id]/registrations/bulk {action:'resend_email'}   (≤200 sync)
//   undo        → POST /organizer/registrations/[id]/undo-checkin   (no bulk engine exists →
//                 sequential over the single audited endpoint, with progress)
//   whatsapp    → deep-link to the existing Broadcast composer (broadcast engine)
//   export      → client-side CSV of the already-loaded selection (no engine, no dup)
//
// Selection is IDs only (owned by the parent). Large work runs as background jobs;
// progress lives in the existing surfaces (Print Operations Center / Activity feed).

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { auth } from '@/lib/firebase/auth'
import { useToast } from '@/components/ui/Toast'
import { buttonVariants } from '@/components/ui'
import {
  UserCheck, Undo2, IdCard, Award, Send, MessageSquare, Download, X, Loader2, ExternalLink, Printer, AlertTriangle,
} from 'lucide-react'
import type { SerializedRegistration } from '@/app/api/organizer/events/[eventId]/registrations/route'
import type { PrintTemplate } from '@/lib/printAssets/types'
import { isPrintableTemplateStatus, printTemplatePickerLabel } from '@/lib/printAssets/types'
import { csvCell } from '@/lib/utils/csv'
import { CHECKIN_GENERATION_FACTS, GENERATION_IN_PROGRESS_CODE, generationQuestion, type GenerationAcceptance, type GenerationQuote } from '@/lib/certificates/generationConfirm'
import { GenerationQuoteSummary } from '@/components/certificates/hub/GenerateConfirmDialog'
import { CERTIFICATES_SWITCHED_OFF_MESSAGE } from '@/lib/certificates/types'
import { useFocusTrap } from '@/lib/hooks/useFocusTrap'
import { useWorkspacePermissions } from '@/lib/hooks/useWorkspacePermissions'
import { useBadgeGeneration } from '@/components/print-assets/badges/useBadgeGeneration'
import { BadgeQuoteDialog } from '@/components/print-assets/badges/BadgeQuoteDialog'

interface ConfirmState {
  title: string; body: React.ReactNode; confirmLabel: string; onConfirm: () => void
  /** Generating certificates: the confirm button waits for the server's answer (certGate). */
  certificates?: true
}
/** What the server said about generating now: still counting · free to start · a run holds the event. */
type CertGate = 'checking' | 'ready' | 'busy'

const estimate = (n: number) => (n < 50 ? 'a few seconds' : n < 500 ? '1–2 minutes' : 'several minutes')

export function BulkActionBar({ eventId, selectedIds, regs, onClear, onRefresh }: {
  eventId: string
  selectedIds: string[]
  regs: SerializedRegistration[]
  onClear: () => void
  onRefresh: () => void
}) {
  const { showToast } = useToast()
  const [busy, setBusy] = useState('')
  const [progress, setProgress] = useState('')
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const [certGate, setCertGate] = useState<CertGate>('checking')
  // RD-ORGANIZER-02 P1: trap focus in the confirm modal while it is open + restore on close.
  const confirmRef = useFocusTrap<HTMLDivElement>(!!confirm)
  const [templates, setTemplates] = useState<PrintTemplate[] | null>(null)
  const [badgeTpl, setBadgeTpl] = useState('')
  const [jobLink, setJobLink] = useState<{ href: string; label: string } | null>(null)
  // RD-PRINT-BILL-P6 — badge generation (quote → confirm → create). The selection is captured when
  // the run starts; changing event drops any run in flight (scope = this event).
  const perms = useWorkspacePermissions()
  const [badgeDialog, setBadgeDialog] = useState(false)
  const [badgeCount, setBadgeCount] = useState(0)
  const PRINT_OPS = { href: '/dashboard/print-assets/operations', label: 'Track in Print Operations Center' }
  const gen = useBadgeGeneration(eventId, {
    onDone: s => {
      setJobLink(PRINT_OPS)
      // Free / complimentary: the same outcome as before — a toast, the tracking link, selection cleared.
      if (s.billingMode !== 'paid') {
        setBadgeDialog(false); gen.reset()
        showToast(s.existing ? 'This badge job was already started' : `Generating ${badgeCount} badges in the background`, 'success')
        onClear()
      }
    },
  })
  const closeBadgeDialog = () => {
    const finished = gen.state.phase === 'done'
    setBadgeDialog(false); gen.reset()
    if (finished) onClear()
  }

  const idSet = new Set(selectedIds)
  const selected = regs.filter(r => idSet.has(r.id))
  const n = selected.length

  const headers = useCallback(async () => ({ Authorization: `Bearer ${await auth.currentUser?.getIdToken() ?? ''}`, 'Content-Type': 'application/json' }), [])

  // Enable Certificates switched off ⇒ the Certificates action is disabled with the reason beside it, instead of a
  // confirmation the server would then refuse. Read once per event while the bar shows. A failed read changes
  // nothing here: the server still refuses (409 CERTIFICATES_SWITCHED_OFF), which also turns this on.
  const [certsOff, setCertsOff] = useState<{ eventId: string; off: boolean } | null>(null)
  const visible = n > 0
  useEffect(() => {
    if (!visible || certsOff?.eventId === eventId) return
    let live = true
    void (async () => {
      try {
        const res = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/certificates/settings`, { headers: await headers(), cache: 'no-store' })
        if (!res.ok) return
        const d = await res.json() as { settings?: { enabled?: boolean } | null; defaults?: { enabled?: boolean } }
        if (live) setCertsOff({ eventId, off: (d.settings ?? d.defaults)?.enabled === false })
      } catch { /* unknown: the server decides */ }
    })()
    return () => { live = false }
  }, [visible, eventId, certsOff?.eventId, headers])
  const certificatesDisabled = certsOff?.eventId === eventId && certsOff.off
  const run = useCallback(async (key: string, fn: () => Promise<void>) => {
    setBusy(key); setJobLink(null)
    try { await fn() } catch (e) { showToast(e instanceof Error ? e.message : 'Action failed', 'error') } finally { setBusy(''); setProgress('') }
  }, [showToast])

  // ── Check In (background job) ────────────────────────────────────────────────
  const checkIn = () => setConfirm({
    title: 'Check in participants', confirmLabel: `Check in ${n}`,
    body: <>Check in <b>{n}</b> selected participant{n === 1 ? '' : 's'}? This runs as a background job (already checked-in and ineligible ones are skipped).</>,
    onConfirm: () => { setConfirm(null); void run('checkin', async () => {
      const res = await fetch(`/api/organizer/events/${eventId}/registrations/bulk-jobs`, { method: 'POST', headers: await headers(), body: JSON.stringify({ kind: 'check_in', registrationIds: selectedIds }) })
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string }
      if (!res.ok || !data.success) { showToast(data.error ?? 'Check-in job failed', 'error'); return }
      showToast(`Checking in ${n} in the background`, 'success'); onRefresh(); onClear()
    }) },
  })

  // ── Undo (no bulk engine — sequential over the existing audited endpoint) ─────
  const undo = () => {
    const toUndo = selected.filter(r => r.checkedIn)
    if (toUndo.length === 0) { showToast('None of the selected are checked in', 'error'); return }
    setConfirm({
      title: 'Undo check-in', confirmLabel: `Undo ${toUndo.length}`,
      body: <>Undo check-in for <b>{toUndo.length}</b> participant{toUndo.length === 1 ? '' : 's'}? Applied one-by-one via the audited undo endpoint.</>,
      onConfirm: () => { setConfirm(null); void run('undo', async () => {
        let ok = 0
        for (let i = 0; i < toUndo.length; i++) {
          setProgress(`${i + 1}/${toUndo.length}`)
          const res = await fetch(`/api/organizer/registrations/${toUndo[i].id}/undo-checkin`, { method: 'POST', headers: await headers() })
          if (res.ok) ok++
        }
        showToast(`Undid ${ok} of ${toUndo.length}`, ok === toUndo.length ? 'success' : 'error'); onRefresh(); onClear()
      }) },
    })
  }

  // ── Generate Badges (Print Assets job) ────────────────────────────────────────
  const badges = () => void run('badges-load', async () => {
    let tpls = templates
    if (!tpls) {
      const res = await fetch('/api/organizer/print-templates', { headers: { Authorization: (await headers()).Authorization } })
      const data = await res.json().catch(() => ({})) as { templates?: PrintTemplate[] }
      // RD-PRINT-P1 — archived templates cannot start a print job; drafts are labelled.
      tpls = (data.templates ?? []).filter(t => t.eventId === eventId && isPrintableTemplateStatus(t.status))
      setTemplates(tpls); if (tpls[0]) setBadgeTpl(tpls[0].id)
    }
    if (!tpls.length) { showToast('No badge template for this event — create one in Print Assets', 'error'); return }
    const first = tpls[0].id
    setConfirm({
      title: 'Generate badges', confirmLabel: `Generate ${n}`,
      body: <div className="space-y-2"><p>Generate badges for <b>{n}</b> participant{n === 1 ? '' : 's'}? Runs as a background print job (~{estimate(n)}).</p>
        <select defaultValue={badgeTpl || first} onChange={e => setBadgeTpl(e.target.value)} className="w-full rounded-lg border border-border bg-background px-2 py-1.5 text-[13px]">
          {tpls.map(t => <option key={t.id} value={t.id}>{printTemplatePickerLabel(t)}</option>)}
        </select></div>,
      onConfirm: () => {
        setConfirm(null); setJobLink(null); setBadgeCount(n); setBadgeDialog(true)
        void gen.start({ kind: 'create', templateId: badgeTpl || first, filters: { registrationIds: [...selectedIds] } })
      },
    })
  })

  // ── Generate Certificates — BACKGROUND JOB (RD-CERT-SCALE P1-1) ──────────────
  // Generating sends nothing: delivery is confirmed separately in the event's certificate Recipients.
  const certificates = () => certificatesDisabled ? undefined : (setCertGate('checking'), setConfirm({
    title: 'Generate certificates', confirmLabel: 'Generate', certificates: true,
    // Scrolls inside the dialog on a short screen, so Cancel and Generate always stay reachable.
    body: <div className="max-h-[55dvh] overflow-y-auto">
      <p>Generate certificates for <b>all eligible</b> registrations in this event that don’t have one yet? (The certificate engine is event-wide; the current selection is not used.)</p>
      <div className="mt-3"><CheckinCertificateQuote eventId={eventId} headers={headers} onGate={setCertGate} /></div>
      <ul className="mt-3 list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed">{CHECKIN_GENERATION_FACTS.map(fact => <li key={fact}>{fact}</li>)}</ul>
    </div>,
    onConfirm: () => startCertificates({}),
  }))
  // One request per confirmation: a second click in the same frame, before the dialog has closed, starts nothing.
  const certsStarting = useRef(false)
  const startCertificates = (accepted: GenerationAcceptance) => { if (certsStarting.current) return; certsStarting.current = true; setConfirm(null); void run('certs', async () => {
      // This used to POST /certificates/generate, which loads EVERY confirmed registration
      // with an unbounded .get() and then generates synchronously inside the request. At 10k
      // that is 10,000 documents in one function and a loop that cannot finish within the
      // function budget — it times out mid-way, leaving partial writes in the legacy
      // certificateRecords collection. This button lives on the CHECK-IN screen, so it was
      // reachable while the event is live and held a function slot for its whole lifetime.
      //
      // It now creates a job on the SAME engine the Certificate Hub uses: 25/page, leased,
      // cursor-resumable, per-item failure isolation, driven by cron/certificate-jobs.
      // `scope: 'all'` is the exact equivalent of the old event-wide behaviour, so the
      // confirmation copy above still describes what happens — only the execution changes.
      const res = await fetch(`/api/organizer/events/${eventId}/certificates/jobs`, {
        method:  'POST',
        headers: { ...(await headers()), 'Content-Type': 'application/json' },
        body:    JSON.stringify({ scope: 'all', ...accepted }),
      }).finally(() => { certsStarting.current = false })
      const data = await res.json().catch(() => ({})) as
        { success?: boolean; job?: { counts?: { total?: number } }; error?: string }
      // A second certificate type, or fewer credits than needed: asked, never assumed.
      const question = res.ok ? null : generationQuestion(data, true)
      if (question) {
        setConfirm({ title: question.title, body: question.message, confirmLabel: question.confirmLabel, onConfirm: () => startCertificates({ ...accepted, ...question.accept }) })
        return
      }
      if (res.status === 409 && (data as { code?: string }).code === 'CERTIFICATES_SWITCHED_OFF') { setCertsOff({ eventId, off: true }); return }
      // One run at a time per event: the running one is followed in the Certificate Center.
      if (res.status === 409 && (data as { code?: string }).code === GENERATION_IN_PROGRESS_CODE) {
        showToast(data.error ?? 'Certificate generation is already in progress for this event.', 'info')
        setJobLink({ href: `/dashboard/events/${eventId}?tab=certificates`, label: 'Track in Certificate Center' })
        return
      }
      if (!res.ok || !data.success) { showToast(data.error ?? 'Certificate generation failed', 'error'); return }
      const total = data.job?.counts?.total ?? 0
      showToast(`Certificate generation started for ${total} registration${total === 1 ? '' : 's'}`, 'success')
      setJobLink({ href: `/dashboard/events/${eventId}?tab=certificates`, label: 'Track in Certificate Center' })
      onRefresh()
    }) }

  // ── Send Ticket Email (legacy bulk, ≤200 sync) ───────────────────────────────
  const sendEmail = () => setConfirm({
    title: 'Resend ticket email', confirmLabel: `Send ${Math.min(n, 200)}`,
    body: <>Resend the ticket email to <b>{Math.min(n, 200)}</b> participant{n === 1 ? '' : 's'}?{n > 200 ? ' (capped at 200 per batch)' : ''}</>,
    onConfirm: () => { setConfirm(null); void run('email', async () => {
      const res = await fetch(`/api/organizer/events/${eventId}/registrations/bulk`, { method: 'POST', headers: await headers(), body: JSON.stringify({ action: 'resend_email', registrationIds: selectedIds.slice(0, 200) }) })
      const data = await res.json().catch(() => ({})) as { success?: boolean; succeeded?: number; failed?: number; error?: string }
      if (!res.ok || !data.success) { showToast(data.error ?? 'Resend failed', 'error'); return }
      showToast(`Ticket email: ${data.succeeded ?? 0} sent${data.failed ? ` · ${data.failed} failed` : ''}`, 'success'); onRefresh()
    }) },
  })

  // ── Export Selected (client-side CSV of already-loaded rows) ─────────────────
  const exportCsv = () => {
    const cols = ['Name', 'Email', 'Phone', 'Ticket', 'Pass', 'Status', 'Payment', 'Checked in', 'Checked in at', 'Source']
    const rows = selected.map(r => [r.attendee.name, r.attendee.email, r.attendee.phone ?? '', r.ticketCode, r.passName, r.status, r.paymentStatus, r.checkedIn ? 'Yes' : 'No', typeof r.checkedInAt === 'string' ? r.checkedInAt : '', r.registrationSource ?? 'online'])
    const csv = [cols, ...rows].map(row => row.map(csvCell).join(',')).join('\n')
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' })); a.download = `participants-${eventId}-${n}.csv`; a.click(); URL.revokeObjectURL(a.href)
  }

  if (n === 0) return null

  return (
    <>
      <div className="sticky bottom-3 z-30 flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card p-2.5 shadow-lg">
        <span className="ml-1 text-[13px] font-bold text-foreground">{n} selected</span>
        <div className="mx-1 h-5 w-px bg-border" />
        <BAB icon={UserCheck} label="Check in" busy={busy === 'checkin'} onClick={checkIn} />
        <BAB icon={Undo2} label={progress && busy === 'undo' ? `Undo ${progress}` : 'Undo'} busy={busy === 'undo'} onClick={undo} />
        <BAB icon={IdCard} label="Badges" busy={busy === 'badges-load' || (badgeDialog && (gen.state.phase === 'quoting' || gen.state.phase === 'submitting'))} onClick={badges} />
        <BAB icon={Award} label="Certificates" busy={busy === 'certs'} onClick={certificates} disabled={certificatesDisabled} describedBy={certificatesDisabled ? 'checkin-certificates-disabled' : undefined} />
        <BAB icon={Send} label="Ticket email" busy={busy === 'email'} onClick={sendEmail} />
        <Link href="/dashboard/communications/broadcasts" className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-[12px] font-medium text-foreground hover:bg-muted"><MessageSquare className="size-3.5 text-muted-foreground" /> WhatsApp</Link>
        <BAB icon={Download} label="Export" onClick={exportCsv} />
        {jobLink && <Link href={jobLink.href} className="inline-flex items-center gap-1 rounded-lg bg-primary/10 px-2.5 py-1.5 text-[12px] font-semibold text-primary hover:bg-primary/20"><Printer className="size-3.5" /> {jobLink.label} <ExternalLink className="size-3" /></Link>}
        <button onClick={onClear} className="ml-auto inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground"><X className="size-3.5" /> Clear</button>
        {certificatesDisabled && (
          <p id="checkin-certificates-disabled" role="status" data-testid="checkin-certificates-disabled"
            className="flex basis-full items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[12.5px] leading-relaxed text-amber-900">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0">{CERTIFICATES_SWITCHED_OFF_MESSAGE}</span>
          </p>
        )}
      </div>

      <BadgeQuoteDialog
        open={badgeDialog} state={gen.state} isOwner={perms.isOwner} draftId={eventId}
        title={`Generate ${badgeCount} badge${badgeCount === 1 ? '' : 's'}`}
        onConfirm={() => void gen.confirm()} onResume={() => void gen.resume()}
        onRestart={() => { gen.reset(); setBadgeDialog(false) }}
        onClose={closeBadgeDialog} trackHref={PRINT_OPS.href}
      />

      {confirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setConfirm(null)}>
          <div
            ref={confirmRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby="bab-confirm-title"
            onKeyDown={e => { if (e.key === 'Escape') setConfirm(null) }}
            className="w-full max-w-md rounded-2xl border border-border bg-card p-5 shadow-xl"
            onClick={e => e.stopPropagation()}
          >
            <h3 id="bab-confirm-title" className="mb-2 text-[16px] font-bold text-foreground">{confirm.title}</h3>
            <div className="text-[13.5px] text-muted-foreground">{confirm.body}</div>
            <div className="mt-5 flex justify-end gap-2">
              <button onClick={() => setConfirm(null)} className={buttonVariants({ variant: 'outline', size: 'sm' })}>Cancel</button>
              <button onClick={confirm.onConfirm} disabled={confirm.certificates && certGate !== 'ready'} data-testid="bab-confirm"
                className={`${buttonVariants({ variant: 'primary', size: 'sm' })} disabled:cursor-not-allowed disabled:opacity-50`}>
                {confirm.certificates && certGate === 'checking' ? 'Checking…' : confirm.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/** The credits and counts a run for every confirmed registration would use, counted by the server. Creates nothing. */
/** While a run holds the event the server is asked again this often, so Generate comes back by itself when it ends. */
const RECHECK_MS = 5000

function CheckinCertificateQuote({ eventId, headers, onGate }: { eventId: string; headers: () => Promise<Record<string, string>>; onGate: (g: CertGate) => void }) {
  const [state, setState] = useState<{ quote?: GenerationQuote | null; running?: string }>({})
  useEffect(() => {
    let on = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      try {
        const res = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/certificates/jobs`, {
          method: 'POST', headers: await headers(), body: JSON.stringify({ scope: 'all', dryRun: true }),
        })
        const data = await res.json().catch(() => ({})) as { quote?: GenerationQuote | null; code?: string; error?: string }
        if (!on) return
        if (res.status === 409 && data.code === GENERATION_IN_PROGRESS_CODE) {
          setState({ running: data.error }); onGate('busy')
          timer = setTimeout(() => void check(), RECHECK_MS)
        } else {
          // Not counted (an error, a refusal) ⇒ still allowed: the job route checks everything again and answers.
          setState({ quote: res.ok ? data.quote ?? null : null }); onGate('ready')
        }
      } catch { if (on) { setState({ quote: null }); onGate('ready') } }
    }
    void check()
    return () => { on = false; if (timer) clearTimeout(timer) }
  }, [eventId, headers, onGate])
  if (state.running) return <p role="alert" data-testid="checkin-generation-running" className="rounded-lg bg-amber-50 px-3 py-2.5 text-[13px] text-amber-900">{state.running}</p>
  return <GenerationQuoteSummary quote={'quote' in state ? state.quote : undefined} />
}

function BAB({ icon: Icon, label, onClick, busy, disabled, describedBy }: {
  icon: React.ElementType; label: string; onClick: () => void; busy?: boolean; disabled?: boolean; describedBy?: string
}) {
  return (
    <button type="button" onClick={onClick} disabled={busy || disabled} aria-describedby={describedBy}
      className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50">
      {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Icon className="size-3.5 text-muted-foreground" />} {label}
    </button>
  )
}
