// RD-DOWNLOADS-01 · Conference "Downloads" band — the attendee's way back to their ticket and
// certificate. A numbered editorial band like every other; the links and their availability
// come from the shared AttendeeDownloadCards (see that file for the security notes).

import { AttendeeDownloadCards, DOWNLOADS_SECTION_ID } from '@/components/event-templates/shared/registration/AttendeeDownloads'
import { ConfSection, SectionHead, CARD, HEAD_GAP, type Tone } from './editorial/primitives'

export function ConferenceDownloads({ slug, lifecycleStatus, index, tone = 'white' }: {
  slug: string; lifecycleStatus: string; index?: number; tone?: Tone
}) {
  return (
    <ConfSection id={DOWNLOADS_SECTION_ID} tone={tone}>
      <SectionHead
        index={index}
        kicker="Attendee downloads"
        title="Your ticket & certificate"
        lead="Find your documents any time — you will be asked to confirm who you are first."
        tone={tone}
      />
      <div className={HEAD_GAP}>
        <AttendeeDownloadCards
          slug={slug}
          lifecycleStatus={lifecycleStatus}
          styles={{
            list:     'gap-4 sm:gap-5',
            card:     `${CARD} relative overflow-hidden p-6 sm:p-7`,
            cardLink: 'hover:border-action/40 hover:shadow-[0_14px_32px_-22px_rgb(15_23_42_/_0.45)]',
            iconWrap: 'size-12 rounded-[var(--radius-control)] bg-action/10',
            title:    'text-hero-ink',
            description: 'text-hero-ink-soft',
          }}
        />
      </div>
    </ConfSection>
  )
}
