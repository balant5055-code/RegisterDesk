'use client'

// 2026-10-31 · v4 (owner: "I don't like the stage design — redesign"). A light, magazine BENTO:
//   · the KEYNOTE is the cover story — one large card, the portrait full-bleed, the name, role,
//     organisation and the session they present set on a dark fade over it, the bio beneath;
//   · every other speaker is a portrait card — picture, name, role, organisation in small caps,
//     the session as a quiet line, links — and hovering (or focusing) a card turns the picture
//     over to reveal the bio.
// Phones: the keynote full width, then two columns. Unchanged: sorting by `order`, the keynote
// (first by `order`), the speaker → first-session map.

import { useMemo } from 'react'
import { motion } from 'framer-motion'
import { Mic2 } from 'lucide-react'
import { FaLinkedinIn, FaTwitter } from 'react-icons/fa'
import { cn } from '@/lib/utils/cn'
import type { Speaker, AgendaSession } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, Aside, HEAD_GAP, initialsOf, type Tone } from './editorial/primitives'

export function ConferenceSpeakers({
  speakers,
  agenda,
  index,
  tone = 'paper',
}: {
  speakers: Speaker[]
  agenda:   AgendaSession[]
  /** The band's position among rendered bands (for the section numeral). */
  index?:   number
  tone?:    Tone
}) {
  // Map speakerId → first session title they're presenting
  const sessionBySpeaker = useMemo(() => {
    const map: Record<string, string> = {}
    agenda.forEach(s => {
      if (!s.isBreak && s.title?.trim()) {
        s.speakerIds?.forEach(id => {
          if (!map[id]) map[id] = s.title
        })
      }
    })
    return map
  }, [agenda])

  if (!speakers.length) return null

  const sorted  = [...speakers].sort((a, b) => a.order - b.order)
  const keynote = sorted[0]!
  const rest    = sorted.slice(1)

  return (
    <ConfSection id="speakers" tone={tone}>
      <SectionHead
        tone={tone}
        index={index}
        kicker="Speakers"
        title="Meet the speakers"
        lead="Leaders, practitioners and changemakers sharing what they have learned — and what comes next."
        aside={<Aside tone={tone}>{speakers.length} {speakers.length === 1 ? 'speaker' : 'speakers'}</Aside>}
      />

      <ul className={cn(HEAD_GAP, 'grid grid-cols-2 gap-4 sm:gap-5 lg:grid-cols-4')}>
        <motion.li
          initial={{ opacity: 0, y: 16 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.1 }}
          transition={{ duration: 0.5, ease: [0.25, 0, 0, 1] }}
          className={cn('col-span-2', rest.length > 0 && 'lg:row-span-2')}
        >
          <KeynoteCard speaker={keynote} sessionTitle={sessionBySpeaker[keynote.id]} />
        </motion.li>

        {rest.map((sp, i) => (
          <motion.li
            key={sp.id}
            initial={{ opacity: 0, y: 16 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.05 }}
            transition={{ duration: 0.45, delay: Math.min(i, 7) * 0.06, ease: [0.25, 0, 0, 1] }}
            // An odd count leaves the last card alone in its row: it spans two columns, laid out wide.
            className={cn(rest.length % 2 === 1 && i === rest.length - 1 && 'col-span-2')}
          >
            <SpeakerCard speaker={sp} sessionTitle={sessionBySpeaker[sp.id]} wide={rest.length % 2 === 1 && i === rest.length - 1} />
          </motion.li>
        ))}
      </ul>
    </ConfSection>
  )
}

// ─── Pieces ──────────────────────────────────────────────────────────────────────

function Photo({ speaker, className, big }: { speaker: Speaker; className?: string; big?: boolean }) {
  return speaker.photoUrl?.trim() ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={speaker.photoUrl} alt="" loading="lazy" className={cn('absolute inset-0 size-full object-cover transition-transform duration-700 ease-out', className)} />
  ) : (
    <span aria-hidden className={cn('absolute inset-0 flex items-center justify-center', big && 'pb-[45%] sm:pb-[30%]', className)} style={{ backgroundImage: 'var(--action-gradient)' }}>
      <span className={cn('font-semibold text-white/85', big ? 'text-[4.5rem]' : 'text-fs-3xl')}>{initialsOf(speaker.name)}</span>
    </span>
  )
}

function Socials({ speaker }: { speaker: Speaker }) {
  if (!speaker.social?.linkedin && !speaker.social?.twitter) return null
  const cls = 'relative z-[2] flex size-10 items-center justify-center rounded-full border border-border/80 bg-card text-muted-foreground transition-colors hover:border-action/40 hover:text-action focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action'
  return (
    <div className="flex items-center gap-1.5">
      {speaker.social.linkedin && (
        <a href={speaker.social.linkedin} target="_blank" rel="noopener noreferrer" aria-label={`${speaker.name} on LinkedIn`} className={cls}>
          <FaLinkedinIn className="size-3.5" aria-hidden />
        </a>
      )}
      {speaker.social.twitter && (
        <a href={speaker.social.twitter} target="_blank" rel="noopener noreferrer" aria-label={`${speaker.name} on X`} className={cls}>
          <FaTwitter className="size-3.5" aria-hidden />
        </a>
      )}
    </div>
  )
}

