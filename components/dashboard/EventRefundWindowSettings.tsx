'use client'

// RD-RRW — Event Settings › the Event Wallet service-refund request window.
//
// Reads and writes ONLY through GET / PUT /api/organizer/events/[eventId]/refund-window: the server decides the
// window, the deadline, whether it is open and whether the organizer may still change it. This component validates
// the hours for a friendly message, but never computes a deadline or sends a time.

import { useCallback, useEffect, useState } from 'react'
import { Loader2, Lock, AlertCircle, CheckCircle2 } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { Button, StatusChip } from '@/components/ui'
import { isValidRefundWindowHours, refundWindowLabel } from '@/lib/wallet/serviceRequestRules'
import type { OrganizerRefundWindowResponse } from '@/app/api/organizer/events/[eventId]/refund-window/route'

const SOURCE_LABEL: Record<OrganizerRefundWindowResponse['source'], string> = {
  event:            'Chosen for this event',
  platform_default: 'Platform default',
  locked:           'Locked when the event closed',
  override:         'Extended by RegisterDesk',
  legacy:           'Standard window',
}

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—')

export function EventRefundWindowSettings({ eventId, token }: { eventId: string; token: string }) {
  const [data, setData]       = useState<OrganizerRefundWindowResponse | null>(null)
  const [error, setError]     = useState<string | null>(null)
  const [choice, setChoice]   = useState<number | 'custom' | null>(null)
  const [custom, setCustom]   = useState('')
  const [saving, setSaving]   = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saved, setSaved]     = useState(false)
  const [attempt, setAttempt] = useState(0)

  const apply = useCallback((d: OrganizerRefundWindowResponse) => {
    setData(d)
    setChoice(d.presets.includes(d.hours) ? d.hours : 'custom')
    setCustom(d.presets.includes(d.hours) ? '' : String(d.hours))
  }, [])

  useEffect(() => {
    let alive = true
    void fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/refund-window`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      .then(async r => {
        const body = await r.json().catch(() => null)
        if (!alive) return
        if (r.ok && body) { apply(body as OrganizerRefundWindowResponse); setError(null) }
        else setError((body as { error?: string } | null)?.error ?? 'The refund request window could not be loaded.')
      })
      .catch(() => { if (alive) setError('The refund request window could not be loaded.') })
    return () => { alive = false }
  }, [eventId, token, attempt, apply])

  const hours = choice === 'custom' ? (custom.trim() === '' ? NaN : Number(custom)) : choice
  const valid = isValidRefundWindowHours(hours)
  const dirty = !!data && valid && hours !== data.hours

  async function save() {
    if (!valid) return
    setSaving(true); setSaveError(null); setSaved(false)
    try {
      const r = await fetch(`/api/organizer/events/${encodeURIComponent(eventId)}/refund-window`, {
        method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours }),
      })
      const body = await r.json().catch(() => null)
      if (r.ok && body) { apply(body as OrganizerRefundWindowResponse); setSaved(true) }
      else setSaveError((body as { error?: string } | null)?.error ?? 'The window could not be saved.')
    } catch {
      setSaveError('Network error. Please try again.')
    } finally { setSaving(false) }
  }

  return (
    <div data-testid="settings-refund-window" className="rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <p className="text-[15px] font-semibold text-foreground">Event Wallet refund request window</p>
        {data?.locked && (
          <span className="flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-[12px] font-semibold text-amber-700">
            <Lock className="size-3" aria-hidden />Locked
          </span>
        )}
      </div>
      <div className="space-y-3 px-4 py-3">
        <p className="text-[13px] text-muted-foreground">
          This controls how long you can request refunds for unused prepaid Event Wallet services after an event is
          completed, cancelled or archived. It does not change attendee ticket-refund policies.
        </p>

        {error ? (
          <p className="flex flex-wrap items-center gap-2 text-[13px] text-destructive">
            <AlertCircle className="size-4 shrink-0" aria-hidden />{error}
            <button type="button" className="font-medium underline" onClick={() => { setError(null); setAttempt(a => a + 1) }}>Try again</button>
          </p>
        ) : !data ? (
          <div className="flex py-2"><Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Loading" /></div>
        ) : data.locked || data.canEdit === false ? (
          // Phase 7.6 (L-2) — read-only for a caller without the `wallet` permission (the server refuses their PUT too)
          <dl className="grid gap-x-6 gap-y-2 text-[13px] sm:grid-cols-2" data-testid={data.locked ? 'refund-window-locked' : 'refund-window-readonly'}>
            <div><dt className="text-muted-foreground">Window</dt><dd className="font-medium text-foreground">{refundWindowLabel(data.hours)} <span className="font-normal text-muted-foreground">· {SOURCE_LABEL[data.source]}</span></dd></div>
            {data.closed && <div><dt className="text-muted-foreground">Event closed</dt><dd className="font-medium text-foreground">{fmt(data.closedAt)}</dd></div>}
            {data.closed && (
              <div><dt className="text-muted-foreground">Requests accepted until</dt><dd className="flex flex-wrap items-center gap-2 font-medium text-foreground">
                {data.deadlineAt ? fmt(data.deadlineAt) : 'Not recorded — RegisterDesk reviews requests'}
                <StatusChip tone={data.open ? 'success' : 'neutral'}>{data.open === true ? 'Open' : data.open === false ? 'Closed' : 'Needs review'}</StatusChip>
              </dd></div>
            )}
            {data.locked ? (
              <p className="text-[12.5px] text-muted-foreground sm:col-span-2">
                The window was fixed when the event was first closed and can no longer be changed here. Times are in your local time zone.
                {data.overridden ? ' RegisterDesk extended this event’s deadline.' : ' If you need more time, contact RegisterDesk support.'}
              </p>
            ) : (
              <p className="text-[12.5px] text-muted-foreground sm:col-span-2">
                Only the workspace owner or a finance team member (Event Wallet access) can change this window.
                It is fixed when the event is completed, cancelled or archived.
              </p>
            )}
          </dl>
        ) : (
          <div className="space-y-3">
            <div role="radiogroup" aria-label="Refund request window" className="flex flex-wrap gap-2">
              {[...data.presets, 'custom' as const].map(p => {
                const active = choice === p
                return (
                  <button key={String(p)} type="button" role="radio" aria-checked={active} data-testid={`refund-window-option-${p}`}
                    onClick={() => { setChoice(p); setSaved(false) }}
                    className={cn('rounded-lg border px-3 py-1.5 text-[13px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30',
                      active ? 'border-primary bg-primary/10 text-primary' : 'border-border bg-background text-foreground hover:bg-muted/60')}>
                    {p === 'custom' ? 'Custom' : refundWindowLabel(p)}
                  </button>
                )
              })}
            </div>
            {choice === 'custom' && (
              <label className="flex flex-wrap items-center gap-2 text-[13px] text-foreground">
                <input type="number" inputMode="numeric" min={data.minHours} max={data.maxHours} step={1} value={custom}
                  onChange={e => { setCustom(e.target.value); setSaved(false) }}
                  aria-invalid={custom !== '' && !valid} data-testid="refund-window-custom"
                  className="w-28 rounded-lg border border-border bg-background px-3 py-1.5 text-[13px] focus:outline-none focus:ring-2 focus:ring-primary/20" />
                hours <span className="text-muted-foreground">({data.minHours}–{data.maxHours})</span>
              </label>
            )}
            {choice === 'custom' && custom !== '' && !valid && (
              <p className="text-[12.5px] text-destructive" data-testid="refund-window-invalid">Enter a whole number of hours from {data.minHours} to {data.maxHours}.</p>
            )}
            <p className="text-[12.5px] text-muted-foreground">
              Now: <span className="font-medium text-foreground">{refundWindowLabel(data.hours)}</span> · {SOURCE_LABEL[data.source]}.
              {' '}The window is fixed when the event is completed, cancelled or archived.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Button size="sm" disabled={!dirty || saving} onClick={() => void save()} data-testid="refund-window-save">
                {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden />}Save window
              </Button>
              {saved && <span className="flex items-center gap-1 text-[12.5px] text-emerald-700"><CheckCircle2 className="size-3.5" aria-hidden />Saved</span>}
              {saveError && <span className="text-[12.5px] text-destructive" role="alert">{saveError}</span>}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
