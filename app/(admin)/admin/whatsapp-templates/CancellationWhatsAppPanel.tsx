'use client'

// Phase 5F.2 / 5F.3 / 5F.3.1 · the event-cancellation WhatsApp, platform level (Super Admin). Reads and writes ONLY
// through /api/admin/whatsapp-templates/event-cancellation, which decides everything on the server: "Verify with Meta"
// asks Meta (nothing is typed in), "Turn on" is refused without a valid verified approval, and no event is ever switched
// on from here — each organizer chooses for their own event. The cancellation EMAIL is always sent, whatever this says.
//
// 5F.3 — monitoring: the approval's freshness is decided by the SERVER (its time, its 24 h rule); the countdown here
// only ticks that server answer down between reloads and never decides anything. Counts come from the outbox.
// 5F.3.1 — exact status counts and the BOUNDED skip-reason breakdown are shown apart; a partial breakdown is marked
// next to its figures ("≥", "Partial"); "could not be read" is a state of its own, never zeros; loading has a
// placeholder; the verifier is shown by name.

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { BadgeCheck, Loader2, AlertTriangle, ShieldAlert, RefreshCw } from 'lucide-react'
import { useConfirm } from '@/components/ui/ConfirmDialog'
import { StatusPill, type PillTone } from '@/components/admin'
import { auth } from '@/lib/firebase/auth'
import { reasonFigure, OTHER_SKIP_EXPLANATION, type NoticeCounts, type WhatsAppNoticeCounts, type SkipBreakdownCoverage } from '@/lib/notifications/cancellationNoticeStatus'

type FreshnessState = 'fresh' | 'expiring' | 'expired' | 'invalid' | 'not_verified' | 'not_configured' | 'malformed' | 'unreadable'
interface PanelState {
  identity: { templateName: string; language: string; version: number }
  state: 'absent' | 'malformed' | 'ok' | 'unreadable'
  record: { enabled: boolean; approvalStatus: string; metaTemplateId: string; verifiedAt: string; verifiedBy: string; templateName: string; language: string; version: number }
  platformProblem: string | null
  approvalProblem: string | null
  metaConfigured?: boolean
  verifierName?: string | null
  freshness?: {
    state: FreshnessState; evaluatedAt: string; expiresAt: string | null; remainingMs: number
    lastVerifiedAt: string | null; lastVerifiedBy: string | null; sendingBlocked: boolean; problem: string | null
    requiredAction: 'none' | 'verify_with_meta' | 'enable_platform' | 'repair_configuration'
  }
  monitoring?: { email: NoticeCounts; whatsapp: WhatsAppNoticeCounts; capped: boolean; breakdown?: SkipBreakdownCoverage; generatedAt: string } | null
}

const FRESHNESS: Record<FreshnessState, { label: string; tone: PillTone }> = {
  fresh:          { label: 'Approval current',        tone: 'success' },
  expiring:       { label: 'Approval expiring soon',  tone: 'warning' },
  expired:        { label: 'Approval expired',        tone: 'danger' },
  invalid:        { label: 'Approval invalid',        tone: 'danger' },
  not_verified:   { label: 'Not verified',            tone: 'neutral' },
  not_configured: { label: 'Not configured',          tone: 'neutral' },
  malformed:      { label: 'Setting unreadable',      tone: 'danger' },
  unreadable:     { label: 'Setting unreadable',      tone: 'danger' },
}

async function call(init?: RequestInit): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  const u = auth.currentUser
  if (!u) throw new Error('Not authenticated')
  const res = await fetch('/api/admin/whatsapp-templates/event-cancellation', { ...init, cache: 'no-store', headers: { authorization: `Bearer ${await u.getIdToken()}`, 'content-type': 'application/json' } })
  return { ok: res.ok, body: await res.json().catch(() => ({})) as Record<string, unknown> }
}

const fmtWhen = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—')
function fmtLeft(ms: number): string {
  if (ms <= 0) return 'expired'
  const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000)
  return h > 0 ? `${h} h ${m} min left` : `${m} min left`
}
const n = (v: number) => v.toLocaleString('en-IN')

function Stat({ label, value, tone }: { label: string; value: string; tone?: 'warn' | 'bad'; }) {
  const nonZero = value !== '0'
  return (
    <div className="min-w-0 rounded-lg border border-border bg-background px-3 py-2">
      <p className="text-[11px] font-medium uppercase leading-tight tracking-wide text-muted-foreground [overflow-wrap:anywhere]">{label}</p>
      <p className={`mt-1 text-[15px] font-semibold tabular-nums ${tone === 'bad' && nonZero ? 'text-destructive' : tone === 'warn' && nonZero ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'}`}>{value}</p>
    </div>
  )
}

