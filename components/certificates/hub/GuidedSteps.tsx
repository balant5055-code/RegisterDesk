'use client'

// The steps of the guided certificate flow (IssueBulkPanel). Presentational: each shows what it is given and asks the
// panel to move or to change a choice. None of them generates, emails or messages anything.

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, ArrowLeft, ArrowRight, Check, ExternalLink, Info, Loader2, PenSquare, RefreshCw } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { CERTIFICATE_TYPES, CERTIFICATE_TYPE_LABELS } from '@/lib/certificates/constants'
import { isReviewGroup, type ReviewGroup } from '@/lib/certificates/eligibility'
import { designsApproved, GUIDED_STEPS, PREVIEW_NAMES, reviewGroupsShown, stepStatus, type GuidedState, type GuidedStep } from '@/lib/certificates/guidedWorkflow'
import { analyzeCertificateLayout } from '@/lib/certificates/qualityCheck'
import { CERTIFICATE_REQUEST_OPEN_MESSAGE } from '@/lib/licensing/certificatePurchaseRules'
import { LICENSE_SERVICES_CTA } from '@/lib/communications/capacity'
import type { CertificateType, SerializedCertificateTemplateDoc } from '@/lib/certificates/types'
import type { CertificateCapacityStatus } from '@/app/api/organizer/events/[eventId]/certificates/stats/route'
import type { EligibilityDesign, EligibilitySummaryResponse } from '@/app/api/organizer/events/[eventId]/certificates/eligibility/route'
import type { ReviewRow } from '@/lib/certificates/review'
import { ActivateTemplateDialog } from './LifecycleDialogs'
import { DeliverDialog } from './DeliverDialog'
import { DeliveryChannels } from './DeliveryChannels'
import { DeliverySummaryView } from './DeliverySummary'
import { Badge, ErrorBox, FieldLabel, btnGhost, btnPrimary, selectCls } from './ui'
import { designNotApproved, type CertApi, type EligibilityQuery } from './api'

const num = (n: number) => n.toLocaleString('en-IN')

// ─── Progress ────────────────────────────────────────────────────────────────

