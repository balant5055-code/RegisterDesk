// ─── HeroIn — an event-hero element that is VISIBLE before JavaScript (RD-SEO-8D · SEO-08) ───
//
// The event-template heroes animated their title, banner and calls to action in with framer-motion
// `initial={{ opacity: 0 }}`. framer-motion renders that initial state into the SERVER HTML as
// `style="opacity:0"`, so until the page hydrated the hero was blank — and if the JavaScript was
// slow or failed it stayed blank, and the largest contentful element could not paint before it.
//
// This renders a plain element with a CSS entrance (app/globals.css `.rd-hero-rise` /
// `.rd-hero-fade`). A CSS animation starts on the first paint and finishes on its own, with no
// JavaScript at all; under prefers-reduced-motion it does not run and the element simply appears.
//
//   variant 'rise' — TRANSFORM ONLY: never transparent, so it paints on the first frame. For the
//                    LCP candidates: the title and the banner.
//   variant 'fade' — a short fade + rise for secondary rows (badges, meta, actions). It completes
//                    by itself whether or not JavaScript runs.
//
// `delay` is in SECONDS (the unit the framer-motion helpers it replaces used), `rise` in px.
// No 'use client' — it has no state, so it renders identically on the server and the client.

import type { CSSProperties, ElementType, HTMLAttributes, ReactNode } from 'react'
import { cn } from '@/lib/utils/cn'

type HeroTag = 'div' | 'h1' | 'p' | 'span' | 'section'

export interface HeroInProps extends HTMLAttributes<HTMLElement> {
  as?:      HeroTag
  variant?: 'rise' | 'fade'
  /** Stagger, in seconds. */
  delay?:   number
  /** Travel distance in px (default 16). */
  rise?:    number
  children?: ReactNode
}

export function HeroIn({ as = 'div', variant = 'fade', delay = 0, rise, className, style, children, ...rest }: HeroInProps) {
  const Tag = as as ElementType
  const vars = {
    '--rd-hero-delay': `${Math.round(delay * 1000)}ms`,
    ...(rise !== undefined ? { '--rd-hero-rise': `${rise}px` } : {}),
  } as CSSProperties
  return (
    <Tag className={cn(variant === 'rise' ? 'rd-hero-rise' : 'rd-hero-fade', className)} style={{ ...vars, ...style }} {...rest}>
      {children}
    </Tag>
  )
}
