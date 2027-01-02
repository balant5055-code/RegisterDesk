'use client'

// 2026-10-31 · the summit TIMETABLE. On a wide screen (and up to four days) every day is
// its own COLUMN — a dark day header, then that day's sessions as time-stamped cards — so
// the whole programme reads at once, like the printed grid at a conference desk. Below lg
// (or with more than four days) the days become tabs over a single column of the same
// cards. Sorting, the track filter and the day reset are unchanged.

import { useState, useMemo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { MapPin, Clock, Coffee } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { AgendaSession, Speaker, ConferenceTrack } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, Aside, CARD, HEAD_GAP, initialsOf, type Tone } from './editorial/primitives'
import { parseCalendarDate } from '@/components/event-templates/shared/utils/format'

const sessionsLabel = (n: number) => `${n} ${n === 1 ? 'session' : 'sessions'}`

// ─── Helpers ───────────────────────────────────────────────────────────────────

function fmtDate(d: string) {
  if (!d) return ''
  // RD-CD-02 — pass sales dates are stored 'YYYY-MM-DDTHH:mm' (datetime-local); splitting on '-' made
  // the day NaN and printed "Invalid Date". parseCalendarDate reads both shapes; anything else → ''.
  const date = parseCalendarDate(d)
  if (!date) return ''
  return date.toLocaleDateString('en-IN', {
    weekday: 'short', day: 'numeric', month: 'short',
  })
}

function fmtTime(t: string) {
  if (!t) return ''
  const [h, m] = t.split(':').map(Number)
  return `${h! % 12 || 12}:${String(m ?? 0).padStart(2, '0')} ${h! < 12 ? 'AM' : 'PM'}`
}

