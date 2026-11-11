'use client'

// 2026-10-31 · the summit's PARTNER WALL: a centred head, then each tier as a centred label
// between two rules over a centred row of logo tiles that shrink with the tier. A logo that
// fails to load falls back to the sponsor's NAME (it used to show the broken-image icon).
// Tier order, sorting and links are unchanged.

import { useCallback, useState } from 'react'
import { motion } from 'framer-motion'
import { cn } from '@/lib/utils/cn'
import type { Sponsor, SponsorTier } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, CARD, HEAD_GAP, type Tone } from './editorial/primitives'

const TIER_ORDER: SponsorTier[] = ['title', 'gold', 'silver', 'bronze', 'partner', 'media']

const TIER_CONFIG: Record<SponsorTier, { label: string; tile: string; logoH: string }> = {
  title:   { label: 'Platinum partner',   tile: 'h-28 w-64', logoH: 'max-h-16' },
  gold:    { label: 'Gold sponsors',      tile: 'h-24 w-52', logoH: 'max-h-12' },
  silver:  { label: 'Silver sponsors',    tile: 'h-20 w-44', logoH: 'max-h-10' },
  bronze:  { label: 'Bronze sponsors',    tile: 'h-20 w-40', logoH: 'max-h-9'  },
  partner: { label: 'Community partners', tile: 'h-16 w-32', logoH: 'max-h-8' },
  media:   { label: 'Media partners',     tile: 'h-16 w-32', logoH: 'max-h-8' },
}

export function ConferenceSponsors({ sponsors, index, tone = 'white' }: { sponsors: Sponsor[]; index?: number; tone?: Tone }) {
  if (!sponsors.length) return null

  const byTier = TIER_ORDER.reduce<Record<string, Sponsor[]>>((acc, tier) => {
    const list = sponsors.filter(s => s.tier === tier).sort((a, b) => a.order - b.order)
    if (list.length) acc[tier] = list
    return acc
  }, {})

  if (!Object.keys(byTier).length) return null

  return (
    <ConfSection id="sponsors" tone={tone}>
      <SectionHead
        index={index}
        kicker="Partners"
        title="Made possible by"
        lead="The organisations supporting this conference."
      />

      {/* 2026-10-31: the tiers sit SIDE BY SIDE (each a label over its logos) and wrap when
          there are many — stacked rows made three logos 800px tall. */}
      <div className={cn(HEAD_GAP, 'flex flex-wrap gap-x-8 gap-y-8 lg:gap-x-12')}>
        {TIER_ORDER.filter(t => byTier[t]).map((tier, tIdx) => {
          const cfg  = TIER_CONFIG[tier]
          const list = byTier[tier]!
          return (
            <motion.div
              key={tier}
              initial={{ opacity: 0, y: 12 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true, amount: 0.1 }}
              transition={{ duration: 0.45, delay: tIdx * 0.05, ease: [0.25, 0, 0, 1] }}
            >
              <p className="flex items-center gap-2.5 text-fs-2xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                <span aria-hidden className="h-px w-5 bg-action" />
                {cfg.label}
              </p>
              <ul className="mt-3.5 flex flex-wrap gap-3">
                {list.map(sponsor => (
                  <li key={sponsor.id} className={cfg.tile}>
                    <SponsorTile sponsor={sponsor} logoH={cfg.logoH} />
                  </li>
                ))}
              </ul>
            </motion.div>
          )
        })}
      </div>
    </ConfSection>
  )
}

function SponsorTile({ sponsor, logoH }: { sponsor: Sponsor; logoH: string }) {
  const [failed, setFailed] = useState(false)
  // An image can fail BEFORE React attaches onError (server-rendered HTML); read the DOM.
  const settle = useCallback((node: HTMLImageElement | null) => {
    if (node && node.complete && node.naturalWidth === 0) setFailed(true)
  }, [])
  const showLogo = !!sponsor.logoUrl?.trim() && !failed

  const body = showLogo ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={settle}
      src={sponsor.logoUrl}
      alt={sponsor.name}
      onError={() => setFailed(true)}
      className={cn('w-auto max-w-[80%] object-contain', logoH)}
    />
  ) : (
    <span className="px-3 text-center text-fs-md font-semibold leading-snug tracking-[-0.01em] text-hero-ink">{sponsor.name}</span>
  )

  const cls = cn(
    CARD,
    'flex size-full items-center justify-center transition-[border-color,transform] duration-200',
    sponsor.website && 'hover:-translate-y-0.5 hover:border-action/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-action',
  )

  return sponsor.website ? (
    <a href={sponsor.website} target="_blank" rel="noopener noreferrer" aria-label={sponsor.name} className={cls}>{body}</a>
  ) : (
    <div className={cls}>{body}</div>
  )
}
