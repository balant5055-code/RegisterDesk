'use client'

import { motion } from 'framer-motion'
import { Trophy, Users, HandshakeIcon } from 'lucide-react'
import { cn } from '@/lib/utils/cn'

// ─── Props ─────────────────────────────────────────────────────────────────────

interface AwardsHighlightsProps {
  categoryCount: number
  judgesCount:   number
  sponsorCount:  number
}

// RD-PEOPLE-01 Phase 3 · every figure here is the event's OWN count. This block used to print
// invented numbers whenever a count was zero ("10+" categories, "20+" judges, "500+" attendees,
// "15+" sponsors) and an "Attendees Expected" figure that was really the number of PASS TYPES. A stat
// whose count is zero is now hidden, the attendee stat is gone (no real figure reaches this
// component), and the whole block is hidden when there is nothing true to show.
const GRID_COLS: Record<number, string> = { 1: 'lg:grid-cols-1', 2: 'lg:grid-cols-2', 3: 'lg:grid-cols-3' }

// ─── Component ─────────────────────────────────────────────────────────────────

export function AwardsHighlights({
  categoryCount, judgesCount, sponsorCount,
}: AwardsHighlightsProps) {
  const stats = [
    { Icon: Trophy,        count: categoryCount, label: 'Award Categories',    sub: 'Across industries'     },
    { Icon: Users,         count: judgesCount,   label: 'Expert Judges',       sub: 'Independent jury'      },
    { Icon: HandshakeIcon, count: sponsorCount,  label: 'Sponsors & Partners', sub: 'Supporting excellence' },
  ]
    .filter(s => s.count > 0)
    .map(({ count, ...s }) => ({ ...s, value: `${count}` }))

  if (stats.length === 0) return null

  return (
    <section className="relative overflow-hidden bg-zinc-900 py-14 sm:py-20">
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-yellow-400/20 to-transparent" />
        <div className="absolute inset-x-0 bottom-0 h-px bg-gradient-to-r from-transparent via-yellow-400/10 to-transparent" />
      </div>

      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">

        <motion.div
          initial={{ opacity: 0, y: 18 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, amount: 0.1 }}
          transition={{ duration: 0.6 }}
          className="mb-10 text-center"
        >
          <div className="mb-3 flex items-center justify-center gap-2">
            <div className="h-px w-8 bg-yellow-400/50" />
            <p className="text-[11px] font-bold uppercase tracking-[0.26em] text-yellow-400">
              Event Scale
            </p>
            <div className="h-px w-8 bg-yellow-400/50" />
          </div>
          <h2 className="text-2xl font-black tracking-tight text-white sm:text-[2.25rem]">
            Event Highlights
          </h2>
        </motion.div>

        <div className={cn('grid gap-4', stats.length === 1 ? 'grid-cols-1' : 'grid-cols-2', GRID_COLS[stats.length], stats.length === 1 && 'mx-auto max-w-xs')}>
          {stats.map(({ Icon, value, label, sub }, i) => (
            <motion.div
              key={label}
              initial={{ opacity: 0, y: 18 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.5, delay: i * 0.08 }}
              className="flex flex-col items-center rounded-2xl border border-zinc-800 bg-zinc-950 p-6 text-center"
            >
              <div className="mb-4 flex size-12 items-center justify-center rounded-xl border border-yellow-400/20 bg-yellow-400/8">
                <Icon className="size-5.5 text-yellow-400" aria-hidden />
              </div>
              <p className="mb-1 text-[2.5rem] font-black leading-none tracking-tight text-yellow-400">
                {value}
              </p>
              <p className="mb-0.5 text-[0.875rem] font-bold text-white">{label}</p>
              <p className="text-[11.5px] text-zinc-500">{sub}</p>
            </motion.div>
          ))}
        </div>

      </div>
    </section>
  )
}
