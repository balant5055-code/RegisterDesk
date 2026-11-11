'use client'

// P2.3 · WS4-B step 5 — the Super Admin FINANCIAL RESOLUTION panel of one payment dispute, mounted in the Exception Inbox
// dispute drawer (ExceptionInbox.tsx · DisputeDrawer). It is the ONLY place in the UI that sends a financial dispute request,
// and only to POST /api/admin/disputes/[id]/loss (finalize_loss_summary · resume_pending_loss · confirm_full_loss ·
// confirm_partial_loss — WS4-C, with its own server figure: the proportional share, not the full net).
//
// It decides nothing: eligibility, blockers, the expected reversal net, the processing phase and the recovery parameters come
// from GET /api/admin/disputes/[id]/loss (read-only), and every POST is re-proven by the server (it may still refuse). The
// request lifecycle (one request id per attempt, the exact allowed payload, a safe retry of the SAME request, a new id after
// any change) is the pure disputeLossPanelModel. No polling, no timers, no automatic retry: after a success the view is read
// ONCE again; the Refresh button reads it on demand.

import { useCallback, useEffect, useState } from 'react'
import { getAuth } from 'firebase/auth'
import { ErrorBanner, StatusPill } from '@/components/admin'
import { fullINR, istTime } from '@/components/admin/finance-operations/MetricTile'
import type { DisputeLossView } from '@/lib/disputes/disputeLossView'
import {
  ACTION_COPY, PHASE_COPY, REASON_MAX, amountToType, attemptFromForm, attemptFromRecovery, attemptMatchesForm, emptyForm,
  formMissing, interpretPost, isFinancialAction, payloadOf, expectedFor, type LossActionKey, type LossAttempt, type LossForm, type PostOutcome,
  RESOLUTION_BASIS_COPY, emptyResolutionForm, reservationAmountToType, resolutionMissing, resolutionPayload, type ResolutionForm,
} from '@/components/admin/finance-operations/disputeLossPanelModel'

