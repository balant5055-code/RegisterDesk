'use client'

// RD-SETTINGS-06 · Organizer event Settings — operational controls and the content editors the event
// editor does not provide. NOT a second event editor.
//
// ═══ OWNERSHIP ═══════════════════════════════════════════════════════════════
//   Setup     readiness and navigation only (lib/eventSetup).
//   Editor    the event wizard — THE content editor (name, description, schedule, venue, organizer,
//             visibility, SEO, branding, gallery, passes & pricing, form, people, event-specific
//             details, fundraising). Settings shows that content READ-ONLY and links to its section
//             (lib/eventSetup/editorLinks — the same links Setup uses, withheld when locked).
//   Settings  what stays editable here, each through the ONE existing save path
//             PATCH /api/organizer/events/[eventId]/edit (shared mapper, value rules, sold-count
//             floor, edit history + rollback, lifecycle lock — RD-EDIT-04):
//               • pass capacities  — an operational adjustment on a live event (sold-count floor);
//               • gallery images   — retained by decision (the editor also manages the gallery, with
//                                    uploads; this list edits links and keeps uploaded images' stored
//                                    metadata — see applyEdit);
//               • sponsors         — ONLY for event types whose editor has no sponsor list (custom
//                                    events); every other type edits sponsors in the editor. Both use
//                                    the shared sponsor edit (canonical ownership, legacy fallback).
//             EventCapacityManager (paid capacity) and EventActionsPanel (lifecycle actions) are
//             reused unchanged — no capacity, payment or lifecycle logic lives in this file.
//   Team / Integrations  workspace-level; not shown here.

import { useState } from 'react'
import Link from 'next/link'
import { cn }       from '@/lib/utils/cn'
import {
  Lock, Pencil, Check, X, Loader2, Plus, Trash2, ArrowRight, ExternalLink,
} from 'lucide-react'
import type { EventDetailResponse, EventPeopleSummary, SponsorDetail } from '@/app/api/organizer/events/[eventId]/route'
import type { EventEditPayload } from '@/types/events'
import { EventCapacityManager } from '@/components/dashboard/EventCapacityManager'
import { EventRefundWindowSettings } from '@/components/dashboard/EventRefundWindowSettings'
import { CapacityCountingSection } from '@/components/dashboard/CapacityCountingSection'
import EventActionsPanel from '../EventActionsPanel'
import { countGallery, GALLERY_URL_MAX, GALLERY_UPLOAD_MAX } from '@/lib/events/galleryLimits'
import { eventEditorPath, type EditorSection } from '@/lib/events/editorPath'
import { contentEditLock, editLockMessage } from '@/lib/events/editing/editEligibility'
import { editorHref, eventSpecificTabTitle } from '@/lib/eventSetup/editorLinks'
import { formatPassPrice } from '@/lib/passes/passView'
import { ENDED_AWAITING_COMPLETION, isEndedAwaitingCompletion } from '@/lib/events/eventTiming'

// ─── Shared display components ────────────────────────────────────────────────

function Section({
  title, locked, lockedMsg, managed, action, children, testId,
}: {
  title: string; locked?: boolean; lockedMsg?: string
  /** Read-only content owned by the event editor — drawn quieter, with its badge. */
  managed?: boolean
  action?: React.ReactNode
  children: React.ReactNode
  testId?: string
}) {
  return (
    <div data-testid={testId} className={cn('rounded-xl border border-border', managed ? 'bg-muted/[0.18]' : 'bg-card')}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <p className="text-[15px] font-semibold text-foreground">{title}</p>
          {managed && (
            <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
              <Lock className="size-3" aria-hidden /> Managed in the event editor
            </span>
          )}
          {locked && (
            <span className="flex items-center gap-1.5 rounded-full bg-amber-100 px-2.5 py-1 text-[12px] font-semibold text-amber-700">
              <Lock className="size-3" aria-hidden />{lockedMsg ?? 'Locked'}
            </span>
          )}
        </div>
        {action}
      </div>
      <div className="divide-y divide-border">{children}</div>
    </div>
  )
}

