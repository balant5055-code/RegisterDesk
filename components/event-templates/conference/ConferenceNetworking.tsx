'use client'

// 2026-10-31 · the summit's "who you will meet": three persona cards — a gradient top edge,
// an icon tile, the title, the sentence and the audience tags — on the white band between
// the dark speakers and the timetable. The copy is unchanged.

import { motion } from 'framer-motion'
import { Briefcase, TrendingUp, Award } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ConfSection, SectionHead, CARD, HEAD_GAP, idx, type Tone } from './editorial/primitives'

const PERSONAS = [
  {
    Icon: Briefcase,
    title: 'Founders & CEOs',
    description: 'Connect with builders and company leaders who are scaling their ventures and shaping their industries from the ground up.',
    tags: ['Early Stage', 'Growth Stage', 'Bootstrapped', 'VC-backed'],
  },
  {
    Icon: TrendingUp,
    title: 'Investors & VCs',
    description: 'Meet active angel investors, venture capitalists, and fund managers actively deploying capital and seeking the next breakout opportunity.',
    tags: ['Angel Investors', 'Seed VCs', 'Series A/B', 'Family Offices'],
  },
  {
    Icon: Award,
    title: 'Industry Leaders',
    description: 'Learn directly from C-suite executives, domain experts, and thought leaders who are driving measurable change across their sectors.',
    tags: ['CXOs', 'VPs & Directors', 'Senior Advisors', 'Analysts'],
  },
]

export function ConferenceNetworking({ index, tone = 'white' }: { index?: number; tone?: Tone }) {
  return (
    <ConfSection id="networking" tone={tone}>
      <SectionHead
        index={index}
        kicker="Networking"
        title="Who you will meet"
        lead="Build connections that outlast the event."
      />

      <ul className={cn(HEAD_GAP, 'grid gap-5 md:grid-cols-3')}>
        {PERSONAS.map(({ Icon, title, description, tags }, i) => (
          <motion.li
            key={title}
            initial={{ opacity: 0, y: 14 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true, amount: 0.1 }}
            transition={{ duration: 0.45, delay: i * 0.07, ease: [0.25, 0, 0, 1] }}
            className={cn(CARD, 'relative overflow-hidden p-6 sm:p-7')}
          >
            <span aria-hidden className="absolute inset-x-0 top-0 h-1" style={{ backgroundImage: 'var(--action-gradient)' }} />
            <div className="flex items-start justify-between">
              <span aria-hidden className="flex size-12 items-center justify-center rounded-[var(--radius-control)] bg-hero-ink text-ink-on-media">
                <Icon className="size-5" strokeWidth={1.75} />
              </span>
              <span className="text-fs-2xs font-semibold tabular-nums tracking-[0.14em] text-muted-foreground">{idx(i)}</span>
            </div>
            <h3 className="mt-6 text-fs-xl font-semibold tracking-[-0.02em] text-hero-ink">{title}</h3>
            <p className="mt-2 text-fs-sm leading-relaxed text-hero-ink-soft">{description}</p>
            <ul className="mt-5 flex flex-wrap gap-1.5">
              {tags.map(t => (
                <li key={t} className="rounded-[var(--radius-control)] bg-action/[0.07] px-2.5 py-1 text-fs-2xs font-semibold text-action">{t}</li>
              ))}
            </ul>
          </motion.li>
        ))}
      </ul>
    </ConfSection>
  )
}
