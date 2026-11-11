'use client'

import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import {
  Award, Bell, Building2, Calendar, Check, CheckCircle2,
  ChevronDown, ChevronUp, Clock, Eye, FileText, Globe, GripVertical, Hash,
  Info, Link2, ListChecks, Mail, MapPin, Mic, Palette, Pencil, Phone,
  Plus, RefreshCw, Search, Share2, Star, Ticket, Trash2,
  Trophy, Upload, Users, Video, X,
} from 'lucide-react'
import { buttonVariants } from '@/components/ui'
import { cn } from '@/lib/utils/cn'
import { EVENT_SLUG_PATTERN } from '@/lib/events/slug'
import { isChannelImplemented } from '@/lib/communications/health/channels'

// RD-COMMS-01 Phase 2B: channel availability comes from the canonical capability SSOT. SMS
// has no transport, so it is never offered as a selectable confirmation/reminder channel.
const SMS_AVAILABLE = isChannelImplemented('sms')
import { type EventDetailsDraft, type EventInfo, type MediaConfig, type VenueConfig, type VenueMaps, type PhysicalVenueConfig, type OnlineVenueConfig, type AgendaSession, type EventSchedule, type OrganizerInfo, type CommunicationConfig, type ReminderRule, type SupportConfig, type SeoConfig, type PublicPageSettings, type Speaker, type Sponsor, type ConferenceTrack, type ConferenceDetails, type WorkshopDetails, type CulturalDetails, type AwardsDetails, type ExhibitionDetails, type ExhibitorEntry, type PastWinner, type Tab6Config, type CommChannel, makeBlankEventDetailsDraft, makeBlankSession, makeBlankSpeaker, makeBlankSponsor, makeTrackId, makeAwardCatId, getEventDays, formatDayLabel, fmtTime, slugify, calcStepHealth, DETAILS_FIELD_TAB, getTab6Config, makeBlankTypeDetails, makePastWinnerId, makeExhibitorId, makeHighlightId, makeZoneId, makeExhibitionCatId, SESSION_TYPE_LABELS, SPONSOR_TIER_LABELS, ONLINE_PLATFORM_LABELS, LANGUAGE_OPTIONS, TIMEZONE_OPTIONS, TypeDetails } from '@/components/wizard/eventDetailsConfig'
import { BrandingMediaSection } from '@/components/wizard/BrandingMediaSection'
import { ImageAssetInput } from '@/components/wizard/ImageAssetInput'
import { normalizeTypeDetails } from '@/lib/events/builder/typeTransition'
import { resolveSponsors } from '@/lib/events/eventPeople'
import { applySponsorListEdit } from '@/lib/events/editing/recordListMerge'
import { isFieldRequired } from '@/lib/events/builder/stepHealth'
import { RequiredMark, InlineIssue, useFieldFocusRequest } from '@/components/event-builder/StepHealth'

// ─── Constants ────────────────────────────────────────────────────────────────

const EASE = [0.22, 1, 0.36, 1] as const
const inputCls = 'h-9 w-full rounded-lg border border-border bg-background px-3 text-[14px] text-foreground placeholder:text-muted-foreground/60 outline-none transition-colors focus:border-primary/50 focus:ring-2 focus:ring-primary/20'
const labelCls = 'mb-1 block text-[13px] font-medium text-foreground'
const hintCls  = 'mt-1 text-[13px] text-muted-foreground'

// ─── Shared primitives ────────────────────────────────────────────────────────

function SectionCard({ title, children, action }: { title?: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
      {(title || action) && (
        <div className="mb-4 flex items-center justify-between">
          {title && <p className="text-[15px] font-semibold text-foreground">{title}</p>}
          {action}
        </div>
      )}
      {children}
    </div>
  )
}

function Toggle({ checked, onChange, label, desc }: { checked: boolean; onChange: (v: boolean) => void; label: string; desc?: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0">
        <p className="text-[14px] font-medium text-foreground">{label}</p>
        {desc && <p className="text-[13px] leading-snug text-muted-foreground">{desc}</p>}
      </div>
      <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)}
        className={cn('relative inline-flex h-[22px] w-10 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200', checked ? 'bg-primary' : 'bg-muted-foreground/30')}>
        <span className={cn('inline-block size-[18px] rounded-full bg-white shadow-sm transition-transform duration-200', checked ? 'translate-x-[18px]' : 'translate-x-0')} />
      </button>
    </div>
  )
}

/** RD-WAIVER-01 — longest wording accepted; the publish gate enforces the same limit. */
const WAIVER_TEXT_MAX = 10_000

/**
 * RD-WAIVER-01 · the participation waiver, for every sports format. The organizer writes the
 * wording — there is no default text, and switching the waiver on with no wording blocks
 * publishing (lib/events/eventValueRules). What attendees accept is exactly this text.
 */
function WaiverSection({ requireWaiver, waiverText, onChange }: {
  requireWaiver: boolean
  waiverText:    string
  onChange:      (p: { requireWaiver?: boolean; waiverText?: string }) => void
}) {
  const empty = requireWaiver && !waiverText.trim()
  return (
    <SectionCard title="Participation Waiver">
      <div className="flex flex-col gap-3">
        <Toggle
          checked={requireWaiver}
          onChange={v => onChange({ requireWaiver: v })}
          label="Require participants to accept a waiver"
          desc="Attendees must read and accept your wording before they can complete registration."
        />
        {requireWaiver && (
          <div>
            <label className={labelCls} htmlFor="rd-waiver-text">Waiver wording{isFieldRequired('rd-waiver-text', { sportsWaiverOn: requireWaiver }) && <RequiredMark />}</label>
            <textarea
              id="rd-waiver-text"
              className={cn(inputCls, 'h-40 resize-y py-2', empty && 'border-red-400')}
              maxLength={WAIVER_TEXT_MAX}
              value={waiverText}
              onChange={e => onChange({ waiverText: e.target.value })}
              placeholder="Paste the waiver participants must read and accept."
              aria-invalid={empty || undefined}
              aria-describedby="rd-waiver-hint"
            />
            <p id="rd-waiver-hint" className={cn('mt-1 text-[12px] leading-snug', empty ? 'font-medium text-red-500' : 'text-muted-foreground')}>
              {empty
                ? 'Add the waiver wording, or turn the waiver off. Your event cannot be published with an empty waiver.'
                : 'Use your own wording — RegisterDesk does not provide legal text. Edits apply to registrations made after you save; each registration records the wording it accepted.'}
            </p>
            <InlineIssue field="rd-waiver-text" />
          </div>
        )}
      </div>
    </SectionCard>
  )
}

/**
 * RD-WIZARD-HEALTH — a Details field's red asterisk, shown only when the step's own rules
 * (detailsHealthItems) would raise a blocker if the field were empty in the CURRENT state.
 */
function Req({ field, form }: { field: string; form: EventDetailsDraft }) {
  return isFieldRequired(field, { details: form }) ? <RequiredMark /> : null
}

function ModeCard({ label, desc, selected, onClick, disabled }: { label: string; desc?: string; selected: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" aria-pressed={selected} onClick={onClick} disabled={disabled}
      className={cn('flex flex-col gap-1 rounded-xl border-[1.5px] px-3.5 py-3 text-left transition-all duration-150', selected ? 'border-primary bg-primary/[0.03] shadow-sm' : 'border-border bg-card hover:border-primary/30 hover:bg-muted/[0.03]', disabled && 'cursor-not-allowed opacity-40')}>
      <div className="flex items-center justify-between gap-2">
        <p className={cn('text-[14px] font-semibold', selected ? 'text-foreground' : 'text-foreground/80')}>{label}</p>
        <div className={cn('flex size-[16px] shrink-0 items-center justify-center rounded-full border-2', selected ? 'border-primary bg-primary' : 'border-border')}>
          {selected && <div className="size-[8px] rounded-full bg-white" />}
        </div>
      </div>
      {desc && <p className="text-[13px] leading-snug text-muted-foreground">{desc}</p>}
    </button>
  )
}

function UrlField({ label, hint, value, onChange, placeholder, required, preview }: {
  label: string; hint?: string; value: string; onChange: (v: string) => void
  placeholder?: string; required?: boolean; preview?: 'square' | 'banner'
}) {
  return (
    <div>
      <label className={labelCls}>{label}{required && <span className="ml-0.5 text-red-500">*</span>}</label>
      {preview && value && (
        <div className={cn('mb-2 overflow-hidden rounded-lg border border-border bg-muted/20', preview === 'banner' ? 'h-24 w-full' : 'h-16 w-16 rounded-full')}>
          <img src={value} alt="" className="h-full w-full object-cover" onError={e => { e.currentTarget.style.display = 'none' }} />
        </div>
      )}
      <input type="url" className={inputCls} value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder || 'https://...'} />
      {hint && <p className={hintCls}>{hint}</p>}
    </div>
  )
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────

type Tab = 'details' | 'venue' | 'organizer' | 'comms' | 'seo' | 'type'

const BASE_TABS: { id: Tab; label: string; icon: typeof FileText }[] = [
  { id: 'details',   label: 'Details',         icon: FileText  },
  { id: 'venue',     label: 'Venue & Schedule', icon: MapPin    },
  { id: 'organizer', label: 'Organizer',        icon: Users     },
  { id: 'comms',     label: 'Communication',    icon: Bell      },
  { id: 'seo',       label: 'SEO & Discovery',  icon: Globe     },
]

const FIELD_TO_TAB: Readonly<Record<string, Tab>> = DETAILS_FIELD_TAB

// ─── Tab 1 — Details ─────────────────────────────────────────────────────────