function Field({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div className="flex flex-col gap-0.5 px-4 py-3 sm:flex-row sm:items-start sm:gap-4">
      <span className="shrink-0 text-[13px] text-muted-foreground sm:w-36">{label}</span>
      <span className={cn('min-w-0 flex-1 break-words text-[14px] [overflow-wrap:anywhere]', value ? 'text-foreground' : 'italic text-muted-foreground/60')}>
        {value ?? 'Not set'}
      </span>
    </div>
  )
}

/** "Edit in editor" — a deep link into the event wizard's section (null when it offers none). */
function EditorLink({ href, label = 'Edit in editor', testId }: { href: string | null; label?: string; testId?: string }) {
  if (!href) return null
  return (
    <Link href={href} data-testid={testId}
      className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-[color:var(--primary-text)] hover:bg-muted">
      {label} <ArrowRight className="size-3.5" aria-hidden />
    </Link>
  )
}

function EditButtons({
  editing, saving, onEdit, onCancel, onSave, label, testId,
}: {
  editing: boolean; saving: boolean; onEdit: () => void; onCancel: () => void; onSave: () => void
  label: string; testId: string
}) {
  return editing ? (
    <div className="flex items-center gap-2">
      <button type="button" onClick={onCancel} disabled={saving}
        className="flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[13px] font-medium hover:bg-muted/60 disabled:opacity-50">
        <X className="size-3.5" aria-hidden /> Cancel
      </button>
      <button type="button" onClick={onSave} disabled={saving} data-testid={`${testId}-save`}
        className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-[13px] font-semibold text-white hover:bg-[var(--primary-hover)] disabled:opacity-50">
        {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Check className="size-3.5" aria-hidden />}
        {saving ? 'Saving…' : 'Save'}
      </button>
    </div>
  ) : (
    <button type="button" onClick={onEdit} data-testid={`${testId}-edit`}
      className="flex h-9 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[13px] font-medium hover:bg-muted/60">
      <Pencil className="size-3.5" aria-hidden /> {label}
    </button>
  )
}

// ─── Input helpers ────────────────────────────────────────────────────────────

function Input({
  label, value, onChange, multiline, disabled, type = 'text',
}: {
  label: string; value: string; onChange: (v: string) => void
  multiline?: boolean; disabled?: boolean; type?: string
}) {
  const cls = cn(
    'w-full rounded-xl border border-border bg-background px-3 py-2 text-[14px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50',
  )
  return (
    <div>
      <label className="mb-1 block text-[13px] text-muted-foreground">{label}</label>
      {multiline ? (
        <textarea value={value} onChange={e => onChange(e.target.value)} disabled={disabled}
          rows={3} className={cn(cls, 'resize-none')} />
      ) : (
        <input type={type} value={value} onChange={e => onChange(e.target.value)}
          disabled={disabled} className={cls} />
      )}
    </div>
  )
}