type Res<T> = { status: number; body: (T & Record<string, unknown>) | null }
async function request<T>(url: string, body?: Record<string, unknown>): Promise<Res<T>> {
  try {
    const user = getAuth().currentUser
    const res = await fetch(url, { method: body ? 'POST' : 'GET', cache: 'no-store', headers: { authorization: `Bearer ${user ? await user.getIdToken() : ''}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: res.status, body: await res.json().catch(() => null) as (T & Record<string, unknown>) | null }
  } catch { return { status: 0, body: null } }
}
const newRequestId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().replace(/-/g, '') : `${Date.now()}${Math.random().toString(36).slice(2)}`).slice(0, 40)

const ORDER: LossActionKey[] = ['confirm_partial_loss', 'confirm_full_loss', 'resume_pending_loss', 'finalize_loss_summary']
const MONO = 'break-all font-mono text-[11.5px]'
const money = (v: number | null | undefined) => (typeof v === 'number' ? fullINR(v) : '—')
const when = (v: string | null | undefined) => (v ? istTime(v) : '—')
const yesNo = (v: boolean | null | undefined) => (v === true ? 'yes' : v === false ? 'no' : '—')

function Facts({ rows }: { rows: Array<[string, React.ReactNode]> }) {
  return (
    <dl className="grid grid-cols-1 gap-x-3 gap-y-0.5 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] sm:gap-y-1">
      {rows.map(([k, v]) => <div key={k} className="contents"><dt className="pt-1 text-muted-foreground sm:pt-0">{k}</dt><dd className="min-w-0 break-words text-foreground">{v}</dd></div>)}
    </dl>
  )
}

export default function DisputeLossPanel({ disputeId, onRefreshDrawer }: { disputeId: string; onRefreshDrawer?: () => void }) {
  const url = `/api/admin/disputes/${encodeURIComponent(disputeId)}/loss`
  const [view, setView] = useState<{ status: 'loading' } | { status: 'error'; error: string } | { status: 'ok'; v: DisputeLossView }>({ status: 'loading' })
  const [form, setForm] = useState<LossForm | null>(null)
  const [attempt, setAttempt] = useState<LossAttempt | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [typedRecovery, setTypedRecovery] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcome, setOutcome] = useState<PostOutcome | null>(null)
  /** the request id whose POST was interrupted — only THAT attempt is offered as "Retry the same request" */
  const [interruptedId, setInterruptedId] = useState<string | null>(null)

  // ONE read per tick: on open, on Refresh, and once after a success — no polling, no timer
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let alive = true
    void request<{ view: DisputeLossView }>(url).then(r => {
      if (alive) setView(r.status === 200 && r.body?.view ? { status: 'ok', v: r.body.view } : { status: 'error', error: typeof r.body?.error === 'string' ? r.body.error : r.status ? `HTTP ${r.status}` : 'Network error' })
    })
    return () => { alive = false }
  }, [url, tick])
  const load = useCallback(() => { setView({ status: 'loading' }); setTick(t => t + 1) }, [])

  const v = view.status === 'ok' ? view.v : null
  const expected = v?.amounts?.expectedReversalNetPaise ?? null
  // WS4-C — each action's OWN server figure (a partial confirmation reverses the proportional share, not the full net)
  const expectedOf = (k: LossActionKey) => expectedFor(v, k)
  const partial = v?.amounts?.partial ?? null

  // a form attempt that no longer describes the form EXACTLY is discarded at the edit: the next review opens a NEW request id
  const changeForm = (f: LossForm) => {
    setForm(f)
    setAttempt(a => (a && a.source === 'form' && !attemptMatchesForm(a, f, expectedOf(f.action)) ? null : a))
  }

  const refresh = () => { load(); onRefreshDrawer?.() }
  const startForm = (action: LossActionKey) => { setForm(emptyForm(action)); setAttempt(null); setReviewing(false); setOutcome(null); setTypedRecovery('') }
  const cancel = () => { setForm(null); setAttempt(null); setReviewing(false); setTypedRecovery('') }
  const openReview = () => {
    if (!form) return
    // ONE request id per attempt: reused only while the form is unchanged (a safe retry of the same request); a NEW attempt
    // starts clean (the previous attempt's outcome no longer describes it)
    if (!attemptMatchesForm(attempt, form, expectedOf(form.action))) { setAttempt(attemptFromForm(form, expectedOf(form.action), newRequestId())); setOutcome(null) }
    setReviewing(true)
  }
  const openRecovery = () => {
    if (!v?.recovery || !v.recovery.available) return
    setForm(null); setOutcome(null); setTypedRecovery('')
    const r = attemptFromRecovery(v.recovery)
    setAttempt(r); setInterruptedId(null); setReviewing(true)                     // the interrupted request, re-sent unchanged ("Continue request")
  }
  const submit = async () => {
    if (!attempt || busy) return
    setBusy(true); setOutcome(null)
    const r = await request<Record<string, unknown>>(url, payloadOf(attempt))
    const o = interpretPost(r.status, r.body)
    setOutcome(o); setBusy(false)
    if (o.kind === 'interrupted') { setInterruptedId(attempt.requestId); return }   // keep the SAME attempt: "Retry the same request"
    setInterruptedId(null); setAttempt(null); setReviewing(false)                // 200 / 409 are final for this request id
    if (o.kind === 'success') { setForm(null); setTypedRecovery(''); load() }        // ONE read of the view after a success
  }

  // the review step (rendered inside the active action card, or in the processing section for a recovery) and the outcome
  const renderOutcome = () => outcome && (
    <div role={outcome.kind === 'success' ? 'status' : 'alert'} className={outcome.kind === 'success' ? 'rounded-lg border border-emerald-300/60 bg-emerald-50 px-3 py-2 text-emerald-900 dark:border-emerald-700/50 dark:bg-emerald-900/20 dark:text-emerald-200' : 'rounded-lg border border-rose-300/60 bg-rose-50 px-3 py-2 text-rose-900 dark:border-rose-700/50 dark:bg-rose-900/20 dark:text-rose-200'}>
      <p>{outcome.text}{outcome.kind === 'refused' && outcome.code ? ` (${outcome.code})` : ''}</p>
      {outcome.kind === 'refused' && outcome.blockers.length > 0 && <ul className="ml-4 list-disc">{outcome.blockers.map(b => <li key={b.code}>{b.label}</li>)}</ul>}
      {outcome.kind === 'interrupted' && <p className="text-[11.5px]">The same request (…{attempt?.requestId.slice(-6) ?? '—'}) is kept: retrying it resumes safely and never reverses twice.</p>}
    </div>
  )
  const renderReview = () => (reviewing && attempt && v ? (
    <section aria-label="Confirm the request" role="alertdialog" className="space-y-2 rounded-xl border-2 border-rose-300 bg-rose-50/60 p-3 dark:border-rose-800/60 dark:bg-rose-950/20">
      <h4 className="font-semibold text-foreground">{attempt.source === 'recovery' ? 'Continue the interrupted request' : `Review: ${ACTION_COPY[attempt.action].title}`}</h4>
      <Facts rows={[
        ['Action', attempt.action], ['Dispute', <span key="d" className={MONO}>{disputeId}</span>],
        ['Organizer', <span key="o" className={MONO}>{v.identity?.organizerUid ?? '—'}</span>], ['Settlement row', <span key="p" className={MONO}>{v.identity?.ptxId ?? '—'}</span>],
        ...(isFinancialAction(attempt.action) ? [['Organizer reversal', <strong key="a" className="tabular-nums">{money(attempt.expectedReversalNetPaise)}</strong>] as [string, React.ReactNode]] : []),
        ['Reason', attempt.reason], ...(attempt.evidenceUrl ? [['Evidence', <span key="u" className={MONO}>{attempt.evidenceUrl}</span>] as [string, React.ReactNode]] : []),
        ['Request', <span key="r" className={MONO}>…{attempt.requestId.slice(-6)}</span>],
      ]} />
      {attempt.action === 'confirm_partial_loss' && partial && (
        <p role="note" className="text-foreground">Partial loss: the organizer&apos;s revenue wallet is debited by their share only ({money(attempt.expectedReversalNetPaise)}){partial.shortfallPaise ? `; ${money(partial.shortfallPaise)} of it would become a clawback` : ''}. The settlement row stays completed; the platform fee share ({money(partial.feeSharePaise)}) is recorded for information only. No further dispute loss can be applied to this settlement afterwards.</p>
      )}
      {isFinancialAction(attempt.action)
        ? <p role="note" className="font-medium text-rose-800 dark:text-rose-200">This can reverse the organizer&apos;s settlement and debit their revenue wallet. It cannot be undone from here.</p>
        : <p role="note" className="text-foreground">Metadata only: the loss summary is recorded from the ledger. No money moves.</p>}
      {attempt.source === 'recovery' && attempt.expectedReversalNetPaise !== null && (
        <label className="block">
          <span className="text-foreground">Type the reversal amount exactly as shown: <span className="font-mono">{amountToType(attempt.expectedReversalNetPaise)}</span></span>
          <input value={typedRecovery} onChange={e => setTypedRecovery(e.target.value)} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 font-mono text-[12.5px] text-foreground" />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button"
          disabled={busy || (attempt.source === 'recovery' && (attempt.expectedReversalNetPaise === null || typedRecovery.trim() !== amountToType(attempt.expectedReversalNetPaise)))}
          onClick={() => void submit()}
          className="inline-flex min-h-[36px] items-center rounded-lg bg-rose-700 px-3 font-semibold text-white hover:bg-rose-800 disabled:opacity-60">{busy ? 'Submitting…' : attempt.requestId === interruptedId ? 'Retry the same request' : attempt.source === 'recovery' ? 'Continue request' : ACTION_COPY[attempt.action].button}</button>
        <button type="button" disabled={busy} onClick={() => setReviewing(false)} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">Back</button>
      </div>
      {renderOutcome()}
    </section>
  ) : null)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold text-foreground">Financial resolution</h3>
          {v && <StatusPill tone={PHASE_COPY[v.processing.phase]?.tone ?? 'neutral'}>{PHASE_COPY[v.processing.phase]?.title ?? v.processing.phase}</StatusPill>}
        </div>
        <button type="button" onClick={refresh} disabled={busy || view.status === 'loading'} className="inline-flex min-h-[32px] items-center rounded-lg border border-border px-2.5 text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-60">Refresh</button>
      </div>
      <p className="text-muted-foreground">The server decides what is available and re-checks everything when you submit. Gateway evidence below is what the signature-verified webhook recorded — it is not independently verified; your Dashboard attestation is separate.</p>

      {view.status === 'loading' && <div className="h-32 animate-pulse rounded-xl bg-muted" aria-label="Loading the financial view" />}
      {view.status === 'error' && <ErrorBanner>The financial view could not be read ({view.error}). No action is offered.</ErrorBanner>}
      {v && v.evaluation === 'unavailable' && <ErrorBanner>The financial view could not be evaluated safely. Every action is disabled — refresh, and investigate if it persists.</ErrorBanner>}

      {v && v.evaluation === 'complete' && (
        <>
          <section aria-label="Loss evidence" className="space-y-2 rounded-xl border border-border p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="text-muted-foreground">Organizer reversal (server figure)</span>
              <span className="text-[20px] font-semibold tabular-nums text-foreground">{money(expected)}</span>
            </div>
            <p className="text-[11.5px] text-muted-foreground">Debited from the organizer&apos;s revenue wallet by the canonical reversal; any shortfall becomes a clawback. The platform fee is never part of it.</p>
            <Facts rows={[
              ['Dispute', `${v.dispute?.status ?? '—'}${v.dispute?.outcome ? ` · outcome ${v.dispute.outcome}` : ''} · review ${v.dispute?.reviewOpen ? 'open' : 'closed'}`],
              ['Review reasons', v.dispute?.reviewReasons.length ? <span className={MONO}>{v.dispute.reviewReasons.join(', ')}</span> : 'none'],
              ['Signed LOST', v.evidence?.lost ? <>{money(v.evidence.lost.amountPaise)}{v.evidence.lost.amountDeductedPaise !== null ? ` · deducted ${money(v.evidence.lost.amountDeductedPaise)}` : ' · deducted —'} · status {v.evidence.lost.entityStatus ?? '—'} · {when(v.evidence.lost.at)} <span className="text-amber-800 dark:text-amber-300">(gateway-reported, recorded by the signed webhook)</span></> : 'none recorded'],
              ['LOST deliveries', v.evidence ? `${v.evidence.lostDeliveryCount}${v.evidence.lostDeliveriesCapped ? '+ (capped)' : ''} · amounts ${v.evidence.lostDeliveriesAgree === null ? '—' : v.evidence.lostDeliveriesAgree ? 'agree' : 'DISAGREE'}` : '—'],
              ['WON evidence', v.evidence?.won ? <span className="text-rose-700 dark:text-rose-300">recorded {when(v.evidence.won.at)}</span> : 'none'],
              ['Disputed · lost', `${money(v.amounts?.disputedPaise)} · ${money(v.amounts?.lostAmountPaise)}`],
              ['Charged · remaining', `${money(v.amounts?.chargedPaise)} · ${money(v.amounts?.remainingChargePaise)}`],
              ['Settlement row', v.settlement ? (v.settlement.exists ? `${v.settlement.status ?? '—'} · release ${v.settlement.releaseStatus ?? '—'} · net ${money(v.settlement.netSettlementPaise)}` : 'missing') : '—'],
              ['Identity', v.identity?.consistent === null ? '—' : v.identity?.consistent ? 'records agree' : <span className="text-rose-700 dark:text-rose-300">records DISAGREE</span>],
              ['Loss recorded', v.loss?.recorded ? `debited ${v.loss.recorded.debitKnown === false ? 'unknown' : money(v.loss.recorded.debitedPaise)} · insolvent ${yesNo(v.loss.recorded.insolvent)}${v.loss.recorded.source ? ` · ${v.loss.recorded.source}` : ''}${v.loss.recorded.finalization?.mode ? ` · ${v.loss.recorded.finalization.mode}` : ''}` : 'none'],
              ...(v.loss?.reconstructed ? [['Ledger reconstruction', `debit ${v.loss.reconstructed.debitKnown ? money(v.loss.reconstructed.debitedPaise) : 'unknown'} · ${v.loss.reconstructed.evidence}`] as [string, React.ReactNode]] : []),
              ['Clawback', v.clawback?.exists ? `${v.clawback.reason ?? '—'} · ${v.clawback.status ?? '—'} · outstanding ${money(v.clawback.outstandingPaise)}` : 'none'],
              // WS4-C — the partial loss: server figures only (the share is the organizer's; the fee share is information only)
              ...(partial ? [
                ['Partial loss', `${partial.applied ? 'applied' : 'not applied'} · share ${money(partial.expectedReversalNetPaise)}${partial.completesGross ? ' (completes the charge — the exact remaining net)' : ''}`] as [string, React.ReactNode],
                ['Partial · cap', `net ${money(partial.netPaise)} · already reversed ${money(partial.priorReversedNetPaise)} · left ${money(partial.remainingNetBeforePaise)}`] as [string, React.ReactNode],
                ['Platform fee share', <span key="f">{money(partial.feeSharePaise)} <span className="text-muted-foreground">(information only — never debited from the organizer)</span></span>] as [string, React.ReactNode],
                ['Organizer wallet', partial.walletAvailablePaise === null ? '—' : `available ${money(partial.walletAvailablePaise)}${partial.shortfallPaise ? ` · shortfall ${money(partial.shortfallPaise)} would become a clawback` : ''}`] as [string, React.ReactNode],
                ['Partial-loss state', partial.existingDisputeIds.length ? <span className={MONO}>recorded for {partial.existingDisputeIds.join(', ')}</span> : 'none on this settlement'] as [string, React.ReactNode],
              ] : []),
              ...(v.loss?.recorded?.kind === 'partial' && v.loss.recorded.partial ? [['Partial loss recorded', `lost ${money(v.loss.recorded.partial.lossGrossPaise)} · organizer share ${money(v.loss.recorded.partial.reversalNetPaise)} · fee share ${money(v.loss.recorded.partial.feeSharePaise)}`] as [string, React.ReactNode]] : []),
              ...(v.clawback?.partial?.exists ? [['Partial-loss clawback', `${v.clawback.partial.reason ?? '—'} · ${v.clawback.partial.status ?? '—'} · outstanding ${money(v.clawback.partial.outstandingPaise)}`] as [string, React.ReactNode]] : []),
            ]} />
            <details>
              <summary className="cursor-pointer text-[12px] font-medium text-primary">Delivery history ({v.evidence?.deliveries.length ?? 0}{v.evidence?.deliveriesCapped ? ', latest only' : ''})</summary>
              <ol className="mt-1 space-y-0.5 border-l border-border pl-3 text-[11.5px]">
                {(v.evidence?.deliveries ?? []).map(x => <li key={x.key}><span className="text-foreground">{x.eventType ?? '—'}</span> <span className="text-muted-foreground">{when(x.processedAt)} · {x.entityStatus ?? '—'} · {money(x.amountPaise)}{x.amountDeductedPaise !== null ? ` · deducted ${money(x.amountDeductedPaise)}` : ''} · {x.effect ?? '—'} · {x.statusBefore ?? '—'} → {x.statusAfter ?? '—'}</span></li>)}
              </ol>
            </details>
          </section>

          {v.amounts && (v.amounts.reservation || v.amounts.refundableGross) && (
            <ReservationSection disputeId={disputeId} url={url} v={v} onDone={refresh} />
          )}

          {v.processing.phase !== 'idle' && (
            <section aria-label="Processing state" className="space-y-1.5 rounded-xl border border-border p-3">
              <p className="font-medium text-foreground">{PHASE_COPY[v.processing.phase]?.title}</p>
              <p className="text-muted-foreground">{PHASE_COPY[v.processing.phase]?.text}</p>
              <p className="text-[11.5px] text-muted-foreground">
                {v.processing.action ?? '—'} · generation {v.processing.generation ?? '—'} · request …{v.processing.requestIdTail ?? '—'}
                {v.processing.leaseExpiresAtMs !== null ? ` · lease ${v.processing.leaseExpired ? 'expired' : 'until'} ${when(new Date(v.processing.leaseExpiresAtMs).toISOString())}` : ''}
                {v.processing.takeoverAllowed ? ` · a new request may take over${v.processing.takeoverBookkeepingOnly ? ' (bookkeeping only)' : ''}` : ''}
              </p>
              {v.recovery?.available && (
                <button type="button" disabled={busy} onClick={openRecovery} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">Continue the interrupted request</button>
              )}
              {attempt?.source === 'recovery' && renderReview()}
              {v.recovery && !v.recovery.available && <p className="text-[11.5px] text-amber-800 dark:text-amber-300">The interrupted request cannot be continued from here ({v.recovery.why.replace(/_/g, ' ')}).</p>}
            </section>
          )}

          <section aria-label="Available actions" className="space-y-2">
            {ORDER.map(key => {
              const a = v.actions[key]
              const recommended = v.recommended === key
              return (
                <article key={key} aria-label={ACTION_COPY[key].title} className="space-y-1.5 rounded-xl border border-border p-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <h4 className="font-medium text-foreground">{ACTION_COPY[key].title}</h4>
                    <StatusPill tone={a.eligible ? 'success' : 'neutral'}>{a.eligible ? 'Available' : 'Not available'}</StatusPill>
                    {recommended && <StatusPill tone="info">Recommended</StatusPill>}
                    {a.eligible && a.takeover && <StatusPill tone="warning">{a.bookkeepingOnly ? 'Takeover · bookkeeping only' : 'Takeover of an expired request'}</StatusPill>}
                  </div>
                  <p className="text-muted-foreground">{ACTION_COPY[key].effect}</p>
                  {!a.eligible && a.blockers.length > 0 && <ul className="ml-4 list-disc text-muted-foreground">{a.blockers.map(b => <li key={b.code}>{b.label}</li>)}</ul>}
                  {a.eligible && a.setAsideBlockers.length > 0 && <p className="text-[11.5px] text-muted-foreground">The reversal already committed — recovery only ({a.setAsideBlockers.map(b => b.code).join(', ')}).</p>}
                  {a.eligible && form?.action !== key && <button type="button" disabled={busy || reviewing} onClick={() => startForm(key)} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">{ACTION_COPY[key].button}…</button>}
                  {a.eligible && form?.action === key && (
                    <ActionForm form={form} expected={expectedOf(key)} busy={busy} reviewing={reviewing} onChange={changeForm} onReview={openReview} onCancel={cancel} />
                  )}
                  {attempt?.source === 'form' && attempt.action === key && renderReview()}
                </article>
              )
            })}
          </section>

          {outcome && !(reviewing && attempt) && renderOutcome()}

          {v.confirmation && (
            <section aria-label="Confirmation" className="space-y-1 rounded-xl border border-border p-3">
              <h4 className="font-medium text-foreground">Confirmation record</h4>
              {v.confirmation.adminConfirmation && <Facts rows={[
                ['Confirmed', `${when(v.confirmation.adminConfirmation.confirmedAt)} · ${v.confirmation.adminConfirmation.adminUid ?? '—'} · generation ${v.confirmation.adminConfirmation.generation ?? '—'}`],
                ['Outcome', v.confirmation.adminConfirmation.outcome ?? '—'], ['Reason', v.confirmation.adminConfirmation.reason ?? '—'],
                ['Signed LOST deliveries', <span key="k" className={MONO}>{v.confirmation.adminConfirmation.lostDeliveryKeys.join(', ') || '—'}</span>],
              ]} />}
              {v.confirmation.reviewResolution && <p className="text-muted-foreground">Review {v.confirmation.reviewResolution.reviewClosed ? 'closed' : 'left OPEN'} · resolved {v.confirmation.reviewResolution.resolvedReasons.join(', ') || '—'}{v.confirmation.reviewResolution.unresolvedReasons.length ? ` · still unresolved: ${v.confirmation.reviewResolution.unresolvedReasons.join(', ')}` : ''}</p>}
            </section>
          )}

          <section aria-label="Audit history" className="space-y-1">
            <h4 className="font-medium text-foreground">Audit history{v.historyCapped ? ' (latest 30)' : ''}</h4>
            {v.history.length === 0 ? <p className="text-muted-foreground">No audit record yet.</p> : (
              <ol className="space-y-0.5 text-[11.5px]">
                {v.history.map((h, i) => <li key={`${h.action}${h.at}${i}`}><span className="text-foreground">{h.action ?? '—'}</span> <span className="text-muted-foreground">{when(h.at)} · {h.adminUid ?? '—'}{h.outcome ? ` · ${h.outcome}` : ''}{h.generation !== null ? ` · gen ${h.generation}` : ''}{h.superseded ? ' · superseded' : ''}{h.reason ? ` · ${h.reason}` : ''}</span></li>)}
              </ol>
            )}
          </section>
        </>
      )}
    </div>
  )
}

function ActionForm({ form, expected, busy, reviewing, onChange, onReview, onCancel }: { form: LossForm; expected: number | null; busy: boolean; reviewing: boolean; onChange: (f: LossForm) => void; onReview: () => void; onCancel: () => void }) {
  const financial = isFinancialAction(form.action)
  const missing = formMissing(form, expected)
  const set = (p: Partial<LossForm>) => onChange({ ...form, ...p })
  const locked = busy || reviewing
  return (
    <div className="space-y-2 border-t border-border pt-2">
      <label className="block">
        <span className="text-foreground">Reason (3–{REASON_MAX} characters)</span>
        <textarea value={form.reason} onChange={e => set({ reason: e.target.value })} maxLength={REASON_MAX} rows={3} disabled={locked} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
      </label>
      {financial && (
        <>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={form.dashboardVerified} onChange={e => set({ dashboardVerified: e.target.checked })} disabled={locked} className="mt-0.5" />
            <span className="text-foreground">I checked this dispute in the Razorpay Dashboard and it shows this loss (my attestation — separate from the webhook evidence).</span>
          </label>
          <label className="block">
            <span className="text-foreground">Evidence link (optional, https)</span>
            <input value={form.evidenceUrl} onChange={e => set({ evidenceUrl: e.target.value })} maxLength={500} disabled={locked} placeholder="https://dashboard.razorpay.com/…" className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
          </label>
          <label className="block">
            <span className="text-foreground">Type the organizer reversal exactly as shown: <span className="font-mono">{expected !== null ? amountToType(expected) : '—'}</span></span>
            <input value={form.typedAmount} onChange={e => set({ typedAmount: e.target.value })} disabled={locked} inputMode="decimal" className="mt-1 w-full rounded-lg border border-border bg-background p-2 font-mono text-[12.5px] text-foreground" />
          </label>
        </>
      )}
      {missing.length > 0 && <ul className="ml-4 list-disc text-[11.5px] text-muted-foreground">{missing.map(m => <li key={m}>{m}</li>)}</ul>}
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={locked || missing.length > 0} onClick={onReview} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">Review…</button>
        <button type="button" disabled={busy} onClick={onCancel} className="inline-flex min-h-[36px] items-center rounded-lg px-3 font-medium text-muted-foreground hover:bg-muted disabled:opacity-60">Cancel</button>
      </div>
    </div>
  )
}

// ─── WS4-H (H1) — the chargeback REFUND reservation of this dispute and its Super Admin resolution ──────────────────────────
// Server figures only. A resolution never moves money and never changes the dispute's outcome; the server re-proves the basis.
function ReservationSection({ disputeId, url, v, onDone }: { disputeId: string; url: string; v: DisputeLossView; onDone: () => void }) {
  const r = v.amounts?.reservation ?? null
  const g = v.amounts?.refundableGross ?? null
  const [form, setForm] = useState<ResolutionForm | null>(null)
  const [requestId, setRequestId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [out, setOut] = useState<PostOutcome | null>(null)
  const active = !!r && (r.state === 'pending' || r.state === 'full_pending' || r.state === 'ambiguous')
  const set = (p: Partial<ResolutionForm>) => { setForm(f => (f ? { ...f, ...p } : f)); setRequestId(null) }      // any edit ⇒ a NEW request id
  const missing = form && r ? resolutionMissing(form, disputeId, r) : []
  const submit = async () => {
    if (!form || !r || busy || missing.length) return
    const id = requestId ?? newRequestId()
    setRequestId(id); setBusy(true); setOut(null)
    const res = await request<Record<string, unknown>>(url, resolutionPayload(form, disputeId, id, r))
    const o = interpretPost(res.status, res.body)
    setOut(o); setBusy(false)
    if (o.kind === 'success') { setForm(null); setRequestId(null); onDone() }
    else if (o.kind !== 'interrupted') setRequestId(null)                                        // 409 / 400 are final for that id
  }
  const label = (x: string | null | undefined) => (x ? x.replace(/_/g, ' ') : '—')
  const reservationText = r
    ? [r.state ?? '—', r.amountPaise !== null ? money(r.amountPaise) : null, r.reason ? label(r.reason) : null, r.recordedAt ? when(r.recordedAt) : null].filter(Boolean).join(' · ')
    : 'none'
  const refundable: React.ReactNode = !g ? '—'
    : g.blocked ? <span className="text-rose-700 dark:text-rose-300">blocked — ambiguous chargeback evidence</span>
      : g.fullPending ? <span className="text-rose-700 dark:text-rose-300">nothing — a full chargeback is pending</span>
        : money(g.remainingPaise) + ' (confirmed chargebacks ' + money(g.confirmedPaise) + ' · pending ' + money(g.pendingPaise) + ')'
  return (
    <section aria-label="Chargeback refund reservation" className="space-y-2 rounded-xl border border-border p-3">
      <h4 className="font-medium text-foreground">Chargeback refund reservation</h4>
      <Facts rows={[
        ['This dispute', reservationText],
        ...(r?.resolution ? [['Resolved', label(r.resolution.basis) + ' · ' + (r.resolution.by ?? '—') + ' · ' + when(r.resolution.at)] as [string, React.ReactNode]] : []),
        ['Payment refundable', refundable],
      ]} />
      <p className="text-[11.5px] text-muted-foreground">A reservation stops attendee refunds of gross the gateway already took back. Resolving it never debits or credits anyone and never changes the dispute&apos;s outcome.</p>
      {active && !form && <button type="button" onClick={() => { setForm(emptyResolutionForm()); setOut(null) }} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted">Resolve this reservation…</button>}
      {active && form && r && (
        <div className="space-y-2 border-t border-border pt-2">
          <label className="block"><span className="text-foreground">Basis</span>
            <select value={form.basis} onChange={e => set({ basis: e.target.value as ResolutionForm['basis'] })} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground">
              {(Object.keys(RESOLUTION_BASIS_COPY) as Array<ResolutionForm['basis']>).map(k => <option key={k} value={k}>{RESOLUTION_BASIS_COPY[k].title}</option>)}
            </select>
            <span className="mt-1 block text-[11.5px] text-muted-foreground">{RESOLUTION_BASIS_COPY[form.basis].needs}</span>
          </label>
          <label className="block"><span className="text-foreground">Reason (3–{REASON_MAX} characters)</span>
            <textarea value={form.reason} onChange={e => set({ reason: e.target.value })} maxLength={REASON_MAX} rows={2} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
          </label>
          <label className="block"><span className="text-foreground">Evidence link (https)</span>
            <input value={form.evidenceUrl} onChange={e => set({ evidenceUrl: e.target.value })} maxLength={500} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
          </label>
          <label className="block"><span className="text-foreground">Written justification</span>
            <textarea value={form.justification} onChange={e => set({ justification: e.target.value })} maxLength={1000} rows={2} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 text-[12.5px] text-foreground" />
          </label>
          <label className="flex items-start gap-2"><input type="checkbox" checked={form.dashboardVerified} onChange={e => set({ dashboardVerified: e.target.checked })} disabled={busy} className="mt-0.5" />
            <span className="text-foreground">I checked this dispute in the Razorpay Dashboard and it supports this basis.</span>
          </label>
          <label className="block"><span className="text-foreground">Type the dispute id: <span className="font-mono">{disputeId}</span></span>
            <input value={form.typedDisputeId} onChange={e => set({ typedDisputeId: e.target.value })} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 font-mono text-[12.5px] text-foreground" />
          </label>
          <label className="block"><span className="text-foreground">Type the reserved amount exactly as shown: <span className="font-mono">{reservationAmountToType(r)}</span></span>
            <input value={form.typedAmount} onChange={e => set({ typedAmount: e.target.value })} disabled={busy} className="mt-1 w-full rounded-lg border border-border bg-background p-2 font-mono text-[12.5px] text-foreground" />
          </label>
          {missing.length > 0 && <ul className="ml-4 list-disc text-[11.5px] text-muted-foreground">{missing.map(m => <li key={m}>{m}</li>)}</ul>}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy || missing.length > 0} onClick={() => void submit()} className="inline-flex min-h-[36px] items-center rounded-lg bg-rose-700 px-3 font-semibold text-white hover:bg-rose-800 disabled:opacity-60">{busy ? 'Submitting…' : requestId ? 'Retry the same request' : 'Resolve reservation'}</button>
            <button type="button" disabled={busy} onClick={() => { setForm(null); setRequestId(null) }} className="inline-flex min-h-[36px] items-center rounded-lg border border-border px-3 font-medium text-foreground hover:bg-muted disabled:opacity-60">Cancel</button>
          </div>
        </div>
      )}
      {out && (
        <div role={out.kind === 'success' ? 'status' : 'alert'} className="text-[12px]">
          <p className={out.kind === 'success' ? 'text-emerald-800 dark:text-emerald-200' : 'text-rose-800 dark:text-rose-200'}>{out.kind === 'success' ? 'Reservation resolved. No money moved.' : out.text}</p>
          {out.kind === 'refused' && out.blockers.length > 0 && <ul className="ml-4 list-disc">{out.blockers.map(b => <li key={b.code}>{b.label}</li>)}</ul>}
        </div>
      )}
    </section>
  )
}