function Tab1Details({ form, update, uploadContext }: { form: EventDetailsDraft; update: (p: Partial<EventDetailsDraft>) => void; uploadContext?: { uid: string; draftId: string } }) {
  const ui = (p: Partial<EventInfo>)          => update({ info:      { ...form.info, ...p } })
  const um = (p: Partial<MediaConfig>)        => update({ media:     { ...form.media, ...p } })
  const up = (p: Partial<PublicPageSettings>) => update({ publicPage:{ ...form.publicPage, ...p } })

  return (
    <div className="flex flex-col gap-3">
      {/* Event Information */}
      <SectionCard title="Event Information">
        <div className="flex flex-col gap-3">
          <div><label className={labelCls} htmlFor="rd-event-name">Event Name<Req field="rd-event-name" form={form} /></label><input id="rd-event-name" className={inputCls} maxLength={120} value={form.info.name} onChange={e => ui({ name: e.target.value })} placeholder="e.g. TechFest India 2026" /><InlineIssue field="rd-event-name" /></div>
          <div><label className={labelCls}>Tagline <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><input className={inputCls} maxLength={100} value={form.info.tagline} onChange={e => ui({ tagline: e.target.value })} placeholder="e.g. India's largest developer conference" /></div>
          <div>
            <label className={labelCls} htmlFor="rd-short-desc">Short Description <span className={hintCls.replace('mt-1 ', '')}>(shown in search &amp; cards — 300 chars)</span></label>
            <div className="relative"><textarea id="rd-short-desc" className={cn(inputCls, 'h-20 resize-none py-2 pr-14')} maxLength={300} value={form.info.shortDesc} onChange={e => ui({ shortDesc: e.target.value })} placeholder="A brief overview of your event…" /><span className="pointer-events-none absolute bottom-2 right-3 text-[12px] text-muted-foreground">{form.info.shortDesc.length}/300</span></div>
            <InlineIssue field="rd-short-desc" />
          </div>
          <div><label className={labelCls} htmlFor="rd-event-description">Full Description <span className={hintCls.replace('mt-1 ', '')}>(shown on event page — markdown supported)</span></label><textarea id="rd-event-description" className={cn(inputCls, 'h-32 resize-none py-2')} value={form.info.fullDesc} onChange={e => ui({ fullDesc: e.target.value })} placeholder="Tell attendees everything about your event…" /><InlineIssue field="rd-event-description" /></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Event Language</label>
              <select className={inputCls} value={form.info.language} onChange={e => ui({ language: e.target.value })}>
                {LANGUAGE_OPTIONS.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
              </select>
            </div>
            <div><label className={labelCls}>Dress Code <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><input className={inputCls} value={form.info.dressCode} onChange={e => ui({ dressCode: e.target.value })} placeholder="e.g. Business Formal, Smart Casual" /></div>
          </div>
        </div>
      </SectionCard>

      {/* Branding & Media */}
      <div id="rd-cover-banner" className="rounded-xl">
        <BrandingMediaSection media={form.media} onChange={um} uploadContext={uploadContext} />
        <InlineIssue field="rd-cover-banner" />
      </div>

      {/* Public Page Settings */}
      <SectionCard title="Public Page Settings" action={<span className="text-[12px] text-muted-foreground">Controls what appears on your event page</span>}>
        <div className="flex flex-col gap-3">
          {([
            ['showOrganizerInfo', 'Show Organizer Information', 'Display organizer name, logo and contact'],
            ['showSpeakers',      'Show Speakers',               'Show speaker profiles on the event page'],
            ['showSponsors',      'Show Sponsors',               'Display sponsor logos and tiers'],
            ['showVenueMap',      'Show Venue Map',              'Embed Google Maps or venue layout'],
            ['showAgenda',        'Show Agenda',                 'Display the session schedule'],
            ['showGallery',       'Show Gallery',                'Show event photo gallery'],
            ['showSocialLinks',   'Show Social Links',           'Display organizer social media links'],
            ['showAttendeeCount', 'Show Attendee Count',         'Show "X people registered" on the page'],
          ] as [keyof PublicPageSettings, string, string][]).map(([key, label, desc]) => (
            <Toggle key={key} checked={form.publicPage[key]} onChange={v => up({ [key]: v })} label={label} desc={desc} />
          ))}
        </div>
      </SectionCard>
    </div>
  )
}

// ─── Tab 2 — Venue & Schedule ─────────────────────────────────────────────────

function Tab2VenueSchedule({
  form, update, onAddSession, onEditSession, onDeleteSession, onMoveSession,
}: {
  form:            EventDetailsDraft
  update:          (p: Partial<EventDetailsDraft>) => void
  onAddSession:    (date: string, order: number) => void
  onEditSession:   (s: AgendaSession) => void
  onDeleteSession: (id: string) => void
  onMoveSession:   (id: string, dir: 'up' | 'down') => void
}) {
  const uv  = (p: Partial<VenueConfig>)         => update({ venue:    { ...form.venue, ...p } })
  const uph = (p: Partial<PhysicalVenueConfig>) => uv({ physical: { ...form.venue.physical, ...p } })
  const uon = (p: Partial<OnlineVenueConfig>)   => uv({ online:   { ...form.venue.online, ...p } })
  const ump = (p: Partial<typeof form.venue.physical.maps>) => uph({ maps: { ...form.venue.physical.maps, ...p } })
  const us  = (p: Partial<EventSchedule>)       => update({ schedule: { ...form.schedule, ...p } })

  const [showPass, setShowPass] = useState(false)
  const [showMaps, setShowMaps] = useState(false)

  const PLATFORMS = Object.entries(ONLINE_PLATFORM_LABELS).map(([id, label]) => ({ id: id as typeof form.venue.online.platform, label }))

  const isPhysical = form.venue.type === 'physical' || form.venue.type === 'hybrid'
  const isOnline   = form.venue.type === 'online'   || form.venue.type === 'hybrid'

  // Compute event days
  const days = getEventDays(form.schedule.startDate, form.schedule.endDate)
  const sessionsByDay = days.map(d => ({
    date:     d,
    sessions: form.schedule.agenda.filter(s => s.date === d || (days.length === 1 && !s.date)).sort((a, b) => a.order - b.order),
  }))
  const allSessions = form.schedule.agenda.length

  // Duration display
  const duration = (() => {
    if (!form.schedule.startDate || !form.schedule.endDate || !form.schedule.startTime || !form.schedule.endTime) return ''
    try {
      const start = new Date(`${form.schedule.startDate}T${form.schedule.startTime}`)
      const end   = new Date(`${form.schedule.endDate}T${form.schedule.endTime}`)
      const mins  = Math.max(0, (end.getTime() - start.getTime()) / 60000)
      const days  = Math.floor(mins / 1440)
      const hrs   = Math.floor((mins % 1440) / 60)
      const parts = []
      if (days > 0) parts.push(`${days} day${days > 1 ? 's' : ''}`)
      if (hrs  > 0) parts.push(`${hrs} hr${hrs > 1 ? 's' : ''}`)
      return parts.join(', ')
    } catch { return '' }
  })()

  return (
    <div className="flex flex-col gap-3">
      {/* Venue */}
      <SectionCard title="Venue & Access">
        <div className="flex flex-col gap-4">
          <p className="-mb-2 text-[13px] font-semibold text-foreground">Venue type</p>
          <div id="rd-venue-type" className="grid grid-cols-1 gap-2 rounded-xl sm:grid-cols-3">
            {([['physical','Physical',Building2,'In-person venue'],['online','Online',Video,'Virtual / live-stream'],['hybrid','Hybrid',Users,'Both physical & online']] as const).map(([id, label, Icon, desc]) => (
              <ModeCard key={id} label={label} desc={desc} selected={form.venue.type === id} onClick={() => uv({ type: id })} />
            ))}
          </div>
          <AnimatePresence>
            {isPhysical && (
              <motion.div key="physical" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
                <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/[0.02] p-4">
                  <p className="flex items-center gap-2 text-[12px] font-semibold text-foreground"><Building2 className="size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />Physical Venue</p>
                  <div><label className={labelCls} htmlFor="rd-venue-name">Venue Name<Req field="rd-venue-name" form={form} /></label><input id="rd-venue-name" className={inputCls} value={form.venue.physical.name} onChange={e => uph({ name: e.target.value })} placeholder="e.g. NSCI Dome, Mumbai" /><InlineIssue field="rd-venue-name" /></div>
                  <div><label className={labelCls}>Address Line 1</label><input className={inputCls} value={form.venue.physical.addressLine1} onChange={e => uph({ addressLine1: e.target.value })} placeholder="Street / Building name" /></div>
                  <div><label className={labelCls}>Address Line 2</label><input className={inputCls} value={form.venue.physical.addressLine2} onChange={e => uph({ addressLine2: e.target.value })} placeholder="Area / Landmark" /></div>
                  <div className="grid grid-cols-3 gap-2">
                    <div><label className={labelCls}>City</label><input className={inputCls} value={form.venue.physical.city} onChange={e => uph({ city: e.target.value })} placeholder="Mumbai" /></div>
                    <div><label className={labelCls}>State</label><input className={inputCls} value={form.venue.physical.state} onChange={e => uph({ state: e.target.value })} placeholder="Maharashtra" /></div>
                    <div><label className={labelCls}>Pincode</label><input className={inputCls} value={form.venue.physical.pincode} onChange={e => uph({ pincode: e.target.value })} placeholder="400001" /></div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div><label className={labelCls}>Country</label><input className={inputCls} value={form.venue.physical.country} onChange={e => uph({ country: e.target.value })} placeholder="India" /></div>
                    <div><label className={labelCls}>Google Maps Link</label><input type="url" className={inputCls} value={form.venue.physical.mapsLink} onChange={e => uph({ mapsLink: e.target.value })} placeholder="https://maps.google.com/..." /></div>
                  </div>
                  <div><label className={labelCls}>Getting There / Instructions <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><textarea className={cn(inputCls, 'h-16 resize-none py-2')} value={form.venue.physical.instructions} onChange={e => uph({ instructions: e.target.value })} placeholder="Parking, entry gate, nearest metro…" /></div>
                </div>
              </motion.div>
            )}
            {isOnline && (
              <motion.div key="online" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
                <div className="flex flex-col gap-3 rounded-xl border border-border bg-muted/[0.02] p-4">
                  <p className="flex items-center gap-2 text-[12px] font-semibold text-foreground"><Video className="size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />Online Platform</p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {PLATFORMS.map(p => (
                      <ModeCard key={p.id} label={p.label} selected={form.venue.online.platform === p.id} onClick={() => uon({ platform: p.id })} />
                    ))}
                  </div>
                  {form.venue.online.platform === 'custom' && (
                    <div><label className={labelCls}>Platform Name</label><input className={inputCls} value={form.venue.online.platformCustomName} onChange={e => uon({ platformCustomName: e.target.value })} placeholder="e.g. Hopin, StreamYard" /></div>
                  )}
                  <div>
                    <label className={labelCls} htmlFor="rd-meeting-url">Meeting URL<Req field="rd-meeting-url" form={form} /></label>
                    <input id="rd-meeting-url" type="url" className={inputCls} value={form.venue.online.meetingUrl} onChange={e => uon({ meetingUrl: e.target.value })} placeholder="https://zoom.us/j/..." />
                    <InlineIssue field="rd-meeting-url" />
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div><label className={labelCls}>Meeting ID <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><input className={inputCls} value={form.venue.online.meetingId} onChange={e => uon({ meetingId: e.target.value })} /></div>
                    <div>
                      <label className={labelCls}>Passcode <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label>
                      <input className={inputCls} type={showPass ? 'text' : 'password'} value={form.venue.online.passcode} onChange={e => uon({ passcode: e.target.value })} />
                      <button type="button" onClick={() => setShowPass(v => !v)} className="mt-1 text-[12px] text-primary hover:underline">{showPass ? 'Hide' : 'Show'} passcode</button>
                    </div>
                  </div>
                  <Toggle checked={form.venue.online.revealAfterRegistration} onChange={v => uon({ revealAfterRegistration: v })} label="Reveal meeting link after registration" desc="The link, meeting ID and passcode are emailed to confirmed attendees only, never shown publicly" />
                  <div><label className={labelCls}>Join Instructions <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><textarea className={cn(inputCls, 'h-16 resize-none py-2')} value={form.venue.online.joinInstructions} onChange={e => uon({ joinInstructions: e.target.value })} placeholder="Steps to join the session…" /></div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          {/* Venue Maps sub-section */}
          {isPhysical && (
            <div className="overflow-hidden rounded-xl border border-border">
              <button type="button" onClick={() => setShowMaps(v => !v)} className="flex w-full items-center justify-between px-4 py-3 transition-colors hover:bg-muted/[0.03]">
                <div className="flex items-center gap-2"><MapPin className="size-3.5 text-muted-foreground/50" aria-hidden /><p className="text-[14px] font-medium text-foreground">Venue Maps &amp; Layout <span className="ml-1 text-[12px] font-normal text-muted-foreground">(Optional)</span></p></div>
                <ChevronDown className={cn('size-4 text-muted-foreground transition-transform duration-200', showMaps && 'rotate-180')} aria-hidden />
              </button>
              <AnimatePresence>
                {showMaps && (
                  <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden border-t border-border">
                    <div className="flex flex-col gap-3 p-4">
                      <div className="flex items-start gap-2 rounded-lg border border-primary/10 bg-primary/[0.04] px-3 py-2"><Info className="mt-0.5 size-3.5 shrink-0 text-primary/70" aria-hidden /><p className="text-[13px] text-muted-foreground">Upload map images to help attendees navigate on the day.</p></div>
                      <ImageAssetInput label="Venue / Hall Layout" value={form.venue.physical.maps.layoutImageUrl} onChange={v => ump({ layoutImageUrl: v })} hint="Floor plan or hall layout image — PNG / JPG" />
                      <ImageAssetInput label="Parking Map" value={form.venue.physical.maps.parkingMapUrl} onChange={v => ump({ parkingMapUrl: v })} hint="Parking area map image" />
                      <ImageAssetInput label="Entry Gate Map" value={form.venue.physical.maps.entryGateMapUrl} onChange={v => ump({ entryGateMapUrl: v })} hint="Entry gate or directions map image" />
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </div>
      </SectionCard>

      {/* Event Schedule */}
      <SectionCard title="Event Schedule">
        <div className="flex flex-col gap-3">
          <div>
            <label className={labelCls}>Timezone</label>
            <select className={inputCls} value={form.schedule.timezone} onChange={e => us({ timezone: e.target.value })}>
              {TIMEZONE_OPTIONS.map(tz => <option key={tz.id} value={tz.id}>{tz.label}</option>)}
            </select>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className={labelCls} htmlFor="rd-start-date">Start Date<Req field="rd-start-date" form={form} /></label><input id="rd-start-date" type="date" className={inputCls} value={form.schedule.startDate} onChange={e => us({ startDate: e.target.value })} /><InlineIssue field="rd-start-date" /></div>
            <div><label className={labelCls} htmlFor="rd-start-time">Start Time<Req field="rd-start-time" form={form} /></label><input id="rd-start-time" type="time" className={inputCls} value={form.schedule.startTime} onChange={e => us({ startTime: e.target.value })} /><InlineIssue field="rd-start-time" /></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><label className={labelCls} htmlFor="rd-end-date">End Date<Req field="rd-end-date" form={form} /></label><input id="rd-end-date" type="date" className={inputCls} value={form.schedule.endDate} onChange={e => us({ endDate: e.target.value })} /><InlineIssue field="rd-end-date" /></div>
            <div><label className={labelCls} htmlFor="rd-end-time">End Time<Req field="rd-end-time" form={form} /></label><input id="rd-end-time" type="time" className={inputCls} value={form.schedule.endTime} onChange={e => us({ endTime: e.target.value })} /><InlineIssue field="rd-end-time" /></div>
          </div>
          {duration && (
            <div className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/[0.03] px-3 py-2">
              <Clock className="size-3.5 shrink-0 text-muted-foreground/50" aria-hidden />
              <p className="text-[12px] text-muted-foreground">Duration: <span className="font-semibold text-foreground">{duration}</span></p>
            </div>
          )}
          <div><label className={labelCls}>Doors Open Time <span className={hintCls.replace('mt-1 ', '')}>(optional)</span></label><input type="time" className={inputCls} value={form.schedule.doorsOpenTime} onChange={e => us({ doorsOpenTime: e.target.value })} /></div>
        </div>
      </SectionCard>

      {/* Agenda Builder */}
      <SectionCard title="Agenda" action={<span className="text-[12px] text-muted-foreground">{allSessions} session{allSessions !== 1 ? 's' : ''}</span>}>
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-2 rounded-lg border border-primary/10 bg-primary/[0.04] px-3 py-2">
            <Info className="mt-0.5 size-3.5 shrink-0 text-primary/70" aria-hidden />
            <p className="text-[13px] text-muted-foreground">Agenda appears on your public event page. Add sessions, breaks and panels.</p>
          </div>
          {days.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <Calendar className="size-8 text-muted-foreground/20" aria-hidden />
              <p className="text-[14px] font-semibold text-foreground">Set event dates first</p>
              <p className="text-[12px] text-muted-foreground">Add start and end dates above to build your agenda.</p>
            </div>
          ) : (
            days.map((date, dayIdx) => {
              const daySessions = sessionsByDay[dayIdx]?.sessions ?? []
              return (
                <div key={date} className="overflow-hidden rounded-xl border border-border">
                  {days.length > 1 && (
                    <div className="border-b border-border/70 bg-muted/[0.04] px-4 py-2">
                      <p className="text-[14px] font-semibold text-foreground">{formatDayLabel(date, dayIdx)}</p>
                    </div>
                  )}
                  {daySessions.length > 0 && (
                    <div>
                      {daySessions.map((sess, sIdx) => (
                        <div key={sess.id} className="flex items-center gap-2 border-b border-border/30 px-3 py-2 last:border-0 hover:bg-muted/[0.03]">
                          <GripVertical className="size-3 shrink-0 text-muted-foreground/25" aria-hidden />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[13px] font-medium text-foreground">{fmtTime(sess.startTime)}–{fmtTime(sess.endTime)}</span>
                              <span className="rounded-full bg-muted/60 px-1.5 py-px text-[12px] font-medium text-muted-foreground">{SESSION_TYPE_LABELS[sess.type]}</span>
                              <span className="truncate text-[12px] text-foreground">{sess.title || <em className="text-muted-foreground/40">Untitled</em>}</span>
                              {sess.location && <span className="text-[12px] text-muted-foreground">· {sess.location}</span>}
                            </div>
                          </div>
                          <div className="flex items-center gap-0.5">
                            <button type="button" disabled={sIdx === 0} onClick={() => onMoveSession(sess.id, 'up')} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-muted/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-20"><ChevronUp className="size-3.5" aria-hidden /></button>
                            <button type="button" disabled={sIdx === daySessions.length - 1} onClick={() => onMoveSession(sess.id, 'down')} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-muted/50 hover:text-foreground disabled:pointer-events-none disabled:opacity-20"><ChevronDown className="size-3.5" aria-hidden /></button>
                            <button type="button" onClick={() => onEditSession(sess)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-primary/10 hover:text-primary"><Pencil className="size-3" aria-hidden /></button>
                            <button type="button" onClick={() => onDeleteSession(sess.id)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="px-3 py-2">
                    <button type="button" onClick={() => onAddSession(date, daySessions.length)}
                      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/20 text-[12px] text-primary/70 hover:border-primary/40 hover:bg-primary/[0.02]')}>
                      <Plus className="size-3" aria-hidden />
                      {days.length > 1 ? `Add Session to ${formatDayLabel(date, dayIdx)}` : 'Add Session'}
                    </button>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </SectionCard>
    </div>
  )
}

// ─── Tab 3 — Organizer & Support ──────────────────────────────────────────────

function Tab3Organizer({ form, update }: { form: EventDetailsDraft; update: (p: Partial<EventDetailsDraft>) => void }) {
  const uo = (p: Partial<OrganizerInfo>) => update({ organizer: { ...form.organizer, ...p } })
  const usc = (p: Partial<typeof form.organizer.social>) => uo({ social: { ...form.organizer.social, ...p } })
  const urw = (p: Partial<typeof form.support.refundWindow>) => update({ support: { ...form.support, refundWindow: { ...form.support.refundWindow, ...p } } })
  const usp = (p: Partial<SupportConfig>) => update({ support: { ...form.support, ...p } })

  return (
    <div className="flex flex-col gap-3">
      <SectionCard title="Organizer Information">
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls} htmlFor="rd-organizer-name">Organizer Name<Req field="rd-organizer-name" form={form} /></label><input id="rd-organizer-name" className={inputCls} value={form.organizer.name} onChange={e => uo({ name: e.target.value })} placeholder="e.g. TechFest Foundation" /><InlineIssue field="rd-organizer-name" /></div>
            <div><label className={labelCls} htmlFor="rd-organizer-email">Organizer Email<Req field="rd-organizer-email" form={form} /></label><input id="rd-organizer-email" type="email" className={inputCls} value={form.organizer.email} onChange={e => uo({ email: e.target.value })} placeholder="organizer@example.com" /><InlineIssue field="rd-organizer-email" /></div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls} htmlFor="rd-organizer-phone">Organizer Mobile (WhatsApp)</label><input id="rd-organizer-phone" type="tel" className={inputCls} value={form.organizer.phone} onChange={e => uo({ phone: e.target.value })} placeholder="+91 9800000000" /><InlineIssue field="rd-organizer-phone" /></div>
            <div><label className={labelCls}>Website</label><input type="url" className={inputCls} value={form.organizer.website} onChange={e => uo({ website: e.target.value })} placeholder="https://your-org.com" /></div>
          </div>
          <ImageAssetInput label="Organizer Logo" value={form.organizer.logoUrl} onChange={v => uo({ logoUrl: v })} hint="Square PNG / JPG — 300 × 300 px recommended" shape="square" maxDim={600} targetKB={150} />
          <p className={labelCls + ' !mb-0 mt-1'}>Social Media</p>
          <div className="grid grid-cols-2 gap-2">
            {([
              ['facebook',  'Facebook URL',  'https://facebook.com/...'],
              ['instagram', 'Instagram URL', 'https://instagram.com/...'],
              ['linkedin',  'LinkedIn URL',  'https://linkedin.com/company/...'],
              ['youtube',   'YouTube URL',   'https://youtube.com/@...'],
              ['twitter',   'Twitter/X URL', 'https://twitter.com/...'],
            ] as [keyof typeof form.organizer.social, string, string][]).filter(([k]) => k !== 'hashtags').map(([key, label, ph]) => (
              <div key={key}><label className={labelCls}>{label}</label><input type="url" className={inputCls} value={form.organizer.social[key] as string} onChange={e => usc({ [key]: e.target.value })} placeholder={ph} /></div>
            ))}
          </div>
          <div>
            <label className={labelCls}>Event Hashtags <span className={hintCls.replace('mt-1 ', '')}>(comma-separated)</span></label>
            <input className={inputCls} value={form.organizer.social.hashtags.join(', ')} onChange={e => usc({ hashtags: e.target.value.split(',').map(h => h.trim()).filter(Boolean) })} placeholder="TechConf2026, RegisterDesk, Innovation" />
          </div>
        </div>
      </SectionCard>

      <SectionCard title="Contact & Support">
        <div className="flex flex-col gap-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls} htmlFor="rd-support-email">Support Email</label><input id="rd-support-email" type="email" className={inputCls} value={form.support.supportEmail} onChange={e => usp({ supportEmail: e.target.value })} placeholder="support@yourorg.com" /><InlineIssue field="rd-support-email" /></div>
            <div><label className={labelCls}>Support Phone</label><input type="tel" className={inputCls} value={form.support.supportPhone} onChange={e => usp({ supportPhone: e.target.value })} /></div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>FAQ URL</label><input type="url" className={inputCls} value={form.support.faqUrl} onChange={e => usp({ faqUrl: e.target.value })} /></div>
            <div><label className={labelCls}>Terms &amp; Conditions URL</label><input type="url" className={inputCls} value={form.support.termsUrl} onChange={e => usp({ termsUrl: e.target.value })} /></div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>Refund Policy URL</label><input type="url" className={inputCls} value={form.support.refundPolicyUrl} onChange={e => usp({ refundPolicyUrl: e.target.value })} /></div>
            <div><label className={labelCls}>Privacy Policy URL</label><input type="url" className={inputCls} value={form.support.privacyPolicyUrl} onChange={e => usp({ privacyPolicyUrl: e.target.value })} /></div>
          </div>
          <Toggle checked={!form.support.refundWindow.useExternalPolicyUrl} onChange={v => urw({ useExternalPolicyUrl: !v })} label="Set structured refund window" desc="Define refund rules directly in the platform" />
          <AnimatePresence>
            {!form.support.refundWindow.useExternalPolicyUrl && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
                <div className="grid gap-3 rounded-lg border border-border/60 bg-muted/[0.03] p-3 sm:grid-cols-3">
                  <div><label className={labelCls}>Full refund until</label><div className="flex items-center gap-1"><input type="number" min={0} className={inputCls} value={form.support.refundWindow.fullRefundDaysBefore ?? ''} onChange={e => urw({ fullRefundDaysBefore: e.target.value ? Number(e.target.value) : null })} /><span className="shrink-0 text-[12px] text-muted-foreground">days before</span></div></div>
                  <div><label className={labelCls}>50% refund until</label><div className="flex items-center gap-1"><input type="number" min={0} className={inputCls} value={form.support.refundWindow.partialRefundDaysBefore ?? ''} onChange={e => urw({ partialRefundDaysBefore: e.target.value ? Number(e.target.value) : null })} /><span className="shrink-0 text-[12px] text-muted-foreground">days before</span></div></div>
                  <div><label className={labelCls}>No refund after</label><div className="flex items-center gap-1"><input type="number" min={0} className={inputCls} value={form.support.refundWindow.noRefundDaysBefore ?? ''} onChange={e => urw({ noRefundDaysBefore: e.target.value ? Number(e.target.value) : null })} /><span className="shrink-0 text-[12px] text-muted-foreground">days before</span></div></div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </SectionCard>
    </div>
  )
}

// ─── Tab 4 — Communication ────────────────────────────────────────────────────

function Tab4Communication({ form, update }: { form: EventDetailsDraft; update: (p: Partial<EventDetailsDraft>) => void }) {
  const uc  = (p: Partial<CommunicationConfig>) => update({ communication: { ...form.communication, ...p } })
  const ucf = (p: Partial<typeof form.communication.confirmation>) => uc({ confirmation: { ...form.communication.confirmation, ...p } })

  const CHANNELS: { id: CommChannel; label: string }[] = [
    { id: 'email',    label: 'Email'    },
    { id: 'whatsapp', label: 'WhatsApp' },
    ...(SMS_AVAILABLE ? [{ id: 'sms' as CommChannel, label: 'SMS' }] : []),
  ]

  const toggleChannel = (ch: CommChannel) => {
    const cur = form.communication.confirmation.channels
    ucf({ channels: cur.includes(ch) ? cur.filter(c => c !== ch) : [...cur, ch] })
  }

  return (
    <div className="flex flex-col gap-3">
      <SectionCard title="Registration Confirmation">
        <div className="flex flex-col gap-4">
          <div>
            <p className={labelCls}>Notification Channels</p>
            <div id="rd-confirmation-channels" className="flex flex-wrap gap-2 rounded-lg">
              {CHANNELS.map(ch => {
                const on = form.communication.confirmation.channels.includes(ch.id)
                return (
                  <button key={ch.id} type="button" onClick={() => toggleChannel(ch.id)}
                    className={cn('flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] font-medium transition-colors', on ? 'border-primary bg-primary/10 text-primary' : 'border-border text-muted-foreground hover:border-primary/40')}>
                    {on && <Check className="size-3" aria-hidden />}{ch.label}
                  </button>
                )
              })}
            </div>
            <InlineIssue field="rd-confirmation-channels" />
          </div>
          <Toggle checked={form.communication.confirmation.calendarInvite}   onChange={v => ucf({ calendarInvite: v })}   label="Send Calendar Invite (.ics)" desc="Attached to the confirmation email for easy calendar add" />
          <Toggle checked={form.communication.confirmation.generateQrTicket} onChange={v => ucf({ generateQrTicket: v })} label="Generate QR E-Ticket" desc="A unique QR code per registration included in confirmation" />
        </div>
      </SectionCard>

      {/* RD-EVENT-02 S1C (H3): custom reminder scheduling is not consumed by the production
          reminder engine (lib/reminders/scheduler.ts materializes only platform auto-reminders,
          never communication.reminders). The builder is therefore shown as an informational,
          non-editable "Coming Soon" section so the UI never implies a schedule is active. */}
      <SectionCard
        title="Reminder Schedule"
        action={<span className="rounded-full bg-muted px-2 py-0.5 text-[12px] font-semibold text-muted-foreground">Coming Soon</span>}
      >
        <div className="flex items-start gap-3 rounded-xl border border-border/60 bg-muted/[0.03] px-4 py-3.5">
          <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground/60" aria-hidden />
          <div>
            <p className="text-[13px] font-semibold text-foreground">Custom reminder scheduling isn&apos;t available yet</p>
            <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">
              Scheduling your own reminder messages before an event is coming soon. Custom reminder
              schedules are not sent automatically yet, so there&apos;s nothing to configure here for now.
            </p>
          </div>
        </div>
      </SectionCard>

      <div className="flex items-start gap-3 rounded-xl border border-blue-200/60 bg-blue-50/50 px-4 py-3.5">
        <Info className="mt-0.5 size-4 shrink-0 text-blue-500" aria-hidden />
        <div>
          <p className="text-[13px] font-semibold text-blue-900">Advanced Communication Settings</p>
          <p className="mt-0.5 text-[12px] leading-relaxed text-blue-700">
            Default notification templates will be used during registration and reminders. You can customise email templates, WhatsApp templates, and certificates from the <span className="font-medium">Communications</span> module after the event is created.
          </p>
        </div>
      </div>
    </div>
  )
}

// ─── Tab 5 — SEO & Discovery ──────────────────────────────────────────────────

function Tab5SEO({ form, update, slugLocked = false }: {
  form: EventDetailsDraft
  update: (p: Partial<EventDetailsDraft>) => void
  slugLocked?: boolean
}) {
  const us = (p: Partial<SeoConfig>) => update({ seo: { ...form.seo, ...p } })
  const [seoPreviewTab, setSeoPreviewTab] = useState<'google'|'social'>('google')

  const slug     = form.seo.urlSlug   || form.info.name && slugify(form.info.name)
  const title    = form.seo.metaTitle || form.info.name
  const desc     = form.seo.metaDescription || form.info.shortDesc
  const imgUrl   = form.seo.shareImageUrl || form.media.coverBanner.value

  return (
    <div className="flex flex-col gap-3">
      <SectionCard title="Event URL &amp; SEO">
        <div className="flex flex-col gap-3">
          <div>
            <label className={labelCls} htmlFor="rd-event-slug">Event URL Slug<Req field="rd-event-slug" form={form} /></label>
            <div className="flex items-center gap-0 overflow-hidden rounded-lg border border-border focus-within:border-primary/50 focus-within:ring-2 focus-within:ring-primary/20">
              <span className="shrink-0 whitespace-nowrap bg-muted/40 px-3 py-2 text-[12px] text-muted-foreground">registerdesk.co/e/</span>
              {/* Published: the slug is the live page's address and its Firestore id. It is
                  displayed, never edited — `readOnly` rather than `disabled` so it stays
                  selectable and copyable, and the coercing onChange is not attached at all. */}
              <input
                id="rd-event-slug"
                className={cn('h-9 flex-1 px-2 text-[13px] outline-none',
                  slugLocked ? 'bg-muted/40 text-muted-foreground' : 'bg-background text-foreground')}
                value={form.seo.urlSlug}
                readOnly={slugLocked}
                aria-readonly={slugLocked || undefined}
                onChange={slugLocked ? undefined : e => us({ urlSlug: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })}
                placeholder="event-name-2026"
              />
              {!slugLocked && (
                <button type="button" onClick={() => us({ urlSlug: slugify(form.info.name) })} className="mr-1 flex items-center gap-1 rounded px-2 py-1 text-[12px] text-primary hover:bg-primary/10">
                  <RefreshCw className="size-3" aria-hidden />Auto
                </button>
              )}
            </div>
            {slugLocked
              // Historical slugs may contain uppercase (publish used to append the draft id
              // verbatim). That is not an error the organizer can or should act on — the
              // address is already live — so the lowercase rule is not applied here.
              ? <p className="mt-1 text-[12px] text-muted-foreground">This event is live — its URL is fixed and cannot be changed.</p>
              : form.seo.urlSlug && !EVENT_SLUG_PATTERN.test(form.seo.urlSlug) && <p className="mt-1 text-[12px] text-red-500">Only lowercase letters, numbers and hyphens allowed.</p>}
            <InlineIssue field="rd-event-slug" />
          </div>
          <div>
            <div className="flex items-center justify-between"><label className={labelCls}>Meta Title</label><span className="text-[12px] text-muted-foreground">{(form.seo.metaTitle || title).length}/60</span></div>
            <input className={inputCls} maxLength={60} value={form.seo.metaTitle} onChange={e => us({ metaTitle: e.target.value })} placeholder={form.info.name || 'Your event name'} />
          </div>
          <div>
            <div className="flex items-center justify-between"><label className={labelCls} htmlFor="rd-meta-description">Meta Description</label><span className="text-[12px] text-muted-foreground">{(form.seo.metaDescription || desc).length}/160</span></div>
            <textarea id="rd-meta-description" className={cn(inputCls, 'h-20 resize-none py-2')} maxLength={160} value={form.seo.metaDescription} onChange={e => us({ metaDescription: e.target.value })} placeholder={form.info.shortDesc || 'Brief event description for search results'} />
            <InlineIssue field="rd-meta-description" />
          </div>
          <div>
            <label className={labelCls}>Keywords <span className={hintCls.replace('mt-1 ', '')}>(comma-separated)</span></label>
            <input className={inputCls} value={form.seo.keywords.join(', ')} onChange={e => us({ keywords: e.target.value.split(',').map(k => k.trim()).filter(Boolean) })} placeholder="conference, technology, Mumbai, 2026" />
          </div>
          <UrlField label="Social Share Image" value={form.seo.shareImageUrl} onChange={v => us({ shareImageUrl: v })} hint="Defaults to cover banner — 1200×630 px recommended" preview="banner" />
          <div>
            <p className={labelCls}>UTM Tracking <span className={hintCls.replace('mt-1 ', '')}>(optional — appended to share links)</span></p>
            <div className="grid grid-cols-3 gap-2">
              <div><label className={hintCls + ' !mt-0'}>Source</label><input className={inputCls} value={form.seo.utmSource} onChange={e => us({ utmSource: e.target.value })} placeholder="facebook" /></div>
              <div><label className={hintCls + ' !mt-0'}>Medium</label><input className={inputCls} value={form.seo.utmMedium} onChange={e => us({ utmMedium: e.target.value })} placeholder="social" /></div>
              <div><label className={hintCls + ' !mt-0'}>Campaign</label><input className={inputCls} value={form.seo.utmCampaign} onChange={e => us({ utmCampaign: e.target.value })} placeholder="launch" /></div>
            </div>
          </div>
        </div>
      </SectionCard>

      {/* Live Preview */}
      <SectionCard title="Live Preview">
        <div className="mb-3 flex border-b border-border/60">
          {(['google','social'] as const).map(t => (
            <button key={t} type="button" onClick={() => setSeoPreviewTab(t)}
              className={cn('border-b-2 px-4 py-2 text-[12px] font-medium transition-colors', seoPreviewTab === t ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground')}>
              {t === 'google' ? 'Google Search' : 'Social Card'}
            </button>
          ))}
        </div>
        {seoPreviewTab === 'google' ? (
          <div className="rounded-lg border border-border/60 bg-card p-4">
            <p className="mb-1 text-[12px] text-emerald-600">registerdesk.co › e › {slug || 'your-event'}</p>
            <p className="mb-0.5 text-[16px] font-medium leading-snug text-blue-600 hover:underline cursor-pointer">{(title || 'Your Event Name').slice(0, 60)}</p>
            <p className="text-[12px] leading-relaxed text-muted-foreground">{(desc || 'Add a short description to improve click-through from search results.').slice(0, 160)}</p>
          </div>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border/60">
            <div className="relative h-40 w-full bg-muted/30">
              {imgUrl ? <img src={imgUrl} alt="" className="h-full w-full object-cover" onError={e => { e.currentTarget.style.display = 'none' }} /> : <div className="flex h-full items-center justify-center"><p className="text-[12px] text-muted-foreground/50">No image — add a cover banner or share image</p></div>}
            </div>
            <div className="border-t border-border/60 bg-card p-3">
              <p className="text-[12px] uppercase tracking-wider text-muted-foreground/60">registerdesk.co</p>
              <p className="mt-0.5 text-[15px] font-semibold text-foreground">{(title || 'Your Event Name').slice(0, 60)}</p>
              <p className="mt-0.5 text-[13px] leading-snug text-muted-foreground">{(desc || 'Event description').slice(0, 100)}</p>
            </div>
          </div>
        )}
      </SectionCard>

    </div>
  )
}

// ─── Tab 6 — Dynamic Event-Type Sections ──────────────────────────────────────

type SpeakerCtx = 'conference' | 'workshop' | 'cultural' | 'awards'

function Tab6Dynamic({
  form, update, tab6Config,
  onAddSpeaker, onEditSpeaker, onAddSponsor, onEditSponsor, onDeleteSponsor, sponsorError,
}: {
  form:          EventDetailsDraft
  update:        (p: Partial<EventDetailsDraft>) => void
  tab6Config:    Tab6Config
  onAddSpeaker:  (ctx: SpeakerCtx) => void
  onEditSpeaker: (s: Speaker, ctx: SpeakerCtx) => void
  onAddSponsor:  () => void
  onEditSponsor: (s: Sponsor) => void
  onDeleteSponsor: (id: string) => void
  sponsorError:  string | null
}) {
  const utd = (d: typeof form.typeDetails) => update({ typeDetails: d })
  const t   = tab6Config.sectionType

  const SpeakerList = ({ speakers, ctx, onDelete }: { speakers: Speaker[]; ctx: SpeakerCtx; onDelete: (id: string) => void }) => (
    <div>
      {speakers.length === 0 ? (
        <div className="mb-3 flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-muted/[0.03] py-8 text-center">
          <Mic className="size-6 text-muted-foreground/30" aria-hidden />
          <p className="text-[12px] text-muted-foreground">
            No {ctx === 'workshop' ? 'trainers' : ctx === 'cultural' ? 'artists' : ctx === 'awards' ? 'judges' : 'speakers'} added yet
          </p>
        </div>
      ) : (
        <div className="mb-3 overflow-hidden rounded-xl border border-border">
          {speakers.map((s) => (
            <div key={s.id} className="flex items-center gap-3 border-b border-border/30 px-4 py-2.5 last:border-0 hover:bg-muted/[0.03]">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[12px] font-bold text-primary">{s.name?.[0]?.toUpperCase() || '?'}</div>
              <div className="min-w-0 flex-1"><p className="truncate text-[14px] font-medium text-foreground">{s.name || 'Unnamed'}</p><p className="text-[13px] text-muted-foreground">{[s.title, s.company].filter(Boolean).join(' · ')}</p></div>
              <div className="flex items-center gap-0.5">
                <button type="button" onClick={() => onEditSpeaker(s, ctx)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-primary/10 hover:text-primary"><Pencil className="size-3" aria-hidden /></button>
                <button type="button" onClick={() => onDelete(s.id)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
              </div>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => onAddSpeaker(ctx)} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'gap-1.5 text-primary')}><Plus className="size-3.5" aria-hidden />Add New</button>
        <button type="button" disabled className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'gap-1.5 cursor-not-allowed opacity-40')}><Upload className="size-3.5" aria-hidden />Select from Library <span className="ml-1 text-[9px] font-semibold uppercase">Soon</span></button>
      </div>
    </div>
  )

  // ── Shared Sponsors section — the sponsors the public page shows (RD-PEOPLE-01) ───────────────
  // resolveSponsors: canonical, else legacy before ownership; malformed / unnamed records are not
  // listed (they are preserved on save, never rendered — a null entry used to crash this list).
  const sponsorList = resolveSponsors(form).sponsors
  const SponsorListSection = () => (
    <SectionCard title="Sponsors">
      <div>
        {sponsorError && (
          <p role="alert" data-testid="sponsor-edit-error" className="mb-3 text-[13px] text-red-600">{sponsorError}</p>
        )}
        {sponsorList.length === 0 ? (
          <div className="mb-3 flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-muted/[0.03] py-8 text-center">
            <Star className="size-6 text-muted-foreground/30" aria-hidden />
            <p className="text-[12px] text-muted-foreground">No sponsors added yet</p>
          </div>
        ) : (
          <div className="mb-3 overflow-hidden rounded-xl border border-border">
            {sponsorList.map(s => (
              <div key={s.id} className="flex items-center gap-3 border-b border-border/30 px-4 py-2.5 last:border-0 hover:bg-muted/[0.03]">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-[14px] font-medium text-foreground">{s.name}</p>
                  <p className="text-[13px] text-muted-foreground">{SPONSOR_TIER_LABELS[s.tier]}</p>
                </div>
                <div className="flex items-center gap-0.5">
                  <button type="button" onClick={() => onEditSponsor(s)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-primary/10 hover:text-primary"><Pencil className="size-3" aria-hidden /></button>
                  <button type="button" onClick={() => onDeleteSponsor(s.id)} className="flex size-6 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
              </div>
            ))}
          </div>
        )}
        <button type="button" onClick={onAddSponsor} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'gap-1.5 text-primary')}>
          <Plus className="size-3.5" aria-hidden />Add Sponsor
        </button>
      </div>
    </SectionCard>
  )

  // ── Type-specific content (assigned; rendered alongside shared sponsors) ────
  let typeContent: React.ReactNode = null

  if (t === 'conference') {
    const conf = (form.typeDetails ?? makeBlankTypeDetails('conference')) as ConferenceDetails
    const setConf = (p: Partial<ConferenceDetails>) => utd({ ...conf, ...p })
    typeContent = (
      <>
        <SectionCard title="Speakers"><SpeakerList speakers={conf.speakers} ctx="conference" onDelete={id => setConf({ speakers: conf.speakers.filter(s => s.id !== id) })} /></SectionCard>
        <SectionCard title="Conference Tracks">
          <div>
            {conf.tracks.map(tr => (
              <div key={tr.id} className="flex items-center gap-3 border-b border-border/30 py-2 last:border-0">
                <input type="color" className="h-7 w-8 cursor-pointer rounded border border-border p-0.5" value={tr.color} onChange={e => setConf({ tracks: conf.tracks.map(tk => tk.id === tr.id ? { ...tk, color: e.target.value } : tk) })} />
                <input className={cn(inputCls, 'flex-1')} value={tr.name} onChange={e => setConf({ tracks: conf.tracks.map(tk => tk.id === tr.id ? { ...tk, name: e.target.value } : tk) })} placeholder="Track name" />
                <button type="button" onClick={() => setConf({ tracks: conf.tracks.filter(tt => tt.id !== tr.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
              </div>
            ))}
            <button type="button" onClick={() => setConf({ tracks: [...conf.tracks, { id: makeTrackId(), name: '', color: '#6366f1' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'mt-2 gap-1.5 border-dashed border-primary/30 text-primary/70 w-full')}><Plus className="size-3" aria-hidden />Add Track</button>
          </div>
        </SectionCard>
      </>
    )
  }

  else if (t === 'sports_running') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('sports_running')) as import('@/components/wizard/eventDetailsConfig').SportsRunningDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <>
      <SectionCard title="Running Event Details">
        <div className="flex flex-col gap-3">
          <UrlField label="Route Map URL" value={d.routeMapUrl} onChange={v => set({ routeMapUrl: v })} />
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>Reporting Time</label><input className={inputCls} value={d.reportingTime} onChange={e => set({ reportingTime: e.target.value })} placeholder="e.g. 5:00 AM at Start Line" /></div>
            <div><label className={labelCls}>Kit Collection Date</label><input type="date" className={inputCls} value={d.kitCollectionDate} onChange={e => set({ kitCollectionDate: e.target.value })} /></div>
          </div>
          <div><label className={labelCls}>Kit Collection Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.kitCollectionInfo} onChange={e => set({ kitCollectionInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Bag Deposit Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.bagDepositInfo} onChange={e => set({ bagDepositInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Medical Support Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.medicalSupportInfo} onChange={e => set({ medicalSupportInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Hydration Points</label><input className={inputCls} value={d.hydrationPoints} onChange={e => set({ hydrationPoints: e.target.value })} placeholder="e.g. Every 2.5 km, km 5, km 10, km 15" /></div>
          <div><label className={labelCls}>Start Line Info</label><input className={inputCls} value={d.startLineInfo} onChange={e => set({ startLineInfo: e.target.value })} /></div>
          <UrlField label="Rules URL" value={d.rulesUrl} onChange={v => set({ rulesUrl: v })} />
        </div>
      </SectionCard>
      <WaiverSection requireWaiver={d.requireWaiver === true} waiverText={d.waiverText ?? ''} onChange={set} />
      </>
    )
  }

  else if (t === 'sports_team' || t === 'sports_cycling' || t === 'sports_generic') {
    const d = (form.typeDetails ?? makeBlankTypeDetails(t)) as import('@/components/wizard/eventDetailsConfig').TeamSportDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <>
      <SectionCard title={t === 'sports_cycling' ? 'Cycling Details' : 'Match Details'}>
        <div className="flex flex-col gap-3">
          <div><label className={labelCls}>{t === 'sports_cycling' ? 'Route Info' : 'Ground / Court Info'}</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.groundInfo} onChange={e => set({ groundInfo: e.target.value })} /></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>Format</label><input className={inputCls} value={d.matchFormat} onChange={e => set({ matchFormat: e.target.value })} placeholder={t === 'sports_cycling' ? 'e.g. Gran Fondo' : 'e.g. Knockout, League'} /></div>
            <div><label className={labelCls}>Team Size</label><input type="number" min={1} className={inputCls} value={d.teamSize ?? ''} onChange={e => set({ teamSize: e.target.value ? Number(e.target.value) : null })} placeholder="e.g. 11" /></div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>Match Duration</label><input className={inputCls} value={d.matchDuration} onChange={e => set({ matchDuration: e.target.value })} placeholder="e.g. 45 minutes each half" /></div>
            <UrlField label="Rules URL" value={d.rulesUrl} onChange={v => set({ rulesUrl: v })} />
          </div>
        </div>
      </SectionCard>
      <WaiverSection requireWaiver={d.requireWaiver === true} waiverText={d.waiverText ?? ''} onChange={set} />
      </>
    )
  }

  else if (t === 'workshop') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('workshop')) as WorkshopDetails
    const set = (p: Partial<WorkshopDetails>) => utd({ ...d, ...p })
    typeContent = (
      <>
        <SectionCard title="Trainers"><SpeakerList speakers={d.trainers} ctx="workshop" onDelete={id => set({ trainers: d.trainers.filter(s => s.id !== id) })} /></SectionCard>
        <SectionCard title="Workshop Details">
          <div className="flex flex-col gap-3">
            <div><label className={labelCls}>Prerequisites</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.prerequisites} onChange={e => set({ prerequisites: e.target.value })} /></div>
            <div><label className={labelCls}>Learning Outcomes <span className={hintCls.replace('mt-1 ','')}>(one per line)</span></label><textarea className={cn(inputCls,'h-24 resize-none py-2')} value={d.learningOutcomes.join('\n')} onChange={e => set({ learningOutcomes: e.target.value.split('\n') })} /></div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><label className={labelCls}>Materials Included</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.materialsIncluded} onChange={e => set({ materialsIncluded: e.target.value })} /></div>
              <div><label className={labelCls}>Software Required</label><input className={inputCls} value={d.softwareRequired} onChange={e => set({ softwareRequired: e.target.value })} /><div><label className={labelCls + ' mt-2'}>Batch Size</label><input type="number" min={1} className={inputCls} value={d.batchSize ?? ''} onChange={e => set({ batchSize: e.target.value ? Number(e.target.value) : null })} /></div></div>
            </div>
            <Toggle checked={d.hasCertificate ?? false} onChange={v => set({ hasCertificate: v })} label="Issue Certificate" desc="Award a certificate of completion to attendees who meet eligibility criteria" />
          </div>
        </SectionCard>
      </>
    )
  }

  // ── Meetup ────────────────────────────────────────────────────────────────
  else if (t === 'meetup_founder') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('meetup_founder')) as import('@/components/wizard/eventDetailsConfig').MeetupFounderDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <SectionCard title="Founder Circle Details">
        <div className="flex flex-col gap-3">
          <Toggle checked={d.startupShowcaseEnabled} onChange={v => set({ startupShowcaseEnabled: v })} label="Startup Showcase" desc="Dedicated showcase area for startups to demo their products" />
          <Toggle checked={d.pitchSessionEnabled}    onChange={v => set({ pitchSessionEnabled: v })}    label="Pitch Session"    desc="Structured startup pitch presentation slots" />
          {d.pitchSessionEnabled && <div><label className={labelCls}>Pitch Format</label><input className={inputCls} value={d.pitchFormat} onChange={e => set({ pitchFormat: e.target.value })} placeholder="e.g. 5 min pitch + 3 min Q&A" /></div>}
          <Toggle checked={d.investorConnectEnabled} onChange={v => set({ investorConnectEnabled: v })} label="Investor Connect" desc="Dedicated networking between founders and investors" />
        </div>
      </SectionCard>
    )
  }

  else if (t === 'meetup_corporate') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('meetup_corporate')) as import('@/components/wizard/eventDetailsConfig').MeetupCorporateDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <SectionCard title="Corporate Meetup Details">
        <div className="flex flex-col gap-3">
          <div><label className={labelCls}>Guest Speakers <span className={hintCls.replace('mt-1 ','')}>(comma-separated names)</span></label><input className={inputCls} value={d.guestSpeakers.join(', ')} onChange={e => set({ guestSpeakers: e.target.value.split(',').map(s => s.trim()).filter(Boolean) })} /></div>
          <div><label className={labelCls}>Networking Agenda</label><textarea className={cn(inputCls,'h-24 resize-none py-2')} value={d.networkingAgenda} onChange={e => set({ networkingAgenda: e.target.value })} /></div>
        </div>
      </SectionCard>
    )
  }

  else if (t === 'meetup_alumni') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('meetup_alumni')) as import('@/components/wizard/eventDetailsConfig').MeetupAlumniDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <SectionCard title="Alumni Details">
        <div className="flex flex-col gap-3">
          <div><label className={labelCls}>Institution</label><input className={inputCls} value={d.institution} onChange={e => set({ institution: e.target.value })} placeholder="e.g. IIT Bombay, XLRI" /></div>
          <div><label className={labelCls}>Batch / Years</label><input className={inputCls} value={d.batchYears} onChange={e => set({ batchYears: e.target.value })} placeholder="e.g. 2010–2015 Batch" /></div>
          <div><label className={labelCls}>Reunion Activities</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.reunionActivities} onChange={e => set({ reunionActivities: e.target.value })} /></div>
        </div>
      </SectionCard>
    )
  }

  else if (t === 'cultural') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('cultural')) as CulturalDetails
    const set = (p: Partial<CulturalDetails>) => utd({ ...d, ...p })
    const highlights      = d.highlights      ?? []
    const experienceZones = d.experienceZones ?? []
    typeContent = (
      <>
        <SectionCard title="Artists &amp; Performers"><SpeakerList speakers={d.artists} ctx="cultural" onDelete={id => set({ artists: d.artists.filter(a => a.id !== id) })} /></SectionCard>
        <SectionCard title="Program Details">
          <div className="flex flex-col gap-3">
            <div><label className={labelCls}>Program Schedule</label><textarea className={cn(inputCls,'h-24 resize-none py-2')} value={d.programSchedule} onChange={e => set({ programSchedule: e.target.value })} /></div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><label className={labelCls}>Entry Rules</label><input className={inputCls} value={d.entryRules} onChange={e => set({ entryRules: e.target.value })} placeholder="e.g. All ages welcome" /></div>
              <div><label className={labelCls}>Age Restriction</label><input className={inputCls} value={d.ageRestriction} onChange={e => set({ ageRestriction: e.target.value })} placeholder="e.g. 18+ only" /></div>
            </div>
          </div>
        </SectionCard>
        <SectionCard title="Festival Highlights">
          <div className="flex flex-col gap-2">
            <p className={hintCls}>Add highlights shown in the &quot;What&apos;s at the Festival&quot; section.</p>
            {highlights.map(h => (
              <div key={h.id} className="rounded-lg border border-border/60 bg-muted/[0.03] p-3">
                <div className="flex items-center gap-2">
                  <input className={cn(inputCls,'flex-1 text-[13px]')} value={h.label} onChange={e => set({ highlights: highlights.map(x => x.id === h.id ? { ...x, label: e.target.value } : x) })} placeholder="Highlight name (e.g. Live Performances)" />
                  <button type="button" onClick={() => set({ highlights: highlights.filter(x => x.id !== h.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
                <textarea className={cn(inputCls,'mt-2 h-14 resize-none py-2')} value={h.desc} onChange={e => set({ highlights: highlights.map(x => x.id === h.id ? { ...x, desc: e.target.value } : x) })} placeholder="Short description" />
              </div>
            ))}
            <button type="button" onClick={() => set({ highlights: [...highlights, { id: makeHighlightId(), label: '', desc: '' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Highlight</button>
          </div>
        </SectionCard>
        <SectionCard title="Experience Zones">
          <div className="flex flex-col gap-2">
            <p className={hintCls}>Add zones or activity areas shown on the event page.</p>
            {experienceZones.map(z => (
              <div key={z.id} className="rounded-lg border border-border/60 bg-muted/[0.03] p-3">
                <div className="flex items-center gap-2">
                  <input className={cn(inputCls,'flex-1 text-[13px]')} value={z.name} onChange={e => set({ experienceZones: experienceZones.map(x => x.id === z.id ? { ...x, name: e.target.value } : x) })} placeholder="Zone name (e.g. Food Court)" />
                  <button type="button" onClick={() => set({ experienceZones: experienceZones.filter(x => x.id !== z.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
                <textarea className={cn(inputCls,'mt-2 h-14 resize-none py-2')} value={z.desc} onChange={e => set({ experienceZones: experienceZones.map(x => x.id === z.id ? { ...x, desc: e.target.value } : x) })} placeholder="Short description" />
              </div>
            ))}
            <button type="button" onClick={() => set({ experienceZones: [...experienceZones, { id: makeZoneId(), name: '', desc: '' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Zone</button>
          </div>
        </SectionCard>
      </>
    )
  }

  else if (t === 'awards') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('awards')) as AwardsDetails
    const set = (p: Partial<AwardsDetails>) => utd({ ...d, ...p })
    const pastWinners = d.pastWinners ?? []
    typeContent = (
      <>
        <SectionCard title="Jury / Judges"><SpeakerList speakers={d.judges ?? []} ctx="awards" onDelete={id => set({ judges: (d.judges ?? []).filter(j => j.id !== id) })} /></SectionCard>
        <SectionCard title="Award Categories">
          <div>
            {d.categories.map(cat => (
              <div key={cat.id} className="mb-2 rounded-lg border border-border/60 bg-muted/[0.03] p-3">
                <div className="flex items-center gap-2">
                  <input className={cn(inputCls, 'flex-1 text-[13px] font-medium')} value={cat.name} onChange={e => set({ categories: d.categories.map(c => c.id === cat.id ? { ...c, name: e.target.value } : c) })} placeholder="Category name" />
                  <button type="button" onClick={() => set({ categories: d.categories.filter(c => c.id !== cat.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
                <input className={cn(inputCls, 'mt-2')} value={cat.description} onChange={e => set({ categories: d.categories.map(c => c.id === cat.id ? { ...c, description: e.target.value } : c) })} placeholder="Category description" />
              </div>
            ))}
            <button type="button" onClick={() => set({ categories: [...d.categories, { id: makeAwardCatId(), name: '', description: '' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Category</button>
          </div>
        </SectionCard>
        <SectionCard title="Ceremony Details">
          <div className="flex flex-col gap-3">
            <div><label className={labelCls}>Nomination Rules</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.nominationRules} onChange={e => set({ nominationRules: e.target.value })} /></div>
            <div><label className={labelCls}>Judging Process</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.judgingProcess} onChange={e => set({ judgingProcess: e.target.value })} /></div>
            <div><label className={labelCls}>Ceremony Format</label><input className={inputCls} value={d.ceremonyFormat} onChange={e => set({ ceremonyFormat: e.target.value })} placeholder="e.g. Red carpet, gala dinner, trophy presentation" /></div>
          </div>
        </SectionCard>
        <SectionCard title="Past Winners (Hall of Fame)">
          <div className="flex flex-col gap-2">
            <p className={hintCls}>Add past award winners — shown in the Hall of Fame section.</p>
            {pastWinners.map(w => (
              <div key={w.id} className="rounded-lg border border-border/60 bg-muted/[0.03] p-3">
                <div className="grid grid-cols-[64px_1fr_1fr_32px] items-center gap-2">
                  <input className={cn(inputCls,'text-[13px]')} value={w.year} onChange={e => set({ pastWinners: pastWinners.map(x => x.id === w.id ? { ...x, year: e.target.value } : x) })} placeholder="Year" />
                  <input className={cn(inputCls,'text-[13px]')} value={w.category} onChange={e => set({ pastWinners: pastWinners.map(x => x.id === w.id ? { ...x, category: e.target.value } : x) })} placeholder="Category" />
                  <input className={cn(inputCls,'text-[13px]')} value={w.winner} onChange={e => set({ pastWinners: pastWinners.map(x => x.id === w.id ? { ...x, winner: e.target.value } : x) })} placeholder="Winner name" />
                  <button type="button" onClick={() => set({ pastWinners: pastWinners.filter(x => x.id !== w.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
                <input className={cn(inputCls,'mt-2 text-[13px]')} value={w.organisation} onChange={e => set({ pastWinners: pastWinners.map(x => x.id === w.id ? { ...x, organisation: e.target.value } : x) })} placeholder="Organisation / Company" />
              </div>
            ))}
            <button type="button" onClick={() => set({ pastWinners: [...pastWinners, { id: makePastWinnerId(), year: '', category: '', winner: '', organisation: '' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Past Winner</button>
          </div>
        </SectionCard>
      </>
    )
  }

  else if (t === 'fundraising') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('fundraising')) as import('@/components/wizard/eventDetailsConfig').FundraisingDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <SectionCard title="Fundraising Details">
        <div className="flex flex-col gap-3">
          <div><label className={labelCls}>Beneficiary Info</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.beneficiaryInfo} onChange={e => set({ beneficiaryInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Fund Usage</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.fundUsage} onChange={e => set({ fundUsage: e.target.value })} /></div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><label className={labelCls}>Donation Goal (₹)</label><input type="number" min={0} className={inputCls} value={d.donationGoal ?? ''} onChange={e => set({ donationGoal: e.target.value ? Number(e.target.value) : null })} /></div>
            <div><label className={labelCls}>NGO Partner</label><input className={inputCls} value={d.ngoPartner} onChange={e => set({ ngoPartner: e.target.value })} /></div>
          </div>
          <div><label className={labelCls}>Tax Exemption Info</label><input className={inputCls} value={d.taxExemptionInfo} onChange={e => set({ taxExemptionInfo: e.target.value })} placeholder="e.g. 80G certificate provided" /></div>
        </div>
      </SectionCard>
    )
  }

  else if (t === 'exhibition') {
    const d = (form.typeDetails ?? makeBlankTypeDetails('exhibition')) as ExhibitionDetails
    const set = (p: Partial<ExhibitionDetails>) => utd({ ...d, ...p })
    const exhibitors           = d.exhibitors           ?? []
    const exhibitionCategories = d.exhibitionCategories ?? []
    typeContent = (
      <>
        <SectionCard title="Expo Details">
          <div className="flex flex-col gap-3">
            <UrlField label="Booth Info URL" value={d.boothInfoUrl} onChange={v => set({ boothInfoUrl: v })} />
            <UrlField label="Floor Plan URL" value={d.floorPlanUrl} onChange={v => set({ floorPlanUrl: v })} />
            <div><label className={labelCls}>Visitor Instructions</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.visitorInstructions} onChange={e => set({ visitorInstructions: e.target.value })} /></div>
            <div><label className={labelCls}>Parking Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.parkingInfo} onChange={e => set({ parkingInfo: e.target.value })} /></div>
          </div>
        </SectionCard>
        <SectionCard title="Exhibitors">
          <div className="flex flex-col gap-2">
            <p className={hintCls}>Add companies participating as exhibitors at the event.</p>
            {exhibitors.map((ex, idx) => (
              <div key={ex.id} className="rounded-lg border border-border/60 bg-muted/[0.03] p-3">
                <div className="flex items-center gap-2">
                  <input className={cn(inputCls,'flex-1 text-[13px] font-medium')} value={ex.name} onChange={e => set({ exhibitors: exhibitors.map(x => x.id === ex.id ? { ...x, name: e.target.value } : x) })} placeholder="Company name" />
                  <input className={cn(inputCls,'w-24 text-[13px]')} value={ex.boothNumber} onChange={e => set({ exhibitors: exhibitors.map(x => x.id === ex.id ? { ...x, boothNumber: e.target.value } : x) })} placeholder="Booth #" />
                  <button type="button" onClick={() => set({ exhibitors: exhibitors.filter(x => x.id !== ex.id) })} className="flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
                </div>
                <input className={cn(inputCls,'mt-2 text-[13px]')} value={ex.description} onChange={e => set({ exhibitors: exhibitors.map(x => x.id === ex.id ? { ...x, description: e.target.value } : x) })} placeholder="Short description (optional)" />
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <UrlField label="" value={ex.logoUrl} onChange={v => set({ exhibitors: exhibitors.map(x => x.id === ex.id ? { ...x, logoUrl: v } : x) })} placeholder="Logo URL" />
                  <UrlField label="" value={ex.website} onChange={v => set({ exhibitors: exhibitors.map(x => x.id === ex.id ? { ...x, website: v } : x) })} placeholder="Website URL" />
                </div>
              </div>
            ))}
            <button type="button" onClick={() => set({ exhibitors: [...exhibitors, { id: makeExhibitorId(), name: '', logoUrl: '', website: '', description: '', boothNumber: '', order: exhibitors.length }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Exhibitor</button>
          </div>
        </SectionCard>
        <SectionCard title="Industry Categories">
          <div className="flex flex-col gap-2">
            <p className={hintCls}>Add industry categories shown on the event page.</p>
            {exhibitionCategories.map(cat => (
              <div key={cat.id} className="flex items-start gap-2">
                <div className="flex flex-1 flex-col gap-1.5">
                  <input className={cn(inputCls,'text-[13px]')} value={cat.label} onChange={e => set({ exhibitionCategories: exhibitionCategories.map(x => x.id === cat.id ? { ...x, label: e.target.value } : x) })} placeholder="Category name (e.g. Technology)" />
                  <input className={cn(inputCls,'text-[13px]')} value={cat.desc} onChange={e => set({ exhibitionCategories: exhibitionCategories.map(x => x.id === cat.id ? { ...x, desc: e.target.value } : x) })} placeholder="Short description" />
                </div>
                <button type="button" onClick={() => set({ exhibitionCategories: exhibitionCategories.filter(x => x.id !== cat.id) })} className="mt-1 flex size-7 items-center justify-center rounded text-muted-foreground/40 hover:bg-red-50 hover:text-red-500"><Trash2 className="size-3" aria-hidden /></button>
              </div>
            ))}
            <button type="button" onClick={() => set({ exhibitionCategories: [...exhibitionCategories, { id: makeExhibitionCatId(), label: '', desc: '' }] })} className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'w-full gap-1.5 border-dashed border-primary/30 text-primary/70')}><Plus className="size-3" aria-hidden />Add Category</button>
          </div>
        </SectionCard>
      </>
    )
  }

  else {
    // community (default)
    const d = (form.typeDetails ?? makeBlankTypeDetails('community')) as import('@/components/wizard/eventDetailsConfig').CommunityDetails
    const set = (p: Partial<typeof d>) => utd({ ...d, ...p })
    typeContent = (
      <SectionCard title="Community Details">
        <div className="flex flex-col gap-3">
          <div><label className={labelCls}>Cause Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.causeInfo} onChange={e => set({ causeInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Volunteer Instructions</label><textarea className={cn(inputCls,'h-20 resize-none py-2')} value={d.volunteerInstructions} onChange={e => set({ volunteerInstructions: e.target.value })} /></div>
          <div><label className={labelCls}>Campaign Info</label><textarea className={cn(inputCls,'h-16 resize-none py-2')} value={d.campaignInfo} onChange={e => set({ campaignInfo: e.target.value })} /></div>
          <div><label className={labelCls}>Impact Goal</label><input className={inputCls} value={d.impactGoal} onChange={e => set({ impactGoal: e.target.value })} placeholder="e.g. Plant 10,000 trees by Dec 2026" /></div>
        </div>
      </SectionCard>
    )
  }

  return (
    <div className="flex flex-col gap-3">
      {typeContent}
      <SponsorListSection />
    </div>
  )
}

// ─── Modals ───────────────────────────────────────────────────────────────────

function AgendaSessionModal({ session, isNew, eventDays, onSave, onCancel }: {
  session:   AgendaSession; isNew: boolean; eventDays: string[]
  onSave:    (s: AgendaSession) => void; onCancel: () => void
}) {
  const [draft, setDraft] = useState<AgendaSession>({ ...session })
  const upd = (p: Partial<AgendaSession>) => setDraft(prev => ({ ...prev, ...p }))
  const canSave = draft.title.trim().length > 0

  return (
    <>
      <motion.div key="as-bd" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 bg-black/40" onClick={onCancel} aria-hidden />
      <motion.div key="as-md" initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ duration: 0.25, ease: EASE }}
        className="fixed inset-x-0 bottom-0 top-12 z-50 mx-auto flex max-w-lg flex-col rounded-t-2xl border border-border bg-background shadow-xl sm:inset-x-4 sm:bottom-8 sm:top-auto sm:max-h-[85vh] sm:rounded-xl"
        role="dialog" aria-modal aria-label={isNew ? 'Add session' : 'Edit session'}>
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <p className="text-[14px] font-bold text-foreground">{isNew ? 'Add Session' : 'Edit Session'}</p>
          <button type="button" onClick={onCancel} className="flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/50"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="flex flex-col gap-4">
            {eventDays.length > 1 && (
              <div><label className={labelCls}>Event Day</label><select className={inputCls} value={draft.date} onChange={e => upd({ date: e.target.value })}>{eventDays.map((d, i) => <option key={d} value={d}>{formatDayLabel(d, i)}</option>)}</select></div>
            )}
            <div><label className={labelCls}>Session Type</label><select className={inputCls} value={draft.type} onChange={e => upd({ type: e.target.value as typeof draft.type })}>{Object.entries(SESSION_TYPE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></div>
            <div><label className={labelCls}>Title <span className="text-red-500">*</span></label><input className={inputCls} value={draft.title} onChange={e => upd({ title: e.target.value })} autoFocus placeholder="e.g. Opening Keynote" /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className={labelCls}>Start Time</label><input type="time" className={inputCls} value={draft.startTime} onChange={e => upd({ startTime: e.target.value })} /></div>
              <div><label className={labelCls}>End Time</label><input type="time" className={inputCls} value={draft.endTime} onChange={e => upd({ endTime: e.target.value })} /></div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className={labelCls}>Location / Room</label><input className={inputCls} value={draft.location} onChange={e => upd({ location: e.target.value })} placeholder="e.g. Main Hall" /></div>
              <div><label className={labelCls}>Track</label><input className={inputCls} value={draft.track} onChange={e => upd({ track: e.target.value })} placeholder="e.g. Technology" /></div>
            </div>
            <div><label className={labelCls}>Description</label><textarea className={cn(inputCls, 'h-20 resize-none py-2')} value={draft.description} onChange={e => upd({ description: e.target.value })} /></div>
            <Toggle checked={draft.isBreak} onChange={v => upd({ isBreak: v })} label="This is a break / intermission" desc="Break sessions are styled differently on the agenda" />
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" onClick={onCancel} className={buttonVariants({ variant: 'outline' })}>Cancel</button>
          <button type="button" onClick={() => canSave && onSave(draft)} disabled={!canSave} className={cn(buttonVariants({ variant: 'primary' }), !canSave && 'cursor-not-allowed opacity-50')}>{isNew ? 'Add Session' : 'Save Changes'}</button>
        </div>
      </motion.div>
    </>
  )
}

function SpeakerModal({ speaker, isNew, contextLabel, onSave, onCancel }: {
  speaker: Speaker; isNew: boolean; contextLabel: string
  onSave: (s: Speaker) => void; onCancel: () => void
}) {
  const [draft, setDraft] = useState<Speaker>({ ...speaker })
  const upd = (p: Partial<Speaker>) => setDraft(prev => ({ ...prev, ...p }))
  const canSave = draft.name.trim().length > 0

  return (
    <>
      <motion.div key="sp-bd" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 bg-black/40" onClick={onCancel} aria-hidden />
      <motion.div key="sp-md" initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ duration: 0.25, ease: EASE }}
        className="fixed inset-x-0 bottom-0 top-12 z-50 mx-auto flex max-w-lg flex-col rounded-t-2xl border border-border bg-background shadow-xl sm:inset-x-4 sm:bottom-8 sm:top-auto sm:max-h-[85vh] sm:rounded-xl"
        role="dialog" aria-modal aria-label={isNew ? `Add ${contextLabel}` : `Edit ${contextLabel}`}>
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <p className="text-[14px] font-bold text-foreground">{isNew ? `Add ${contextLabel}` : `Edit ${contextLabel}`}</p>
          <button type="button" onClick={onCancel} className="flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/50"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="flex flex-col gap-4">
            <UrlField label="Photo URL" value={draft.photoUrl} onChange={v => upd({ photoUrl: v })} hint="Square image — 300×300 px recommended" preview="square" />
            <div><label className={labelCls}>Name <span className="text-red-500">*</span></label><input className={inputCls} autoFocus value={draft.name} onChange={e => upd({ name: e.target.value })} placeholder="Full name" /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className={labelCls}>Title / Role</label><input className={inputCls} value={draft.title} onChange={e => upd({ title: e.target.value })} placeholder="e.g. CEO, Speaker" /></div>
              <div><label className={labelCls}>Company / Organisation</label><input className={inputCls} value={draft.company} onChange={e => upd({ company: e.target.value })} /></div>
            </div>
            <div><label className={labelCls}>Bio <span className={hintCls.replace('mt-1 ','')}>(400 chars)</span></label><textarea className={cn(inputCls, 'h-24 resize-none py-2')} maxLength={400} value={draft.bio} onChange={e => upd({ bio: e.target.value })} /></div>
            <div className="grid grid-cols-2 gap-3">
              <div><label className={labelCls}>LinkedIn URL</label><input type="url" className={inputCls} value={draft.social.linkedin} onChange={e => upd({ social: { ...draft.social, linkedin: e.target.value } })} /></div>
              <div><label className={labelCls}>Twitter/X URL</label><input type="url" className={inputCls} value={draft.social.twitter} onChange={e => upd({ social: { ...draft.social, twitter: e.target.value } })} /></div>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" onClick={onCancel} className={buttonVariants({ variant: 'outline' })}>Cancel</button>
          <button type="button" onClick={() => canSave && onSave(draft)} disabled={!canSave} className={cn(buttonVariants({ variant: 'primary' }), !canSave && 'cursor-not-allowed opacity-50')}>{isNew ? `Add ${contextLabel}` : 'Save Changes'}</button>
        </div>
      </motion.div>
    </>
  )
}

function SponsorModal({ sponsor, isNew, onSave, onCancel }: {
  sponsor: Sponsor; isNew: boolean; onSave: (s: Sponsor) => void; onCancel: () => void
}) {
  const [draft, setDraft] = useState<Sponsor>({ ...sponsor })
  const upd = (p: Partial<Sponsor>) => setDraft(prev => ({ ...prev, ...p }))
  const canSave = draft.name.trim().length > 0

  return (
    <>
      <motion.div key="spo-bd" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 bg-black/40" onClick={onCancel} aria-hidden />
      <motion.div key="spo-md" initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }} transition={{ duration: 0.25, ease: EASE }}
        className="fixed inset-x-0 bottom-0 top-12 z-50 mx-auto flex max-w-lg flex-col rounded-t-2xl border border-border bg-background shadow-xl sm:inset-x-4 sm:bottom-8 sm:top-auto sm:max-h-[80vh] sm:rounded-xl"
        role="dialog" aria-modal aria-label={isNew ? 'Add Sponsor' : 'Edit Sponsor'}>
        <div className="flex shrink-0 items-center justify-between border-b border-border px-5 py-3.5">
          <p className="text-[14px] font-bold text-foreground">{isNew ? 'Add Sponsor' : 'Edit Sponsor'}</p>
          <button type="button" onClick={onCancel} className="flex size-7 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/50"><X className="size-4" aria-hidden /></button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-5">
          <div className="flex flex-col gap-4">
            <div><label className={labelCls}>Sponsor Name <span className="text-red-500">*</span></label><input className={inputCls} autoFocus value={draft.name} onChange={e => upd({ name: e.target.value })} /></div>
            <div><label className={labelCls}>Sponsorship Tier</label><select className={inputCls} value={draft.tier} onChange={e => upd({ tier: e.target.value as typeof draft.tier })}>{Object.entries(SPONSOR_TIER_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></div>
            <UrlField label="Logo URL" value={draft.logoUrl} onChange={v => upd({ logoUrl: v })} hint="Square or landscape PNG/SVG" preview="square" />
            <div><label className={labelCls}>Website URL</label><input type="url" className={inputCls} value={draft.website} onChange={e => upd({ website: e.target.value })} /></div>
          </div>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
          <button type="button" onClick={onCancel} className={buttonVariants({ variant: 'outline' })}>Cancel</button>
          <button type="button" onClick={() => canSave && onSave(draft)} disabled={!canSave} className={cn(buttonVariants({ variant: 'primary' }), !canSave && 'cursor-not-allowed opacity-50')}>{isNew ? 'Add Sponsor' : 'Save Changes'}</button>
        </div>
      </motion.div>
    </>
  )
}

// ─── Summary Panel ────────────────────────────────────────────────────────────

function SummaryPanel({ form, eventTypeId, eventSubtype, tab6Config, onPreview, passes, slugLocked = false, healthCounts }: {
  form: EventDetailsDraft; eventTypeId?: string | null; eventSubtype?: string | null
  tab6Config: Tab6Config | null; onPreview: () => void
  passes: { id: string; name: string; price: number; type: 'paid'|'free' }[]
  slugLocked?: boolean
  /** RD-WIZARD-HEALTH — the step's Step Health counts, so this card never disagrees with it. */
  healthCounts?: { blockers: number; warnings: number }
}) {
  const health = calcStepHealth(form)
  const blockerCount = healthCounts?.blockers ?? health.blockers.length
  const warningCount = healthCounts?.warnings ?? health.warnings.length

  const barColor = health.score >= 80 ? 'bg-emerald-500' : health.score >= 50 ? 'bg-amber-500' : 'bg-rose-500'

  const venueDisplay = (() => {
    if (form.venue.type === 'physical' || form.venue.type === 'hybrid') return form.venue.physical.name || 'Physical'
    return ONLINE_PLATFORM_LABELS[form.venue.online.platform] || 'Online'
  })()

  const startDisplay = (() => {
    if (!form.schedule.startDate) return null
    try {
      const d = new Date(`${form.schedule.startDate}T${form.schedule.startTime || '00:00'}`)
      return d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) + (form.schedule.startTime ? `, ${fmtTime(form.schedule.startTime)}` : '')
    } catch { return form.schedule.startDate }
  })()

  const CHECKLIST: [boolean, boolean, string][] = [
    [!!form.info.name.trim(), true,  'Event Name'],
    [!!form.media.coverBanner.value.trim(), false, 'Cover Banner'],
    [!!(form.venue.type && (form.venue.type !== 'physical' || form.venue.physical.name)), true, 'Venue Configured'],
    // RD-WIZARD-HEALTH — only the start date is required; a missing end is a warning.
    [!!(form.schedule.startDate && form.schedule.endDate), !form.schedule.startDate, 'Dates & Times'],
    [!!(form.organizer.name.trim() && form.organizer.email.trim()), true, 'Organizer Info'],
    [(form.communication.confirmation.channels?.length ?? 0) > 0, false, 'Notification Channel'],
    // A LIVE event's slug is already its public address. Historical slugs can contain
    // uppercase (publish used to append the draft id verbatim), and the organizer can
    // neither change that nor should be asked to — so presence, not shape, is the test.
    // Pre-publish the full rule still applies: a new slug must be canonical.
    [slugLocked
      ? !!form.seo.urlSlug.trim()
      : !!(form.seo.urlSlug && EVENT_SLUG_PATTERN.test(form.seo.urlSlug)), false, 'URL Slug'],   // generated at publish when empty
  ]

  return (
    <div className="flex flex-col gap-3">
      <button type="button" onClick={onPreview} disabled={!form.info.name.trim()}
        className={cn(buttonVariants({ variant: 'outline' }), 'w-full gap-2', !form.info.name.trim() && 'pointer-events-none opacity-50')}>
        <Eye className="size-4" aria-hidden />Preview Event Page
      </button>

      <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <div className="mb-3 flex items-center justify-between">
          <p className="text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Step Health</p>
          <span className={cn('rounded-full px-2 py-0.5 text-[12px] font-bold', health.score >= 80 ? 'bg-emerald-50 text-emerald-700' : health.score >= 50 ? 'bg-amber-50 text-amber-700' : 'bg-rose-50 text-rose-600')}>{health.score}%</span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-border"><div className={cn('h-full rounded-full transition-all duration-500', barColor)} style={{ width: `${health.score}%` }} /></div>
        <div className="mt-2 flex items-center gap-3 text-[12px]">
          {blockerCount > 0 && <span className="text-rose-600">{blockerCount} blocker{blockerCount > 1 ? 's' : ''}</span>}
          {warningCount > 0 && <span className="text-amber-600">{warningCount} warning{warningCount > 1 ? 's' : ''}</span>}
          {blockerCount === 0 && warningCount === 0 && <span className="text-emerald-600">All good!</span>}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <p className="mb-3 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Event Details</p>
        <div className="flex flex-col gap-2 text-[12px]">
          {eventTypeId && <div className="flex justify-between gap-2"><span className="text-muted-foreground">Type</span><span className="text-right font-medium text-foreground capitalize">{eventTypeId}{eventSubtype ? ` · ${eventSubtype}` : ''}</span></div>}
          {venueDisplay && <div className="flex justify-between gap-2"><span className="text-muted-foreground">Venue</span><span className="truncate text-right font-medium text-foreground">{venueDisplay}</span></div>}
          {startDisplay && <div className="flex justify-between gap-2"><span className="shrink-0 text-muted-foreground">Start</span><span className="text-right font-medium text-foreground">{startDisplay}</span></div>}
          {form.organizer.name && <div className="flex justify-between gap-2"><span className="text-muted-foreground">Organizer</span><span className="truncate text-right font-medium text-foreground">{form.organizer.name}</span></div>}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <p className="mb-3 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Section Checklist</p>
        <div className="flex flex-col gap-1.5">
          {CHECKLIST.map(([done, required, label]) => (
            <div key={label} className="flex items-center gap-2">
              <span className={cn('flex size-4 shrink-0 items-center justify-center rounded-full text-[9px]', done ? 'bg-emerald-50 text-emerald-600' : required ? 'bg-rose-50 text-rose-500' : 'bg-amber-50 text-amber-500')}>
                {done ? '✓' : required ? '!' : '⚠'}
              </span>
              <p className={cn('text-[13px]', done ? 'text-foreground' : 'text-muted-foreground')}>{label}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Public Page</p>
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(form.publicPage).map(([key, on]) => (
            <span key={key} className={cn('rounded-full px-2 py-0.5 text-[12px] font-medium', on ? 'bg-emerald-50 text-emerald-700' : 'bg-muted text-muted-foreground/50')}>
              {key.replace('show', '').replace(/([A-Z])/g, ' $1').trim()}
            </span>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-4 shadow-sm">
        <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Communication</p>
        <div className="flex flex-wrap gap-1.5">
          {(['email','whatsapp','sms'] as CommChannel[]).filter(ch => ch !== 'sms' || SMS_AVAILABLE).map(ch => {
            const on = form.communication.confirmation.channels.includes(ch)
            return <span key={ch} className={cn('rounded-full px-2 py-0.5 text-[12px] font-semibold capitalize', on ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground/50')}>{ch}</span>
          })}
          {form.communication.confirmation.calendarInvite && <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[12px] font-semibold text-blue-600">Calendar ICS</span>}
        </div>
        <p className="mt-2 text-[12px] text-muted-foreground">Reminder scheduling — coming soon</p>
      </div>
    </div>
  )
}

// ─── Preview Modal ────────────────────────────────────────────────────────────

function PreviewModal({ form, passes, onClose }: {
  form: EventDetailsDraft; passes: { id: string; name: string; price: number; type: 'paid'|'free' }[]; onClose: () => void
}) {
  return (
    <>
      <motion.div key="pv-bd" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="fixed inset-0 z-50 bg-black/50" onClick={onClose} aria-hidden />
      <motion.div key="pv-md" initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 20 }} transition={{ duration: 0.25, ease: EASE }}
        className="fixed inset-x-4 bottom-4 top-4 z-50 mx-auto flex max-w-[600px] flex-col overflow-hidden rounded-2xl border border-border bg-background shadow-2xl"
        role="dialog" aria-modal aria-label="Event page preview">
        <div className="flex shrink-0 items-center justify-between border-b border-border bg-muted/[0.03] px-6 py-4">
          <div className="flex items-center gap-2.5"><div className="flex size-8 items-center justify-center rounded-lg bg-primary/10"><Eye className="size-4 text-primary" aria-hidden /></div><div><p className="text-[14px] font-bold text-foreground">Event Page Preview</p><p className="text-[13px] text-muted-foreground">Preview only — not visible to the public</p></div></div>
          <button type="button" onClick={onClose} className="flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted/50 hover:text-foreground"><X className="size-5" aria-hidden /></button>
        </div>
        <div className="flex-1 overflow-y-auto">
          <div className="relative h-48 w-full bg-muted/30">
            {form.media.coverBanner.value ? <img src={form.media.coverBanner.value} alt="" className="h-full w-full object-cover" onError={e => { e.currentTarget.style.display='none' }} /> : <div className="flex h-full items-center justify-center"><p className="text-[12px] text-muted-foreground/50">Add a cover banner to improve your event page</p></div>}
          </div>
          <div className="px-6 py-5">
            <h1 className="text-[1.4rem] font-bold tracking-tight text-foreground">{form.info.name || 'Your Event Name'}</h1>
            {form.info.tagline && <p className="mt-1 text-[13.5px] text-muted-foreground">{form.info.tagline}</p>}
            <div className="mt-3 flex flex-wrap gap-3 text-[13px] text-muted-foreground">
              {form.schedule.startDate && <span className="flex items-center gap-1"><Calendar className="size-3.5" aria-hidden />{form.schedule.startDate}{form.schedule.startTime ? ` · ${fmtTime(form.schedule.startTime)}` : ''}</span>}
              {(form.venue.physical.name || form.venue.online.platform) && <span className="flex items-center gap-1"><MapPin className="size-3.5" aria-hidden />{form.venue.type === 'online' ? ONLINE_PLATFORM_LABELS[form.venue.online.platform] : form.venue.physical.name}</span>}
            </div>
            {form.info.shortDesc && <p className="mt-4 text-[13px] leading-relaxed text-foreground">{form.info.shortDesc}</p>}
            {passes.length > 0 && (
              <div className="mt-5">
                <p className="mb-2 text-[12px] font-semibold uppercase tracking-wider text-muted-foreground">Passes</p>
                <div className="flex flex-col gap-2">
                  {passes.map(p => (
                    <div key={p.id} className="flex items-center justify-between rounded-xl border border-border bg-card px-4 py-3">
                      <p className="text-[15px] font-semibold text-foreground">{p.name}</p>
                      <p className="text-[13px] font-bold text-primary">{p.type === 'free' ? 'Free' : `₹${p.price.toLocaleString('en-IN')}`}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
            {form.organizer.name && <p className="mt-5 text-[12px] text-muted-foreground">Organised by <span className="font-semibold text-foreground">{form.organizer.name}</span></p>}
          </div>
        </div>
        <div className="shrink-0 border-t border-border px-6 py-4">
          <button type="button" disabled className={cn(buttonVariants({ variant: 'primary' }), 'w-full cursor-not-allowed opacity-60')}>Register Now</button>
          <p className="mt-2 text-center text-[12px] text-muted-foreground">Preview only — registration is disabled</p>
        </div>
      </motion.div>
    </>
  )
}

// ─── Main Export ──────────────────────────────────────────────────────────────

export interface EventDetailsBuilderProps {
  form:           EventDetailsDraft
  onChange:       (f: EventDetailsDraft) => void
  eventTypeId?:   string | null
  eventSubtype?:  string | null
  pricingPasses?: { id: string; name: string; price: number; type: 'paid' | 'free' }[]
  uploadContext?: { uid: string; draftId: string }
  focusHint?:     string
  /** RD-WIZARD-HEALTH — the step's merged Step Health counts, shown in the summary card. */
  healthCounts?:  { blockers: number; warnings: number }
  /**
   * RD-EVENT-SLUG — true once the event is published.
   *
   * `events/{urlSlug}` IS the live document's Firestore id, and the draft's copy of that
   * slug is the only pointer to it. The server already treats the field as frozen
   * (RESTRICTED_EDIT_KEYS); this stops the UI from contradicting that and, more to the
   * point, from silently rewriting the pointer — which is exactly how a live event became
   * unreachable and "Live event document not found." reached an organizer.
   */
  slugLocked?:    boolean
  /**
   * RD-EDIT-04 — the tab to open first (a deep link: lib/events/editorPath). The event-specific tab
   * opens only when this event type has one; anything else opens the first tab, as before.
   */
  initialTab?:    Tab
}

export function EventDetailsBuilder({
  form: rawForm, onChange, eventTypeId, eventSubtype, pricingPasses = [], uploadContext, focusHint,
  slugLocked = false, healthCounts, initialTab,
}: EventDetailsBuilderProps) {
  const blank = makeBlankEventDetailsDraft()
  const raw   = rawForm ?? blank
  const form: EventDetailsDraft = {
    ...blank, ...raw,
    info:          { ...blank.info,          ...(raw.info          ?? {}) },
    media:         { ...blank.media,         ...(raw.media         ?? {}) },
    venue: { ...blank.venue, ...(raw.venue ?? {}),
      physical: { ...blank.venue.physical, ...(raw.venue?.physical ?? {}), maps: { ...blank.venue.physical.maps, ...(raw.venue?.physical?.maps ?? {}) } },
      online:   { ...blank.venue.online,   ...(raw.venue?.online   ?? {}) },
    },
    schedule:      { ...blank.schedule,      ...(raw.schedule      ?? {}) },
    organizer:     { ...blank.organizer,     ...(raw.organizer     ?? {}), social: { ...blank.organizer.social, ...(raw.organizer?.social ?? {}) } },
    communication: { ...blank.communication, ...(raw.communication ?? {}),
      confirmation: { ...blank.communication.confirmation, ...(raw.communication?.confirmation ?? {}) },
    },
    support:      { ...blank.support,      ...(raw.support      ?? {}), refundWindow: { ...blank.support.refundWindow, ...(raw.support?.refundWindow ?? {}) } },
    seo:          { ...blank.seo,          ...(raw.seo          ?? {}) },
    publicPage:   { ...blank.publicPage,   ...(raw.publicPage   ?? {}) },
    integrations: { ...blank.integrations, ...(raw.integrations ?? {}) },
    typeDetails:  raw.typeDetails ?? null,
  }

  const [activeTab,       setActiveTab]       = useState<Tab>(() =>
    initialTab && BASE_TABS.some(t => t.id === initialTab) ? initialTab
      : initialTab === 'type' && getTab6Config(eventTypeId, eventSubtype) ? 'type'
      : 'details')
  const [editingSession,  setEditingSession]  = useState<AgendaSession | null>(null)
  const [isNewSession,    setIsNewSession]    = useState(false)
  const [editingSpeaker,  setEditingSpeaker]  = useState<{ speaker: Speaker; ctx: SpeakerCtx } | null>(null)
  const [isNewSpeaker,    setIsNewSpeaker]    = useState(false)
  const [editingSponsor,  setEditingSponsor]  = useState<Sponsor | null>(null)
  const [isNewSponsor,    setIsNewSponsor]    = useState(false)
  const [previewOpen,     setPreviewOpen]     = useState(false)

  const pendingFocusRef = useRef<string | null>(null)

  useEffect(() => {
    if (!focusHint) return
    const tab = FIELD_TO_TAB[focusHint]
    pendingFocusRef.current = focusHint
    if (tab && tab !== activeTab) setActiveTab(tab)
  }, [focusHint]) // activeTab intentionally excluded — switching tabs triggers Effect 2

  // RD-WIZARD-HEALTH — a Step Health item clicked while already on this step: open the field's tab.
  // (FieldFocusDriver waits for the field to mount, then scrolls, focuses and highlights it.)
  const focusRequest = useFieldFocusRequest()
  useEffect(() => {
    const tab = focusRequest ? FIELD_TO_TAB[focusRequest.field] : undefined
    if (tab) setActiveTab(tab)
  }, [focusRequest])

  useEffect(() => {
    const hint = pendingFocusRef.current
    if (!hint) return
    const timer = setTimeout(() => {
      const el = document.getElementById(hint)
      if (!el) return
      pendingFocusRef.current = null
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      ;(el as HTMLElement).focus?.({ preventScroll: true })
    }, 100)
    return () => clearTimeout(timer)
  }, [activeTab, focusHint])

  const tab6Config = getTab6Config(eventTypeId, eventSubtype)
  const update = (p: Partial<EventDetailsDraft>) => onChange({ ...form, ...p })

  // Ensure typeDetails is initialized when tab6Config is available
  // RD-CE-FIX H3 — always in the CURRENT type's shape: a typeDetails left over from another type
  // (a type switch before the transition policy existed) is normalised instead of being cast, which
  // used to crash this step. Compatible stored values are kept.
  const effectiveForm = tab6Config
    ? { ...form, typeDetails: (normalizeTypeDetails(eventTypeId ?? null, eventSubtype ?? null, form.typeDetails) ?? makeBlankTypeDetails(tab6Config.sectionType)) as TypeDetails }
    : form

  const TABS = [
    ...BASE_TABS,
    ...(tab6Config ? [{ id: 'type' as Tab, label: tab6Config.tabTitle, icon: Trophy }] : []),
  ]

  // Session handlers
  const handleAddSession = (date: string, order: number) => {
    setEditingSession(makeBlankSession(date, order)); setIsNewSession(true)
  }
  const handleEditSession   = (s: AgendaSession) => { setEditingSession({ ...s }); setIsNewSession(false) }
  const handleDeleteSession = (id: string) => update({ schedule: { ...effectiveForm.schedule, agenda: effectiveForm.schedule.agenda.filter(s => s.id !== id) } })
  const handleMoveSession   = (id: string, dir: 'up'|'down') => {
    const agenda = [...effectiveForm.schedule.agenda].sort((a, b) => a.order - b.order)
    const idx    = agenda.findIndex(s => s.id === id); if (idx < 0) return
    const swap   = dir === 'up' ? idx - 1 : idx + 1; if (swap < 0 || swap >= agenda.length) return
    ;[agenda[idx]!, agenda[swap]!] = [{ ...agenda[swap]!, order: agenda[idx]!.order }, { ...agenda[idx]!, order: agenda[swap]!.order }]
    update({ schedule: { ...effectiveForm.schedule, agenda } })
  }
  const handleSaveSession = (s: AgendaSession) => {
    const agenda = isNewSession ? [...effectiveForm.schedule.agenda, s] : effectiveForm.schedule.agenda.map(x => x.id === s.id ? s : x)
    update({ schedule: { ...effectiveForm.schedule, agenda } })
    setEditingSession(null)
  }

  // Speaker handlers
  const saveSpeakerToForm = (s: Speaker, ctx: SpeakerCtx) => {
    if (!effectiveForm.typeDetails) return
    if (ctx === 'conference') {
      const d = effectiveForm.typeDetails as ConferenceDetails
      update({ typeDetails: { ...d, speakers: isNewSpeaker ? [...d.speakers, s] : d.speakers.map(x => x.id === s.id ? s : x) } })
    } else if (ctx === 'workshop') {
      const d = effectiveForm.typeDetails as WorkshopDetails
      update({ typeDetails: { ...d, trainers: isNewSpeaker ? [...d.trainers, s] : d.trainers.map(x => x.id === s.id ? s : x) } })
    } else if (ctx === 'awards') {
      const d = effectiveForm.typeDetails as AwardsDetails
      const judges = d.judges ?? []
      update({ typeDetails: { ...d, judges: isNewSpeaker ? [...judges, s] : judges.map(x => x.id === s.id ? s : x) } })
    } else {
      const d = effectiveForm.typeDetails as CulturalDetails
      update({ typeDetails: { ...d, artists: isNewSpeaker ? [...d.artists, s] : d.artists.map(x => x.id === s.id ? s : x) } })
    }
    setEditingSpeaker(null)
  }

  // Sponsor handlers — RD-PEOPLE-01 Phase 3 follow-up. The editor shows the sponsors the PUBLIC PAGE
  // shows (resolveSponsors: canonical, else legacy before ownership — a legacy event used to look
  // empty here), and every change goes through the ONE shared sponsor edit Settings also uses
  // (applySponsorListEdit): merged over what is stored, so fields this editor does not show and
  // records it never lists survive; written to the canonical list with the ownership marker, so an
  // emptied list stays empty. Refused edits (invalid data) leave the form unchanged and say why.
  const [sponsorError, setSponsorError] = useState<string | null>(null)
  const commitSponsors = (next: Sponsor[]): boolean => {
    try {
      update(applySponsorListEdit(effectiveForm, next) as Partial<EventDetailsDraft>)
      setSponsorError(null)
      return true
    } catch (err) {
      setSponsorError(err instanceof RangeError ? err.message : 'These sponsors could not be saved.')
      return false
    }
  }
  const saveSponsorToForm = (s: Sponsor) => {
    const current = resolveSponsors(effectiveForm).sponsors
    if (commitSponsors(isNewSponsor ? [...current, s] : current.map(x => x.id === s.id ? s : x))) setEditingSponsor(null)
  }
  const deleteSponsor = (id: string) => {
    commitSponsors(resolveSponsors(effectiveForm).sponsors.filter(x => x.id !== id))
  }

  const speakerLabel = editingSpeaker?.ctx === 'workshop' ? 'Trainer'
    : editingSpeaker?.ctx === 'cultural' ? 'Artist'
    : editingSpeaker?.ctx === 'awards'   ? 'Judge'
    : 'Speaker'

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
      <div className="flex min-w-0 flex-col gap-4">
        <div className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
          <div className="flex overflow-x-auto border-b border-border/70">
            {TABS.map(tab => {
              const Icon = tab.icon
              return (
                <button key={tab.id} type="button" onClick={() => setActiveTab(tab.id)}
                  className={cn('flex shrink-0 items-center gap-2 whitespace-nowrap border-b-2 px-4 py-2.5 text-[12px] font-medium transition-colors', activeTab === tab.id ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground')}>
                  <Icon className="size-3.5" aria-hidden />{tab.label}
                </button>
              )
            })}
          </div>
          <div className="p-4">
            {activeTab === 'details'   && <Tab1Details   form={effectiveForm} update={update} uploadContext={uploadContext} />}
            {activeTab === 'venue'     && <Tab2VenueSchedule form={effectiveForm} update={update} onAddSession={handleAddSession} onEditSession={handleEditSession} onDeleteSession={handleDeleteSession} onMoveSession={handleMoveSession} />}
            {activeTab === 'organizer' && <Tab3Organizer form={effectiveForm} update={update} />}
            {activeTab === 'comms'     && <Tab4Communication form={effectiveForm} update={update} />}
            {activeTab === 'seo'       && <Tab5SEO        form={effectiveForm} update={update} slugLocked={slugLocked} />}
            {activeTab === 'type' && tab6Config && (
              <Tab6Dynamic form={effectiveForm} update={update} tab6Config={tab6Config}
                onAddSpeaker={ctx => { setEditingSpeaker({ speaker: { ...makeBlankSpeaker(), order: 0 }, ctx }); setIsNewSpeaker(true) }}
                onEditSpeaker={(s, ctx) => { setEditingSpeaker({ speaker: s, ctx }); setIsNewSpeaker(false) }}
                onAddSponsor={() => { setEditingSponsor({ ...makeBlankSponsor(), order: 0 }); setIsNewSponsor(true) }}
                onEditSponsor={s => { setEditingSponsor(s); setIsNewSponsor(false) }}
                onDeleteSponsor={deleteSponsor}
                sponsorError={sponsorError}
              />
            )}
          </div>
        </div>
      </div>

      <div className="lg:sticky lg:top-4">
        <SummaryPanel form={effectiveForm} eventTypeId={eventTypeId} eventSubtype={eventSubtype} tab6Config={tab6Config} onPreview={() => setPreviewOpen(true)} passes={pricingPasses} slugLocked={slugLocked} healthCounts={healthCounts} />
      </div>

      <AnimatePresence>
        {editingSession && (
          <AgendaSessionModal session={editingSession} isNew={isNewSession}
            eventDays={getEventDays(effectiveForm.schedule.startDate, effectiveForm.schedule.endDate)}
            onSave={handleSaveSession} onCancel={() => setEditingSession(null)} />
        )}
        {editingSpeaker && (
          <SpeakerModal speaker={editingSpeaker.speaker} isNew={isNewSpeaker} contextLabel={speakerLabel}
            onSave={s => saveSpeakerToForm(s, editingSpeaker.ctx)} onCancel={() => setEditingSpeaker(null)} />
        )}
        {editingSponsor && (
          <SponsorModal sponsor={editingSponsor} isNew={isNewSponsor}
            onSave={saveSponsorToForm} onCancel={() => setEditingSponsor(null)} />
        )}
        {previewOpen && (
          <PreviewModal form={effectiveForm} passes={pricingPasses} onClose={() => setPreviewOpen(false)} />
        )}
      </AnimatePresence>
    </div>
  )
}