const SHELL = 'rounded-xl border border-border bg-card'

/**
 * F10 — the placeholder MIRRORS the loaded panel: the same sections, grids and breakpoints (identity grid, the action
 * row, 7 exact-count tiles, the reason heading, 4 reason tiles, the explanation line), so nothing below jumps when the
 * data arrives at any width.
 */
export function PanelSkeleton() {
  const bar = 'rounded bg-muted'
  const tile = <div className="rounded-lg border border-border bg-background px-3 py-2"><div className={`h-3 w-3/4 ${bar}`} /><div className={`mt-2 h-4 w-8 ${bar}`} /></div>
  return (
    // min-heights = the measured loaded panel (390 px ≈ 950–1000 px tall: labels and the explanation wrap; 1440 px ≈ 436 px)
    <section className={`${SHELL} flex min-h-[940px] flex-col sm:min-h-[480px] xl:min-h-[430px]`} aria-busy="true" aria-label="Loading event cancellation on WhatsApp">
      <div className="flex animate-pulse flex-wrap items-start justify-between gap-3 px-4 py-3 motion-reduce:animate-none">
        <div className="min-w-0 flex-1">
          <div className={`h-5 w-80 max-w-full ${bar}`} />
          <div className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => <div key={i} className="space-y-1 py-0.5"><div className={`h-3 w-20 ${bar}`} /><div className={`h-3.5 w-28 max-w-full ${bar}`} />{i === 4 && <div className={`h-3.5 w-24 ${bar}`} />}</div>)}
          </div>
        </div>
        <div className="flex shrink-0 gap-2"><div className={`h-8 w-32 ${bar}`} /><div className={`h-8 w-20 ${bar}`} /></div>
      </div>
      <div className="animate-pulse border-t border-border px-4 py-3 motion-reduce:animate-none">
        <div className="flex justify-between"><div className={`h-3.5 w-56 max-w-[60%] ${bar}`} /><div className={`h-3.5 w-28 ${bar}`} /></div>
        <div className={`mt-2 h-3 w-24 ${bar}`} />
        <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">{Array.from({ length: 7 }, (_, i) => <div key={i}>{tile}</div>)}</div>
        <div className={`mt-3 h-3 w-40 ${bar}`} />
        <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i}>{tile}</div>)}</div>
        <div className="mt-2 space-y-1.5"><div className={`h-3 w-full ${bar}`} /><div className={`h-3 w-3/4 ${bar}`} /></div>
      </div>
    </section>
  )
}

