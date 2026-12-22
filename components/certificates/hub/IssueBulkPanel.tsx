'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Loader2, Users, UserCheck, ListChecks, User, Play, RefreshCw, Ban, X } from 'lucide-react'
import { CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import { certificateJobOutcome, jobFinishedText, runningJobRows } from '@/lib/certificates/jobOutcome'
import { cn } from '@/lib/utils/cn'
import { Dialog, IconButton } from '@/components/ui'
import { ErrorBox, Badge, btnGhost, btnPrimary, inputCls } from './ui'
import { AllowanceStep, ApproveStep, DeliverStep, Note, ParticipantsStep, StepHeading, StepNav, Stepper, TemplateStep, templateIssues } from './GuidedSteps'
import { generationBlocker, GUIDED_STEPS, type GuidedState, type GuidedStep } from '@/lib/certificates/guidedWorkflow'
import { DESIGN_NOT_APPROVED_CODE } from '@/lib/certificates/eligibility'
import GenerateConfirmDialog from './GenerateConfirmDialog'
import {
  claimSubmission, generationBusyMessage, generationQuestion, GENERATION_IN_PROGRESS_CODE,
  type GenerationAcceptance, type GenerationQuestion, type GenerationQuote, type GenerationRequest,
} from '@/lib/certificates/generationConfirm'
import { CertApiError, type CertApi, type EligibilityQuery, type HubTab } from './api'
import type { CertificateType, CertificateJobScope, SerializedCertificateJob, SerializedCertificateTemplateDoc } from '@/lib/certificates/types'
import { CERTIFICATES_SWITCHED_OFF_MESSAGE } from '@/lib/certificates/types'
import type { ReviewRow } from '@/lib/certificates/review'
import type { EligibilitySummaryResponse } from '@/app/api/organizer/events/[eventId]/certificates/eligibility/route'
import type { CertificateCapacityStatus, CurrentCertificateStats } from '@/app/api/organizer/events/[eventId]/certificates/stats/route'
import { certificateIssueGate } from '@/lib/certificates/capacityGate'
import { LICENSE_SERVICES_CTA, CERTIFICATE_CAPACITY_REQUIRED } from '@/lib/communications/capacity'

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const LINE_TONE = { good: 'text-emerald-600', neutral: 'text-muted-foreground', bad: 'text-red-600' } as const

/** A run the server would not start without an answer, and how to start it once the organizer gives it. */
interface PendingQuestion { question: GenerationQuestion; go: () => Promise<void> }

/** Steps that show or need the eligibility review. It is read only when one of them is opened. */
const NEEDS_REVIEW: readonly GuidedStep[] = ['participants', 'approve', 'generate', 'deliver']

// The guided flow: allowance → template → participants → preview & approve → generate → deliver & track. Moving between
// the steps only reads; a certificate is made only by a button of the Generate step, after its confirmation.
export default function IssueBulkPanel({ api, eventId, onNav }: { api: CertApi; eventId: string; onNav: (t: HubTab) => void }) {
  const [step, setStep] = useState<GuidedStep>('allowance')
  // The event's Default Certificate Type, until the organizer picks another here.
  const [picked, setCertType] = useState<CertificateType | null>(null)
  const [defaults, setDefaults] = useState<{ type: CertificateType; enabled: boolean }>({ type: 'participation', enabled: true })
  // undefined = loading · null = could not be read.
  const [templates, setTemplates] = useState<SerializedCertificateTemplateDoc[] | null | undefined>(undefined)
  const active = templates?.find(t => t.isActive)
  const templateName = active?.name
  const certType = picked ?? defaults.type
  useEffect(() => {
    let on = true
    api.getSettings().then(s => { const v = s.settings ?? s.defaults; if (on) setDefaults({ type: v.defaultType, enabled: v.enabled }) }).catch(() => {})
    api.getTemplates().then(r => { if (on) setTemplates(r.templates) }).catch(() => { if (on) setTemplates(null) })
    return () => { on = false }
  }, [api])

  // Who would get a certificate, for the current choices. Read again whenever they change or a run has finished.
  const [scope, setScope] = useState<EligibilityQuery['scope']>('all')
  const [programs, setPrograms] = useState(true)
  const query: EligibilityQuery = { scope, type: certType, programs }
  const reviewKey = `${scope}|${certType}|${programs}`
  const [reviewed, setReviewed] = useState<{ key: string; value: EligibilitySummaryResponse | null } | null>(null)
  const review = reviewed?.key === reviewKey ? reviewed.value : undefined
  const reviewWanted = NEEDS_REVIEW.includes(step) && review === undefined
  useEffect(() => {
    if (!reviewWanted) return
    let on = true
    api.getEligibility({ scope, type: certType, programs })
      .then(value => { if (on) setReviewed({ key: reviewKey, value }) })
      .catch(() => { if (on) setReviewed({ key: reviewKey, value: null }) })
    return () => { on = false }
  }, [api, reviewWanted, reviewKey, scope, certType, programs])
  /** The design versions the organizer approved in the preview. Sent with every run: the server refuses any other. */
  const [approved, setApproved] = useState<string[]>([])

  function changeQuery(patch: Partial<EligibilityQuery>) {
    if (patch.scope) setScope(patch.scope)
    if (patch.type) setCertType(patch.type)
    if (patch.programs !== undefined) setPrograms(patch.programs)
    setChosen(new Set()); setPicker(null)
  }
  const [asking, setAsking] = useState<PendingQuestion | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [picker, setPicker] = useState<null | 'selected' | 'single'>(null)
  /** People who would get a new certificate, a page at a time — never the whole roster. */
  const [people, setPeople] = useState<{ rows: ReviewRow[]; cursor: string | null } | null>(null)
  const [search, setSearch] = useState('')
  const [chosen, setChosen] = useState<Set<string>>(new Set())

  const [jobs, setJobs] = useState<SerializedCertificateJob[]>([])
  const running = useRef<Set<string>>(new Set())

  const refreshJobs = useCallback(() => api.listJobs().then(r => setJobs(r.jobs)).catch(() => {}), [api])
  useEffect(() => { refreshJobs() }, [refreshJobs])
  /** The event's running generation, read from the server: a reload or another tab finds it too. One runs at a time. */
  const activeJob = jobs.find(j => j.status === 'pending' || j.status === 'processing') ?? null

  // RD-CERT-CAPACITY-UX-01 — certificate capacity, from the same stats endpoint the Overview reads.
  // undefined = loading · null = could not be read (unknown, never "available").
  const [capacity, setCapacity] = useState<CertificateCapacityStatus | null | undefined>(undefined)
  const [stats, setStats] = useState<CurrentCertificateStats | null | undefined>(undefined)
  const refreshCapacity = useCallback(
    () => api.getStats().then(r => { setCapacity(r.certificateCapacity ?? null); setStats(r.current ?? null) }).catch(() => { setCapacity(null); setStats(null) }),
    [api],
  )
  useEffect(() => { void refreshCapacity() }, [refreshCapacity])
  const gate = certificateIssueGate(capacity)
  const blocked = gate.blocked || !defaults.enabled
  const guided: GuidedState = {
    gate, review, approved, hasTemplate: !!active, templateIssues: active ? templateIssues(active) : [], generated: stats?.generated ?? null,
  }
  const blocker = templates === undefined ? { step: 'template' as const, message: 'Loading…' } : generationBlocker(guided)
  const locked = blocked || !!blocker

  // Client-side driver: repeatedly call /process until the job is done.
  const drive = useCallback(async (jobId: string) => {
    if (running.current.has(jobId)) return
    running.current.add(jobId)
    let last: SerializedCertificateJob | null = null
    try {
      for (let i = 0; i < 100000; i++) {
        const { result, job } = await api.processJob(jobId)
        last = job
        setJobs(prev => prev.map(j => j.jobId === jobId ? job : j))
        if (result.done) break
        if (result.reason === 'stalled') break      // held: it is not resumed, and the panel says why
        if (i % 5 === 4) void refreshCapacity()   // the balance shown while it runs
        if (result.reason === 'busy') { await sleep(1500); continue }
        await sleep(300)
      }
    } catch { /* surfaced via job status on next refresh */ }
    finally {
      running.current.delete(jobId); setReviewed(null); void refreshCapacity(); void refreshJobs()
      if (last && last.status !== 'pending' && last.status !== 'processing') setNotice(jobFinishedText(last))
    }
  }, [api, refreshCapacity, refreshJobs])

  // A run found on the server (after a reload, or started in another tab) is followed here until it ends. Each job once
  // per visit; several tabs driving one job is safe (its lease answers "busy").
  const resumed = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!activeJob || resumed.current.has(activeJob.jobId)) return
    resumed.current.add(activeJob.jobId)
    void drive(activeJob.jobId)
  }, [activeJob, drive])

  /** The server answered that a run is already going: show it and follow it, never start another. */
  function inProgress(e: unknown): boolean {
    const body = e instanceof CertApiError ? e.body as { code?: string; job?: SerializedCertificateJob } | null : null
    if (body?.code !== GENERATION_IN_PROGRESS_CODE) return false
    const job = body.job
    setConfirming(null); setNotice(null); setErr(generationBusyMessage(job))
    if (job) setJobs(prev => [job, ...prev.filter(j => j.jobId !== job.jobId)])
    void refreshJobs()
    return true
  }

  /** Shows a refusal: as a question when the organizer can answer it, otherwise as an error. */
  function refused(e: unknown, bulk: boolean, fallback: string, again: (accept: GenerationAcceptance) => Promise<void>) {
    if (inProgress(e)) return
    const question = e instanceof CertApiError ? generationQuestion(e.body, bulk) : null
    if (e instanceof CertApiError && (e.body as { code?: string } | null)?.code === DESIGN_NOT_APPROVED_CODE) {
      setApproved([]); setReviewed(null); setStep('approve')
    }
    if (question) setAsking({ question, go: () => again(question.accept) })
    else setErr(e instanceof Error ? e.message : fallback)
    void refreshCapacity()   // RD-CERT-JOB-CAPACITY-01 — a 402 refusal re-reads the gate
  }

  async function createJob(scope: CertificateJobScope, registrationIds?: string[], accepted: GenerationAcceptance = {}) {
    setBusy(true); setErr(null); setNotice(null)
    try {
      const { job } = await api.createJob({ scope, certificateType: certType, registrationIds: registrationIds ?? null, applyPrograms: programs, approvedVersionIds: approved, ...accepted })
      setJobs(prev => [job, ...prev])
      setPicker(null); setChosen(new Set())
      void drive(job.jobId)
      setNotice(`Job started for "${scope.replace('_', ' ')}" attendees.`)
    } catch (e) {
      refused(e, true, 'Failed to start job', accept => createJob(scope, registrationIds, { ...accepted, ...accept }))
    } finally { setBusy(false) }
  }

  async function issueSingle(registrationId: string, accepted: GenerationAcceptance = {}) {
    setBusy(true); setErr(null); setNotice(null)
    try {
      const r = await api.issue(registrationId, certType, { applyPrograms: programs, approvedVersionIds: approved, ...accepted })
      setNotice(r.created ? 'Certificate generated. It has not been sent.'
        : r.certificate.status === 'revoked' ? 'This attendee’s certificate is revoked. It was left as it is and no credit was used.'
        : 'This attendee already has this certificate. No credit was used.')
      if (r.created) { void refreshCapacity(); setReviewed(null); setPeople(null) }
      setPicker(null); setChosen(new Set())
    } catch (e) {
      refused(e, false, 'Failed to issue certificate', accept => issueSingle(registrationId, { ...accepted, ...accept }))
    } finally { setBusy(false) }
  }

  // Every generate control asks first. Opening or cancelling the dialog starts nothing; confirming runs the
  // existing flow above exactly once (claimSubmission), and its result or error is shown as before.
  const [confirming, setConfirming] = useState<GenerationRequest | null>(null)
  /** The server's count for the open confirmation. undefined = counting · null = could not be counted. */
  const [quote, setQuote] = useState<GenerationQuote | null | undefined>(undefined)
  const submitted = useRef<GenerationRequest | null>(null)
  const quoted = useRef<GenerationRequest | null>(null)

  function askToGenerate(request: GenerationRequest) {
    // Switched off: the note above the buttons explains it; nothing opens (the server refuses as well).
    if (!defaults.enabled) return
    if (activeJob) { setErr(generationBusyMessage(activeJob)); return }
    setConfirming(request); setQuote(undefined); quoted.current = request
    const ids = request.kind === 'single' ? [request.registrationId] : request.kind === 'selected' ? request.registrationIds : null
    api.quoteJob({ scope: request.kind, certificateType: certType, registrationIds: ids, applyPrograms: programs, approvedVersionIds: approved })
      .then(r => { if (quoted.current === request) setQuote(r.quote) })
      .catch(e => { if (quoted.current === request && !inProgress(e)) setQuote(null) })
  }

  async function confirmGeneration(request: GenerationRequest, accept: GenerationAcceptance = {}) {
    if (!claimSubmission(submitted, request)) return
    if (request.kind === 'single')        await issueSingle(request.registrationId, accept)
    else if (request.kind === 'selected') await createJob('selected', request.registrationIds, accept)
    else                                  await createJob(request.kind, undefined, accept)
    setConfirming(null)
  }

  /** Moves between steps. Reads at most; generates and sends nothing. */
  function goTo(next: GuidedStep) {
    setStep(next); setErr(null); setNotice(null)
  }

  function askForChosen() {
    const ids = [...chosen]
    askToGenerate(picker === 'single'
      ? { kind: 'single', registrationId: ids[0], attendeeName: people?.rows.find(a => a.registrationId === ids[0])?.name ?? 'Selected attendee' }
      : { kind: 'selected', registrationIds: ids })
  }

  function openPicker(mode: 'selected' | 'single') {
    setPicker(mode); setErr(null); setSearch('')
    if (mode === 'single') setChosen(new Set())   // a selection made in the Participants step is kept for "Selected"
    setPeople(null)
    void loadPeople(null)
  }

  async function loadPeople(cursor: string | null) {
    try {
      const r = await api.listEligibility(query, 'eligible', cursor)
      setPeople(prev => ({ rows: [...(cursor ? prev?.rows ?? [] : []), ...r.rows], cursor: r.nextCursor }))
    } catch (e) { setErr(e instanceof Error ? e.message : 'The participants could not be loaded.') }
  }

  const toggle = (id: string) => setChosen(prev => { const n = new Set(prev); if (!n.delete(id)) n.add(id); return n })
  /** One line per registration: a team's members are generated together. */
  const pickable = [...new Map((people?.rows ?? []).map(r => [r.registrationId, r])).values()]
    .filter(r => !search.trim() || `${r.name} ${r.ticketCode}`.toLowerCase().includes(search.trim().toLowerCase()))
  const teamSize = (id: string) => people?.rows.filter(r => r.registrationId === id).length ?? 1

  async function cancelJob(jobId: string) {
    try { await api.cancelJob(jobId); await refreshJobs() } catch { /* ignore */ }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-border bg-card p-4 sm:p-6">
        <Stepper step={step} state={guided} onStep={goTo} />
        <div className="mt-6">
          {step === 'allowance' && <AllowanceStep capacity={capacity} message={gate.message} href={gate.href} />}
          {step === 'template' && (
            <TemplateStep api={api} eventId={eventId} templates={templates}
              onChanged={() => { setReviewed(null); api.getTemplates().then(r => setTemplates(r.templates)).catch(() => setTemplates(null)) }} />
          )}
          {step === 'participants' && (
            <ParticipantsStep api={api} query={query} review={review} onQuery={changeQuery} onRetry={() => setReviewed(null)} chosen={chosen} onToggle={toggle} />
          )}
          {step === 'approve' && <ApproveStep api={api} review={review} approved={approved} onApprove={setApproved} onRetry={() => setReviewed(null)} />}

          {step === 'generate' && (
            <section>
              <StepHeading title="Generate certificates">
                {CERTIFICATE_TYPE_LABELS[certType]} certificates{programs && review?.hasPrograms ? ', or the type a matching program sets' : ''}. You are asked to confirm before anything starts. Nothing is sent: delivery is the next step.
              </StepHeading>
              {!defaults.enabled && <div className="mb-4" data-testid="certificates-disabled-note"><Note tone="warning">{CERTIFICATES_SWITCHED_OFF_MESSAGE}</Note></div>}
              {defaults.enabled && blocker && (
                <div className="mb-4" data-testid="certificate-capacity-gate">
                  <Note tone={blocked ? 'warning' : 'info'}>
                    {blocker.message}{' '}
                    {gate.blocked && gate.href
                      ? <a href={gate.href} className="font-semibold text-primary underline underline-offset-2">{LICENSE_SERVICES_CTA}</a>
                      : blocker.message !== 'Loading…' && <button type="button" className="font-semibold text-primary underline underline-offset-2" onClick={() => goTo(blocker.step)}>Go to {GUIDED_STEPS.find(s => s.id === blocker.step)!.label}</button>}
                  </Note>
                </div>
              )}
              {!blocker && review && (
                <p className="mb-4 text-[13.5px] leading-relaxed text-foreground">
                  <strong className="font-semibold">{review.summary.exact ? '' : 'About '}{(review.summary.groups.eligible ?? 0).toLocaleString('en-IN')}</strong> new,{' '}
                  {(review.summary.groups.already_issued ?? 0).toLocaleString('en-IN')} already issued.
                  {capacity && <> {capacity.available.toLocaleString('en-IN')} credit{capacity.available === 1 ? '' : 's'} available{capacity.available < (review.summary.groups.eligible ?? 0) ? ', so only that many can be generated now; the rest can follow when you buy more' : ''}.</>}
                </p>
              )}
              {!blocker && !activeJob && review?.summary.exact && !(review.summary.groups.eligible ?? 0) && (
                <div className="mb-4" data-testid="generation-nothing-new">
                  <Note>Everyone here already has this certificate. There are no new certificates to generate, and no credits will be used.</Note>
                </div>
              )}
              {activeJob && (
                <div className="mb-4 space-y-3" data-testid="generation-running">
                  <Note tone={activeJob.stalled ? 'warning' : 'info'}>{generationBusyMessage(activeJob)}</Note>
                  <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-lg border border-border bg-muted/30 p-3 text-[13px] sm:grid-cols-4">
                    {runningJobRows(activeJob, capacity === undefined ? undefined : capacity?.available ?? null).map(([label, value]) => (
                      <div key={label} className="min-w-0">
                        <dt className="text-[12px] text-muted-foreground">{label}</dt>
                        <dd className="font-semibold tabular-nums text-foreground">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
              <div className="grid gap-2 sm:flex sm:flex-wrap">
                <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-3')} disabled={busy || locked || !!activeJob} onClick={() => askToGenerate({ kind: 'all' })}><Users className="size-3.5" /> All confirmed</button>
                <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-3')} disabled={busy || locked || !!activeJob} onClick={() => askToGenerate({ kind: 'checked_in' })}><UserCheck className="size-3.5" /> Checked-in</button>
                <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-3')} disabled={busy || locked || !!activeJob} onClick={() => openPicker('selected')}><ListChecks className="size-3.5" /> Selected…</button>
                <button type="button" className={cn(btnGhost, 'min-h-11 sm:min-h-9 sm:px-3')} disabled={busy || locked || !!activeJob} onClick={() => openPicker('single')}><User className="size-3.5" /> Single…</button>
              </div>

              {/* Attendee picker */}
              {picker && (
                <div className="mt-5 border-t border-border pt-4">
                  <div className="mb-3 flex items-center justify-between">
                    <h4 className="text-[14px] font-semibold text-foreground">{picker === 'single' ? 'Pick an attendee' : 'Select attendees'}</h4>
                    <IconButton type="button" aria-label="Close" onClick={() => setPicker(null)}><X className="size-4" /></IconButton>
                  </div>
                  {!people ? <Loader2 className="size-5 animate-spin text-muted-foreground" /> : (
                    <>
                      <input className={cn(inputCls, 'mb-2 sm:max-w-xs')} aria-label="Search the loaded names" placeholder="Search name or ticket code" value={search} onChange={e => setSearch(e.target.value)} />
                      {pickable.length === 0 && <p className="py-2 text-[13px] text-muted-foreground">{people.cursor ? 'No match in the names loaded so far.' : 'Nobody here needs a new certificate.'}</p>}
                      <div className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                        {pickable.map(a => (
                          <label key={a.registrationId} className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted/30">
                            <input
                              type={picker === 'single' ? 'radio' : 'checkbox'} name="attendee"
                              checked={chosen.has(a.registrationId)}
                              onChange={() => (picker === 'single' ? setChosen(new Set([a.registrationId])) : toggle(a.registrationId))}
                            />
                            <span className="min-w-0 flex-1 break-words text-[13px] text-foreground">{a.name}{teamSize(a.registrationId) > 1 && <span className="text-muted-foreground"> and {teamSize(a.registrationId) - 1} more in the team</span>}</span>
                            <span className="shrink-0 text-[12px] text-muted-foreground">{a.ticketCode}</span>
                          </label>
                        ))}
                      </div>
                      <div className="mt-3 flex flex-wrap items-center gap-3">
                        <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-9')} disabled={busy || locked || !!activeJob || chosen.size === 0} onClick={askForChosen}>
                          {busy ? <Loader2 className="size-4 animate-spin" /> : null}
                          {picker === 'single' ? 'Generate certificate' : `Generate for ${chosen.size} selected`}
                        </button>
                        {people.cursor && <button type="button" className={btnGhost} onClick={() => void loadPeople(people.cursor)}>Load more</button>}
                      </div>
                    </>
                  )}
                </div>
              )}
            </section>
          )}

          {step === 'deliver' && <DeliverStep api={api} onRecipients={() => onNav('recipients')} />}
        </div>

        {notice && <p role="status" className="mt-4 text-[13px] text-emerald-700">{notice}</p>}
        {err && <div role="alert" className="mt-4"><ErrorBox message={err} /></div>}
        <StepNav step={step} onStep={goTo} />
      </div>

      {confirming && (
        <GenerateConfirmDialog
          request={confirming} certificateType={certType} templateName={templateName} programs={programs && !!review?.hasPrograms} quote={quote} purchaseHref={gate.href ?? capacity?.manageHref ?? null} processing={busy}
          onCancel={() => { quoted.current = null; setConfirming(null) }} onConfirm={accept => void confirmGeneration(confirming, accept)}
        />
      )}

      {/* A refusal the organizer can answer: nothing has started, and Cancel keeps it that way. */}
      {asking && (
        <Dialog
          open onClose={() => setAsking(null)} title={asking.question.title}
          footer={
            <div className="flex w-full flex-col-reverse gap-2 sm:w-auto sm:flex-row">
              <button type="button" className={`${btnGhost} min-h-11 sm:min-h-9 sm:px-4`} onClick={() => setAsking(null)}>Cancel</button>
              <button type="button" className={`${btnPrimary} min-h-11 sm:min-h-9`} onClick={() => { const { go } = asking; setAsking(null); void go() }}>{asking.question.confirmLabel}</button>
            </div>
          }
        >
          <p className="text-[13.5px] leading-relaxed text-muted-foreground">{asking.question.message}</p>
        </Dialog>
      )}

      {/* Jobs monitor — where runs are followed, retried and resumed. */}
      {(step === 'generate' || jobs.some(j => j.status === 'pending' || j.status === 'processing')) && <div>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-[14px] font-semibold text-foreground">Bulk Jobs</h3>
          <button type="button" className={btnGhost} onClick={refreshJobs}><RefreshCw className="size-3.5" /> Refresh</button>
        </div>
        {jobs.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-[13px] text-muted-foreground">No bulk jobs yet.</p>
        ) : (
          <div className="space-y-2">
            {jobs.map(j => {
              const pct = j.counts.total ? Math.round((j.counts.processed / j.counts.total) * 100) : 0
              const active = j.status === 'pending' || j.status === 'processing'
              const outcome = certificateJobOutcome(j)
              const failures = j.failures ?? []
              const unlisted = (j.results?.failed ?? 0) - failures.length
              return (
                <div key={j.jobId} className="rounded-xl border border-border bg-card p-4">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <Badge tone={outcome.tone}>{outcome.label}</Badge>
                      <span className="text-[13px] text-foreground">{CERTIFICATE_TYPE_LABELS[j.certificateType]}{j.programs && !j.assignmentFilter ? ' + programs' : ''}</span>
                      <span className="text-[13px] text-muted-foreground capitalize">{j.scope.replace('_', ' ')}</span>
                      {j.templateName && <span className="text-[12px] text-muted-foreground">{j.templateName}{j.templateVersion ? ` · design version ${j.templateVersion}` : ''}</span>}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {active && <button type="button" className={btnGhost} onClick={() => drive(j.jobId)}><Play className="size-3.5" /> Process</button>}
                      {active && <button type="button" className={cn(btnGhost, 'text-red-600 hover:bg-red-50')} onClick={() => cancelJob(j.jobId)}><Ban className="size-3.5" /> Cancel</button>}
                    </div>
                  </div>
                  <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground">
                    <span>Processed {j.counts.processed}/{j.counts.total}</span>
                    {j.results
                      ? outcome.lines.map(l => <span key={l.label} className={LINE_TONE[l.tone]}>{l.label} <strong className="font-semibold">{l.count.toLocaleString('en-IN')}</strong></span>)
                      : <><span className="text-emerald-600">✓ {j.counts.succeeded}</span><span className="text-red-600">✗ {j.counts.failed}</span></>}
                  </div>
                  {outcome.credits && <p className="mt-1 text-[12px] text-muted-foreground">{outcome.credits}</p>}
                  {failures.length > 0 && (
                    <details className="mt-2 text-[12px]">
                      <summary className="cursor-pointer font-medium text-foreground">Why some failed</summary>
                      <ul className="mt-1.5 max-h-48 space-y-1 overflow-y-auto text-muted-foreground">
                        {failures.map((f, i) => <li key={`${f.registrationId}-${i}`}><span className="font-medium text-foreground">{f.name}</span> — {f.reason}</li>)}
                        {unlisted > 0 && <li>and {unlisted.toLocaleString('en-IN')} more</li>}
                      </ul>
                    </details>
                  )}
                  {j.error && (
                    <p className="mt-1 text-[12px] text-red-600">
                      {j.error}
                      {/* RD-CERT-JOB-CAPACITY-01 — a job that ran out of capacity says how to continue:
                          buy more, then run it again (existing certificates are reused, not re-created). */}
                      {j.error === CERTIFICATE_CAPACITY_REQUIRED && gate.href && (
                        <>{' '}<a href={gate.href} className="font-semibold text-primary underline underline-offset-2">{LICENSE_SERVICES_CTA}</a></>
                      )}
                    </p>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>}
    </div>
  )
}