export function Stepper({ step, state, onStep }: { step: GuidedStep; state: GuidedState; onStep: (s: GuidedStep) => void }) {
  const at = GUIDED_STEPS.findIndex(s => s.id === step)
  return (
    <nav aria-label="Certificate steps">
      <p className="mb-2 text-[12px] font-medium text-muted-foreground sm:hidden">Step {at + 1} of {GUIDED_STEPS.length}: {GUIDED_STEPS[at].label}</p>
      <ol className="flex gap-1.5 sm:gap-2">
        {GUIDED_STEPS.map((s, i) => {
          const status = stepStatus(s.id, state)
          const here = s.id === step
          return (
            <li key={s.id} className="min-w-0 flex-1">
              <button
                type="button" onClick={() => onStep(s.id)} aria-current={here ? 'step' : undefined}
                aria-label={`${i + 1}. ${s.label}${status === 'done' ? ', done' : status === 'attention' ? ', needs attention' : ''}`}
                className="group flex w-full flex-col gap-2 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <span className={cn('h-1 w-full rounded-full', here ? 'bg-primary' : status === 'done' ? 'bg-primary/40' : status === 'attention' ? 'bg-amber-400' : 'bg-muted')} />
                <span className="flex items-center gap-1.5 max-sm:justify-center">
                  <span className={cn(
                    'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                    here ? 'bg-primary text-white' : status === 'done' ? 'bg-primary/10 text-primary' : status === 'attention' ? 'bg-amber-100 text-amber-800' : 'bg-muted text-muted-foreground',
                  )}>
                    {status === 'done' && !here ? <Check className="size-3" aria-hidden /> : status === 'attention' && !here ? '!' : i + 1}
                  </span>
                  <span className={cn('hidden truncate text-[12.5px] font-medium sm:block', here ? 'text-foreground' : 'text-muted-foreground group-hover:text-foreground')}>{s.label}</span>
                </span>
              </button>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}

export function StepNav({ step, onStep }: { step: GuidedStep; onStep: (s: GuidedStep) => void }) {
  const i = GUIDED_STEPS.findIndex(s => s.id === step)
  const back = GUIDED_STEPS[i - 1], next = GUIDED_STEPS[i + 1]
  return (
    <div className="mt-6 flex items-center justify-between gap-3 border-t border-border pt-4">
      {back ? <button type="button" className={cn(btnGhost, 'min-h-10 px-3')} onClick={() => onStep(back.id)}><ArrowLeft className="size-3.5" aria-hidden /> Back</button> : <span />}
      {next && <button type="button" className={cn(btnPrimary, 'min-h-10')} onClick={() => onStep(next.id)}>{next.label} <ArrowRight className="size-3.5" aria-hidden /></button>}
    </div>
  )
}

export function StepHeading({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="mb-4">
      <h3 className="text-[15px] font-semibold text-foreground">{title}</h3>
      {children && <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{children}</p>}
    </div>
  )
}

export function Note({ tone = 'info', children }: { tone?: 'info' | 'warning'; children: React.ReactNode }) {
  const Icon = tone === 'warning' ? AlertTriangle : Info
  return (
    <div role={tone === 'warning' ? 'alert' : 'status'} className={cn('flex items-start gap-2 rounded-lg px-3 py-2.5 text-[13px] leading-relaxed', tone === 'warning' ? 'bg-amber-50 text-amber-900' : 'bg-primary/5 text-foreground')}>
      <Icon className="mt-0.5 size-4 shrink-0" aria-hidden /><div className="min-w-0">{children}</div>
    </div>
  )
}

/** A row of figures without boxes around each one. */
function Figures({ items }: { items: { label: string; value: string; hint?: string }[] }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:flex sm:flex-wrap sm:gap-x-10">
      {items.map(f => (
        <div key={f.label}>
          <dt className="text-[12.5px] text-muted-foreground">{f.label}</dt>
          <dd className="mt-0.5 text-[22px] font-semibold leading-tight tabular-nums text-foreground">{f.value}</dd>
          {f.hint && <dd className="text-[12px] text-muted-foreground">{f.hint}</dd>}
        </div>
      ))}
    </dl>
  )
}

// ─── 1 · Allowance ───────────────────────────────────────────────────────────

export function AllowanceStep({ capacity, message, href }: { capacity: CertificateCapacityStatus | null | undefined; message: string | null; href: string | null }) {
  return (
    <section>
      <StepHeading title="Certificate allowance">Each new certificate uses one credit. Reissuing a corrected certificate is free.</StepHeading>
      {capacity === undefined ? <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading" /> : capacity && (
        <Figures items={[
          { label: 'Available', value: num(capacity.available) },
          { label: 'Purchased', value: num(capacity.purchased) },
          { label: 'Used', value: num(capacity.used) },
          ...(capacity.refunded ? [{ label: 'Refunded', value: num(capacity.refunded) }] : []),
          ...(capacity.carriedOut ? [{ label: 'Moved to another event', value: num(capacity.carriedOut) }] : []),
        ]} />
      )}
      <div className="mt-4 space-y-2">
        {capacity === null && <Note tone="warning">{message}</Note>}
        {capacity && capacity.state !== 'available' && <Note tone="warning">{message}</Note>}
        {capacity?.purchasePaused === 'request_open' && capacity.state === 'available' && <Note tone="warning">{CERTIFICATE_REQUEST_OPEN_MESSAGE}</Note>}
        {capacity?.purchasePending && <Note>A purchase of certificates for this event was started but is not complete. Its credits appear here once the payment is confirmed.</Note>}
        {capacity?.canPurchase === false && !capacity.purchasePaused && capacity.state === 'available' && <Note>More certificates can’t be bought for this event in its current status. The ones left can still be used.</Note>}
      </div>
      {href && <a href={href} className="mt-4 inline-flex items-center gap-1 text-[13px] font-semibold text-primary underline-offset-2 hover:underline">{LICENSE_SERVICES_CTA} <ArrowRight className="size-3.5" aria-hidden /></a>}
    </section>
  )
}

// ─── 2 · Template ────────────────────────────────────────────────────────────

/** What would stop this design from being used, as far as the browser can tell. The server checks again, files included. */
export function templateIssues(t: SerializedCertificateTemplateDoc): string[] {
  if (!t.layout?.elements?.length) return ['Open the builder and place at least the participant name.']
  return analyzeCertificateLayout(t.layout).filter(i => i.severity === 'error').map(i => `${i.problem} ${i.fix}`)
}

export function TemplateStep({ api, eventId, templates, onChanged }: {
  api: CertApi; eventId: string; templates: SerializedCertificateTemplateDoc[] | null | undefined; onChanged: () => void
}) {
  const [activating, setActivating] = useState<SerializedCertificateTemplateDoc | null>(null)
  return (
    <section>
      <StepHeading title="Choose the design">
        New certificates use the active template. Editing a template never changes certificates already issued: they keep the design they were issued with.
      </StepHeading>
      {templates === undefined ? <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading" />
        : templates === null ? <ErrorBox message="The templates could not be loaded. Refresh the page to try again." />
        : templates.length === 0 ? <Note>No templates yet. Upload a PDF, PNG or JPG in the Templates tab, then design it in the builder.</Note>
        : (
          <ul className="divide-y divide-border border-y border-border">
            {[...templates].sort((a, b) => Number(b.isActive) - Number(a.isActive)).map(t => {
              const issues = templateIssues(t)
              return (
                <li key={t.templateId} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-words text-[14px] font-medium text-foreground">{t.name}</span>
                      {t.isActive && <Badge tone="blue">Active</Badge>}
                      {issues.length ? <Badge tone="amber">Needs fixing</Badge> : <Badge tone="green">Ready</Badge>}
                    </div>
                    {issues.length > 0 && <p className="mt-1 text-[12.5px] text-muted-foreground">{issues[0]}</p>}
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Link href={`/dashboard/events/${eventId}/certificates/builder/${t.templateId}`} className={cn(btnGhost, 'min-h-9')}><PenSquare className="size-3.5" aria-hidden /> Open builder</Link>
                    {!t.isActive && <button type="button" className={cn(btnGhost, 'min-h-9')} onClick={() => setActivating(t)}>Use this design</button>}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      {activating && (
        <ActivateTemplateDialog
          name={activating.name} onClose={() => setActivating(null)}
          onConfirm={() => api.patchTemplate(activating.templateId, { isActive: true }).then(() => { setActivating(null); onChanged() })}
        />
      )}
    </section>
  )
}

// ─── 3 · Participants ────────────────────────────────────────────────────────

export function ParticipantsStep({ api, query, review, onQuery, onRetry, chosen, onToggle }: {
  api: CertApi
  query: EligibilityQuery
  review: EligibilitySummaryResponse | null | undefined
  onQuery: (patch: Partial<EligibilityQuery>) => void
  onRetry: () => void
  chosen: ReadonlySet<string>
  onToggle: (registrationId: string) => void
}) {
  const [group, setGroup] = useState<ReviewGroup | null>(null)
  const about = review && !review.summary.exact
  return (
    <section>
      <StepHeading title="Who gets a certificate">Nothing is generated here. Check who is included, and why others are not.</StepHeading>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <FieldLabel>Certificate type</FieldLabel>
          <select aria-label="Certificate type" className={cn(selectCls, 'h-10')} value={query.type} onChange={e => onQuery({ type: e.target.value as CertificateType })}>
            {CERTIFICATE_TYPES.map(t => <option key={t} value={t}>{CERTIFICATE_TYPE_LABELS[t]}</option>)}
          </select>
        </div>
        <div>
          <FieldLabel>Include</FieldLabel>
          <select aria-label="Include" className={cn(selectCls, 'h-10')} value={query.scope} onChange={e => onQuery({ scope: e.target.value as EligibilityQuery['scope'] })}>
            <option value="all">All confirmed participants</option>
            <option value="checked_in">Checked-in participants only</option>
          </select>
        </div>
      </div>
      {(review?.hasPrograms || !query.programs) && (
        <label className="mt-3 flex min-h-9 cursor-pointer items-start gap-2.5 text-[13px]">
          <input type="checkbox" className="mt-0.5" checked={query.programs} onChange={e => onQuery({ programs: e.target.checked })} />
          <span><span className="font-medium text-foreground">Use this event’s programs</span><span className="block text-muted-foreground">A matching program decides the template and the type. Turn off to give everyone the type above.</span></span>
        </label>
      )}

      <div className="mt-5">
        {review === undefined ? <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><Loader2 className="size-4 animate-spin" aria-hidden /> Checking participants…</p>
          : review === null ? (
            <div className="space-y-2"><ErrorBox message="The participants could not be checked. Only a published event has participants to check." /><button type="button" className={btnGhost} onClick={onRetry}><RefreshCw className="size-3.5" aria-hidden /> Try again</button></div>
          ) : (
            <>
              {review.blocked && <div className="mb-3"><Note tone="warning">{review.blocked}</Note></div>}
              {about && <p className="mb-2 text-[12.5px] text-muted-foreground">This is a large event, so the figures are counted rather than checked one by one. The run itself checks everyone.</p>}
              <ul className="divide-y divide-border border-y border-border">
                {reviewGroupsShown(review.summary.groups).map(g => (
                  <li key={g.id}>
                    <button type="button" aria-expanded={group === g.id} disabled={g.count === 0} onClick={() => setGroup(group === g.id ? null : g.id)}
                      className="flex min-h-12 w-full items-center justify-between gap-4 py-2.5 text-left hover:bg-muted/30 disabled:hover:bg-transparent">
                      <span className="min-w-0">
                        <span className={cn('block text-[13.5px] font-medium', g.id === 'eligible' ? 'text-primary' : 'text-foreground')}>{g.label}</span>
                        <span className="block text-[12.5px] text-muted-foreground">{g.hint}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-3">
                        <span className="text-[16px] font-semibold tabular-nums text-foreground">{about ? '~' : ''}{num(g.count)}</span>
                        {g.count > 0 && <span className="w-8 text-[12.5px] font-medium text-primary">{group === g.id ? 'Hide' : 'View'}</span>}
                      </span>
                    </button>
                    {group === g.id && <GroupList key={`${g.id}|${query.scope}|${query.type}|${query.programs}`} api={api} query={query} group={g.id} chosen={chosen} onToggle={onToggle} />}
                  </li>
                ))}
              </ul>
              {!!review.summary.holdOtherType && (
                <div className="mt-3"><Note>{num(review.summary.holdOtherType)} of them already {review.summary.holdOtherType === 1 ? 'holds' : 'hold'} a certificate of another type. They would get a second one; you are asked to confirm before that happens.</Note></div>
              )}
              {chosen.size > 0 && <p className="mt-3 text-[13px] text-foreground">{num(chosen.size)} selected. Use “Selected…” in the Generate step to generate only for them.</p>}
            </>
          )}
      </div>
    </section>
  )
}

function GroupList({ api, query, group, chosen, onToggle }: {
  api: CertApi; query: EligibilityQuery; group: ReviewGroup; chosen: ReadonlySet<string>; onToggle: (id: string) => void
}) {
  const [rows, setRows] = useState<ReviewRow[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(true)
  const [err, setErr] = useState<string | null>(null)
  const load = (after: string | null) => api.listEligibility(query, isReviewGroup(group) ? group : null, after)
    .then(r => { setRows(prev => (after ? [...prev, ...r.rows] : r.rows)); setCursor(r.nextCursor) })
    .catch(e => setErr(e instanceof Error ? e.message : 'The list could not be loaded.'))
    .finally(() => setBusy(false))
  const first = useRef(false)
  useEffect(() => {
    if (first.current) return
    first.current = true
    void load(null)
  })
  return (
    <div className="pb-3">
      {err && <ErrorBox message={err} />}
      <ul className="max-h-80 overflow-y-auto rounded-lg bg-muted/30 text-[13px]">
        {rows.map(r => {
          const label = (
            <span className="min-w-0 flex-1">
              <span className="block break-words font-medium text-foreground">{r.name || 'No name'}</span>
              <span className="block truncate text-[12px] text-muted-foreground">
                {[r.ticketCode, r.passName, r.program && `${r.program} → ${CERTIFICATE_TYPE_LABELS[r.certificateType]}`,
                  r.otherTypes.length && `already has ${r.otherTypes.map(t => CERTIFICATE_TYPE_LABELS[t]).join(', ')}`].filter(Boolean).join(' · ')}
              </span>
            </span>
          )
          return (
            <li key={r.memberId ?? r.registrationId}>
              {group === 'eligible'
                ? <label className="flex min-h-11 cursor-pointer items-center gap-3 px-3 py-1.5 hover:bg-muted/50"><input type="checkbox" checked={chosen.has(r.registrationId)} onChange={() => onToggle(r.registrationId)} />{label}</label>
                : <div className="flex min-h-11 items-center px-3 py-1.5">{label}</div>}
            </li>
          )
        })}
        {!busy && !err && rows.length === 0 && <li className="px-3 py-3 text-muted-foreground">{cursor ? 'None in this part of the list.' : 'Nobody here.'}</li>}
      </ul>
      {(busy || cursor) && (
        <button type="button" className={cn(btnGhost, 'mt-2')} disabled={busy} onClick={() => { setBusy(true); setErr(null); void load(cursor) }}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden />} {busy ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  )
}

// ─── 4 · Preview & approve ───────────────────────────────────────────────────

/** `replacing` — the same step for a design replacement: only the listed version is shown, and a newer one is loaded first. */
export function ApproveStep({ api, review, approved, replacing = false, onApprove, onRetry }: {
  api: CertApi; review: Pick<EligibilitySummaryResponse, 'designs'> | null | undefined; approved: readonly string[]; replacing?: boolean
  onApprove: (versionIds: string[]) => void; onRetry: () => void
}) {
  const [designId, setDesignId] = useState<string | null>(null)
  const [sample, setSample] = useState<string>(PREVIEW_NAMES[0].name)
  const [seen, setSeen] = useState<readonly string[]>([])

  const heading = (
    <StepHeading title="Preview and approve">
      Made by the same renderer as the real certificates, with this event’s details and sample participant values. No certificate is made and no credit is used.
    </StepHeading>
  )
  if (review === undefined) return <section>{heading}<Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading" /></section>
  if (review === null) return <section>{heading}<ErrorBox message="The design could not be checked." /><button type="button" className={cn(btnGhost, 'mt-2')} onClick={onRetry}>Try again</button></section>

  const designs = [...new Map(review.designs.map(d => [d.versionId, d])).values()]
  if (designs.length === 0) return <section>{heading}<Note tone="warning">There is no active template yet. Choose one in the Template step.</Note></section>
  const shown = designs.find(d => d.versionId === designId) ?? designs[0]
  const typesOf = (d: EligibilityDesign) => [...new Set(review.designs.filter(x => x.versionId === d.versionId).map(x => CERTIFICATE_TYPE_LABELS[x.certificateType]))].join(', ')
  const done = designsApproved(review.designs, approved)
  const unseen = designs.filter(d => !seen.includes(d.versionId) && !approved.includes(d.versionId))
  const broken = designs.some(d => d.issues.length)

  return (
    <section>
      {heading}
      {designs.length > 1 && (
        <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Design">
          {designs.map(d => (
            <button key={d.versionId} type="button" aria-pressed={d === shown} onClick={() => setDesignId(d.versionId)}
              className={cn('min-h-9 rounded-lg border px-3 py-1.5 text-left text-[13px]', d === shown ? 'border-primary bg-primary/5 text-primary' : 'border-border text-foreground hover:bg-muted/50')}>
              {d.name}{(seen.includes(d.versionId) || approved.includes(d.versionId)) && <Check className="ml-1.5 inline size-3.5" aria-label="Viewed" />}
            </button>
          ))}
        </div>
      )}
      <p className="text-[13.5px] text-foreground"><span className="font-medium">{shown.name}</span><span className="text-muted-foreground"> · version {shown.version} · {typesOf(shown)}</span></p>
      {shown.issues.length > 0 ? <div className="mt-3"><Note tone="warning">{shown.issues.join(' ')}</Note></div> : (
        <>
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Sample name">
            {PREVIEW_NAMES.map(n => (
              <button key={n.label} type="button" aria-pressed={sample === n.name} onClick={() => setSample(n.name)}
                className={cn('min-h-8 rounded-full px-3 text-[12.5px] font-medium', sample === n.name ? 'bg-primary text-white' : 'bg-muted text-muted-foreground hover:text-foreground')}>{n.label}</button>
            ))}
          </div>
          <PreviewFrame key={`${shown.versionId}|${sample}`} api={api} templateId={shown.templateId} name={sample} versionId={replacing ? shown.versionId : undefined} onStale={onRetry}
            onShown={() => setSeen(p => (p.includes(shown.versionId) ? p : [...p, shown.versionId]))} />
        </>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button type="button" className={cn(btnPrimary, 'min-h-10')} disabled={done || broken || unseen.length > 0} onClick={() => onApprove(designs.map(d => d.versionId))}>
          <Check className="size-4" aria-hidden /> {done ? 'Design approved' : designs.length > 1 ? `Approve ${designs.length} designs` : 'Approve this design'}
        </button>
        <p className="text-[12.5px] text-muted-foreground" role="status">
          {done ? `You can ${replacing ? 'replace' : 'generate'} now. If the design changes, you are asked to approve it again.`
            : broken ? 'Fix the design first.'
            : unseen.length && designs.length > 1 ? `Look at every design first: ${unseen.map(d => d.name).join(', ')}.` : ''}
        </p>
      </div>
    </section>
  )
}

function PreviewFrame({ api, templateId, name, versionId, onShown, onStale }: {
  api: CertApi; templateId: string; name: string; versionId?: string; onShown: () => void; onStale: () => void
}) {
  const [url, setUrl] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const tell = useRef({ onShown, onStale })
  useEffect(() => { tell.current = { onShown, onStale } })
  useEffect(() => {
    let live = true
    let made: string | null = null
    api.previewTemplateUrl(templateId, name, versionId)
      .then(u => { made = u; if (live) { setUrl(u); tell.current.onShown() } else URL.revokeObjectURL(u) })
      .catch(e => {
        if (!live) return
        if (designNotApproved(e)) tell.current.onStale()   // edited since it was listed: show the version there is now
        else setErr(e instanceof Error ? e.message : 'The preview could not be made.')
      })
    return () => { live = false; if (made) URL.revokeObjectURL(made) }
  }, [api, templateId, name, versionId])
  if (err) return <div className="mt-3"><ErrorBox message={err} /></div>
  return (
    <div className="mt-3">
      <div className="flex aspect-[1.414/1] w-full max-w-3xl items-center justify-center overflow-hidden rounded-xl border border-border bg-muted/30">
        {url ? <iframe src={`${url}#toolbar=0&view=Fit`} title={`Certificate preview for ${name}`} className="h-full w-full" /> : <Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Making the preview" />}
      </div>
      {url && <a href={url} target="_blank" rel="noopener" className="mt-2 inline-flex items-center gap-1 text-[12.5px] font-medium text-primary hover:underline">Open full size <ExternalLink className="size-3" aria-hidden /></a>}
    </div>
  )
}

// ─── 6 · Deliver & track ─────────────────────────────────────────────────────

const ALL_CERTIFICATES = { kind: 'all' } as const

export function DeliverStep({ api, onRecipients }: { api: CertApi; onRecipients: () => void }) {
  const [delivering, setDelivering] = useState(false)
  return (
    <section>
      <StepHeading title="Deliver and track">Making certificates does not send them. Nothing goes out until you review and confirm a delivery.</StepHeading>
      {/* CERT-P4 — email and WhatsApp together, from the recipients' own states: never "not sent" for someone a channel reached. */}
      <DeliverySummaryView api={api} />
      <div className="mt-5"><DeliveryChannels api={api} /></div>
      <div className="mt-5 flex flex-col gap-2 sm:flex-row">
        <button type="button" className={cn(btnPrimary, 'min-h-11 sm:min-h-10')} onClick={() => setDelivering(true)}>Deliver certificates</button>
        <button type="button" className={cn(btnGhost, 'min-h-11 px-4 sm:min-h-10')} onClick={onRecipients}>Review recipients <ArrowRight className="size-3.5" aria-hidden /></button>
      </div>
      {delivering && <DeliverDialog api={api} scope={ALL_CERTIFICATES} onClose={() => setDelivering(false)} onStarted={() => { setDelivering(false); onRecipients() }} />}
    </section>
  )
}
