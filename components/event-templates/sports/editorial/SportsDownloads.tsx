// RD-DOWNLOADS-01 · Sports (running) "Downloads" — the participant's way back to their bib
// ticket and finisher certificate, in the race editorial's idiom (centred head with the bronze
// rule, hairline panels). The links and their availability come from the shared
// AttendeeDownloadCards (see that file for the security notes).

import { AttendeeDownloadCards, DOWNLOADS_SECTION_ID } from '@/components/event-templates/shared/registration/AttendeeDownloads'
import { SportsSection, SectionHead, RAIL_PANEL } from './primitives'

export function SportsDownloads({ slug, lifecycleStatus }: { slug: string; lifecycleStatus: string }) {
  return (
    <SportsSection id={DOWNLOADS_SECTION_ID}>
      <SectionHead
        eyebrow="Participant downloads"
        title="Your ticket & certificate"
        lead="Find your race ticket before the start, and your certificate after the finish."
      />
      <div className="mx-auto mt-8 max-w-4xl sm:mt-10">
        <AttendeeDownloadCards
          slug={slug}
          lifecycleStatus={lifecycleStatus}
          styles={{
            card:     `${RAIL_PANEL} sm:p-6`,
            // The race editorial is flat (no shadows): the hover is the bronze rule alone.
            cardLink: 'hover:border-hero-accent-rule/60',
            iconWrap: 'rounded-[var(--radius-control)] border border-hero-accent-rule/30 bg-transparent',
            icon:     'text-hero-accent-rule',
            title:    'text-hero-ink',
          }}
        />
      </div>
    </SportsSection>
  )
}
