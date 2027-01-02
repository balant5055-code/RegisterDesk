'use client'

// 2026-10-31 luxury pass: two columns — the heading with the support routes and policies
// beneath it on the left, the questions as RULED rows (plus / minus) on the right —
// instead of a bordered accordion beside two grey boxes. Which questions show, and when
// the section renders at all, are unchanged.
//
// RD-CONF-FAQ-01 (2027-01-02): the questions are the ORGANISER'S faq[] — the same items (enabled, with a
// question and an answer, in displayOrder) the shared FAQShowcase renders. Five generic answers used to be
// shown instead whenever an FAQ link was set, and they promised things no event had configured (group
// discounts, a hybrid-mode choice at registration). An FAQ link is now exactly that: a link.

import { useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Plus, Minus, Mail, Phone, FileText, ShieldCheck, ArrowRight } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import type { FaqItem } from '@/components/wizard/eventDetailsConfig'
import { ConfSection, SectionHead, FIELD, CARD, type Tone } from './editorial/primitives'

// ─── Props ─────────────────────────────────────────────────────────────────────

interface ConferenceFAQProps {
  /** The organiser's questions (EventDetailProps.faq). Absent ⇒ none. */
  items?:           FaqItem[]
  faqUrl:           string
  supportEmail:     string
  supportPhone:     string
  termsUrl:         string
  refundPolicyUrl:  string
  privacyPolicyUrl: string
  index?:           number
  tone?:            Tone
}

/** PURE — the organiser questions that render: enabled, with a question and an answer, in display order. */
export function conferenceFaqs(items: FaqItem[] | undefined): { id: string; q: string; a: string }[] {
  return (items ?? [])
    .map((it, i) => ({ it, i }))
    .filter(({ it }) => it && it.enabled !== false && !!it.question?.trim() && !!it.answer?.trim())
    .sort((x, y) => (x.it.displayOrder ?? x.i) - (y.it.displayOrder ?? y.i) || x.i - y.i)
    .map(({ it, i }) => ({ id: it.id || `faq_${i}`, q: it.question.trim(), a: it.answer.trim() }))
}

const LINK = 'group flex min-h-10 items-center gap-2.5 [overflow-wrap:anywhere] text-fs-sm text-hero-ink-soft transition-colors hover:text-action'
const ICON = 'size-4 shrink-0 text-hero-accent-rule group-hover:text-action'

// ─── Component ─────────────────────────────────────────────────────────────────

export function ConferenceFAQ({ items, faqUrl, supportEmail, supportPhone, termsUrl, refundPolicyUrl, privacyPolicyUrl, index, tone = 'white' }: ConferenceFAQProps) {
  const [openIdx, setOpenIdx] = useState<number | null>(null)

  const hasContact  = !!(supportEmail || supportPhone)
  const hasPolicies = !!(termsUrl || refundPolicyUrl || privacyPolicyUrl)
  const faqs = conferenceFaqs(items)
  if (faqs.length === 0 && !faqUrl && !hasContact && !hasPolicies) return null

  // With no questions to show, the band is the support routes alone: it says so, and it uses
  // the full width instead of leaving the questions' column empty.
  const heading = faqs.length > 0 ? 'Questions, answered' : hasContact || faqUrl ? 'Need help?' : 'Policies'

  return (
    <ConfSection id="faq" tone={tone}>
      <div className={cn('grid gap-10', faqs.length > 0 && 'lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16')}>

        {/* Heading + support */}
        <div className="min-w-0">
          <SectionHead index={index} kicker="Support" title={heading} />

          <div className={cn('mt-8 grid gap-8 sm:grid-cols-2', faqs.length > 0 && 'lg:grid-cols-1')}>
            {(hasContact || faqUrl) && (
              <div>
                <p className={FIELD}>Still have questions?</p>
                <ul className="mt-1.5">
                  {faqUrl && (
                    <li>
                      <a href={faqUrl} target="_blank" rel="noopener noreferrer" className="group inline-flex min-h-10 items-center gap-2 text-fs-sm font-semibold text-action hover:underline">
                        Visit the help centre
                        <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" aria-hidden />
                      </a>
                    </li>
                  )}
                  {supportEmail && (
                    <li><a href={`mailto:${supportEmail}`} className={LINK}><Mail className={ICON} strokeWidth={1.75} aria-hidden />{supportEmail}</a></li>
                  )}
                  {supportPhone && (
                    <li><a href={`tel:${supportPhone}`} className={LINK}><Phone className={ICON} strokeWidth={1.75} aria-hidden />{supportPhone}</a></li>
                  )}
                </ul>
              </div>
            )}

            {hasPolicies && (
              <div>
                <p className={FIELD}>Policies</p>
                <ul className="mt-1.5">
                  {termsUrl && (
                    <li><a href={termsUrl} target="_blank" rel="noopener noreferrer" className={LINK}><FileText className={ICON} strokeWidth={1.75} aria-hidden />Terms &amp; Conditions</a></li>
                  )}
                  {refundPolicyUrl && (
                    <li><a href={refundPolicyUrl} target="_blank" rel="noopener noreferrer" className={LINK}><FileText className={ICON} strokeWidth={1.75} aria-hidden />Refund Policy</a></li>
                  )}
                  {privacyPolicyUrl && (
                    <li><a href={privacyPolicyUrl} target="_blank" rel="noopener noreferrer" className={LINK}><ShieldCheck className={ICON} strokeWidth={1.75} aria-hidden />Privacy Policy</a></li>
                  )}
                </ul>
              </div>
            )}
          </div>
        </div>

        {/* Questions */}
        {faqs.length > 0 ? (
          <ul className="space-y-3 self-start">
            {faqs.map(({ id, q, a }, i) => {
              const open = openIdx === i
              return (
                <li key={id} className={cn(CARD, 'overflow-hidden transition-colors', open && 'border-action/40')}>
                  <button
                    type="button"
                    onClick={() => setOpenIdx(open ? null : i)}
                    aria-expanded={open}
                    className="flex w-full items-center justify-between gap-6 px-5 py-4 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-action sm:px-6"
                  >
                    <span className={cn('text-fs-md font-semibold leading-snug', open ? 'text-action' : 'text-hero-ink')}>{q}</span>
                    <span className={cn(
                      'flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] border transition-colors',
                      open ? 'border-transparent text-white' : 'border-border/80 text-action',
                    )} style={open ? { backgroundImage: 'var(--action-gradient)' } : undefined}>
                      {open ? <Minus className="size-3.5" aria-hidden /> : <Plus className="size-3.5" aria-hidden />}
                    </span>
                  </button>
                  <AnimatePresence initial={false}>
                    {open && (
                      <motion.div
                        key="content"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.22, ease: [0.25, 0, 0, 1] }}
                        className="overflow-hidden"
                      >
                        <p className="max-w-[62ch] whitespace-pre-line border-t border-border/70 px-5 py-4 text-fs-sm leading-relaxed text-hero-ink-soft sm:px-6">{a}</p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </ConfSection>
  )
}