/** The cover story: portrait full-bleed, the credits on a dark fade, the bio beneath. */
function KeynoteCard({ speaker, sessionTitle }: { speaker: Speaker; sessionTitle?: string }) {
  return (
    <article className="group flex h-full flex-col overflow-hidden rounded-panel border border-border/70 bg-card shadow-[0_24px_50px_-36px_rgb(11_21_51_/_0.55)]">
      <div className="relative min-h-[22rem] flex-1 overflow-hidden bg-hero-ink sm:min-h-[26rem]">
        <Photo speaker={speaker} big className="object-[center_25%] group-hover:scale-[1.03]" />
        <div aria-hidden className="absolute inset-0 bg-gradient-to-t from-hero-ink via-hero-ink/45 to-transparent" />
        <span className="absolute left-5 top-5 rounded-full px-3 py-1 text-fs-2xs font-semibold uppercase tracking-[0.2em] text-white shadow-lg" style={{ backgroundImage: 'var(--action-gradient)' }}>
          Keynote
        </span>
        <div className="absolute inset-x-0 bottom-0 p-5 text-white sm:p-7">
          <h3 className="text-fs-2xl font-semibold leading-tight tracking-[-0.025em] sm:text-[2.25rem]">{speaker.name}</h3>
          {(speaker.title || speaker.company) && (
            <p className="mt-1.5 text-fs-sm text-white/80 sm:text-fs-md">
              {speaker.title}
              {speaker.title && speaker.company && <span className="mx-2 text-white/40" aria-hidden>·</span>}
              {speaker.company && <span className="font-semibold text-white">{speaker.company}</span>}
            </p>
          )}
          {sessionTitle && (
            <p className="mt-3 inline-flex max-w-full items-start gap-2 rounded-[var(--radius-control)] border border-white/20 bg-white/10 px-3 py-2 text-fs-xs font-medium leading-snug text-white backdrop-blur-sm">
              <Mic2 className="mt-px size-3.5 shrink-0" aria-hidden />
              <span className="line-clamp-2">{sessionTitle}</span>
            </p>
          )}
        </div>
      </div>
      {(speaker.bio?.trim() || speaker.social?.linkedin || speaker.social?.twitter) && (
        <div className="flex items-start justify-between gap-5 p-5 sm:p-6">
          {speaker.bio?.trim() && <p className="line-clamp-3 text-fs-sm leading-relaxed text-hero-ink-soft">{speaker.bio}</p>}
          <div className="shrink-0"><Socials speaker={speaker} /></div>
        </div>
      )}
    </article>
  )
}

/** A portrait card; hovering or focusing it turns the picture over to the bio. */
function SpeakerCard({ speaker, sessionTitle, wide = false }: { speaker: Speaker; sessionTitle?: string; wide?: boolean }) {
  const bio = speaker.bio?.trim()
  return (
    <article
      tabIndex={bio ? 0 : undefined}
      aria-label={bio ? `${speaker.name} — bio` : undefined}
      className={cn("group flex h-full overflow-hidden rounded-panel border border-border/70 bg-card transition-[border-color,box-shadow,transform] duration-300 hover:-translate-y-0.5 hover:border-action/30 hover:shadow-[0_22px_44px_-30px_rgb(var(--action-rgb)_/_0.55)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action motion-reduce:hover:translate-y-0", wide ? 'flex-col sm:flex-row' : 'flex-col')}
    >
      <div className={cn('relative aspect-[4/3] overflow-hidden bg-muted/50', wide && 'sm:aspect-auto sm:w-[46%] sm:shrink-0')}>
        <Photo speaker={speaker} className="object-[center_25%] group-hover:scale-[1.05]" />
        {bio && (
          <div className="absolute inset-0 flex items-end bg-hero-ink/90 p-4 opacity-0 transition-opacity duration-300 group-focus-within:opacity-100 group-hover:opacity-100">
            <p className="line-clamp-6 text-fs-xs leading-relaxed text-white/85">{bio}</p>
          </div>
        )}
      </div>
      <div className={cn('flex flex-1 flex-col p-4 sm:p-5', wide && 'sm:justify-center sm:p-6')}>
        <h3 className="text-fs-md font-semibold leading-snug text-hero-ink">{speaker.name}</h3>
        {speaker.title && <p className="mt-0.5 line-clamp-2 text-fs-xs leading-snug text-hero-ink-soft">{speaker.title}</p>}
        {speaker.company && (
          <p className="mt-2 truncate text-fs-2xs font-semibold uppercase tracking-[0.12em] text-action">{speaker.company}</p>
        )}
        {sessionTitle && (
          <p className="mt-3 flex items-start gap-1.5 border-t border-border/70 pt-3 text-fs-xs leading-snug text-hero-ink-soft">
            <Mic2 className="mt-px size-3 shrink-0 text-action" aria-hidden />
            <span className="line-clamp-2">{sessionTitle}</span>
          </p>
        )}
        <div className="mt-auto pt-3"><Socials speaker={speaker} /></div>
      </div>
    </article>
  )
}