function sessionDuration(start: string, end: string) {
  if (!start || !end) return ''
  const [sh, sm] = start.split(':').map(Number)
  const [eh, em] = end.split(':').map(Number)
  const mins = (eh! * 60 + em!) - (sh! * 60 + sm!)
  if (mins <= 0) return ''
  return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''}`
}

/** Up to this many days lay out as side-by-side columns on a wide screen. */
const MAX_COLUMNS = 4

// ─── Props ─────────────────────────────────────────────────────────────────────

interface ConferenceAgendaProps {
  agenda:   AgendaSession[]
  speakers: Speaker[]
  tracks:   ConferenceTrack[]
  index?:   number
  tone?:    Tone
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function ConferenceAgenda({ agenda, speakers, tracks, index, tone = 'paper' }: ConferenceAgendaProps) {
  const sorted = useMemo(() =>
    [...agenda]
      .filter(s => s.title?.trim())
      .sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`)),
    [agenda],
  )

  const dates = useMemo(() => [...new Set(sorted.map(s => s.date))].sort(), [sorted])
  const [activeDate,  setActiveDate]  = useState<string>(dates[0] ?? '')
  const [activeTrack, setActiveTrack] = useState<string>('all')

  // Tracks offered by the filter: per day in tab mode, across the programme in grid mode
  // (the grid shows every day at once). The tab-mode list is the original behaviour.
  const tracksInDate = useMemo(() => {
    const sessions = sorted.filter(s => s.date === activeDate && !s.isBreak && s.track)
    return [...new Set(sessions.map(s => s.track).filter(Boolean))]
  }, [sorted, activeDate])
  const tracksAll = useMemo(
    () => [...new Set(sorted.filter(s => !s.isBreak && s.track).map(s => s.track).filter(Boolean))],
    [sorted],
  )

  const byTrack = (s: AgendaSession) => activeTrack === 'all' || s.track === activeTrack || s.isBreak

  const speakerMap = useMemo(() =>
    Object.fromEntries(speakers.map(sp => [sp.id, sp])),
    [speakers],
  )

  if (!sorted.length) return null

  const sessionTotal = sorted.filter(s => !s.isBreak).length
  const gridMode     = dates.length > 1 && dates.length <= MAX_COLUMNS

  const trackFilter = (list: string[], className?: string) => list.length > 1 && (
    <div className={cn('flex flex-wrap items-center gap-2', className)}>
      {['all', ...list].map(trackName => {
        const isActive = activeTrack === trackName
        const track    = tracks.find(t => t.name === trackName)
        return (
          <button
            key={trackName}
            type="button"
            onClick={() => setActiveTrack(trackName)}
            className={cn(
              'inline-flex h-10 items-center gap-2 rounded-[var(--radius-control)] border px-3 text-fs-xs font-semibold transition-colors',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
              isActive
                ? 'border-hero-ink bg-hero-ink text-ink-on-media'
                : 'border-border/80 bg-card text-hero-ink-soft hover:border-border-strong hover:text-hero-ink',
            )}
          >
            {trackName !== 'all' && (
              <span aria-hidden className="size-1.5 rounded-full" style={{ backgroundColor: track?.color ?? 'var(--action)' }} />
            )}
            {trackName === 'all' ? 'All tracks' : trackName}
          </button>
        )
      })}
    </div>
  )

  const renderSession = (session: AgendaSession) => {
    if (session.isBreak) {
      return (
        <li key={session.id} className="flex items-center gap-2.5 rounded-[var(--radius-control)] border border-dashed border-border-strong/70 px-3.5 py-2.5 text-fs-xs text-muted-foreground">
          <Coffee className="size-3.5 shrink-0" aria-hidden />
          <span className="shrink-0 whitespace-nowrap font-semibold tabular-nums">{fmtTime(session.startTime)}</span>
          <span className="min-w-0 break-words">{session.title}</span>
        </li>
      )
    }
    const sessionSpeakers = (session.speakerIds ?? []).map(id => speakerMap[id]).filter(Boolean) as Speaker[]
    const track    = tracks.find(t => t.name === session.track)
    const color    = track?.color ?? 'var(--action)'
    const duration = session.endTime ? sessionDuration(session.startTime, session.endTime) : ''
    return (
      <li key={session.id} className={cn(CARD, 'relative overflow-hidden p-4 pl-5 transition-shadow hover:shadow-[0_14px_30px_-22px_rgb(15_23_42_/_0.45)] sm:p-5 sm:pl-6')}>
        {/* the track colour as the card's left edge */}
        <span aria-hidden className="absolute inset-y-0 left-0 w-1" style={session.track ? { backgroundColor: color } : { backgroundImage: 'var(--action-gradient)' }} />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-fs-sm font-semibold tabular-nums text-hero-ink">
            {fmtTime(session.startTime)}{session.endTime && <span className="font-medium text-muted-foreground"> – {fmtTime(session.endTime)}</span>}
          </span>
          {duration && (
            <span className="inline-flex items-center gap-1 text-fs-2xs font-semibold uppercase tracking-[0.1em] text-muted-foreground">
              <Clock className="size-3" aria-hidden />{duration}
            </span>
          )}
        </div>
        {session.track && (
          <p className="mt-2 text-fs-2xs font-semibold uppercase tracking-[0.12em]" style={{ color }}>{session.track}</p>
        )}
        <h3 className="mt-2 text-fs-md font-semibold leading-snug text-hero-ink">{session.title}</h3>
        {session.description && (
          <p className="mt-1.5 line-clamp-3 text-fs-sm leading-relaxed text-hero-ink-soft">{session.description}</p>
        )}
        {session.location && (
          <p className="mt-2.5 inline-flex items-center gap-1.5 text-fs-xs text-muted-foreground">
            <MapPin className="size-3.5" aria-hidden />{session.location}
          </p>
        )}
        {sessionSpeakers.length > 0 && (
          <div className="mt-3.5 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border/70 pt-3.5">
            {sessionSpeakers.map(sp => (
              <div key={sp.id} className="flex items-center gap-2">
                <span className="relative size-7 shrink-0 overflow-hidden rounded-full bg-muted/60">
                  {sp.photoUrl?.trim() ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={sp.photoUrl} alt="" className="absolute inset-0 size-full object-cover" />
                  ) : (
                    <span aria-hidden className="absolute inset-0 flex items-center justify-center text-[10px] font-semibold text-hero-ink-soft">{initialsOf(sp.name)}</span>
                  )}
                </span>
                <span className="text-fs-xs font-semibold text-hero-ink">{sp.name}</span>
              </div>
            ))}
          </div>
        )}
      </li>
    )
  }

  const dayHeader = (date: string, i: number) => (
    <div className="rounded-[var(--radius-control)] bg-hero-ink px-4 py-3 text-ink-on-media">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-fs-2xs font-semibold uppercase tracking-[0.18em] text-ink-on-media/60">Day {String(i + 1).padStart(2, '0')}</span>
        <span className="text-fs-2xs font-medium text-ink-on-media/60">{sessionsLabel(sorted.filter(s => s.date === date && !s.isBreak).length)}</span>
      </div>
      <p className="mt-0.5 text-fs-md font-semibold">{fmtDate(date)}</p>
    </div>
  )

  return (
    <ConfSection id="schedule" tone={tone}>
      <SectionHead
        index={index}
        kicker="Programme"
        title="The timetable"
        lead="Every session, hour by hour, across the conference."
        aside={<Aside>{sessionsLabel(sessionTotal)}{dates.length > 1 ? ` · ${dates.length} days` : ''}</Aside>}
      />

      {/* ── Wide screens: a column per day ── */}
      {gridMode && (
        <div className={cn(HEAD_GAP, 'hidden lg:block')}>
          {trackFilter(tracksAll, 'mb-6')}
          <div className="grid items-start gap-5" style={{ gridTemplateColumns: `repeat(${dates.length}, minmax(0, 1fr))` }}>
            {dates.map((date, i) => {
              const daySessions = sorted.filter(s => s.date === date && byTrack(s))
              return (
                <div key={date} className="min-w-0">
                  {dayHeader(date, i)}
                  <ol className="mt-3 space-y-3">
                    {daySessions.map(renderSession)}
                    {daySessions.length === 0 && (
                      <li className="rounded-[var(--radius-control)] border border-dashed border-border-strong/70 px-4 py-6 text-center text-fs-xs text-muted-foreground">No sessions in this track</li>
                    )}
                  </ol>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Below lg (or many days): day tabs over one column ── */}
      <div className={cn(HEAD_GAP, gridMode && 'lg:hidden')}>
        {dates.length > 1 && (
          <div role="tablist" aria-label="Conference days" className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {dates.map((date, dateIdx) => {
              const active = activeDate === date
              return (
                <button
                  key={date}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => { setActiveDate(date); setActiveTrack('all') }}
                  className={cn(
                    'flex min-w-[8.5rem] shrink-0 flex-col items-start rounded-[var(--radius-control)] border px-4 py-2.5 text-left transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action focus-visible:ring-offset-2',
                    active ? 'border-hero-ink bg-hero-ink text-ink-on-media' : 'border-border/80 bg-card text-hero-ink hover:border-border-strong',
                  )}
                >
                  <span className={cn('text-fs-2xs font-semibold uppercase tracking-[0.16em]', active ? 'text-ink-on-media/60' : 'text-action')}>
                    Day {String(dateIdx + 1).padStart(2, '0')}
                  </span>
                  <span className="mt-0.5 text-fs-sm font-semibold">{fmtDate(date)}</span>
                </button>
              )
            })}
          </div>
        )}

        {trackFilter(tracksInDate, 'mt-4')}

        <AnimatePresence mode="wait">
          <motion.ol
            key={`${activeDate}-${activeTrack}`}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.22 }}
            className="mt-5 space-y-3"
          >
            {sorted.filter(s => s.date === activeDate && byTrack(s)).map(renderSession)}
            {sorted.filter(s => s.date === activeDate && byTrack(s)).length === 0 && (
              <li className="py-12 text-center text-fs-sm text-muted-foreground">No sessions for this selection.</li>
            )}
          </motion.ol>
        </AnimatePresence>
      </div>
    </ConfSection>
  )
}