function Select({
  label, value, onChange, options, disabled,
}: {
  label: string; value: string; onChange: (v: string) => void
  options: { value: string; label: string }[]; disabled?: boolean
}) {
  return (
    <div>
      <label className="mb-1 block text-[13px] text-muted-foreground">{label}</label>
      <select
        value={value}
        onChange={e => onChange(e.target.value)}
        disabled={disabled}
        className="w-full rounded-xl border border-border bg-background px-3 py-2 text-[14px] text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
      >
        {options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  )
}

// ─── Pass Capacity Row ────────────────────────────────────────────────────────

function PassCapacityRow({
  pass, newCapacity, sold, onChange,
}: {
  pass: EventDetailResponse['passes'][number]
  newCapacity: number | null; sold: number
  onChange: (v: number | null) => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-medium text-foreground">{pass.name}</p>
        <p className="text-[13px] text-muted-foreground">{sold} sold</p>
      </div>
      <div className="flex items-center gap-2">
        <label className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <input type="checkbox" checked={newCapacity === null}
            onChange={e => onChange(e.target.checked ? null : (pass.capacity ?? 0))}
            className="rounded" />
          Unlimited
        </label>
        {newCapacity !== null && (
          <input type="number" min={sold} value={newCapacity} aria-label={`${pass.name} capacity`}
            onChange={e => onChange(Number(e.target.value))}
            className="w-24 rounded-lg border border-border bg-background px-2 py-1 text-[14px] text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30" />
        )}
      </div>
    </div>
  )
}

// ─── People summary (read-only) / Sponsor editor ─────────────────────────────
//
// RD-PEOPLE-01 Phase 3 · people are edited in the EVENT EDITOR only — speakers, trainers, artists,
// judges and guest speakers each have their own role there. This tab lists them by role and links
// out; it no longer has a people editor of its own (it used to edit a single "speakers" list, which
// could copy a workshop's trainers or a cultural event's artists into speakers).

const PEOPLE_ROLES: { key: Exclude<keyof EventPeopleSummary, 'guestSpeakers'>; label: string }[] = [
  { key: 'speakers', label: 'Speakers' },
  { key: 'trainers', label: 'Trainers' },
  { key: 'artists',  label: 'Artists & performers' },
  { key: 'judges',   label: 'Jury' },
]

function PeopleSummary({ people, editHref }: { people: EventPeopleSummary; editHref: string | null }) {
  const groups = PEOPLE_ROLES.filter(r => people[r.key].length > 0)
  const empty  = groups.length === 0 && people.guestSpeakers.length === 0
  return (
    <Section title="People" managed>
      <p data-testid="people-managed-in-editor" className="px-4 pt-3 text-[13px] text-muted-foreground">
        Speakers, trainers, artists and judges are managed in the event editor.{' '}
        {/* RD-SETTINGS-06 — no editor link when the event's content is locked (the same rule as Setup). */}
        {editHref && (
          <a href={editHref} className="font-medium text-[color:var(--primary-text)] underline-offset-2 hover:underline">
            Edit people
          </a>
        )}
      </p>
      {empty && <Field label="" value="No people added" />}
      {groups.map(g => (
        <div key={g.key} className="px-4 py-3">
          <p className="mb-1.5 text-[13px] text-muted-foreground">{g.label} · {people[g.key].length}</p>
          <ul className="space-y-1">
            {people[g.key].map(p => (
              <li key={p.id} className="text-[14px] text-foreground">
                <span className="font-medium">{p.name}</span>
                {[p.title, p.company].filter(Boolean).length > 0 && (
                  <span className="text-muted-foreground"> · {[p.title, p.company].filter(Boolean).join(' · ')}</span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {people.guestSpeakers.length > 0 && (
        <div className="px-4 py-3">
          <p className="mb-1.5 text-[13px] text-muted-foreground">Guest speakers · {people.guestSpeakers.length}</p>
          <ul className="space-y-1">
            {people.guestSpeakers.map((g, i) => <li key={`${i}-${g}`} className="text-[14px] text-foreground">{g}</li>)}
          </ul>
        </div>
      )}
    </Section>
  )
}

function SponsorRow({
  spo, onChange, onRemove, disabled,
}: {
  spo: SponsorDetail
  onChange: (updated: SponsorDetail) => void
  onRemove: () => void
  disabled?: boolean
}) {
  const TIERS = ['title','gold','silver','bronze','partner','media'].map(t => ({ value: t, label: t.charAt(0).toUpperCase() + t.slice(1) }))
  function upd(field: keyof SponsorDetail, val: string) {
    onChange({ ...spo, [field]: val })
  }
  return (
    <div className="space-y-2 rounded-xl border border-border bg-muted/[0.03] p-3">
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
        <Input label="Name *"    value={spo.name}    onChange={v => upd('name', v)}    disabled={disabled} />
        <Select label="Tier"     value={spo.tier}    onChange={v => upd('tier', v)}    options={TIERS} disabled={disabled} />
        <Input label="Website"   value={spo.website} onChange={v => upd('website', v)} disabled={disabled} />
        <Input label="Logo URL"  value={spo.logoUrl} onChange={v => upd('logoUrl', v)} disabled={disabled} />
      </div>
      <button type="button" onClick={onRemove} disabled={disabled}
        className="flex items-center gap-1 text-[13px] text-red-500 hover:text-red-600 disabled:opacity-40">
        <Trash2 className="size-3" aria-hidden /> Remove sponsor
      </button>
    </div>
  )
}

function SponsorList({ sponsors }: { sponsors: SponsorDetail[] }) {
  if (sponsors.length === 0) return <Field label="" value="No sponsors added" />
  return (
    <>
      {sponsors.map(s => (
        <div key={s.id} className="flex items-center gap-3 px-4 py-3">
          {/* eslint-disable-next-line @next/next/no-img-element -- organizer-supplied logo URL of any host */}
          {s.logoUrl && <img src={s.logoUrl} alt="" className="h-7 max-w-[80px] object-contain" />}
          <div className="min-w-0">
            <p className="truncate text-[14px] font-medium text-foreground">{s.name || '—'}</p>
            <p className="text-[13px] capitalize text-muted-foreground">{s.tier} sponsor</p>
          </div>
        </div>
      ))}
    </>
  )
}

// ─── Section heading ──────────────────────────────────────────────────────────

function Heading({ id, title, blurb }: { id: string; title: string; blurb: string }) {
  return (
    <div className="pt-2">
      <h2 id={id} className="text-[16px] font-semibold text-foreground">{title}</h2>
      <p className="text-[13px] text-muted-foreground">{blurb}</p>
    </div>
  )
}

const LIFECYCLE_LABEL: Record<string, string> = {
  draft: 'Draft', pending_review: 'Submitted — awaiting review', changes_requested: 'Changes requested',
  published: 'Live · registrations open', registration_closed: 'Live · registrations closed',
  completed: 'Completed', cancelled: 'Cancelled', archived: 'Archived', unpublished: 'Unpublished',
}

/**
 * F3 · the lifecycle row, honest about the clock. A published event whose end has passed used
 * to read "Live · registrations open" — the booking gate already refuses it, and nothing
 * auto-completes it. The stored lifecycle is unchanged; only the description follows the date.
 */
function lifecycleLabel(event: EventDetailResponse, now: number): string {
  if (isEndedAwaitingCompletion(event.lifecycleStatus, event, now)) {
    return `${ENDED_AWAITING_COMPLETION} · registrations closed`
  }
  return LIFECYCLE_LABEL[event.lifecycleStatus] ?? event.lifecycleStatus
}

const joinParts = (...p: (string | null | undefined)[]) => p.filter(Boolean).join(' · ') || null

// ─── Main ─────────────────────────────────────────────────────────────────────

interface SettingsTabProps {
  event:     EventDetailResponse
  eventId:   string
  token:     string
  onSuccess: () => void
}

type EditingSection = 'passes' | 'content' | null

export default function SettingsTab({ event, eventId, token, onSuccess }: SettingsTabProps) {
  const hasRegistrations = event.totalRegistrations > 0
  // F3 · a stable clock for the ended-event label: a lazy initializer (pure under React 19), not a
  // render-time Date.now(), and not the event-context provider (whose auth import chain this tab avoids).
  const [now] = useState<number>(() => Date.now())
  // RD-EDIT-04 — the SAME rule PATCH /edit enforces (lib/events/editing/editEligibility): completed,
  // cancelled, archived and closed-in-review events are read-only.
  const editLock = contentEditLock({ lifecycleStatus: event.lifecycleStatus })
  const isEditable = editLock === null
  // RD-SETTINGS-06 — content the event editor owns links to its section (null when locked / absent).
  const editor = (section: EditorSection) => editorHref(event, section)
  // Sponsors are edited HERE only when the editor has no sponsor list for this type (custom events).
  const sponsorsEditableHere = eventSpecificTabTitle(event) === null

  // ── Status flags ────────────────────────────────────────────────────────────
  const [editing,   setEditing]   = useState<EditingSection>(null)
  const [saving,    setSaving]    = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saveOk,    setSaveOk]    = useState(false)

  // ── Retained editors: sponsors (custom events) / gallery / pass capacity ─────
  const [sponsors, setSponsors] = useState<SponsorDetail[]>(() => event.sponsors)
  const [gallery,  setGallery]  = useState<string[]>(() => event.galleryImages)
  // RD-GALLERY-01 — this editor adds URLs only; uploaded images (on platform storage) count separately.
  const galleryCounts = countGallery(gallery.map(value => ({ value })))
  const [capEdits, setCapEdits] = useState<Record<string, number | null>>(() =>
    Object.fromEntries(event.passes.map(p => [p.id, p.unlimited ? null : p.capacity])),
  )

  // ── Helpers ──────────────────────────────────────────────────────────────────

  function addSponsor() {
    setSponsors(prev => [...prev, {
      id: `spo_${Date.now()}`, name: '', logoUrl: '',
      website: '', tier: 'bronze', order: prev.length,
    }])
  }

  function cancelEdit() {
    setSponsors(event.sponsors); setGallery(event.galleryImages)
    setCapEdits(Object.fromEntries(event.passes.map(p => [p.id, p.unlimited ? null : p.capacity])))
    setSaveError(null); setEditing(null)
  }

  /** Only the fields of the section being saved — never anything the editor owns. */
  function payloadFor(section: Exclude<EditingSection, null>): EventEditPayload {
    const payload: EventEditPayload = {}
    if (section === 'content') {
      // A list is sent ONLY when it changed, so an unrelated save never rewrites it; when it is
      // sent, the server merges it over what is stored (RD-PEOPLE-01 Phase 3 / RD-SETTINGS-06), so
      // entries this tab never displayed — and stored fields it does not edit — survive.
      if (sponsorsEditableHere && JSON.stringify(sponsors) !== JSON.stringify(event.sponsors)) payload.sponsors = sponsors
      if (JSON.stringify(gallery) !== JSON.stringify(event.galleryImages)) payload.galleryImages = gallery
    }
    if (section === 'passes') {
      const capChanges = event.passes
        .filter(p => capEdits[p.id] !== (p.unlimited ? null : p.capacity))
        .map(p => ({ passId: p.id, newCapacity: capEdits[p.id] ?? null }))
      if (capChanges.length > 0) payload.passCapacityUpdates = capChanges
    }
    return payload
  }

  async function handleSave(section: Exclude<EditingSection, null>) {
    setSaving(true); setSaveError(null)
    const payload = payloadFor(section)
    if (Object.keys(payload).length === 0) { setEditing(null); setSaving(false); return }

    const res  = await fetch(`/api/organizer/events/${eventId}/edit`, {
      method:  'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload),
    }).catch(() => null)

    setSaving(false)

    if (!res) { setSaveError('Network error. Please try again.'); return }

    const json = await res.json() as { success: boolean; error?: string }
    if (json.success) {
      setSaveOk(true); setTimeout(() => setSaveOk(false), 2500)
      setEditing(null); onSuccess()
    } else {
      setSaveError(json.error ?? 'Failed to save changes')
    }
  }

  // ─── Render ───────────────────────────────────────────────────────────────

  const editorHome = isEditable ? eventEditorPath(eventId) : null
  const publicHref = event.slug && event.status === 'published'
    ? (event.campaignType === 'donation_only' ? `/campaign/${event.slug}` : `/events/${event.slug}`)
    : null
  const when = event.startDate
    ? joinParts(`${[event.startDate, event.startTime].filter(Boolean).join(' ')}${event.endDate || event.endTime ? ` → ${[event.endDate !== event.startDate ? event.endDate : null, event.endTime].filter(Boolean).join(' ')}` : ''}`, event.timezone)
    : null
  const where = event.venueType === 'online'
    ? joinParts('Online', event.onlinePlatform, event.onlineMeetingUrl)
    : joinParts(event.venueType === 'hybrid' ? 'Hybrid' : null, event.venueName, event.venueCity, event.venueAddress)

  return (
    <div className="space-y-4" data-testid="settings-tab">

      {/* Banners */}
      {!isEditable && (
        <div data-testid="settings-locked" className="flex items-center gap-2 rounded-xl border border-muted bg-muted/30 p-3.5 text-[13px] text-muted-foreground">
          <Lock className="size-4 shrink-0" aria-hidden />
          {editLock ? editLockMessage(editLock) : null} Settings are read-only.
        </div>
      )}
      {saveOk && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-[13px] text-emerald-700">
          <Check className="size-4" aria-hidden /> Changes saved successfully.
        </div>
      )}
      {saveError && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-[13px] text-red-600">
          {saveError}
        </p>
      )}

      {/* ══ A · General ══════════════════════════════════════════════════════ */}
      <Heading id="settings-general" title="General" blurb="Status, publication and the event's details." />

      <Section title="Status" testId="settings-status"
        action={
          <div className="flex flex-wrap items-center gap-1">
            <Link href={`/dashboard/events/${encodeURIComponent(eventId)}?tab=setup`}
              className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
              Setup checklist
            </Link>
            {editorHome && <EditorLink href={editorHome} label="Open event editor" testId="settings-open-editor" />}
            {publicHref && (
              <a href={publicHref} target="_blank" rel="noopener noreferrer"
                className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
                Public page <ExternalLink className="size-3.5" aria-hidden />
              </a>
            )}
          </div>
        }>
        <Field label="Lifecycle" value={lifecycleLabel(event, now)} />
        {/* Moderation is shown as moderation — never mixed into configuration. */}
        {event.reviewStatus === 'changes_requested' && <Field label="Reviewer's request" value={event.changesComment ?? 'Changes requested'} />}
        {event.reviewStatus === 'rejected' && <Field label="Review outcome" value={event.rejectionReason ? `Not approved — ${event.rejectionReason}` : 'Not approved'} />}
        <Field label="Published" value={event.publishedAt ? new Date(event.publishedAt).toLocaleDateString('en-IN', { dateStyle: 'medium' }) : null} />
        <Field label="Public URL" value={event.slug ? `/events/${event.slug}` : null} />
      </Section>

      <Section title="Event details" managed testId="settings-managed-details"
        action={<EditorLink href={editor('details')} testId="settings-edit-details" />}>
        <Field label="Event name" value={event.name} />
        <Field label="Tagline" value={event.tagline} />
        <Field label="Short description" value={event.shortDesc} />
        <Field label="Type" value={joinParts(event.eventType, event.eventSubtype)} />
        <Field label="Visibility" value={event.visibility} />
      </Section>

      <Section title="Schedule & venue" managed testId="settings-managed-schedule"
        action={<EditorLink href={editor('schedule')} testId="settings-edit-schedule" />}>
        <Field label="When" value={when} />
        <Field label="Where" value={where} />
      </Section>

      <Section title="Organizer & SEO" managed testId="settings-managed-organizer"
        action={<EditorLink href={editor('organizer')} testId="settings-edit-organizer" />}>
        <Field label="Organizer" value={joinParts(event.organizerName, event.organizerEmail, event.organizerPhone)} />
        <Field label="Website" value={event.organizerWebsite} />
        <Field label="Meta title" value={event.metaTitle} />
        <Field label="Meta description" value={event.metaDescription} />
        <Field label="Keywords" value={event.keywords.length ? event.keywords.join(', ') : null} />
      </Section>

      {/* ══ B · Registration & capacity ══════════════════════════════════════ */}
      <Heading id="settings-registration" title="Registration & capacity" blurb="How many people can register, and pass capacities." />

      {/* ── RD-CAPACITY-01 · Registration capacity ──────────────────────────────
          Placed ABOVE the passes because event capacity is the outer bound on every
          pass — `computePassAvailability` takes min(passRemaining, eventRemaining) — so it
          reads in the order it actually binds.

          Deliberately NOT inside a <Section>: this is a self-contained flow that takes a
          payment, with its own quote, its own errors and its own success state. Wrapping it in
          the surrounding edit/save chrome would imply it is part of a Save button, which it is
          not — it commits on its own. */}
      <EventCapacityManager
        eventId={eventId}
        // RD-EVENT-COMMERCE-01 · D2 — the ENFORCED capacity from the live event, never the
        // draft-derived `totalCapacity` estimate (which the server does not price against).
        currentCapacity={event.enforcedCapacity}
        registrations={event.totalRegistrations}
        token={token}
        editable={isEditable}
        onChanged={onSuccess}
      />

      <Section title="Passes" testId="settings-passes" locked={hasRegistrations} lockedMsg="Pricing locked — registrations exist"
        action={isEditable && event.passes.length > 0 ? (
          <EditButtons editing={editing === 'passes'} saving={saving} label="Edit capacities" testId="settings-passes"
            onEdit={() => { cancelEdit(); setEditing('passes') }} onCancel={cancelEdit} onSave={() => handleSave('passes')} />
        ) : undefined}>
        {event.passes.length === 0 ? (
          <Field label="" value="No passes configured" />
        ) : editing === 'passes' ? (
          event.passes.map(p => (
            <PassCapacityRow key={p.id} pass={p} newCapacity={capEdits[p.id] ?? null} sold={p.sold}
              onChange={v => setCapEdits(prev => ({ ...prev, [p.id]: v }))} />
          ))
        ) : (
          event.passes.map(p => (
            <div key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="text-[14px] font-medium text-foreground">{p.name}</p>
                {p.description && <p className="text-[13px] text-muted-foreground">{p.description}</p>}
              </div>
              <div className="shrink-0 text-right">
                <p className="text-[15px] font-semibold text-foreground">
                  {formatPassPrice(p.price)}
                </p>
                <p className="text-[13px] text-muted-foreground">
                  {p.unlimited ? 'No pass limit' : `${p.capacity} seats`}
                </p>
              </div>
            </div>
          ))
        )}
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <p className="text-[13px] text-muted-foreground">
            {event.isFreeEvent ? 'Free event.' : 'Paid event.'} Prices, pass types and the payment model are set in the event editor.
          </p>
          <EditorLink href={editor('passes')} label="Edit passes & pricing" testId="settings-edit-passes" />
        </div>
      </Section>

      {/* Team Registration 2.0 · Phase 9 — present only while the feature is on (the payload carries it then). */}
      {event.capacityUnit && (
        <CapacityCountingSection key={event.capacityUnit} eventId={eventId} token={token}
          capacityUnit={event.capacityUnit} editable={isEditable} onChanged={onSuccess} />
      )}

      {/* ══ C · Content managed here ════════════════════════════════════════ */}
      <Heading id="settings-content" title="Content" blurb="Gallery and sponsors, people, agenda and fundraising." />

      <Section title={sponsorsEditableHere ? 'Gallery & sponsors' : 'Gallery'} testId="settings-content"
        action={isEditable ? (
          <EditButtons editing={editing === 'content'} saving={saving} label="Edit" testId="settings-content"
            onEdit={() => { cancelEdit(); setEditing('content') }} onCancel={cancelEdit} onSave={() => handleSave('content')} />
        ) : undefined}>
        {editing === 'content' ? (
          <div className="space-y-3 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-[14px] font-semibold text-foreground">Gallery images</p>
              {/* RD-GALLERY-01 — limits are per method: 6 uploaded (in the event builder), 20 by URL. */}
              <span className="text-[12px] text-muted-foreground" data-testid="settings-gallery-counts">
                {galleryCounts.urls} / {GALLERY_URL_MAX} by URL · {galleryCounts.uploads} / {GALLERY_UPLOAD_MAX} uploaded
              </span>
            </div>
            {gallery.map((url, i) => (
              <div key={i} className="flex gap-2">
                <input
                  type="url"
                  value={url}
                  aria-label={`Gallery image ${i + 1}`}
                  onChange={e => setGallery(prev => prev.map((u, j) => j === i ? e.target.value : u))}
                  placeholder="https://…"
                  disabled={saving}
                  className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-2 text-[14px] text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
                />
                <button type="button" onClick={() => setGallery(prev => prev.filter((_, j) => j !== i))}
                  disabled={saving} aria-label={`Remove gallery image ${i + 1}`}
                  className="flex items-center justify-center rounded-xl border border-border px-3 text-muted-foreground hover:text-red-500 disabled:opacity-50">
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </div>
            ))}
            <button type="button" onClick={() => setGallery(prev => [...prev, ''])} disabled={saving || galleryCounts.urls >= GALLERY_URL_MAX}
              title={galleryCounts.urls >= GALLERY_URL_MAX ? `Up to ${GALLERY_URL_MAX} gallery images can be added by URL` : undefined}
              className="flex items-center gap-1.5 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2 text-[13px] font-medium text-muted-foreground hover:bg-muted/40 disabled:opacity-50">
              <Plus className="size-3.5" aria-hidden /> Add Image
            </button>
            <p className="text-[12px] text-muted-foreground">Uploading images is done in the event editor (Details).</p>

            {sponsorsEditableHere && (
              <div className="space-y-3 border-t border-border pt-3" data-testid="settings-sponsor-editor">
                <p className="text-[14px] font-semibold text-foreground">Sponsors</p>
                {sponsors.map((spo, i) => (
                  <SponsorRow key={spo.id}
                    spo={spo}
                    onChange={updated => setSponsors(prev => prev.map((s, j) => j === i ? updated : s))}
                    onRemove={() => setSponsors(prev => prev.filter((_, j) => j !== i))}
                    disabled={saving}
                  />
                ))}
                <button type="button" onClick={addSponsor} disabled={saving}
                  className="flex items-center gap-1.5 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2 text-[13px] font-medium text-muted-foreground hover:bg-muted/40 disabled:opacity-50">
                  <Plus className="size-3.5" aria-hidden /> Add Sponsor
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
            {event.galleryImages.length === 0 ? (
              <Field label="Gallery" value="No gallery images" />
            ) : (
              <div className="grid grid-cols-3 gap-2 p-4 sm:grid-cols-6" data-testid="settings-gallery-grid">
                {event.galleryImages.map((url, i) => (
                  // eslint-disable-next-line @next/next/no-img-element -- organizer-supplied URL of any host
                  <img key={i} src={url} alt={`Gallery ${i + 1}`} className="aspect-square w-full rounded-lg object-cover" />
                ))}
              </div>
            )}
            {sponsorsEditableHere && (
              <div data-testid="settings-sponsors-here">
                <p className="px-4 pt-3 text-[13px] font-medium text-muted-foreground">Sponsors</p>
                <SponsorList sponsors={event.sponsors} />
              </div>
            )}
          </>
        )}
      </Section>

      {/* Sponsors of every type whose editor has a sponsor list: shown here, edited THERE (one writer). */}
      {!sponsorsEditableHere && (
        <Section title="Sponsors" managed testId="settings-sponsors-managed"
          action={<EditorLink href={editor('event-specific')} label="Edit sponsors" testId="settings-edit-sponsors" />}>
          <SponsorList sponsors={event.sponsors} />
        </Section>
      )}

      {/* ── People — read-only in every mode; edited in the event editor (RD-PEOPLE-01 Phase 3) ── */}
      <PeopleSummary people={event.people} editHref={editor('event-specific')} />

      {/* Two agenda systems, each with ONE owner — presented, never merged or reinterpreted. */}
      <Section title="Agenda" testId="settings-agenda">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-foreground">Sessions</p>
            <p className="text-[13px] text-muted-foreground">Session schedule, rooms and speakers — managed in the Conference tab.</p>
          </div>
          <Link href={`/dashboard/events/${encodeURIComponent(eventId)}?tab=conference`}
            className="inline-flex h-9 items-center gap-1 rounded-lg px-2 text-[13px] font-medium text-[color:var(--primary-text)] hover:bg-muted">
            Open sessions <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
          <div className="min-w-0">
            <p className="text-[14px] font-medium text-foreground">Day plan</p>
            <p className="text-[13px] text-muted-foreground">The agenda kept with the event&apos;s schedule — managed in the event editor (Venue &amp; Schedule).</p>
          </div>
          <EditorLink href={editor('schedule')} label="Edit day plan" testId="settings-edit-dayplan" />
        </div>
      </Section>

      {event.campaignType === 'event_plus_donation' && (
        <Section title="Fundraising" managed testId="settings-fundraising"
          action={<EditorLink href={editor('fundraising')} testId="settings-edit-fundraising" />}>
          <Field label="Campaign" value={event.linkedCampaignSlug ? `Linked · ${event.donorCount.toLocaleString('en-IN')} donors` : 'Created when the event is published'} />
        </Section>
      )}

      {/* ══ D · Services ════════════════════════════════════════════════════ */}
      <Heading id="settings-services" title="Services" blurb="Prepaid services for this event." />
      <Section title="License & Services" managed testId="settings-services"
        action={<EditorLink href={editor('license')} label="Manage services" testId="settings-edit-services" />}>
        <p className="px-4 py-3 text-[13px] text-muted-foreground">
          Registration capacity purchases, WhatsApp, certificates and other prepaid services are managed on
          License &amp; Services.
        </p>
      </Section>
      {/* RD-RRW — the Event Wallet service-refund request window (its own route; locked after the first closure). */}
      <EventRefundWindowSettings eventId={eventId} token={token} />

      {/* ══ E · Event status & actions ══════════════════════════════════════
          The SAME panel as the header's Actions menu (flat mode): every lifecycle action, its
          confirmation and its server route live there — nothing here re-implements them. */}
      <Heading id="settings-danger" title="Event status & actions" blurb="Close registrations, complete, cancel, archive, duplicate or delete." />
      <div data-testid="settings-actions" className="rounded-xl border border-red-200/70 bg-card p-4">
        <EventActionsPanel event={event} token={token} onSuccess={onSuccess} mode="flat" />
      </div>
    </div>
  )
}