export function CancellationWhatsAppPanel() {
  const [s, setS] = useState<PanelState | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadedAt, setLoadedAt] = useState(0)
  const [nowMs, setNowMs] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const { prompt } = useConfirm()

  const load = useCallback(async () => {
    const r = await call().catch(() => null)
    if (r?.ok) { setS(r.body as unknown as PanelState); setLoadFailed(false); const t = Date.now(); setLoadedAt(t); setNowMs(t) }
    else setLoadFailed(true)
  }, [])
  useEffect(() => {
    const unsub = auth.onAuthStateChanged(u => { if (u) void load() })
    return unsub
  }, [load])
  // informational countdown between reloads (the server's answer is the authority)
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])

  if (!s && loadFailed) {
    return (
      <section className={`${SHELL} flex flex-wrap items-center justify-between gap-3 px-4 py-3`} role="status">
        <p className="flex items-center gap-2 text-[13px] text-muted-foreground"><ShieldAlert className="size-4 text-destructive" aria-hidden />Event cancellation on WhatsApp could not be loaded. Nothing is shown as zero — try again.</p>
        <button type="button" onClick={() => { setLoadFailed(false); void load() }} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold text-foreground hover:bg-muted"><RefreshCw className="size-3.5" aria-hidden />Try again</button>
      </section>
    )
  }
  if (!s) return <PanelSkeleton />

  // advisory only — the server refuses "Turn on" without a valid approval whatever this shows
  const approved = s.approvalProblem === null
  const run = async (action: 'verify' | 'enable' | 'disable') => {
    const reason = await prompt({
      title: action === 'verify' ? 'Verify the cancellation template with Meta?' : action === 'enable' ? 'Turn on cancellation WhatsApp?' : 'Turn off cancellation WhatsApp?',
      message: action === 'verify'
        ? `RegisterDesk asks Meta for ${s.identity.templateName} (${s.identity.language}) and records Meta’s answer. If Meta does not answer, nothing changes. Verifying never turns sending on. Give a reason for the audit log.`
        : action === 'enable'
          ? 'Organizers will be able to send a cancellation notice on WhatsApp for events where they turn it on. Each message uses one of the event’s prepaid WhatsApp messages. Give a reason for the audit log.'
          : 'No cancellation WhatsApp will be sent for any event, including messages already queued. Cancellation emails are not affected. Give a reason for the audit log.',
      confirmLabel: action === 'verify' ? 'Verify with Meta' : action === 'enable' ? 'Turn on' : 'Turn off', required: true, multiline: true, placeholder: 'Reason (5–500 characters)',
    })
    if (!reason) return
    setBusy(true); setMessage(null)
    const r = await call({ method: 'POST', body: JSON.stringify({ action, reason }) }).catch(() => null)
    setBusy(false)
    if (!r?.ok) { setMessage(String(r?.body.error ?? 'Nothing was changed.')); return }
    if (action === 'verify') setMessage(r.body.approved ? 'Meta confirms the template is approved.' : `Not approved: ${String(r.body.detail ?? 'see the record below')}`)
    await load()
  }

  const f = s.freshness
  const fs: FreshnessState = f?.state ?? (s.state === 'unreadable' ? 'unreadable' : 'not_configured')
  const left = f ? Math.max(0, f.remainingMs - (nowMs - loadedAt)) : 0
  const on = s.record.enabled && !s.platformProblem
  const blockedWhileOn = s.record.enabled && !!s.platformProblem
  const m = s.monitoring
  // F7 — who verified, readably: the name, "(you)" when it is the viewer, the full uid on hover (never cut short)
  const verifierUid = f?.lastVerifiedBy ?? null
  const isYou = !!verifierUid && auth.currentUser?.uid === verifierUid
  const verifier = verifierUid ? `${s.verifierName ?? 'Super Admin'}${isYou ? ' (you)' : ''}` : null
  return (
    <section className={SHELL} aria-labelledby="cancel-wa-heading">
      <div className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <p id="cancel-wa-heading" className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-foreground">
            <BadgeCheck className="size-4 text-primary" aria-hidden />Event cancellation on WhatsApp
            <StatusPill tone={on ? 'success' : blockedWhileOn ? 'danger' : 'neutral'}>{on ? 'Sending' : blockedWhileOn ? 'On — blocked' : 'Off'}</StatusPill>
            <StatusPill tone={FRESHNESS[fs].tone}>{FRESHNESS[fs].label}</StatusPill>
          </p>
          <dl className="mt-2 grid grid-cols-2 gap-x-6 gap-y-1 text-[12.5px] sm:grid-cols-3">
            <div><dt className="text-muted-foreground">Template</dt><dd className="font-mono text-foreground">{s.identity.templateName}</dd></div>
            <div><dt className="text-muted-foreground">Language · version</dt><dd className="text-foreground">{s.identity.language} · v{s.identity.version}</dd></div>
            <div><dt className="text-muted-foreground">Meta template id</dt><dd className="font-mono text-foreground">{s.record.metaTemplateId || '—'}</dd></div>
            <div><dt className="text-muted-foreground">Meta status</dt><dd className="text-foreground">{s.record.approvalStatus.replace(/_/g, ' ')}</dd></div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">Last verified</dt>
              <dd className="text-foreground">{fmtWhen(f?.lastVerifiedAt ?? null)}</dd>
              {verifier && <dd className="text-muted-foreground" title={`Verified by uid ${verifierUid}`}>by {verifier}</dd>}
            </div>
            <div><dt className="text-muted-foreground">Evidence valid until</dt><dd className="text-foreground tabular-nums">{f?.expiresAt && (fs === 'fresh' || fs === 'expiring') ? `${fmtWhen(f.expiresAt)} (${fmtLeft(left)})` : '—'}</dd></div>
          </dl>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {busy && <Loader2 className="size-4 animate-spin self-center text-muted-foreground" aria-hidden />}
          <button type="button" disabled={busy} onClick={() => run('verify')} className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold text-foreground hover:bg-muted disabled:opacity-60">Verify with Meta…</button>
          {s.record.enabled
            ? <button type="button" disabled={busy} onClick={() => run('disable')} className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold text-foreground hover:bg-muted disabled:opacity-60">Turn off…</button>
            : <button type="button" disabled={busy || !approved} onClick={() => run('enable')} className="rounded-lg border border-border px-3 py-1.5 text-[12.5px] font-semibold text-foreground hover:bg-muted disabled:opacity-60">Turn on…</button>}
        </div>
      </div>

      {fs === 'expiring' && (
        <p className="flex items-start gap-2 border-t border-border bg-amber-50/60 px-4 py-2 text-[12.5px] text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />The Meta approval evidence expires in under 6 hours ({fmtLeft(left)}). Verify with Meta again before it lapses — nothing is extended automatically.
        </p>
      )}
      {(fs === 'expired' || fs === 'invalid' || fs === 'malformed' || fs === 'unreadable') && (
        <p className="flex items-start gap-2 border-t border-border bg-destructive/5 px-4 py-2 text-[12.5px] text-destructive">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {fs === 'expired' ? 'The approval evidence is more than 24 hours old.' : fs === 'invalid' ? `The approval does not match the template that would be sent (${(s.approvalProblem ?? '').replace(/_/g, ' ')}).` : 'The setting could not be read, so it is treated as off.'}
            {' '}Cancellation WhatsApp is blocked. Last verification: {fmtWhen(f?.lastVerifiedAt ?? null)}.
            {fs === 'expired' || fs === 'invalid' ? ' Required: a Super Admin must verify with Meta again; verifying does not turn sending back on by itself.' : ' Required: verify with Meta, then turn it on deliberately.'}
          </span>
        </p>
      )}
      {message && <p className="border-t border-border px-4 py-2 text-[12.5px] text-foreground">{message}</p>}

      <div className="border-t border-border px-4 py-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-[12px] font-semibold uppercase tracking-wide text-muted-foreground">Cancellation notices — all events</p>
          <Link href="/admin/operations" className="text-[12.5px] font-semibold text-primary hover:underline">Operations alerts →</Link>
        </div>
        <MonitoringCounts m={m ?? null} />
      </div>
    </section>
  )
}

