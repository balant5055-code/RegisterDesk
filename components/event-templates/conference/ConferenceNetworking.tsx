'use client'

// 2026-10-31 · the summit's "who you will meet": persona cards — a gradient top edge, an icon tile,
// the title, the sentence and the audience tags.
//
// RD-CONF-NET-01 (2027-01-02): the band used to hard-code three personas — "Founders & CEOs", "Investors &
// VCs … actively deploying capital", "Industry Leaders" — on EVERY conference, whatever it was. That is a
// claim about who attends that the organiser never made. The band is now ORGANISER-CONTROLLED: it renders
// only the personas it is given and nothing otherwise. No event stores personas today (there is no field
// for them), so the template does not render it; adding the field and its builder UI is a separate,
// approved-schema change.

import { Users } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { ConfSection, SectionHead, CARD, HEAD_GAP, idx, type Tone } from './editorial/primitives'

export interface NetworkingPersona {
  title:        string
  description?: string
  tags?:        string[]
}

/** PURE — the personas worth showing: a title is required; blank tags are dropped. */
export function networkingPersonas(personas: NetworkingPersona[] | null | undefined): NetworkingPersona[] {
  return (personas ?? [])
    .filter(p => !!p?.title?.trim())
    .map(p => ({ title: p.title.trim(), description: p.description?.trim() || '', tags: (p.tags ?? []).map(t => t?.trim()).filter(Boolean) as string[] }))
}

export function ConferenceNetworking({ personas, index, tone = 'white' }: { personas?: NetworkingPersona[] | null; index?: number; tone?: Tone }) {
  const list = networkingPersonas(personas)
  if (list.length === 0) return null
  return (
    <ConfSection id="networking" tone={tone}>
      <SectionHead index={index} kicker="Networking" title="Who you will meet" />
      <ul className={cn(HEAD_GAP, 'grid gap-5 lg:grid-cols-3')}>
        {list.map(({ title, description, tags }, i) => (
          <li key={`${i}-${title}`} className={cn(CARD, 'rd-hero-fade relative overflow-hidden p-6 sm:p-7')}>
            <span aria-hidden className="absolute inset-x-0 top-0 h-1" style={{ backgroundImage: 'var(--action-gradient)' }} />
            <div className="flex items-start justify-between">
              <span aria-hidden className="flex size-12 items-center justify-center rounded-[var(--radius-control)] bg-hero-ink text-ink-on-media">
                <Users className="size-5" strokeWidth={1.75} />
              </span>
              <span className="text-fs-2xs font-semibold tabular-nums tracking-[0.14em] text-muted-foreground">{idx(i)}</span>
            </div>
            <h3 className="mt-6 text-fs-xl font-semibold tracking-[-0.02em] text-hero-ink">{title}</h3>
            {description && <p className="mt-2 text-fs-sm leading-relaxed text-hero-ink-soft">{description}</p>}
            {tags && tags.length > 0 && (
              <ul className="mt-5 flex flex-wrap gap-1.5">
                {tags.map(t => (
                  <li key={t} className="rounded-[var(--radius-control)] bg-action/[0.07] px-2.5 py-1 text-fs-2xs font-semibold text-action">{t}</li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </ConfSection>
  )
}
