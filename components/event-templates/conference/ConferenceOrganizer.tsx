'use client'

// 2026-10-31 · the summit's HOST card: a dark stage-coloured card on the paper band — the
// logo, name, verified mark and social links on the left, the contact routes on the right.
// Data unchanged.

import type React from 'react'
import { motion } from 'framer-motion'
import { Building2, Globe, Mail, Phone, ExternalLink } from 'lucide-react'
import { FaFacebookF, FaLinkedinIn, FaTwitter, FaYoutube, FaInstagram } from 'react-icons/fa'
import { cn } from '@/lib/utils/cn'
import type { OrganizerInfo } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, ON_INK_FIELD, initialsOf, type Tone } from './editorial/primitives'
import { OrganizerLogo } from '@/components/event-templates/shared/people/OrganizerLogo'

export function ConferenceOrganizer({
  organizer, showSocial, index,
  tone = 'paper',
}: { organizer: OrganizerInfo; showSocial: boolean; index?: number; tone?: Tone }) {
  if (!organizer.name?.trim()) return null

  const socialLinks = showSocial ? [
    organizer.social?.linkedin  && { Icon: FaLinkedinIn, href: organizer.social.linkedin,  label: 'LinkedIn'  },
    organizer.social?.twitter   && { Icon: FaTwitter,   href: organizer.social.twitter,   label: 'X'         },
    organizer.social?.facebook  && { Icon: FaFacebookF, href: organizer.social.facebook,  label: 'Facebook'  },
    organizer.social?.instagram && { Icon: FaInstagram, href: organizer.social.instagram, label: 'Instagram' },
    organizer.social?.youtube   && { Icon: FaYoutube,   href: organizer.social.youtube,   label: 'YouTube'   },
  ].filter(Boolean) as { Icon: React.ElementType; href: string; label: string }[] : []

  const contacts = [
    organizer.email   && { Icon: Mail,  href: `mailto:${organizer.email}`, text: organizer.email, external: false },
    organizer.phone   && { Icon: Phone, href: `tel:${organizer.phone}`,    text: organizer.phone, external: false },
    organizer.website && { Icon: Globe, href: organizer.website,           text: organizer.website.replace(/^https?:\/\//, ''), external: true },
  ].filter(Boolean) as { Icon: React.ElementType; href: string; text: string; external: boolean }[]

  return (
    <ConfSection id="organizer" tone={tone}>
      <SectionHead index={index} kicker="Hosted by" title="The organiser" />

      <motion.div
        initial={{ opacity: 0, y: 14 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, amount: 0.1 }}
        transition={{ duration: 0.45, ease: [0.25, 0, 0, 1] }}
        className="relative mt-8 grid grid-cols-[minmax(0,1fr)] overflow-hidden rounded-panel bg-hero-ink text-ink-on-media sm:mt-10 md:grid-cols-[minmax(0,1fr)_20rem] lg:grid-cols-[minmax(0,1fr)_22rem]"
      >
        <div aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(60%_90%_at_0%_0%,rgb(var(--action-rgb)_/_0.30),transparent_70%)]" />

        <div className="relative flex min-w-0 items-start gap-4 p-5 sm:gap-5 sm:p-9 md:max-lg:p-7">
          <div className="flex size-14 shrink-0 sm:size-20 items-center justify-center overflow-hidden rounded-[var(--radius-control)] bg-white p-1.5 sm:p-2.5">
            <OrganizerLogo
              src={organizer.logoUrl}
              alt={organizer.name}
              className="size-full object-contain"
              fallback={<span aria-hidden className="text-fs-lg font-semibold text-hero-ink sm:text-fs-2xl">{initialsOf(organizer.name)}</span>}
            />
          </div>
          <div className="min-w-0">
            <p className="inline-flex items-center gap-1.5 text-fs-2xs font-semibold uppercase tracking-[0.16em] text-ink-on-media/70">
              <Building2 className="size-3.5" aria-hidden />
              Event organiser
            </p>
            <h3 className="mt-2 break-words text-fs-xl font-semibold leading-snug tracking-[-0.02em] sm:text-fs-2xl">{organizer.name}</h3>
            {socialLinks.length > 0 && (
              <div className="mt-5 flex flex-wrap items-center gap-2">
                {socialLinks.map(({ Icon, href, label }) => (
                  <a
                    key={label}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={label}
                    className="flex size-10 items-center justify-center rounded-[var(--radius-control)] border border-white/15 text-ink-on-media/75 transition-colors hover:border-white/40 hover:text-ink-on-media focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                  >
                    <Icon className="size-3.5" aria-hidden />
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>

        {contacts.length > 0 && (
          <div className="relative min-w-0 border-t border-white/10 bg-white/[0.03] p-5 sm:p-9 md:max-lg:p-7 md:border-l md:border-t-0">
            <p className={ON_INK_FIELD}>Contact the organiser</p>
            <ul className="mt-3 space-y-1">
              {contacts.map(({ Icon, href, text, external }) => (
                <li key={href}>
                  <a
                    href={href}
                    {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                    className={cn('group flex min-h-10 items-center gap-3 text-fs-sm text-ink-on-media/85 transition-colors hover:text-ink-on-media')}
                  >
                    <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-white/[0.08]">
                      <Icon className="size-3.5" />
                    </span>
                    <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
                    {external && <ExternalLink className="size-3 shrink-0 opacity-50" aria-hidden />}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </motion.div>
    </ConfSection>
  )
}