type Monitoring = NonNullable<PanelState['monitoring']>

/**
 * 5F.3.1 (F1/F5/F6) — the counts block. EXACT status counts and the bounded skip-REASON breakdown are separate groups;
 * when the breakdown is partial its figures read "≥ n" with the "Partial" badge right beside them; "Other reasons" is a
 * figure of its own (so the reasons add up to the skipped total); labels wrap instead of clipping; `null` = could not
 * be read — said so, never zeros.
 */
export function MonitoringCounts({ m }: { m: Monitoring | null }) {
  if (!m) return <p className="mt-2 text-[12.5px] text-muted-foreground" role="status">Counts are unavailable right now — they could not be read (this is not zero). Approval and switch status above are current.</p>
  const partial = m.breakdown?.partial ?? m.capped
  const blocked = m.whatsapp.blockedApproval + m.whatsapp.blockedPlatform + m.whatsapp.blockedEvent
  return (
          <>
            <p className="mt-2 text-[11.5px] font-medium text-muted-foreground">Exact counts</p>
            <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
              <Stat label="Email failed" value={n(m.email.failed)} tone="bad" />
              <Stat label="Email unconfirmed" value={n(m.email.unconfirmed)} tone="warn" />
              <Stat label="Email pending" value={n(m.email.pending)} />
              <Stat label="WhatsApp sent" value={n(m.whatsapp.sent)} />
              <Stat label="WhatsApp failed" value={n(m.whatsapp.failed)} tone="bad" />
              <Stat label="WhatsApp unconfirmed" value={n(m.whatsapp.unconfirmed)} tone="warn" />
              <Stat label="WhatsApp skipped" value={n(m.whatsapp.skipped)} />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <p className="text-[11.5px] font-medium text-muted-foreground">WhatsApp skipped — by reason</p>
              {partial && (
                <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800 dark:bg-amber-500/10 dark:text-amber-300" data-testid="breakdown-partial">
                  Partial — based on the first {n(m.breakdown?.scanned ?? 5000)} of {n(m.whatsapp.skipped)} skipped messages; figures are minimums (≥)
                </span>
              )}
            </div>
            <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="No capacity" value={reasonFigure(m.whatsapp.skippedCapacity, partial)} tone="warn" />
              <Stat label="Replied STOP" value={reasonFigure(m.whatsapp.skippedStop, partial)} />
              <Stat label="Blocked by settings" value={reasonFigure(blocked, partial)} />
              <Stat label="Other reasons" value={reasonFigure(m.whatsapp.notApplicable, partial)} />
            </div>
            <p className="mt-2 text-[12px] text-muted-foreground">
              {OTHER_SKIP_EXPLANATION} Organizers retry capacity-skipped messages from their WhatsApp log once they add capacity; unconfirmed messages are never re-sent.
            </p>
          </>
  )
}
