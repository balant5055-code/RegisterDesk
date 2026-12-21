// RD-DOWNLOADS-01 · Custom Event "Attendee downloads" — the attendee's way back to their ticket
// and certificate, in the invitation's own idiom (Luxe card, bronze-edged medallion, small caps),
// matching "Good to know". The links and their availability come from the shared
// AttendeeDownloadCards (see that file for the security notes).

import { AttendeeDownloadCards, DOWNLOADS_SECTION_ID } from '@/components/event-templates/shared/registration/AttendeeDownloads'
import { LuxeBlock, LUXE_CARD } from './luxe'

export function CustomDownloads({ slug, lifecycleStatus }: { slug: string; lifecycleStatus: string }) {
  return (
    <LuxeBlock id={DOWNLOADS_SECTION_ID} eyebrow="Downloads" title="Attendee downloads">
      <AttendeeDownloadCards
        slug={slug}
        lifecycleStatus={lifecycleStatus}
        styles={{
          list:     'gap-3',
          card:     `${LUXE_CARD} px-5 py-4 sm:px-6 sm:py-5`,
          cardLink: 'hover:border-hero-accent-rule/40',
          iconWrap: 'size-10 border border-hero-accent-rule/30 bg-gradient-to-b from-card to-surface-3/60 shadow-[0_4px_10px_-6px_rgb(11_21_51_/_0.35)]',
          icon:     'size-4 text-hero-accent-rule',
          title:    'text-fs-sm font-semibold text-hero-ink',
          description: 'text-fs-xs',
          action:   'text-fs-xs',
        }}
      />
    </LuxeBlock>
  )
}
